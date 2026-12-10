// Reinicia el backend en :5000 matando el proceso que ocupa el puerto.
// Uso: node scripts/restart.mjs
import { execSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function findPidOnPort(port) {
  try {
    const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes(`:${port}`)) continue;
      if (!/LISTENING/i.test(line)) continue;
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      if (/^\d+$/.test(pid)) return pid;
    }
  } catch {
    /* noop */
  }
  return null;
}

const pid = findPidOnPort(5000);
if (pid) {
  console.log(`[restart] matando PID ${pid} en :5000`);
  try {
    execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' });
  } catch {
    console.log('[restart] taskkill falló (¿ya muerto?)');
  }
} else {
  console.log('[restart] nada escuchando en :5000');
}

await new Promise((r) => setTimeout(r, 800));

const child = spawn(process.execPath, ['src/server.js'], {
  cwd: root,
  detached: true,
  stdio: 'ignore',
});
child.on('error', (err) => {
  console.error('[restart] no se pudo arrancar:', err.message);
  process.exit(1);
});
child.unref();
console.log(`[restart] backend arrancado PID ${child.pid}`);
