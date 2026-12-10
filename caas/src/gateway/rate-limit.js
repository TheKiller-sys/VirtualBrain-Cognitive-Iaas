// caas/src/gateway/rate-limit.js
// Rate limit por tenant con Redis (ventana fija por minuto). Fallback: permite si Redis cae.
import { redis, connectRedis } from '../db/redis.js';
import { ApiError } from './errors.js';
import { logger } from '../utils/logger.js';

export function rateLimit({ scope = 'global' } = {}) {
  return async function rateLimitMw(req, res, next) {
    try {
      if (!req.tenant) return next();

      const limit = req.tenant.planConfig?.rateLimitPerMin ?? 60;
      const bucket = Math.floor(Date.now() / 60000);
      const key = `rl:${scope}:${req.tenant.id}:${bucket}`;

      try {
        await connectRedis();
        const count = await redis.incr(key);
        if (count === 1) await redis.expire(key, 70);

        res.setHeader('X-RateLimit-Limit', String(limit));
        res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - count)));

        if (count > limit) {
          const retryAfter = 60 - Math.floor((Date.now() % 60000) / 1000);
          res.setHeader('Retry-After', String(retryAfter));
          const err = ApiError.tooMany(`Rate limit: ${limit} req/min en plan ${req.tenant.plan}`);
          err.retryAfter = retryAfter;
          throw err;
        }
      } catch (err) {
        if (err instanceof ApiError) throw err;
        // Redis caído: no bloqueamos el servicio, solo avisamos.
        logger.warn({ err }, 'Rate limit degradado (Redis no disponible)');
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}
