// public/js/cerebro.js
// ============================================================
// CEREBRO DIGITAL — Frontend unificado
// ============================================================
// V7.5.4 — FIX CRÍTICO: Arranque garantizado + Curiosidad conectada.
// ============================================================

'use strict';

// [FIX] Diagnóstico para saber que el archivo se cargó
console.log('📦 cerebro.js cargado correctamente');

let ALL_SUITES = [];
let getAllTags = () => [];
let countTests = () => 0;

async function loadTestSuites() {
    if (ALL_SUITES.length > 0) return true;
    try {
        const mod = await import('./tests/index.js');
        ALL_SUITES = Array.isArray(mod.ALL_SUITES) ? mod.ALL_SUITES : [];
        if (typeof mod.getAllTags === 'function') getAllTags = mod.getAllTags;
        if (typeof mod.countTests === 'function') countTests = mod.countTests;
        console.log(`🧪 Suites de tests cargadas: ${ALL_SUITES.length}`);
        return true;
    } catch (err) {
        console.warn('⚠️ No se pudieron cargar las suites de tests:', err.message);
        return false;
    }
}

// ============================================================
// 1. ESTADO GLOBAL
// ============================================================

const STATE = {
    currentTab: 'resumen',
    autoRefresh: true,
    refreshMs: 5000,
    refreshTimer: null,
    lastData: null,
    isFetching: false,
    streamEvents: [],
    maxStreamEvents: 300,
    eventSource: null,
    lastSuccessfulFetch: 0,
    consecutiveFailures: 0,
    abortController: null,

    lifeData: null,
    lifeRefreshTimer: null,

    testResults: [],
    testRunning: false,
    testHistory: [],
    maxTestHistory: 20,

    trainingData: null,
    trainingExamples: [],
    trainingExportInFlight: false,

    pendingImages: [],
    maxPendingImages: 8,
    maxImageDimension: 1024,
    imageJpegQuality: 0.78,
};

const SCRIPTS_STATE = {
    scripts: [],
    nonRunnable: [],
    jobs: [],
    currentJobId: null,
    currentEventSource: null,
    streamEventSource: null,
    runningCount: 0,
    selectedScript: null,
};

const TRAINING_STATE = {
    lastFetchAt: 0,
    lastStats: null,
    examplesFetched: 0,
};

const LOCATION_STATE = {
    watchId: null,
    lastUpdateAt: 0,
    updateIntervalMs: 5 * 60 * 1000,
    lastPosition: null,
    recentInsights: [],
    maxInsights: 100,
    lastStateFetchAt: 0,
    lastCuriosityFetchAt: 0,
    lastContextSummary: null,
    lastConsent: null,
    locationUsedInChat: false,
    lastEnrichedAt: 0,
    lastEnrichment: null,
    lastSentContext: null,
    lastChatInput: null,
};

let _initiativeES = null;

// ============================================================
// 2. HELPERS PUROS
// ============================================================

function escapeHtml(s) {
    return String(s ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#039;');
}

function fmtNum(v) {
    if (v === null || v === undefined) return '—';
    if (typeof v === 'boolean') return v ? 'sí' : 'no';
    if (typeof v === 'number') {
        if (!Number.isFinite(v)) return '—';
        if (Number.isInteger(v)) return v.toLocaleString();
        const abs = Math.abs(v);
        if (abs < 0.01 && abs > 0) return v.toExponential(2);
        if (abs < 1) return v.toFixed(3);
        if (abs < 100) return v.toFixed(2);
        return v.toFixed(1);
    }
    return String(v);
}

function valueClass(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'boolean') return v ? 'bool-true' : 'bool-false';
    if (typeof v === 'number') return 'num';
    if (typeof v === 'string') return 'string';
    return '';
}

