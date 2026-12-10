// caas/dashboard/src/pages/Logs.jsx
import { useState } from 'react';
import { ScrollText, RefreshCw, Search } from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';
import { fmtNumber } from '../lib/format.js';

export default function Logs() {
  const [days, setDays] = useState(7);
  const [filter, setFilter] = useState('');
  const usage = useFetch(() => api.usage(days), [days]);

  const rows = (usage.data?.breakdown || []).filter((r) => {
    if (!filter) return true;
    const s = `${r.method} ${r.endpoint}`.toLowerCase();
    return s.includes(filter.toLowerCase());
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Logs</h1>
          <p className="text-sm text-slate-500">
            Actividad de la API agregada por endpoint. Los logs crudos viven en el servidor (Pino).
          </p>
        </div>
        <div className="flex gap-2">
          <select
            className="input w-36"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            <option value={1}>24h</option>
            <option value={7}>7 días</option>
            <option value={30}>30 días</option>
          </select>
          <button className="btn-ghost" onClick={() => usage.reload()}>
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      <div className="card">
        <div className="mb-4 flex items-center gap-2">
          <div className="relative flex-1">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              className="input pl-9"
              placeholder="Filtrar por método o endpoint…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <span className="text-xs text-slate-500">
            {fmtNumber(usage.data?.totalCalls ?? 0)} llamadas totales
          </span>
        </div>

        {usage.loading && <LoadingBlock />}
        {usage.error && <ErrorBlock error={usage.error} onRetry={usage.reload} />}
        {!usage.loading && !usage.error && rows.length === 0 && (
          <EmptyState title="Sin registros" hint="Ajusta el filtro o el rango de fechas." />
        )}

        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="table-base">
              <thead>
                <tr>
                  <th>Método</th>
                  <th>Endpoint</th>
                  <th>Llamadas</th>
                  <th>Latencia media</th>
                  <th>Status máx</th>
                  <th>Salud</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const healthy = r.max_status < 400;
                  return (
                    <tr key={i}>
                      <td>
                        <span className="badge bg-slate-500/15 font-mono text-xs">{r.method}</span>
                      </td>
                      <td className="font-mono text-xs">{r.endpoint}</td>
                      <td>{fmtNumber(r.calls)}</td>
                      <td className="text-xs">{r.avg_latency_ms ?? '—'} ms</td>
                      <td className="text-xs">{r.max_status}</td>
                      <td>
                        <span
                          className={`badge ${
                            healthy
                              ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                              : 'bg-amber-500/15 text-amber-600'
                          }`}
                        >
                          {healthy ? 'ok' : 'revisar'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <ScrollText size={14} /> Logs estructurados del servidor
        </h2>
        <p className="text-sm text-slate-500">
          El backend emite JSON por stdout con Pino, ocultando <code>authorization</code>,{' '}
          <code>x-api-key</code> y <code>password</code>. Para verlos en producción:
        </p>
        <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-100 p-3 text-xs dark:bg-slate-800">
{`docker compose logs -f api | jq 'select(.level >= 40)'`}
        </pre>
      </div>
    </div>
  );
}
