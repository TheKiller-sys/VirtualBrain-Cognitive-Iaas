// caas/src/app.js
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { requestId } from './gateway/request-id.js';
import { usageTracker } from './gateway/usage-tracker.js';
import { auditMiddleware } from './gateway/audit.js';
import { metricsMiddleware, metricsHandler } from './utils/metrics.js';
import { notFoundHandler, errorHandler } from './gateway/error-handler.js';
import { HTTP_BODY_LIMIT } from './config/limits.js';
import v1 from './api/v1/index.js';
import openapi from './api/v1/openapi.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  // requestId va PRIMERO: cualquier error posterior (incluido body inválido)
  // debe poder reportar un requestId.
  app.use(requestId);

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // Swagger UI se sirve desde unpkg; necesita scripts y estilos externos.
          scriptSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com'],
          imgSrc: ["'self'", 'data:', 'https://unpkg.com'],
          connectSrc: ["'self'"],
        },
      },
    })
  );
  app.use(cors());
  app.use(compression());
  app.use(express.json({ limit: HTTP_BODY_LIMIT }));
  app.use(metricsMiddleware);
  app.use(usageTracker);
  app.use(auditMiddleware);

  app.get('/health', (_req, res) => res.json({ status: 'ok', ts: new Date().toISOString() }));
  app.get('/metrics', metricsHandler);

  // Documentación: /docs (Swagger UI) y /docs/openapi.json
  app.use('/docs', openapi);
  app.use('/v1/docs', openapi);

  app.use('/v1', v1);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

export default createApp;