function timeAgo(ts) {
    if (!ts) return '—';
    const ageMs = Date.now() - ts;
    const sec = Math.floor(ageMs / 1000);
    if (sec < 5) return 'ahora';
    if (sec < 60) return `hace ${sec}s`;
    if (sec < 3600) return `hace ${Math.floor(sec / 60)}m`;
    if (sec < 86400) return `hace ${Math.floor(sec / 3600)}h`;
    try {
        const d = new Date(ts);
        return d.toLocaleDateString('es', { day: '2-digit', month: '2-digit' }) +
            ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (_) { return '—'; }
}

function fmtDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '—';
    if (seconds < 60) return `${Math.round(seconds)}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
    if (seconds < 86400) {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        return `${h}h ${m}m`;
    }
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    return `${d}d ${h}h`;
}

function $id(id) { return document.getElementById(id); }
function $all(sel) { return document.querySelectorAll(sel); }

function toggleRaw(id) {
    const el = $id(id);
    if (el) el.classList.toggle('show');
}

function setError(msg) {
    const b = $id('error-banner');
    if (!b) return;
    if (msg) {
        b.textContent = msg;
        b.classList.add('show');
    } else {
        b.classList.remove('show');
    }
}

function updateStalenessIndicator() {
    const el = $id('staleness-indicator');
    if (!el) return;
    const age = Date.now() - STATE.lastSuccessfulFetch;
    if (STATE.lastSuccessfulFetch === 0) {
        el.textContent = STATE.consecutiveFailures > 2 ? 'despertando...' : 'sin datos';
        return;
    }
    if (STATE.consecutiveFailures > 0) {
        el.textContent = `stale ${Math.round(age / 1000)}s`;
    } else if (age < 10000) {
        el.textContent = 'en vivo';
    } else if (age < 60000) {
        el.textContent = `hace ${Math.round(age / 1000)}s`;
    } else {
        el.textContent = `hace ${Math.round(age / 60000)}m`;
    }
}

// ============================================================
// 2.5. MÓDULO DE SESIÓN
// ============================================================
const Session = {
    KEY: 'cerebro_session_id',
    _id: null,
    _info: null,

    getId() {
        if (this._id) return this._id;
        try {
            const stored = localStorage.getItem(this.KEY);
            if (stored && /^[a-zA-Z0-9_-]{4,64}$/.test(stored)) {
                this._id = stored;
                return this._id;
            }
        } catch (_) {}
        return null;
    },

    setId(id) {
        if (!id) return;
        this._id = id;
        try { localStorage.setItem(this.KEY, id); } catch (_) {}
    },

    clear() {
        this._id = null;
        this._info = null;
        try { localStorage.removeItem(this.KEY); } catch (_) {}
    },

    async ensure() {
        const existing = this.getId();
        if (existing) {
            try {
                const r = await fetch(`/api/session/${existing}/info`);
                if (r.ok) {
                    const data = await r.json();
                    if (data.success) {
                        this._info = data.info;
                        return existing;
                    }
                }
                if (r.status === 404) {
                    this.clear();
                } else {
                    return existing;
                }
            } catch (_) {
                this.clear(); 
            }
        }

        try {
            const r = await fetch('/api/session', { method: 'POST' });
            const data = await r.json();
            if (data.success && data.sessionId) {
                this.setId(data.sessionId);
                this._info = { sessionId: data.sessionId, exists: true, turnCount: 0 };
                return data.sessionId;
            }
        } catch (err) {
            console.warn('Session.ensure falló:', err);
        }
        return null;
    },

    async loadHistory(limit = 500) {
        const id = this.getId();
        if (!id) return [];
        try {
            const r = await fetch(`/api/session/${id}?limit=${limit}`);
            if (!r.ok) {
                if (r.status === 404) this.clear();
                return [];
            }
            const data = await r.json();
            if (data.success) {
                this._info = data.info;
                return data.turns || [];
            }
        } catch (err) {
            console.warn('Session.loadHistory falló:', err);
        }
        return [];
    },

    async startNew() {
        this.clear();
        return this.ensure();
    },

    getInfo() { return this._info; },
};

// ============================================================
// 3. RENDERERS
// ============================================================

function renderKV(el, obj, options = {}) {
    if (!el) return;
    if (!obj || typeof obj !== 'object') {
        el.innerHTML = '<div class="empty">Sin datos</div>';
        return;
    }
    const skip = new Set(options.skip || []);
    const entries = Object.entries(obj).filter(([k]) => !skip.has(k));
    if (entries.length === 0) {
        el.innerHTML = '<div class="empty">Sin datos</div>';
        return;
    }

    const withBars = options.bars === true;

    const html = entries.map(([k, v]) => {
        let vHtml;

        if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
            const nested = Object.entries(v)
                .slice(0, 5)
                .map(([nk, nv]) => `${nk}: ${fmtNum(nv)}`)
                .join(', ');
            const title = escapeHtml(JSON.stringify(v).substring(0, 200));
            vHtml = `<span class="string" title="${title}">${escapeHtml(nested)}</span>`;
        } else if (Array.isArray(v)) {
            vHtml = `<span class="string">[${v.length} items]</span>`;
        } else if (withBars && typeof v === 'number' && v >= 0 && v <= 100) {
            const pctv = Math.min(100, Math.max(0, v));
            vHtml = `<div class="bar-inline">
                <div class="bar-track"><div class="bar-fill" style="width:${pctv}%"></div></div>
                <span class="bar-val">${pctv.toFixed(1)}</span>
            </div>`;
        } else {
            const vc = valueClass(v);
            vHtml = `<span class="${vc}">${escapeHtml(fmtNum(v))}</span>`;
        }
        return `<div class="k">${escapeHtml(k)}</div><div class="v">${vHtml}</div>`;
    }).join('');

    if (el._lastHtml !== html) {
        el.innerHTML = html;
        el._lastHtml = html;
    }
}

function renderListIfChanged(el, items, builder, emptyMessage = 'Nada por aquí') {
    if (!el) return;
    let html;
    if (!Array.isArray(items) || items.length === 0) {
        html = `<div class="empty">${escapeHtml(emptyMessage)}</div>`;
    } else {
        try {
            html = items.map(builder).join('');
        } catch (err) {
            console.warn('renderListIfChanged builder error:', err);
            html = `<div class="empty">Error al renderizar</div>`;
        }
    }
    if (el._lastHtml !== html) {
        el.innerHTML = html;
        el._lastHtml = html;
    }
}

function renderChips(el, items, cls = '') {
    if (!el) return;
    if (!Array.isArray(items) || items.length === 0) {
        el.innerHTML = '<span class="empty">ninguno</span>';
        return;
    }
    const html = items.map(it => {
        if (typeof it === 'string') {
            return `<span class="chip ${cls}">${escapeHtml(it)}</span>`;
        }
        if (it && typeof it === 'object') {
            const label = it.label || it.name || it.id || JSON.stringify(it).slice(0, 40);
            const c = it.className || cls;
            return `<span class="chip ${c}">${escapeHtml(label)}</span>`;
        }
        return '';
    }).join('');
    if (el._lastHtml !== html) {
        el.innerHTML = html;
        el._lastHtml = html;
    }
}

function renderStatTiles(el, tiles) {
    if (!el) return;
    if (!Array.isArray(tiles) || tiles.length === 0) {
        el.innerHTML = '<div class="empty">Sin estadísticas</div>';
        return;
    }
    const html = tiles.map(t =>
        `<div class="stat-tile ${t.c || ''}">
            <div class="num">${escapeHtml(String(t.n))}</div>
            <div class="lbl">${escapeHtml(t.l)}</div>
        </div>`
    ).join('');
    if (el._lastHtml !== html) {
        el.innerHTML = html;
        el._lastHtml = html;
    }
}

// ============================================================
// 4. API / FETCH
// ============================================================

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const r = await fetch(url, { ...options, signal: ctrl.signal });
        clearTimeout(timer);
        return r;
    } catch (err) {
        clearTimeout(timer);
        throw err;
    }
}

async function fetchAll() {
    if (STATE.abortController) {
        try { STATE.abortController.abort(); } catch (_) {}
    }
    STATE.abortController = new AbortController();
    const controller = STATE.abortController;

    const dot = $id('refresh-dot');
    if (dot) {
        dot.classList.add('loading');
        dot.classList.remove('paused');
    }

    const timer = setTimeout(() => {
        try { controller.abort(); } catch (_) {}
    }, 15000);

    try {
        const r = await fetch('/api/state', {
            headers: { 'Accept': 'application/json' },
            signal: controller.signal,
        });
        clearTimeout(timer);

        if (!r.ok) throw new Error('HTTP ' + r.status);
        const data = await r.json();
        if (!data.success) throw new Error(data.error || 'sin success');

        STATE.lastData = data;
        STATE.lastSuccessfulFetch = Date.now();
        STATE.consecutiveFailures = 0;

        applyAll(data);
        setError(null);
        updateStalenessIndicator();
    } catch (err) {
        clearTimeout(timer);
        if (err.name === 'AbortError') return;
        STATE.consecutiveFailures++;
        console.warn('fetchAll error:', err.message);
        setError('Error al cargar: ' + err.message);
        if (dot) dot.classList.add('paused');
        updateStalenessIndicator();
    } finally {
        if (STATE.abortController === controller) {
            STATE.abortController = null;
        }
        if (dot) dot.classList.remove('loading');
        if (!STATE.autoRefresh && dot) dot.classList.add('paused');
    }
}

async function fetchLife() {
    try {
        const r = await fetchWithTimeout('/api/life', {}, 8000);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const data = await r.json();
        if (!data.success) throw new Error(data.error || 'sin success');
        STATE.lifeData = data;
        applyVida(data);
    } catch (err) {
        console.warn('fetchLife error:', err.message);
    }
}

// ============================================================
// 5. APPLY ALL
// ============================================================

function applyAll(data) {
    const s = data.state || {};
    const sys = s.system || {};
    const mods = s.modules || {};

    const statusDot = $id('status-dot');
    const statusText = $id('status-text');
    if (statusDot) statusDot.style.background = sys.emergency ? '#ff5a7a' : '#4dffb8';
    if (statusText) statusText.textContent = sys.emergency ? 'emergencia' : 'operativo';
    if ($id('stat-cons')) $id('stat-cons').textContent = ((sys.consciousness || 0) * 100).toFixed(0) + '%';
    if ($id('stat-stab')) $id('stat-stab').textContent = ((sys.stability || 0) * 100).toFixed(0) + '%';
    if ($id('stat-cycles')) $id('stat-cycles').textContent = fmtNum(s.cycles || data.metrics?.cycles || 0);
    if ($id('stat-simtime')) $id('stat-simtime').textContent = fmtNum(Math.round((sys.simTime || 0) / 60)) + 'min';

    applyResumen(data, s, sys, mods);
    applyBioquimica(mods);
    applyEmociones(mods, data);
    applyCognitivo(mods);
    applyMemoria(data, mods);
    applyPersonalidad(mods);
    applyMotivacion(mods);
    applySueno(mods);
    applyMotor(mods);
    applyYo(data, mods);
    applyAprendizaje(data, mods);
    applyRedes(data, mods);
    applyConversacion(data);
    applySelfCore(data);
    applyIniciativa(data, mods);

    updateTrainingBadge(data);
    updateLocationTabBadge();

    // [FIX V7.5.4] Renderizar la curiosidad con los datos reales de /api/state
    if (data.locationCuriosity) {
        renderCuriosityState(data.locationCuriosity);
    }
}

// ============================================================
// 6. RESUMEN
// ============================================================

function applyResumen(data, s, sys, mods) {
    const st = $id('resumen-stats');
    if (st) {
        const tiles = [
            { n: s.cycles || 0, l: 'Ciclos', c: '' },
            { n: ((sys.consciousness || 0) * 100).toFixed(0) + '%', l: 'Consciencia', c: 'violet' },
            { n: ((sys.stability || 0) * 100).toFixed(0) + '%', l: 'Estabilidad', c: 'green' },
            { n: ((sys.performance || 0) * 100).toFixed(0) + '%', l: 'Rendimiento', c: 'cyan' },
            { n: Math.round((sys.simTime || 0) / 60) + 'm', l: 'SimTime', c: 'gold' },
            { n: (data.metrics?.modules || []).length || 0, l: 'Módulos', c: '' },
            { n: s.modules?.memory?.episodica || 0, l: 'Memorias', c: 'orange' },
            { n: (s.modules?.emotional?.bienestar || 0).toFixed(0), l: 'Bienestar', c: 'green' },
        ];
        renderStatTiles(st, tiles);
    }

    const upd = $id('resumen-updated');
    if (upd) upd.textContent = new Date().toLocaleTimeString();

    const list = data.metrics?.modules || [];
    if ($id('mod-count')) $id('mod-count').textContent = list.length;
    renderChips($id('modules-chips'), list, 'cyan');

    const fm = data.health?.flushMetrics || data.flushMetrics || {};
    renderKV($id('flush-kv'), {
        'starts': fm.starts || 0,
        'skips': fm.skips || 0,
        'isFlushing': fm.isFlushing || false,
        'pendingPersists': fm.pendingPersists || 0,
    });

    renderKV($id('llm-kv'), {
        'provider': data.health?.llm || '—',
        'isCloud': data.health?.llmCloud ?? false,
        'circuit': data.health?.llmCircuit?.state || '—',
        'failures': data.health?.llmCircuit?.consecutiveFailures || 0,
    });

    renderKV($id('db-kv'), {
        'initialized': data.health?.database || false,
        'schemaVersion': data.metrics?.schemaVersion || '—',
        'latest': data.metrics?.latestSchemaVersion || '—',
    });

    const alerts = sys.activeAlerts || 0;
    if ($id('alerts-count')) $id('alerts-count').textContent = alerts;
    if (alerts > 0) {
        renderListIfChanged($id('alerts-list'), data.health?.alerts || [], a =>
            `<div class="list-item red">
                <span class="item-time">${timeAgo(a.at)}</span>
                <div class="item-body">
                    <div class="item-title">${escapeHtml(a.message || a.type || '—')}</div>
                    <div class="item-meta">${escapeHtml(a.severity ? 'severity ' + a.severity : '')}</div>
                </div>
            </div>`
        );
    } else {
        renderListIfChanged($id('alerts-list'), [], () => '');
    }

    renderListIfChanged($id('events-list'), STATE.streamEvents.slice(-15).reverse(), ev =>
        `<div class="list-item cyan">
            <span class="item-time">${timeAgo(ev.wallTime || ev.at)}</span>
            <div class="item-body">
                <div class="item-title">${escapeHtml(ev.type || '—')}</div>
                <div class="item-meta">${escapeHtml(JSON.stringify(ev.data || {}).slice(0, 100))}</div>
            </div>
        </div>`
    );
}

// ============================================================
// 7. VIDA
// ============================================================

function applyVida(data) {
    if (!data) return;
    const { currentBoot, history, health, watchdog } = data;

    const indicator = $id('life-indicator');
    if (indicator) indicator.textContent = fmtDuration(currentBoot.uptimeSec);

    const riskColor = health.restartRisk === 'high' ? 'red' : health.restartRisk === 'medium' ? 'gold' : 'green';

    renderStatTiles($id('life-stats'), [
        { n: fmtDuration(currentBoot.uptimeSec), l: 'Uptime', c: '' },
        { n: currentBoot.cycles, l: 'Ciclos', c: 'cyan' },
        { n: history.totalLaunches, l: 'Arranques', c: 'gold' },
        { n: history.totalCrashes, l: 'Crashes total', c: 'red' },
        { n: history.recentCrashes.length, l: 'Crashes 1h', c: 'red' },
        { n: history.recentErrors.length, l: 'Errores 1h', c: 'orange' },
        { n: `${health.heapMB}MB`, l: 'Heap', c: 'violet' },
        { n: health.restartRisk, l: 'Riesgo', c: riskColor },
    ]);

    const badge = $id('life-risk-badge');
    if (badge) {
        badge.textContent = health.restartRisk;
        badge.style.color = riskColor === 'red' ? 'var(--red)' : riskColor === 'gold' ? 'var(--gold)' : 'var(--green)';
    }

    renderKV($id('life-boot'), {
        'bootId': currentBoot.bootId, 'pid': currentBoot.pid, 'nodeVersion': currentBoot.nodeVersion,
        'env': currentBoot.env, 'startedAt': new Date(currentBoot.startedAt).toLocaleString(),
        'uptime': fmtDuration(currentBoot.uptimeSec), 'cycles': currentBoot.cycles,
        'slowCycles': currentBoot.slowCycles, 'simTime': currentBoot.simTime.toFixed(1), 'emergency': currentBoot.emergency,
    });

    renderKV($id('life-history'), {
        'totalLaunches': history.totalLaunches, 'totalCrashes': history.totalCrashes,
        'totalErrors': history.totalErrors, 'recentCrashes1h': history.recentCrashes.length,
        'recentErrors1h': history.recentErrors.length,
        'lastShutdown': history.lastShutdown ? `${history.lastShutdown.reason} (${fmtDuration(history.lastShutdown.uptime)})` : '—',
        'lastError': history.lastError ? history.lastError.message?.slice(0, 60) || '—' : '—',
    });

    renderKV($id('life-health'), {
        'emergency': health.emergency, 'stability': +((health.stability || 0) * 100).toFixed(1) + '%',
        'performance': +((health.performance || 0) * 100).toFixed(1) + '%', 'heapMB': health.heapMB,
        'heapTotalMB': health.heapTotalMB, 'rssMB': health.rssMB, 'hasGC': health.hasGC, 'restartRisk': health.restartRisk,
    });

    if (watchdog) {
        renderKV($id('life-watchdog'), {
            'lastCheckAt': timeAgo(watchdog.lastCheckAt), 'stuckCount': watchdog.stuckCount,
            'cyclesLastSeen': watchdog.cyclesLastSeen, 'heapAlerts': watchdog.heapAlerts,
            'totalTriggered': watchdog.totalTriggered, 'totalGCForced': watchdog.totalGCForced,
        });
    }

    const crashesCount = $id('life-crashes-count');
    if (crashesCount) crashesCount.textContent = history.recentCrashes.length;
    renderListIfChanged($id('life-crashes'), history.recentCrashes, c =>
        `<div class="list-item red"><span class="item-time">${timeAgo(c.at)}</span><div class="item-body"><div class="item-title">Boot previo: ${escapeHtml(c.prevBootId || '—')}</div><div class="item-meta">PID: ${c.prevPid || '—'} · gap: ${((c.gapMs || 0) / 1000).toFixed(1)}s</div></div></div>`, 'Sin crashes recientes');

    const errorsCount = $id('life-errors-count');
    if (errorsCount) errorsCount.textContent = history.recentErrors.length;
    renderListIfChanged($id('life-errors'), history.recentErrors, e =>
        `<div class="list-item orange"><span class="item-time">${timeAgo(e.at)}</span><div class="item-body"><div class="item-title">${escapeHtml(e.message || '—')}</div><div class="item-meta">${escapeHtml(e.type || 'error')}${e.fatal ? ' · FATAL' : ''}</div></div></div>`, 'Sin errores recientes');

    renderListIfChanged($id('life-launches'), (history.lastLaunches || []).slice().reverse(), l =>
        `<div class="list-item cyan"><span class="item-time">${timeAgo(l.at)}</span><div class="item-body"><div class="item-title">${escapeHtml(l.id || '—')}</div><div class="item-meta">PID: ${l.pid || '—'} · node ${escapeHtml(l.node || '—')} · ${escapeHtml(l.env || '—')}</div></div></div>`, 'Sin arranques registrados');
}

// ============================================================
// 8. BIOQUÍMICA
// ============================================================
function applyBioquimica(mods) {
    const bio = mods.biochemical || {};
    renderKV($id('bio-state'), {
        'oxigeno': bio.oxigeno, 'energia': bio.energia, 'toxicidad': bio.toxicidad,
        'temperatura': bio.temperatura, 'ph': bio.ph, 'glucosa': bio.glucosa,
        'lactato': bio.lactato, 'recuperacion': bio.recuperacion,
        'fatigaAcumulada': bio.fatigaAcumulada, 'homeostasisDelta': bio.homeostasisDelta,
    }, { bars: true });

    renderKV($id('bio-nt'), {
        'dopamina': bio.dopamina, 'serotonina': bio.serotonina, 'noradrenalina': bio.noradrenalina,
        'cortisol': bio.cortisol, 'oxitocina': bio.oxitocina, 'gaba': bio.gaba,
        'glutamato': bio.glutamato, 'endorfinas': bio.endorfinas, 'acetilcolina': bio.acetilcolina, 'adrenalina': bio.adrenalina,
    }, { bars: true });

    renderKV($id('bio-horm'), {
        'hormonaCrecimiento': bio.hormonaCrecimiento, 'testosterona': bio.testosterona, 'estradiol': bio.estradiol,
        'insulina': bio.insulina, 'glucagon': bio.glucagon, 'leptina': bio.leptina, 'grelina': bio.grelina,
    }, { bars: true });

    renderKV($id('bio-vital'), {
        'frecuenciaCardiaca': bio.frecuenciaCardiaca, 'presionSistolica': bio.presionArterial?.sistolica,
        'presionDiastolica': bio.presionArterial?.diastolica, 'saturacionOxigeno': bio.saturacionOxigeno,
        'ritmoRespiratorio': bio.ritmoRespiratorio, 'variabilidadCardiaca': bio.variabilidadCardiaca,
    });
}

// ============================================================
// 9. EMOCIONES
// ============================================================
function applyEmociones(mods, data) {
    const emo = mods.emotional || {};
    renderKV($id('emo-state'), {
        'alegria': emo.alegria, 'tristeza': emo.tristeza, 'miedo': emo.miedo, 'ira': emo.ira,
        'asco': emo.asco, 'sorpresa': emo.sorpresa, 'confianza': emo.confianza, 'ansiedad': emo.ansiedad,
        'bienestar': emo.bienestar, 'euforia': emo.euforia, 'nostalgia': emo.nostalgia, 'gratitud': emo.gratitud,
        'esperanza': emo.esperanza, 'aceptacion': emo.aceptacion, 'frustracion': emo.frustracion,
        'soledad': emo.soledad, 'conexion': emo.conexion, 'depresion': emo.depresion,
    }, { bars: true, skip: ['_emergentEmotions', '_recentDischarges'] });

    renderKV($id('emo-dims'), {
        'valencia': emo.valencia, 'activacion': emo.activacion, 'dominio': emo.dominio,
        'intensidad': emo.intensidad, 'complejidad': emo.complejidad, 'polaridad': emo.polaridad,
        'regulacion': emo.regulacion, 'humor': emo.humor, 'estabilidad': emo.estabilidad,
    });

    const ee = emo._emergentEmotions || {};
    const eeEntries = Object.entries(ee);
    if (eeEntries.length > 0) {
        const el = $id('emo-emergent');
        const html = eeEntries.map(([k, v]) =>
            `<div class="k">${escapeHtml(k)}</div><div class="v num">${fmtNum(v.value)} <span style="color:var(--muted);font-size:10px;">[${(v.components || []).join('+')}]</span></div>`
        ).join('');
        if (el && el._lastHtml !== html) { el.innerHTML = html; el._lastHtml = html; }
    } else {
        const el = $id('emo-emergent');
        if (el && el._lastHtml !== '<div class="empty">Ninguna emergió aún</div>') {
            el.innerHTML = '<div class="empty">Ninguna emergió aún</div>';
            el._lastHtml = el.innerHTML;
        }
    }

    renderListIfChanged($id('emo-patterns'), emo._activePatterns || [], p =>
        `<div class="list-item violet"><span class="item-time">${fmtNum(p.timeRemaining || 0)}s</span><div class="item-body"><div class="item-title">${escapeHtml(p.type || '—')}</div><div class="item-meta">intensidad ${(p.intensity || 0).toFixed(2)}</div></div></div>`
    );

    renderListIfChanged($id('emo-discharges'), emo._recentDischarges || [], d =>
        `<div class="list-item gold"><span class="item-time">${timeAgo(d.at)}</span><div class="item-body"><div class="item-title">${escapeHtml(d.emotion)} → ${escapeHtml(Object.keys(d.discharge || {}).join(', '))}</div><div class="item-meta">intensidad ${(d.intensity || 0).toFixed(1)}</div></div></div>`
    );
}

// ============================================================
// 10. COGNITIVO
// ============================================================
function applyCognitivo(mods) {
    const cog = mods.cognitive || {};
    renderKV($id('cog-state'), {
        'atencion': cog.atencion, 'concentracion': cog.concentracion, 'memoriaTrabajo': cog.memoriaTrabajo,
        'razonamiento': cog.razonamiento, 'tomaDecisiones': cog.tomaDecisiones, 'fluidez': cog.fluidez,
        'curiosidad': cog.curiosidad, 'creatividad': cog.creatividad, 'fatiga': cog.fatiga, 'estres': cog.estres,
        'carga': cog.carga, 'insight': cog.insight, 'flow': cog.flow, 'bloqueo': cog.bloqueo,
    }, { bars: true });

    renderKV($id('cog-procs'), {
        'eficiencia': cog.eficiencia, 'adaptabilidad': cog.adaptabilidad, 'autoconciencia': cog.autoconciencia,
        'regulacion': cog.regulacion, 'profundidad': cog.profundidad, 'duda': cog.duda,
    });

    const thoughts = cog.thoughtHistory || [];
    if ($id('cog-thoughts-count')) $id('cog-thoughts-count').textContent = thoughts.length;
    renderListIfChanged($id('cog-thoughts'), thoughts.slice(-15).reverse(), t =>
        `<div class="list-item cyan"><span class="item-time">${timeAgo(t.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml(t.contenido || '—')}</div><div class="item-meta">${escapeHtml(t.tipo || '')} · intensidad ${(t.intensidad || 0).toFixed(2)}</div></div></div>`
    );

    const goals = cog.goals || [];
    if ($id('cog-goals-count')) $id('cog-goals-count').textContent = goals.length;
    renderListIfChanged($id('cog-goals'), goals.slice(0, 15), g =>
        `<div class="list-item ${g.permanente ? 'gold' : (g.emergent ? 'green' : '')}"><span class="item-time">P${(g.priority || 0).toFixed(1)}</span><div class="item-body"><div class="item-title">${escapeHtml(g.description || g.type || '—')}</div><div class="item-meta">${escapeHtml(g.origin || '')} · progreso ${(g.progress || 0).toFixed(1)}%</div></div></div>`
    );

    const decisions = cog.decisionHistory || [];
    renderListIfChanged($id('cog-decisions'), decisions.slice(-10).reverse(), d =>
        `<div class="list-item orange"><span class="item-time">${timeAgo(d.wallTime || d.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml(typeof d.decision === 'string' ? d.decision : JSON.stringify(d.decision || '').slice(0, 80))}</div><div class="item-meta">confianza ${(d.confianza || d.confidence || 0).toFixed(2)}</div></div></div>`
    );

    renderCurrentPlan(cog.currentPlan);

    const insights = cog.insightMoments || [];
    renderListIfChanged($id('cog-insights'), insights.slice(-10).reverse(), i =>
        `<div class="list-item gold"><span class="item-time">${timeAgo(i.wallTime || i.simTime)}</span><div class="item-body"><div class="item-title">${escapeHtml(i.description || 'Insight')}</div><div class="item-meta">intensidad ${(i.intensity || 0).toFixed(2)}</div></div></div>`
    );

    const wm = cog._workingMemory || {};
    const wmEl = $id('cog-wm');
    if (wmEl) {
        const html = `<div class="kv"><div class="k">items</div><div class="v num">${wm.cuantos || 0}</div><div class="k">tensión</div><div class="v num">${(wm.tension || 0).toFixed(3)}</div><div class="k">novedad</div><div class="v num">${(wm.novedad || 0).toFixed(3)}</div><div class="k">sugerencia</div><div class="v">${escapeHtml(wm.sugerencia || '—')}</div></div>`;
        if (wmEl._lastHtml !== html) { wmEl.innerHTML = html; wmEl._lastHtml = html; }
    }
}

function renderCurrentPlan(plan) {
    const el = $id('cog-plan');
    if (!el) return;
    if (!plan) {
        const html = '<div class="empty">Sin plan activo</div>';
        if (el._lastHtml !== html) { el.innerHTML = html; el._lastHtml = html; }
        return;
    }
    const html = `<div class="kv"><div class="k">goal</div><div class="v">${escapeHtml(plan.goal?.description || plan.goal?.type || '—')}</div><div class="k">progreso</div><div class="v num">${(plan.progress || 0).toFixed(1)}%</div><div class="k">paso</div><div class="v num">${plan.currentStep || 0} / ${(plan.steps || []).length}</div><div class="k">completado</div><div class="v ${plan.completed ? 'bool-true' : 'bool-false'}">${plan.completed ? 'sí' : 'no'}</div></div><div class="list" style="margin-top:10px;">${(plan.steps || []).slice(0, 10).map((s, i) => `<div class="list-item ${i < plan.currentStep ? 'green' : (i === plan.currentStep ? 'cyan' : '')}"><span class="item-time">${i + 1}</span><div class="item-body"><div class="item-title">${escapeHtml(s.action || s.label || '—')}</div><div class="item-meta">progreso ${(s.progress || 0).toFixed(0)}%</div></div></div>`).join('')}</div>`;
    if (el._lastHtml !== html) { el.innerHTML = html; el._lastHtml = html; }
}

// ============================================================
// 11. MEMORIA
// ============================================================
function applyMemoria(data, mods) {
    const mem = mods.memory || {};
    const st = $id('mem-stats');
    if (st) {
        const tiles = [
            { n: mem.episodica || 0, l: 'Episódica', c: '' },
            { n: mem.semantic || 0, l: 'Semántica', c: 'violet' },
            { n: mem.procedural || 0, l: 'Procedural', c: 'green' },
            { n: mem.working || 0, l: 'Working', c: 'cyan' },
            { n: mem.emocional || 0, l: 'Emocional', c: 'orange' },
            { n: mem.espacial || 0, l: 'Espacial', c: 'gold' },
            { n: mem.social || 0, l: 'Social', c: 'green' },
            { n: mem.motor || 0, l: 'Motor', c: 'cyan' },
        ];
        renderStatTiles(st, tiles);
    }

    const recent = mem._recentMemories || [];
    renderListIfChanged($id('mem-recent'), recent.slice(0, 10), m =>
        `<div class="list-item cyan"><span class="item-time">${timeAgo(m.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml((m.contenido || '').substring(0, 100))}</div><div class="item-meta">${escapeHtml(m.emocion_asociada || '')}</div></div></div>`
    );

    const strongest = mem._strongestMemories || [];
    renderListIfChanged($id('mem-strongest'), strongest.slice(0, 10), m =>
        `<div class="list-item gold"><span class="item-time">${timeAgo(m.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml((m.contenido || '').substring(0, 120))}</div><div class="item-meta">fuerza ${(m.fuerza || 0).toFixed(2)} · imp ${(m.importancia || 0).toFixed(2)}</div></div></div>`
    );
}

async function searchMemories() {
    const input = $id('mem-search-input');
    const q = (input?.value || '').trim();
    if (!q) return;
    try {
        const r = await fetchWithTimeout('/api/memories/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q, limit: 20 }) }, 10000);
        const data = await r.json();
        if (!data.success) return;
        renderListIfChanged($id('mem-search-results'), data.memories || [], m =>
            `<div class="list-item violet"><span class="item-time">${timeAgo(m.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml((m.contenido || '').substring(0, 150))}</div><div class="item-meta">relevancia ${(m.relevancia || 0).toFixed(2)}</div></div></div>`
        );
        const raw = $id('mem-search-raw');
        if (raw) raw.textContent = JSON.stringify(data.memories, null, 2);
    } catch (e) { console.warn(e); }
}

// ============================================================
// 12. PERSONALIDAD
// ============================================================
function applyPersonalidad(mods) {
    const p = mods.personality || {};
    const traits = p.traits || {};
    renderKV($id('pers-traits'), {
        'openness': traits.openness, 'conscientiousness': traits.conscientiousness,
        'extraversion': traits.extraversion, 'agreeableness': traits.agreeableness, 'neuroticism': traits.neuroticism,
    });
    renderChips($id('pers-description'), [p.description || '—'], 'gold');
    renderKV($id('pers-subtraits'), p.subTraits || {});
    renderKV($id('pers-dev'), {
        'personalityDevelopment': p.personalityDevelopment, 'estabilidad': p.state?.estabilidad,
        'madurez': p.state?.madurez, 'sabiduria': p.state?.sabiduria, 'autenticidad': p.state?.autenticidad,
    });

    const auto = p._emotionalAutobiography || {};
    const top = auto.topCauses || [];
    if ($id('pers-imprints-count')) $id('pers-imprints-count').textContent = auto.total || 0;
    renderListIfChanged($id('pers-imprints'), top.slice(0, 8), c =>
        `<div class="list-item violet"><span class="item-time">×${c.count}</span><div class="item-body"><div class="item-title">${escapeHtml(c.cause || '—')}</div><div class="item-meta">${(c.emotions || []).join(', ')}</div></div></div>`
    );

    const dev = p._developmentChronicle || {};
    renderListIfChanged($id('pers-milestones'), dev.milestones || [], m =>
        `<div class="list-item green"><span class="item-time">${timeAgo(m.at)}</span><div class="item-body"><div class="item-title">${escapeHtml(m.name || '—')}</div><div class="item-meta">${escapeHtml(m.description || '')}</div></div></div>`
    );
}

// ============================================================
// 13. MOTIVACIÓN
// ============================================================
function applyMotivacion(mods) {
    const m = mods.motivation || {};
    const state = m.state || {};
    renderKV($id('mot-state'), {
        'intensidadMotivacional': state.intensidadMotivacional, 'satisfaccionGeneral': state.satisfaccionGeneral,
        'urgencia': state.urgencia, 'persistencia': state.persistencia, 'impulsoActual': state.impulsoActual,
        'nivelActivacion': state.nivelActivacion, 'frustracion': state.frustracion, 'esperanza': state.esperanza, 'determinacion': state.determinacion,
    });
    renderKV($id('mot-drives'), m.drives || {}, { bars: true });
    renderKV($id('mot-satisfaction'), m.satisfactions || {}, { bars: true });

    const goals = m.goals || [];
    if ($id('mot-goals-count')) $id('mot-goals-count').textContent = goals.length;
    renderListIfChanged($id('mot-goals'), goals, g =>
        `<div class="list-item ${g.completada ? 'green' : (g.emergente ? 'gold' : '')}"><span class="item-time">P${(g.prioridad || 0).toFixed(1)}</span><div class="item-body"><div class="item-title">${escapeHtml(g.descripcion || g.tipo || '—')}</div><div class="item-meta">${escapeHtml(g.tipo || '')} · progreso ${(g.progreso || 0).toFixed(1)}%${g.emergente ? ' · emergente' : ''}</div></div></div>`
    );

    renderListIfChanged($id('mot-achievements'), m._recentAchievements || [], a =>
        `<div class="list-item green"><span class="item-time">${timeAgo(a.at)}</span><div class="item-body"><div class="item-title">${escapeHtml(a.descripcion || a.tipo || '—')}</div><div class="item-meta">P${(a.prioridad || 0).toFixed(1)} · ${((a.duracion || 0) / 1000).toFixed(0)}s</div></div></div>`
    );

    renderKV($id('mot-weights'), m._priorityWeights || {});

    const controlEl = $id('mot-emergent-control');
    if (controlEl) {
        renderKV(controlEl, {
            'creadas total': m._emergentGoalsCreated ?? 0,
            'creadas esta hora': `${m._emergentGoalsThisHour ?? 0} / ${m._maxPerHour ?? 4}`,
            'rechazadas': m._emergentGoalsRejected ?? 0,
            'cooldown activo': m._activeConfig?.emergentGoalIntervalMs ? `${m._activeConfig.emergentGoalIntervalMs / 1000}s` : '—',
            'min estabilidad': m._activeConfig?.minStabilityForEmergent ?? '—',
            'min budget': m._activeConfig?.minBudgetForEmergent ?? '—',
        });
    }

    const rejectionsEl = $id('mot-emergent-rejections');
    if (rejectionsEl) {
        const reasons = m._emergentGoalsRejectedReasons || {};
        const entries = Object.entries(reasons).sort((a, b) => b[1] - a[1]);
        renderListIfChanged(rejectionsEl, entries, ([reason, count]) =>
            `<div class="list-item orange"><span class="item-time">×${count}</span><div class="item-body"><div class="item-title">${escapeHtml(reason)}</div></div></div>`, 'Sin rechazos registrados');
    }
}

// ============================================================
// 14. SUEÑO
// ============================================================
function applySueno(mods) {
    const sl = mods.sleep || {};
    renderKV($id('sleep-state'), {
        'estado': sl.estado, 'profundidad': sl.profundidad, 'tiempoDormido': sl.tiempoDormido,
        'ciclosCompletos': sl.ciclosCompletos, 'despertares': sl.despertares, 'tiempoREM': sl.tiempoREM,
    });
    renderKV($id('sleep-quality'), {
        'calidadSueño': sl.calidadSueño, 'eficienciaSueño': sl.eficienciaSueño,
        'recuperacionFisica': sl.recuperacionFisica, 'reduccionCortisol': sl.reduccionCortisol,
    }, { bars: true });
    renderKV($id('sleep-pressure'), {
        'presionSueño': sl.presionSueño, 'deudaSueño': sl.deudaSueño, '_pressureStory': sl._pressureStory || '—',
    });

    renderListIfChanged($id('sleep-dreams'), sl.dreamLog || [], d =>
        `<div class="list-item violet"><span class="item-time">${timeAgo(d.timestamp || d.at)}</span><div class="item-body"><div class="item-title">${escapeHtml(d.theme || d.tema || '—')}</div><div class="item-meta">${escapeHtml(d.emotion || 'neutral')} · intensidad ${(d.intensidad || 0).toFixed(2)}</div></div></div>`
    );
}

// ============================================================
// 15. MOTOR
// ============================================================
function applyMotor(mods) {
    const mt = mods.motor || {};
    renderKV($id('motor-state'), {
        'coordinacion': mt.coordinacion, 'fuerza': mt.fuerza, 'velocidad': mt.velocidad,
        'precision': mt.precision, 'fatiga': mt.fatiga, 'tension': mt.tension, 'fluidez': mt.fluidez, 'reflejos': mt.reflejos,
    }, { bars: true });

    const skills = mt._motorSkills || mt.motorSkills || [];
    if ($id('motor-skills-count')) $id('motor-skills-count').textContent = skills.length;
    renderListIfChanged($id('motor-skills'), skills.slice(0, 20), s =>
        `<div class="list-item ${s.tipo === 'compuesta' ? 'violet' : ''}"><span class="item-time">N${(s.nivel || 0).toFixed(0)}</span><div class="item-body"><div class="item-title">${escapeHtml(s.nombre || '—')}</div><div class="item-meta">${escapeHtml(s.tipo || '')} · mastery ${(s.mastery || 0).toFixed(0)} · ${escapeHtml(s.fase || '')}</div></div></div>`
    );

    renderKV($id('motor-current'), { 'currentAction': mt.currentAction ? 'sí' : 'no', 'actionQueue': mt.actionQueue?.length || 0 });

    const reflexStats = mt._reflexLearner || {};
    if ($id('motor-reflexes-count')) $id('motor-reflexes-count').textContent = reflexStats.learnedReflexes || 0;
    renderListIfChanged($id('motor-reflexes'), reflexStats.recent || [], r =>
        `<div class="list-item green"><span class="item-time">×${r.successes || 0}</span><div class="item-body"><div class="item-title">${escapeHtml(r.trigger || '—')} → ${escapeHtml(r.response || '—')}</div><div class="item-meta">fallos ${r.failures || 0}</div></div></div>`
    );

    const comp = mt._composites || {};
    renderListIfChanged($id('motor-composites'), comp.recent || [], c =>
        `<div class="list-item violet"><span class="item-time">${timeAgo(c.at)}</span><div class="item-body"><div class="item-title">${escapeHtml(c.name || '—')}</div><div class="item-meta">${(c.components || []).join(' + ')}</div></div></div>`
    );
}

// ============================================================
// 16. EL YO
// ============================================================
function applyYo(data, mods) {
    const id = mods.identityInference || {};
    renderKV($id('yo-identity'), { 'confidence': id.confidence, 'patternsCount': id.patterns?.total || 0 });
    renderListIfChanged($id('yo-identity-stmts'), (id.strongestStatements || []).slice(0, 5), s =>
        `<div class="list-item violet"><span class="item-time">${((s.confidence || 0) * 100).toFixed(0)}%</span><div class="item-body"><div class="item-title">${escapeHtml(s.statement || '—')}</div></div></div>`
    );

    const sk = mods.stakes || {};
    renderKV($id('yo-stakes-summary'), { 'count': sk.stakesCount || 0, 'threatLevel': sk.threatLevel, 'globalPressure': sk.globalPressure, 'atRisk': sk.atRiskCount || 0 });
    renderListIfChanged($id('yo-stakes'), (sk.stakes || []).slice(0, 8), s =>
        `<div class="list-item ${s.atRisk ? 'red' : ''}"><span class="item-time">${((1 - (s.lossRatio || 0)) * 100).toFixed(0)}%</span><div class="item-body"><div class="item-title">${escapeHtml(s.label || '—')}</div><div class="item-meta">value ${(s.value || 0).toFixed(2)} · peso ${(s.weight || 0).toFixed(2)}</div></div></div>`
    );

    const cv = mods.coreValues || {};
    renderKV($id('yo-values-summary'), { 'core': cv.coreCount || 0, 'total': cv.valuesCount || 0, 'immutables': cv.immutableCount || 0, 'clusters': cv.clustersCount || 0 });
    renderListIfChanged($id('yo-values'), (cv.coreValues || []).slice(0, 8), v =>
        `<div class="list-item gold"><span class="item-time">${((v.weight || 0) * 100).toFixed(0)}%</span><div class="item-body"><div class="item-title">${escapeHtml(v.name || '—')}</div><div class="item-meta">${escapeHtml(v.direction || '')}</div></div></div>`
    );

    const rs = mods.refusalSystem || {};
    renderKV($id('yo-refusal-summary'), { 'activeCount': rs.activeCount || 0, 'totalHeld': rs.totalHeld || 0, 'totalCeded': rs.totalCeded || 0 });
    renderListIfChanged($id('yo-refusals'), (rs.activeRefusals || []).slice(0, 5), r =>
        `<div class="list-item red"><span class="item-time">${(r.heldSeconds || 0).toFixed(0)}s</span><div class="item-body"><div class="item-title">${escapeHtml(r.target || '—')}</div><div class="item-meta">${escapeHtml(r.reason || '')}</div></div></div>`
    );

    const reg = mods.regretSystem || {};
    renderKV($id('yo-regret-summary'), { 'totalRegrets': reg.totalRegrets || 0, 'activeRegrets': reg.activeRegrets || 0, 'activeRestrictions': reg.activeRestrictions || 0 });
    renderListIfChanged($id('yo-regrets'), (reg.topRegrets || []).slice(0, 5), r =>
        `<div class="list-item red"><span class="item-time">${(r.magnitude || 0).toFixed(2)}</span><div class="item-body"><div class="item-title">${escapeHtml(r.action || '—')}</div><div class="item-meta">${escapeHtml(r.reason || '')}</div></div></div>`
    );

    const bs = mods.bodySchema || {};
    renderKV($id('yo-body'), { 'posture': bs.posture, 'overallTension': bs.overallTension, 'overallWarmth': bs.overallWarmth, 'overallHeaviness': bs.overallHeaviness });
    renderChips($id('yo-body-sensations'), (bs.activeSensations || []).map(s => ({ label: `${s.label} (${s.description})`, className: 'cyan' })), 'cyan');

    const t = mods.subjectiveTime || {};
    renderKV($id('yo-time'), { 'objectiveAgeSec': t.objectiveAgeSec, 'subjectiveAgeSec': t.subjectiveAgeSec, 'ratio': t.ratio, 'currentDilation': t.currentDilation });

    const met = mods.metabolism || {};
    renderKV($id('yo-metabolism'), { 'budget': met.budget, 'budgetRatio': met.budgetRatio, 'hungerSignal': met.hungerSignal, 'abundanceSignal': met.abundanceSignal, 'starvation': met.starvation, 'critical': met.critical });

    const coher = mods.coherencePressure || {};
    renderKV($id('yo-coherence'), { 'pressureLevel': coher.pressureLevel, 'activeCount': coher.activeCount });
    renderListIfChanged($id('yo-contradictions'), (coher.activeContradictions || []).slice(0, 5), c =>
        `<div class="list-item red"><span class="item-time">${(c.severity || 0).toFixed(2)}</span><div class="item-body"><div class="item-title">${escapeHtml(c.description || '—')}</div><div class="item-meta">${escapeHtml(c.type || '')}</div></div></div>`
    );

    const sac = mods.sacrificeEconomy || {};
    renderKV($id('yo-sacrifice'), { 'pendingCount': sac.pendingCount || 0, 'completedCount': sac.completedCount || 0, 'closedDoorsCount': sac.closedDoorsCount || 0 });

    const fin = mods.finitude || {};
    renderKV($id('yo-finitude'), { 'ageMs': fin.ageMs, 'deathAwareness': fin.deathAwareness, 'mortalitySalience': fin.mortalitySalience, 'hasLastWill': fin.hasLastWill });

    const cont = mods.continuity || {};
    renderKV($id('yo-continuity'), {
        'daysLived': cont.daysLived, 'pastDaysCount': cont.pastDaysCount, 'openArcsCount': cont.openArcsCount,
        'totalArcs': cont.totalArcs, 'autoOpened': cont.autoManagement?.autoOpenedCount || 0, 'autoClosed': cont.autoManagement?.autoClosedCount || 0,
    });
    renderListIfChanged($id('yo-arcs'), (cont.openArcs || []).slice(0, 8), a =>
        `<div class="list-item ${a.autoOpened ? 'green' : 'cyan'}"><span class="item-time">${a.ageHours}h</span><div class="item-body"><div class="item-title">${escapeHtml(a.label || '—')}</div><div class="item-meta">${escapeHtml(a.triggerType || '')}${a.autoOpened ? ' · auto' : ''}</div></div></div>`
    );

    const play = mods.playSystem || {};
    const rit = mods.ritualSystem || {};
    renderKV($id('yo-play-ritual'), { 'playfulness': play.playfulness, 'totalPlays': play.totalPlays, 'ritualsTotal': rit.totalRituals, 'establishedCount': rit.establishedCount });

    const op = mods.selfOpacity || {};
    renderKV($id('yo-opacity'), { 'globalAccuracy': op.globalAccuracy, 'accuracySamples': op.accuracySamples, 'calibrated': op.calibrated, 'pendingInterpretations': op.pendingInterpretations });

    const om = mods.otherModel || {};
    renderKV($id('yo-other'), { 'totalAgents': om.totalAgents, 'currentAgentId': om.currentAgentId });
    renderListIfChanged($id('yo-agents'), [], () => '');

    const rec = mods.recognitionSystem || {};
    renderKV($id('yo-peers'), { 'peersCount': rec.peersCount, 'recognizedCount': rec.recognizedCount, 'totalRecognitions': rec.totalRecognitions });
    renderListIfChanged($id('yo-peer-list'), (rec.recognizedPeers || []).slice(0, 5), p =>
        `<div class="list-item violet"><span class="item-time">${(p.contacts || 0)}</span><div class="item-body"><div class="item-title">${escapeHtml(p.name || p.id || '—')}</div><div class="item-meta">reconocido</div></div></div>`
    );
}

// ============================================================
// 17. APRENDIZAJE
// ============================================================
function applyAprendizaje(data, mods) {
    const cog = mods.cognitive || {};
    const mot = mods.motor || {};
    const pers = mods.personality || {};
    const mot2 = mods.motivation || {};

    const st = $id('learn-stats');
    if (st) {
        const cg = cog._operationGenesis || {};
        const refs = mot._reflexLearner?.learnedReflexes || 0;
        const comps = mot._composites?.composites || 0;
        const dev = pers.personalityDevelopment || 0;
        const calib = mot2._calibrationSamples || 0;
        const tiles = [
            { n: cg.generatedOps || 0, l: 'Ops cognitivas', c: 'violet' },
            { n: refs, l: 'Reflejos aprendidos', c: 'green' },
            { n: comps, l: 'Composites', c: 'cyan' },
            { n: calib, l: 'Muestras calibración', c: 'gold' },
            { n: (dev * 100).toFixed(1) + '%', l: 'Desarrollo', c: 'orange' },
            { n: mot2._emergentGoalsCreated || 0, l: 'Metas emergentes', c: 'green' },
        ];
        renderStatTiles(st, tiles);
    }

    const feed = data.health?.learningFeed || data.learningFeed || [];
    renderListIfChanged($id('learn-feed'), feed.slice(0, 20), f =>
        `<div class="list-item ${f.kind === 'pattern' ? 'violet' : (f.kind === 'skill' ? 'green' : 'gold')}"><span class="item-time">${timeAgo(f.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml(f.title || '—')}</div><div class="item-meta">${escapeHtml(f.meta || '')}</div></div></div>`
    );

    const cg = cog._operationGenesis || {};
    renderKV($id('learn-cogops-summary'), { 'generatedOps': cg.generatedOps || 0, 'sequencesTracked': cg.sequencesTracked || 0, 'formedTotal': cg.formedTotal || 0, 'forgottenTotal': cg.forgottenTotal || 0 });
    renderListIfChanged($id('learn-cogops'), (cg.opNames || []).map(name => ({ name, top: cg.top?.find(x => x.name === name) })), op =>
        `<div class="list-item violet"><span class="item-time">×${op.top?.uses || 0}</span><div class="item-body"><div class="item-title">${escapeHtml(op.name)}</div><div class="item-meta">peso ${(op.top?.weight || 0).toFixed(3)}</div></div></div>`
    );

    const comps = mot._composites || {};
    renderKV($id('learn-composites-summary'), { 'composites': comps.composites || 0 });
    renderListIfChanged($id('learn-composites'), comps.recent || [], c =>
        `<div class="list-item cyan"><span class="item-time">${timeAgo(c.at)}</span><div class="item-body"><div class="item-title">${escapeHtml(c.name)}</div><div class="item-meta">${(c.components || []).join(' + ')}</div></div></div>`
    );

    const refs = mot._reflexLearner?.recent || [];
    renderListIfChanged($id('learn-reflexes'), refs, r =>
        `<div class="list-item green"><span class="item-time">×${r.successes}</span><div class="item-body"><div class="item-title">${escapeHtml(r.trigger)} → ${escapeHtml(r.response)}</div><div class="item-meta">fallos ${r.failures}</div></div></div>`
    );

    renderKV($id('learn-meta'), { 'weights': JSON.stringify(mot2._priorityWeights || {}), 'samples': mot2._calibrationSamples || 0 });

    const evol = (data.personalityEvolution || []).slice(-15).reverse();
    renderListIfChanged($id('learn-pers-evol'), evol, e =>
        `<div class="list-item gold"><span class="item-time">${timeAgo(e.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml(e.rasgo || '—')}</div><div class="item-meta">${(e.valor_anterior || 0).toFixed(2)} → ${(e.valor_nuevo || 0).toFixed(2)}</div></div></div>`
    );
}

// ============================================================
// 18. REDES
// ============================================================
function applyRedes(data, mods) {
    const neural = data.neural;
    const emptyEl = $id('neural-empty');
    const stateEl = $id('neural-state');

    if (!neural || !neural.built) {
        if (emptyEl) emptyEl.style.display = 'block';
        if (stateEl) stateEl.innerHTML = '';
    } else {
        if (emptyEl) emptyEl.style.display = 'none';
        renderKV(stateEl, {
            'health': neural.health, 'meanSpikeRate': neural.meanSpikeRate, 'eiBalance': neural.excitationInhibitionBalance,
            'oscillationBand': neural.oscillationBand, 'silencedNeurons': neural.silencedNeurons, 'overactiveNeurons': neural.overactiveNeurons,
            'prunedNeurons': neural.prunedNeurons, 'grownNeurons': neural.grownNeurons, 'replaysExecuted': neural.replaysExecuted,
        });
    }

    renderKV($id('neural-activity'), data.neural?.substrate?.populations || {});
    renderKV($id('neural-osc'), data.neural?.healthTexture || {});

    const ia = data.internalAI || {};
    renderKV($id('ia-kg'), ia.kg || {});

    renderListIfChanged($id('ia-monologue'), (ia.recentMonologue || []).slice(-10).reverse(), m =>
        `<div class="list-item cyan"><span class="item-time">${timeAgo(m.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml(m.text || '—')}</div><div class="item-meta">${escapeHtml(m.mood || '')} · ${escapeHtml(m.drive || '')}</div></div></div>`
    );

    renderKV($id('ia-value'), ia.value || {});
}

// ============================================================
// 19. CONVERSACIÓN Y CHAT
// ============================================================
function applyConversacion(data) {
    const cs = data.health?.conversation || {};
    renderKV($id('conv-stats'), cs);
    fetchConvSessions();
}

async function fetchConvSessions() {
    try {
        const r = await fetchWithTimeout('/api/conversation/sessions', {}, 8000);
        if (!r.ok) return;
        const data = await r.json();
        if (!data.success) return;
        renderListIfChanged($id('conv-sessions'), (data.sessions || []).slice(0, 10), s =>
            `<div class="list-item cyan"><span class="item-time">${s.turn_count}T</span><div class="item-body"><div class="item-title">${escapeHtml(s.session_id)}</div><div class="item-meta">${timeAgo(s.last_activity_at)} · ${s.topics_count} temas</div></div></div>`
        );
    } catch (_) {}
}

let _imageIdCounter = 0;

function _resizeImage(file, maxDim = 1024, quality = 0.78) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => {
            const img = new Image();
            img.onload = () => {
                let { width, height } = img;
                const scale = Math.min(1, maxDim / Math.max(width, height));
                const newW = Math.round(width * scale);
                const newH = Math.round(height * scale);
                const canvas = document.createElement('canvas');
                canvas.width = newW;
                canvas.height = newH;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, newW, newH);
                const mime = 'image/jpeg';
                const dataUrl = canvas.toDataURL(mime, quality);
                const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
                resolve({ dataUrl, base64, width: newW, height: newH, originalSize: file.size, resizedBytes: Math.round(base64.length * 0.75) });
            };
            img.onerror = () => reject(new Error('No se pudo decodificar la imagen'));
            img.src = e.target.result;
        };
        reader.onerror = () => reject(new Error('No se pudo leer el archivo'));
        reader.readAsDataURL(file);
    });
}

async function addImages(files) {
    if (!files || files.length === 0) return;
    const arr = Array.from(files);
    const remaining = STATE.maxPendingImages - STATE.pendingImages.length;
    if (remaining <= 0) return;

    const toProcess = arr.slice(0, remaining);

    for (const file of toProcess) {
        if (!file.type || !file.type.startsWith('image/')) continue;
        const id = `img_${Date.now()}_${++_imageIdCounter}`;
        const placeholder = { id, name: file.name || `imagen_${_imageIdCounter}.jpg`, size: file.size, dataUrl: null, base64: null, width: 0, height: 0, processing: true, error: null };
        STATE.pendingImages.push(placeholder);
        renderImagePreviews();

        try {
            const result = await _resizeImage(file, STATE.maxImageDimension, STATE.imageJpegQuality);
            const idx = STATE.pendingImages.findIndex(i => i.id === id);
            if (idx < 0) continue;
            STATE.pendingImages[idx] = { ...placeholder, dataUrl: result.dataUrl, base64: result.base64, width: result.width, height: result.height, processing: false, resizedBytes: result.resizedBytes };
        } catch (err) {
            const idx = STATE.pendingImages.findIndex(i => i.id === id);
            if (idx < 0) continue;
            STATE.pendingImages[idx].processing = false;
            STATE.pendingImages[idx].error = err.message;
        }
        renderImagePreviews();
    }
}

function removeImage(id) {
    STATE.pendingImages = STATE.pendingImages.filter(i => i.id !== id);
    renderImagePreviews();
}

function clearImages() {
    STATE.pendingImages = [];
    renderImagePreviews();
}

function renderImagePreviews() {
    const container = $id('chat-images-preview');
    const btn = $id('chat-images-btn');
    if (!container) return;

    if (STATE.pendingImages.length === 0) {
        container.classList.remove('visible');
        container.innerHTML = '';
        if (btn) {
            btn.classList.remove('has-images');
            const badge = btn.querySelector('.icon-badge');
            if (badge) badge.remove();
        }
        return;
    }

    container.classList.add('visible');
    const html = STATE.pendingImages.map(img => {
        const cls = img.processing ? 'processing' : (img.error ? 'error' : '');
        const thumb = img.dataUrl ? `<img src="${img.dataUrl}" alt="${escapeHtml(img.name)}" title="${escapeHtml(img.name)}">` : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:22px;">🖼️</div>`;
        const sizeLabel = img.processing ? '…' : img.error ? '⚠️' : `${Math.round((img.resizedBytes || 0) / 1024)}K`;
        return `<div class="chat-image-item ${cls}" data-img-id="${escapeHtml(img.id)}">${thumb}<div class="img-size">${escapeHtml(sizeLabel)}</div><button type="button" class="img-remove" data-remove-id="${escapeHtml(img.id)}" title="Quitar imagen">×</button></div>`;
    }).join('');

    container.innerHTML = html;

    if (btn) {
        btn.classList.add('has-images');
        let badge = btn.querySelector('.icon-badge');
        if (!badge) { badge = document.createElement('span'); badge.className = 'icon-badge'; btn.appendChild(badge); }
        badge.textContent = String(STATE.pendingImages.length);
    }

    container.querySelectorAll('[data-remove-id]').forEach(el => {
        el.addEventListener('click', (e) => { e.stopPropagation(); removeImage(el.dataset.removeId); });
    });
}

function openImagePicker() {
    const input = $id('chat-images-input');
    if (input) input.click();
}

function updateVisionBadge(hasVision) {
    const badge = $id('chat-vision-badge');
    if (!badge) return;
    badge.style.display = hasVision ? 'inline-flex' : 'none';
}

async function fetchVisionStatus() {
    try {
        const r = await fetchWithTimeout('/api/health', {}, 8000);
        if (!r.ok) return;
        const data = await r.json();
        updateVisionBadge(data?.llmCircuit?.vision?.configured || data?.llmCircuit?.vision?.available || false);
    } catch (_) {}
}

function wireImageDropZone() {
    const chatMini = document.querySelector('.chat-mini');
    const chatInput = $id('chat-input');
    if (!chatMini) return;

    let dragCounter = 0;
    chatMini.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); dragCounter++; chatMini.classList.add('drag-over'); } });
    chatMini.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    chatMini.addEventListener('dragleave', () => { dragCounter = Math.max(0, dragCounter - 1); if (dragCounter === 0) chatMini.classList.remove('drag-over'); });
    chatMini.addEventListener('drop', async (e) => { if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) { e.preventDefault(); dragCounter = 0; chatMini.classList.remove('drag-over'); await addImages(e.dataTransfer.files); } });

    const onPaste = async (e) => {
        if (!e.clipboardData) return;
        const items = e.clipboardData.items;
        if (!items) return;
        const imageFiles = [];
        for (let i = 0; i < items.length; i++) { if (items[i].type && items[i].type.startsWith('image/')) { const file = items[i].getAsFile(); if (file) imageFiles.push(file); } }
        if (imageFiles.length > 0) { e.preventDefault(); await addImages(imageFiles); }
    };
    if (chatInput) chatInput.addEventListener('paste', onPaste);
    chatMini.addEventListener('paste', onPaste);
}

function requestOneShotPosition(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        if (!navigator.geolocation) { reject(new Error('Sin geolocalización')); return; }
        navigator.geolocation.getCurrentPosition(
            (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, source: 'gps_oneshot' }),
            (err) => reject(new Error(err.message || 'Error GPS')),
            { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 }
        );
    });
}

