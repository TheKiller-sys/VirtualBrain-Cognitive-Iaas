// caas/src/utils/logger.js
// Pino con redacción de secretos. Nunca loguear api keys, tokens ni BYOK.
import pino from 'pino';
import { env } from '../config/env.js';

const redactPaths = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.body.password',
  'req.body.apiKey',
  'req.body.api_key',
  'req.body.key',
  '*.password',
  '*.password_hash',
  '*.apiKey',
  '*.encrypted_key',
  '*.key_hash',
];

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: { paths: redactPaths, censor: '[REDACTED]' },
  transport:
    env.NODE_ENV === 'development'
      ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } }
      : undefined,
});

export default logger;
