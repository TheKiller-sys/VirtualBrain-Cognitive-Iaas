// caas/src/server.js
import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './utils/logger.js';
import { healthCheck as pgHealth, closePool } from './db/postgres.js';
import { connectRedis, closeRedis } from './db/redis.js';
import { brainPool } from './runtime/brain-pool.js';
import { runBackup, pruneOldBackups } from './utils/backup.js';
import { sendAlert } from './utils/alerts.js';
import { setupGracefulShutdown, onShutdown } from './utils/graceful-shutdown.js';
import {
  HTTP_REQUEST_TIMEOUT_MS,
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEPALIVE_TIMEOUT_MS,
} from './config/limits.js';

const SWEEP_INTERVAL_MS = Number(process.env.BRAIN_SWEEP_MS || 60000);
const BACKUP_INTERVAL_MS = Number(process.env.BACKUP_INTERVAL_MS || 24 * 3600 * 1000);

async function main() {
  const pg = await pgHealth().catch((err) => {
    logger.error({ err }, 'Postgres no disponible al arrancar');
    return false;
  });
  if (!pg) {
    logger.error('Sin Postgres no hay servicio. Revisa docker compose up -d.');
    process.exit(1);
  }

  const rd = await connectRedis()
    .then(() => true)
    .catch((err) => {
      logger.warn({ err }, 'Redis no disponible: rate limit degradado');
      return false;
    });

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info(
      { port: env.PORT, env: env.NODE_ENV, postgres: pg, redis: rd },
      'Cerebro CaaS escuchando'
    );
  });

  // Timeouts de socket: evita conexiones colgadas consumiendo slots.
  server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = HTTP_KEEPALIVE_TIMEOUT_MS;

  // Barrido periódico de cerebros inactivos.
  const sweeper = setInterval(() => {
    brainPool.sweepIdle().catch((err) => logger.warn({ err }, 'sweepIdle falló'));
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();

  // Backup automático cada 24h (configurable). Opt-in vía BACKUP_ENABLED=1.
  let backuper = null;
  if (process.env.BACKUP_ENABLED === '1') {
    backuper = setInterval(async () => {
      try {
        await runBackup({ triggeredBy: 'cron' });
        await pruneOldBackups();
      } catch (err) {
        logger.error({ err: err.message }, 'backup automático falló');
      }
    }, BACKUP_INTERVAL_MS);
    backuper.unref();
    logger.info({ intervalMs: BACKUP_INTERVAL_MS }, 'backup automático activo');
  }

  // Recursos a liberar en el cierre ordenado.
  onShutdown(() => {
    clearInterval(sweeper);
    if (backuper) clearInterval(backuper);
  });
  onShutdown(() => brainPool.drain());
  onShutdown(() => closeRedis());
  onShutdown(() => closePool());

  setupGracefulShutdown(server, { name: 'cerebro-caas' });

  // unhandledRejection se registra; el cierre lo gestiona graceful-shutdown.
  process.on('unhandledRejection', (reason) => {
    sendAlert({
      title: 'unhandledRejection en Cerebro CaaS',
      message: String(reason).slice(0, 500),
      severity: 'critical',
    }).catch(() => {});
  });
}

main().catch((err) => {
  logger.error({ err }, 'Arranque falló');
  process.exit(1);
});
