// caas/src/api/v1/sso.js
// Endpoints de SSO: lista providers, inicia flujo, recibe callback.
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { ssoConfig, buildAuthorizeUrl, handleCallback } from '../../gateway/sso.js';
import { ApiError } from '../../gateway/errors.js';
import { logger } from '../../utils/logger.js';

const router = Router();

// Estado OAuth en memoria con TTL. En producción multi-instancia esto va a Redis.
const states = new Map();
const STATE_TTL_MS = 10 * 60 * 1000;

function issueState() {
  const s = randomBytes(24).toString('hex');
  states.set(s, Date.now());
  // limpieza perezosa
  for (const [k, ts] of states) if (Date.now() - ts > STATE_TTL_MS) states.delete(k);
  return s;
}

function consumeState(s) {
  const ts = states.get(s);
  states.delete(s);
  return ts && Date.now() - ts <= STATE_TTL_MS;
}

router.get('/providers', (_req, res) => {
  res.json({ providers: ssoConfig() });
});

router.get('/:provider', (req, res, next) => {
  try {
    const url = buildAuthorizeUrl(req.params.provider, issueState());
    // Si el cliente pide JSON (SPA), devolvemos la URL; si no, redirigimos.
    if (req.query.json === '1') return res.json({ authorizeUrl: url });
    res.redirect(url);
  } catch (err) {
    next(err);
  }
});

router.get('/:provider/callback', async (req, res, next) => {
  try {
    const { code, state, error } = req.query;
    if (error) throw ApiError.unauthorized(`SSO cancelado: ${error}`);
    if (!code) throw ApiError.badRequest('Falta el código de autorización');
    if (!state || !consumeState(String(state))) {
      throw ApiError.badRequest('State OAuth inválido o expirado');
    }

    const result = await handleCallback(req.params.provider, String(code));

    // Si el cliente pidió JSON, devolvemos los datos; si no, redirigimos al dashboard.
    if (req.query.json === '1') return res.json(result);

    const dash = process.env.DASHBOARD_URL || 'http://localhost:5173';
    const params = new URLSearchParams({ token: result.token });
    if (result.apiKey) params.set('apiKey', result.apiKey);
    res.redirect(`${dash}/sso/callback?${params.toString()}`);
  } catch (err) {
    logger.warn({ err: err.message, provider: req.params.provider }, 'SSO callback falló');
    next(err);
  }
});

export default router;
