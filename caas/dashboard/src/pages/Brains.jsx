// caas/dashboard/src/pages/Brains.jsx
import { useState } from 'react';
import { Brain, Plus, MessageSquare, Trash2, ChevronRight, Send, Square } from 'lucide-react';
import { api, chatStream } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';
import { fmtRelative } from '../lib/format.js';

export default function Brains() {
  const { push } = useToast();
  const sessions = useFetch(() => api.listSessions(true), []);
  const [active, setActive] = useState(null);
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [loadingMsgs, setLoadingMsgs] = useState(false);

  const openSession = async (s) => {
    setActive(s);
    setLoadingMsgs(true);
    try {
      const res = await api.getMessages(s.id, 100);
      setMessages(res.messages || []);
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setLoadingMsgs(false);
    }
  };

  const newSession = async () => {
    try {
      const res = await api.createSession({ title: `Sesión ${new Date().toLocaleString('es-ES')}` });
      push('Sesión creada', 'success');
      sessions.reload();
      openSession(res.session);
    } catch (err) {
      push(err.message, 'error');
    }
  };

  const removeSession = async (id, e) => {
    e.stopPropagation();
    if (!confirm('¿Eliminar la sesión y su historial?')) return;
    try {
      await api.deleteSession(id);
      if (active?.id === id) {
        setActive(null);
        setMessages([]);
      }
      sessions.reload();
      push('Sesión eliminada', 'success');
    } catch (err) {
      push(err.message, 'error');
    }
  };

  const send = async (e) => {
    e.preventDefault();
    if (!draft.trim() || sending) return;
    const text = draft;
    setDraft('');
    setSending(true);
    setMessages((m) => [...m, { role: 'user', content: text, _local: true }]);
    try {
      let reply = '';
      for await (const ev of chatStream({ message: text, sessionId: active?.id })) {
        if (ev.event === 'message') reply = ev.data.reply || '';
        if (ev.event === 'error') throw new Error(ev.data.message);
      }
      setMessages((m) => [...m, { role: 'assistant', content: reply || '(sin respuesta)' }]);
      sessions.reload();
    } catch (err) {
      push(err.message, 'error');
      setMessages((m) => [...m, { role: 'assistant', content: `⚠️ ${err.message}` }]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Brains</h1>
          <p className="text-sm text-slate-500">
            Sesiones de conversación con tu cerebro. Cada tenant tiene su propia instancia.
          </p>
        </div>
        <button className="btn-primary" onClick={newSession}>
          <Plus size={14} /> Nueva sesión
        </button>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="card lg:col-span-1">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <Brain size={14} /> Sesiones
          </h2>
          {sessions.loading && <LoadingBlock />}
          {sessions.error && <ErrorBlock error={sessions.error} onRetry={sessions.reload} />}
          {sessions.data?.sessions?.length === 0 && (
            <EmptyState title="Sin sesiones" hint="Crea una para empezar a chatear." />
          )}
          <ul className="space-y-1">
            {sessions.data?.sessions?.map((s) => (
              <li key={s.id}>
                <button
                  onClick={() => openSession(s)}
                  className={`group flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm transition ${
                    active?.id === s.id
                      ? 'bg-brand-600 text-white'
                      : 'hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <MessageSquare size={14} className="shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate">{s.title || '(sin título)'}</p>
                    <p
                      className={`text-xs ${
                        active?.id === s.id ? 'text-white/70' : 'text-slate-500'
                      }`}
                    >
                      {fmtRelative(s.updated_at)}
                      {s.closed_at ? ' · cerrada' : ''}
                    </p>
                  </div>
                  <button
                    onClick={(e) => removeSession(s.id, e)}
                    className="opacity-0 transition group-hover:opacity-100"
                  >
                    <Trash2 size={12} />
                  </button>
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="card flex min-h-[500px] flex-col lg:col-span-2">
          {!active ? (
            <EmptyState
              title="Selecciona una sesión"
              hint="O crea una nueva para empezar a conversar con el cerebro."
              action={
                <button className="btn-primary" onClick={newSession}>
                  <Plus size={14} /> Nueva sesión
                </button>
              }
            />
          ) : (
            <>
              <div className="mb-3 flex items-center justify-between border-b border-slate-200 pb-2 dark:border-slate-800">
                <div>
                  <p className="font-medium">{active.title || '(sin título)'}</p>
                  <p className="text-xs text-slate-500">
                    {active.closed_at ? 'Cerrada' : 'Activa'} · {messages.length} mensajes
                  </p>
                </div>
                {!active.closed_at && (
                  <button
                    className="btn-ghost !px-2 !py-1 text-xs"
                    onClick={async () => {
                      await api.closeSession(active.id);
                      push('Sesión cerrada', 'success');
                      sessions.reload();
                      setActive({ ...active, closed_at: new Date().toISOString() });
                    }}
                  >
                    <Square size={12} /> Cerrar
                  </button>
                )}
              </div>

              <div className="flex-1 space-y-2 overflow-y-auto pb-2">
                {loadingMsgs && <LoadingBlock />}
                {!loadingMsgs && messages.length === 0 && (
                  <p className="py-8 text-center text-sm text-slate-500">Sin mensajes aún.</p>
                )}
                {messages.map((m, i) => (
                  <div
                    key={m.id || i}
                    className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[80%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm ${
                        m.role === 'user'
                          ? 'bg-brand-600 text-white'
                          : 'bg-slate-100 dark:bg-slate-800'
                      }`}
                    >
                      {m.content}
                    </div>
                  </div>
                ))}
                {sending && (
                  <div className="flex justify-start">
                    <div className="rounded-lg bg-slate-100 px-3 py-2 text-sm dark:bg-slate-800">
                      Pensando…
                    </div>
                  </div>
                )}
              </div>

              <form onSubmit={send} className="flex gap-2 border-t border-slate-200 pt-3 dark:border-slate-800">
                <input
                  className="input"
                  placeholder="Escribe un mensaje…"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  disabled={sending || !!active.closed_at}
                />
                <button
                  className="btn-primary"
                  disabled={sending || !draft.trim() || !!active.closed_at}
                >
                  <Send size={14} />
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