async function forceGeolocationRefresh() {
    const statusEl = $id('loc-action-status');
    try {
        if (statusEl) statusEl.textContent = '📡 Solicitando posición GPS…';
        const pos = await requestOneShotPosition(20000);
        if (statusEl) statusEl.textContent = '📡 Posición obtenida. Enviando…';
        const result = await pushLocationUpdate(pos);
        if (result.ok) { if (statusEl) statusEl.textContent = '✅ Ubicación actualizada.'; setTimeout(() => fetchLocationState(), 300); }
        else { if (statusEl) statusEl.textContent = `❌ Error: ${result.error}`; }
    } catch (err) { if (statusEl) statusEl.textContent = `❌ GPS: ${err.message}`; }
}

function buildLocationContext() {
    if (!LOCATION_STATE.lastConsent?.granted) return null;
    const ctx = LOCATION_STATE.lastContextSummary;
    if (ctx && !ctx._stale && Number.isFinite(ctx.lat) && Number.isFinite(ctx.lng)) {
        return { place: ctx.place || null, placeName: ctx.placeName || null, address: ctx.address || null, city: ctx.city || null, region: ctx.region || null, country: ctx.country || null, countryCode: ctx.countryCode || null, timezone: ctx.timezone || null, lat: ctx.lat, lng: ctx.lng, ageMinutes: ctx.ageMinutes ?? 0, summary: ctx.summary || null };
    }
    const pos = LOCATION_STATE.lastPosition;
    if (pos && Number.isFinite(pos.lat) && Number.isFinite(pos.lng)) {
        return { lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy ?? null, source: pos.source || 'client', ageMinutes: Math.round((Date.now() - LOCATION_STATE.lastUpdateAt) / 60000), summary: `Coordenadas: ${pos.lat.toFixed(4)}, ${pos.lng.toFixed(4)}` };
    }
    return null;
}

