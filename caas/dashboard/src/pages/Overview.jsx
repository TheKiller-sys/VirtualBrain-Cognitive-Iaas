// caas/dashboard/src/pages/Overview.jsx
import { Activity, Database, KeyRound, Zap, TrendingUp, Server } from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useAuth } from '../contexts/AuthContext.jsx';
import { LoadingBlock, ErrorBlock } from '../components/Spinner.jsx';
import { fmtNumber, fmtRelative, pct } from '../lib/format.js';

function Stat({ icon: Icon, label, value, hint, tone = 'brand' }) {
  const tones = {
    brand: 'bg-brand-500/10 text-brand-600 dark:text-brand-400',
    emerald: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    violet: 'bg-violet-500/10 text-violet-600 dark:text-violet-400',
    amber: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
  };
  return (
    <div className="card">
      <div className="flex items-start justify-between">
        <div>
          <p className="text-xs uppercase tracking-wide text-slate-500">{label}</p>
          <p className="mt-1 text-2xl font-semibold">{value}</p>
          {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
        </div>
        <div className={`rounded-lg p-2 ${tones[tone]}`}>
          <Icon size={18} />
        </div>
      </div>
    </div>
  );
}

export default function Overview() {
  const { tenant, plan } = useAuth();
  const quota = useFetch(() => api.quota(), []);
  const usage = useFetch(() => api.usage(7), []);
  const health = useFetch(() => api.health(), []);
  const memStats = useFetch(() => api.memoryStats(), []);
  const sessions = useFetch(() => api.listSessions(false), []);

  const used = quota.data?.used ?? 0;
  const limit = quota.data?.limit ?? plan?.limit ?? 0;
  const usedPct = pct(used, limit);

  const chartData = (usage.data?.breakdown || []).slice(0, 8).map((r) => ({
    name: `${r.method} ${r.endpoint}`.replace('/v1/', ''),
    calls: r.calls,
  }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Overview</h1>
        <p className="text-sm text-slate-500">
          {tenant?.name || tenant?.email} · plan <strong>{tenant?.plan}</strong>
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          icon={Zap}
          label="Cuota usada"
          value={`${fmtNumber(used)} / ${fmtNumber(limit)}`}
          hint={`${usedPct}% de la ventana ${quota.data?.window || plan?.window || ''}`}
          tone="brand"
        />
        <Stat
          icon={Activity}
          label="Llamadas API (7d)"
          value={fmtNumber(usage.data?.totalCalls ?? 0)}
          hint={`${usage.data?.breakdown?.length || 0} endpoints distintos`}
          tone="violet"
        />
        <Stat
          icon={Database}
          label="Memorias"
          value={fmtNumber(memStats.data?.total ?? 0)}
          hint={memStats.data?.byKind ? Object.keys(memStats.data.byKind).length + ' tipos' : undefined}
          tone="emerald"
        />
        <Stat
          icon={KeyRound}
          label="Sesiones activas"
          value={fmtNumber(sessions.data?.sessions?.length ?? 0)}
          hint={sessions.data?.sessions?.[0] ? `última ${fmtRelative(sessions.data.sessions[0].updated_at)}` : 'Sin sesiones'}
          tone="amber"
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="card lg:col-span-2">
          <h2 className="mb-3 text-sm font-semibold">Top endpoints (7 días)</h2>
          {usage.loading && <LoadingBlock />}
          {usage.error && <ErrorBlock error={usage.error} onRetry={usage.reload} />}
          {!usage.loading && !usage.error && chartData.length === 0 && (
            <p className="py-8 text-center text-sm text-slate-500">Sin tráfico aún.</p>
          )}
          {chartData.length > 0 && (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData} margin={{ left: -20, right: 8, top: 8 }}>
                  <defs>
                    <linearGradient id="calls" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#3366ff" stopOpacity={0.6} />
                      <stop offset="100%" stopColor="#3366ff" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#33415533" />
                  <XAxis dataKey="name" tick={{ fontSize: 10 }} interval={0} angle={-20} height={50} />
                  <YAxis tick={{ fontSize: 10 }} />
                  <Tooltip
                    contentStyle={{
                      background: '#0f172a',
                      border: '1px solid #334155',
                      borderRadius: 8,
                      fontSize: 12,
                    }}
                  />
                  <Area type="monotone" dataKey="calls" stroke="#3366ff" fill="url(#calls)" />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div className="card">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <Server size={14} /> Salud del sistema
          </h2>
          {health.loading && <LoadingBlock />}
          {health.error && <ErrorBlock error={health.error} onRetry={health.reload} />}
          {health.data && (
            <ul className="space-y-2 text-sm">
              <li className="flex items-center justify-between">
                <span className="text-slate-500">Estado</span>
                <span
                  className={`badge ${
                    health.data.status === 'ok'
                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                      : 'bg-amber-500/15 text-amber-600'
                  }`}
                >
                  {health.data.status}
                </span>
              </li>
              <li className="flex items-center justify-between">
                <span className="text-slate-500">Postgres</span>
                <span>{health.data.services?.postgres ? '✅' : '❌'}</span>
              </li>
              <li className="flex items-center justify-between">
                <span className="text-slate-500">Redis</span>
                <span>{health.data.services?.redis ? '✅' : '❌'}</span>
              </li>
              <li className="flex items-center justify-between">
                <span className="text-slate-500">Uptime</span>
                <span className="font-mono text-xs">
                  {Math.floor((health.data.uptime || 0) / 60)} min
                </span>
              </li>
              <li className="flex items-center justify-between">
                <span className="text-slate-500">Versión</span>
                <span className="font-mono text-xs">{health.data.version}</span>
              </li>
            </ul>
          )}

          <div className="mt-4 border-t border-slate-200 pt-3 dark:border-slate-800">
            <p className="mb-2 flex items-center gap-1 text-xs text-slate-500">
              <TrendingUp size={12} /> Cuota
            </p>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
              <div
                className={`h-full transition-all ${
                  usedPct > 90 ? 'bg-red-500' : usedPct > 70 ? 'bg-amber-500' : 'bg-brand-500'
                }`}
                style={{ width: `${usedPct}%` }}
              />
            </div>
            <p className="mt-1 text-xs text-slate-500">
              {quota.data?.resetAt ? `Reset ${fmtRelative(quota.data.resetAt)}` : ''}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
