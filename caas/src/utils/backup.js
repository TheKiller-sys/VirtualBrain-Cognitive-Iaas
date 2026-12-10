// caas/src/utils/backup.js
// Backup de Postgres con pg_dump. Sube a S3 si hay credenciales; si no,
// deja el archivo en disco. Registra cada ejecución en la tabla backups.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { env } from '../config/env.js';
import { query } from '../db/postgres.js';
import { logger } from './logger.js';
import { backupRunsTotal } from './metrics.js';
import { sendAlert } from './alerts.js';

const BACKUP_DIR = process.env.BACKUP_DIR || './backups';
const RETENTION_DAYS = Number(process.env.BACKUP_RETENTION_DAYS || 7);

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

/**
 * Ejecuta pg_dump comprimido con gzip.
 * @returns {Promise<{path:string, size:number}>}
 */
export function runPgDump(destPath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-h', env.PGHOST,
      '-p', String(env.PGPORT),
      '-U', env.PGUSER,
      '-d', env.PGDATABASE,
      '--no-owner',
      '--no-acl',
      '--clean',
      '--if-exists',
    ];
    const child = spawn('pg_dump', args, {
      env: { ...process.env, PGPASSWORD: env.PGPASSWORD },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    const out = createWriteStream(destPath);
    pipeline(child.stdout, createGzip({ level: 9 }), out)
      .then(() => {
        if (child.exitCode !== 0) {
          reject(new Error(`pg_dump exit ${child.exitCode}: ${stderr.slice(0, 400)}`));
        } else {
          resolve({ path: destPath });
        }
      })
      .catch(reject);

    child.on('error', (err) => reject(new Error(`pg_dump no disponible: ${err.message}`)));
  });
}

/** Sube a S3 con AWS CLI si está configurado. Devuelve la ubicación final. */
async function uploadToS3(localPath, filename) {
  const bucket = process.env.S3_BACKUP_BUCKET;
  if (!bucket) return { location: localPath, uploaded: false };

  const key = `backups/${filename}`;
  const location = `s3://${bucket}/${key}`;

  await new Promise((resolve, reject) => {
    const child = spawn('aws', ['s3', 'cp', localPath, location, '--only-show-errors'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', (err) => reject(new Error(`aws cli no disponible: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`aws s3 cp exit ${code}: ${stderr.slice(0, 300)}`));
    });
  });

  return { location, uploaded: true };
}

/**
 * Backup completo: dump → comprimir → subir → registrar → alertar si falla.
 */
export async function runBackup({ triggeredBy = 'cron' } = {}) {
  await mkdir(BACKUP_DIR, { recursive: true });
  const filename = `cerebro_${timestamp()}.sql.gz`;
  const localPath = join(BACKUP_DIR, filename);

  const ins = await query(
    `INSERT INTO backups (filename, location, status) VALUES ($1,$2,'pending') RETURNING id`,
    [filename, localPath]
  );
  const id = ins.rows[0].id;

  try {
    await runPgDump(localPath);
    const st = await stat(localPath);
    const { location, uploaded } = await uploadToS3(localPath, filename);

    await query(
      `UPDATE backups SET status='completed', size_bytes=$1, location=$2, finished_at=NOW() WHERE id=$3`,
      [st.size, location, id]
    );
    backupRunsTotal.inc({ status: 'completed' });
    logger.info({ id, filename, size: st.size, uploaded, triggeredBy }, 'backup completado');
    return { id, filename, size: st.size, location, uploaded };
  } catch (err) {
    await query(`UPDATE backups SET status='failed', error=$1, finished_at=NOW() WHERE id=$2`, [
      err.message.slice(0, 1000),
      id,
    ]);
    backupRunsTotal.inc({ status: 'failed' });
    logger.error({ err, id }, 'backup falló');
    await sendAlert({
      title: 'Backup de Cerebro CaaS falló',
      message: err.message,
      severity: 'critical',
      fields: { filename, triggeredBy },
    });
    throw err;
  }
}

/** Borra backups locales más antiguos que la retención. */
export async function pruneOldBackups() {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000);
  const r = await query(
    `SELECT id, filename FROM backups WHERE started_at < $1 AND status = 'completed'`,
    [cutoff]
  );
  let removed = 0;
  for (const row of r.rows) {
    try {
      await unlink(join(BACKUP_DIR, row.filename));
      removed++;
    } catch {
      // el archivo ya no está en disco (subido a S3): no es error
    }
  }
  await query(`DELETE FROM backups WHERE started_at < $1`, [cutoff]);
  logger.info({ removed, retentionDays: RETENTION_DAYS }, 'prune de backups');
  return removed;
}

export async function listBackups(limit = 20) {
  const r = await query(
    `SELECT id, filename, size_bytes, location, status, error, started_at, finished_at
       FROM backups ORDER BY started_at DESC LIMIT $1`,
    [limit]
  );
  return r.rows;
}
