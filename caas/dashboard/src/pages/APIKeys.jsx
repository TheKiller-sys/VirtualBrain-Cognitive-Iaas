// caas/dashboard/src/pages/APIKeys.jsx
import { useState } from 'react';
import { KeyRound, Copy, Check, ShieldAlert } from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';
import { fmtDate } from '../lib/format.js';

export default function APIKeys() {
  const { push } = useToast();
  const keys = useFetch(() => api.keys(), []);
  const [copied, setCopied] = useState(null);

  const copy = async (prefix) => {
    await navigator.clipboard.writeText(prefix);
    setCopied(prefix);
    setTimeout(() => setCopied(null), 1500);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">API Keys</h1>
        <p className="text-sm text-slate-500">
          Las claves se guardan como hash SHA-256. Solo se muestra el prefijo.
        </p>
      </div>

      <div className="card">
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          <ShieldAlert size={14} />
          Si perdiste una key completa, revócala y crea otra. No es recuperable.
        </div>

        {keys.loading && <LoadingBlock />}
        {keys.error && <ErrorBlock error={keys.error} onRetry={keys.reload} />}
        {keys.data?.keys?.length === 0 && (
          <EmptyState title="Sin API keys" hint="Registra una cuenta nueva para generar una." />
        )}
        {keys.data?.keys?.length > 0 && (
          <table className="table-base">
            <thead>
              <tr>
                <th>Prefijo</th>
                <th>Label</th>
                <th>Rate limit</th>
                <th>Creada</th>
                <th>Estado</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {keys.data.keys.map((k) => (
                <tr key={k.id}>
                  <td className="font-mono text-xs">{k.key_prefix}…</td>
                  <td>{k.label || '—'}</td>
                  <td>{k.rate_limit ?? 'plan'}/min</td>
                  <td className="text-xs text-slate-500">{fmtDate(k.created_at)}</td>
                  <td>
                    {k.revoked_at ? (
                      <span className="badge bg-red-500/15 text-red-600 dark:text-red-400">
                        revocada
                      </span>
                    ) : (
                      <span className="badge bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                        activa
                      </span>
                    )}
                  </td>
                  <td className="text-right">
                    <button
                      onClick={() => copy(k.key_prefix)}
                      className="btn-ghost !px-2 !py-1"
                      title="Copiar prefijo"
                    >
                      {copied === k.key_prefix ? <Check size={14} /> : <Copy size={14} />}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
          <KeyRound size={14} /> Cómo autenticar
        </h2>
        <pre className="overflow-x-auto rounded-lg bg-slate-100 p-3 text-xs dark:bg-slate-800">
{`curl -H "X-API-Key: cbk_..." https://api.tudominio.com/v1/ping

# o con JWT
curl -H "Authorization: Bearer <token>" https://api.tudominio.com/v1/ping`}
        </pre>
      </div>
    </div>
  );
}
