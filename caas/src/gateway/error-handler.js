// caas/src/gateway/error-handler.js
// Formato único de error: { error: { code, message, requestId, details? } }
import { ApiError } from './errors.js';
import { logger } from '../utils/logger.js';

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'not_found',
      message: `Ruta no encontrada: ${req.method} ${req.path}`,
      requestId: req.id,
    },
  });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  const requestId = req.id;

  if (err instanceof ApiError) {
    if (err.status >= 500) logger.error({ err, requestId }, err.message);
    else logger.debug({ code: err.code, requestId }, err.message);
    if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
    return res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        requestId,
        ...(err.details ? { details: err.details } : {}),
      },
    });
  }

  // Errores de validación Zod
  if (err?.name === 'ZodError') {
    return res.status(400).json({
      error: {
        code: 'validation_error',
        message: 'Datos inválidos',
        requestId,
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
  }

  // JSON malformado de express
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: { code: 'bad_json', message: 'JSON malformado', requestId },
    });
  }

  // Body demasiado grande (express.json con limit)
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({
      error: {
        code: 'payload_too_large',
        message: 'El cuerpo de la petición excede el límite permitido',
        requestId,
      },
    });
  }

  // Otros errores de body-parser/express con status 4xx propio
  if (typeof err?.status === 'number' && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({
      error: {
        code: err.code || 'bad_request',
        message: err.expose ? err.message : 'Petición inválida',
        requestId,
      },
    });
  }

  // Error no controlado: se registra completo, se responde genérico.
  logger.error({ err, requestId }, 'Error no controlado');
  return res.status(500).json({
    error: {
      code: 'internal_error',
      message: 'Error interno del servidor',
      requestId,
    },
  });
}