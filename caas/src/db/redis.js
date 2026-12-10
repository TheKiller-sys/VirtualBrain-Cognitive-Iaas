// caas/src/db/redis.js
import { createClient } from 'redis';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

export const redis = createClient({ url: env.REDIS_URL });

redis.on('error', (err) => logger.error({ err }, 'Redis error'));
redis.on('connect', () => logger.debug('Redis conectado'));

let connecting = null;
export async function connectRedis() {
  if (redis.isOpen) return redis;
  if (!connecting) connecting = redis.connect();
  await connecting;
  return redis;
}

export async function healthCheck() {
  if (!redis.isOpen) return false;
  const pong = await redis.ping();
  return pong === 'PONG';
}

export async function closeRedis() {
  if (redis.isOpen) await redis.quit();
}