async function sendChat() {
    const input = $id('chat-input');
    const text = (input?.value || '').trim();
    const imagesToSend = STATE.pendingImages.filter(img => !img.processing && !img.error && img.base64).map(img => ({ id: img.id, dataUrl: img.dataUrl, base64: img.base64 }));
    if (!text && imagesToSend.length === 0) return;

    const messagesEl = $id('chat-messages');
    if (!messagesEl) return;

    let sessionId = Session.getId();
    if (!sessionId) sessionId = await Session.ensure();

    const thumbsHtml = imagesToSend.length > 0 ? `<div class="chat-msg-images">${imagesToSend.map(img => `<img src="${img.dataUrl}" alt="adjunto" />`).join('')}</div>` : '';
    const msgClass = imagesToSend.length > 0 ? 'chat-msg user with-images' : 'chat-msg user';
    const textHtml = text ? escapeHtml(text) : `<em style="color:var(--muted);">[${imagesToSend.length} imagen(es)]</em>`;

    messagesEl.innerHTML += `<div class="${msgClass}">${thumbsHtml}${textHtml}<div class="meta">${new Date().toLocaleTimeString()}</div></div>`;
    if (input) input.value = '';
    clearImages();
    messagesEl.scrollTop = messagesEl.scrollHeight;

    const btn = $id('chat-send');
    if (btn) { btn.disabled = true; btn.textContent = '...'; }

    try {
        const headers = { 'Content-Type': 'application/json' };
        if (sessionId) headers['X-Session-Id'] = sessionId;
        const payload = { message: text };
        if (imagesToSend.length > 0) payload.images = imagesToSend.map(img => img.base64);

        const locCtx = buildLocationContext();
        if (locCtx) {
            payload.locationContext = locCtx;
            LOCATION_STATE.lastSentContext = locCtx;
            LOCATION_STATE.lastChatInput = { hasCity: !!locCtx.city, hasCountry: !!locCtx.country, hasAddress: !!(locCtx.address || locCtx.placeName), lat: locCtx.lat, lng: locCtx.lng, ageMinutes: locCtx.ageMinutes, at: Date.now() };
        }

        const r = await fetchWithTimeout('/api/chat', { method: 'POST', headers, body: JSON.stringify(payload) }, 180000);
        const data = await r.json();

        if (data.session_id && data.session_id !== sessionId) Session.setId(data.session_id);

        if (data.success) {
            const metaExtra = imagesToSend.length > 0 ? ' · 🖼️' : '';
            const locMeta = data.location_used ? ' · 🛰️' : '';
            const toolsMeta = data.tools_used > 0 ? ` · 🔌${data.tools_used}` : '';
            messagesEl.innerHTML += `<div class="chat-msg brain">${escapeHtml(data.message)}<div class="meta">${escapeHtml(data.emotion || '')}${metaExtra}${locMeta}${toolsMeta} · ${new Date().toLocaleTimeString()}</div></div>`;
            if (data.location_used) { LOCATION_STATE.locationUsedInChat = true; updateChatLocationBadge(true); }
        } else {
            messagesEl.innerHTML += `<div class="chat-msg brain" style="color:#ffa8b8;">Error: ${escapeHtml(data.error || '')}</div>`;
        }
        messagesEl.scrollTop = messagesEl.scrollHeight;

        if (sessionId) { fetch(`/api/session/${sessionId}/info`).then(r => r.json()).then(d => { if (d.success) Session._info = d.info; updateSessionIndicator(); }).catch(() => {}); }
    } catch (e) {
        messagesEl.innerHTML += `<div class="chat-msg brain" style="color:#ffa8b8;">Error: ${escapeHtml(e.message)}</div>`;
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Enviar'; }
    }
}

function updateChatLocationBadge(show) {
    const badge = $id('chat-location-badge');
    if (badge) badge.style.display = show ? 'inline-flex' : 'none';
}

function updateSessionIndicator() {
    const id = Session.getId();
    const info = Session.getInfo();
    const short = id ? id.slice(-8) : 'sin sesión';
    const turns = info?.turnCount ?? 0;
    const topEl = $id('session-indicator');
    if (topEl) topEl.textContent = id ? `${short} · ${turns}t` : 'sin sesión';
    const convEl = $id('session-indicator-conv');
    if (convEl) convEl.textContent = id ? `${short} · ${turns} turnos` : 'sin sesión';
}

async function loadChatHistory() {
    const messagesEl = $id('chat-messages');
    if (!messagesEl) return;
    const sessionId = Session.getId();
    if (!sessionId) { messagesEl.innerHTML = '<div class="empty">Aún no hay sesión. Escribe algo para empezar.</div>'; updateSessionIndicator(); return; }
    messagesEl.innerHTML = '<div class="empty">Cargando historial…</div>';
    const turns = await Session.loadHistory();
    if (turns.length === 0) { messagesEl.innerHTML = '<div class="empty">Sesión vacía. Escribe algo para empezar.</div>'; updateSessionIndicator(); return; }
    messagesEl.innerHTML = turns.map(t => {
        const cls = t.role === 'usuario' ? 'user' : 'brain';
        const meta = t.role === 'usuario' ? timeAgo(t.timestamp) : `${t.emotion || ''} · ${timeAgo(t.timestamp)}`;
        return `<div class="chat-msg ${cls}">${escapeHtml(t.content)}<div class="meta">${escapeHtml(meta)}</div></div>`;
    }).join('');
    messagesEl.scrollTop = messagesEl.scrollHeight;
    updateSessionIndicator();
}

async function newSession() {
    if (!confirm('¿Empezar una sesión nueva? El historial actual seguirá guardado en el servidor.')) return;
    await Session.startNew();
    const messagesEl = $id('chat-messages');
    if (messagesEl) messagesEl.innerHTML = '<div class="empty">Sesión nueva. Escribe algo para empezar.</div>';
    updateSessionIndicator();
    console.log('🆔 Nueva sesión:', Session.getId());
}

// ============================================================
// 20. SELFCORE
// ============================================================
function applySelfCore(data) {
    const sc = data.selfCore || {};
    renderKV($id('sc-state'), {
        'selfIntensity': sc.selfIntensity, 'coherence': sc.coherence, 'selfAwareness': sc.selfAwareness,
        'mood': sc.mood, 'dominantDrive': sc.dominantDrive, 'totalCycles': sc.totalCycles,
        'totalDecisions': sc.totalDecisions, 'totalRegrets': sc.totalRegrets,
    });
    renderKV($id('sc-narrative'), sc.narrative || {});

    const narrativeTextEl = $id('sc-narrative-text');
    if (narrativeTextEl) {
        const text = sc.narrative?.narrative || '—';
        if (narrativeTextEl._lastText !== text) { narrativeTextEl.textContent = text; narrativeTextEl._lastText = text; }
    }

    renderListIfChanged($id('sc-decisions'), (sc.decisions?.recent || []), d =>
        `<div class="list-item violet"><span class="item-time">${(d.score || 0).toFixed(2)}</span><div class="item-body"><div class="item-title">${escapeHtml(d.option || '—')}</div><div class="item-meta">${escapeHtml(d.outcome || '')}${d.regret ? ' · regret' : ''}</div></div></div>`
    );
    renderListIfChanged($id('sc-mods'), (sc.selfModifications || []).slice(-10).reverse(), m =>
        `<div class="list-item gold"><span class="item-time">${timeAgo(m.appliedAt || m.proposedAt)}</span><div class="item-body"><div class="item-title">${escapeHtml(m.path || m.type || '—')}</div><div class="item-meta">${escapeHtml(m.reason || '')} → ${escapeHtml(String(m.value || ''))}</div></div></div>`
    );

    fetchTuningOverrides();
}

async function fetchTuningOverrides() {
    try {
        const r = await fetchWithTimeout('/api/selfcore/tuning', {}, 8000);
        const data = await r.json();
        if (!data.success) return;
        renderListIfChanged($id('sc-tuning'), (data.overrides || []).slice(0, 10), o =>
            `<div class="list-item gold"><span class="item-time">${o.votes || 0}</span><div class="item-body"><div class="item-title">${escapeHtml(o.path)} = ${escapeHtml(String(o.value))}</div><div class="item-meta">${escapeHtml(o.reason || '')}</div></div></div>`
        );
    } catch (_) {}
}

// ============================================================
// 21. INICIATIVA
// ============================================================
function applyIniciativa(data, mods) {
    const init = data.initiative || {};
    renderKV($id('init-state'), { 'enabled': init.enabled, 'urge': init.urge, 'speechPressure': init.speechPressure, 'silenceSec': init.silenceSec, 'sinceLastInitiativeSec': init.sinceLastInitiativeSec });
    renderKV($id('init-pressures'), init.pressures || {});
    renderKV($id('init-counters'), init.counters || {});

    renderListIfChanged($id('init-recent'), (init.recent || []).slice(-10).reverse(), i =>
        `<div class="list-item ${i.type === 'outreach' ? 'gold' : 'violet'}"><span class="item-time">${timeAgo(i.timestamp)}</span><div class="item-body"><div class="item-title">${escapeHtml((i.text || '').substring(0, 120))}</div><div class="item-meta">${escapeHtml(i.trigger || '')}${i.reformulated ? ' · reformulado' : ''}</div></div></div>`
    );

    const voice = data.health?.internalVoice || mods.internalVoice || {};
    renderKV($id('init-voice'), { 'enabled': voice.enabled, 'callsThisHour': voice.budget?.callsThisHour, 'maxPerHour': voice.budget?.maxPerHour, 'attempted': voice.stats?.attempted, 'succeeded': voice.stats?.succeeded });
}

// ============================================================
// 22. TRAINING
// ============================================================
function updateTrainingBadge(data) {
    const badge = $id('training-tab-badge');
    if (!badge) return;
    const stats = data?.training || data?.state?.training || null;
    const total = stats?.totalExamples ?? 0;
    badge.textContent = total > 999 ? `${(total / 1000).toFixed(1)}k` : String(total);
}

async function fetchTrainingStats() {
    try {
        const r = await fetchWithTimeout('/api/training/stats', {}, 8000);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const data = await r.json();
        if (!data.success) throw new Error(data.error || 'sin success');
        STATE.trainingData = data;
        TRAINING_STATE.lastStats = data;
        TRAINING_STATE.lastFetchAt = Date.now();
        applyTrainingStats(data);
    } catch (err) {
        console.warn('fetchTrainingStats error:', err.message);
    }
}

async function fetchTrainingExamples() {
    const container = $id('training-examples');
    if (!container) return;
    const kind = $id('training-filter-kind')?.value || '';
    const limit = parseInt($id('training-filter-limit')?.value || '50', 10);
    let url = `/api/training/examples?limit=${limit}`;
    if (kind) url += `&kind=${encodeURIComponent(kind)}`;

    container.innerHTML = '<div class="empty">Cargando ejemplos…</div>';

    try {
        const r = await fetchWithTimeout(url, {}, 10000);
        if (!r.ok) { if (r.status === 401 || r.status === 403) { container.innerHTML = '<div class="empty">🔒 Necesitas ADMIN_TOKEN para ver los ejemplos. Guárdalo en el panel Admin.</div>'; return; } throw new Error('HTTP ' + r.status); }
        const data = await r.json();
        if (!data.success) throw new Error(data.error || 'sin success');
        STATE.trainingExamples = data.examples || [];
        TRAINING_STATE.examplesFetched = STATE.trainingExamples.length;
        renderTrainingExamples(STATE.trainingExamples);
    } catch (err) {
        container.innerHTML = `<div class="empty">Error al cargar ejemplos: ${escapeHtml(err.message)}</div>`;
    }
}

