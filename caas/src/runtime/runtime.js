// caas/src/runtime/runtime.js
// Orquestador del pipeline cognitivo:
//   session → intent → memory → identity → reasoning → LLM → verifier → persist
import { brainPool } from './brain-pool.js';
import { resolveSession, appendMessage, getHistory } from './session-manager.js';
import { buildMemoryContext, storeMemory } from './memory-context.js';
import { buildIdentityContext } from './identity-context.js';
import { shouldReason, runReasoning } from './reasoning-context.js';
import { resolveCredentials, callLLM, degradedResponse } from './llm-context.js';
import { verifyResponse } from './verifier.js';
import { logger } from '../utils/logger.js';

// OJO con el español: \b NO funciona tras vocal acentuada (é, á, ó, í, ú, ñ),
// porque JS considera esos caracteres no-word. Usamos lookahead negativo
// (?![a-záéíóúñ]) en lugar de \b al final de cada palabra.
const INTENT_RULES = [
  ['reasoning', /(?:^|[\s¿¡])(por ?qu[eé]|c[oó]mo funciona|analiza|compara|explica)(?![a-záéíóúñ])/i],
  ['planning', /(?:^|[\s¿¡])(plan|pasos|hoja de ruta|roadmap)(?![a-záéíóúñ])/i],
  ['memory_write', /^\s*(recuerda|memoriza|guarda que|anota que)(?![a-záéíóúñ])/i],
  ['memory_read', /(?:^|[\s¿¡])(qu[eé] recuerdas|recuerda sobre|qu[eé] sabes de)(?![a-záéíóúñ])/i],
  ['greeting', /^\s*(hola|buenas|hey|qu[eé] tal)(?![a-záéíóúñ])/i],
  ['farewell', /^\s*(adi[oó]s|hasta luego|chao|nos vemos)(?![a-záéíóúñ])/i],
];

export function classifyIntent(message) {
  const text = String(message || '');
  for (const [intent, re] of INTENT_RULES) {
    if (re.test(text)) return intent;
  }
  return 'chat';
}

function buildSystemPrompt({ identityText, memoryText, reasoningText }) {
  const blocks = [
    'Eres el asistente cognitivo de Cerebro CaaS. Respondes en el idioma del usuario.',
    identityText,
    memoryText,
    reasoningText,
    'No inventes datos que no estén en el contexto. Si no lo sabes, dilo.',
  ].filter(Boolean);
  return blocks.join('\n\n');
}

/**
 * Ejecuta un turno completo de chat para un tenant.
 *
 * @returns {Promise<{sessionId, reply, intent, reasoning, memoryUsed, tokens, latencyMs, degraded}>}
 */
export async function runChat(tenant, { message, sessionId, provider = null, label = null, model = null }) {
  const started = Date.now();
  if (!message || typeof message !== 'string' || !message.trim()) {
    const err = new Error('message requerido');
    err.status = 400;
    throw err;
  }

  const session = await resolveSession(tenant, sessionId);
  const brain = await brainPool.acquire(tenant.id);

  const intent = classifyIntent(message);
  const history = await getHistory(tenant, session.id, { limit: 20 });

  const [memory, identity] = await Promise.all([
    buildMemoryContext(tenant, message),
    buildIdentityContext(tenant),
  ]);

  let reasoning = { ran: false, text: '' };
  if (shouldReason(intent, message)) {
    reasoning = await runReasoning(brain, { message, intent, sessionId: session.id });
  }

  await appendMessage(tenant, session.id, { role: 'user', content: message, intent });

  const system = buildSystemPrompt({
    identityText: identity.text,
    memoryText: memory.text,
    reasoningText: reasoning.text,
  });

  const creds = await resolveCredentials(tenant, provider, label);
  let reply;
  let tokens = { in: 0, out: 0 };
  let degraded = false;

  if (!creds) {
    degraded = true;
    reply = degradedResponse({
      identityName: identity.identity?.name,
      memoryItems: memory.items,
      reasoning,
    });
  } else {
    const result = await callLLM(creds, {
      system,
      history: history.filter((h) => h.role !== 'system'),
      userMessage: message,
      model,
    });
    reply = result.text;
    tokens = { in: result.tokensIn, out: result.tokensOut };
  }

  const verified = verifyResponse(reply, { userMessage: message, identity: identity.identity });
  const latencyMs = Date.now() - started;

  await appendMessage(tenant, session.id, {
    role: 'assistant',
    content: verified.text,
    intent,
    tokensIn: tokens.in,
    tokensOut: tokens.out,
    latencyMs,
    metadata: { degraded, verifierIssues: verified.issues, reasoningRan: reasoning.ran },
  });

  // Escritura explícita de memoria cuando el usuario lo pide.
  if (intent === 'memory_write') {
    await storeMemory(tenant, {
      content: message.replace(/^\s*(recuerda|memoriza|guarda que|anota que)\s*/i, ''),
      kind: 'episodic',
      importance: 0.8,
      sessionId: session.id,
    }).catch((err) => logger.warn({ err }, 'runtime: no se pudo guardar memoria'));
  }

  return {
    sessionId: session.id,
    reply: verified.text,
    intent,
    reasoning: { ran: reasoning.ran, ms: reasoning.ms ?? 0 },
    memoryUsed: memory.items.length,
    tokens,
    latencyMs,
    degraded,
    verifier: { ok: verified.ok, issues: verified.issues },
  };
}

export default { runChat, classifyIntent };
