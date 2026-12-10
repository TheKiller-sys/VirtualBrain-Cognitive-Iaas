// caas/src/runtime/llm-context.js
// Cliente LLM con BYOK del tenant. Soporta OpenAI-compatible, Anthropic,
// Google Gemini y Cohere. Si el tenant no tiene BYOK, el runtime responde en
// modo degradado sin LLM (nunca inventa una key).
import { getDecryptedKey } from '../gateway/byok.js';
import { ApiError } from '../gateway/errors.js';
import { logger } from '../utils/logger.js';
import { getProvider } from '../config/llm-providers.js';

const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 45000);

export function providerDefaults(provider) {
  const p = getProvider(provider);
  return {
    baseUrl: p?.baseUrl || null,
    model: p?.defaultModel || null,
    mode: p?.mode || 'openai',
  };
}

/**
 * Resuelve credenciales BYOK del tenant.
 *
 * - Sin argumentos: usa la key marcada is_default del tenant.
 * - Con provider: usa la key de ese proveedor (default o la más antigua).
 * Devuelve null si no hay ninguna configurada (modo degradado, no error).
 */
export async function resolveCredentials(tenant, provider = null, label = null) {
  try {
    const stored = await getDecryptedKey(tenant.id, provider, label);
    const defaults = providerDefaults(stored.provider);
    return {
      apiKey: stored.apiKey,
      provider: stored.provider,
      baseUrl: stored.baseUrl || defaults.baseUrl,
      model: stored.model || defaults.model,
      mode: defaults.mode,
      keyId: stored.id,
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

function buildMessages({ system, history = [], userMessage }) {
  const msgs = [];
  if (system) msgs.push({ role: 'system', content: system });
  for (const h of history) {
    if (h.role === 'user' || h.role === 'assistant') {
      msgs.push({ role: h.role, content: h.content });
    }
  }
  msgs.push({ role: 'user', content: userMessage });
  return msgs;
}

async function fetchWithTimeout(url, options) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Llamada real al proveedor. Devuelve { text, tokensIn, tokensOut, model }.
 * Lanza ApiError 502 si el proveedor falla.
 */
export async function callLLM(
  creds,
  { system, history, userMessage, model, maxTokens = 800, temperature = 0.7 }
) {
  const useModel = model || creds.model;
  const messages = buildMessages({ system, history, userMessage });
  const mode = creds.mode || 'openai';

  let url;
  let headers;
  let body;

  if (mode === 'anthropic') {
    url = `${creds.baseUrl}/messages`;
    headers = {
      'content-type': 'application/json',
      'x-api-key': creds.apiKey,
      'anthropic-version': '2023-06-01',
    };
    body = {
      model: useModel,
      max_tokens: maxTokens,
      temperature,
      system: system || undefined,
      messages: messages.filter((m) => m.role !== 'system'),
    };
  } else if (mode === 'google') {
    url = `${creds.baseUrl}/models/${encodeURIComponent(useModel)}:generateContent?key=${encodeURIComponent(
      creds.apiKey
    )}`;
    headers = { 'content-type': 'application/json' };
    body = {
      systemInstruction: system ? { parts: [{ text: system }] } : undefined,
      contents: messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      generationConfig: { maxOutputTokens: maxTokens, temperature },
    };
  } else if (mode === 'cohere') {
    url = `${creds.baseUrl}/chat`;
    headers = { 'content-type': 'application/json', authorization: `Bearer ${creds.apiKey}` };
    body = {
      model: useModel,
      messages: messages.map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user',
        content: m.content,
      })),
      max_tokens: maxTokens,
      temperature,
    };
  } else {
    url = `${creds.baseUrl}/chat/completions`;
    headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${creds.apiKey}`,
    };
    body = { model: useModel, messages, max_tokens: maxTokens, temperature };
  }

  let res;
  try {
    res = await fetchWithTimeout(url, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (err) {
    logger.warn({ err, provider: creds.provider }, 'llm-context: red/proveedor inaccesible');
    throw new ApiError(502, 'llm_unreachable', `No se pudo contactar con ${creds.provider}: ${err.message}`);
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    throw new ApiError(502, 'llm_error', `${creds.provider} respondió ${res.status}`, {
      provider: creds.provider,
      status: res.status,
      body: raw.slice(0, 500),
    });
  }

  const data = await res.json();

  if (mode === 'anthropic') {
    return {
      text: (data.content || []).map((c) => c.text || '').join('').trim(),
      tokensIn: data.usage?.input_tokens ?? 0,
      tokensOut: data.usage?.output_tokens ?? 0,
      model: data.model || useModel,
    };
  }

  if (mode === 'google') {
    const candidate = data.candidates?.[0];
    return {
      text: (candidate?.content?.parts || []).map((p) => p.text || '').join('').trim(),
      tokensIn: data.usageMetadata?.promptTokenCount ?? 0,
      tokensOut: data.usageMetadata?.candidatesTokenCount ?? 0,
      model: useModel,
    };
  }

  if (mode === 'cohere') {
    return {
      text: (data.message?.content || []).map((c) => c.text || '').join('').trim(),
      tokensIn: data.usage?.tokens?.input_tokens ?? 0,
      tokensOut: data.usage?.tokens?.output_tokens ?? 0,
      model: useModel,
    };
  }

  return {
    text: data.choices?.[0]?.message?.content?.trim() || '',
    tokensIn: data.usage?.prompt_tokens ?? 0,
    tokensOut: data.usage?.completion_tokens ?? 0,
    model: data.model || useModel,
  };
}

/**
 * Respuesta degradada cuando no hay BYOK. Determinista, sin inventar nada
 * sobre el contenido: solo informa del estado del runtime.
 */
export function degradedResponse({ identityName, memoryItems = [], reasoning }) {
  const parts = [];
  if (identityName) parts.push(`Soy ${identityName}.`);
  parts.push(
    'Estoy operando sin proveedor LLM configurado para este tenant, así que no puedo generar una respuesta completa.'
  );
  if (memoryItems.length) parts.push(`Recuperé ${memoryItems.length} recuerdos relevantes de tu memoria.`);
  if (reasoning?.ran) parts.push('El subsistema de razonamiento sí se ejecutó.');
  parts.push('Configura tu API key en Settings → BYOK para activar la generación.');
  return parts.join(' ');
}
