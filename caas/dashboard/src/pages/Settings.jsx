// caas/dashboard/src/pages/Settings.jsx
import { useState, useMemo } from 'react';
import {
  Plus,
  Trash2,
  CheckCircle2,
  XCircle,
  Eye,
  EyeOff,
  Moon,
  Sun,
  Star,
  ExternalLink,
  RefreshCw,
  Pencil,
  X,
} from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useTheme } from '../contexts/ThemeContext.jsx';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';
import { fmtDate } from '../lib/format.js';

export default function Settings() {
  const { push } = useToast();
  const { tenant, plan } = useAuth();
  const { theme, toggle } = useTheme();

  const keys = useFetch(() => api.listByok(), []);
  const catalog = useFetch(() => api.byokProviders(), []);

  const providers = catalog.data?.providers || [];
  const keysList = keys.data?.keys || [];
  const defaultKey = keysList.find((k) => k.is_default) || null;

  const [form, setForm] = useState({
    provider: 'openai',
    apiKey: '',
    label: '',
    model: '',
    baseUrl: '',
    makeDefault: false,
  });
  const [show, setShow] = useState(false);
  const [saving, setSaving] = useState(false);
  const [validating, setValidating] = useState(null);
  const [editing, setEditing] = useState(null); // { id, label, model, baseUrl }

  const currentProvider = useMemo(
    () => providers.find((p) => p.id === form.provider) || null,
    [providers, form.provider]
  );

  const onProviderChange = (id) => {
    setForm((f) => ({
      ...f,
      provider: id,
      model: '',
      baseUrl: '',
    }));
  };


  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const body = {
        provider: form.provider,
        apiKey: form.apiKey,
        label: form.label || 'default',
        makeDefault: form.makeDefault || keysList.length === 0,
      };
      if (form.model) body.model = form.model;
      if (currentProvider?.requiresBaseUrl && form.baseUrl) body.baseUrl = form.baseUrl;

      const res = await api.saveByok(body);
      push(`Key de ${res.key.provider} guardada cifrada`, 'success');
      setForm({
        provider: form.provider,
        apiKey: '',
        label: '',
        model: '',
        baseUrl: '',
        makeDefault: false,
      });

      keys.reload();

      // Validación automática tras guardar: el usuario quiere saber si funciona.
      if (res.key?.id) {
        setValidating(res.key.id);
        try {
          const v = await api.validateByok(res.key.id);
          push(
            v.valid ? `Conexión verificada con ${v.provider}` : `Key guardada pero no válida: ${v.error}`,
            v.valid ? 'success' : 'error'
          );
        } catch (err) {
          push(`No se pudo verificar: ${err.message}`, 'error');
        } finally {
          setValidating(null);
          keys.reload();
        }
      }
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id) => {
    if (!confirm('¿Eliminar esta key? El chat dejará de usar este proveedor.')) return;
    try {
      await api.deleteByok(id);
      push('Key eliminada', 'success');
      keys.reload();
    } catch (err) {
      push(err.message, 'error');
    }
  };

  const validate = async (id) => {
    setValidating(id);
    try {
      const res = await api.validateByok(id);
      push(
        res.valid
          ? `Key válida (${res.latencyMs}ms)`
          : `Key inválida: ${res.error || 'sin detalle'}`,
        res.valid ? 'success' : 'error'
      );
      keys.reload();
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setValidating(null);
    }
  };

  const makeDefault = async (id) => {
    try {
      await api.setDefaultByok(id);
      push('Key marcada como predeterminada', 'success');
      keys.reload();
    } catch (err) {
      push(err.message, 'error');
    }
  };

  const saveEdit = async () => {
    if (!editing) return;
    try {
      const body = {};
      if (editing.label !== undefined) body.label = editing.label || 'default';
      if (editing.model) body.model = editing.model;
      if (editing.baseUrl) body.baseUrl = editing.baseUrl;
      await api.updateByok(editing.id, body);
      push('Key actualizada', 'success');
      setEditing(null);
      keys.reload();
    } catch (err) {
      push(err.message, 'error');
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Settings</h1>
        <p className="text-sm text-slate-500">Cuenta, proveedor LLM (BYOK) y preferencias.</p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card">
          <h2 className="mb-3 text-sm font-semibold">Cuenta</h2>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between">
              <dt className="text-slate-500">Email</dt>
              <dd>{tenant?.email}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-500">Nombre</dt>
              <dd>{tenant?.name || '—'}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-500">Plan</dt>
              <dd className="font-medium">{tenant?.plan}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-500">Límite</dt>
              <dd>
                {plan?.limit === Number.MAX_SAFE_INTEGER ? '∞' : plan?.limit} / {plan?.window}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-slate-500">Rate limit</dt>
              <dd>{plan?.rateLimitPerMin}/min</dd>
            </div>
          </dl>
        </div>

        <div className="card">
          <h2 className="mb-3 text-sm font-semibold">Apariencia</h2>
          <button onClick={toggle} className="btn-ghost w-full justify-start">
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            Cambiar a {theme === 'dark' ? 'claro' : 'oscuro'}
          </button>
          <p className="mt-2 text-xs text-slate-500">Se guarda en localStorage de este navegador.</p>
        </div>
      </div>

      <div className="card">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-sm font-semibold">Proveedor LLM (BYOK)</h2>
          {defaultKey && (
            <span className="badge bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              <Star size={10} className="mr-1" /> activo: {defaultKey.provider} /{' '}
              {defaultKey.model || 'default'}
            </span>
          )}
        </div>
        <p className="mb-4 text-xs text-slate-500">
          Las keys se cifran con AES-256-GCM antes de guardarse. La API nunca las devuelve en claro.
          El chat usa la key marcada como predeterminada.
        </p>

        {!defaultKey && keysList.length > 0 && (
          <div className="mb-4 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-400">
            No hay key predeterminada. El chat responderá en modo degradado hasta que marques una.
          </div>
        )}

        <form onSubmit={save} className="grid gap-3 sm:grid-cols-6">
          <div className="sm:col-span-2">
            <label className="label">Proveedor</label>
            <select className="input" value={form.provider} onChange={(e) => onProviderChange(e.target.value)}>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          <div className="sm:col-span-2">
            <label className="label">Modelo</label>
            <input
              className="input font-mono text-xs"
              value={form.model}
              onChange={(e) => setForm({ ...form, model: e.target.value })}
              placeholder={currentProvider?.defaultModel || 'nombre exacto del modelo'}
              list="byok-model-suggestions"
              maxLength={120}
            />
            <datalist id="byok-model-suggestions">
              {(currentProvider?.models || []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </datalist>
            <p className="mt-1 text-[10px] text-slate-500">
              Escríbelo a mano. Las sugerencias son solo referencia y pueden estar
              desactualizadas.
            </p>
          </div>


          <div className="sm:col-span-2">
            <label className="label">Label</label>
            <input
              className="input"
              value={form.label}
              onChange={(e) => setForm({ ...form, label: e.target.value })}
              placeholder="default"
              maxLength={100}
            />
          </div>

          {currentProvider?.requiresBaseUrl && (
            <div className="sm:col-span-6">
              <label className="label">Base URL (endpoint OpenAI-compatible)</label>
              <input
                className="input font-mono text-xs"
                value={form.baseUrl}
                onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                placeholder="https://mi-servidor/v1"
                required
              />
            </div>
          )}

          <div className="sm:col-span-4">
            <label className="label">API Key</label>
            <div className="relative">
              <input
                className="input pr-9 font-mono text-xs"
                type={show ? 'text' : 'password'}
                value={form.apiKey}
                onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                placeholder={currentProvider?.keyPrefix ? `${currentProvider.keyPrefix}...` : 'tu api key'}
                required
                minLength={8}
                autoComplete="off"
              />
              <button
                type="button"
                onClick={() => setShow((s) => !s)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400"
              >
                {show ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            {currentProvider?.docsUrl && (
              <a
                href={currentProvider.docsUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-1 inline-flex items-center gap-1 text-xs text-brand-600 hover:underline"
              >
                Obtener key de {currentProvider.label} <ExternalLink size={10} />
              </a>
            )}
          </div>

          <div className="flex items-end sm:col-span-2">
            <button className="btn-primary w-full" disabled={saving}>
              <Plus size={14} /> {saving ? 'Guardando…' : 'Añadir y verificar'}
            </button>
          </div>

          <div className="sm:col-span-6">
            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
              <input
                type="checkbox"
                checked={form.makeDefault}
                onChange={(e) => setForm({ ...form, makeDefault: e.target.checked })}
              />
              Usar como proveedor predeterminado del chat
            </label>
          </div>
        </form>

        <div className="mt-6">
          {keys.loading && <LoadingBlock />}
          {keys.error && <ErrorBlock error={keys.error} onRetry={keys.reload} />}
          {!keys.loading && !keys.error && keysList.length === 0 && (
            <EmptyState
              title="Sin proveedor configurado"
              hint="Añade una key arriba para que el chat use tu propio LLM."
            />
          )}

          {keysList.length > 0 && (
            <table className="table-base">
              <thead>
                <tr>
                  <th>Proveedor</th>
                  <th>Modelo</th>
                  <th>Label</th>
                  <th>Estado</th>
                  <th>Última validación</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {keysList.map((k) => (
                  <tr key={k.id} className={k.is_default ? 'bg-emerald-500/5' : ''}>
                    <td className="font-medium">
                      <div className="flex items-center gap-1">
                        {k.is_default && <Star size={12} className="text-emerald-500" />}
                        {k.provider}
                      </div>
                      {k.base_url && (
                        <div className="truncate text-[10px] text-slate-500" title={k.base_url}>
                          {k.base_url}
                        </div>
                      )}
                    </td>
                    <td className="text-xs">{k.model || '—'}</td>
                    <td className="text-xs">{k.label || '—'}</td>
                    <td>
                      {k.is_valid === true && (
                        <span className="badge bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                          <CheckCircle2 size={10} className="mr-1" /> válida
                        </span>
                      )}
                      {k.is_valid === false && (
                        <span
                          className="badge bg-red-500/15 text-red-600 dark:text-red-400"
                          title={k.validation_error || ''}
                        >
                          <XCircle size={10} className="mr-1" /> inválida
                        </span>
                      )}
                      {k.is_valid === null && (
                        <span className="badge bg-slate-500/15 text-slate-500">sin validar</span>
                      )}
                    </td>
                    <td className="text-xs text-slate-500">
                      {k.last_validated_at ? fmtDate(k.last_validated_at) : '—'}
                    </td>
                    <td className="text-right">
                      <div className="flex justify-end gap-1">
                        {!k.is_default && (
                          <button
                            onClick={() => makeDefault(k.id)}
                            className="btn-ghost !px-2 !py-1 text-xs"
                            title="Usar como predeterminada"
                          >
                            <Star size={12} />
                          </button>
                        )}
                        <button
                          onClick={() => setEditing({ id: k.id, label: k.label, model: k.model, baseUrl: k.base_url })}
                          className="btn-ghost !px-2 !py-1 text-xs"
                          title="Editar"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          onClick={() => validate(k.id)}
                          className="btn-ghost !px-2 !py-1 text-xs"
                          disabled={validating === k.id}
                          title="Verificar contra el proveedor"
                        >
                          {validating === k.id ? (
                            <RefreshCw size={12} className="animate-spin" />
                          ) : (
                            <RefreshCw size={12} />
                          )}
                        </button>
                        <button
                          onClick={() => remove(k.id)}
                          className="btn-ghost !px-2 !py-1 text-red-500"
                          title="Eliminar"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="card w-full max-w-md">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold">Editar key</h3>
              <button onClick={() => setEditing(null)} className="btn-ghost !px-2 !py-1">
                <X size={14} />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="label">Label</label>
                <input
                  className="input"
                  value={editing.label || ''}
                  onChange={(e) => setEditing({ ...editing, label: e.target.value })}
                  maxLength={100}
                />
              </div>
              <div>
                <label className="label">Modelo</label>
                <input
                  className="input font-mono text-xs"
                  value={editing.model || ''}
                  onChange={(e) => setEditing({ ...editing, model: e.target.value })}
                />
              </div>
              <div className="flex justify-end gap-2">
                <button onClick={() => setEditing(null)} className="btn-ghost">
                  Cancelar
                </button>
                <button onClick={saveEdit} className="btn-primary">
                  Guardar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
