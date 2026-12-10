// caas/dashboard/src/pages/Register.jsx
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Brain, Copy, Check } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useToast } from '../contexts/ToastContext.jsx';
import { Spinner } from '../components/Spinner.jsx';

export default function Register() {
  const { register } = useAuth();
  const { push } = useToast();
  const navigate = useNavigate();
  const [form, setForm] = useState({ email: '', password: '', name: '', plan: 'free' });
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);
  const [copied, setCopied] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await register(form);
      setCreated(res);
      push('Cuenta creada', 'success');
    } catch (err) {
      push(err.message || 'No se pudo registrar', 'error');
    } finally {
      setBusy(false);
    }
  };

  const copyKey = async () => {
    await navigator.clipboard.writeText(created.apiKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (created) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4 dark:bg-slate-950">
        <div className="card w-full max-w-md space-y-4">
          <h1 className="text-lg font-semibold">Cuenta creada</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Esta es tu API key. <strong>No se volverá a mostrar.</strong> Guárdala ahora.
          </p>
          <div className="flex items-center gap-2 rounded-lg bg-slate-100 p-3 dark:bg-slate-800">
            <code className="flex-1 break-all font-mono text-xs">{created.apiKey}</code>
            <button onClick={copyKey} className="btn-ghost !px-2 !py-1">
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
          <button className="btn-primary w-full" onClick={() => navigate('/')}>
            Ir al dashboard
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4 dark:bg-slate-950">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-600 text-white">
            <Brain size={22} />
          </div>
          <p className="text-lg font-semibold">Crear cuenta</p>
        </div>
        <form onSubmit={submit} className="card space-y-4">
          <div>
            <label className="label">Email</label>
            <input
              className="input"
              type="email"
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              required
            />
          </div>
          <div>
            <label className="label">Contraseña</label>
            <input
              className="input"
              type="password"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
              minLength={8}
              required
            />
            <p className="mt-1 text-xs text-slate-500">Mínimo 8 caracteres.</p>
          </div>
          <div>
            <label className="label">Nombre (opcional)</label>
            <input
              className="input"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div>
            <label className="label">Plan</label>
            <select
              className="input"
              value={form.plan}
              onChange={(e) => setForm({ ...form, plan: e.target.value })}
            >
              <option value="free">Free</option>
              <option value="starter">Starter</option>
              <option value="pro">Pro</option>
              <option value="enterprise">Enterprise</option>
            </select>
          </div>
          <button className="btn-primary w-full" disabled={busy}>
            {busy ? <Spinner /> : null} Crear cuenta
          </button>
          <p className="text-center text-sm text-slate-500">
            ¿Ya tienes cuenta?{' '}
            <Link to="/login" className="font-medium text-brand-600 hover:underline">
              Entra
            </Link>
          </p>
        </form>
      </div>
    </div>
  );
}