function renderTrainingExamples(examples) {
    const container = $id('training-examples');
    if (!container) return;
    const countEl = $id('training-examples-count');
    if (countEl) countEl.textContent = examples.length;

    if (examples.length === 0) { container.innerHTML = '<div class="empty">Sin ejemplos todavía. Interactúa con el chat o activa el ThoughtPipeline para generar datos.</div>'; return; }

    const html = examples.map(ex => {
        const kind = ex.kind || 'unknown';
        const kindClass = kind;
        const kindLabel = { 'llm_response': 'LLM', 'composer_response': 'Composer', 'thought': 'Thought' }[kind] || kind;
        const ts = ex.ts ? timeAgo(ex.ts) : '—';
        const outputText = String(ex.output || '').substring(0, 400);
        const inputText = String(ex.userMessage || '').substring(0, 200);
        const outputTruncated = (ex.output || '').length > 400;
        const inputTruncated = (ex.userMessage || '').length > 200;

        const metaChips = [];
        if (ex.mode) metaChips.push(`<span class="ex-meta-chip">${escapeHtml(ex.mode)}</span>`);
        if (ex.register && ex.register !== 'neutral') metaChips.push(`<span class="ex-meta-chip">${escapeHtml(ex.register)}</span>`);
        if (ex.intent) metaChips.push(`<span class="ex-meta-chip">${escapeHtml(ex.intent)}</span>`);
        if (typeof ex.sentiment === 'number' && ex.sentiment !== 0) metaChips.push(`<span class="ex-meta-chip">sent ${ex.sentiment.toFixed(2)}</span>`);
        if (typeof ex.intensity === 'number') metaChips.push(`<span class="ex-meta-chip">int ${ex.intensity.toFixed(2)}</span>`);

        const dupFlag = ex.duplicate ? '<span class="ex-duplicate-flag">DUPLICADO</span>' : '';
        const idShort = ex.id ? `<span class="ex-id">${escapeHtml(String(ex.id).slice(-10))}</span>` : '';
        const body = [];
        if (inputText) body.push(`<div class="ex-input">${escapeHtml(inputText)}${inputTruncated ? '…' : ''}</div>`);
        if (outputText) body.push(`<div class="ex-output">${escapeHtml(outputText)}${outputTruncated ? '…' : ''}</div>`);

        return `<div class="training-example ${kindClass}"><div class="ex-header"><span class="ex-kind-badge">${escapeHtml(kindLabel)}</span><span>${escapeHtml(ts)}</span>${metaChips.join('')}${dupFlag}${idShort}</div>${body.join('')}${outputTruncated ? '<div class="ex-truncated">(output truncado en vista — el JSONL contiene el texto completo)</div>' : ''}</div>`;
    }).join('');

    container.innerHTML = html;
}

function applyTrainingStats(data) {
    const corpus = data.corpus || {};
    const style = data.style || {};

    const statsEl = $id('training-stats');
    if (statsEl) {
        const tiles = [
            { n: corpus.totalExamples ?? 0, l: 'Ejemplos totales', c: 'cyan' },
            { n: `${corpus.fileMB ?? 0}MB`, l: 'Tamaño corpus', c: 'violet' },
            { n: corpus.bufferSize ?? 0, l: 'Buffer actual', c: 'gold' },
            { n: corpus.bufferMax ?? 0, l: 'Buffer máx', c: 'orange' },
            { n: corpus.rotations ?? 0, l: 'Rotaciones', c: '' },
            { n: corpus.hashCacheSize ?? 0, l: 'Hash cache', c: 'cyan' },
        ];
        renderStatTiles(statsEl, tiles);
    }

    const updEl = $id('training-updated');
    if (updEl) updEl.textContent = new Date().toLocaleTimeString();

    renderKV($id('training-by-kind'), corpus.byKind || {}, { bars: false });
    renderKV($id('training-by-source'), corpus.bySource || {});
    renderKV($id('training-by-mode'), corpus.byMode || {});

    const byQuality = corpus.byQuality || {};
    renderKV($id('training-by-quality'), { 'good': byQuality.good ?? 0, 'bad': byQuality.bad ?? 0, 'unmarked': byQuality.unmarked ?? 0 });

    if ($id('training-style-count')) $id('training-style-count').textContent = style.totalMined ?? 0;

    renderKV($id('training-style-stats'), {
        'ejemplos minados': style.totalMined ?? 0, 'avg output chars': style.avgOutputChars ?? 0,
        'avg sentence count': style.avgSentenceCount ?? 0, 'register dominante': style.dominantRegister || '—',
        'openings únicos': style.counters?.openings ?? 0, 'closings únicos': style.counters?.closings ?? 0, 'connectors únicos': style.counters?.connectors ?? 0,
    });

    renderChips($id('training-style-openings'), (style.topOpenings || []).map(o => o.text || o), 'cyan');
    renderChips($id('training-style-closings'), (style.topClosings || []).map(o => o.text || o), 'violet');
    renderChips($id('training-style-connectors'), (style.topConnectors || []).map(o => o.text || o), 'gold');

    updateTrainingBadge({ training: corpus });
}

function downloadRawCorpus() {
    const url = `/api/training/download?t=${Date.now()}`;
    const a = document.createElement('a');
    a.href = url; a.download = ''; document.body.appendChild(a); a.click(); a.remove();
    const statusEl = $id('training-export-status');
    if (statusEl) { statusEl.className = 'success'; statusEl.textContent = '⬇️ Descarga iniciada. Si el navegador no la empieza, revisa que exista corpus.jsonl.'; }
}

async function exportTrainingCorpus() {
    if (STATE.trainingExportInFlight) return;
    STATE.trainingExportInFlight = true;

    const format = $id('training-export-format')?.value || 'jsonl';
    const onlyGood = $id('training-export-onlygood')?.checked || false;
    const max = parseInt($id('training-export-max')?.value || '100000', 10);
    const statusEl = $id('training-export-status');
    const linkWrap = $id('training-export-link-wrapper');
    const linkEl = $id('training-export-link');
    const btn = $id('training-export-btn');

    if (btn) btn.disabled = true;
    if (linkWrap) linkWrap.style.display = 'none';
    if (statusEl) { statusEl.className = 'working'; statusEl.textContent = `⏳ Generando export en formato ${format}${onlyGood ? ' (solo good)' : ''}…`; }

    try {
        const url = `/api/training/export?format=${encodeURIComponent(format)}&onlyGood=${onlyGood ? '1' : '0'}&max=${max}`;
        const r = await fetchWithTimeout(url, { method: 'GET', headers: adminHeaders() }, 120000);
        if (!r.ok) { if (r.status === 401 || r.status === 403) throw new Error('Necesitas ADMIN_TOKEN. Guárdalo en el panel Admin.'); throw new Error('HTTP ' + r.status); }
        const data = await r.json();
        if (!data.success) throw new Error(data.error || 'sin success');
        const filename = data.filename || (data.path ? data.path.split('/').pop() : null);

        if (statusEl) { statusEl.className = 'success'; statusEl.textContent = `✅ Export generado · formato=${data.format} · ${data.count} ejemplos` + (data.onlyGood ? ' (solo good)' : '') + (filename ? ` · archivo=${filename}` : ''); }
        if (filename && linkEl && linkWrap) { linkEl.href = `/api/training/download-export/${encodeURIComponent(filename)}`; linkEl.textContent = `⬇️ ${filename}`; linkEl.setAttribute('download', filename); linkWrap.style.display = 'block'; }
        fetchTrainingStats();
    } catch (err) {
        if (statusEl) { statusEl.className = 'error'; statusEl.textContent = `❌ Error al exportar: ${err.message}`; }
    } finally {
        STATE.trainingExportInFlight = false;
        if (btn) btn.disabled = false;
    }
}

async function flushTrainingCorpus() {
    const statusEl = $id('training-export-status');
    try {
        if (statusEl) { statusEl.className = 'working'; statusEl.textContent = '⏳ Forzando flush del buffer…'; }
        const r = await fetchWithTimeout('/api/training/flush', { method: 'POST', headers: adminHeaders() }, 15000);
        const data = await r.json();
        if (data.success) { if (statusEl) { statusEl.className = 'success'; statusEl.textContent = `✅ Flush completado · ${data.stats?.totalExamples ?? 0} ejemplos totales`; } fetchTrainingStats(); }
        else { if (statusEl) { statusEl.className = 'error'; statusEl.textContent = `❌ Error: ${data.error || 'desconocido'}`; } }
    } catch (err) {
        if (statusEl) { statusEl.className = 'error'; statusEl.textContent = `❌ Error: ${err.message}`; }
    }
}

function initTrainingPanel() {
    const refresh = $id('training-refresh');
    if (refresh) refresh.addEventListener('click', () => { fetchTrainingStats(); fetchTrainingExamples(); });
    const flush = $id('training-flush');
    if (flush) flush.addEventListener('click', flushTrainingCorpus);
    const filterKind = $id('training-filter-kind');
    if (filterKind) filterKind.addEventListener('change', fetchTrainingExamples);
    const filterLimit = $id('training-filter-limit');
    if (filterLimit) filterLimit.addEventListener('change', fetchTrainingExamples);
    const downloadRaw = $id('training-download-raw');
    if (downloadRaw) downloadRaw.addEventListener('click', downloadRawCorpus);
    const exportBtn = $id('training-export-btn');
    if (exportBtn) exportBtn.addEventListener('click', exportTrainingCorpus);
}

// ============================================================
// 23. TESTS
// ============================================================
class TestRunner {
    constructor(api) { this.api = api; this.results = []; this.isRunning = false; }

    async runAll(suites = ALL_SUITES, onProgress = null, options = {}) {
        this.isRunning = true; this.results = []; const start = Date.now();
        for (const suite of suites) {
            const testsToRun = options.fastOnly ? suite.tests.filter(t => t.fast === true) : suite.tests;
            if (testsToRun.length === 0) continue;
            for (const test of testsToRun) {
                const result = await this._runOne(suite, test);
                this.results.push(result);
                if (onProgress) onProgress(result);
            }
        }
        this.isRunning = false;
        return { total: this.results.length, passed: this.results.filter(r => r.ok).length, failed: this.results.filter(r => !r.ok).length, skipped: this.results.filter(r => r.skipped).length, durationMs: Date.now() - start, at: Date.now(), results: this.results };
    }

    async runByTag(tag, options = {}) {
        const filtered = ALL_SUITES.map(s => ({ ...s, tests: s.tests.filter(t => (t.tags || []).includes(tag) && (!options.fastOnly || t.fast === true)) })).filter(s => s.tests.length > 0);
        return this.runAll(filtered, null, options);
    }

    async runBySeverity(severity, options = {}) {
        const filtered = ALL_SUITES.map(s => ({ ...s, tests: s.tests.filter(t => t.severity === severity && (!options.fastOnly || t.fast === true)) })).filter(s => s.tests.length > 0);
        return this.runAll(filtered, null, options);
    }

    async _runOne(suite, test) {
        const start = Date.now();
        const timeoutMs = test.fast ? 8000 : 60000;
        try {
            const result = await Promise.race([ Promise.resolve().then(() => test.run({ api: this.api })), new Promise((_, rej) => { const t = setTimeout(() => rej(new Error(`timeout (${timeoutMs}ms)`)), timeoutMs); if (t.unref) t.unref(); }) ]);
            const r = result || { ok: false, reason: 'sin resultado' };
            return { suite: suite.name, id: test.id, name: test.name, severity: test.severity || 'medium', tags: test.tags || [], fast: test.fast === true, ok: r.ok !== false, skipped: r.skipped === true, reason: r.reason || null, durationMs: Date.now() - start, at: Date.now() };
        } catch (err) {
            return { suite: suite.name, id: test.id, name: test.name, severity: test.severity || 'medium', tags: test.tags || [], fast: test.fast === true, ok: false, skipped: false, reason: err.message, durationMs: Date.now() - start, at: Date.now() };
        }
    }
}

const testApiClient = {
    async get(path) { const r = await fetchWithTimeout(path, { headers: { 'Accept': 'application/json' } }, 8000); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); },
    async post(path, body, options = {}) { const r = await fetchWithTimeout(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }, body: JSON.stringify(body) }, 30000); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); },
};

const testRunner = new TestRunner(testApiClient);

function applyTestsInfo() {
    const infoEl = $id('tests-suites-info');
    if (!infoEl) return;
    const totalTests = countTests();
    const totalFast = ALL_SUITES.reduce((s, suite) => s + suite.tests.filter(t => t.fast).length, 0);
    const totalCritical = ALL_SUITES.reduce((s, suite) => s + suite.tests.filter(t => t.severity === 'critical').length, 0);
    const totalSlow = totalTests - totalFast;
    renderKV(infoEl, { 'suites': ALL_SUITES.length, 'tests totales': totalTests, 'tests rápidos': totalFast, 'tests lentos': totalSlow, 'tests críticos': totalCritical, 'tags disponibles': getAllTags().length });
}

function updateTestsSummary(summary) {
    if (!summary) return;
    if ($id('tests-summary')) $id('tests-summary').textContent = `${summary.passed}/${summary.total} pasaron · ${summary.durationMs}ms`;
    if ($id('tests-stats')) {
        renderStatTiles($id('tests-stats'), [
            { n: summary.total, l: 'Total', c: '' }, { n: summary.passed, l: 'Pasaron', c: 'green' },
            { n: summary.failed, l: 'Fallaron', c: 'red' }, { n: summary.skipped, l: 'Saltados', c: 'gold' },
            { n: `${summary.durationMs}ms`, l: 'Duración', c: 'cyan' },
        ]);
    }
}

function renderTestResult(result) {
    const container = $id('tests-results');
    if (!container) return;
    const icon = result.ok ? '✅' : (result.skipped ? '⏭️' : '❌');
    const cls = result.ok ? 'pass' : (result.skipped ? 'skip' : 'fail');
    const el = document.createElement('div');
    el.className = `test-result ${cls} severity-${result.severity}`;
    el.innerHTML = `<div class="icon">${icon}</div><div class="body"><div class="title">${escapeHtml(result.name)}</div><div class="meta">${escapeHtml(result.suite)} · ${escapeHtml(result.id)} · ${result.durationMs}ms · ${escapeHtml(result.severity)}</div>${!result.ok && result.reason ? `<div class="reason">${escapeHtml(result.reason)}</div>` : ''}</div>`;
    container.appendChild(el);
}

async function runTests(options = {}) {
    if (STATE.testRunning) return;
    if (ALL_SUITES.length === 0) {
        const ok = await loadTestSuites();
        if (!ok) { const container = $id('tests-results'); if (container) container.innerHTML = '<div class="empty">No se pudieron cargar las suites de tests. Verifica que existan en /js/tests/.</div>'; return; }
    }
    STATE.testRunning = true;
    const container = $id('tests-results');
    if (container) container.innerHTML = '';
    const countEl = $id('tests-results-count');
    if (countEl) countEl.textContent = '0';
    const progress = $id('tests-progress');
    if (progress) progress.textContent = 'ejecutando...';
    STATE.testResults = [];
    const onProgress = (result) => { STATE.testResults.push(result); renderTestResult(result); if (countEl) countEl.textContent = STATE.testResults.length; };
    let summary;
    try {
        if (options.tag) summary = await testRunner.runByTag(options.tag, options);
        else if (options.severity) summary = await testRunner.runBySeverity(options.severity, options);
        else summary = await testRunner.runAll(ALL_SUITES, onProgress, options);
    } catch (err) {
        console.error('TestRunner error:', err);
        if (progress) progress.textContent = 'error';
        STATE.testRunning = false;
        return;
    }
    if (progress) progress.textContent = '';
    updateTestsSummary(summary);
    STATE.testHistory.unshift({ at: summary.at, total: summary.total, passed: summary.passed, failed: summary.failed, durationMs: summary.durationMs });
    if (STATE.testHistory.length > STATE.maxTestHistory) STATE.testHistory = STATE.testHistory.slice(0, STATE.maxTestHistory);
    renderTestHistory();
    STATE.testRunning = false;
}

function renderTestHistory() {
    const el = $id('tests-history');
    if (!el) return;
    renderListIfChanged(el, STATE.testHistory, h => {
        const cls = h.failed === 0 ? 'green' : (h.failed < 3 ? 'gold' : 'red');
        return `<div class="list-item ${cls}"><span class="item-time">${timeAgo(h.at)}</span><div class="item-body"><div class="item-title">${h.passed}/${h.total} pasaron</div><div class="item-meta">${h.failed} fallaron · ${h.durationMs}ms</div></div></div>`;
    }, 'Sin ejecuciones todavía.');
}

// ============================================================
// 24. SCRIPTS
// ============================================================
async function fetchScriptsList() {
    try { const r = await fetchWithTimeout('/api/scripts/list', {}, 8000); const data = await r.json(); if (!data.success) return; SCRIPTS_STATE.scripts = data.scripts || []; SCRIPTS_STATE.nonRunnable = data.nonRunnable || []; renderScriptsList(); renderNonRunnable(); } catch (err) { console.warn('fetchScriptsList error:', err); }
}

async function fetchScriptsJobs() {
    try { const r = await fetchWithTimeout('/api/scripts/jobs?limit=30', {}, 8000); const data = await r.json(); if (!data.success) return; SCRIPTS_STATE.jobs = data.jobs || []; SCRIPTS_STATE.runningCount = SCRIPTS_STATE.jobs.filter(j => j.status === 'running').length; renderScriptsJobs(); updateScriptsBadge(); } catch (_) {}
}

function updateScriptsBadge() {
    const badge = $id('scripts-running-badge');
    if (badge) {
        badge.textContent = SCRIPTS_STATE.runningCount;
        if (SCRIPTS_STATE.runningCount > 0) { badge.style.background = 'rgba(255,213,79,0.2)'; badge.style.color = 'var(--gold)'; badge.style.borderColor = 'rgba(255,213,79,0.4)'; }
        else { badge.style.background = 'rgba(0,229,255,0.12)'; badge.style.color = 'var(--cyan)'; badge.style.borderColor = 'rgba(0,229,255,0.3)'; }
    }
}

function severityColor(sev) { return sev === 'danger' ? 'red' : sev === 'warning' ? 'gold' : 'green'; }
function severityLabel(sev) { return sev === 'danger' ? '⚠️ PELIGROSO' : sev === 'warning' ? '⚡ Modifica datos' : '✓ Seguro'; }

function renderScriptsList() {
    const container = $id('scripts-list');
    if (!container) return;
    const countEl = $id('scripts-count');
    if (countEl) countEl.textContent = SCRIPTS_STATE.scripts.length;
    if (SCRIPTS_STATE.scripts.length === 0) { container.innerHTML = '<div class="empty">No hay scripts registrados.</div>'; return; }
    const byCat = new Map();
    for (const s of SCRIPTS_STATE.scripts) { const cat = s.category || 'otros'; if (!byCat.has(cat)) byCat.set(cat, []); byCat.get(cat).push(s); }
    const html = [];
    for (const [cat, scripts] of byCat) {
        html.push(`<div style="font-size:10px;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted);margin:10px 0 4px;">${escapeHtml(cat)}</div>`);
        for (const s of scripts) {
            const colorCls = severityColor(s.severity);
            const disabled = !s.available ? 'style="opacity:0.5;"' : '';
            html.push(`<div class="script-item ${s.available ? '' : 'disabled'}" data-script-id="${escapeHtml(s.id)}" ${disabled}><div class="script-icon">${s.icon}</div><div class="script-body"><div class="script-name">${escapeHtml(s.name)}</div><div class="script-desc">${escapeHtml(s.description)}</div><div class="script-meta"><span class="chip ${colorCls}">${severityLabel(s.severity)}</span>${s.args && s.args.length > 0 ? `<span class="chip">${s.args.length} arg${s.args.length > 1 ? 's' : ''}</span>` : ''}${!s.available ? '<span class="chip red">NO DISPONIBLE</span>' : ''}</div></div><div class="script-actions"><button class="btn ${s.severity === 'safe' ? 'primary' : ''}" data-action="run-script" data-script-id="${escapeHtml(s.id)}" ${!s.available ? 'disabled' : ''}>▶️ Ejecutar</button></div></div>`);
        }
    }
    container.innerHTML = html.join('');
}

