// caas/scripts/migrate.js
// Runner idempotente: aplica los .sql de src/db/migrations en orden.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, closePool } from '../src/db/postgres.js';
import { logger } from '../src/utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, '..', 'src', 'db', 'migrations');

async function ensureMigrationsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function applied() {
  const res = await pool.query('SELECT name FROM _migrations');
  return new Set(res.rows.map((r) => r.name));
}

async function run() {
  await ensureMigrationsTable();
  const done = await applied();
  const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

  let count = 0;
  for (const file of files) {
    if (done.has(file)) {
      logger.info({ file }, 'migración ya aplicada');
      continue;
    }
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO _migrations(name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      logger.info({ file }, 'migración aplicada');
      count++;
    } catch (err) {
      await client.query('ROLLBACK');
      logger.error({ err, file }, 'migración falló');
      throw err;
    } finally {
      client.release();
    }
  }
  logger.info({ applied: count, total: files.length }, 'migraciones completadas');
}

run()
  .then(() => closePool())
  .then(() => process.exit(0))
  .catch(async (err) => {
    logger.error({ err }, 'migrate falló');
    await closePool().catch(() => {});
    process.exit(1);
  });
