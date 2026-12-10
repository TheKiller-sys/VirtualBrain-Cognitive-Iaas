// caas/dashboard/src/lib/api.js
// Cliente HTTP del dashboard. Habla con /v1 usando JWT o API key.
// No duplica el SDK: es una capa mínima específica para la UI.

const TOKEN_KEY = 'cerebro.token';
const APIKEY_KEY = 'cerebro.apikey';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}
export function getApiKey() {
  return localStorage.getItem(APIKEY_KEY);
}
export function setAuth({ token, apiKey }) {
  if (token !== undefined) {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  }
  if (apiKey !== undefined) {
    if (apiKey) localStorage.setItem(APIKEY_KEY, apiKey);
    else localStorage.removeItem(APIKEY_KEY);
  }
}
export function clearAuth() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(APIKEY_KEY);
}

export class ApiError extends Error {
  constructor(message, status, code, requestId) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

const BASE = import.meta.env.VITE_API_BASE || '';

async function request(method, path, body, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getToken();
  const apiKey = getApiKey();
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (apiKey) headers['X-API-Key'] = apiKey;

  const res = await fetch(`${BASE}/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: opts.signal,
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const err = data?.error || {};
    if (res.status === 401 && !opts.noLogout) {
      clearAuth();
      window.dispatchEvent(new CustomEvent('cerebro:unauthorized'));
    }
    throw new ApiError(
      err.message || `HTTP ${res.status}`,
      res.status,
      err.code || 'http_error',
      err.requestId
    );
  }
  return data;
}

export const api = {
  get: (p, o) => request('GET', p, undefined, o),
  post: (p, b, o) => request('POST', p, b, o),
  put: (p, b, o) => request('PUT', p, b, o),
  del: (p, o) => request('DELETE', p, undefined, o),

  // Auth
  register: (body) => request('POST', '/auth/register', body, { noLogout: true }),
  login: (body) => request('POST', '/auth/login', body, { noLogout: true }),
  me: () => request('GET', '/auth/me'),

  // Admin
  quota: () => request('GET', '/admin/quota'),
  usage: (days = 7) => request('GET', `/admin/usage?days=${days}`),
  health: () => request('GET', '/admin/health'),
  plans: () => request('GET', '/admin/plans'),
  keys: () => request('GET', '/admin/keys'),

  // BYOK
  byokProviders: () => request('GET', '/byok/providers'),
  listByok: () => request('GET', '/byok'),
  getByok: (id) => request('GET', `/byok/${id}`),
  saveByok: (body) => request('POST', '/byok', body),
  updateByok: (id, body) => request('PUT', `/byok/${id}`, body),
  setDefaultByok: (id) => request('POST', `/byok/${id}/default`),
  deleteByok: (id) => request('DELETE', `/byok/${id}`),
  validateByok: (id) => request('POST', `/byok/${id}/validate`, undefined, { noLogout: true }),

  // Brains / identidad
  getIdentity: () => request('GET', '/identity'),
  putIdentity: (body) => request('PUT', '/identity', body),

  // Memoria
  memoryStats: () => request('GET', '/memory/stats'),
  searchMemory: (q, opts = {}) => {
    const p = new URLSearchParams({ q: q || '', limit: String(opts.limit || 20) });
    if (opts.kind) p.set('kind', opts.kind);
    return request('GET', `/memory/search?${p}`);
  },
  storeMemory: (body) => request('POST', '/memory', body),
  deleteMemory: (id) => request('DELETE', `/memory/${id}`),

  // Sesiones
  listSessions: (includeClosed = false) =>
    request('GET', `/sessions?includeClosed=${includeClosed}`),
  createSession: (body) => request('POST', '/sessions', body),
  getSession: (id) => request('GET', `/sessions/${id}`),
  getMessages: (id, limit = 40) => request('GET', `/sessions/${id}/messages?limit=${limit}`),
  closeSession: (id) => request('POST', `/sessions/${id}/close`),
  deleteSession: (id) => request('DELETE', `/sessions/${id}`),

  // Chat
  chat: (body) => request('POST', '/chat', body),

  // Language
  languageStats: () => request('GET', '/language/stats'),
  languageVocabulary: () => request('GET', '/language/vocabulary'),
  languageTransitions: () => request('GET', '/language/transitions'),
  languageGenerate: (body) => request('POST', '/language/generate', body),
  languageTeach: (body) => request('POST', '/language/teach', body),

  // Símbolos
  listSymbols: (limit = 100) => request('GET', `/symbols?limit=${limit}`),
  extractSymbols: (body) => request('POST', '/symbols/extract', body),
  getSymbol: (id) => request('GET', `/symbols/${id}`),
  reinforceSymbol: (id, body) => request('POST', `/symbols/${id}/reinforce`, body),

  // Reglas causales
  listRules: (limit = 100) => request('GET', `/rules?limit=${limit}`),
  extractRules: (body) => request('POST', '/rules/extract', body),
  observeRule: (body) => request('POST', '/rules/observe', body),
  ruleEvidence: (id) => request('GET', `/rules/${id}/evidence`),

  // Training
  trainCorpus: (body) => request('POST', '/train/corpus', body),
  trainSequence: (body) => request('POST', '/train/sequence', body),
  trainingStatus: () => request('GET', '/train/status'),

  // Tools
  listTools: () => request('GET', '/tools'),
  executeTool: (body) => request('POST', '/tools/execute', body),

  // Autonomía
  autonomyState: () => request('GET', '/autonomy'),
  autonomyTrigger: (body) => request('POST', '/autonomy/trigger', body),
  autonomySessions: () => request('GET', '/autonomy/sessions'),
};

// Chat por SSE. Devuelve un async iterator de eventos {event, data}.
export async function* chatStream(body) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getToken();
  const apiKey = getApiKey();
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (apiKey) headers['X-API-Key'] = apiKey;

  const res = await fetch(`${BASE}/v1/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...body, stream: true }),
  });
  if (!res.ok || !res.body) {
    throw new ApiError(`Stream falló con HTTP ${res.status}`, res.status, 'stream_error');
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() || '';
    for (const block of blocks) {
      let event = 'message';
      const dataLines = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (!dataLines.length) continue;
      try {
        yield { event, data: JSON.parse(dataLines.join('\n')) };
      } catch {
        yield { event, data: { raw: dataLines.join('\n') } };
      }
    }
  }
}
