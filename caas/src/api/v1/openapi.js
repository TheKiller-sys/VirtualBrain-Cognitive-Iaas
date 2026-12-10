// caas/src/api/v1/openapi.js
// OpenAPI 3.0 generado a mano (sin dependencias). Cubre los 40+ endpoints.
import { Router } from 'express';
import { PLANS } from '../../config/plans.js';
import { ssoConfig } from '../../gateway/sso.js';

const router = Router();

const bearer = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

function op(summary, tag, { body, query, secured = true, responses } = {}) {
  return {
    summary,
    tags: [tag],
    ...(secured ? { security: bearer } : {}),
    ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: body } } } } : {}),
    ...(query
      ? {
          parameters: Object.entries(query).map(([name, schema]) => ({
            name,
            in: 'query',
            schema,
            required: false,
          })),
        }
      : {}),
    responses: responses || {
      200: { description: 'OK' },
      401: { description: 'No autenticado' },
      403: { description: 'Sin permiso' },
      429: { description: 'Rate limit' },
    },
  };
}

const S = {
  string: { type: 'string' },
  int: { type: 'integer' },
  bool: { type: 'boolean' },
};

export function buildSpec() {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Cerebro CaaS API',
      version: '0.1.0',
      description:
        'Infraestructura cognitiva multi-tenant. Auth por API key (`X-API-Key`) o JWT (`Authorization: Bearer`).',
    },
    servers: [{ url: '/v1', description: 'API v1' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        apiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              properties: {
                code: S.string,
                message: S.string,
                requestId: S.string,
                details: { type: 'object' },
              },
            },
          },
        },
        Plan: {
          type: 'object',
          properties: {
            name: S.string,
            window: S.string,
            limit: S.int,
            rateLimitPerMin: S.int,
            maxBrains: S.int,
            maxSessions: S.int,
          },
        },
      },
    },
    paths: {
      // ── Auth ────────────────────────────────────────────────────────────
      '/auth/register': {
        post: op('Registra tenant y devuelve API key', 'auth', {
          secured: false,
          body: {
            type: 'object',
            required: ['email', 'password'],
            properties: { email: S.string, password: S.string, name: S.string, plan: S.string },
          },
          responses: { 201: { description: 'Tenant creado' }, 409: { description: 'Email ya existe' } },
        }),
      },
      '/auth/login': {
        post: op('Login con email/password', 'auth', {
          secured: false,
          body: {
            type: 'object',
            required: ['email', 'password'],
            properties: { email: S.string, password: S.string },
          },
        }),
      },
      '/auth/me': { get: op('Tenant autenticado y su plan', 'auth') },
      '/auth/sso/providers': {
        get: op('Providers SSO configurados', 'auth', { secured: false }),
      },
      '/auth/sso/{provider}': {
        get: op('Inicia flujo OAuth (redirige o devuelve URL con ?json=1)', 'auth', {
          secured: false,
          query: { json: S.string },
        }),
      },
      '/auth/sso/{provider}/callback': {
        get: op('Callback OAuth', 'auth', { secured: false, query: { code: S.string, state: S.string } }),
      },

      // ── Ping ────────────────────────────────────────────────────────────
      '/ping': { get: op('Healthcheck autenticado', 'system') },

      // ── Chat / Runtime ──────────────────────────────────────────────────
      '/chat': {
        post: op('Envía un mensaje al cerebro del tenant', 'chat', {
          body: {
            type: 'object',
            required: ['message'],
            properties: {
              message: S.string,
              sessionId: S.string,
              stream: S.bool,
              useReasoning: S.bool,
            },
          },
          responses: { 200: { description: 'Respuesta del cerebro' }, 402: { description: 'Cuota agotada' }, 502: { description: 'LLM falló' } },
        }),
      },
      '/sessions': {
        get: op('Lista sesiones', 'sessions', { query: { limit: S.int, offset: S.int } }),
        post: op('Crea sesión', 'sessions', {
          body: { type: 'object', properties: { title: S.string, metadata: { type: 'object' } } },
          responses: { 201: { description: 'Sesión creada' } },
        }),
      },
      '/sessions/{id}': {
        get: op('Detalle de sesión', 'sessions'),
        delete: op('Elimina sesión', 'sessions', { responses: { 204: { description: 'Eliminada' } } }),
      },
      '/sessions/{id}/messages': { get: op('Mensajes de la sesión', 'sessions') },
      '/sessions/{id}/close': { post: op('Cierra sesión', 'sessions') },

      // ── Memory ──────────────────────────────────────────────────────────
      '/memory': {
        get: op('Lista memorias', 'memory', { query: { kind: S.string, limit: S.int } }),
        post: op('Guarda memoria', 'memory', {
          body: {
            type: 'object',
            required: ['content'],
            properties: { content: S.string, kind: S.string, importance: { type: 'number' } },
          },
          responses: { 201: { description: 'Memoria creada' } },
        }),
      },
      '/memory/search': {
        get: op('Búsqueda full-text', 'memory', { query: { q: S.string, limit: S.int } }),
      },
      '/memory/stats': { get: op('Estadísticas de memoria', 'memory') },
      '/memory/{id}': { delete: op('Elimina memoria', 'memory') },

      // ── Identity ────────────────────────────────────────────────────────
      '/identity': {
        get: op('Identidad del cerebro', 'identity'),
        put: op('Actualiza identidad', 'identity', {
          body: {
            type: 'object',
            properties: {
              name: S.string,
              persona: S.string,
              values: { type: 'array', items: { type: 'string' } },
              traits: { type: 'object' },
              style: { type: 'object' },
            },
          },
        }),
      },

      // ── Language ────────────────────────────────────────────────────────
      '/language/generate': {
        post: op('Genera texto (contrato del cerebro, NO un LLM)', 'language', {
          body: {
            type: 'object',
            properties: { intent: S.string, concept: S.string },
          },
        }),
      },
      '/language/teach': {
        post: op('Enseña texto al modelo de lenguaje', 'language', {
          body: { type: 'object', required: ['text'], properties: { text: S.string } },
        }),
      },
      '/language/vocabulary': {
        get: op('Vocabulario aprendido', 'language', { query: { limit: S.int } }),
      },
      '/language/transitions': { get: op('Transiciones aprendidas', 'language') },
      '/language/stats': { get: op('Estadísticas del modelo', 'language') },

      // ── Symbols ─────────────────────────────────────────────────────────
      '/symbols': { get: op('Lista símbolos', 'symbols', { query: { limit: S.int } }) },
      '/symbols/extract': {
        post: op('Extrae símbolos (requiere 3+ observaciones previas)', 'symbols', {
          body: {
            type: 'object',
            required: ['text'],
            properties: { text: S.string, register: S.bool, domain: S.string },
          },
        }),
      },
      '/symbols/{id}': { get: op('Detalle de símbolo', 'symbols') },
      '/symbols/{id}/reinforce': { post: op('Refuerza símbolo', 'symbols') },

      // ── Rules (causal) ──────────────────────────────────────────────────
      '/rules': { get: op('Lista reglas causales', 'rules', { query: { limit: S.int } }) },
      '/rules/extract': {
        post: op('Extrae reglas (source: sal|miner|analyze)', 'rules', {
          body: { type: 'object', properties: { source: S.string, text: S.string } },
        }),
      },
      '/rules/observe': {
        post: op('Registra observación causal', 'rules', {
          body: { type: 'object', properties: { cause: S.string, effect: S.string } },
        }),
      },
      '/rules/{id}/evidence': { get: op('Evidencia de una regla', 'rules') },

      // ── Training ────────────────────────────────────────────────────────
      '/train/corpus': {
        post: op('Entrena con corpus', 'training', {
          body: { type: 'object', required: ['texts'], properties: { texts: { type: 'array', items: { type: 'string' } } } },
        }),
      },
      '/train/sequence': {
        post: op('Entrena con secuencia', 'training', {
          body: { type: 'object', properties: { sequence: { type: 'array', items: { type: 'string' } } } },
        }),
      },
      '/train/status': { get: op('Estado de jobs de entrenamiento', 'training') },

      // ── Tools ───────────────────────────────────────────────────────────
      '/tools': { get: op('Lista tools disponibles', 'tools') },
      '/tools/execute': {
        post: op('Ejecuta tool vía tryDispatch', 'tools', {
          body: {
            type: 'object',
            required: ['text'],
            properties: { text: S.string, toolHints: { type: 'array', items: { type: 'string' } } },
          },
        }),
      },

      // ── Autonomy ────────────────────────────────────────────────────────
      '/autonomy': { get: op('Estado de autonomía', 'autonomy') },
      '/autonomy/trigger': {
        post: op('Dispara trigger (thought|initiative|reflection)', 'autonomy', {
          body: { type: 'object', properties: { kind: S.string } },
        }),
      },
      '/autonomy/sessions': { get: op('Sesiones autónomas', 'autonomy') },

      // ── BYOK ────────────────────────────────────────────────────────────
      '/byok': {
        get: op('Lista keys BYOK (sin descifrar)', 'byok'),
        post: op('Guarda key BYOK cifrada', 'byok', {
          body: {
            type: 'object',
            required: ['provider', 'apiKey'],
            properties: { provider: S.string, apiKey: S.string, label: S.string },
          },
          responses: { 201: { description: 'Key guardada' } },
        }),
      },
      '/byok/{id}': { delete: op('Elimina key BYOK', 'byok') },
      '/byok/{id}/validate': { post: op('Valida key contra el provider', 'byok') },

      // ── Admin ───────────────────────────────────────────────────────────
      '/admin/quota': { get: op('Estado de cuota', 'admin') },
      '/admin/usage': { get: op('Uso por endpoint', 'admin', { query: { days: S.int } }) },
      '/admin/health': { get: op('Salud de Postgres y Redis', 'admin') },
      '/admin/plans': { get: op('Planes disponibles', 'admin') },
      '/admin/keys': { get: op('API keys del tenant', 'admin') },

      // ── Users (RBAC) ────────────────────────────────────────────────────
      '/users': {
        get: op('Lista usuarios del tenant (admin+)', 'users'),
        post: op('Crea usuario (admin+)', 'users', {
          body: {
            type: 'object',
            required: ['email'],
            properties: { email: S.string, password: S.string, role: S.string },
          },
          responses: { 201: { description: 'Usuario creado' } },
        }),
      },
      '/users/{id}': {
        patch: op('Cambia rol o password (admin+)', 'users'),
        delete: op('Elimina usuario (owner)', 'users', { responses: { 204: { description: 'Eliminado' } } }),
      },

      // ── Audit ───────────────────────────────────────────────────────────
      '/audit': {
        get: op('Audit log del tenant (admin+)', 'audit', {
          query: { limit: S.int, offset: S.int, action: S.string },
        }),
      },

      // ── Backups ─────────────────────────────────────────────────────────
      '/backups': {
        get: op('Lista backups (admin+)', 'backups'),
        post: op('Dispara backup manual (owner)', 'backups', {
          responses: { 201: { description: 'Backup ejecutado' } },
        }),
      },
    },
  };
}

router.get('/openapi.json', (_req, res) => {
  res.json(buildSpec());
});

router.get('/plans', (_req, res) => {
  res.json({ plans: PLANS, sso: ssoConfig() });
});

// Swagger UI mínima servida desde CDN (sin dependencia npm).
router.get('/', (_req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8"/>
  <title>Cerebro CaaS — API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"/>
  <style>body{margin:0}#swagger{height:100vh}</style>
</head>
<body>
  <div id="swagger"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.onload = () => SwaggerUIBundle({
      url: '/docs/openapi.json',
      dom_id: '#swagger',
      presets: [SwaggerUIBundle.presets.apis],
      layout: 'BaseLayout',
      deepLinking: true,
    });
  </script>
</body>
</html>`);
});

export default router;
