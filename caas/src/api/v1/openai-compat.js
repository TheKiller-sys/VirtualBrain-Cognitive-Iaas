// caas/src/api/v1/openai-compat.js
// Adaptador OpenAI-compatible: permite que cualquier cliente que hable el
// protocolo de OpenAI (AetherCode, LangChain, Continue, Cursor, etc.) use
// Cerebro CaaS como backend cognitivo.
//
// Traduce:
//   POST /v1/chat/completions  {model, messages[]}  ->  runChat(tenant, ...)
//   respuesta OpenAI {choices:[{message:{content}}]} <-  {reply, sessionId}
//
// Decisiones de diseño:
//   - El modelo se IGNORA para elegir LLM: CaaS usa el BYOK del tenant.
//     Se acepta cualquier string y se devuelve en la respuesta para que el
//     cliente no se rompa.
//   - La sesión se deriva del campo `user` (si viene) o de un hash estable
//     del system prompt. Así llamadas consecutivas del mismo cliente
//     mantienen continuidad de memoria sin que el cliente mande sessionId.
//   - El último mensaje con role 'user' es el turno actual; el resto se
//     descarta porque el runtime reconstruye historial desde la DB.
//     El system prompt del cliente se concatena al system del runtime.
import { Router } from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { consumeQuota } from '../../gateway/quotas.js';
import { runChat } from '../../runtime/runtime.js';
import { query } from '../../db/postgres.js';
import { logger } from '../../utils/logger.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'chat' }));

const messageSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.union([z.string(), z.array(z.any())]).optional(),
  name: z.string().optional(),
});

const completionSchema = z.object({
  model: z.string().max(200).optional(),
  messages: z.array(messageSchema).min(1),
  stream: z.boolean().optional(),
  user: z.string().max(200).optional(),
  temperature: z.number().optional(),
  max_tokens: z.number().optional(),
  // Campos que aceptamos pero ignoramos (compatibilidad de cliente).
  top_p: z.number().optional(),
  n: z.number().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  presence_penalty: z.number().optional(),
  frequency_penalty: z.number().optional(),
  response_format: z.any().optional(),
  tools: z.any().optional(),
  tool_choice: z.any().optional(),
});

/** Extrae texto plano de un content que puede ser string o array de partes. */
function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * Deriva un identificador de sesión estable para el cliente.
 * Prioridad: `user` explícito > hash del system prompt > 'default'.
 * Devuelve null si no hay señal (deja que el runtime use su sesión abierta).
 */
function deriveSessionKey({ user, systemText }) {
  if (user && user.trim()) return `u:${user.trim()}`;
  if (systemText && systemText.trim()) {
    const h = createHash('sha256').update(systemText.trim()).digest('hex').slice(0, 32);
    return `s:${h}`;
  }
  return null;
}

/**
 * Busca o crea la sesión asociada a una clave estable del cliente.
 * La clave se guarda en sessions.metadata.compat_key para no añadir columnas.
 */
async function resolveCompatSession(tenant, compatKey) {
  if (!compatKey) return undefined; // el runtime usará su sesión abierta
  const found = await query(
    `SELECT id FROM sessions
      WHERE tenant_id = $1
        AND closed_at IS NULL
        AND metadata->>'compat_key' = $2
      ORDER BY updated_at DESC
      LIMIT 1`,
    [tenant.id, compatKey]
  );
  if (found.rowCount > 0) return found.rows[0].id;

  const created = await query(
    `INSERT INTO sessions (tenant_id, title, metadata)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [tenant.id, `Compat ${compatKey.slice(0, 40)}`, JSON.stringify({ compat_key: compatKey })]
  );
  return created.rows[0].id;
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function estimateTokens(text) {
  // Aproximación: ~4 caracteres por token. No se factura, solo se reporta.
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

/**
 * POST /v1/chat/completions
 * Contrato OpenAI Chat Completions (subconjunto no-streaming y streaming SSE).
 */
router.post('/chat/completions', async (req, res, next) => {
  try {
    const body = completionSchema.parse(req.body);
    await consumeQuota(req.tenant);

    const systemParts = [];
    const userTurns = [];
    for (const m of body.messages) {
      const text = flattenContent(m.content);
      if (!text) continue;
      if (m.role === 'system') systemParts.push(text);
      else if (m.role === 'user') userTurns.push(text);
    }

    if (userTurns.length === 0) {
      return res.status(400).json({
        error: {
          message: 'messages debe incluir al menos un turno con role "user"',
          type: 'invalid_request_error',
          code: 'missing_user_message',
        },
      });
    }

    const systemText = systemParts.join('\n\n');
    const userMessage = userTurns[userTurns.length - 1];
    const compatKey = deriveSessionKey({ user: body.user, systemText });
    const sessionId = await resolveCompatSession(req.tenant, compatKey);

    const result = await runChat(req.tenant, {
      message: userMessage,
      sessionId,
      stream: false,
    });

    const modelEcho = body.model || 'cerebro-caas';
    const completionId = `chatcmpl-${result.sessionId?.slice(0, 8) || 'caas'}-${Date.now()}`;
    const promptTokens = estimateTokens(systemText + userMessage);
    const completionTokens = estimateTokens(result.reply);

    if (body.stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const chunk = (delta, finishReason = null) => {
        const payload = {
          id: completionId,
          object: 'chat.completion.chunk',
          created: nowSeconds(),
          model: modelEcho,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      chunk({ role: 'assistant', content: '' });
      // Emitimos la respuesta completa en un solo delta: el runtime no
      // expone tokens incrementales del LLM, solo la respuesta final.
      chunk({ content: result.reply });
      chunk({}, 'stop');
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    return res.json({
      id: completionId,
      object: 'chat.completion',
      created: nowSeconds(),
      model: modelEcho,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: result.reply },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
      // Metadatos propios de CaaS (los clientes OpenAI los ignoran).
      cerebro: {
        session_id: result.sessionId,
        intent: result.intent,
        reasoning: result.reasoning,
        memory_used: result.memoryUsed,
        degraded: result.degraded,
        latency_ms: result.latencyMs,
      },
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(400).json({
        error: {
          message: 'Petición inválida',
          type: 'invalid_request_error',
          code: 'validation_error',
          details: err.issues,
        },
      });
    }
    // Errores del runtime: traducir a formato OpenAI.
    const status = err.status || 500;
    logger.warn({ err, status }, 'openai-compat: error en completions');
    return res.status(status).json({
      error: {
        message: err.message || 'Error interno',
        type: status >= 500 ? 'server_error' : 'invalid_request_error',
        code: err.code || 'internal_error',
      },
    });
  }
});

/** GET /v1/models — lista mínima para que los clientes OpenAI descubran. */
router.get('/models', async (_req, res) => {
  res.json({
    object: 'list',
    data: [
      {
        id: 'cerebro-caas',
        object: 'model',
        created: nowSeconds(),
        owned_by: 'cerebro-caas',
        description: 'Cerebro CaaS usa el BYOK del tenant; el modelo se selecciona en /v1/byok',
      },
    ],
  });
});

export default router;
