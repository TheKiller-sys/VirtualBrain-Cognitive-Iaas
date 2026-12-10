// caas/dashboard/src/components/Layout.jsx
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  Brain,
  Database,
  KeyRound,
  Settings,
  Sparkles,
  GitBranch,
  BarChart3,
  ScrollText,
  Cpu,
  Wrench,
  Moon,
  Sun,
  LogOut,
  Menu,
  X,
  Activity,
} from 'lucide-react';
import { useState } from 'react';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useTheme } from '../contexts/ThemeContext.jsx';

const NAV = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/brains', label: 'Brains', icon: Brain },
  { to: '/studio', label: 'Brain Studio', icon: Sparkles },
  { to: '/reasoning', label: 'Reasoning', icon: GitBranch },
  { to: '/language', label: 'Language', icon: Cpu },
  { to: '/symbols', label: 'Symbols', icon: Activity },
  { to: '/memory', label: 'Memory', icon: Database },
  { to: '/tools', label: 'Tools', icon: Wrench },
  { to: '/analytics', label: 'Analytics', icon: BarChart3 },
  { to: '/logs', label: 'Logs', icon: ScrollText },
  { to: '/keys', label: 'API Keys', icon: KeyRound },
  { to: '/settings', label: 'Settings', icon: Settings },
];

const PLAN_STYLES = {
  free: 'bg-slate-500/15 text-slate-600 dark:text-slate-300',
  starter: 'bg-brand-500/15 text-brand-700 dark:text-brand-300',
  pro: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  enterprise: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
};

export default function Layout() {
  const { tenant, plan, logout } = useAuth();
  const { theme, toggle } = useTheme();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  return (
    <div className="flex min-h-screen bg-slate-50 dark:bg-slate-950">
      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 w-64 transform border-r border-slate-200 bg-white transition-transform dark:border-slate-800 dark:bg-slate-900 lg:static lg:translate-x-0 ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex h-16 items-center justify-between border-b border-slate-200 px-4 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-600 text-white">
              <Brain size={18} />
            </div>
            <div>
              <p className="text-sm font-semibold leading-tight">Cerebro</p>
              <p className="text-[10px] uppercase tracking-wider text-slate-500">CaaS</p>
            </div>
          </div>
          <button className="lg:hidden" onClick={() => setOpen(false)}>
            <X size={18} />
          </button>
        </div>

        <nav className="flex flex-col gap-0.5 overflow-y-auto p-2">
          {NAV.map(({ to, label, icon: Icon, end }) => (
            <NavLink
              key={to}
              to={to}
              end={end}
              onClick={() => setOpen(false)}
              className={({ isActive }) =>
                `flex items-center gap-2 rounded-lg px-3 py-2 text-sm transition ${
                  isActive
                    ? 'bg-brand-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                }`
              }
            >
              <Icon size={16} />
              {label}
            </NavLink>
          ))}
        </nav>

        <div className="absolute bottom-0 w-full border-t border-slate-200 p-3 dark:border-slate-800">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-xs font-medium">{tenant?.name || tenant?.email}</p>
              <span
                className={`badge mt-1 ${PLAN_STYLES[tenant?.plan] || PLAN_STYLES.free}`}
              >
                {tenant?.plan || 'free'}
              </span>
            </div>
            <button onClick={handleLogout} className="btn-ghost !px-2 !py-1" title="Salir">
              <LogOut size={14} />
            </button>
          </div>
          {plan && (
            <p className="text-[10px] text-slate-500">
              {plan.limit === Number.MAX_SAFE_INTEGER ? '∞' : plan.limit} / {plan.window}
            </p>
          )}
        </div>
      </aside>

      {open && (
        <div className="fixed inset-0 z-30 bg-black/40 lg:hidden" onClick={() => setOpen(false)} />
      )}

      {/* Main */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 items-center justify-between border-b border-slate-200 bg-white/80 px-4 backdrop-blur dark:border-slate-800 dark:bg-slate-900/80">
          <button className="lg:hidden" onClick={() => setOpen(true)}>
            <Menu size={20} />
          </button>
          <div className="hidden text-sm text-slate-500 dark:text-slate-400 lg:block">
            Cognitive Infrastructure as a Service
          </div>
          <button onClick={toggle} className="btn-ghost !px-2 !py-1" title="Tema">
            {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </header>

        <main className="flex-1 overflow-y-auto p-4 lg:p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
