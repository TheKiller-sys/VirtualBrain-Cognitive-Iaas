// caas/dashboard/src/pages/Language.jsx
import { useState } from 'react';
import { Cpu, Send, BookOpen } from 'lucide-react';
import { api } from '../lib/api.js';
import { useFetch } from '../hooks/useFetch.js';
import { useToast } from '../contexts/ToastContext.jsx';
import { LoadingBlock, ErrorBlock, EmptyState } from '../components/Spinner.jsx';

export default function Language() {
  const { push } = useToast();
  const stats = useFetch(() => api.languageStats(), []);
  const vocab = useFetch(() => api.languageVocabulary(), []);
  const transitions = useFetch(() => api.languageTransitions(), []);
  const [gen, setGen] = useState({ intent: '', concept: '' });
  const [genOut, setGenOut] = useState(null);
  const [generating, setGenerating] = useState(false);
  const [teach, setTeach] = useState('');
  const [teaching, setTeaching] = useState(false);

  const generate = async (e) => {
    e.preventDefault();
    setGenerating(true);
    try {
      const res = await api.languageGenerate({
        intent: gen.intent,
        concept: gen.concept || undefined,
      });
      setGenOut(res);
      push(
        res.text ? 'Texto generado' : 'El cerebro aún no puede producir (insufficient_data)',
        res.text ? 'success' : 'info'
      );
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setGenerating(false);
    }
  };

  const doTeach = async (e) => {
    e.preventDefault();
    setTeaching(true);
    try {
      const res = await api.languageTeach({ text: teach, source: 'api' });
      push(`Enseñado: ${res.lines ?? 1} línea(s) procesada(s)`, 'success');
      setTeach('');
      stats.reload();
      vocab.reload();
      transitions.reload();
    } catch (err) {
      push(err.message, 'error');
    } finally {
      setTeaching(false);
    }
  };

  const vocabItems = vocab.data?.items || vocab.data?.vocabulary || [];
  const transItems = transitions.data?.items || transitions.data?.transitions || [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Language</h1>
        <p className="text-sm text-slate-500">
          Estado del sistema lingüístico: léxico, transiciones y producción.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="card">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <Cpu size={14} /> Estadísticas
          </h2>
          {stats.loading && <LoadingBlock />}
          {stats.error && <ErrorBlock error={stats.error} onRetry={stats.reload} />}
          {stats.data && (
            <dl className="space-y-1 text-sm">
              {Object.entries(stats.data)
                .filter(([, v]) => typeof v !== 'object')
                .map(([k, v]) => (
                  <div key={k} className="flex justify-between">
                    <dt className="text-slate-500">{k}</dt>
                    <dd className="font-mono text-xs">{String(v)}</dd>
                  </div>
                ))}
            </dl>
          )}
        </div>

        <form onSubmit={generate} className="card space-y-3">
          <h2 className="text-sm font-semibold">Generar</h2>
          <div>
            <label className="label">Intent</label>
            <input
              className="input"
              value={gen.intent}
              onChange={(e) => setGen({ ...gen, intent: e.target.value })}
              placeholder="saludo, pregunta, afirmación…"
              required
              maxLength={120}
            />
          </div>
          <div>
            <label className="label">Concepto (opcional)</label>
            <input
              className="input"
              value={gen.concept}
              onChange={(e) => setGen({ ...gen, concept: e.target.value })}
              placeholder="tema"
              maxLength={200}
            />
          </div>
          <button className="btn-primary w-full" disabled={generating}>
            <Send size={14} /> {generating ? 'Generando…' : 'Generar'}
          </button>
          {genOut && (
            <div className="rounded-lg bg-slate-100 p-2 text-xs dark:bg-slate-800">
              <p className="mb-1 font-medium">
                source: <code>{genOut.source}</code>
              </p>
              {genOut.text ? (
                <p className="whitespace-pre-wrap">{genOut.text}</p>
              ) : (
                <p className="text-slate-500">
                  Sin texto. El cerebro necesita corpus para producir.
                </p>
              )}
            </div>
          )}
        </form>

        <form onSubmit={doTeach} className="card space-y-3">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <BookOpen size={14} /> Enseñar texto
          </h2>
          <textarea
            className="input min-h-[140px]"
            value={teach}
            onChange={(e) => setTeach(e.target.value)}
            placeholder="Pega texto para que el cerebro aprenda…"
            required
            maxLength={64000}
          />
          <button className="btn-primary w-full" disabled={teaching}>
            {teaching ? 'Procesando…' : 'Enseñar'}
          </button>
        </form>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card">
          <h2 className="mb-3 text-sm font-semibold">Vocabulario</h2>
          {vocab.loading && <LoadingBlock />}
          {vocab.error && <ErrorBlock error={vocab.error} onRetry={vocab.reload} />}
          {!vocab.loading && vocabItems.length === 0 && (
            <EmptyState title="Vocabulario vacío" hint="Enseña texto para poblarlo." />
          )}
          {vocabItems.length > 0 && (
            <div className="flex max-h-64 flex-wrap gap-1 overflow-y-auto">
              {vocabItems.slice(0, 200).map((w, i) => {
                const word = typeof w === 'string' ? w : w.word || w.token || JSON.stringify(w);
                const freq = typeof w === 'object' ? w.count || w.frequency : null;
                return (
                  <span
                    key={`${word}-${i}`}
                    className="badge bg-slate-500/10 text-slate-600 dark:text-slate-300"
                  >
                    {word}
                    {freq ? <span className="ml-1 opacity-50">{freq}</span> : null}
                  </span>
                );
              })}
            </div>
          )}
        </div>

        <div className="card">
          <h2 className="mb-3 text-sm font-semibold">Transiciones</h2>
          {transitions.loading && <LoadingBlock />}
          {transitions.error && (
            <ErrorBlock error={transitions.error} onRetry={transitions.reload} />
          )}
          {!transitions.loading && transItems.length === 0 && (
            <EmptyState title="Sin transiciones" hint="El cerebro aún no aprendió bigramas." />
          )}
          {transItems.length > 0 && (
            <table className="table-base">
              <thead>
                <tr>
                  <th>Desde</th>
                  <th>Hacia</th>
                  <th>Peso</th>
                </tr>
              </thead>
              <tbody>
                {transItems.slice(0, 50).map((t, i) => (
                  <tr key={i}>
                    <td className="font-mono text-xs">{t.from || t.a}</td>
                    <td className="font-mono text-xs">{t.to || t.b}</td>
                    <td className="text-xs">{Number(t.weight || t.count || 0).toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
