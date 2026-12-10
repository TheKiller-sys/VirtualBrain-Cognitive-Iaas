// caas/dashboard/src/pages/Symbols.jsx
import { useState } from 'react';
import { Activity, Plus, Zap } from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';
import { fmtRelative } from '../lib/format.js';

export default function Symbols() {
  const { push } = useToast();
  const symbols = useFetch(() => api.listSymbols(100), []);
  const [text, setText] = useState('');
  const [register, setRegister] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [extractOut, setExtractOut] = useState(null);

  const extract = async (e) => {
    e.preventDefault();
    setExtracting(true);
    try {
      const res = await api.extractSymbols({ text, register, domain: 'language' });
      setExtractOut(res);
      push(
        `Extraídos: ${res.extracted ?? 0} · candidatos: ${res.candidates?.length ?? 0}`,
        'success'
      );
      if (register) symbols.reload();
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setExtracting(false);
    }
  };

  const reinforce = async (id) => {
    try {
      await api.reinforceSymbol(id, { amount: 0.1 });
      push('Símbolo reforzado', 'success');
      symbols.reload();
    } catch (err) {
      push(err.message, 'error');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Symbols</h1>
        <p className="text-sm text-slate-500">
          Símbolos de la capa de abstracción (SAL). Necesitan 3 observaciones para formarse.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <form onSubmit={extract} className="card space-y-3 lg:col-span-1">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Plus size={14} /> Extraer
          </h2>
          <textarea
            className="input min-h-[160px]"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Texto para observar…"
            required
            maxLength={32000}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={register}
              onChange={(e) => setRegister(e.target.checked)}
            />
            Registrar candidatos como símbolos
          </label>
          <button className="btn-primary w-full" disabled={extracting}>
            {extracting ? 'Extrayendo…' : 'Extraer'}
          </button>
          {extractOut && (
            <div className="rounded-lg bg-slate-100 p-2 text-xs dark:bg-slate-800">
              <p>extraídos: {extractOut.extracted ?? 0}</p>
              <p>candidatos: {extractOut.candidates?.length ?? 0}</p>
              {extractOut.reason && <p className="text-slate-500">{extractOut.reason}</p>}
            </div>
          )}
        </form>

        <div className="card lg:col-span-2">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <Activity size={14} /> Símbolos ({symbols.data?.count ?? 0})
          </h2>
          {symbols.loading && <LoadingBlock />}
          {symbols.error && <ErrorBlock error={symbols.error} onRetry={symbols.reload} />}
          {symbols.data?.items?.length === 0 && (
            <EmptyState
              title="Sin símbolos"
              hint="Extrae con register=true o alimenta el cerebro para que se formen."
            />
          )}
          {symbols.data?.items?.length > 0 && (
            <div className="max-h-[500px] overflow-y-auto">
              <table className="table-base">
                <thead>
                  <tr>
                    <th>Nombre</th>
                    <th>Dominio</th>
                    <th>Fuerza</th>
                    <th>Usos</th>
                    <th>Actualizado</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {symbols.data.items.map((s) => (
                    <tr key={s.id}>
                      <td className="font-medium">{s.name}</td>
                      <td className="text-xs text-slate-500">{s.source_domain || '—'}</td>
                      <td>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-16 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                            <div
                              className="h-full bg-emerald-500"
                              style={{ width: `${Math.min(100, Number(s.strength) * 100)}%` }}
                            />
                          </div>
                          <span className="text-xs">{Number(s.strength).toFixed(2)}</span>
                        </div>
                      </td>
                      <td className="text-xs">{s.reinforced_count ?? 0}</td>
                      <td className="text-xs text-slate-500">{fmtRelative(s.updated_at)}</td>
                      <td className="text-right">
                        <button
                          onClick={() => reinforce(s.id)}
                          className="btn-ghost !px-2 !py-1"
                          title="Reforzar"
                        >
                          <Zap size={12} />
                        </button>
                      </td>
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