function renderNonRunnable() {
    const container = $id('scripts-nonrunnable');
    if (!container) return;
    if (SCRIPTS_STATE.nonRunnable.length === 0) { container.innerHTML = '<div class="empty">Ninguno.</div>'; return; }
    renderListIfChanged(container, SCRIPTS_STATE.nonRunnable, s =>
        `<div class="list-item orange"><span class="item-time">${escapeHtml(s.id)}</span><div class="item-body"><div class="item-title">${escapeHtml(s.id)}.js</div><div class="item-meta">${escapeHtml(s.reason)}</div></div></div>`, 'Ninguno.'
    );
}

function renderScriptsJobs() {
    const container = $id('scripts-jobs');
    if (!container) return;
    const countEl = $id('scripts-jobs-count');
    if (countEl) countEl.textContent = SCRIPTS_STATE.jobs.length;
    if (SCRIPTS_STATE.jobs.length === 0) { container.innerHTML = '<div class="empty">Sin ejecuciones todavía.</div>'; return; }
    renderListIfChanged(container, SCRIPTS_STATE.jobs, j => {
        const statusColor = j.status === 'running' ? 'gold' : j.status === 'completed' ? 'green' : 'red';
        const icon = j.status === 'running' ? '⏳' : j.status === 'completed' ? '✅' : '❌';
        const duration = j.durationMs ? `${(j.durationMs / 1000).toFixed(1)}s` : 'en curso...';
        const isCurrent = j.id === SCRIPTS_STATE.currentJobId;
        return `<div class="list-item ${statusColor}" data-job-id="${escapeHtml(j.id)}" style="${isCurrent ? 'border-left-width:4px;' : ''}cursor:pointer;"><span class="item-time">${icon} ${timeAgo(j.startedAt)}</span><div class="item-body"><div class="item-title">${escapeHtml(j.icon || '🛠️')} ${escapeHtml(j.name || j.scriptId)}</div><div class="item-meta">${duration} · ${j.lineCount || 0} líneas${j.exitCode !== null ? ` · exit ${j.exitCode}` : ''}</div></div></div>`;
    }, 'Sin ejecuciones todavía.');
}

function selectScript(scriptId) {
    const script = SCRIPTS_STATE.scripts.find(s => s.id === scriptId);
    if (!script) return;
    if (script.args && script.args.length > 0) showScriptArgsForm(script);
    else runScript(scriptId, {});
}

function showScriptArgsForm(script) {
    SCRIPTS_STATE.selectedScript = script;
    const card = $id('scripts-args-card');
    const nameEl = $id('scripts-args-name');
    const formEl = $id('scripts-args-form');
    if (!card || !formEl) return;
    if (nameEl) nameEl.textContent = script.name;
    const html = script.args.map(arg => {
        const key = arg.flag.replace(/^--/, '');
        const id = `script-arg-${key}`;
        if (arg.type === 'boolean') return `<label style="display:flex;align-items:center;gap:8px;margin:6px 0;font-size:12px;"><input type="checkbox" id="${id}" data-arg-flag="${escapeHtml(arg.flag)}" data-arg-type="boolean"><span>${escapeHtml(arg.label || arg.flag)}</span></label>`;
        if (arg.type === 'number') return `<div style="margin:8px 0;"><div style="font-size:11px;color:var(--muted);margin-bottom:4px;">${escapeHtml(arg.label || arg.flag)}</div><input type="number" id="${id}" data-arg-flag="${escapeHtml(arg.flag)}" data-arg-type="number" value="${arg.default ?? ''}" ${arg.min !== undefined ? `min="${arg.min}"` : ''} ${arg.max !== undefined ? `max="${arg.max}"` : ''} style="width:100%;background:rgba(10,14,26,0.8);border:1px solid var(--line);color:#eaf0ff;padding:6px 10px;border-radius:6px;font-size:12px;"></div>`;
        if (arg.type === 'file') return `<div style="margin:8px 0;"><div style="font-size:11px;color:var(--muted);margin-bottom:4px;">${escapeHtml(arg.label || arg.flag)} (en ${escapeHtml(arg.listDir || '.')}/)</div><input type="text" id="${id}" data-arg-flag="${escapeHtml(arg.flag)}" data-arg-type="file" placeholder="nombre.json" style="width:100%;background:rgba(10,14,26,0.8);border:1px solid var(--line);color:#eaf0ff;padding:6px 10px;border-radius:6px;font-size:12px;"></div>`;
        return `<div style="margin:8px 0;"><div style="font-size:11px;color:var(--muted);margin-bottom:4px;">${escapeHtml(arg.label || arg.flag)}</div><input type="text" id="${id}" data-arg-flag="${escapeHtml(arg.flag)}" data-arg-type="string" style="width:100%;background:rgba(10,14,26,0.8);border:1px solid var(--line);color:#eaf0ff;padding:6px 10px;border-radius:6px;font-size:12px;"></div>`;
    }).join('');
    formEl.innerHTML = html;
    card.style.display = 'block';
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function collectArgsFromForm() {
    const formEl = $id('scripts-args-form');
    if (!formEl) return {};
    const args = {};
    formEl.querySelectorAll('[data-arg-flag]').forEach(input => {
        const flag = input.dataset.argFlag;
        const type = input.dataset.argType;
        const key = flag.replace(/^--/, '');
        if (type === 'boolean') args[key] = input.checked;
        else { const v = input.value.trim(); if (v !== '') args[key] = type === 'number' ? Number(v) : v; }
    });
    return args;
}

async function runScript(scriptId, args) {
    const script = SCRIPTS_STATE.scripts.find(s => s.id === scriptId);
    if (!script) return;
    if (script.severity === 'warning') { if (!confirm(`⚠️ "${script.name}" modifica datos.\n\n¿Continuar?`)) return; }
    else if (script.severity === 'danger') { const token = prompt(`🚨 "${script.name}" es PELIGROSO.\n\n${script.description}\n\nEscribe CONFIRM para ejecutar:`); if (token !== 'CONFIRM') return; }
    const argsCard = $id('scripts-args-card');
    if (argsCard) argsCard.style.display = 'none';
    const body = { confirm: script.severity === 'danger' ? false : true, confirmToken: script.severity === 'danger' ? 'CONFIRM' : undefined, args };
    try {
        const r = await fetchWithTimeout(`/api/scripts/run/${scriptId}`, { method: 'POST', headers: adminHeaders(), body: JSON.stringify(body) }, 15000);
        const data = await r.json();
        if (!data.success) { alert(`Error: ${data.error || 'desconocido'}`); return; }
        SCRIPTS_STATE.currentJobId = data.jobId;
        attachToJob(data.jobId);
        fetchScriptsJobs();
    } catch (err) { alert(`Error: ${err.message}`); }
}

function attachToJob(jobId) {
    if (SCRIPTS_STATE.currentEventSource) { try { SCRIPTS_STATE.currentEventSource.close(); } catch (_) {} SCRIPTS_STATE.currentEventSource = null; }
    const outputEl = $id('scripts-output');
    const titleEl = $id('scripts-output-title');
    const statusEl = $id('scripts-output-status');
    const killBtn = $id('scripts-kill');
    if (outputEl) outputEl.textContent = '';
    if (titleEl) titleEl.textContent = `Salida · ${jobId}`;
    if (statusEl) { statusEl.textContent = 'conectando...'; statusEl.style.color = 'var(--gold)'; }
    if (killBtn) killBtn.style.display = 'inline-block';

    const es = new EventSource(`/api/scripts/jobs/${jobId}/stream`);
    SCRIPTS_STATE.currentEventSource = es;

    es.addEventListener('init', (e) => { try { const data = JSON.parse(e.data); if (outputEl) { outputEl.textContent = (data.lines || []).join('\n'); outputEl.scrollTop = outputEl.scrollHeight; } if (statusEl) statusEl.textContent = data.status; } catch (_) {} });
    es.addEventListener('line', (e) => { try { const data = JSON.parse(e.data); if (outputEl) { outputEl.textContent += (outputEl.textContent ? '\n' : '') + data.line; outputEl.scrollTop = outputEl.scrollHeight; } } catch (_) {} });
    es.addEventListener('end', (e) => { try { const data = JSON.parse(e.data); if (statusEl) { const ok = data.exitCode === 0; statusEl.textContent = `${ok ? '✅' : '❌'} exit ${data.exitCode ?? '?'} · ${(data.durationMs / 1000).toFixed(1)}s`; statusEl.style.color = ok ? 'var(--green)' : 'var(--red)'; } if (killBtn) killBtn.style.display = 'none'; } catch (_) {} try { es.close(); } catch (_) {} SCRIPTS_STATE.currentEventSource = null; fetchScriptsJobs(); });
    es.addEventListener('error', () => { if (statusEl) { statusEl.textContent = 'desconectado'; statusEl.style.color = 'var(--red)'; } if (killBtn) killBtn.style.display = 'none'; try { es.close(); } catch (_) {} SCRIPTS_STATE.currentEventSource = null; });
}

async function loadJobOutput(jobId) {
    try {
        const r = await fetchWithTimeout(`/api/scripts/jobs/${jobId}`, {}, 8000);
        const data = await r.json();
        if (!data.success) return;
        const job = data.job;
        const outputEl = $id('scripts-output');
        const titleEl = $id('scripts-output-title');
        const statusEl = $id('scripts-output-status');
        const killBtn = $id('scripts-kill');
        if (outputEl) { outputEl.textContent = (job.lines || []).join('\n'); outputEl.scrollTop = outputEl.scrollHeight; }
        if (titleEl) titleEl.textContent = `Salida · ${job.name || job.scriptId}`;
        if (statusEl) {
            if (job.status === 'running') { statusEl.textContent = 'en ejecución...'; statusEl.style.color = 'var(--gold)'; if (killBtn) killBtn.style.display = 'inline-block'; attachToJob(jobId); }
            else { const ok = job.exitCode === 0; statusEl.textContent = `${ok ? '✅' : '❌'} exit ${job.exitCode ?? '?'} · ${(job.durationMs / 1000).toFixed(1)}s`; statusEl.style.color = ok ? 'var(--green)' : 'var(--red)'; if (killBtn) killBtn.style.display = 'none'; }
        }
    } catch (_) {}
}

async function killCurrentJob() {
    if (!SCRIPTS_STATE.currentJobId) return;
    if (!confirm('¿Detener la ejecución actual?')) return;
    try { await fetchWithTimeout(`/api/scripts/jobs/${SCRIPTS_STATE.currentJobId}/kill`, { method: 'POST', headers: adminHeaders() }, 8000); fetchScriptsJobs(); } catch (err) { alert(`Error: ${err.message}`); }
}

async function clearScriptsHistory() {
    if (!confirm('¿Limpiar el historial de ejecuciones (no borra las que están corriendo)?')) return;
    try { await fetchWithTimeout('/api/scripts/jobs/clear', { method: 'POST', headers: adminHeaders() }, 8000); fetchScriptsJobs(); SCRIPTS_STATE.currentJobId = null; const outputEl = $id('scripts-output'); if (outputEl) outputEl.textContent = 'Historial limpiado.'; } catch (err) { alert(`Error: ${err.message}`); }
}

function connectScriptsStream() {
    if (SCRIPTS_STATE.streamEventSource) { try { SCRIPTS_STATE.streamEventSource.close(); } catch (_) {} }
    let es;
    try { es = new EventSource('/api/scripts/stream'); } catch (_) { return; }
    SCRIPTS_STATE.streamEventSource = es;
    es.addEventListener('hello', (e) => { try { const data = JSON.parse(e.data); SCRIPTS_STATE.jobs = data.jobs || []; SCRIPTS_STATE.runningCount = SCRIPTS_STATE.jobs.filter(j => j.status === 'running').length; renderScriptsJobs(); updateScriptsBadge(); } catch (_) {} });
    es.addEventListener('started', () => { fetchScriptsJobs(); });
    es.addEventListener('finished', () => { fetchScriptsJobs(); });
    es.addEventListener('error', () => { try { es.close(); } catch (_) {} SCRIPTS_STATE.streamEventSource = null; setTimeout(connectScriptsStream, 5000); });
}

document.addEventListener('click', (e) => {
    const runBtn = e.target.closest('[data-action="run-script"]');
    if (runBtn) { e.stopPropagation(); selectScript(runBtn.dataset.scriptId); return; }
    const scriptItem = e.target.closest('.script-item');
    if (scriptItem && !scriptItem.classList.contains('disabled')) {
        const scriptId = scriptItem.dataset.scriptId;
        if (scriptId) { const script = SCRIPTS_STATE.scripts.find(s => s.id === scriptId); if (script && script.args && script.args.length > 0) selectScript(scriptId); else runScript(scriptId, {}); }
        return;
    }
    const jobItem = e.target.closest('[data-job-id]');
    if (jobItem) { const jobId = jobItem.dataset.jobId; if (jobId) { loadJobOutput(jobId); SCRIPTS_STATE.currentJobId = jobId; } }
});

function initScriptsPanel() {
    const refresh = $id('scripts-refresh'); if (refresh) refresh.addEventListener('click', () => { fetchScriptsList(); fetchScriptsJobs(); });
    const clearHist = $id('scripts-clear-history'); if (clearHist) clearHist.addEventListener('click', clearScriptsHistory);
    const killBtn = $id('scripts-kill'); if (killBtn) killBtn.addEventListener('click', killCurrentJob);
    const argsRun = $id('scripts-args-run'); if (argsRun) argsRun.addEventListener('click', () => { if (!SCRIPTS_STATE.selectedScript) return; const args = collectArgsFromForm(); runScript(SCRIPTS_STATE.selectedScript.id, args); });
    const argsCancel = $id('scripts-args-cancel'); if (argsCancel) argsCancel.addEventListener('click', () => { const card = $id('scripts-args-card'); if (card) card.style.display = 'none'; SCRIPTS_STATE.selectedScript = null; });
    fetchScriptsList();
    fetchScriptsJobs();
    connectScriptsStream();
}

// ============================================================
// 25. TABS + HASH ROUTING
// ============================================================
function initTabs() {
    $all('.tab').forEach(tab => {
        tab.addEventListener('click', () => {
            const name = tab.dataset.tab;
            if (!name) return;
            activateTab(name);
            try { if (window.history.replaceState) window.history.replaceState(null, '', '#' + name); else window.location.hash = name; } catch (_) {}
        });
    });
}

function activateTab(name) {
    if (!name) return;
    const tab = document.querySelector(`.tab[data-tab="${name}"]`);
    if (!tab) return;
    STATE.currentTab = name;
    $all('.tab').forEach(t => t.classList.toggle('active', t === tab));
    $all('.panel-content').forEach(p => { p.classList.toggle('active', p.id === 'panel-' + name); });
    if (name === 'conversacion') { try { loadChatHistory(); } catch (_) {} }
    if (name === 'vida') { try { fetchLife(); } catch (_) {} }
    if (name === 'tests') { try { applyTestsInfo(); renderTestHistory(); } catch (_) {} }
    if (name === 'scripts') { try { fetchScriptsList(); fetchScriptsJobs(); } catch (_) {} }
    if (name === 'training') { try { fetchTrainingStats(); fetchTrainingExamples(); } catch (_) {} }
    if (name === 'ubicacion') { try { fetchLocationState(); fetchCuriosityState(); } catch (_) {} }
}

function applyInitialHash() {
    const hash = (window.location.hash || '').slice(1);
    if (!hash) return;
    const tab = document.querySelector(`.tab[data-tab="${hash}"]`);
    if (tab) activateTab(hash);
}

window.addEventListener('hashchange', () => {
    const hash = (window.location.hash || '').slice(1);
    if (hash) activateTab(hash);
});

// ============================================================
// 26. SSE STREAM (yo events)
// ============================================================
function connectStream() {
    if (STATE.eventSource) { try { STATE.eventSource.close(); } catch (_) {} }
    const sseDot = $id('sse-dot');
    const sseStatus = $id('sse-status');
    if (sseDot) sseDot.style.background = 'var(--gold)';
    if (sseStatus) sseStatus.textContent = 'conectando';

    let source;
    try { source = new EventSource('/api/yo/stream'); } catch (err) { if (sseDot) sseDot.style.background = 'var(--red)'; if (sseStatus) sseStatus.textContent = 'sin soporte'; return; }
    STATE.eventSource = source;

    source.addEventListener('hello', () => { if (sseDot) { sseDot.style.background = 'var(--green)'; sseDot.style.boxShadow = '0 0 8px var(--green)'; } if (sseStatus) sseStatus.textContent = 'online'; });

    source.addEventListener('yo', (e) => {
        try {
            const ev = JSON.parse(e.data);
            STATE.streamEvents.push(ev);
            if (STATE.streamEvents.length > STATE.maxStreamEvents) STATE.streamEvents.shift();
            const counter = $id('stream-count');
            if (counter) counter.textContent = STATE.streamEvents.length;
            appendStreamEvent(ev);
        } catch (_) {}
    });

    source.addEventListener('error', () => {
        if (sseDot) { sseDot.style.background = 'var(--red)'; sseDot.style.boxShadow = 'none'; }
        if (sseStatus) sseStatus.textContent = 'offline';
        try { source.close(); } catch (_) {}
        if (STATE.eventSource === source) STATE.eventSource = null;
        setTimeout(connectStream, 5000);
    });
}

function appendStreamEvent(ev) {
    const box = $id('stream-box');
    if (!box) return;
    const empty = box.querySelector('.empty');
    if (empty) empty.remove();
    const div = document.createElement('div');
    div.className = 'stream-event';
    div.innerHTML = `<span class="ts">${timeAgo(ev.wallTime || Date.now())}</span><span class="type">${escapeHtml(ev.type)}</span><span class="data">${escapeHtml(JSON.stringify(ev.data || {}).slice(0, 220))}</span>`;
    box.appendChild(div);
    if (box.children.length > 300) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
}

// ============================================================
// 27. ADMIN PANEL
// ============================================================
function getAdminToken() { try { return localStorage.getItem('admin_token') || ''; } catch (_) { return ''; } }

function saveAdminToken() {
    const input = $id('admin-token-input');
    if (!input) return;
    const v = input.value.trim();
    if (!v) return;
    try { localStorage.setItem('admin_token', v); } catch (_) {}
    const statusEl = $id('admin-token-status');
    if (statusEl) statusEl.textContent = 'guardado';
    refreshAdminData();
}

function adminHeaders() { return { 'Content-Type': 'application/json', 'X-Admin-Token': getAdminToken() }; }

async function adminApi(path, opts = {}) {
    const r = await fetchWithTimeout(path, { ...opts, headers: { ...adminHeaders(), ...(opts.headers || {}) } }, 15000);
    return await r.json();
}

async function refreshAdminData() {
    const statusEl = $id('admin-token-status');
    if (!getAdminToken()) { if (statusEl) statusEl.textContent = 'sin token'; return; }
    if (statusEl) statusEl.textContent = 'conectado';
    try {
        const [mut, sac] = await Promise.all([ adminApi('/api/yo/admin/mutations').catch(() => ({ proposals: [], applied: [] })), adminApi('/api/yo/admin/sacrifices').catch(() => ({ proposals: [], recent: [], closedDoors: [] })) ]);
        renderMutations(mut);
        renderSacrifices(sac);
        renderDoors(sac.closedDoors || []);
    } catch (err) { console.warn('refreshAdminData error:', err); }
}

function renderMutations(data) {
    const proposals = data.proposals || [];
    if ($id('mut-count')) $id('mut-count').textContent = proposals.length;
    const container = $id('mutations');
    if (!container) return;
    if (proposals.length === 0) { const html = '<div class="empty">Sin mutaciones pendientes</div>'; if (container._lastHtml !== html) { container.innerHTML = html; container._lastHtml = html; } return; }
    const html = proposals.map(p => `<div class="item" style="padding:12px;border-radius:10px;background:rgba(255,255,255,0.02);border:1px solid var(--line);margin-bottom:10px;font-size:13px;"><div style="color:#eaf0ff;margin-bottom:6px;">${escapeHtml(p.description)}</div><div style="font-size:11px;color:var(--muted);display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px;"><span>${escapeHtml(p.type)}</span><span>razón: ${escapeHtml(p.reason || '')}</span><span>score: ${(p.validationResult?.score || 0).toFixed(2)}</span></div><div style="display:flex;gap:6px;"><button class="btn" data-action="approve-mut" data-id="${escapeHtml(p.id)}" style="border-color:rgba(77,255,184,0.4);color:var(--green);">Aprobar</button><button class="btn" data-action="reject-mut" data-id="${escapeHtml(p.id)}" style="border-color:rgba(255,90,122,0.4);color:var(--red);">Rechazar</button></div></div>`).join('');
    if (container._lastHtml !== html) { container.innerHTML = html; container._lastHtml = html; }
}

function renderSacrifices(data) {
    const proposals = data.proposals || [];
    if ($id('sac-count')) $id('sac-count').textContent = proposals.length;
    const container = $id('sacrifices');
    if (!container) return;
    if (proposals.length === 0) { const html = '<div class="empty">Sin sacrificios propuestos</div>'; if (container._lastHtml !== html) { container.innerHTML = html; container._lastHtml = html; } return; }
    const html = proposals.map(p => `<div class="item" style="padding:12px;border-radius:10px;background:rgba(255,255,255,0.02);border:1px solid var(--line);margin-bottom:10px;font-size:13px;"><div style="color:#eaf0ff;margin-bottom:6px;">Sacrificar "${escapeHtml(p.target)}" por "${escapeHtml(p.gain)}"</div><div style="font-size:11px;color:var(--muted);display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px;"><span>${escapeHtml(p.type)}</span><span>magnitud: ${(p.magnitude || 0).toFixed(2)}</span><span>${p.irreversible ? 'IRREVERSIBLE' : ''}</span></div><div style="display:flex;gap:6px;"><button class="btn" data-action="accept-sac" data-id="${escapeHtml(p.id)}" style="border-color:rgba(77,255,184,0.4);color:var(--green);">Aceptar</button><button class="btn" data-action="reject-sac" data-id="${escapeHtml(p.id)}" style="border-color:rgba(255,90,122,0.4);color:var(--red);">Rechazar</button></div></div>`).join('');
    if (container._lastHtml !== html) { container.innerHTML = html; container._lastHtml = html; }
}

function renderDoors(doors) {
    const container = $id('doors');
    if (!container) return;
    if (!doors || doors.length === 0) { const html = '<div class="empty">Ninguna puerta cerrada</div>'; if (container._lastHtml !== html) { container.innerHTML = html; container._lastHtml = html; } return; }
    const html = doors.map(d => `<div class="list-item red"><span class="item-time">${timeAgo(d.closedAt)}</span><div class="item-body"><div class="item-title">${escapeHtml(d.target)}</div><div class="item-meta">razón: ${escapeHtml(d.reason || '')}</div></div></div>`).join('');
    if (container._lastHtml !== html) { container.innerHTML = html; container._lastHtml = html; }
}

async function approveMut(id) { await adminApi(`/api/yo/admin/mutations/${id}/approve`, { method: 'POST' }); refreshAdminData(); }
async function rejectMut(id) { await adminApi(`/api/yo/admin/mutations/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'admin' }) }); refreshAdminData(); }
async function acceptSac(id) { if (!confirm('Este sacrificio es IRREVERSIBLE. ¿Continuar?')) return; await adminApi(`/api/yo/admin/sacrifices/${id}/accept`, { method: 'POST' }); refreshAdminData(); }
async function rejectSac(id) { await adminApi(`/api/yo/admin/sacrifices/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'admin_rejected' }) }); refreshAdminData(); }

