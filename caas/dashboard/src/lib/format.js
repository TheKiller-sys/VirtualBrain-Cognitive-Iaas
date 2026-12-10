// caas/dashboard/src/lib/format.js
export function fmtNumber(n) {
  if (n === null || n === undefined) return '—';
  if (n === Number.MAX_SAFE_INTEGER) return '∞';
  if (typeof n !== 'number') return String(n);
  return new Intl.NumberFormat('es-ES').format(n);
}

export function fmtDate(d) {
  if (!d) return '—';
  try {
    return new Intl.DateTimeFormat('es-ES', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(d));
  } catch {
    return String(d);
  }
}

export function fmtRelative(d) {
  if (!d) return '—';
  const diff = Date.now() - new Date(d).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 60) return `hace ${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `hace ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `hace ${h}h`;
  const dd = Math.floor(h / 24);
  return `hace ${dd}d`;
}

export function pct(used, limit) {
  if (!limit || limit === Number.MAX_SAFE_INTEGER) return 0;
  return Math.min(100, Math.round((used / limit) * 100));
}
