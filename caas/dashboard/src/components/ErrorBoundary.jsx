// caas/dashboard/src/components/ErrorBoundary.jsx
import { Component } from 'react';

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[ErrorBoundary]', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6 dark:bg-slate-950">
          <div className="card max-w-lg">
            <h1 className="mb-2 text-lg font-semibold text-red-600 dark:text-red-400">
              Algo se rompió en la UI
            </h1>
            <p className="mb-4 text-sm text-slate-600 dark:text-slate-400">
              El error está en el cliente, no en la API. Recarga para volver al estado limpio.
            </p>
            <pre className="mb-4 max-h-48 overflow-auto rounded-lg bg-slate-100 p-3 text-xs dark:bg-slate-800">
              {String(this.state.error?.stack || this.state.error)}
            </pre>
            <button className="btn-primary" onClick={() => window.location.assign('/')}>
              Recargar
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