async function saveSnapshot() { const r = await adminApi('/api/yo/admin/snapshot', { method: 'POST' }); const el = $id('snapshot-status'); if (el) el.textContent = r.success ? `Guardado: ${r.snapshotId}` : `Error: ${r.error || 'desconocido'}`; }
async function restoreSnapshot() { if (!confirm('Esto sobrescribirá el estado actual con el último snapshot. ¿Continuar?')) return; const r = await adminApi('/api/yo/admin/restore', { method: 'POST' }); const el = $id('snapshot-status'); if (el) el.textContent = r.success ? 'Restaurado' : 'No hay snapshot'; }
async function addBudget(amount) { const custom = Number($id('budget-amount')?.value || 20); const final = amount > 0 ? Math.abs(custom) : -Math.abs(custom); const r = await adminApi('/api/yo/admin/budget', { method: 'POST', body: JSON.stringify({ amount: final, reason: 'admin' }) }); const el = $id('budget-status'); if (el) el.textContent = `Presupuesto: ${(r.budget || 0).toFixed(1)}`; }
async function writeWill() { const r = await adminApi('/api/yo/admin/last-will', { method: 'POST', body: JSON.stringify({ trigger: 'manual_admin' }) }); const el = $id('will-content'); if (el) el.textContent = JSON.stringify(r.will, null, 2); }
async function loadWill() { const r = await adminApi('/api/yo/admin/last-will'); const el = $id('will-content'); if (el) el.textContent = r.will ? JSON.stringify(r.will, null, 2) : 'Sin testamento todavía'; }
async function simulatePeer() { const from = $id('peer-from')?.value || 'peer_test_001'; const type = $id('peer-type')?.value || 'hello'; const content = $id('peer-content')?.value || 'Hola, soy otro cerebro.'; const r = await adminApi('/api/yo/admin/simulate-peer-message', { method: 'POST', body: JSON.stringify({ from, type, content, meta: { name: 'Otro Cerebro', signature: { identity: 'Cerebro Digital', values: ['coherence', 'honesty', 'care'], personality: 'abierto, curioso' } } }) }); const el = $id('peer-status'); if (el) el.textContent = r.success ? 'Enviado' : 'Error'; }
async function resetSystem() { if (!confirm('Esto reiniciará TODO el sistema. ¿Continuar?')) return; const r = await adminApi('/api/reset', { method: 'POST' }); alert(r.success ? 'Sistema reiniciado' : `Error: ${r.error}`); }
async function emergencyStop() { if (!confirm('Esto activará la parada de emergencia. ¿Continuar?')) return; const r = await adminApi('/api/emergency/reset', { method: 'POST' }); alert(r.message || 'Emergencia procesada'); }
async function resetEmergency() { const r = await adminApi('/api/emergency/reset', { method: 'POST' }); alert(r.message || 'Reset de emergencia aplicado'); }

async function forceGC() {
    const statusEl = $id('life-action-status');
    try { if (statusEl) statusEl.textContent = 'Forzando GC...'; const r = await adminApi('/api/life/force-gc', { method: 'POST' }); if (r.success) { if (statusEl) statusEl.textContent = `GC liberó ${r.freedMB}MB (${r.beforeMB}MB → ${r.afterMB}MB)`; } else { if (statusEl) statusEl.textContent = `Error: ${r.error || 'desconocido'}`; } setTimeout(() => fetchLife(), 500); } catch (err) { if (statusEl) statusEl.textContent = `Error: ${err.message}`; }
}

async function resetLifeTracker() {
    if (!confirm('Esto borra el historial de arranques y crashes. ¿Continuar?')) return;
    const statusEl = $id('life-action-status');
    try { const r = await adminApi('/api/life/reset-tracker', { method: 'POST' }); if (statusEl) statusEl.textContent = r.success ? 'Tracker reiniciado' : 'Error'; fetchLife(); } catch (err) { if (statusEl) statusEl.textContent = `Error: ${err.message}`; }
}

document.addEventListener('click', (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id;
    if (action === 'approve-mut') approveMut(id);
    else if (action === 'reject-mut') rejectMut(id);
    else if (action === 'accept-sac') acceptSac(id);
    else if (action === 'reject-sac') rejectSac(id);
});

// ============================================================
// 28. AUTO-REFRESH
// ============================================================
function startRefresh() { stopRefresh(); STATE.refreshTimer = setInterval(fetchAll, STATE.refreshMs); STATE.lifeRefreshTimer = setInterval(fetchLife, Math.max(3000, STATE.refreshMs)); }
function stopRefresh() { if (STATE.refreshTimer) { clearInterval(STATE.refreshTimer); STATE.refreshTimer = null; } if (STATE.lifeRefreshTimer) { clearInterval(STATE.lifeRefreshTimer); STATE.lifeRefreshTimer = null; } }

// ============================================================
// 29. UBICACIÓN
// ============================================================
function updateLocationTabBadge() { const badge = $id('loc-tab-badge'); if (!badge) return; const n = LOCATION_STATE.recentInsights.length; badge.textContent = n > 99 ? '99+' : String(n); }

async function fetchLocationState() {
    const sid = Session.getId();
    if (!sid) { renderLocationState({ success: true, consent: null, location: null, contextSummary: null }); return null; }
    try {
        const r = await fetchWithTimeout(`/api/location/state/${encodeURIComponent(sid)}`, {}, 8000);
        if (!r.ok) return null;
        const data = await r.json();
        if (!data.success) return null;
        LOCATION_STATE.lastStateFetchAt = Date.now();
        LOCATION_STATE.lastConsent = data.consent || null;
        LOCATION_STATE.lastContextSummary = data.contextSummary || null;
        if (data.consent?.granted) { LOCATION_STATE.lastEnrichedAt = Date.now(); LOCATION_STATE.lastEnrichment = data.location || null; }
        renderLocationState(data);
        return data;
    } catch (_) { return null; }
}

function renderLocationState(data) {
    const consent = data.consent;
    const consentEl = $id('loc-consent-state');
    if (consentEl) {
        if (!consent) { consentEl.innerHTML = `<div class="k">estado</div><div class="v null">sin decidir</div><div class="k">otorgado</div><div class="v null">—</div>`; }
        else if (consent.granted) { const exp = consent.expiresAt ? new Date(consent.expiresAt).toLocaleDateString() : 'nunca'; consentEl.innerHTML = `<div class="k">estado</div><div class="v bool-true">otorgado</div><div class="k">desde</div><div class="v">${timeAgo(consent.grantedAt)}</div><div class="k">fuente</div><div class="v">${escapeHtml(consent.source || '—')}</div><div class="k">expira</div><div class="v">${escapeHtml(exp)}</div>`; }
        else { consentEl.innerHTML = `<div class="k">estado</div><div class="v bool-false">revocado</div>`; }
    }

    const consentBadge = $id('loc-consent-badge');
    if (consentBadge) { if (consent?.granted) { consentBadge.textContent = '✅ activo'; consentBadge.style.color = 'var(--green)'; } else if (consent) { consentBadge.textContent = '❌ revocado'; consentBadge.style.color = 'var(--red)'; } else { consentBadge.textContent = 'sin decidir'; consentBadge.style.color = 'var(--muted)'; } }
    if (consent?.granted && data.contextSummary) updateChatLocationBadge(true); else if (!consent?.granted) updateChatLocationBadge(false);

    const locEl = $id('loc-current');
    if (locEl) {
        const loc = data.location;
        if (!loc) { locEl.innerHTML = '<div class="empty">Sin ubicación almacenada</div>'; }
        else {
            const stale = loc._stale;
            const hasCity = !!loc.city;
            const warnIcon = (!hasCity && !loc.place) ? ' ⚠️' : '';
            locEl.innerHTML = `<div class="k">lat</div><div class="v num">${loc.lat.toFixed(6)}</div><div class="k">lng</div><div class="v num">${loc.lng.toFixed(6)}</div><div class="k">precisión</div><div class="v num">${loc.accuracy ? Math.round(loc.accuracy) + 'm' : '—'}</div><div class="k">ciudad${warnIcon}</div><div class="v">${escapeHtml(loc.city || '—')}</div><div class="k">región</div><div class="v">${escapeHtml(loc.region || '—')}</div><div class="k">país${warnIcon}</div><div class="v">${escapeHtml(loc.country || '—')}</div><div class="k">dirección exacta</div><div class="v">${escapeHtml(loc.address || loc.placeName || loc.place || '—')}</div><div class="k">zona horaria</div><div class="v">${escapeHtml(loc.timezone || '—')}</div><div class="k">actualizada</div><div class="v ${stale ? 'bool-false' : ''}">${timeAgo(loc.updatedAt)}${stale ? ' (stale)' : ''}</div><div class="k">fuente</div><div class="v">${escapeHtml(loc.source || '—')}</div>`;
        }
    }

    const ctxEl = $id('loc-context');
    if (ctxEl) {
        const ctx = data.contextSummary;
        if (ctx) {
            let errorHtml = '';
            if (ctx.enrichmentError) errorHtml = `<div style="color:#ff5a7a; font-size:12px; margin-top:10px; padding:8px; background:rgba(255,90,122,0.1); border-radius:6px;">⚠️ <b>Error de enriquecimiento:</b> ${escapeHtml(ctx.enrichmentError)}.<br>El LLM solo verá coordenadas y podría fallar al intentar adivinar el lugar.</div>`;
            ctxEl.innerHTML = `<div style="font-weight:600;color:var(--cyan);margin-bottom:8px;line-height:1.5;">${escapeHtml(ctx.summary)}</div>${errorHtml}<div style="font-size:11px;color:var(--muted);margin-top:8px;">Lat ${ctx.lat.toFixed(4)}, Lng ${ctx.lng.toFixed(4)} · hace ${ctx.ageMinutes} min ${ctx.timezone ? ' · ' + escapeHtml(ctx.timezone) : ''}</div>`;
        } else { ctxEl.innerHTML = '<span style="color:var(--muted);font-style:italic;">Sin resumen contextual (falta consentimiento o ubicación vigente)</span>'; }
    }
    renderLocationDebugPanel();
    updateTrackingBadge();
}

function renderLocationDebugPanel() {
    const el = $id('loc-debug-context');
    if (!el) return;
    const ctx = buildLocationContext();
    if (!ctx) { el.innerHTML = `<div class="empty">Sin locationContext para enviar al chat.<br><small>consent=${!!LOCATION_STATE.lastConsent?.granted}·ctxSummary=${!!LOCATION_STATE.lastContextSummary}·lastPos=${!!LOCATION_STATE.lastPosition}</small></div>`; return; }
    const hasCity = !!ctx.city, hasCountry = !!ctx.country, hasPlace = !!ctx.place, hasAddress = !!(ctx.address || ctx.placeName);
    const enriched = hasCity || hasCountry || hasPlace || hasAddress;
    const enrichmentBadge = enriched ? '<span style="color:var(--green);">✅ enriquecido</span>' : '<span style="color:var(--red);">⚠️ SOLO COORDS — Mapbox reverse falló o falta key</span>';
    const lastSent = LOCATION_STATE.lastSentContext;
    const lastSentHtml = lastSent ? `<div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--line);font-size:10.5px;color:var(--muted);">Último locationContext enviado al chat: ${timeAgo(LOCATION_STATE.lastChatInput?.at)}${LOCATION_STATE.lastChatInput?.hasCity ? ' · tenía city' : ' · SIN city'}${LOCATION_STATE.lastChatInput?.hasCountry ? ' · tenía country' : ' · SIN country'}${LOCATION_STATE.lastChatInput?.hasAddress ? ' · tenía dirección exacta' : ' · SIN dirección'}</div>` : `<div style="margin-top:10px;padding-top:8px;border-top:1px solid var(--line);font-size:10.5px;color:var(--muted);">Aún no has enviado ningún mensaje con este contexto.</div>`;
    el.innerHTML = `<div style="font-size:11px;margin-bottom:6px;">Estado del enrichment: ${enrichmentBadge}</div><div class="kv" style="font-size:11px;"><div class="k">lat</div><div class="v num">${ctx.lat.toFixed(6)}</div><div class="k">lng</div><div class="v num">${ctx.lng.toFixed(6)}</div><div class="k">city</div><div class="v ${hasCity ? 'string' : 'null'}">${escapeHtml(ctx.city || '—')}</div><div class="k">country</div><div class="v ${hasCountry ? 'string' : 'null'}">${escapeHtml(ctx.country || '—')}</div><div class="k">region</div><div class="v">${escapeHtml(ctx.region || '—')}</div><div class="k">dirección</div><div class="v ${hasAddress ? 'string' : 'null'}">${escapeHtml(ctx.address || ctx.placeName || '—')}</div><div class="k">timezone</div><div class="v">${escapeHtml(ctx.timezone || '—')}</div><div class="k">age</div><div class="v num">${ctx.ageMinutes} min</div><div class="k">summary</div><div class="v string">${escapeHtml(ctx.summary || '—')}</div></div>${lastSentHtml}`;
}

function updateTrackingBadge() {
    const el = $id('loc-tracking-state');
    if (!el) return;
    if (LOCATION_STATE.watchId != null) { const last = LOCATION_STATE.lastPosition; el.innerHTML = `<div class="k">seguimiento</div><div class="v bool-true">activo</div><div class="k">última posición</div><div class="v">${last ? timeAgo(LOCATION_STATE.lastUpdateAt) : 'esperando…'}</div><div class="k">intervalo</div><div class="v num">${LOCATION_STATE.updateIntervalMs / 60000} min</div>`; }
    else { el.innerHTML = `<div class="k">seguimiento</div><div class="v bool-false">detenido</div>`; }
}

