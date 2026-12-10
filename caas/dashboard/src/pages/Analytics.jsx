// caas/dashboard/src/pages/Analytics.jsx
import { useState } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  PieChart,
  Pie,
  Cell,
  Legend,
} from 'recharts';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';
import { fmtNumber } from '../lib/format.js';

const COLORS = ['#3366ff', '#8b5cf6', '#10b981', '#f59e0b', '#ef4444', '#06b6d4'];

export default function Analytics() {
  const [days, setDays] = useState(7);
  const usage = useFetch(() => api.usage(days), [days]);
  const quota = useFetch(() => api.quota(), []);

  const breakdown = usage.data?.breakdown || [];
  const latencyData = breakdown
    .filter((r) => r.avg_latency_ms)
    .slice(0, 10)
    .map((r) => ({
      name: `${r.method} ${r.endpoint}`.replace('/v1/', ''),
      ms: r.avg_latency_ms,
    }));
  const pieData = breakdown.slice(0, 6).map((r) => ({
    name: `${r.method} ${r.endpoint}`.replace('/v1/', ''),
    value: r.calls,
  }));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Analytics</h1>
          <p className="text-sm text-slate-500">
            {fmtNumber(usage.data?.totalCalls ?? 0)} llamadas en {days} días.
          </p>
        </div>
        <select
          className="input w-40"
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
        >
          <option value={1}>Últimas 24h</option>
          <option value={7}>7 días</option>
          <option value={30}>30 días</option>
          <option value={90}>90 días</option>
        </select>
      </div>

      {usage.loading && <LoadingBlock />}
      {usage.error && <ErrorBlock error={usage.error} onRetry={usage.reload} />}

      {!usage.loading && !usage.error && breakdown.length === 0 && (
        <EmptyState
          title="Sin datos de uso"
          hint="Haz algunas llamadas a la API y vuelve aquí."
        />
      )}

      {breakdown.length > 0 && (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="card">
              <h2 className="mb-3 text-sm font-semibold">Llamadas por endpoint</h2>
              <div className="h-72">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={latencyData.length ? latencyData : pieData} margin={{ left: -20 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#33415533" />
                    <XAxis dataKey="name" tick={{ fontSize: 9 }} angle={-25} height={60} interval={0} />
                    <YAxis tick={{ fontSize: 10 }} />
                    <Tooltip
                      contentStyle={{
                        background: '#0f172a',
                        border: '1px solid #334155',
                        borderRadius: 8,
                        fontSize: 12,
                      }}
                    />
                    <Bar dataKey={latencyData.length ? 'ms' : 'value'} fill="#3366ff" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="card">
              <h2 className="mb-3 text-sm font-semibold">Distribución de tráfico</h2>
              <div className="h-72">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={pieData}
                      dataKey="value"
                      nameKey="name"
                      cx="50%"
                      cy="50%"
                      outerRadius={90}
                      label={({ percent }) => `${(percent * 100).toFixed(0)}%`}
                    >
                      {pieData.map((_, i) => (
                        <Cell key={i} fill={COLORS[i % COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip
                      contentStyle={{
                        background: '#0f172a',
                        border: '1px solid #334155',
                        borderRadius: 8,
                        fontSize: 12,
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: 10 }} />
                  </PieChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          <div className="card">
            <h2 className="mb-3 text-sm font-semibold">Detalle por endpoint</h2>
            <div className="overflow-x-auto">
              <table className="table-base">
                <thead>
                  <tr>
                    <th>Método</th>
                    <th>Endpoint</th>
                    <th>Llamadas</th>
                    <th>Latencia media</th>
                    <th>Máx status</th>
                  </tr>
                </thead>
                <tbody>
                  {breakdown.map((r, i) => (
                    <tr key={i}>
                      <td className="font-mono text-xs">{r.method}</td>
                      <td className="font-mono text-xs">{r.endpoint}</td>
                      <td>{fmtNumber(r.calls)}</td>
                      <td>{r.avg_latency_ms ? `${r.avg_latency_ms} ms` : '—'}</td>
                      <td>
                        <span
                          className={`badge ${
                            r.max_status >= 500
                              ? 'bg-red-500/15 text-red-600'
                              : r.max_status >= 400
                                ? 'bg-amber-500/15 text-amber-600'
                                : 'bg-emerald-500/15 text-emerald-600'
                          }`}
                        >
                          {r.max_status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {quota.data && (
        <div className="card">
          <h2 className="mb-3 text-sm font-semibold">Cuota actual</h2>
          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-slate-500">Usado</dt>
              <dd className="font-mono">{fmtNumber(quota.data.used)}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Límite</dt>
              <dd className="font-mono">{fmtNumber(quota.data.limit)}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Restante</dt>
              <dd className="font-mono">{fmtNumber(quota.data.remaining)}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Ventana</dt>
              <dd>{quota.data.window}</dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}
