// caas/dashboard/src/pages/Memory.jsx
import { useState } from 'react';
import { Search, Plus, Trash2, Database } from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';
import { fmtDate } from '../lib/format.js';

const KINDS = ['episodic', 'semantic', 'procedural', 'identity'];

export default function Memory() {
  const { push } = useToast();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState(null);
  const [form, setForm] = useState({ content: '', kind: 'episodic', importance: 0.5 });
  const [saving, setSaving] = useState(false);

  const stats = useFetch(() => api.memoryStats(), []);

  const doSearch = async (e) => {
    e?.preventDefault();
    setSearching(true);
    try {
      const res = await api.searchMemory(q, { kind: kind || undefined, limit: 30 });
      setResults(res.items);
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setSearching(false);
    }
  };

  const create = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.storeMemory({
        content: form.content,
        kind: form.kind,
        importance: Number(form.importance),
      });
      push('Memoria guardada', 'success');
      setForm({ content: '', kind: 'episodic', importance: 0.5 });
      stats.reload();
      if (results) doSearch();
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id) => {
    if (!confirm('¿Eliminar esta memoria?')) return;
    try {
      await api.deleteMemory(id);
      push('Memoria eliminada', 'success');
      setResults((r) => r?.filter((x) => x.id !== id) || null);
      stats.reload();
    } catch (err) {
      push(err.message, 'error');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Memory</h1>
          <p className="text-sm text-slate-500">Memoria episódica, semántica, procedimental e identidad.</p>
        </div>
        {stats.data && (
          <div className="flex gap-2 text-xs">
            <span className="badge bg-brand-500/15 text-brand-600 dark:text-brand-400">
              {stats.data.total ?? 0} total
            </span>
            {Object.entries(stats.data.byKind || {}).map(([k, v]) => (
              <span key={k} className="badge bg-slate-500/15 text-slate-600 dark:text-slate-300">
                {k}: {v}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="card lg:col-span-2">
          <form onSubmit={doSearch} className="flex flex-col gap-2 sm:flex-row">
            <div className="relative flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                className="input pl-9"
                placeholder="Buscar en memoria…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
            <select className="input sm:w-40" value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">Todos</option>
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            <button className="btn-primary" disabled={searching}>
              {searching ? 'Buscando…' : 'Buscar'}
            </button>
          </form>

          <div className="mt-4">
            {results === null && (
              <EmptyState
                title="Busca o lista memorias"
                hint="Escribe una consulta y pulsa Buscar. Sin consulta devuelve las más recientes."
              />
            )}
            {results && results.length === 0 && (
              <EmptyState title="Sin resultados" hint="Prueba otra consulta o guarda una memoria nueva." />
            )}
            {results && results.length > 0 && (
              <ul className="space-y-2">
                {results.map((m) => (
                  <li
                    key={m.id}
                    className="rounded-lg border border-slate-200 p-3 dark:border-slate-800"
                  >
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="badge bg-brand-500/15 text-brand-600 dark:text-brand-400">
                          {m.kind}
                        </span>
                        <span className="text-xs text-slate-500">
                          imp {Number(m.importance).toFixed(2)}
                        </span>
                        {m.rank !== undefined && (
                          <span className="text-xs text-slate-400">
                            rank {Number(m.rank).toFixed(3)}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-slate-400">{fmtDate(m.created_at)}</span>
                        <button
                          onClick={() => remove(m.id)}
                          className="text-slate-400 hover:text-red-500"
                          title="Eliminar"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                    <p className="whitespace-pre-wrap text-sm">{m.content}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <form onSubmit={create} className="card space-y-3 self-start">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Plus size={14} /> Nueva memoria
          </h2>
          <div>
            <label className="label">Contenido</label>
            <textarea
              className="input min-h-[120px]"
              value={form.content}
              onChange={(e) => setForm({ ...form, content: e.target.value })}
              required
              maxLength={20000}
            />
          </div>
          <div>
            <label className="label">Tipo</label>
            <select
              className="input"
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value })}
            >
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">Importancia ({form.importance})</label>
            <input
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={form.importance}
              onChange={(e) => setForm({ ...form, importance: e.target.value })}
              className="w-full"
            />
          </div>
          <button className="btn-primary w-full" disabled={saving}>
            {saving ? 'Guardando…' : 'Guardar'}
          </button>
        </form>
      </div>

      {stats.loading && <LoadingBlock />}
      {stats.error && <ErrorBlock error={stats.error} onRetry={stats.reload} />}
    </div>
  );
}