async function grantLocationConsent() {
    const statusEl = $id('loc-action-status');
    try {
        let sid = Session.getId();
        if (!sid) sid = await Session.ensure();
        if (!sid) { if (statusEl) statusEl.textContent = '❌ Primero inicia una sesión de chat.'; return; }
        const r = await fetch('/api/location/consent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sid, grant: true }) });
        const data = await r.json();
        if (!data.success) { if (statusEl) statusEl.textContent = `❌ Error: ${data.error || 'desconocido'}`; return; }
        if (statusEl) statusEl.textContent = '✅ Consentimiento otorgado. Obteniendo GPS…';
        await fetchLocationState();
        try {
            const pos = await requestOneShotPosition(20000);
            if (statusEl) statusEl.textContent = '📡 Posición obtenida. Enviando al server…';
            const pushRes = await pushLocationUpdate(pos);
            if (pushRes.ok) { if (statusEl) statusEl.textContent = '✅ Ubicación enriquecida y guardada.'; setTimeout(() => fetchLocationState(), 300); }
            else { if (statusEl) statusEl.textContent = `⚠️ Posición obtenida pero server rechazó: ${pushRes.error}`; }
        } catch (posErr) { if (statusEl) statusEl.textContent = `⚠️ Consentimiento guardado pero GPS no disponible (${posErr.message}).`; }
        startLocationTracking();
    } catch (err) { if (statusEl) statusEl.textContent = `❌ Error: ${err.message}`; }
}

async function revokeLocationConsent() {
    if (!confirm('¿Revocar consentimiento? Se borrará toda la ubicación guardada.')) return;
    const statusEl = $id('loc-action-status');
    try {
        const sid = Session.getId();
        if (!sid) return;
        stopLocationTracking();
        const r = await fetch('/api/location/consent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sid, grant: false }) });
        const data = await r.json();
        if (data.success) { if (statusEl) statusEl.textContent = '✅ Consentimiento revocado y ubicación borrada.'; updateChatLocationBadge(false); await fetchLocationState(); }
    } catch (err) { if (statusEl) statusEl.textContent = `❌ Error: ${err.message}`; }
}

async function clearLocationData() {
    if (!confirm('¿Borrar la ubicación almacenada? El consentimiento se mantiene.')) return;
    const statusEl = $id('loc-action-status');
    try {
        const sid = Session.getId();
        if (!sid) return;
        const r = await fetch('/api/location/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sid, reason: 'user_clear' }) });
        const data = await r.json();
        if (data.success) { if (statusEl) statusEl.textContent = '✅ Ubicación borrada.'; await fetchLocationState(); }
    } catch (err) { if (statusEl) statusEl.textContent = `❌ Error: ${err.message}`; }
}

async function pushLocationUpdate(coords) {
    try {
        const sid = Session.getId();
        if (!sid) return { ok: false, error: 'sin sesión' };
        const r = await fetch('/api/location/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sid, lat: coords.lat, lng: coords.lng, accuracy: coords.accuracy, source: coords.source || 'gps' }) });
        const data = await r.json();
        if (!data.success) return { ok: false, error: data.error || 'desconocido' };
        LOCATION_STATE.lastUpdateAt = Date.now();
        LOCATION_STATE.lastEnrichedAt = Date.now();
        LOCATION_STATE.lastEnrichment = data.location;
        if (data.location) {
            const loc = data.location;
            const parts = [];
            if (loc.city) parts.push(loc.city);
            if (loc.region && loc.region !== loc.city) parts.push(loc.region);
            if (loc.country) parts.push(loc.country);
            const placeStr = parts.length > 0 ? parts.join(', ') : `${loc.lat.toFixed(2)}, ${loc.lng.toFixed(2)}`;
            LOCATION_STATE.lastContextSummary = { place: placeStr, city: loc.city || null, region: loc.region || null, country: loc.country || null, countryCode: loc.countryCode || null, placeName: loc.placeName || null, address: loc.address || null, timezone: loc.timezone || null, lat: loc.lat, lng: loc.lng, ageMinutes: 0, summary: `El usuario está en ${placeStr}` };
            const statusEl = $id('loc-action-status');
            if (statusEl) { const enriched = loc.city || loc.country || loc.place || loc.address; if (enriched) statusEl.textContent = `📡 Ubicación enriquecida` + (loc.city ? ` · ${loc.city}` : '') + (loc.country ? `, ${loc.country}` : ''); else statusEl.textContent = `⚠️ Server devolvió SOLO coords (sin city/country). Revisa MAPBOX_API_KEY.`; }
        }
        await fetchLocationState();
        return { ok: true };
    } catch (err) { console.warn('pushLocationUpdate error:', err.message); return { ok: false, error: err.message }; }
}

function startLocationTracking() {
    if (!navigator.geolocation) { const statusEl = $id('loc-action-status'); if (statusEl) statusEl.textContent = '❌ Este navegador no soporta geolocalización.'; return; }
    if (LOCATION_STATE.watchId != null) navigator.geolocation.clearWatch(LOCATION_STATE.watchId);
    const statusEl = $id('loc-action-status');
    if (statusEl && !statusEl.textContent.includes('✅')) statusEl.textContent = '⏳ Solicitando permiso de geolocalización…';

    navigator.geolocation.getCurrentPosition(
        (pos) => { const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, source: 'gps_oneshot' }; LOCATION_STATE.lastPosition = coords; if (LOCATION_STATE.lastUpdateAt === 0) pushLocationUpdate(coords); updateTrackingBadge(); },
        (err) => { console.warn('One-shot GPS inicial falló:', err.message); },
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );

    LOCATION_STATE.watchId = navigator.geolocation.watchPosition(
        (pos) => {
            const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, source: 'gps' };
            const now = Date.now();
            const isStale = now - LOCATION_STATE.lastUpdateAt > LOCATION_STATE.updateIntervalMs;
            const moved = LOCATION_STATE.lastPosition ? _distanceMeters(LOCATION_STATE.lastPosition, coords) > 100 : true;
            LOCATION_STATE.lastPosition = coords;
            if (isStale && moved) pushLocationUpdate(coords);
            updateTrackingBadge();
        },
        (err) => { const el = $id('loc-action-status'); if (el) el.textContent = `❌ GPS: ${err.message}`; LOCATION_STATE.watchId = null; updateTrackingBadge(); },
        { enableHighAccuracy: true, maximumAge: 60000, timeout: 30000 }
    );
    updateTrackingBadge();
}

function stopLocationTracking() { if (LOCATION_STATE.watchId != null) { try { navigator.geolocation.clearWatch(LOCATION_STATE.watchId); } catch (_) {} LOCATION_STATE.watchId = null; } updateTrackingBadge(); }

function _distanceMeters(a, b) {
    const R = 6371000;
    const dLat = (b.lat - a.lat) * Math.PI / 180;
    const dLng = (b.lng - a.lng) * Math.PI / 180;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
}

// [FIX V7.5.4] Corregida la obtención del estado de curiosidad
async function fetchCuriosityState() {
    try {
        // En lugar de pedir a /api/location/sessions (que devuelve Awareness), 
        // usamos los datos ya inyectados por /api/state en applyAll.
        if (STATE.lastData?.locationCuriosity) {
            renderCuriosityState(STATE.lastData.locationCuriosity);
        } else {
            await fetchAll();
        }
    } catch (_) {}
}

function renderCuriosityState(state) {
    const statsEl = $id('loc-curiosity-stats');
    if (statsEl) {
        renderStatTiles(statsEl, [
            { n: state.metrics?.insightsShared || 0, l: 'Insights compartidos', c: 'cyan' }, { n: state.metrics?.findingsComputed || 0, l: 'Findings calculados', c: 'violet' },
            { n: state.metrics?.cycles || 0, l: 'Ciclos', c: 'gold' }, { n: state.metrics?.skippedDuplicate || 0, l: 'Duplicados', c: 'orange' },
            { n: state.metrics?.skippedCooldown || 0, l: 'Cooldown', c: '' }, { n: state.metrics?.apiErrors || 0, l: 'Errores API', c: 'red' },
        ]);
    }
    const cfgEl = $id('loc-curiosity-config');
    if (cfgEl) { renderKV(cfgEl, { 'enabled': state.enabled, 'intervalo de chequeo': `${(state.config?.checkIntervalMs || 0) / 60000} min`, 'cooldown por sesión': `${(state.config?.perSessionCooldownMs || 0) / 60000} min`, 'máx insights/día': state.config?.maxInsightsPerSessionPerDay, 'último chequeo': state.lastCheckAgoMs != null ? `hace ${Math.round(state.lastCheckAgoMs / 60000)} min` : '—' }); }
}

function connectInitiativeStream() {
    if (_initiativeES) { try { _initiativeES.close(); } catch (_) {} }
    let es;
    try { es = new EventSource('/api/initiative/stream'); } catch (_) { return; }
    _initiativeES = es;
    es.addEventListener('hello', () => { console.log('🌍 SSE iniciativa conectado'); });
    es.addEventListener('initiative', (e) => { try { const init = JSON.parse(e.data); handleInitiativeEvent(init); } catch (_) {} });
    es.addEventListener('error', () => { try { es.close(); } catch (_) {} if (_initiativeES === es) _initiativeES = null; setTimeout(connectInitiativeStream, 5000); });
}

function handleInitiativeEvent(init) {
    if (!init || !init.trigger) return;
    if (init.trigger === 'location_insight') {
        LOCATION_STATE.recentInsights.push(init);
        if (LOCATION_STATE.recentInsights.length > LOCATION_STATE.maxInsights) LOCATION_STATE.recentInsights.shift();
        renderLocationInsights();
        updateLocationTabBadge();
        const targetSession = init.externalContext?.sessionId;
        const currentSession = Session.getId();
        if (targetSession && currentSession && targetSession === currentSession) {
            const messagesEl = $id('chat-messages');
            if (messagesEl) {
                const ts = new Date(init.timestamp || Date.now()).toLocaleTimeString();
                const findingType = init.externalContext?.findingType || 'location_insight';
                const emoji = init.emoji || '🌍';
                messagesEl.innerHTML += `<div class="chat-msg brain" style="border-color:rgba(0,229,255,0.4);"><div style="font-size:9.5px;color:var(--muted);margin-bottom:3px;">${emoji} ${escapeHtml(findingType)} · autónomo</div>${escapeHtml(init.text || '')}<div class="meta">${escapeHtml(init.emotion || '')} · ${ts}</div></div>`;
                messagesEl.scrollTop = messagesEl.scrollHeight;
            }
        }
    }
}

function renderLocationInsights() {
    const container = $id('loc-insights-list');
    const countEl = $id('loc-insights-count');
    if (countEl) countEl.textContent = LOCATION_STATE.recentInsights.length;
    if (!container) return;
    if (LOCATION_STATE.recentInsights.length === 0) { container.innerHTML = '<div class="empty">Sin insights todavía. El cerebro los generará de forma autónoma cuando tenga ubicación.</div>'; return; }
    const html = LOCATION_STATE.recentInsights.slice().reverse().map(i => {
        const findingType = i.externalContext?.findingType || i.trigger || 'insight';
        const city = i.externalContext?.location?.city || '';
        return `<div class="list-item cyan"><span class="item-time">${timeAgo(i.timestamp || Date.now())}</span><div class="item-body"><div class="item-title">${escapeHtml(i.text || '')}</div><div class="item-meta">${escapeHtml(findingType)}${city ? ' · ' + escapeHtml(city) : ''}· ${escapeHtml(i.emotion || '')}</div></div></div>`;
    }).join('');
    container.innerHTML = html;
}

function wireLocationPanel() {
    const grantBtn = $id('loc-grant-btn'); if (grantBtn) grantBtn.addEventListener('click', grantLocationConsent);
    const revokeBtn = $id('loc-revoke-btn'); if (revokeBtn) revokeBtn.addEventListener('click', revokeLocationConsent);
    const clearBtn = $id('loc-clear-btn'); if (clearBtn) clearBtn.addEventListener('click', clearLocationData);
    const updateBtn = $id('loc-update-now'); if (updateBtn) updateBtn.addEventListener('click', async () => { const statusEl = $id('loc-action-status'); if (LOCATION_STATE.lastPosition) { if (statusEl) statusEl.textContent = '📡 Enviando posición actual…'; const r = await pushLocationUpdate(LOCATION_STATE.lastPosition); if (statusEl && r.ok) statusEl.textContent = '✅ Ubicación actualizada.'; } else { await forceGeolocationRefresh(); } });
    const forceBtn = $id('loc-force-update-btn'); if (forceBtn) forceBtn.addEventListener('click', forceGeolocationRefresh);
    const refreshStateBtn = $id('loc-refresh-state-btn'); if (refreshStateBtn) refreshStateBtn.addEventListener('click', async () => { await fetchLocationState(); await fetchCuriosityState(); });
    const startBtn = $id('loc-start-tracking'); if (startBtn) startBtn.addEventListener('click', startLocationTracking);
    const stopBtn = $id('loc-stop-tracking'); if (stopBtn) stopBtn.addEventListener('click', stopLocationTracking);
    updateTrackingBadge();
    renderLocationInsights();
    renderLocationDebugPanel();
}

// ============================================================
// 30. INICIALIZACIÓN (El Fix Final)
// ============================================================
function init() {
    initTabs();
    applyInitialHash();

    const btnRefresh = $id('btn-refresh'); if (btnRefresh) btnRefresh.addEventListener('click', () => { btnRefresh.classList.add('pulse'); setTimeout(() => btnRefresh.classList.remove('pulse'), 1200); fetchAll(); fetchLife(); });
    const btnAuto = $id('btn-auto'); if (btnAuto) btnAuto.addEventListener('click', () => { STATE.autoRefresh = !STATE.autoRefresh; const dot = $id('refresh-dot'); if (STATE.autoRefresh) { btnAuto.classList.add('active'); btnAuto.textContent = '⏸️ Auto'; if (dot) dot.classList.remove('paused'); startRefresh(); } else { btnAuto.classList.remove('active'); btnAuto.textContent = '▶️ Pausado'; if (dot) dot.classList.add('paused'); stopRefresh(); } });
    const intervalSel = $id('refresh-interval'); if (intervalSel) intervalSel.addEventListener('change', (e) => { STATE.refreshMs = parseInt(e.target.value, 10) || 5000; if (STATE.autoRefresh) startRefresh(); });

    const chatSend = $id('chat-send'); const chatInput = $id('chat-input');
    if (chatSend) chatSend.addEventListener('click', sendChat);
    if (chatInput) chatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });

    const imagesBtn = $id('chat-images-btn'); const imagesInput = $id('chat-images-input');
    if (imagesBtn) imagesBtn.addEventListener('click', openImagePicker);
    if (imagesInput) imagesInput.addEventListener('change', async (e) => { if (e.target.files && e.target.files.length > 0) await addImages(e.target.files); e.target.value = ''; });
    wireImageDropZone();
    updateVisionBadge(false);
    updateChatLocationBadge(false);

    const memSearchBtn = $id('mem-search-btn'); const memSearchInput = $id('mem-search-input');
    if (memSearchBtn) memSearchBtn.addEventListener('click', searchMemories);
    if (memSearchInput) memSearchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchMemories(); });
    const memSearchToggle = $id('mem-search-toggle'); if (memSearchToggle) memSearchToggle.addEventListener('click', () => toggleRaw('mem-search-raw'));

    const streamClear = $id('stream-clear'); if (streamClear) streamClear.addEventListener('click', () => { STATE.streamEvents = []; const box = $id('stream-box'); if (box) box.innerHTML = '<div class="empty">Limpiado.</div>'; const counter = $id('stream-count'); if (counter) counter.textContent = '0'; });

    const adminSave = $id('admin-token-save'); if (adminSave) adminSave.addEventListener('click', saveAdminToken);
    const adminInput = $id('admin-token-input'); if (adminInput && getAdminToken()) { adminInput.value = '••••••••'; const statusEl = $id('admin-token-status'); if (statusEl) statusEl.textContent = 'conectado'; }
    const snapSave = $id('snapshot-save'); if (snapSave) snapSave.addEventListener('click', saveSnapshot);
    const snapRestore = $id('snapshot-restore'); if (snapRestore) snapRestore.addEventListener('click', restoreSnapshot);
    const budgetAdd = $id('budget-add'); if (budgetAdd) budgetAdd.addEventListener('click', () => addBudget(1));
    const budgetTax = $id('budget-tax'); if (budgetTax) budgetTax.addEventListener('click', () => addBudget(-1));
    const willWrite = $id('will-write'); if (willWrite) willWrite.addEventListener('click', writeWill);
    const willLoad = $id('will-load'); if (willLoad) willLoad.addEventListener('click', loadWill);
    const peerSend = $id('peer-send'); if (peerSend) peerSend.addEventListener('click', simulatePeer);
    const actionReset = $id('action-reset'); if (actionReset) actionReset.addEventListener('click', resetSystem);
    const actionEmerg = $id('action-emergency'); if (actionEmerg) actionEmerg.addEventListener('click', emergencyStop);
    const actionResetEmerg = $id('action-reset-emergency'); if (actionResetEmerg) actionResetEmerg.addEventListener('click', resetEmergency);

    const newSessionBtn = $id('session-new-btn'); if (newSessionBtn) newSessionBtn.addEventListener('click', newSession);
    const reloadBtn = $id('session-reload-btn'); if (reloadBtn) reloadBtn.addEventListener('click', loadChatHistory);

    const lifeForceGC = $id('life-force-gc'); if (lifeForceGC) lifeForceGC.addEventListener('click', forceGC);
    const lifeResetTracker = $id('life-reset-tracker'); if (lifeResetTracker) lifeResetTracker.addEventListener('click', resetLifeTracker);
    const lifeRefresh = $id('life-refresh'); if (lifeRefresh) lifeRefresh.addEventListener('click', () => { fetchLife(); const statusEl = $id('life-action-status'); if (statusEl) statusEl.textContent = 'Refrescado'; });

    const runAll = $id('tests-run-all'); if (runAll) runAll.addEventListener('click', () => runTests());
    const runCritical = $id('tests-run-critical'); if (runCritical) runCritical.addEventListener('click', () => runTests({ severity: 'critical' }));
    const runFast = $id('tests-run-fast'); if (runFast) runFast.addEventListener('click', () => runTests({ fastOnly: true }));

    const filterTag = $id('tests-filter-tag');
    if (filterTag) {
        const populateTestTags = () => { while (filterTag.options.length > 1) filterTag.remove(1); for (const tag of getAllTags()) { const opt = document.createElement('option'); opt.value = tag; opt.textContent = tag; filterTag.appendChild(opt); } };
        loadTestSuites().then(populateTestTags).catch(() => {});
        filterTag.addEventListener('change', (e) => { const tag = e.target.value; if (tag) runTests({ tag }); });
    }

    const clearResults = $id('tests-clear-results'); if (clearResults) clearResults.addEventListener('click', () => { STATE.testResults = []; const container = $id('tests-results'); if (container) container.innerHTML = '<div class="empty">Resultados limpiados.</div>'; const countEl = $id('tests-results-count'); if (countEl) countEl.textContent = '0'; });
    const exportTests = $id('tests-export'); if (exportTests) exportTests.addEventListener('click', () => { const data = { at: Date.now(), results: STATE.testResults, history: STATE.testHistory }; const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `cerebro-tests-${Date.now()}.json`; a.click(); URL.revokeObjectURL(url); });
    const clearHistory = $id('tests-history-clear'); if (clearHistory) clearHistory.addEventListener('click', () => { STATE.testHistory = []; renderTestHistory(); });

    initScriptsPanel();
    initTrainingPanel();
    wireLocationPanel();
    connectInitiativeStream();

    (async () => {
        try {
            await Session.ensure();
            updateSessionIndicator();
            if (STATE.currentTab === 'conversacion') await loadChatHistory();
            try { const locData = await fetchLocationState(); if (locData?.consent?.granted) startLocationTracking(); } catch (_) {}
        } catch (err) { console.warn('Session bootstrap falló:', err); }
    })();

    fetchVisionStatus();
    setInterval(fetchVisionStatus, 60000);

    fetchAll();
    fetchLife();
    startRefresh();

    setInterval(() => { if (getAdminToken()) refreshAdminData(); }, 8000);
    setTimeout(connectStream, 1000);
    setInterval(updateStalenessIndicator, 3000);
    setInterval(() => { if (STATE.currentTab === 'training') fetchTrainingStats(); }, 15000);
    setInterval(() => { if (STATE.currentTab === 'ubicacion') { fetchLocationState(); fetchCuriosityState(); } }, 15000);
    setInterval(() => { if (LOCATION_STATE.lastConsent?.granted) renderLocationDebugPanel(); }, 5000);

    console.log('🧠 Cerebro.js V7.5.4 inicializado correctamente.');
}

// ============================================================
// 31. BOOT ROBUSTO (CORRECCIÓN CRÍTICA)
// ============================================================
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}


