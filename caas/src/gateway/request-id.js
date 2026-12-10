// caas/src/gateway/request-id.js
// Propaga un X-Request-Id en toda respuesta. Si el cliente lo envía, se respeta
// (útil para trazas distribuidas); si no, se genera.
import { randomUUID } from 'node:crypto';

export function requestId(req, res, next) {
  const incoming = req.headers['x-request-id'];
  const id = typeof incoming === 'string' && incoming.length >= 8 && incoming.length <= 128
    ? incoming
    : randomUUID();
  req.id = id;
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}

export default requestId;
