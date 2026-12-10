// caas/dashboard/src/pages/Tools.jsx
import { useState } from 'react';
import { Wrench, Play } from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';

export default function Tools() {
  const { push } = useToast();
  const tools = useFetch(() => api.listTools(), []);
  const [text, setText] = useState('');
  const [hints, setHints] = useState('');
  const [running, setRunning] = useState(false);
  const [out, setOut] = useState(null);

  const run = async (e) => {
    e.preventDefault();
    setRunning(true);
    setOut(null);
    try {
      const res = await api.executeTool({
        text,
        toolHints: hints
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setOut(res);
      push(res.dispatched ? 'Tool ejecutada' : 'Sin tool aplicable', res.dispatched ? 'success' : 'info');
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setRunning(false);
    }
  };

  const toolList = tools.data?.tools || tools.data?.items || [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Tools</h1>
        <p className="text-sm text-slate-500">
          Herramientas del cerebro. Se invocan con <code>tryDispatch</code> sobre texto + hints.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <Wrench size={14} /> Disponibles
          </h2>
          {tools.loading && <LoadingBlock />}
          {tools.error && <ErrorBlock error={tools.error} onRetry={tools.reload} />}
          {!tools.loading && toolList.length === 0 && (
            <EmptyState
              title="Sin tools registradas"
              hint="El cerebro puede no exponer ToolDispatcher todavía."
            />
          )}
          {toolList.length > 0 && (
            <ul className="space-y-1 text-sm">
              {toolList.map((t, i) => (
                <li
                  key={i}
                  className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-800"
                >
                  <span className="font-medium">{t.name || t.id || String(t)}</span>
                  {t.description && (
                    <span className="truncate text-xs text-slate-500">{t.description}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <form onSubmit={run} className="card space-y-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Play size={14} /> Ejecutar
          </h2>
          <div>
            <label className="label">Texto</label>
            <textarea
              className="input min-h-[100px]"
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Ej. Busca en la web el precio del bitcoin"
              required
            />
          </div>
          <div>
            <label className="label">Tool hints (coma-separados)</label>
            <input
              className="input font-mono text-xs"
              value={hints}
              onChange={(e) => setHints(e.target.value)}
              placeholder="web_search, calculator"
            />
          </div>
          <button className="btn-primary w-full" disabled={running}>
            {running ? 'Ejecutando…' : 'Ejecutar'}
          </button>
          {out && (
            <div className="rounded-lg bg-slate-100 p-2 text-xs dark:bg-slate-800">
              <pre className="max-h-64 overflow-auto">{JSON.stringify(out, null, 2)}</pre>
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
