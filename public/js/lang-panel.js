// public/js/lang-panel.js
// Panel de lenguaje — sin token, sin dependencias externas
(function() {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const POLL_MS = 3000;
    let pollTimer = null;

    function log(msg, type) {
        const el = $('lang-log');
        if (!el) return;
        const t = new Date().toLocaleTimeString();
        const color = type === 'ok' ? '#3fb950' : type === 'err' ? '#f85149' : '#8b949e';
        el.innerHTML += `<span style="color:#8b949e">[${t}]</span> <span style="color:${color}">${msg}</span>\n`;
        el.scrollTop = el.scrollHeight;
    }

    function fmtNum(n) {
        if (n === undefined || n === null) return '—';
        if (typeof n !== 'number') return String(n);
        if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
        if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
        return n.toFixed(0);
    }
    function fmtPct(n) { return (n === undefined || n === null) ? '—' : (n * 100).toFixed(2) + '%'; }
    function fmtTime(ts) { return ts ? new Date(ts).toLocaleTimeString() : '—'; }
    function fmtBytes(b) {
        if (!b) return '—';
        if (b > 1024 * 1024) return (b / 1024 / 1024).toFixed(2) + ' MB';
        if (b > 1024) return (b / 1024).toFixed(1) + ' KB';
        return b + ' B';
    }

    async function api(path, opts = {}) {
        const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
        const res = await fetch(path, { ...opts, headers });
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch (_) { json = { raw: text }; }
        if (!res.ok) throw new Error(json.error || json.message || `HTTP ${res.status}`);
        return json;
    }

    async function fetchState() {
        try {
            const [state, auto, train] = await Promise.all([
                api('/lang-neural/state').catch(() => null),
                api('/lang-neural/auto/status').catch(() => null),
                api('/lang-neural/train/status').catch(() => null),
            ]);

            if (state?.bridge) {
                const b = state.bridge;
                $('lang-bridge').innerHTML = b.attached
                    ? '<span class="badge" style="background:rgba(63,185,80,0.15);color:#3fb950;">attached</span>'
                    : '<span class="badge" style="background:rgba(139,148,158,0.15);color:#8b949e;">off</span>';
                $('lang-vocab').textContent = fmtNum(b.vocabSize);
                $('lang-inj').textContent = fmtNum(b.metrics?.injectionsMade);
                const tabBadge = $('lang-tab-badge');
                if (tabBadge) tabBadge.textContent = fmtNum(b.vocabSize);
            }

            if (auto?.status) {
                const s = auto.status;
                $('lang-ingest-status').innerHTML = s.watching
                    ? '<span class="badge" style="background:rgba(63,185,80,0.15);color:#3fb950;">watching</span>'
                    : '<span class="badge" style="background:rgba(139,148,158,0.15);color:#8b949e;">off</span>';
                $('lang-boot').textContent = s.stats?.bootstrapped ? 'sí' : 'no';
                $('lang-lastboot').textContent = fmtTime(s.stats?.lastBootstrapAt);
                $('lang-errors').textContent = fmtNum(s.stats?.errors);
                $('lang-watch').innerHTML = s.watching
                    ? '<span class="badge" style="background:rgba(63,185,80,0.15);color:#3fb950;">on</span>'
                    : '<span class="badge" style="background:rgba(139,148,158,0.15);color:#8b949e;">off</span>';
                $('lang-offset').textContent = fmtNum(s.offset);
                $('lang-lines').textContent = fmtNum(s.stats?.linesProcessed);
            }

            if (train?.status) {
                const s = train.status;
                const m = train.metrics || {};
                $('lang-snn').innerHTML = s.running
                    ? '<span class="badge" style="background:rgba(210,153,34,0.15);color:#d29922;">training</span>'
                    : '<span class="badge" style="background:rgba(139,148,158,0.15);color:#8b949e;">idle</span>';
                $('lang-trans').textContent = fmtNum(m.transitionsTrained);
                $('lang-top1').textContent = fmtPct(m.top1Rate);
                $('lang-train-status').innerHTML = s.running
                    ? '<span class="badge" style="background:rgba(210,153,34,0.15);color:#d29922;">training</span>'
                    : '<span class="badge" style="background:rgba(139,148,158,0.15);color:#8b949e;">idle</span>';
                $('lang-train-seq').textContent = fmtNum(m.sequencesTrained);
                $('lang-train-trans').textContent = fmtNum(m.transitionsTrained);
                $('lang-train-top1').textContent = fmtPct(m.top1Rate);
                $('lang-train-top5').textContent = fmtPct(m.top5Rate);
                $('lang-ck-vocab').textContent = fmtNum(m.vocabSize);
            }
        } catch (e) {
            log('Error fetch: ' + e.message, 'err');
        }
    }

    async function actionBootstrap() {
        try {
            log('POST /lang-neural/auto/bootstrap');
            const r = await api('/lang-neural/auto/bootstrap', { method: 'POST', body: '{}' });
            log('Bootstrap: ' + JSON.stringify(r).slice(0, 200), 'ok');
            setTimeout(fetchState, 1000);
        } catch (e) { log('Bootstrap error: ' + e.message, 'err'); }
    }
    async function actionStartWatch() {
        try {
            const r = await api('/lang-neural/auto/start', { method: 'POST', body: '{}' });
            log('Watcher: ' + JSON.stringify(r).slice(0, 200), 'ok');
            setTimeout(fetchState, 1000);
        } catch (e) { log('Start error: ' + e.message, 'err'); }
    }
    async function actionStopWatch() {
        try {
            const r = await api('/lang-neural/auto/stop', { method: 'POST', body: '{}' });
            log('Watcher: ' + JSON.stringify(r).slice(0, 200), 'ok');
            setTimeout(fetchState, 1000);
        } catch (e) { log('Stop error: ' + e.message, 'err'); }
    }
    async function actionIngestCheckpoint() {
        try {
            const r = await api('/lang-neural/auto/checkpoint', { method: 'POST', body: '{}' });
            log('Checkpoint ingest: ' + JSON.stringify(r).slice(0, 200), 'ok');
        } catch (e) { log('Checkpoint ingest error: ' + e.message, 'err'); }
    }
    async function actionTrain() {
        try {
            const limit = parseInt($('lang-train-limit').value) || 500;
            const epochs = parseInt($('lang-train-epochs').value) || 1;
            log(`POST /lang-neural/train limit=${limit} epochs=${epochs}`);
            const r = await api('/lang-neural/train', { method: 'POST', body: JSON.stringify({ limit, epochs }) });
            log('Train: ' + JSON.stringify(r).slice(0, 300), 'ok');
            setTimeout(fetchState, 2000);
        } catch (e) { log('Train error: ' + e.message, 'err'); }
    }
    async function actionCancelTrain() {
        try {
            const r = await api('/lang-neural/train/cancel', { method: 'POST', body: '{}' });
            log('Cancel: ' + JSON.stringify(r).slice(0, 200), 'ok');
            setTimeout(fetchState, 1000);
        } catch (e) { log('Cancel error: ' + e.message, 'err'); }
    }
    async function actionPredict() {
        try {
            const word = $('lang-predict-word').value.trim();
            if (!word) return;
            const r = await api('/lang-neural/predict', { method: 'POST', body: JSON.stringify({ word, topK: 5 }) });
            const cands = r.candidates || r.prediction?.candidates || [];
            const chosen = r.chosen || r.prediction?.chosen;
            if (cands.length === 0) {
                $('lang-predict-result').innerHTML = '<span style="color:var(--muted);">Sin candidatos. El SNN aún no ha entrenado.</span>';
                return;
            }
            $('lang-predict-result').innerHTML = `
                <div style="margin-bottom:8px;">Predicción: <strong style="color:#58a6ff;">${chosen || '—'}</strong></div>
                ${cands.map(c => `<div style="display:flex;justify-content:space-between;padding:4px 8px;background:rgba(10,14,26,0.6);border-radius:4px;margin-bottom:4px;"><span>${c.word}</span><span style="color:#8b949e;">${c.score}</span></div>`).join('')}
            `;
        } catch (e) { log('Predict error: ' + e.message, 'err'); }
    }
    async function actionEvaluate() {
        try {
            const text = $('lang-eval-text').value.trim();
            if (!text) return;
            const lines = text.split('\n').filter(l => l.trim());
            const r = await api('/lang-neural/evaluate', { method: 'POST', body: JSON.stringify({ lines, maxSequences: 100 }) });
            $('lang-eval-result').innerHTML = `
                <div class="stat"><span class="k">Top-1</span><span class="v">${fmtPct(r.top1)}</span></div>
                <div class="stat"><span class="k">Top-5</span><span class="v">${fmtPct(r.top5)}</span></div>
                <div class="stat"><span class="k">Perplejidad</span><span class="v">${r.perplexity?.toFixed(2) || '—'}</span></div>
                <div class="stat"><span class="k">Evaluadas</span><span class="v">${fmtNum(r.evaluated)}</span></div>
            `;
        } catch (e) { log('Evaluate error: ' + e.message, 'err'); }
    }
    async function actionSaveCheckpoint() {
        try {
            const r = await api('/lang-neural/checkpoint', { method: 'POST', body: '{}' });
            log('Checkpoint: ' + JSON.stringify(r).slice(0, 200), 'ok');
        } catch (e) { log('Checkpoint error: ' + e.message, 'err'); }
    }
    async function actionLoadCheckpoint() {
        try {
            const r = await api('/lang-neural/load', { method: 'POST', body: '{}' });
            log('Load: ' + JSON.stringify(r).slice(0, 200), 'ok');
            setTimeout(fetchState, 1000);
        } catch (e) { log('Load error: ' + e.message, 'err'); }
    }

    function wire() {
        const bind = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
        bind('lang-btn-bootstrap', actionBootstrap);
        bind('lang-btn-start', actionStartWatch);
        bind('lang-btn-stop', actionStopWatch);
        bind('lang-btn-ck', actionIngestCheckpoint);
        bind('lang-btn-train', actionTrain);
        bind('lang-btn-cancel', actionCancelTrain);
        bind('lang-btn-predict', actionPredict);
        bind('lang-btn-evaluate', actionEvaluate);
        bind('lang-btn-save-ck', actionSaveCheckpoint);
        bind('lang-btn-load-ck', actionLoadCheckpoint);
        const w = $('lang-predict-word');
        if (w) w.addEventListener('keydown', e => { if (e.key === 'Enter') actionPredict(); });
    }

    function init() {
        if (!$('panel-lenguaje')) return;
        wire();
        fetchState();
        pollTimer = setInterval(() => {
            const panel = $('panel-lenguaje');
            if (panel && panel.classList.contains('active')) fetchState();
        }, POLL_MS);
        log('Panel de lenguaje iniciado', 'ok');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
