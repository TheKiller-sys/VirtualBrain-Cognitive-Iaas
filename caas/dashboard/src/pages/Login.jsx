// caas/dashboard/src/pages/Login.jsx
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Brain, KeyRound } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useToast } from '../contexts/ToastContext.jsx';
import { Spinner } from '../components/Spinner.jsx';

export default function Login() {
  const { login, loginWithApiKey } = useAuth();
  const { push } = useToast();
  const navigate = useNavigate();
  const [mode, setMode] = useState('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (mode === 'password') await login(email, password);
      else await loginWithApiKey(apiKey);
      navigate('/');
    } catch (err) {
      push(err.message || 'No se pudo iniciar sesión', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4 dark:bg-slate-950">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-600 text-white">
            <Brain size={22} />
          </div>
          <div>
            <p className="text-lg font-semibold leading-tight">Cerebro CaaS</p>
            <p className="text-xs text-slate-500">Cognitive Infrastructure</p>
          </div>
        </div>

        <form onSubmit={submit} className="card space-y-4">
          <div className="flex gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setMode('password')}
              className={`flex-1 rounded-md px-3 py-1.5 text-sm ${
                mode === 'password'
                  ? 'bg-white font-medium shadow-sm dark:bg-slate-900'
                  : 'text-slate-500'
              }`}
            >
              Email
            </button>
            <button
              type="button"
              onClick={() => setMode('apikey')}
              className={`flex-1 rounded-md px-3 py-1.5 text-sm ${
                mode === 'apikey'
                  ? 'bg-white font-medium shadow-sm dark:bg-slate-900'
                  : 'text-slate-500'
              }`}
            >
              API Key
            </button>
          </div>

          {mode === 'password' ? (
            <>
              <div>
                <label className="label">Email</label>
                <input
                  className="input"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  autoComplete="email"
                />
              </div>
              <div>
                <label className="label">Contraseña</label>
                <input
                  className="input"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                />
              </div>
            </>
          ) : (
            <div>
              <label className="label">API Key</label>
              <input
                className="input font-mono text-xs"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="cbk_..."
                required
              />
              <p className="mt-1 flex items-center gap-1 text-xs text-slate-500">
                <KeyRound size={12} /> Se guarda en localStorage de este navegador.
              </p>
            </div>
          )}

          <button className="btn-primary w-full" disabled={busy}>
            {busy ? <Spinner /> : null} Entrar
          </button>

          <p className="text-center text-sm text-slate-500">
            ¿Sin cuenta?{' '}
            <Link to="/register" className="font-medium text-brand-600 hover:underline">
              Regístrate
            </Link>
          </p>
        </form>
      </div>
    </div>
  );
}
