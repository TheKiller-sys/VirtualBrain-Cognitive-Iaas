/**
 * SDK oficial de JavaScript/Node para Cerebro CaaS.
 * Sin dependencias: usa fetch nativo (Node 18+).
 */

const VERSION = '0.1.0';

export class CerebroError extends Error {
  constructor(message, status = 0, code = 'sdk_error', requestId = null, details = null) {
    super(message);
    this.name = 'CerebroError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }

  get retryable() {
    return this.status === 429 || (this.status >= 500 && this.status < 600);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BaseClient {
  constructor({ apiKey, baseUrl = 'https://api.cerebro.dev', timeout = 45000, maxRetries = 3 }) {
    if (!apiKey) throw new CerebroError('apiKey es obligatorio', 0, 'invalid_config');
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeout = timeout;
    this.maxRetries = maxRetries;
  }

  _url(path, query) {
    const u = new URL(this.baseUrl + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
      }
    }
    return u.toString();
  }

  _headers(stream = false) {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'X-API-Key': this.apiKey,
      Accept: stream ? 'text/event-stream' : 'application/json',
      'User-Agent': `cerebro-js/${VERSION}`,
    };
  }

  async _request(method, path, body, query) {
    let lastErr = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeout);

      try {
        const res = await fetch(this._url(path, query), {
          method,
          headers: { ...this._headers(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        const text = await res.text();
        let payload = {};
        try {
          payload = text ? JSON.parse(text) : {};
        } catch {
          payload = { raw: text };
        }

        if (!res.ok) {
          const e = payload.error || {};
          const err = new CerebroError(
            e.message || `HTTP ${res.status}`,
            res.status,
            e.code || 'http_error',
            e.requestId || null,
            e.details || null
          );
          lastErr = err;
          if (!err.retryable || attempt >= this.maxRetries) throw err;

          const ra = res.headers.get('retry-after');
          const delay = ra ? Number(ra) * 1000 : 2 ** attempt * 500;
          await sleep(delay + Math.random() * 200);
          continue;
        }

        return payload;
      } catch (err) {
        if (err instanceof CerebroError) {
          if (!err.retryable || attempt >= this.maxRetries) throw err;
          lastErr = err;
          await sleep(2 ** attempt * 500);
          continue;
        }
        lastErr = new CerebroError(err.message || 'Error de red', 0, 'network_error');
        if (attempt >= this.maxRetries) throw lastErr;
        await sleep(2 ** attempt * 500);
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastErr || new CerebroError('Fallo desconocido', 0, 'unknown');
  }

  async *_stream(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    try {
      const res = await fetch(this._url(path), {
        method,
        headers: { ...this._headers(true), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text();
        let payload = {};
        try {
          payload = JSON.parse(text);
        } catch {
          payload = {};
        }
        const e = payload.error || {};
        throw new CerebroError(
          e.message || `HTTP ${res.status}`,
          res.status,
          e.code || 'http_error',
          e.requestId || null
        );
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = 'message';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);

          if (!line) {
            eventName = 'message';
            continue;
          }
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const raw = line.slice(5).trim();
            let data;
            try {
              data = JSON.parse(raw);
            } catch {
              data = { raw };
            }
            yield { event: eventName, data };
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Sub-clientes
// ---------------------------------------------------------------------------

class ChatClient extends BaseClient {
  send(message, { sessionId, provider, model, label } = {}) {
    return this._request('POST', '/v1/chat', { message, sessionId, provider, model, label });
  }

  stream(message, { sessionId, provider, model } = {}) {
    return this._stream('POST', '/v1/chat', { message, sessionId, provider, model, stream: true });
  }
}

class SessionsClient extends BaseClient {
  list({ limit = 50, includeClosed = false } = {}) {
    return this._request('GET', '/v1/sessions', null, { limit, includeClosed: includeClosed || undefined });
  }
  create({ title, metadata } = {}) {
    return this._request('POST', '/v1/sessions', { title, metadata });
  }
  get(id) {
    return this._request('GET', `/v1/sessions/${id}`);
  }
  messages(id, { limit = 40 } = {}) {
    return this._request('GET', `/v1/sessions/${id}/messages`, null, { limit });
  }
  close(id) {
    return this._request('POST', `/v1/sessions/${id}/close`);
  }
  delete(id) {
    return this._request('DELETE', `/v1/sessions/${id}`);
  }
}

class MemoryClient extends BaseClient {
  store(content, { kind = 'episodic', importance = 0.5, sessionId, metadata } = {}) {
    return this._request('POST', '/v1/memory', { content, kind, importance, sessionId, metadata });
  }
  search(q, { limit = 10, kind } = {}) {
    return this._request('GET', '/v1/memory/search', null, { q, limit, kind });
  }
  stats() {
    return this._request('GET', '/v1/memory/stats');
  }
  delete(id) {
    return this._request('DELETE', `/v1/memory/${id}`);
  }
}

class IdentityClient extends BaseClient {
  get() {
    return this._request('GET', '/v1/identity');
  }
  update({ name, persona, values, traits, style } = {}) {
    return this._request('PUT', '/v1/identity', { name, persona, values, traits, style });
  }
}

class LanguageClient extends BaseClient {
  /**
   * LanguageSystem NO es un LLM. Selecciona una construcción gramatical
   * aprendida. Si el cerebro no ha aprendido, devuelve text=null con
   * source='insufficient_data'. Para texto libre usa chat.send().
   */
  generate(intent, { concept, maxTokens, temperature, sessionId } = {}) {
    return this._request('POST', '/v1/language/generate', {
      intent,
      concept,
      maxTokens,
      temperature,
      sessionId,
    });
  }
  teach(text, { weight = 1, source = 'api' } = {}) {
    return this._request('POST', '/v1/language/teach', { text, weight, source });
  }
  vocabulary({ limit = 100 } = {}) {
    return this._request('GET', '/v1/language/vocabulary', null, { limit });
  }
  transitions({ limit = 100 } = {}) {
    return this._request('GET', '/v1/language/transitions', null, { limit });
  }
  stats() {
    return this._request('GET', '/v1/language/stats');
  }
}

class SymbolsClient extends BaseClient {
  list({ limit = 50, minStrength = 0 } = {}) {
    return this._request('GET', '/v1/symbols', null, { limit, minStrength });
  }
  extract(text, { maxSymbols = 20, domain = 'api_text', register = false } = {}) {
    return this._request('POST', '/v1/symbols/extract', { text, maxSymbols, domain, register });
  }
  get(id) {
    return this._request('GET', `/v1/symbols/${id}`);
  }
  reinforce(id, { amount = 0.1 } = {}) {
    return this._request('POST', `/v1/symbols/${id}/reinforce`, { amount });
  }
}

class RulesClient extends BaseClient {
  list({ limit = 50, minConfidence = 0 } = {}) {
    return this._request('GET', '/v1/rules', null, { limit, minConfidence });
  }
  extract({ source = 'sal', text, maxRules = 50 } = {}) {
    return this._request('POST', '/v1/rules/extract', { source, text, maxRules });
  }
  observe(variable, value, context) {
    return this._request('POST', '/v1/rules/observe', { variable, value, context });
  }
  evidence(id) {
    return this._request('GET', `/v1/rules/${id}/evidence`);
  }
}

class TrainingClient extends BaseClient {
  corpus(corpus, { format = 'lines', weight = 1 } = {}) {
    return this._request('POST', '/v1/train/corpus', { corpus, format, weight });
  }
  sequence(sequences) {
    return this._request('POST', '/v1/train/sequence', { sequences });
  }
  status() {
    return this._request('GET', '/v1/train/status');
  }
}

class ToolsClient extends BaseClient {
  list() {
    return this._request('GET', '/v1/tools');
  }
  execute(tool, args = {}) {
    return this._request('POST', '/v1/tools/execute', { tool, args });
  }
}

class AutonomyClient extends BaseClient {
  state() {
    return this._request('GET', '/v1/autonomy');
  }
  trigger({ sessionId, kind = 'thought' } = {}) {
    return this._request('POST', '/v1/autonomy/trigger', { sessionId, kind });
  }
  sessions() {
    return this._request('GET', '/v1/autonomy/sessions');
  }
}

class BYOKClient extends BaseClient {
  list() {
    return this._request('GET', '/v1/byok');
  }
  save(provider, apiKey, { label } = {}) {
    return this._request('POST', '/v1/byok', { provider, apiKey, label });
  }
  delete(id) {
    return this._request('DELETE', `/v1/byok/${id}`);
  }
  validate(id) {
    return this._request('POST', `/v1/byok/${id}/validate`);
  }
}

class AdminClient extends BaseClient {
  quota() {
    return this._request('GET', '/v1/admin/quota');
  }
  usage({ days = 7 } = {}) {
    return this._request('GET', '/v1/admin/usage', null, { days });
  }
  health() {
    return this._request('GET', '/v1/admin/health');
  }
  plans() {
    return this._request('GET', '/v1/admin/plans');
  }
  keys() {
    return this._request('GET', '/v1/admin/keys');
  }
}

class AuthClient extends BaseClient {
  me() {
    return this._request('GET', '/v1/auth/me');
  }
}

// ---------------------------------------------------------------------------
// Cliente principal
// ---------------------------------------------------------------------------

export class Cerebro {
  constructor({ apiKey, baseUrl = 'https://api.cerebro.dev', timeout = 45000, maxRetries = 3 } = {}) {
    const cfg = { apiKey, baseUrl, timeout, maxRetries };
    this.chat = new ChatClient(cfg);
    this.sessions = new SessionsClient(cfg);
    this.memory = new MemoryClient(cfg);
    this.identity = new IdentityClient(cfg);
    this.language = new LanguageClient(cfg);
    this.symbols = new SymbolsClient(cfg);
    this.rules = new RulesClient(cfg);
    this.training = new TrainingClient(cfg);
    this.tools = new ToolsClient(cfg);
    this.autonomy = new AutonomyClient(cfg);
    this.byok = new BYOKClient(cfg);
    this.admin = new AdminClient(cfg);
    this.auth = new AuthClient(cfg);
  }

  static async register(email, password, { name, plan = 'free', baseUrl = 'https://api.cerebro.dev' } = {}) {
    const tmp = new BaseClient({ apiKey: 'bootstrap', baseUrl });
    return tmp._request('POST', '/v1/auth/register', { email, password, name, plan });
  }

  static async login(email, password, { baseUrl = 'https://api.cerebro.dev' } = {}) {
    const tmp = new BaseClient({ apiKey: 'bootstrap', baseUrl });
    return tmp._request('POST', '/v1/auth/login', { email, password });
  }
}

export default Cerebro;
