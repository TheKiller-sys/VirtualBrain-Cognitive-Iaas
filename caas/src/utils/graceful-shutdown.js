// caas/src/utils/graceful-shutdown.js
// Cierre ordenado: deja de aceptar conexiones, espera requests en vuelo,
// cierra pool de Postgres y Redis, y sale con código 0.
// También captura unhandledRejection y uncaughtException.
import { logger } from './logger.js';
import { SHUTDOWN_GRACE_MS } from '../config/limits.js';

let shuttingDown = false;
const cleanupFns = [];

/** Registra una función de limpieza. Se ejecutan en orden inverso al registro. */
export function onShutdown(fn) {
  if (typeof fn === 'function') cleanupFns.push(fn);
}

async function runCleanup() {
  for (const fn of cleanupFns.reverse()) {
    try {
      await fn();
    } catch (err) {
      logger.warn({ err }, 'graceful-shutdown: limpieza falló');
    }
  }
}

/**
 * Instala los handlers de cierre. Idempotente.
 * @param {import('http').Server} server
 * @param {{name?: string}} opts
 */
export function setupGracefulShutdown(server, { name = 'cerebro-caas' } = {}) {
  const shutdown = async (signal, code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, graceMs: SHUTDOWN_GRACE_MS }, 'graceful-shutdown: iniciando');

    const forceTimer = setTimeout(() => {
      logger.error('graceful-shutdown: grace expirado, salida forzada');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    forceTimer.unref?.();

    try {
      await new Promise((resolve) => {
        if (!server || typeof server.close !== 'function') return resolve();
        server.close(() => resolve());
        // Corta keep-alives idle para que close() no se quede colgado.
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      });
      logger.info('graceful-shutdown: servidor HTTP cerrado');

      await runCleanup();
      logger.info('graceful-shutdown: recursos liberados');

      clearTimeout(forceTimer);
      logger.info({ name }, 'graceful-shutdown: salida limpia');
      process.exit(code);
    } catch (err) {
      logger.error({ err }, 'graceful-shutdown: error en el cierre');
      clearTimeout(forceTimer);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));

  process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'unhandledRejection');
    shutdown('unhandledRejection', 1);
  });

  process.on('uncaughtException', (err) => {
    logger.error({ err }, 'uncaughtException');
    shutdown('uncaughtException', 1);
  });

  return shutdown;
}

export function isShuttingDown() {
  return shuttingDown;
}
