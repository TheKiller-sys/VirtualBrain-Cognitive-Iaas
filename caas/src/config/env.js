// caas/src/config/env.js
// Validación de entorno con Zod. Falla al arrancar si falta algo crítico.
// Carga el .env de caas/ por ruta absoluta: el proyecto padre tiene su propio
// .env y dotenv/config lo encontraría primero si se dejara a la búsqueda por cwd.
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';

const here = dirname(fileURLToPath(import.meta.url)); // caas/src/config
dotenv.config({ path: resolve(here, '../../.env'), override: true });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  PGHOST: z.string().default('localhost'),
  PGPORT: z.coerce.number().int().positive().default(5432),
  PGUSER: z.string().default('cerebro'),
  PGPASSWORD: z.string().default('cerebro'),
  PGDATABASE: z.string().default('cerebro_caas'),

  REDIS_URL: z.string().default('redis://localhost:6379'),

  JWT_SECRET: z.string().min(16, 'JWT_SECRET debe tener al menos 16 caracteres'),
  JWT_EXPIRES_IN: z.string().default('7d'),

  BYOK_MASTER_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'BYOK_MASTER_KEY debe ser 64 hex chars (32 bytes)'),

  PLAN_FREE_DAILY: z.coerce.number().int().positive().default(100),
  PLAN_STARTER_MONTHLY: z.coerce.number().int().positive().default(10000),
  PLAN_PRO_MONTHLY: z.coerce.number().int().positive().default(100000),
});

function loadEnv() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    // eslint-disable-next-line no-console
    console.error(`[env] Configuración inválida:\n${issues}`);
    process.exit(1);
  }
  return parsed.data;
}

export const env = loadEnv();
export default env;
