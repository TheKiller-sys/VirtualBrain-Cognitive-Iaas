// caas/dashboard/src/pages/Reasoning.jsx
import { useState } from 'react';
import { GitBranch, Play, RefreshCw } from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';
import { fmtRelative } from '../lib/format.js';

export default function Reasoning() {
  const { push } = useToast();
  const autonomy = useFetch(() => api.autonomyState(), []);
  const rules = useFetch(() => api.listRules(20), []);
  const [triggering, setTriggering] = useState(false);
  const [lastTrigger, setLastTrigger] = useState(null);

  const trigger = async (kind) => {
    setTriggering(true);
    try {
      const res = await api.autonomyTrigger({ kind });
      setLastTrigger(res);
      push(`Trigger "${kind}" ejecutado`, 'success');
      autonomy.reload();
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setTriggering(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Reasoning</h1>
        <p className="text-sm text-slate-500">
          Estado del subsistema de razonamiento y reglas causales aprendidas.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="card lg:col-span-1">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <GitBranch size={14} /> Autonomía
          </h2>
          {autonomy.loading && <LoadingBlock />}
          {autonomy.error && <ErrorBlock error={autonomy.error} onRetry={autonomy.reload} />}
          {autonomy.data && (
            <div className="space-y-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Disponible</span>
                <span
                  className={`badge ${
                    autonomy.data.available
                      ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                      : 'bg-slate-500/15 text-slate-500'
                  }`}
                >
                  {autonomy.data.available ? 'sí' : 'no'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Sesiones</span>
                <span>{autonomy.data.sessions?.length ?? 0}</span>
              </div>
              {autonomy.data.recentEvents &&
                Object.entries(autonomy.data.recentEvents).map(([k, v]) => (
                  <div key={k} className="flex items-center justify-between">
                    <span className="text-slate-500">{k}</span>
                    <span className="font-mono text-xs">{v}</span>
                  </div>
                ))}

              <div className="border-t border-slate-200 pt-3 dark:border-slate-800">
                <p className="mb-2 text-xs font-medium uppercase text-slate-500">Triggers</p>
                <div className="flex flex-wrap gap-1">
                  {['thought', 'initiative', 'reflection'].map((k) => (
                    <button
                      key={k}
                      onClick={() => trigger(k)}
                      className="btn-ghost !px-2 !py-1 text-xs"
                      disabled={triggering}
                    >
                      <Play size={10} /> {k}
                    </button>
                  ))}
                </div>
              </div>

              {lastTrigger && (
                <div className="rounded-lg bg-slate-100 p-2 text-xs dark:bg-slate-800">
                  <pre className="overflow-x-auto">{JSON.stringify(lastTrigger, null, 2)}</pre>
                </div>
              )}

              <button
                onClick={() => autonomy.reload()}
                className="btn-ghost w-full !py-1 text-xs"
              >
                <RefreshCw size={10} /> Refrescar
              </button>
            </div>
          )}
        </div>

        <div className="card lg:col-span-2">
          <h2 className="mb-3 text-sm font-semibold">Reglas causales aprendidas</h2>
          {rules.loading && <LoadingBlock />}
          {rules.error && <ErrorBlock error={rules.error} onRetry={rules.reload} />}
          {rules.data?.items?.length === 0 && (
            <EmptyState
              title="Sin reglas causales"
              hint="Alimenta el cerebro con observaciones o extrae reglas desde símbolos."
            />
          )}
          {rules.data?.items?.length > 0 && (
            <div className="overflow-x-auto">
              <table className="table-base">
                <thead>
                  <tr>
                    <th>Antecedente</th>
                    <th>Consecuente</th>
                    <th>Confianza</th>
                    <th>Evidencia</th>
                    <th>Actualizada</th>
                  </tr>
                </thead>
                <tbody>
                  {rules.data.items.map((r) => (
                    <tr key={r.id}>
                      <td className="font-mono text-xs">{r.antecedent}</td>
                      <td className="font-mono text-xs">{r.consequent}</td>
                      <td>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-16 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                            <div
                              className="h-full bg-brand-500"
                              style={{ width: `${Math.round(Number(r.confidence) * 100)}%` }}
                            />
                          </div>
                          <span className="text-xs">{Number(r.confidence).toFixed(2)}</span>
                        </div>
                      </td>
                      <td className="text-xs">{r.evidence_count}</td>
                      <td className="text-xs text-slate-500">{fmtRelative(r.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
