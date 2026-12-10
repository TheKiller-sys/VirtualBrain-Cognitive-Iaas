// caas/dashboard/src/pages/BrainStudio.jsx
import { useEffect, useState } from 'react';
import { Save, Plus, X } from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { LoadingBlock, ErrorBlock } from '../components/Spinner.jsx';

export default function BrainStudio() {
  const { push } = useToast();
  const identity = useFetch(() => api.getIdentity(), []);
  const [form, setForm] = useState({ name: '', persona: '', values: [], traits: {}, style: {} });
  const [newValue, setNewValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (identity.data?.identity) {
      const id = identity.data.identity;
      setForm({
        name: id.name || '',
        persona: id.persona || '',
        values: Array.isArray(id.values) ? id.values : [],
        traits: id.traits || {},
        style: id.style || {},
      });
      setDirty(false);
    }
  }, [identity.data]);

  const update = (patch) => {
    setForm((f) => ({ ...f, ...patch }));
    setDirty(true);
  };

  const addValue = () => {
    const v = newValue.trim();
    if (!v || form.values.includes(v)) return;
    update({ values: [...form.values, v] });
    setNewValue('');
  };

  const removeValue = (v) => update({ values: form.values.filter((x) => x !== v) });

  const save = async () => {
    setSaving(true);
    try {
      await api.putIdentity({
        name: form.name || null,
        persona: form.persona || null,
        values: form.values,
        traits: form.traits,
        style: form.style,
      });
      push('Identidad guardada', 'success');
      setDirty(false);
      identity.reload();
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  if (identity.loading) return <LoadingBlock label="Cargando identidad…" />;
  if (identity.error) return <ErrorBlock error={identity.error} onRetry={identity.reload} />;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Brain Studio</h1>
          <p className="text-sm text-slate-500">
            Define la identidad del cerebro: nombre, persona, valores y rasgos.
          </p>
        </div>
        <button className="btn-primary" onClick={save} disabled={saving || !dirty}>
          <Save size={14} /> {saving ? 'Guardando…' : dirty ? 'Guardar cambios' : 'Sin cambios'}
        </button>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card space-y-4">
          <div>
            <label className="label">Nombre del cerebro</label>
            <input
              className="input"
              value={form.name}
              onChange={(e) => update({ name: e.target.value })}
              placeholder="Ej. Aether"
              maxLength={120}
            />
          </div>
          <div>
            <label className="label">Persona</label>
            <textarea
              className="input min-h-[200px]"
              value={form.persona}
              onChange={(e) => update({ persona: e.target.value })}
              placeholder="Describe cómo debe hablar, qué tono usar, qué evitar…"
              maxLength={8000}
            />
            <p className="mt-1 text-xs text-slate-500">{form.persona.length} / 8000</p>
          </div>
        </div>

        <div className="space-y-4">
          <div className="card">
            <h2 className="mb-3 text-sm font-semibold">Valores</h2>
            <div className="mb-3 flex flex-wrap gap-2">
              {form.values.length === 0 && (
                <p className="text-sm text-slate-500">Sin valores definidos.</p>
              )}
              {form.values.map((v) => (
                <span
                  key={v}
                  className="badge gap-1 bg-brand-500/15 text-brand-600 dark:text-brand-400"
                >
                  {v}
                  <button onClick={() => removeValue(v)} className="opacity-60 hover:opacity-100">
                    <X size={10} />
                  </button>
                </span>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                className="input"
                value={newValue}
                onChange={(e) => setNewValue(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), addValue())}
                placeholder="Ej. honestidad, precisión…"
                maxLength={120}
              />
              <button className="btn-ghost" onClick={addValue} type="button">
                <Plus size={14} />
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-500">Máximo 32 valores.</p>
          </div>

          <div className="card">
            <h2 className="mb-3 text-sm font-semibold">Rasgos (JSON)</h2>
            <textarea
              className="input min-h-[120px] font-mono text-xs"
              value={JSON.stringify(form.traits, null, 2)}
              onChange={(e) => {
                try {
                  update({ traits: JSON.parse(e.target.value) });
                } catch {
                  /* ignorar JSON inválido mientras escribe */
                }
              }}
            />
            <p className="mt-1 text-xs text-slate-500">
              Objeto libre. Ej. {`{"curiosidad": 0.8, "formalidad": 0.3}`}
            </p>
          </div>

          <div className="card">
            <h2 className="mb-3 text-sm font-semibold">Estilo (JSON)</h2>
            <textarea
              className="input min-h-[100px] font-mono text-xs"
              value={JSON.stringify(form.style, null, 2)}
              onChange={(e) => {
                try {
                  update({ style: JSON.parse(e.target.value) });
                } catch {
                  /* ignorar */
                }
              }}
            />
          </div>
        </div>
      </div>

      {identity.data?.identity?.updated_at && (
        <p className="text-xs text-slate-500">
          Última actualización: {new Date(identity.data.identity.updated_at).toLocaleString('es-ES')}
        </p>
      )}
    </div>
  );
}
