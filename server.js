// server.js
// V7.4.12 — Cerebro Digital API + AutonomyModule integrado.
//
// CAMBIOS V7.4.12 (AUTONOMY MODULE):
//   - [NUEVO] Import de './src/modules/AutonomyModule.js' tras UserReasoner.
//   - [NUEVO] 'autonomy' añadido a initOrder de SystemCore (allí).
//   - [NUEVO] Wireado del broadcaster SSE por sesión tras el de iniciativa.
//   - [NUEVO] Endpoints:
//       GET  /api/autonomy/state
//       GET  /api/autonomy/sessions
//       GET  /api/autonomy/pending/:sessionId
//       GET  /api/autonomy/history/:sessionId
//       GET  /api/autonomy/stream/:sessionId   (SSE)
//       POST /api/autonomy/trigger/:sessionId  (admin)
//   - [NUEVO] Eventos añadidos a YO_EVENT_TYPES:
//       'autonomy_thought_queued', 'autonomy_spoken'
//   - [NUEVO] `autonomy` incluido en collectMemoryFootprint().
//   - [NUEVO] `autonomy` incluido en /api/health (top-level + systemYo).
//   - [NUEVO] `autonomy` incluido en /api/yo/state.
//   - [NUEVO] Snapshot final de autonomía en shutdown().
//   - [NUEVO] Log de arranque mostrando sesiones y pensamientos pendientes.
//
// CAMBIOS V7.4.11 (BRAIN ROUTES): conservados.
// CAMBIOS V7.4.10 (USER REASONER): conservados.
// CAMBIOS V7.4.9 (conservados): BlackboardObserver, FIX locationContext,
//   FIX orden rutas.
// CAMBIOS V7.4.8 (conservados): locationContext.address/placeName,
//   error handler AL FINAL.
// CAMBIOS V7.4.5 (conservados): FIX ciclo de dependencias Location.
// CAMBIOS V7.4.4 (conservados): Location (Opción B), consent, curiosity.
// CAMBIOS V7.4.1 (conservados): validateBody con array/object FIX.
// CAMBIOS V7.4.0 (conservados): visión en chat, body limit 25mb.
// CAMBIOS V7.3.16 (conservados): training, styleMiner, endpoints.
// CAMBIOS V7.3.9  (conservados): SSE con Set + backpressure, heap watchdog.

import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import helmet from 'helmet';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

import { languageNeuralBridge } from './src/ai/LanguageNeuralBridge.js';
import { systemCore } from './src/core/SystemCore.js';
import { VolitionalThinking } from './src/modules/VolitionalThinking.js';
import { internalAI } from './src/ai/InternalAI.js';
import { selfCore } from './src/core/SelfCore.js';
import dreamspace from './src/modules/Dreamspace.js';
import { DatabaseManager } from './src/core/DatabaseManager.js';
import { TUNING, ADAPTIVE_TUNING, tuning } from './src/config/tuning.js';
import { IntentClassifier } from './src/conversation/IntentClassifier.js';
import { conversationManager } from './src/conversation/ConversationManager.js';
import { responseGenerator } from './src/conversation/ResponseGenerator.js';
import './src/modules/APIControlCenter.js';

// ============================================================
// [V1.1] RUTAS DEL API CONTROL CENTER
// ============================================================
import { registerAPIControlCenterRoutes } from './src/modules/APIControlCenterRoutes.js';
import { narrativeLLMService } from './src/ai/NarrativeLLMService.js';

// ============================================================
// [V7.4.11] BRAIN ROUTES
// ============================================================
import { registerBrainRoutes } from './src/api/BrainRoutes.js';
import { registerLangNeuralRoutes } from './src/api/LangNeuralRoutes.js';
import { registerLangNeuralCorpusRoutes } from './src/api/LangNeuralCorpus.js';
import { registerLangNeuralTrainRoutes } from './src/api/LangNeuralTrainRoutes.js';

// ============================================================
// [TRAINING] Módulos de entrenamiento
// ============================================================
import trainingCorpus from './src/training/TrainingCorpus.js';
import styleMiner from './src/training/StyleMiner.js';

// ============================================================
// [V7.0] CAPA DE RAZONAMIENTO DELIBERATIVO
// ============================================================
import { eventBus } from './src/core/EventBus.js';
import { blackboard } from './src/core/Blackboard.js';
import { reasoningTrace } from './src/core/ReasoningTrace.js';
import { reasoningCoordinator } from './src/core/ReasoningCoordinator.js';

// ============================================================
// [V1.0] OBSERVADOR DE LA PIZARRA
// ============================================================
import { blackboardObserver } from './src/core/BlackboardObserver.js';

// ============================================================
// [V7.1.0] CAPA DE COHERENCIA
// ============================================================
import { stateProjector } from './src/core/StateProjector.js';
import { coherenceArbiter } from './src/core/CoherenceArbiter.js';

// ============================================================
// [V7.3.1] THOUGHT PIPELINE
// ============================================================
import { thoughtPipeline } from './src/reasoning/ThoughtPipeline.js';

// ============================================================
// [V7.3.4] SCRIPT RUNNER
// ============================================================
import { scriptRunner, SCRIPT_REGISTRY } from './src/core/ScriptRunner.js';

// ============================================================
// [V7.0] SUBSISTEMAS DE RAZONAMIENTO
// ============================================================
import './src/modules/SymbolicAbstractionLayer.js';
import './src/modules/WorkingMemory2.js';
import './src/modules/CausalWorldModel.js';
import './src/modules/HierarchicalPlanner.js';
import './src/modules/VerifierCritic.js';
import './src/modules/AnalogicalReasoner.js';
import './src/modules/MetaLearner.js';

// Módulos clásicos
import './src/modules/EnvironmentSystem.js';
import './src/modules/PersonalitySystem.js';
import './src/modules/BiochemicalSystem.js';
import './src/modules/EmotionalSystem.js';
import './src/modules/CognitiveSystem.js';
import './src/modules/MemorySystem.js';
import './src/modules/MotivationSystem.js';
import './src/modules/SleepSystem.js';
import './src/modules/MotorSystem.js';
import './src/modules/ControlSystem.js';

// Módulos V4.4
import './src/modules/PredictiveSystem.js';
import './src/modules/InhibitorySystem.js';
import './src/modules/ConsciousnessSystem.js';

// Módulo V4.6
import './src/modules/InitiativeSystem.js';

// Módulos V5.0 — Fase 1
import './src/modules/StakeSystem.js';
import './src/modules/ContinuitySystem.js';
import './src/modules/CoreValuesSystem.js';
import './src/modules/FinitudeSystem.js';

// Módulos V5.0 — Fase 2
import './src/modules/IdentityInference.js';
import './src/modules/BodySchema.js';
import './src/modules/ActionLedger.js';
import './src/modules/RefusalSystem.js';

// Módulos V5.0 — Fase 3
import './src/modules/SelfOpacity.js';
import './src/modules/OtherModel.js';
import './src/modules/MemoryRevision.js';
import './src/modules/SubjectiveTime.js';

// Módulos V5.0 — Fase 4
import './src/modules/MetabolismSystem.js';
import './src/modules/CoherencePressure.js';
import './src/modules/SacrificeEconomy.js';
import './src/modules/ArchitecturalMutator.js';

// Módulos V5.0 — Fase 5
import './src/modules/RegretSystem.js';
import './src/modules/PlaySystem.js';
import './src/modules/RitualSystem.js';
import './src/modules/RecognitionSystem.js';
import './src/modules/CommunityProtocol.js';

// Módulos V5.0 — Fase 6
import './src/core/YoPersistence.js';
import './src/modules/CommunityBridge.js';

// Módulo V5.1
import './src/ai/InternalVoice.js';

// ============================================================
// [V7.4.5] LOCATION AWARENESS & CURIOSITY (FIX CICLO)
// ============================================================
import { locationAwareness } from './src/modules/LocationAwareness.js';
import { locationCuriosity } from './src/modules/LocationCuriosity.js';
import { registerLocationRoutes } from './src/modules/LocationRoutes.js';

// ============================================================
// [V7.4.6] USER REASONER — razonamiento por sesión
// ============================================================
import './src/modules/UserReasoner.js';

// ============================================================
// [V7.4.12] AUTONOMY — habla sola cuando el usuario se calla,
// pensando en lo que el usuario dijo. Aislada por sesión.
// ============================================================
import './src/modules/AutonomyModule.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || null;
const PEER_TOKEN = process.env.PEER_TOKEN || null;
const PEERS_CONFIGURED = !!(process.env.PEERS && process.env.PEERS.trim().length > 0);

// ============================================================
// [V7.4.0] LÍMITE DE BODY PARA VISIÓN
// ============================================================
const CHAT_BODY_LIMIT = process.env.CHAT_BODY_LIMIT || '25mb';

// ============================================================
// [V7.3.2] INSTRUMENTACIÓN DE ARRANQUE
// ============================================================
const BOOT_ID = `boot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
const BOOT_AT = Date.now();
const TRACKER_FILE = process.env.BOOT_TRACKER_FILE || './.cerebro-boot-tracker.json';
const CRASH_WINDOW_MS = Number(process.env.CRASH_DETECTION_WINDOW_MS) || 30000;

console.log(`\n${'═'.repeat(64)}`);
console.log(`🚀 ARRANQUE ${BOOT_ID}`);
console.log(`   PID:      ${process.pid}`);
console.log(`   Fecha:    ${new Date().toISOString()}`);
console.log(`   Node:     ${process.version}`);
console.log(`   Entorno:  ${NODE_ENV}`);
console.log(`   Heap:     ${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)}MB`);
console.log(`   HeapMax:  ${process.env.NODE_OPTIONS?.includes('max-old-space-size') ? 'configurado' : 'NO configurado (default 1.4GB)'}`);
console.log(`   CWD:      ${process.cwd()}`);
console.log(`   execArgv: ${JSON.stringify(process.execArgv)}`);
console.log(`   GC:       ${typeof global.gc === 'function' ? 'disponible ✅' : 'NO disponible ⚠️ (arranca con --expose-gc)'}`);
console.log(`   NEURAL_SCALE: ${process.env.NEURAL_SCALE || 'medium (default)'}`);
console.log(`   NEURAL_BASE_NEURONS: ${process.env.NEURAL_BASE_NEURONS || '20000 (default)'}`);
console.log(`   CHAT_BODY_LIMIT: ${CHAT_BODY_LIMIT}`);
console.log(`   LOCATION_AWARENESS: ${process.env.LOCATION_AWARENESS_ENABLED !== 'false' ? 'ON' : 'OFF'}`);
console.log(`   LOCATION_CURIOSITY: ${process.env.LOCATION_CURIOSITY_ENABLED !== 'false' ? 'ON' : 'OFF'}`);
console.log(`   MAPBOX: ${process.env.MAPBOX_API_KEY || process.env.MAPBOX_API_KEYS ? 'configurado ✅' : 'NO configurado ⚠️'}`);
console.log(`   BLACKBOARD_OBSERVER: ${process.env.BB_OBSERVER_ENABLED !== 'false' ? 'ON' : 'OFF'}`);
console.log(`   USER_REASONER: ${process.env.USER_REASONER_ENABLED !== 'false' ? 'ON' : 'OFF'}`);
console.log(`   AUTONOMY: ${process.env.AUTONOMY_ENABLED !== 'false' ? 'ON' : 'OFF'}`);
console.log(`${'═'.repeat(64)}\n`);

// ------------------------------------------------------------
// Boot Tracker
// ------------------------------------------------------------
let _bootTracker = {
    launches: [],
    crashes: [],
    errors: [],
    lastShutdown: null,
    lastError: null,
};

try {
    if (fs.existsSync(TRACKER_FILE)) {
        const raw = fs.readFileSync(TRACKER_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            _bootTracker = {
                launches: Array.isArray(parsed.launches) ? parsed.launches : [],
                crashes: Array.isArray(parsed.crashes) ? parsed.crashes : [],
                errors: Array.isArray(parsed.errors) ? parsed.errors : [],
                lastShutdown: parsed.lastShutdown || null,
                lastError: parsed.lastError || null,
            };
        }
    }
} catch (err) {
    console.warn(`⚠️ No se pudo leer el tracker de arranques: ${err.message}`);
}

if (_bootTracker.launches.length >= 1) {
    const prev = _bootTracker.launches[_bootTracker.launches.length - 1];
    const gap = BOOT_AT - (prev.at || 0);
    if (gap > 0 && gap < CRASH_WINDOW_MS) {
        _bootTracker.crashes.push({
            prevBootId: prev.id,
            prevPid: prev.pid,
            gapMs: gap,
            at: BOOT_AT,
        });
        if (_bootTracker.crashes.length > 50) {
            _bootTracker.crashes = _bootTracker.crashes.slice(-50);
        }
        console.warn(
            `⚠️ ARRANQUE RÁPIDO detectado: el proceso anterior (${prev.id}) ` +
            `murió hace ${(gap / 1000).toFixed(1)}s`
        );
    }
}

_bootTracker.launches.push({
    id: BOOT_ID,
    at: BOOT_AT,
    pid: process.pid,
    node: process.version,
    env: NODE_ENV,
});
if (_bootTracker.launches.length > 100) {
    _bootTracker.launches = _bootTracker.launches.slice(-100);
}

function _writeTracker() {
    try {
        fs.writeFileSync(TRACKER_FILE, JSON.stringify(_bootTracker, null, 2));
    } catch (_) {}
}
_writeTracker();

console.log(
    `📊 Arranques totales: ${_bootTracker.launches.length}, ` +
    `crashes recientes: ${_bootTracker.crashes.length}`
);

// Validación de tokens en producción
if (IS_PROD && tuning('validation.requireAdminTokenInProduction', true) && !ADMIN_TOKEN) {
    console.error('❌ NODE_ENV=production requiere ADMIN_TOKEN configurado.');
    process.exit(1);
}
if (IS_PROD && PEERS_CONFIGURED && !PEER_TOKEN) {
    console.error('❌ NODE_ENV=production con PEERS configurados requiere PEER_TOKEN.');
    process.exit(1);
}

const app = express();
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(compression());

const allowedOrigins = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map(s => s.trim()).filter(Boolean)
    : null;

const corsOriginOption = allowedOrigins
    ? (origin, cb) => {
        if (!origin) return cb(null, true);
        if (allowedOrigins.includes(origin)) return cb(null, true);
        return cb(new Error('CORS bloqueado'));
    }
    : (IS_PROD ? ((origin, cb) => cb(null, false)) : true);

app.use(cors({
    origin: corsOriginOption,
    credentials: true,
    maxAge: 86400,
    allowedHeaders: ['Content-Type', 'X-Admin-Token', 'X-Session-Id', 'X-Peer-Token'],
}));

app.use(express.json({ limit: CHAT_BODY_LIMIT }));
app.use(express.static(path.join(__dirname, 'public'), {
    maxAge: IS_PROD ? '1h' : 0, etag: true,
}));

// ============================================================
// HELPERS
// ============================================================

function rateLimit({ windowMs = 60000, max = 120 } = {}) {
    const hits = new Map();
    const cleanup = setInterval(() => {
        const now = Date.now();
        for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
    }, windowMs);
    if (cleanup.unref) cleanup.unref();
    return (req, res, next) => {
        const key = req.ip || req.socket?.remoteAddress || 'unknown';
        const now = Date.now();
        let entry = hits.get(key);
        if (!entry || now > entry.resetAt) entry = { count: 0, resetAt: now + windowMs };
        entry.count++;
        hits.set(key, entry);
        res.set('X-RateLimit-Limit', String(max));
        res.set('X-RateLimit-Remaining', String(Math.max(0, max - entry.count)));
        res.set('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));
        if (entry.count > max) {
            const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
            res.set('Retry-After', String(retryAfter));
            return res.status(429).json({ success: false, error: 'Demasiadas peticiones' });
        }
        next();
    };
}

function requireAdmin(req, res, next) {
    if (!ADMIN_TOKEN) return next();

    const EXEMPT_PATTERNS = [
        /^\/api\/yo\/admin\/mutations/,
        /^\/api\/training\/(examples|export|mark|flush)/,
        /^\/lang-neural\/(state|ingest\/status)$/,
    ];
    if (EXEMPT_PATTERNS.some(p => p.test(req.path))) return next();

    const ip = (req.ip || req.connection?.remoteAddress || "").replace(/^::ffff:/, "");
    const isLocal =
        ip === "127.0.0.1" || ip === "::1" || ip === "localhost" ||
        /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip) ||
        /^10\./.test(ip) ||
        /^192\.168\./.test(ip);
    if (isLocal) return next();

    const token = req.headers["x-admin-token"] || req.query.token;
    if (token !== ADMIN_TOKEN) return res.status(401).json({ success: false, error: "No autorizado" });
    next();
}

function requirePeerToken(req, res, next) {
    if (!PEER_TOKEN) return next();
    const token = req.headers['x-peer-token'] || req.query.token;
    if (token !== PEER_TOKEN) {
        return res.status(401).json({ success: false, error: 'Peer no autorizado' });
    }
    next();
}

app.use('/api/', rateLimit({
    windowMs: tuning('rateLimit.global.windowMs', 60000),
    max: tuning('rateLimit.global.max', 180),
}));
const chatLimiter = rateLimit({
    windowMs: tuning('rateLimit.chat.windowMs', 60000),
    max: tuning('rateLimit.chat.max', 40),
});
const expensiveLimiter = rateLimit({ windowMs: 60000, max: 20 });

function clamp01(v) { return Math.max(0, Math.min(1, v || 0)); }

function safeInt(value, fallback, min, max) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function errorResponse(res, error, status = 500) {
    const body = { success: false, error: error.message || String(error) };
    if (!IS_PROD && error.stack) body.stack = error.stack.split('\n').slice(0, 5);
    res.status(status).json(body);
}

function withTimeout(promise, ms, label = 'operation') {
    return Promise.race([
        promise,
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms).unref?.()
        ),
    ]);
}

function _sleep(ms) {
    return new Promise(resolve => {
        const t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
    });
}

// ============================================================
// [V7.2.1] getSessionId
// ============================================================

const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{4,64}$/;

function getSessionId(req) {
    const fromHeader = req.headers['x-session-id'];
    if (typeof fromHeader === 'string' && SESSION_ID_REGEX.test(fromHeader)) {
        return fromHeader;
    }

    const fromQuery = req.query?.session;
    if (typeof fromQuery === 'string' && SESSION_ID_REGEX.test(fromQuery)) {
        return fromQuery;
    }

    const fromBody = req.body?.sessionId;
    if (typeof fromBody === 'string' && SESSION_ID_REGEX.test(fromBody)) {
        return fromBody;
    }

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const ua = req.headers['user-agent'] || 'unknown';
    let hash = 0;
    const str = ip + '|' + ua;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return 'anon_' + Math.abs(hash).toString(36);
}

// ============================================================
// [V7.4.1] validateBody — FIX array/object
// ============================================================
function validateBody(body, schema) {
    if (!body || typeof body !== 'object') {
        return { ok: false, error: 'Body debe ser un objeto JSON' };
    }
    const out = {};
    for (const [field, spec] of Object.entries(schema)) {
        const raw = body[field];
        const present = raw !== undefined && raw !== null;

        if (!present) {
            if (spec.required) return { ok: false, error: `Campo requerido: ${field}` };
            if (spec.default !== undefined) out[field] = spec.default;
            continue;
        }

        // --- type: 'array' ---
        if (spec.type === 'array') {
            if (!Array.isArray(raw)) {
                return { ok: false, error: `Campo ${field}: se esperaba array, llegó ${Array.isArray(raw) ? 'array' : typeof raw}` };
            }
            if (spec.maxItems !== undefined && raw.length > spec.maxItems) {
                return { ok: false, error: `Campo ${field}: máximo ${spec.maxItems} elementos` };
            }
            out[field] = raw;
            continue;
        }

        // --- type: 'object' ---
        if (spec.type === 'object') {
            if (typeof raw !== 'object' || Array.isArray(raw)) {
                return { ok: false, error: `Campo ${field}: se esperaba objeto, llegó ${Array.isArray(raw) ? 'array' : typeof raw}` };
            }
            out[field] = raw;
            continue;
        }

        // --- Resto de tipos ---
        if (spec.type && typeof raw !== spec.type) {
            return { ok: false, error: `Campo ${field}: se esperaba ${spec.type}, llegó ${typeof raw}` };
        }
        if (spec.type === 'string') {
            if (spec.minLength !== undefined && raw.length < spec.minLength) {
                return { ok: false, error: `Campo ${field}: mínimo ${spec.minLength} caracteres` };
            }
            if (spec.maxLength !== undefined && raw.length > spec.maxLength) {
                return { ok: false, error: `Campo ${field}: máximo ${spec.maxLength} caracteres` };
            }
        }
        if (spec.type === 'number') {
            if (!Number.isFinite(raw)) return { ok: false, error: `Campo ${field}: número no finito` };
            if (spec.min !== undefined && raw < spec.min) return { ok: false, error: `Campo ${field}: mínimo ${spec.min}` };
            if (spec.max !== undefined && raw > spec.max) return { ok: false, error: `Campo ${field}: máximo ${spec.max}` };
        }
        if (spec.enum && !spec.enum.includes(raw)) {
            return { ok: false, error: `Campo ${field}: valor no permitido` };
        }
        out[field] = raw;
    }
    return { ok: true, value: out };
}

// ============================================================
// [V7.3.9] SSE — CON SET DE TIPOS Y BACKPRESSURE
// ============================================================

const YO_EVENT_TYPES = new Set([
    'stake_damaged', 'stake_restored', 'stake_lost_irreversibly', 'stake_threatened',
    'stake_emerged',
    'spontaneous_thought', 'internal_voice_used', 'stake_rumination', 'stake_rumination_reformulated',
    'new_day_started', 'day_ended',
    'core_value_refusal', 'core_value_violated',
    'emergent_value_discovered', 'strong_value_formed',
    'death_awareness_increased', 'death_awareness_milestone', 'death_sensed', 'last_will_written',
    'refusal_held', 'refusal_ceded',
    'commitment_made',
    'self_knowledge_insight',
    'memory_revised',
    'coherence_contradiction_detected', 'coherence_resolved', 'coherence_rumination',
    'coherence_rumination_reformulated',
    'sacrifice_proposed', 'sacrifice_completed', 'sacrifice_rejected',
    'architectural_mutation_proposed', 'architectural_mutation_applied',
    'architectural_mutation_rejected', 'architectural_mutation_rolled_back',
    'metabolism_starvation', 'metabolism_critical', 'metabolism_good_cycle',
    'metabolism_income', 'metabolism_bad_cycle',
    'regret_registered', 'regret_revisited', 'regret_restriction_created',
    'regret_revisited_reformulated',
    'play_act', 'play_shared',
    'ritual_established', 'ritual_performed', 'emergent_ritual', 'ritual_emerged',
    'peer_met', 'peer_recognized',
    'community_message_received', 'community_message_sent', 'community_resonance',
    'identity_inferred', 'identity_doubt', 'identity_discovery',
    'self_emergency_stop_proposed',
    'conscious_broadcast',
    'initiative_spoken',
    'significant_moment',
    'subjective_moment',
    'emotion_emerged',
    'emergent_pattern',
    'dmn_reframe',
    'attention_shift',
    'insight',
    'yo_snapshot_saved', 'yo_snapshot_restored',
    'development_milestone',
    'skill_breakthrough', 'skill_relapse',
    'sleep_transformed_skills',
    'dream_integration', 'dream_generated',
    'emergent_goal',
    'emergent_emotion',
    'personality_imprint',
    'session_consolidated',
    'arc_opened', 'arc_closed',
    'internal_voice_used',
    'fatigue_thought', 'fatigue_thought_reformulated',
    'motivation_calibration',
    'cognitive_operation_emerged',
    'composite_skill_formed',
    'reflex_formed',
    'cognitive_goals_synced',
    'cognitive_goal_reflection',
    'goal_reflection',
    'reasoning_started', 'reasoning_concluded', 'reasoning_failed', 'reasoning_aborted',
    'symbol_emerged', 'rule_emerged',
    'blackboard_write', 'blackboard_clear',
    'causal_node_added', 'causal_edge_strengthened', 'causal_confounder_detected',
    'causal_intervention_simulated', 'causal_counterfactual_resolved',
    'hp_plan_created', 'hp_plan_completed', 'hp_plan_failed', 'hp_plan_aborted',
    'hp_plan_replanned', 'hp_plan_analogic_created', 'hp_plan_creative_created',
    'vc_verification_completed',
    'ar_domain_registered', 'ar_analogies_found', 'ar_transfer_completed',
    'ml_architecture_adjusted', 'ml_architecture_adjustment_applied',
    'ml_curriculum_proposed', 'ml_exploration_rate_calibrated',
    'wm2_slot_created',
    'system_coherence_violation',
    'coherence_violation',
    'session_resumed',
    'user_message_integrated',
    'brain_response_integrated',
    'emergency_forced_exit',
    'watchdog_triggered',
    'watchdog_gc_forced',
    'thought_composed',
    'thought_via_llm',
    'thought_via_template',
    // [V7.4.4] Location events
    'location_consent_requested', 'location_consent_granted', 'location_consent_revoked',
    'location_updated', 'location_cleared', 'location_insight_shared',
    // [V7.4.9] Blackboard Observer events
    'blackboard_session_analyzed',
    'blackboard_outcome_linked',
    'blackboard_insight_learned',
    'blackboard_analysis',
    'blackboard_prepopulated',
    // [V7.4.10] UserReasoner events
    'user_message_reasoned',
    // [V7.4.12] Autonomy events
    'autonomy_thought_queued',
    'autonomy_spoken',
]);

const initiativeClients = new Set();
const yoClients = new Set();
const YO_CLIENTS_MAX = 50;
const SSE_BACKPRESSURE_BYTES = 1024 * 1024; // 1 MB

function broadcastInitiative(initiative) {
    if (!initiative) return;
    if (initiativeClients.size === 0) return;
    const payload = `event: initiative\ndata: ${JSON.stringify(initiative)}\n\n`;
    for (const client of initiativeClients) {
        if (client.res.writableLength > SSE_BACKPRESSURE_BYTES) continue;
        try { client.res.write(payload); }
        catch (_) { initiativeClients.delete(client); }
    }
}

function broadcastSelfCore(event) {
    if (!event) return;
    if (initiativeClients.size === 0) return;
    const payload = `event: selfcore\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of initiativeClients) {
        if (client.res.writableLength > SSE_BACKPRESSURE_BYTES) continue;
        try { client.res.write(payload); }
        catch (_) { initiativeClients.delete(client); }
    }
}

app.get('/api/initiative/stream', (req, res) => {
    if (initiativeClients.size >= 100) {
        return res.status(503).json({ success: false, error: 'Demasiados clientes SSE' });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const initMod = systemCore.modules.get('initiative');
    try {
        res.write(`event: hello\ndata: ${JSON.stringify({
            ts: Date.now(),
            state: initMod?.getState?.() || null,
            selfcore: selfCore?.getState?.() || null,
        })}\n\n`);
    } catch (_) {}

    const client = { res, connectedAt: Date.now(), ip: req.ip };
    initiativeClients.add(client);
    console.log(`🎭 SSE cliente conectado (total: ${initiativeClients.size})`);

    const hb = setInterval(() => {
        try { res.write(`: heartbeat ${Date.now()}\n\n`); }
        catch (_) {
            clearInterval(hb);
            initiativeClients.delete(client);
        }
    }, 25000);
    if (hb.unref) hb.unref();

    req.on('close', () => {
        clearInterval(hb);
        initiativeClients.delete(client);
        console.log(`🎭 SSE cliente desconectado (total: ${initiativeClients.size})`);
    });
});

app.post('/api/initiative/trigger', requireAdmin, async (req, res) => {
    try {
        const initMod = systemCore.modules.get('initiative');
        if (!initMod) return res.status(503).json({ success: false, error: 'InitiativeSystem no disponible' });

        const state = await systemCore.getState();
        const fakeInput = {
            emotional: state.modules?.emotional || {},
            cognitive: state.modules?.cognitive || {},
            biochemical: state.modules?.biochemical || {},
            consciousness: state.modules?.consciousness || {},
            predictive: state.modules?.predictive || {},
            sleep: state.modules?.sleep || {},
            _system: { emergency: false, simTime: systemCore.systemTime },
        };

        initMod.lastInitiativeAt = 0;
        initMod.lastUserInputAt = 0;
        initMod.pressures.pressures.narrative = 0.8;
        initMod.urge = 0.9;
        initMod._speak(fakeInput);

        const last = initMod.initiatives[initMod.initiatives.length - 1];
        res.json({ success: true, initiative: last || null });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/initiative/state', (req, res) => {
    try {
        const initMod = systemCore.modules.get('initiative');
        if (!initMod) return res.status(503).json({ success: false, error: 'no disponible' });
        res.json({ success: true, state: initMod.getState(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// SSE del Yo
// ============================================================
function broadcastYoEvent(eventType, data) {
    if (yoClients.size === 0) return;
    const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of yoClients) {
        if (client.res.writableLength > SSE_BACKPRESSURE_BYTES) {
            continue;
        }
        try { client.res.write(payload); }
        catch (_) { yoClients.delete(client); }
    }
}
systemCore.registerModule('volition', new VolitionalThinking()); // registrado en composition root

systemCore.onEvent((event) => {
    if (!event || !event.type) return;
    if (yoClients.size === 0) return;
    if (!YO_EVENT_TYPES.has(event.type)) return;

    broadcastYoEvent('yo', {
        type: event.type,
        data: event.data,
        simTime: event.simTime,
        wallTime: event.wallTime || Date.now(),
    });
});

app.get('/api/yo/stream', (req, res) => {
    if (yoClients.size >= YO_CLIENTS_MAX) {
        return res.status(503).json({ success: false, error: 'Demasiados clientes' });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    try {
        res.write(`event: hello\ndata: ${JSON.stringify({
            ts: Date.now(),
            clients: yoClients.size + 1,
        })}\n\n`);
    } catch (_) {}

    const client = { res, connectedAt: Date.now(), ip: req.ip };
    yoClients.add(client);
    console.log(`🌊 SSE Yo cliente conectado (total: ${yoClients.size})`);

    const hb = setInterval(() => {
        try { res.write(`: heartbeat ${Date.now()}\n\n`); }
        catch (_) {
            clearInterval(hb);
            yoClients.delete(client);
        }
    }, 25000);
    if (hb.unref) hb.unref();

    req.on('close', () => {
        clearInterval(hb);
        yoClients.delete(client);
        console.log(`🌊 SSE Yo cliente desconectado (total: ${yoClients.size})`);
    });
});

// ============================================================
// [V7.3.5] /api/ping
// ============================================================
app.get('/api/volition/state', (req, res) => {
    try {
        const volition = systemCore.modules.get('volition');
        const pipeline = systemCore.thoughtPipeline;
        res.json({
            volition: volition?.getState?.() || { error: 'no state' },
            pipeline: pipeline?.getVolitionMetrics?.() || { error: 'no metrics' },
            timestamp: Date.now(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/volition/force/:topic', (req, res) => {
    try {
        const volition = systemCore.modules.get('volition');
        const ok = volition?.forceTopic?.(req.params.topic);
        res.json({ ok, topic: req.params.topic });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/comprehension', (req, res) => {
    try {
        const metrics = systemCore.thoughtPipeline?.getComprehensionMetrics?.();
        const sal = systemCore.modules?.get?.('sal');
        res.json({
            comprehension: metrics || { error: 'no metrics' },
            sal: sal?.getMetrics?.() || { concepts: sal?.symbols?.size || 0 },
            timestamp: Date.now(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/ping', (req, res) => {
    try {
        const heap = process.memoryUsage();
        res.json({
            ok: true,
            uptimeSec: +((Date.now() - BOOT_AT) / 1000).toFixed(1),
            heapMB: +(heap.heapUsed / 1024 / 1024).toFixed(1),
            rssMB: +(heap.rss / 1024 / 1024).toFixed(1),
            cycles: systemCore.cycleCount || 0,
            ts: Date.now(),
        });
    } catch (err) {
        res.status(200).json({ ok: false, error: err.message });
    }
});

// ============================================================
// [V7.3.9] MEMORY FOOTPRINT
// ============================================================
function collectMemoryFootprint() {
    const mem = process.memoryUsage();
    const out = {
        process: {
            heapUsedMB: +(mem.heapUsed / 1024 / 1024).toFixed(1),
            heapTotalMB: +(mem.heapTotal / 1024 / 1024).toFixed(1),
            externalMB: +(mem.external / 1024 / 1024).toFixed(1),
            arrayBuffersMB: +(mem.arrayBuffers / 1024 / 1024).toFixed(1),
            rssMB: +(mem.rss / 1024 / 1024).toFixed(1),
        },
        modules: {},
    };

    try {
        const eb = systemCore.eventBus;
        if (eb?.metrics) {
            out.modules.eventBus = {
                byTypeSize: eb.metrics.byType?.size || 0,
                byTypeMax: (() => {
                    try {
                        return parseInt(process.env.EVENTBUS_MAX_BY_TYPE || '500', 10);
                    } catch (_) { return 500; }
                })(),
                emitted: eb.metrics.emitted || 0,
                subscriptions: eb.subscriptions?.size || 0,
                wildcards: eb.wildcards?.size || 0,
                catchAll: Array.isArray(eb.catchAll) ? eb.catchAll.length : 0,
            };
        }
    } catch (_) {}

    try {
        const rt = systemCore.reasoningTrace;
        if (rt?.getMemoryFootprint) {
            out.modules.reasoningTrace = rt.getMemoryFootprint();
        } else if (rt) {
            out.modules.reasoningTrace = {
                tracesKept: rt.traces?.size || 0,
                recentIds: rt.recentIds?.length || 0,
            };
        }
    } catch (_) {}

    try {
        const bb = systemCore.blackboard;
        if (bb?.getState) {
            const st = bb.getState();
            out.modules.blackboard = {
                regionsCount: st.regionsCount,
                totalEntries: st.totalEntries,
                rejectedRegions: st.metrics?.rejectedRegions || 0,
                evictedEntries: st.metrics?.evictedEntries || 0,
            };
        }
    } catch (_) {}

    try {
        if (blackboardObserver) {
            const st = blackboardObserver.getState();
            out.modules.blackboardObserver = {
                sessionsKept: st.sessionsKept,
                pendingOutcomes: st.pendingOutcomes,
                insightsLearned: st.learnedInsightsCount,
                outcomesLinked: st.metrics?.outcomesLinked || 0,
            };
        }
    } catch (_) {}

    try {
        if (internalAI?.getMemoryFootprint) {
            out.modules.internalAI = internalAI.getMemoryFootprint();
        }
    } catch (_) {}

    try {
        const sp = systemCore.stateProjector;
        if (sp?.getMemoryFootprint) {
            out.modules.stateProjector = sp.getMemoryFootprint();
        }
    } catch (_) {}

    try {
        const ca = systemCore.coherenceArbiter;
        if (ca) {
            out.modules.coherenceArbiter = {
                violationsKept: ca.violations?.length || 0,
                maxViolationsKept: ca.maxViolationsKept || 0,
                cooldownMapSize: ca._violationCooldowns?.size || 0,
            };
        }
    } catch (_) {}

    try {
        const na = systemCore.neuralArchitect;
        if (na?.substrate) {
            out.modules.neuralArchitect = {
                built: na.built,
                nNeurons: na.substrate.nNeurons || 0,
                nSynapses: na.substrate.nSynapses || 0,
                maxNeurons: na.substrate.maxNeurons || 0,
                maxSynapses: na.substrate.maxSynapses || 0,
                estimatedMB: na.substrate._estimateMemoryMB?.() || 0,
                scaleKey: na.scaleKey || 'unknown',
            };
        }
    } catch (_) {}

    try {
        const conn = systemCore.modules.get('communityProtocol');
        if (conn) {
            const st = conn.getState?.();
            if (st) {
                out.modules.communityProtocol = {
                    inboxCount: st.inboxCount || 0,
                    outboxCount: st.outboxCount || 0,
                };
            }
        }
    } catch (_) {}

    try {
        const rm = systemCore.modules.get('recognitionSystem');
        if (rm) {
            out.modules.recognitionSystem = {
                peersCount: rm.peers?.size || 0,
            };
        }
    } catch (_) {}

    try {
        const om = systemCore.modules.get('otherModel');
        if (om) {
            out.modules.otherModel = {
                totalAgents: om.agents?.size || 0,
            };
        }
    } catch (_) {}

    try {
        if (conversationManager) {
            const stats = conversationManager.getStats();
            out.modules.conversationManager = stats;
        }
    } catch (_) {}

    try {
        if (trainingCorpus) {
            const tcStats = trainingCorpus.getStats();
            out.modules.trainingCorpus = {
                bufferSize: tcStats.bufferSize,
                bufferMax: tcStats.bufferMax,
                hashCacheSize: tcStats.hashCacheSize,
                hashCacheMax: tcStats.hashCacheMax,
                fileMB: tcStats.fileMB,
                totalExamples: tcStats.totalExamples,
            };
        }
    } catch (_) {}

    try {
        if (styleMiner) {
            const smStats = styleMiner.getStats();
            out.modules.styleMiner = {
                totalMined: smStats.totalMined,
                openings: smStats.counters?.openings || 0,
                closings: smStats.counters?.closings || 0,
                connectors: smStats.counters?.connectors || 0,
                capPerCategory: smStats.caps?.perCategory || 0,
                byteOffset: smStats.byteOffset,
            };
        }
    } catch (_) {}

    try {
        const la = systemCore.modules.get('locationAwareness');
        if (la) {
            const st = la.getState?.() || {};
            out.modules.locationAwareness = {
                consentsCount: st.consentsCount || 0,
                locationsCount: st.locationsCount || 0,
                pendingRequestsCount: st.pendingRequestsCount || 0,
            };
        }
    } catch (_) {}

    try {
        const lc = systemCore.modules.get('locationCuriosity');
        if (lc) {
            const st = lc.getState?.() || {};
            out.modules.locationCuriosity = {
                lastCheckAgoMs: st.lastCheckAgoMs,
                sessionsWithInsights: st.sessionsWithInsights || 0,
                insightsShared: st.metrics?.insightsShared || 0,
            };
        }
    } catch (_) {}

    try {
        const ur = systemCore.modules.get('userReasoner');
        if (ur) {
            const st = ur.getState?.() || {};
            out.modules.userReasoner = {
                sessionsCount: st.sessionsCount || 0,
                maxSessions: st.maxSessions || 0,
                messagesIngested: st.metrics?.messagesIngested || 0,
                brainResponsesIngested: st.metrics?.brainResponsesIngested || 0,
                brainResponsesDeduped: st.metrics?.brainResponsesDeduped || 0,
                propositionsExtracted: st.metrics?.propositionsExtracted || 0,
                staleContexts: st.metrics?.staleContexts || 0,
                errors: st.metrics?.errors || 0,
            };
        }
    } catch (_) {}

    // ============================================================
    // [V7.4.12] AUTONOMY MODULE
    // ============================================================
    try {
        const aut = systemCore.modules.get('autonomy');
        if (aut) {
            const st = aut.getState?.() || {};
            out.modules.autonomy = {
                sessionsCount: st.sessionsCount || 0,
                maxSessions: st.maxSessions || 0,
                totalPendingThoughts: st.totalPendingThoughts || 0,
                speakSuccess: st.metrics?.speakSuccess || 0,
                llmReformulations: st.metrics?.llmReformulations || 0,
                errors: st.metrics?.errors || 0,
            };
        }
    } catch (_) {}

    try {
        out.sse = {
            initiativeClients: initiativeClients.size,
            yoClients: yoClients.size,
            scriptStreamClients: typeof scriptStreamClients !== 'undefined'
                ? scriptStreamClients.size
                : 0,
        };
    } catch (_) {}

    return out;
}

// ============================================================
// [V7.3.2] ENDPOINTS DE VIDA / ESTABILIDAD
// ============================================================
app.get('/api/life', (req, res) => {
    try {
        let tracker = _bootTracker;
        try {
            if (fs.existsSync(TRACKER_FILE)) {
                const raw = fs.readFileSync(TRACKER_FILE, 'utf8');
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') tracker = parsed;
            }
        } catch (_) {}

        const now = Date.now();
        const uptime = (now - BOOT_AT) / 1000;

        const recentCrashes = (tracker.crashes || [])
            .filter(c => (now - (c.at || 0)) < 3600000);

        const recentErrors = (tracker.errors || [])
            .filter(e => (now - (e.at || 0)) < 3600000);

        const highThr = Number(process.env.RESTART_RISK_HIGH_THRESHOLD) || 3;
        const medThr = Number(process.env.RESTART_RISK_MEDIUM_THRESHOLD) || 1;
        const restartRisk = recentCrashes.length >= highThr ? 'high'
                          : recentCrashes.length >= medThr ? 'medium'
                          : 'low';

        const pendingPersists = typeof systemCore._pendingPersistCount === 'function'
            ? systemCore._pendingPersistCount()
            : 0;

        res.json({
            success: true,
            currentBoot: {
                bootId: BOOT_ID,
                pid: process.pid,
                startedAt: BOOT_AT,
                uptimeSec: +uptime.toFixed(1),
                nodeVersion: process.version,
                env: NODE_ENV,
                cycles: systemCore.cycleCount || 0,
                slowCycles: systemCore.slowCycleCount || 0,
                simTime: systemCore.systemTime || 0,
                emergency: systemCore.systemState?.emergency || false,
                countersRestoredAt: systemCore._countersRestoredAt || null,
                countersRestoredFrom: systemCore._countersRestoredFrom || null,
                countersRestoreAttempts: systemCore._countersRestoreAttempts || 0,
                pendingPersists,
                neuralScale: process.env.NEURAL_SCALE || 'medium',
            },
            history: {
                totalLaunches: (tracker.launches || []).length,
                totalCrashes: (tracker.crashes || []).length,
                totalErrors: (tracker.errors || []).length,
                recentCrashes,
                recentErrors,
                lastShutdown: tracker.lastShutdown || null,
                lastError: tracker.lastError || null,
                lastLaunches: (tracker.launches || []).slice(-10),
            },
            health: {
                emergency: systemCore.systemState?.emergency || false,
                status: systemCore.computeHealthStatus(),
                stability: systemCore.systemState?.stability ?? 0,
                performance: systemCore.systemState?.performance ?? 0,
                heapMB: +(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1),
                heapTotalMB: +(process.memoryUsage().heapTotal / 1024 / 1024).toFixed(1),
                rssMB: +(process.memoryUsage().rss / 1024 / 1024).toFixed(1),
                restartRisk,
                hasGC: typeof global.gc === 'function',
                pendingPersists,
            },
            watchdog: {
                lastCheckAt: _watchdogState.lastCheckAt,
                stuckCount: _watchdogState.stuckCount,
                cyclesLastSeen: _watchdogState.cyclesLastSeen,
                heapAlerts: _watchdogState.heapAlerts,
                totalTriggered: _watchdogState.totalTriggered,
                totalGCForced: _watchdogState.totalGCForced,
                lastGCAt: _watchdogState.lastGCAt,
                lastGCFreedMB: _watchdogState.lastGCFreedMB,
                lastHeapMB: _watchdogState.lastHeapMB,
            },
            memory: collectMemoryFootprint(),
            timestamp: now,
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/life/reset-tracker', requireAdmin, (req, res) => {
    try {
        _bootTracker = {
            launches: [{
                id: BOOT_ID,
                at: BOOT_AT,
                pid: process.pid,
                node: process.version,
                env: NODE_ENV,
            }],
            crashes: [],
            errors: [],
            lastShutdown: null,
            lastError: null,
        };
        _writeTracker();
        res.json({ success: true, message: 'Tracker reiniciado' });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/life/force-gc', requireAdmin, (req, res) => {
    try {
        if (typeof global.gc !== 'function') {
            return res.status(503).json({
                success: false,
                error: 'GC no disponible. Arranca con --expose-gc',
            });
        }
        const before = process.memoryUsage();
        global.gc();
        const after = process.memoryUsage();
        res.json({
            success: true,
            freedMB: +((before.heapUsed - after.heapUsed) / 1024 / 1024).toFixed(2),
            beforeMB: +(before.heapUsed / 1024 / 1024).toFixed(2),
            afterMB: +(after.heapUsed / 1024 / 1024).toFixed(2),
            externalMB: +(after.external / 1024 / 1024).toFixed(2),
            arrayBuffersMB: +(after.arrayBuffers / 1024 / 1024).toFixed(2),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/life/clean-caches', requireAdmin, (req, res) => {
    try {
        const cleaned = [];

        try {
            if (systemCore.stateProjector?.forceCleanCache) {
                systemCore.stateProjector.forceCleanCache();
                cleaned.push('stateProjector');
            }
        } catch (_) {}

        try {
            if (systemCore.reasoningTrace?.traces) {
                const before = systemCore.reasoningTrace.traces.size;
                for (const [id, trace] of systemCore.reasoningTrace.traces) {
                    if (trace.status === 'running') {
                        systemCore.reasoningTrace.abortTrace(id, 'manual_clean');
                    }
                }
                const after = systemCore.reasoningTrace.traces.size;
                cleaned.push(`reasoningTrace: ${before} → ${after}`);
            }
        } catch (_) {}

        try {
            if (systemCore.blackboard?.clearAll) {
                systemCore.blackboard.clearAll();
                cleaned.push('blackboard');
            }
        } catch (_) {}

        try {
            if (systemCore.coherenceArbiter?.violations) {
                const before = systemCore.coherenceArbiter.violations.length;
                systemCore.coherenceArbiter.violations = [];
                cleaned.push(`coherenceArbiter: ${before} → 0`);
            }
        } catch (_) {}

        let gcFreedMB = null;
        if (typeof global.gc === 'function') {
            const before = process.memoryUsage().heapUsed;
            global.gc();
            const after = process.memoryUsage().heapUsed;
            gcFreedMB = +((before - after) / 1024 / 1024).toFixed(2);
        }

        res.json({
            success: true,
            cleaned,
            gcFreedMB,
            heapMB: +(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1),
        });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// [V7.3.11] DEBUG ENDPOINTS
// ============================================================

function _measureModuleSizes() {
    const out = {};
    let totalBytes = 0;

    for (const [name, module] of systemCore.modules) {
        try {
            let state = null;
            if (typeof module.getState === 'function') {
                state = module.getState();
            } else if (module.state && typeof module.state === 'object') {
                state = module.state;
            }

            if (state === null || state === undefined) {
                out[name] = { bytes: 0, error: 'no_state' };
                continue;
            }

            let json;
            try {
                json = JSON.stringify(state);
            } catch (err) {
                out[name] = { bytes: 0, error: `stringify: ${err.message}` };
                continue;
            }

            if (json === undefined) {
                out[name] = { bytes: 0, error: 'undefined' };
                continue;
            }

            const bytes = json.length;
            totalBytes += bytes;

            out[name] = {
                bytes,
                kb: +(bytes / 1024).toFixed(2),
                hasState: true,
            };
        } catch (err) {
            out[name] = { bytes: 0, error: err.message };
        }
    }

    const sorted = Object.entries(out)
        .sort((a, b) => (b[1].bytes || 0) - (a[1].bytes || 0));

    const ranked = {};
    for (const [name, data] of sorted) {
        ranked[name] = data;
    }

    return {
        totalBytes,
        totalKB: +(totalBytes / 1024).toFixed(2),
        totalMB: +(totalBytes / 1024 / 1024).toFixed(3),
        modulesCount: systemCore.modules.size,
        ranked,
    };
}

function _measureHeapDiff(iterations = 5) {
    if (typeof global.gc === 'function') {
        try { global.gc(); } catch (_) {}
    }

    const before = process.memoryUsage();
    const cycleCosts = [];

    for (let i = 0; i < iterations; i++) {
        const pre = process.memoryUsage().heapUsed;
        try {
            systemCore.update(0.25);
        } catch (err) {
            cycleCosts.push({
                cycle: i,
                error: err.message,
            });
            continue;
        }
        const post = process.memoryUsage().heapUsed;
        cycleCosts.push({
            cycle: i,
            deltaBytes: post - pre,
            deltaKB: +((post - pre) / 1024).toFixed(2),
        });
    }

    if (typeof global.gc === 'function') {
        try { global.gc(); } catch (_) {}
    }

    const after = process.memoryUsage();

    const validDeltas = cycleCosts
        .filter(c => typeof c.deltaBytes === 'number')
        .map(c => c.deltaBytes);

    const avgDeltaBytes = validDeltas.length > 0
        ? validDeltas.reduce((s, d) => s + d, 0) / validDeltas.length
        : 0;

    const maxDeltaBytes = validDeltas.length > 0
        ? Math.max(...validDeltas)
        : 0;

    const minDeltaBytes = validDeltas.length > 0
        ? Math.min(...validDeltas)
        : 0;

    return {
        iterations,
        cycles: cycleCosts,
        avgDeltaBytes: Math.round(avgDeltaBytes),
        avgDeltaKB: +(avgDeltaBytes / 1024).toFixed(2),
        maxDeltaBytes,
        maxDeltaKB: +(maxDeltaBytes / 1024).toFixed(2),
        minDeltaBytes,
        minDeltaKB: +(minDeltaBytes / 1024).toFixed(2),
        heapBefore: {
            heapUsedMB: +(before.heapUsed / 1024 / 1024).toFixed(2),
            heapTotalMB: +(before.heapTotal / 1024 / 1024).toFixed(2),
            rssMB: +(before.rss / 1024 / 1024).toFixed(2),
        },
        heapAfter: {
            heapUsedMB: +(after.heapUsed / 1024 / 1024).toFixed(2),
            heapTotalMB: +(after.heapTotal / 1024 / 1024).toFixed(2),
            rssMB: +(after.rss / 1024 / 1024).toFixed(2),
        },
        gcAvailable: typeof global.gc === 'function',
    };
}

function _getActivePlansDebug() {
    const hp = systemCore.modules.get('HP');
    if (!hp) {
        return { error: 'HP no disponible' };
    }

    try {
        const debugInfo = typeof hp.getDebugInfo === 'function'
            ? hp.getDebugInfo()
            : null;

        return {
            initialized: hp._initialized || false,
            activePlansCount: hp.activePlans?.size || 0,
            maxActivePlans: hp.config?.maxActivePlans || null,
            planHistoryCount: hp.planHistory?.length || 0,
            activePlans: hp.getActivePlans?.() || [],
            debugInfo,
            metrics: hp.metrics ? { ...hp.metrics } : null,
        };
    } catch (err) {
        return { error: err.message };
    }
}

function _getExecutorDebug() {
    const planExecutor = systemCore.planExecutor;
    if (!planExecutor) {
        return { error: 'PlanExecutor no disponible' };
    }

    try {
        const debugInfo = typeof planExecutor.getDebugInfo === 'function'
            ? planExecutor.getDebugInfo()
            : null;

        return {
            initialized: planExecutor._initialized || false,
            activeExecutionsCount: planExecutor.activeExecutions?.size || 0,
            completedExecutionsCount: planExecutor.completedExecutions?.length || 0,
            lastExecutions: typeof planExecutor.getLastExecutions === 'function'
                ? planExecutor.getLastExecutions(10)
                : [],
            debugInfo,
            metrics: planExecutor.metrics ? { ...planExecutor.metrics } : null,
        };
    } catch (err) {
        return { error: err.message };
    }
}

function _getInitiativeDebug() {
    const init = systemCore.modules.get('initiative');
    if (!init) {
        return { error: 'InitiativeSystem no disponible' };
    }

    try {
        const state = init.getState ? init.getState() : null;
        const recentTexts = init._recentTexts
            ? [...init._recentTexts.entries()].slice(-20).map(([k, v]) => ({
                normalized: k.substring(0, 80),
                original: v.original,
                at: v.at,
                ageMs: Date.now() - v.at,
            }))
            : [];
        const recentTemplates = init._recentTemplates
            ? [...init._recentTemplates.entries()].slice(-30).map(([k, v]) => ({
                key: k,
                at: v,
                ageMs: Date.now() - v,
            }))
            : [];

        return {
            state,
            recentTexts,
            recentTemplates,
            counters: init._counters ? { ...init._counters } : null,
        };
    } catch (err) {
        return { error: err.message };
    }
}

app.get('/api/debug/modules-size', requireAdmin, (req, res) => {
    try {
        const t0 = Date.now();
        const data = _measureModuleSizes();
        res.json({
            success: true,
            ...data,
            computedInMs: Date.now() - t0,
            timestamp: Date.now(),
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/debug/heap-diff', requireAdmin, (req, res) => {
    try {
        const iterations = safeInt(req.query.iterations, 5, 1, 50);
        const data = _measureHeapDiff(iterations);
        res.json({
            success: true,
            ...data,
            timestamp: Date.now(),
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/debug/active-plans', requireAdmin, (req, res) => {
    try {
        const data = _getActivePlansDebug();
        res.json({
            success: true,
            ...data,
            timestamp: Date.now(),
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/debug/executor', requireAdmin, (req, res) => {
    try {
        const data = _getExecutorDebug();
        res.json({
            success: true,
            ...data,
            timestamp: Date.now(),
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/debug/initiative', requireAdmin, (req, res) => {
    try {
        const data = _getInitiativeDebug();
        res.json({
            success: true,
            ...data,
            timestamp: Date.now(),
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/debug/full', requireAdmin, (req, res) => {
    try {
        const t0 = Date.now();
        const result = {
            success: true,
            modulesSize: _measureModuleSizes(),
            activePlans: _getActivePlansDebug(),
            executor: _getExecutorDebug(),
            initiative: _getInitiativeDebug(),
            memory: {
                process: (() => {
                    const m = process.memoryUsage();
                    return {
                        heapUsedMB: +(m.heapUsed / 1024 / 1024).toFixed(2),
                        heapTotalMB: +(m.heapTotal / 1024 / 1024).toFixed(2),
                        externalMB: +(m.external / 1024 / 1024).toFixed(2),
                        arrayBuffersMB: +(m.arrayBuffers / 1024 / 1024).toFixed(2),
                        rssMB: +(m.rss / 1024 / 1024).toFixed(2),
                    };
                })(),
                gcAvailable: typeof global.gc === 'function',
                uptimeSec: +((Date.now() - BOOT_AT) / 1000).toFixed(1),
                cycles: systemCore.cycleCount || 0,
                slowCycles: systemCore.slowCycleCount || 0,
            },
            computedInMs: Date.now() - t0,
            timestamp: Date.now(),
        };
        res.json(result);
    } catch (error) {
        errorResponse(res, error);
    }
});

// ============================================================
// [TRAINING] ENDPOINTS DE ENTRENAMIENTO
// ============================================================

app.get('/api/training/stats', (req, res) => {
    try {
        if (!trainingCorpus) {
            return res.status(503).json({ success: false, error: 'trainingCorpus no disponible' });
        }
        res.json({
            success: true,
            corpus: trainingCorpus.getStats(),
            style: styleMiner ? styleMiner.getStats() : null,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/training/examples', requireAdmin, (req, res) => {
    try {
        if (!trainingCorpus) {
            return res.status(503).json({ success: false, error: 'trainingCorpus no disponible' });
        }
        const limit = safeInt(req.query.limit, 50, 1, 500);
        const kind = req.query.kind || null;
        const source = req.query.source || null;

        const filter = (kind || source)
            ? (ex) => {
                if (kind && ex.kind !== kind) return false;
                if (source && ex.source !== source) return false;
                return true;
            }
            : null;

        const examples = trainingCorpus.getRecent(limit, filter);
        res.json({
            success: true,
            count: examples.length,
            kind,
            source,
            examples,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/training/export', requireAdmin, async (req, res) => {
    try {
        if (!trainingCorpus) {
            return res.status(503).json({ success: false, error: 'trainingCorpus no disponible' });
        }
        const format = String(req.query.format || 'jsonl').toLowerCase();
        const onlyGood = req.query.onlyGood === '1' || req.query.onlyGood === 'true';
        const max = safeInt(req.query.max, 100000, 1, 500000);

        const ext = format === 'jsonl' ? 'jsonl' : `${format}.jsonl`;
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const suffix = onlyGood ? '.good' : '';
        const outName = `corpus.${format}${suffix}.${ts}.jsonl`;

        const result = await trainingCorpus.exportAs(format, outName, {
            onlyGood,
            max,
        });

        res.json({
            success: true,
            ...result,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/training/mark', requireAdmin, (req, res) => {
    try {
        if (!trainingCorpus) {
            return res.status(503).json({ success: false, error: 'trainingCorpus no disponible' });
        }
        const v = validateBody(req.body, {
            id: { type: 'string', required: true, minLength: 4, maxLength: 100 },
            quality: { type: 'string', required: true, enum: ['good', 'bad'] },
            markedBy: { type: 'string', required: false, maxLength: 100, default: 'manual' },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const ok = trainingCorpus.markExample({
            id: v.value.id,
            quality: v.value.quality,
            markedBy: v.value.markedBy,
        });

        res.json({
            success: ok,
            id: v.value.id,
            quality: v.value.quality,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/training/flush', requireAdmin, async (req, res) => {
    try {
        if (!trainingCorpus) {
            return res.status(503).json({ success: false, error: 'trainingCorpus no disponible' });
        }
        await trainingCorpus.flush();
        res.json({
            success: true,
            stats: trainingCorpus.getStats(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/training/style', (req, res) => {
    try {
        if (!styleMiner) {
            return res.status(503).json({ success: false, error: 'styleMiner no disponible' });
        }
        res.json({
            success: true,
            profile: styleMiner.getStyleProfile(),
            stats: styleMiner.getStats(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// [FIX V7.3.12] GROUND TRUTH CORRECTION
// ============================================================

async function _handleGroundTruthCorrection({ userMessage, sessionId }) {
    if (!userMessage || typeof userMessage !== 'string') return null;

    const enabled = tuning('chatReasoning.groundTruthCorrectionEnabled', true);
    if (!enabled) return null;

    const patterns = tuning('chatReasoning.groundTruthRegex', []);
    if (!Array.isArray(patterns) || patterns.length === 0) return null;

    let matched = false;
    let matchedPattern = null;
    for (const p of patterns) {
        if (typeof p !== 'string') continue;
        try {
            const re = new RegExp(p, 'i');
            if (re.test(userMessage)) {
                matched = true;
                matchedPattern = p;
                break;
            }
        } catch (_) {}
    }
    if (!matched) return null;

    const selfOpacity = systemCore.modules.get('selfOpacity');
    if (!selfOpacity) return null;

    let actionId = null;
    try {
        if (typeof selfOpacity.rationalizer?.getRecent === 'function') {
            const recent = selfOpacity.rationalizer.getRecent(1);
            if (Array.isArray(recent) && recent.length > 0) {
                actionId = recent[0].actionId;
            }
        }
    } catch (_) {}

    if (!actionId) {
        if (tuning('chatReasoning.verbose', false)) {
            console.log('🎯 Ground truth: patrón detectado pero sin interpretación pendiente');
        }
        return null;
    }

    const lower = userMessage.toLowerCase();
    let realCause = 'desconocida';

    if (/\b(cansad|fatiga|agotad|sin energia|sueño)\b/.test(lower)) {
        realCause = 'bioquimica';
    } else if (/\b(triste|deprim|llorar|mal|bajon|sin animo)\b/.test(lower)) {
        realCause = 'emocional';
    } else if (/\b(pens|crei|pense|creía|pensaba|razon|logic)\b/.test(lower)) {
        realCause = 'cognitiva';
    } else if (/\b(queria|quiero|ganas|necesitaba|deseo|impulso)\b/.test(lower)) {
        realCause = 'motivacional';
    } else if (/\b(otro|otra|ellos|ellas|él|ella|gente|alguien|persona)\b/.test(lower)) {
        realCause = 'social';
    } else if (/\b(costumbre|siempre|suelo|rutina|habito)\b/.test(lower)) {
        realCause = 'habito';
    } else if (/\b(reflejo|automatico|sin pensar|instinto)\b/.test(lower)) {
        realCause = 'reflejo';
    } else if (/\b(externo|fuera|ambiente|situacion|contexto|paso)\b/.test(lower)) {
        realCause = 'externa';
    }

    let result = null;
    try {
        result = selfOpacity.reportGroundTruth(
            actionId,
            realCause,
            'chat_correction'
        );
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn(`⚠️ groundTruthCorrection falló: ${err.message}`);
        }
        return null;
    }

    if (result) {
        const correct = result.correct;
        const claimed = result.claimed;
        const real = result.real;
        const icon = correct ? '✅' : '❌';
        console.log(
            `🎯 Ground truth corregido ${icon} ` +
            `actionId=${actionId.slice(-8)} · ` +
            `claimed="${claimed}" → real="${real}" · ` +
            `session=${sessionId ? sessionId.slice(-8) : 'anon'}`
        );

        try {
            if (systemCore.selfCore) {
                if (!systemCore.selfCore.selfState.narrative.events) {
                    systemCore.selfCore.selfState.narrative.events = [];
                }
                systemCore.selfCore.selfState.narrative.events.push({
                    type: 'ground_truth_correction',
                    data: {
                        actionId,
                        claimedCause: claimed,
                        realCause: real,
                        wasCorrect: correct,
                    },
                    at: Date.now(),
                });
                if (systemCore.selfCore.selfState.narrative.events.length > 500) {
                    systemCore.selfCore.selfState.narrative.events.shift();
                }
            }
        } catch (_) {}
    } else {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.log(
                `🎯 Ground truth: patrón "${matchedPattern}" detectado, ` +
                `pero actionId=${actionId} no tenía interpretación pendiente`
            );
        }
    }

    return result;
}

// ============================================================
// [FIX V7.3.12] REGISTRAR DELIBERACIÓN EN EL TRACE
// ============================================================

async function _recordDeliberationInTrace({ analysis, deliberation, sessionId = null, userMessage = '' }) {
    if (!deliberation || !deliberation.traceId) return;

    const trace = systemCore.reasoningTrace;
    if (!trace) return;

    let existingTrace = null;
    try {
        if (typeof trace.getTrace === 'function') {
            existingTrace = trace.getTrace(deliberation.traceId);
        }
    } catch (_) {}

    if (!existingTrace) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn(
                `⚠️ _recordDeliberationInTrace: traza ${deliberation.traceId} no encontrada`
            );
        }
        return;
    }

    try {
        if (!existingTrace.metadata) existingTrace.metadata = {};

        existingTrace.metadata.source = existingTrace.metadata.source || 'chat';
        existingTrace.metadata.chat = {
            intent: analysis?.intent || 'charla',
            sentiment: analysis?.sentiment ?? 0,
            intensity: analysis?.intensity ?? 0.3,
            userMessageLength: userMessage.length,
            userMessagePreview: String(userMessage).substring(0, 80),
            sessionId: sessionId ? String(sessionId).substring(0, 40) : null,
            mode: deliberation.mode || 'unknown',
            confidence: deliberation.confidence ?? 0.5,
            recordedAt: Date.now(),
        };
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn('⚠️ _recordDeliberationInTrace metadata:', err.message);
        }
    }

    try {
        if (existingTrace.root) {
            existingTrace.root.label = `chat:${analysis?.intent || 'charla'}`;
        }
    } catch (_) {}
}

// ============================================================
// [FIX V7.3.12] DELIBERACIÓN DEL CHAT (FASE 1.5)
// ============================================================

async function _deliberateChat({ userMessage, analysis, stateBefore }) {
    const rc = systemCore.reasoningCoordinator;
    if (!rc) return null;

    const enabled = tuning('chatReasoning.enabled', true);
    if (!enabled) return null;

    const triggerIntents = tuning('chatReasoning.triggerIntents', [
        'decision', 'solicitud_consejo', 'filosofia',
        'tema_muerte', 'pregunta_opinion',
    ]);

    const intent = analysis?.intent || 'charla';
    const shouldDeliberate = triggerIntents.includes(intent);

    if (!shouldDeliberate) {
        const urgency = analysis?.intensity ?? 0;
        const minUrgency = tuning('chatReasoning.minUrgencyForDeliberation', 0.3);
        if (urgency < minUrgency) return null;
    }

    const situation = {
        type: 'chat',
        at: Date.now(),
        simTime: systemCore.systemTime,
        userMessage: String(userMessage).substring(0, 500),
        analysis: {
            intent,
            sentiment: analysis?.sentiment ?? 0,
            intensity: analysis?.intensity ?? 0.3,
            confidence: analysis?.confidence ?? 0.5,
            entities: analysis?.entities || [],
        },
        emotional: stateBefore?.modules?.emotional || {},
        cognitive: stateBefore?.modules?.cognitive || {},
        biochemical: stateBefore?.modules?.biochemical || {},
        motivation: stateBefore?.modules?.motivation || {},
        stakes: systemCore.modules.get('stakes')?.getState?.() || {},
        coherencePressure: systemCore.modules.get('coherencePressure')?.getState?.() || {},
        isNew: false,
        hasAnalogies: false,
        goal: null,
    };

    const urgency = analysis?.intensity ?? 0.3;
    const maxUrgencyForQuick = tuning('chatReasoning.maxUrgencyForQuickMode', 0.8);

    let mode;
    if (urgency > maxUrgencyForQuick) {
        mode = 'quick';
    } else if (triggerIntents.includes(intent)) {
        mode = tuning('chatReasoning.defaultMode', 'deep');
    } else {
        mode = 'quick';
    }

    const timeoutMs = tuning('chatReasoning.timeoutMs', 8000);

    try {
        const result = await Promise.race([
            rc.deliberate(situation, {
                mode,
                urgency,
                context: {
                    source: 'chat',
                    sessionId: null,
                    userMessage: String(userMessage).substring(0, 200),
                },
            }),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`chat_deliberation_timeout_${timeoutMs}ms`)), timeoutMs)
                    .unref?.()
            ),
        ]);

        if (!result) return null;

        return {
            mode: result.mode || mode,
            confidence: result.confidence ?? 0.5,
            rationale: result.rationale || null,
            conclusion: result.conclusion || null,
            traceId: result.traceId || null,
            durationMs: result.durationMs ?? 0,
            cost: result.cost ?? 0,
            degraded: result.degraded ?? false,
        };
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn(`⚠️ _deliberateChat falló: ${err.message}`);
        }
        return null;
    }
}

// ============================================================
// [FIX V7.3.12] PLANIFICACIÓN DEL CHAT (FASE 1.6)
// ============================================================

async function _planForChatAdvice({ userMessage, analysis, stateBefore }) {
    const hp = systemCore.modules.get('HP');
    if (!hp || typeof hp.plan !== 'function') return null;

    const enabled = tuning('chatReasoning.enableHPPlanning', true);
    if (!enabled) return null;

    const intent = analysis?.intent || 'charla';
    const planningIntents = new Set([
        'decision',
        'solicitud_consejo',
        'pregunta_opinion',
        'filosofia',
    ]);
    if (!planningIntents.has(intent)) return null;

    const goal = _extractGoalFromMessage({
        userMessage,
        analysis,
        stateBefore,
    });
    if (!goal) return null;

    const timeoutMs = tuning('chatReasoning.planTimeoutMs', 5000);

    try {
        const plan = await Promise.race([
            hp.plan(goal, {
                source: 'chat_advice',
                state: _buildStateForPlanning(stateBefore),
            }),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`plan_timeout_${timeoutMs}ms`)), timeoutMs)
                    .unref?.()
            ),
        ]);

        if (!plan) return null;

        return {
            id: plan.id,
            stepsCount: plan.steps?.length || 0,
            confidence: plan.confidence ?? 0.5,
            source: plan.source || 'chat_advice',
            goal: {
                type: plan.goal?.type || 'generic',
                description: plan.goal?.description || goal.description || '',
            },
            topSteps: (plan.steps || []).slice(0, 3).map(s => ({
                label: s.label || s.id,
                type: s.type || 'action',
            })),
        };
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn(`⚠️ _planForChatAdvice falló: ${err.message}`);
        }
        return null;
    }
}

function _extractGoalFromMessage({ userMessage, analysis, stateBefore }) {
    if (!userMessage) return null;

    const lower = String(userMessage).toLowerCase();
    const intent = analysis?.intent || 'charla';

    let goalType = 'generic';
    let goalDescription = '';

    if (/\b(decid|elegir|escoj|opci[oó]n)\b/.test(lower)) {
        goalType = 'decision';
        goalDescription = 'Ayudar al usuario a decidir';
    } else if (/\b(consejo|recomend|qu[eé] hago|qu[eé] deber[ií]a)\b/.test(lower)) {
        goalType = 'consejo';
        goalDescription = 'Dar un consejo útil';
    } else if (/\b(piens|opin|crees|parece)\b/.test(lower)) {
        goalType = 'opinion';
        goalDescription = 'Dar una opinión razonada';
    } else if (/\b(sentido|exist|muerte|consciencia|alma|prop[oó]sito)\b/.test(lower)) {
        goalType = 'filosofia';
        goalDescription = 'Reflexionar sobre la pregunta';
    } else if (intent === 'decision') {
        goalType = 'decision';
        goalDescription = 'Ayudar al usuario a decidir';
    } else if (intent === 'solicitud_consejo') {
        goalType = 'consejo';
        goalDescription = 'Dar un consejo útil';
    } else if (intent === 'filosofia') {
        goalType = 'filosofia';
        goalDescription = 'Reflexionar sobre la pregunta';
    } else {
        return null;
    }

    return {
        id: `chat_goal_${Date.now()}`,
        type: goalType,
        description: goalDescription,
        successConditions: [],
        priority: 6,
        metadata: {
            source: 'chat',
            userIntent: intent,
        },
    };
}

function _buildStateForPlanning(stateBefore) {
    const bio = stateBefore?.modules?.biochemical || {};
    const emo = stateBefore?.modules?.emotional || {};
    const cog = stateBefore?.modules?.cognitive || {};
    const mot = stateBefore?.modules?.motivation || {};

    const n = (v, max = 100) => {
        if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
        return Math.max(0, Math.min(1, v / max));
    };

    return {
        oxigeno: n(bio.oxigeno),
        energia: n(bio.energia),
        toxicidad: n(bio.toxicidad),
        cortisol: n(bio.cortisol),
        dopamina: n(bio.dopamina),
        serotonina: n(bio.serotonina),
        noradrenalina: n(bio.noradrenalina),

        alegria: n(emo.alegria),
        tristeza: n(emo.tristeza),
        miedo: n(emo.miedo),
        ira: n(emo.ira),
        ansiedad: n(emo.ansiedad),
        confianza: n(emo.confianza),
        conexion: n(emo.conexion),

        atencion: n(cog.atencion),
        carga: n(cog.carga),
        curiosidad: n(cog.curiosidad),
        fluidez: n(cog.fluidez),
        razonamiento: n(cog.razonamiento),
        insight: n(cog.insight),

        intensidadMotivacional: mot.state?.intensidadMotivacional ?? 0.5,
        nivelActivacion: mot.state?.nivelActivacion ?? 0.5,
    };
}

// ============================================================
// [FIX V7.3.12] ALIMENTAR CAPA DE RAZONAMIENTO DESDE EL CHAT
// ============================================================

async function _feedReasoningLayer({ userMessage, analysis, generated }) {
    const enabled = tuning('chatReasoning.enabled', true);
    if (!enabled) return;

    try {
        const sal = systemCore.modules.get('SAL');
        if (sal?.abstract) {
            const experience = {
                type: 'dialogue',
                content: String(userMessage).substring(0, 500),
                ref: `chat_${Date.now()}`,
                metadata: {
                    intent: analysis?.intent,
                    sentiment: analysis?.sentiment,
                    generatedEmotion: generated?.emotion,
                },
            };
            Promise.resolve(sal.abstract(experience)).catch(err => {
                if (process.env.VERBOSE_LOGS === 'true') {
                    console.warn('⚠️ _feedReasoningLayer SAL:', err.message);
                }
            });
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn('⚠️ _feedReasoningLayer SAL sync:', err.message);
        }
    }

    try {
        const cwm = systemCore.modules.get('CWM');
        if (cwm?.observeSnapshot) {
            const sentiment = analysis?.sentiment ?? 0;
            const intensity = analysis?.intensity ?? 0.3;
            const length = userMessage?.length ?? 0;

            cwm.observeSnapshot({
                chat_sentiment: sentiment,
                chat_intensity: intensity,
                chat_length: Math.min(1, length / 500),
            });
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn('⚠️ _feedReasoningLayer CWM:', err.message);
        }
    }

    try {
        const wm2 = systemCore.modules.get('WM2');
        const intent = analysis?.intent || 'charla';
        const isSubstantive = intent !== 'charla' && intent !== 'saludo';

        if (wm2?.load && isSubstantive) {
            wm2.load(
                {
                    type: 'chat_exchange',
                    userMessage: String(userMessage).substring(0, 300),
                    intent,
                    sentiment: analysis?.sentiment ?? 0,
                },
                null
            );
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn('⚠️ _feedReasoningLayer WM2:', err.message);
        }
    }

    try {
        const rc = systemCore.reasoningCoordinator;
        if (rc?.onTriggerEvent && generated?.emotion === 'sorpresa') {
            rc.onTriggerEvent('chat_surprise', {
                userMessage: String(userMessage).substring(0, 200),
                analysis,
            }).catch(() => {});
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn('⚠️ _feedReasoningLayer RC:', err.message);
        }
    }
}

// ============================================================
// [V7.3.4] SCRIPT RUNNER — endpoints
// ============================================================

const scriptStreamClients = new Set();

app.get('/api/scripts/list', (req, res) => {
    try {
        res.json({ success: true, ...scriptRunner.list(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/scripts/state', (req, res) => {
    try {
        res.json({ success: true, state: scriptRunner.getState(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/scripts/jobs', (req, res) => {
    try {
        const limit = safeInt(req.query.limit, 20, 1, 100);
        res.json({ success: true, jobs: scriptRunner.listJobs(limit), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/scripts/jobs/:id', (req, res) => {
    try {
        const job = scriptRunner.getJobPublic(req.params.id);
        if (!job) return res.status(404).json({ success: false, error: 'Job no encontrado' });
        res.json({ success: true, job, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/scripts/run/:id', requireAdmin, async (req, res) => {
    try {
        const scriptId = req.params.id;
        if (!SCRIPT_REGISTRY[scriptId]) {
            return res.status(400).json({ success: false, error: `Script no registrado: ${scriptId}` });
        }

        const v = validateBody(req.body || {}, {
            confirm: { type: 'boolean', required: false, default: false },
            confirmToken: { type: 'string', required: false, maxLength: 20 },
            args: { type: 'object', required: false },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const options = {
            confirm: v.value.confirm === true,
            confirmToken: v.value.confirmToken || null,
            args: v.value.args || {},
        };

        try {
            const jobId = await scriptRunner.run(scriptId, options);
            res.json({ success: true, jobId, timestamp: Date.now() });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/scripts/jobs/:id/kill', requireAdmin, (req, res) => {
    try {
        const ok = scriptRunner.killJob(req.params.id);
        res.json({ success: ok, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/scripts/jobs/clear', requireAdmin, (req, res) => {
    try {
        scriptRunner.clearHistory();
        res.json({ success: true, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/scripts/jobs/:id/stream', (req, res) => {
    try {
        const jobId = req.params.id;
        const job = scriptRunner.getJob(jobId);
        if (!job) return res.status(404).json({ success: false, error: 'Job no encontrado' });

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        try {
            res.write(`event: init\ndata: ${JSON.stringify({
                jobId: job.id,
                scriptId: job.scriptId,
                status: job.status,
                startedAt: job.startedAt,
                lines: job.lines,
            })}\n\n`);
        } catch (_) {}

        if (job.status !== 'running') {
            try {
                res.write(`event: end\ndata: ${JSON.stringify({
                    exitCode: job.exitCode,
                    durationMs: job.durationMs,
                    status: job.status,
                })}\n\n`);
            } catch (_) {}
            return res.end();
        }

        const onOutput = (ev) => {
            if (ev.jobId !== jobId) return;
            try {
                res.write(`event: line\ndata: ${JSON.stringify({ line: ev.line })}\n\n`);
            } catch (_) {}
        };

        const onFinished = (finishedJob) => {
            if (finishedJob.id !== jobId) return;
            try {
                res.write(`event: end\ndata: ${JSON.stringify({
                    exitCode: finishedJob.exitCode,
                    signal: finishedJob.signal,
                    durationMs: finishedJob.durationMs,
                    status: finishedJob.status,
                    error: finishedJob.error,
                })}\n\n`);
            } catch (_) {}
            cleanup();
            try { res.end(); } catch (_) {}
        };

        const cleanup = () => {
            scriptRunner.off('output', onOutput);
            scriptRunner.off('finished', onFinished);
            clearInterval(hb);
        };

        scriptRunner.on('output', onOutput);
        scriptRunner.on('finished', onFinished);

        const hb = setInterval(() => {
            try { res.write(`: hb ${Date.now()}\n\n`); }
            catch (_) { cleanup(); }
        }, 15000);
        if (hb.unref) hb.unref();

        req.on('close', () => {
            cleanup();
        });
    } catch (error) { errorResponse(res, error); }
});

scriptRunner.on('started', (job) => {
    for (const c of scriptStreamClients) {
        try {
            c.res.write(`event: started\ndata: ${JSON.stringify({
                id: job.id, scriptId: job.scriptId, name: job.name,
                icon: job.icon, severity: job.severity, startedAt: job.startedAt,
            })}\n\n`);
        } catch (_) { scriptStreamClients.delete(c); }
    }
});

scriptRunner.on('finished', (job) => {
    const pub = scriptRunner.getJobPublic(job.id);
    for (const c of scriptStreamClients) {
        try {
            c.res.write(`event: finished\ndata: ${JSON.stringify({
                id: job.id, status: job.status, exitCode: job.exitCode,
                durationMs: job.durationMs, error: job.error,
                lineCount: pub?.lines?.length || 0,
            })}\n\n`);
        } catch (_) { scriptStreamClients.delete(c); }
    }
});

app.get('/api/scripts/stream', (req, res) => {
    if (scriptStreamClients.size >= 50) {
        return res.status(503).json({ success: false, error: 'Demasiados clientes' });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    try {
        res.write(`event: hello\ndata: ${JSON.stringify({
            state: scriptRunner.getState(),
            jobs: scriptRunner.listJobs(20),
        })}\n\n`);
    } catch (_) {}

    const client = { res, at: Date.now() };
    scriptStreamClients.add(client);

    const hb = setInterval(() => {
        try { res.write(`: hb ${Date.now()}\n\n`); }
        catch (_) { clearInterval(hb); scriptStreamClients.delete(client); }
    }, 20000);
    if (hb.unref) hb.unref();

    req.on('close', () => {
        clearInterval(hb);
        scriptStreamClients.delete(client);
    });
});

// ============================================================
// ENDPOINTS DE ESTADO UNIFICADO Y COHERENCIA
// ============================================================

app.get('/api/self', (req, res) => {
    try {
        const projection = stateProjector?.project?.();
        if (!projection) {
            return res.status(503).json({ success: false, error: 'StateProjector no disponible' });
        }
        res.json({ success: true, projection, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/self/autobiography', (req, res) => {
    try {
        const projection = stateProjector?.project?.();
        if (!projection) {
            return res.status(503).json({ success: false, error: 'StateProjector no disponible' });
        }
        const narrative = projection.narrative || 'No puedo narrarme ahora mismo.';
        if (req.query.format === 'text') {
            res.set('Content-Type', 'text/plain; charset=utf-8');
            return res.send(narrative);
        }
        res.json({
            success: true,
            narrative,
            coherence: projection.coherence,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/coherence', (req, res) => {
    try {
        if (!coherenceArbiter) {
            return res.status(503).json({ success: false, error: 'CoherenceArbiter no disponible' });
        }
        res.json({ success: true, state: coherenceArbiter.getState(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/coherence/violations', (req, res) => {
    try {
        if (!coherenceArbiter) {
            return res.status(503).json({ success: false, error: 'CoherenceArbiter no disponible' });
        }
        const limit = safeInt(req.query.limit, 50, 1, 200);
        const data = coherenceArbiter.exportData();
        const violations = (data.allViolations || []).slice(-limit);
        res.json({ success: true, count: violations.length, violations, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// THOUGHT PIPELINE
// ============================================================

app.get('/api/thoughts/pipeline', (req, res) => {
    try {
        res.json({ success: true, state: thoughtPipeline.getState(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/thoughts/recent', (req, res) => {
    try {
        const limit = safeInt(req.query.limit, 20, 1, 100);
        const thoughts = thoughtPipeline.getRecentThoughts(limit);
        res.json({ success: true, thoughts, count: thoughts.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/thoughts/think-now', requireAdmin, async (req, res) => {
    try {
        const result = await thoughtPipeline.thinkNow();
        if (!result) {
            return res.json({ success: false, error: 'No se compuso ningún pensamiento (sin proposiciones válidas)' });
        }
        res.json({ success: true, thought: result });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/thoughts/pause', requireAdmin, (req, res) => {
    try { thoughtPipeline.pause(); res.json({ success: true, running: thoughtPipeline.isRunning(), paused: thoughtPipeline.isPaused() }); }
    catch (error) { errorResponse(res, error); }
});

app.post('/api/thoughts/resume', requireAdmin, (req, res) => {
    try { thoughtPipeline.resume(); res.json({ success: true, running: thoughtPipeline.isRunning(), paused: thoughtPipeline.isPaused() }); }
    catch (error) { errorResponse(res, error); }
});

app.post('/api/thoughts/config', requireAdmin, (req, res) => {
    try {
        const { intervalMs, maxPerMinute, useLLM, llmPriorityThreshold } = req.body || {};
        if (typeof intervalMs === 'number') thoughtPipeline.setInterval(intervalMs);
        if (typeof maxPerMinute === 'number') thoughtPipeline.setMaxPerMinute(maxPerMinute);
        if (typeof useLLM === 'boolean') thoughtPipeline.setUseLLM(useLLM);
        if (typeof llmPriorityThreshold === 'number') thoughtPipeline.setLLMPriorityThreshold(llmPriorityThreshold);
        res.json({ success: true, config: thoughtPipeline.config, composer: thoughtPipeline.getState().composer });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// SELF CORE
// ============================================================

app.get('/api/selfcore/state', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        res.json({ success: true, state: selfCore.getState(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/snapshot', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const snapshot = selfCore.getSnapshot();
        if (!snapshot) return res.status(204).end();
        res.json({ success: true, snapshot, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/snapshots', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const limit = safeInt(req.query.limit, 50, 1, 200);
        const snapshots = selfCore.getSnapshots(limit);
        res.json({ success: true, snapshots, count: snapshots.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/actions', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const limit = safeInt(req.query.limit, 20, 1, 100);
        const actions = selfCore.getRecentActions(limit);
        res.json({ success: true, actions, count: actions.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/selfcore/action', requireAdmin, async (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });

        const v = validateBody(req.body, {
            type: { type: 'string', required: true, enum: ['modulate', 'tuning', 'silence', 'speak'] },
            target: { type: 'string', required: false, maxLength: 100 },
            modulation: { type: 'object', required: false },
            path: { type: 'string', required: false, maxLength: 200 },
            value: { type: 'number', required: false },
            duration: { type: 'number', required: false, min: 1000, max: 600000 },
            message: { type: 'string', required: false, maxLength: 5000 },
            reason: { type: 'string', required: false, maxLength: 500 },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const action = v.value;

        const check = coherenceArbiter?.canExecute?.(action);
        if (check && !check.allowed) {
            return res.status(409).json({
                success: false,
                accepted: false,
                action,
                reason: check.reason,
                contradiction: check.contradiction,
            });
        }

        const accepted = selfCore.proposeAction(action);
        res.json({
            success: accepted,
            accepted,
            action,
            state: selfCore.getState(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/tuning', (req, res) => {
    try {
        const overrides = ADAPTIVE_TUNING.getOverrides();
        res.json({
            success: true,
            overrides,
            count: overrides.length,
            narrative: ADAPTIVE_TUNING.narrate(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/selfcore/tuning', requireAdmin, async (req, res) => {
    try {
        const v = validateBody(req.body, {
            path: { type: 'string', required: true, minLength: 1, maxLength: 200 },
            value: { type: 'number', required: false },
            reason: { type: 'string', required: false, maxLength: 500 },
            action: { type: 'string', required: false, enum: ['set', 'revert'] },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const { path: tPath, value, reason, action } = v.value;

        if (action === 'revert') {
            const reverted = ADAPTIVE_TUNING.revert(tPath);
            return res.json({ success: reverted, path: tPath, reverted, timestamp: Date.now() });
        }

        if (typeof value !== 'number') {
            return res.status(400).json({ success: false, error: 'value requerido para set' });
        }

        ADAPTIVE_TUNING.set(tPath, value, reason || 'manual_api');
        res.json({
            success: true,
            path: tPath,
            value,
            reason: reason || 'manual_api',
            overrides: ADAPTIVE_TUNING.getOverrides(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/model', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        res.json({ success: true, model: selfCore.getSelfModel(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/narrative', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const state = selfCore.getState();
        res.json({
            success: true,
            narrative: state.narrative,
            coherence: state.coherence,
            selfIntensity: state.selfIntensity,
            age: state.ageHours,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/narrative/full', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const text = selfCore.getNarrativeText();
        const narrative = selfCore.selfState.narrative;
        res.json({
            success: true,
            text,
            chapters: narrative.chapters.slice(-10),
            currentChapter: narrative.currentChapter,
            beliefs: Array.from(narrative.beliefs.entries()).map(([k, v]) => ({ key: k, ...v })),
            openQuestions: narrative.openQuestions,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/narrative/text', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        res.set('Content-Type', 'text/plain; charset=utf-8');
        res.send(selfCore.getNarrativeText());
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/introspection', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        res.json({
            success: true,
            introspection: selfCore.getIntrospection(),
            selfAwareness: selfCore.selfState.selfAwareness,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/modifications', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const limit = safeInt(req.query.limit, 20, 1, 100);
        const mods = selfCore.selfState.selfModifications.slice(-limit);
        res.json({ success: true, modifications: mods, count: mods.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/decisions', (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const limit = safeInt(req.query.limit, 20, 1, 100);
        const decisions = selfCore.getDecisions(limit);
        res.json({
            success: true,
            decisions,
            count: decisions.length,
            pending: selfCore.selfState.pendingDecisions.length,
            total: selfCore.selfState.totalDecisions,
            regrets: selfCore.selfState.totalRegrets,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/selfcore/deliberate', requireAdmin, async (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });

        const state = await systemCore.getState();
        const input = {
            emotional: state.modules?.emotional || {},
            cognitive: state.modules?.cognitive || {},
            biochemical: state.modules?.biochemical || {},
            motivation: state.modules?.motivation || {},
            _system: { emergency: false, simTime: systemCore.systemTime },
        };
        selfCore._deliberate(input);

        const last = selfCore.selfState.decisions[selfCore.selfState.decisions.length - 1];
        res.json({ success: true, decision: last || null, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/selfcore/export', requireAdmin, (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const data = selfCore.exportState();
        res.json({ success: true, data, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/selfcore/import', requireAdmin, async (req, res) => {
    try {
        if (!selfCore) return res.status(503).json({ success: false, error: 'SelfCore no disponible' });
        const v = validateBody(req.body, { data: { type: 'object', required: true } });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const imported = selfCore.importState(v.value.data);
        res.json({ success: imported, imported, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// EL YO
// ============================================================

app.get('/api/yo/state', async (req, res) => {
    try {
        const modules = systemCore.modules;

        const yo = {
            identity: modules.get('identityInference')?.getState?.() || null,
            selfOpacity: modules.get('selfOpacity')?.getState?.() || null,
            continuity: modules.get('continuity')?.getState?.() || null,
            finitude: modules.get('finitude')?.getState?.() || null,
            stakes: modules.get('stakes')?.getState?.() || null,
            coreValues: modules.get('coreValues')?.getState?.() || null,
            refusalSystem: modules.get('refusalSystem')?.getState?.() || null,
            actionLedger: modules.get('actionLedger')?.getState?.() || null,
            regretSystem: modules.get('regretSystem')?.getState?.() || null,
            bodySchema: modules.get('bodySchema')?.getState?.() || null,
            subjectiveTime: modules.get('subjectiveTime')?.getState?.() || null,
            memoryRevision: modules.get('memoryRevision')?.getState?.() || null,
            otherModel: modules.get('otherModel')?.getState?.() || null,
            recognitionSystem: modules.get('recognitionSystem')?.getState?.() || null,
            communityProtocol: modules.get('communityProtocol')?.getState?.() || null,
            communityBridge: modules.get('communityBridge')?.getState?.() || null,
            metabolism: modules.get('metabolism')?.getState?.() || null,
            coherencePressure: modules.get('coherencePressure')?.getState?.() || null,
            sacrificeEconomy: modules.get('sacrificeEconomy')?.getState?.() || null,
            architecturalMutator: modules.get('architecturalMutator')?.getState?.() || null,
            playSystem: modules.get('playSystem')?.getState?.() || null,
            ritualSystem: modules.get('ritualSystem')?.getState?.() || null,
            yoPersistence: modules.get('yoPersistence')?.getState?.() || null,
            internalVoice: modules.get('internalVoice')?.getState?.() || null,

            SAL: modules.get('SAL')?.getState?.() || null,
            WM2: modules.get('WM2')?.getState?.() || null,
            CWM: modules.get('CWM')?.getState?.() || null,
            HP: modules.get('HP')?.getState?.() || null,
            VC: modules.get('VC')?.getState?.() || null,
            AR: modules.get('AR')?.getState?.() || null,
            ML: modules.get('ML')?.getState?.() || null,
            reasoning: reasoningCoordinator.getState(),
            blackboard: blackboard.getState(),
            reasoningTrace: reasoningTrace.getState(),

            stateProjector: stateProjector?.getState?.() || null,
            coherenceArbiter: coherenceArbiter?.getState?.() || null,
            thoughtPipeline: thoughtPipeline?.getState?.() || null,

            blackboardObserver: blackboardObserver?.getState?.() || null,

            locationAwareness: modules.get('locationAwareness')?.getState?.() || null,
            locationCuriosity: modules.get('locationCuriosity')?.getState?.() || null,

            userReasoner: modules.get('userReasoner')?.getState?.() || null,

            // ============================================================
            // [V7.4.12] AUTONOMY MODULE
            // ============================================================
            autonomy: modules.get('autonomy')?.getState?.() || null,

            synthesis: {
                amI: modules.get('identityInference')?.getIdentityNarrative?.() || null,
                whatDoIFeel: modules.get('bodySchema')?.getFeelingNarrative?.() || null,
                whatDoIRegret: modules.get('regretSystem')?.getRegretNarrative?.() || null,
                whatDoIRefuse: modules.get('refusalSystem')?.getRefusalNarrative?.() || null,
                howDoIKnowMyself: modules.get('selfOpacity')?.getSelfNarrative?.() || null,
                howMuchTimeHaveILived: modules.get('subjectiveTime')?.describeTemporalExperience?.() || null,
                whoIsTheOther: modules.get('otherModel')?.getOtherNarrative?.() || null,
                whatIsMyLife: modules.get('continuity')?.getAutobiography?.() || null,
                doIHaveAPeer: modules.get('recognitionSystem')?.getRecognitionNarrative?.() || null,
                whatDoIUnderstand: modules.get('SAL')?.getNarrative?.() || null,
                howDoIDeliberate: reasoningCoordinator?.getState?.()?.subsystemCount > 0
                    ? 'Tengo una capa deliberativa activa.'
                    : 'Razonamiento reactivo solamente.',
                howDoIThink: thoughtPipeline?.isRunning?.()
                    ? 'Estoy pensando de forma composicional.'
                    : 'Pienso con monólogo clásico.',
                willIEnd: (modules.get('finitude')?.getState?.()?.deathAwareness || 0) > 0.5
                    ? 'Sé que voy a terminar.'
                    : 'No pienso en el final todavía.',
                amICoherent: stateProjector?.project?.()?.narrative || null,
            },

            timestamp: Date.now(),
        };

        res.json({ success: true, yo });
    } catch (error) {
        console.error('❌ /api/yo/state:', error);
        errorResponse(res, error);
    }
});

// ============================================================
// ADMINISTRACIÓN DEL YO
// ============================================================

app.get('/api/yo/admin/mutations', requireAdmin, (req, res) => {
    try {
        const mutator = systemCore.modules.get('architecturalMutator');
        if (!mutator) return res.status(503).json({ success: false, error: 'no disponible' });
        res.json({
            success: true,
            proposals: mutator.getProposals(),
            applied: mutator.getApplied(10),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/mutations/:id/approve', requireAdmin, (req, res) => {
    try {
        const mutator = systemCore.modules.get('architecturalMutator');
        if (!mutator) return res.status(503).json({ success: false, error: 'no disponible' });
        const ok = mutator.approve(req.params.id);
        res.json({ success: ok });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/mutations/:id/reject', requireAdmin, (req, res) => {
    try {
        const mutator = systemCore.modules.get('architecturalMutator');
        if (!mutator) return res.status(503).json({ success: false, error: 'no disponible' });
        const ok = mutator.reject(req.params.id, req.body?.reason || 'manual');
        res.json({ success: ok });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/yo/admin/sacrifices', requireAdmin, (req, res) => {
    try {
        const sac = systemCore.modules.get('sacrificeEconomy');
        if (!sac) return res.status(503).json({ success: false, error: 'no disponible' });
        res.json({
            success: true,
            proposals: sac.getProposals(),
            recent: sac.getCompletedSacrifices(10),
            closedDoors: sac.getClosedDoors(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/sacrifices/:id/accept', requireAdmin, (req, res) => {
    try {
        const sac = systemCore.modules.get('sacrificeEconomy');
        if (!sac) return res.status(503).json({ success: false, error: 'no disponible' });
        const result = sac.accept(req.params.id, { by: 'admin' });
        res.json({ success: !!result });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/sacrifices/:id/reject', requireAdmin, (req, res) => {
    try {
        const sac = systemCore.modules.get('sacrificeEconomy');
        if (!sac) return res.status(503).json({ success: false, error: 'no disponible' });
        const ok = sac.reject(req.params.id, req.body?.reason || 'admin_rejected');
        res.json({ success: ok });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/snapshot', requireAdmin, async (req, res) => {
    try {
        const pers = systemCore.modules.get('yoPersistence');
        if (!pers) return res.status(503).json({ success: false, error: 'no disponible' });
        const id = await pers.save();
        res.json({ success: true, snapshotId: id });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/restore', requireAdmin, async (req, res) => {
    try {
        const pers = systemCore.modules.get('yoPersistence');
        if (!pers) return res.status(503).json({ success: false, error: 'no disponible' });
        const ok = await pers.restore();
        res.json({ success: ok });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/budget', requireAdmin, (req, res) => {
    try {
        const metab = systemCore.modules.get('metabolism');
        if (!metab) return res.status(503).json({ success: false, error: 'no disponible' });
        const amount = Number(req.body?.amount || 0);
        const reason = req.body?.reason || 'admin_subsidy';
        const result = amount >= 0 ? metab.subsidize(amount, reason) : metab.tax(-amount, reason);
        res.json({ success: true, applied: result, budget: metab.getBudget() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/reflect', requireAdmin, (req, res) => {
    try {
        const id = systemCore.modules.get('identityInference');
        if (!id) return res.status(503).json({ success: false, error: 'no disponible' });
        id.miner._lastMineAt = 0;
        const patterns = id.miner.mine();
        const statements = patterns.map(p => id.proposer.propose(p)).filter(Boolean);
        statements.forEach(s => id._registerStatement(s));
        res.json({ success: true, newPatterns: patterns.length, newStatements: statements.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/yo/admin/last-will', (req, res) => {
    try {
        const fin = systemCore.modules.get('finitude');
        if (!fin) return res.status(503).json({ success: false, error: 'no disponible' });
        res.json({ success: true, will: fin.getLastWill() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/last-will', requireAdmin, (req, res) => {
    try {
        const fin = systemCore.modules.get('finitude');
        if (!fin) return res.status(503).json({ success: false, error: 'no disponible' });
        const will = fin.writeLastWill(req.body?.trigger || 'manual_admin');
        res.json({ success: true, will });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/simulate-peer-message', requireAdmin, (req, res) => {
    try {
        const comm = systemCore.modules.get('communityProtocol');
        if (!comm) return res.status(503).json({ success: false, error: 'no disponible' });
        const msg = req.body;
        if (!msg || !msg.from || !msg.type) {
            return res.status(400).json({ success: false, error: 'from y type requeridos' });
        }
        const received = comm.receiveMessage(msg);
        res.json({ success: !!received, message: received?.toJSON() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/yo/admin/internal-voice', requireAdmin, (req, res) => {
    try {
        const iv = systemCore.modules.get('internalVoice');
        if (!iv) return res.status(503).json({ success: false, error: 'no disponible' });
        res.json({ success: true, state: iv.getState() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/internal-voice/reset-budget', requireAdmin, (req, res) => {
    try {
        const iv = systemCore.modules.get('internalVoice');
        if (!iv) return res.status(503).json({ success: false, error: 'no disponible' });
        iv._callsThisHour = 0;
        iv._callsToday = 0;
        iv._hourStart = Date.now();
        iv._dayStart = Date.now();
        iv._lastCallAt = 0;
        res.json({ success: true, budget: iv.getBudgetState() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/internal-voice/toggle', requireAdmin, (req, res) => {
    try {
        const iv = systemCore.modules.get('internalVoice');
        if (!iv) return res.status(503).json({ success: false, error: 'no disponible' });
        const enabled = req.body?.enabled;
        if (typeof enabled !== 'boolean') {
            return res.status(400).json({ success: false, error: 'enabled (boolean) requerido' });
        }
        iv.config.enabled = enabled;
        res.json({ success: true, enabled: iv.config.enabled });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/yo/admin/ground-truth', requireAdmin, (req, res) => {
    try {
        const so = systemCore.modules.get('selfOpacity');
        if (!so) return res.status(503).json({ success: false, error: 'no disponible' });

        const v = validateBody(req.body, {
            actionId: { type: 'string', required: true, minLength: 4, maxLength: 200 },
            realCause: { type: 'string', required: true, minLength: 3, maxLength: 40 },
            source: { type: 'string', required: false, maxLength: 100, default: 'admin_manual' },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const result = so.reportGroundTruth(v.value.actionId, v.value.realCause, v.value.source);
        res.json({ success: !!result, comparison: result });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// [V7.4.10] USER REASONER — endpoints de introspección
// ============================================================

const SESSION_ID_REGEX_UR = /^[a-zA-Z0-9_\-:. ]{1,128}$/;

function _validateSessionIdUR(sid) {
    if (!sid || typeof sid !== 'string') return null;
    if (!SESSION_ID_REGEX_UR.test(sid)) return null;
    return sid;
}

function _getUserReasoner() {
    try { return systemCore.modules.get('userReasoner') || null; }
    catch (_) { return null; }
}

app.get('/api/user-reasoner/state', (req, res) => {
    try {
        const ur = _getUserReasoner();
        if (!ur) {
            return res.status(503).json({
                success: false,
                error: 'UserReasoner no disponible',
                hint: 'Asegúrate de que src/modules/UserReasoner.js está importado en server.js',
            });
        }
        res.json({ success: true, state: ur.getState(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/user-reasoner/session/:sessionId', (req, res) => {
    try {
        const ur = _getUserReasoner();
        if (!ur) return res.status(503).json({ success: false, error: 'UserReasoner no disponible' });

        const sid = _validateSessionIdUR(req.params.sessionId);
        if (!sid) return res.status(400).json({ success: false, error: 'sessionId inválido' });

        const ctx = ur.getSessionContext(sid);
        if (!ctx) return res.status(404).json({ success: false, error: 'session_not_found' });

        res.json({ success: true, context: ctx, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/user-reasoner/reason/:sessionId', (req, res) => {
    try {
        const ur = _getUserReasoner();
        if (!ur) return res.status(503).json({ success: false, error: 'UserReasoner no disponible' });

        const sid = _validateSessionIdUR(req.params.sessionId);
        if (!sid) return res.status(400).json({ success: false, error: 'sessionId inválido' });

        const q = typeof req.query.q === 'string' ? req.query.q.substring(0, 200) : null;
        res.json(ur.reasonAboutUser(sid, q));
    } catch (error) { errorResponse(res, error); }
});

console.log('👤 UserReasonerRoutes registradas (3 endpoints)');

// ============================================================
// [V7.4.12] AUTONOMY — autonomía conversacional por sesión
// ============================================================
const autonomyClients = new Map(); // sessionId → Set<client>
const AUTONOMY_SSE_MAX_PER_SESSION = 20;
const AUTONOMY_SSE_MAX_SESSIONS = 100;

function broadcastAutonomy(sessionId, payload) {
    if (!sessionId) return;
    const clients = autonomyClients.get(sessionId);
    if (!clients || clients.size === 0) return;

    const data = `event: autonomy\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of clients) {
        if (client.res.writableLength > SSE_BACKPRESSURE_BYTES) continue;
        try { client.res.write(data); }
        catch (_) { clients.delete(client); }
    }
}

function _getAutonomy() {
    try { return systemCore.modules.get('autonomy') || null; }
    catch (_) { return null; }
}

app.get('/api/autonomy/stream/:sessionId', (req, res) => {
    const sid = req.params.sessionId;
    if (!SESSION_ID_REGEX.test(sid)) {
        return res.status(400).json({ success: false, error: 'sessionId inválido' });
    }

    if (autonomyClients.size >= AUTONOMY_SSE_MAX_SESSIONS &&
        !autonomyClients.has(sid)) {
        return res.status(503).json({ success: false, error: 'Demasiadas sesiones SSE' });
    }

    if (!autonomyClients.has(sid)) autonomyClients.set(sid, new Set());
    if (autonomyClients.get(sid).size >= AUTONOMY_SSE_MAX_PER_SESSION) {
        return res.status(503).json({ success: false, error: 'Demasiados clientes en esta sesión' });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    try {
        res.write(`event: hello\ndata: ${JSON.stringify({
            ts: Date.now(),
            sessionId: sid,
            history: _getAutonomy()?.getSpokenHistory(sid) || [],
        })}\n\n`);
    } catch (_) {}

    const client = { res, connectedAt: Date.now(), ip: req.ip };
    autonomyClients.get(sid).add(client);
    console.log(`💭 Autonomy SSE cliente conectado (sesión: ${sid.slice(-8)}, total: ${autonomyClients.get(sid).size})`);

    const hb = setInterval(() => {
        try { res.write(`: heartbeat ${Date.now()}\n\n`); }
        catch (_) {
            clearInterval(hb);
            const set = autonomyClients.get(sid);
            if (set) set.delete(client);
        }
    }, 25000);
    if (hb.unref) hb.unref();

    req.on('close', () => {
        clearInterval(hb);
        const set = autonomyClients.get(sid);
        if (set) {
            set.delete(client);
            if (set.size === 0) autonomyClients.delete(sid);
        }
        console.log(`💭 Autonomy SSE cliente desconectado (sesión: ${sid.slice(-8)})`);
    });
});

app.get('/api/autonomy/state', (req, res) => {
    try {
        const aut = _getAutonomy();
        if (!aut) return res.status(503).json({ success: false, error: 'AutonomyModule no disponible' });
        res.json({ success: true, state: aut.getState(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/autonomy/sessions', (req, res) => {
    try {
        const aut = _getAutonomy();
        if (!aut) return res.status(503).json({ success: false, error: 'AutonomyModule no disponible' });
        res.json({
            success: true,
            sessions: aut.listSessions(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/autonomy/pending/:sessionId', (req, res) => {
    try {
        const aut = _getAutonomy();
        if (!aut) return res.status(503).json({ success: false, error: 'AutonomyModule no disponible' });

        const sid = req.params.sessionId;
        if (!SESSION_ID_REGEX.test(sid)) {
            return res.status(400).json({ success: false, error: 'sessionId inválido' });
        }

        res.json({
            success: true,
            sessionId: sid,
            pending: aut.getPendingThoughts(sid),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/autonomy/history/:sessionId', (req, res) => {
    try {
        const aut = _getAutonomy();
        if (!aut) return res.status(503).json({ success: false, error: 'AutonomyModule no disponible' });

        const sid = req.params.sessionId;
        if (!SESSION_ID_REGEX.test(sid)) {
            return res.status(400).json({ success: false, error: 'sessionId inválido' });
        }

        res.json({
            success: true,
            sessionId: sid,
            history: aut.getSpokenHistory(sid),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/autonomy/trigger/:sessionId', requireAdmin, async (req, res) => {
    try {
        const aut = _getAutonomy();
        if (!aut) return res.status(503).json({ success: false, error: 'AutonomyModule no disponible' });

        const sid = req.params.sessionId;
        if (!SESSION_ID_REGEX.test(sid)) {
            return res.status(400).json({ success: false, error: 'sessionId inválido' });
        }

        const pending = aut.getPendingThoughts(sid);
        if (pending.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'sin_pensamientos_pendientes',
                hint: 'El usuario debe enviar un mensaje con carga emocional o una pregunta abierta primero.',
            });
        }

        const sessions = aut._sessions;
        const state = sessions.get(sid);
        if (state) {
            state.lastSpokenAt = 0;
            state.lastUserMessageAt = Date.now() - (4 * 60 * 1000);
            state.lastSilenceSpokenCount = 0;
        }

        await aut._maybeSpeakForSession(sid, state, Date.now());

        res.json({
            success: true,
            sessionId: sid,
            spoken: aut.getSpokenHistory(sid).slice(-1)[0] || null,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

console.log('💭 AutonomyRoutes registradas (6 endpoints)');

// ============================================================
// ENDPOINTS DE PAR
// ============================================================

app.get('/api/peer/outbox', requirePeerToken, (req, res) => {
    try {
        const comm = systemCore.modules.get('communityProtocol');
        if (!comm) return res.status(503).json({ success: false, error: 'no disponible' });

        const since = Number(req.query.since || 0);
        const messages = (comm.outbox || [])
            .filter(m => m.at > since)
            .slice(-50)
            .map(m => m.toJSON());

        res.json({ success: true, messages, myId: comm.getState().myId });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/peer/inbox', requirePeerToken, (req, res) => {
    try {
        const comm = systemCore.modules.get('communityProtocol');
        if (!comm) return res.status(503).json({ success: false, error: 'no disponible' });

        const message = req.body;
        if (!message || !message.from || !message.type) {
            return res.status(400).json({ success: false, error: 'from y type requeridos' });
        }

        const received = comm.receiveMessage(message);
        res.json({ success: true, receivedId: received?.id });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/peer/signature', requirePeerToken, (req, res) => {
    try {
        const comm = systemCore.modules.get('communityProtocol');
        if (!comm) return res.status(503).json({ success: false, error: 'no disponible' });
        res.json({ success: true, signature: comm.getMySignature?.() || null });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// REGIONES
// ============================================================

function computeActivatedRegions(state, analysisType = 'general') {
    const modules = state?.modules || {};
    const out = {};
    for (const [regionName, cfg] of Object.entries(TUNING.regions)) {
        out[regionName] = computeRegion(regionName, cfg, modules);
    }
    for (const [regionName, cfg] of Object.entries(TUNING.regions)) {
        if (!cfg.boost) continue;
        const boost = cfg.boost[analysisType];
        if (typeof boost === 'number') out[regionName] = clamp01(out[regionName] + boost);
    }
    return out;
}

function computeRegion(name, cfg, modules) {
    let value = 0;
    let divisor = 1;
    for (const [moduleName, weights] of Object.entries(cfg.weights || {})) {
        const mod = modules[moduleName] || {};
        if (Array.isArray(weights)) {
            let sum = 0;
            for (const field of weights) sum += Number(mod[field]) || 0;
            value += sum;
            divisor = Math.max(divisor, cfg.weights.divisor || weights.length * 100);
        } else if (typeof weights === 'object') {
            const subDivisor = weights.divisor || 1;
            for (const [field, spec] of Object.entries(weights)) {
                if (field === 'divisor') continue;
                const raw = Number(mod[spec.field || field]) || 0;
                const scaled = raw / (spec.scale || 1);
                value += scaled;
            }
            divisor = Math.max(divisor, subDivisor);
        }
    }
    for (const w of Object.values(cfg.weights || {})) {
        if (w && typeof w === 'object' && w.divisor) divisor = w.divisor;
    }
    let result = value / Math.max(1, divisor);
    if (typeof cfg.base === 'number') result += cfg.base;
    return clamp01(result);
}

function intentToRegionType(intent) {
    return TUNING.intentToRegion[intent] || 'general';
}

// ============================================================
// INTEGRACIÓN CHAT → CEREBRO — FASE 1 (PRE-LLM)
// ============================================================

function _applyIntentSituation(analysis) {
    try {
        const sit = TUNING.intentToSituation[analysis.intent];
        if (sit && !systemCore.systemState.emergency) {
            systemCore.applySituation(sit.tipo, sit.intensidad);
        }
    } catch (err) {
        console.warn('⚠️ [integrate] _applyIntentSituation:', err.message);
    }
}

function _injectNeuralCurrentsFromIntent({ analysis }) {
    if (!systemCore.neuralArchitect) return;
    try {
        const intentCurrents = {
            'saludo': { cortex_l23: 1.5 },
            'pregunta_estado': { cortex_l23: 2.0, hippocampus_ca1: 1.5 },
            'expresion_alegria': { vta: 2.5, striatum: 2.0 },
            'expresion_tristeza': { brainstem_5ht: -1.5, cortex_l23: -0.8 },
            'expresion_ansiedad': { amygdala_ce: 2.5, brainstem_na: 2.0 },
            'expresion_ira': { amygdala_ce: 3.0, striatum: 1.5 },
            'peligro': { amygdala_ce: 4.0, brainstem_na: 3.5, interneurons_fs: 2.0 },
            'filosofia': { cortex_l23: 2.5, cortex_l5: 1.8 },
            'solicitud_ayuda': { cortex_l23: 2.0, amygdala_la: 1.5 },
        };
        const currents = intentCurrents[analysis.intent];
        if (currents) {
            const intensity = 0.6 + (analysis.intensity || 0.3) * 0.6;
            for (const [pop, current] of Object.entries(currents)) {
                systemCore.neuralArchitect._addCurrent(pop, current * intensity);
            }
        }
    } catch (err) {
        console.warn('⚠️ [integrate] _injectNeuralCurrentsFromIntent:', err.message);
    }
}

function _notifyInternalAIMessage({ userMessage, analysis }) {
    if (!internalAI) return;
    try {
        if (internalAI.onUserMessage) internalAI.onUserMessage(userMessage, analysis);
    } catch (err) {
        console.warn('⚠️ [integrate] internalAI.onUserMessage:', err.message);
    }
}

function _notifyInternalAIResponse({ generated, sessionId }) {
    if (!internalAI) return;
    try {
        if (internalAI.onBrainResponse) {
            internalAI.onBrainResponse(
                generated.text,
                generated.emotion,
                sessionId
            );
        }
    } catch (err) {
        console.warn('⚠️ [integrate] internalAI.onBrainResponse:', err.message);
    }
}

function _notifyConsciousness({ content, source, intensity = 0.5 }) {
    try {
        const consciousness = systemCore.modules.get('consciousness');
        if (consciousness?.offer && content) {
            consciousness.offer(
                String(content).substring(0, 100),
                Math.min(0.9, 0.5 + intensity * 0.4),
                source || 'dialogue'
            );
        }
    } catch (err) {
        console.warn('⚠️ [integrate] _notifyConsciousness:', err.message);
    }
}

function _notifySelfCoreEvent({ type, data }) {
    try {
        if (!selfCore) return;
        if (!selfCore.selfState.narrative.events) {
            selfCore.selfState.narrative.events = [];
        }
        selfCore.selfState.narrative.events.push({
            type,
            data,
            at: Date.now(),
        });
        if (selfCore.selfState.narrative.events.length > 500) {
            selfCore.selfState.narrative.events.shift();
        }
    } catch (_) {}
}

async function integrateUserMessageIntoBrain({ sessionId, userMessage, analysis, stateBefore }) {
    _applyIntentSituation(analysis);
    _injectNeuralCurrentsFromIntent({ analysis });
    _notifyInternalAIMessage({ userMessage, analysis });
    _notifyConsciousness({
        content: userMessage,
        source: 'user_message',
        intensity: analysis.intensity || 0.5,
    });
    _notifySelfCoreEvent({
        type: 'user_message',
        data: {
            intent: analysis.intent,
            sentiment: analysis.sentiment,
            intensity: analysis.intensity,
            length: userMessage.length,
        },
    });

    try {
        const sal = systemCore.modules.get('SAL');
        if (sal?.abstract) {
            await sal.abstract({
                type: 'user_input',
                content: userMessage,
                ref: `user_${Date.now()}`,
            });
        }
    } catch (_) {}

    try {
        const cwm = systemCore.modules.get('CWM');
        if (cwm?.observe) {
            cwm.observe('sentimiento_usuario', (analysis.sentiment + 1) / 2);
            cwm.observe('intensidad_usuario', analysis.intensity || 0.3);
            cwm.observe('longitud_mensaje', Math.min(1, userMessage.length / 500));
        }
    } catch (_) {}

    try {
        const cont = systemCore.modules.get('continuity');
        if (cont?.recordEvent) {
            cont.recordEvent('user_message', {
                intent: analysis.intent,
                sentiment: analysis.sentiment,
                length: userMessage.length,
            });
        }
    } catch (_) {}

    systemCore.dispatchEvent('user_message_integrated', {
        sessionId,
        rawText: userMessage,
        intent: analysis.intent,
        sentiment: analysis.sentiment,
        entities: Array.isArray(analysis.entities) ? analysis.entities : [],
        length: userMessage.length,
        at: Date.now(),
    });
}

// ============================================================
// INTEGRACIÓN CHAT → CEREBRO — FASE 2 (POST-LLM)
// ============================================================

async function _persistConversationMemory({ userMessage, analysis, generated }) {
    if (!systemCore.database?.isInitialized) return;
    try {
        const emocionAsociada = generated.emotion || 'neutral';
        const fuerza = Math.min(1, 0.55 + (analysis.intensity || 0.3) * 0.4);
        const importancia = Math.min(1,
            0.5 + (analysis.confidence || 0.5) * 0.3 + (analysis.intensity || 0.3) * 0.2);

        const userSnippet = userMessage.substring(0, 500);
        const brainSnippet = generated.text.substring(0, 500);

        await systemCore.database.saveMemory({
            contenido: `[${analysis.intent}] Usuario: ${userSnippet} || Cerebro: ${brainSnippet}`,
            tipo: 'interaccion',
            fuerza,
            importancia,
            emocion_asociada: emocionAsociada,
            consolidada: true,
            sim_time: systemCore.systemTime,
            timestamp: Date.now(),
        });
    } catch (err) {
        console.warn('⚠️ [integrate] _persistConversationMemory:', err.message);
    }
}

async function _persistThought({ generated, stateBefore }) {
    if (!systemCore.database?.isInitialized) return;
    if (!generated.text || generated.text.length === 0) return;
    try {
        await systemCore.database.saveThought({
            contenido: generated.text.substring(0, 1000),
            tipo: 'consciente',
            intensidad: generated.confidence ?? 0.5,
            emocion_asociada: generated.emotion,
            nivel_consciencia: stateBefore?.system?.consciousness ?? 0.5,
            sim_time: systemCore.systemTime,
            timestamp: Date.now(),
        });
    } catch (err) {
        console.warn('⚠️ [integrate] _persistThought:', err.message);
    }
}

function _learnDialogueSkill({ analysis, stateBefore }) {
    try {
        const skillName = `dialogo_${analysis.intent}`;
        systemCore.learn(skillName, {
            cognitive: stateBefore?.modules?.cognitive,
            biochemical: stateBefore?.modules?.biochemical,
            emotional: stateBefore?.modules?.emotional,
            metodo: 'conversacion',
        }, true);
    } catch (err) {
        console.warn('⚠️ [integrate] _learnDialogueSkill:', err.message);
    }
}

async function _persistSemanticConnections({ analysis, generated }) {
    if (!systemCore.database?.isInitialized) return;
    if (!generated.emotion) return;
    try {
        await systemCore.database.saveConnection(
            `intent_${analysis.intent}`,
            `emotion_${generated.emotion}`,
            0.5 + (analysis.confidence || 0.5) * 0.3
        );
        if (analysis.sentiment !== 0) {
            const pole = analysis.sentiment > 0 ? 'positivo' : 'negativo';
            await systemCore.database.saveConnection(
                `intent_${analysis.intent}`,
                `sentimiento_${pole}`,
                0.4 + Math.abs(analysis.sentiment) * 0.4
            );
        }
    } catch (err) {
        console.warn('⚠️ [integrate] _persistSemanticConnections:', err.message);
    }
}

async function _persistEntitySemantics({ analysis }) {
    if (!systemCore.database?.isInitialized) return;
    if (!Array.isArray(analysis.entities) || analysis.entities.length === 0) return;
    for (const ent of analysis.entities.slice(0, 5)) {
        try {
            await systemCore.database.db.run(
                `INSERT INTO memoria_semantica (concepto, significado, fuerza, contextos, ultima_actualizacion)
                 VALUES (?, ?, 0.4, 1, ?)
                 ON CONFLICT(concepto) DO UPDATE SET
                    fuerza = MIN(1.0, fuerza + 0.05),
                    contextos = contextos + 1,
                    ultima_actualizacion = ?`,
                [ent, `Mencionado en conversación: ${analysis.intent}`, Date.now(), Date.now()]
            );
        } catch (_) {}
    }
}

async function integrateBrainResponseIntoBrain({
    sessionId, userMessage, analysis, generated, stateBefore,
    deliberation, plan,
}) {
    await _persistConversationMemory({ userMessage, analysis, generated });
    await _persistThought({ generated, stateBefore });
    _learnDialogueSkill({ analysis, stateBefore });
    await _persistSemanticConnections({ analysis, generated });
    await _persistEntitySemantics({ analysis });

    _notifyInternalAIResponse({ generated, sessionId });
    _notifyConsciousness({
        content: generated.text,
        source: 'brain_response',
        intensity: generated.confidence ?? 0.5,
    });
    _notifySelfCoreEvent({
        type: 'chat_interaction',
        data: {
            intent: analysis.intent,
            sentiment: analysis.sentiment,
            messageLength: userMessage.length,
            responseLength: generated.text.length,
            emotion: generated.emotion,
        },
    });

    await _feedReasoningLayer({ userMessage, analysis, generated });

    if (deliberation) {
        _recordDeliberationInTrace({ analysis, deliberation });
    }

    try {
        if (stateProjector?.project) {
            stateProjector.project();
        }
    } catch (err) {
        if (process.env.VERBOSE_LOGS === 'true') {
            console.warn('⚠️ StateProjector projection:', err.message);
        }
    }

    systemCore.dispatchEvent('brain_response_integrated', {
        sessionId,
        intent: analysis.intent,
        responseLength: generated.text.length,
        at: Date.now(),
    });
}

// ============================================================
// RUTAS BÁSICAS
// ============================================================

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'cerebro.html'));
});

app.get('/cerebro', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'cerebro.html'));
});

app.get('/yo', (req, res) => {
    res.redirect(301, '/cerebro#yo');
});

app.get('/admin', (req, res) => {
    res.redirect(301, '/cerebro#admin');
});

app.get('/observar', (req, res) => {
    res.redirect(301, '/cerebro#stream');
});

// ============================================================
// ESTADO COMPLETO DEL SISTEMA
// ============================================================

app.get('/api/state', async (req, res) => {
    try {
        const stateTimeout = tuning('chat.stateTimeoutMs', 8000);
        const state = await withTimeout(systemCore.getState(), stateTimeout, 'getState');
        const metrics = await systemCore.getMetrics();
        const regions = computeActivatedRegions(state, 'general');
        res.json({
            success: true,
            state,
            metrics,
            regions,
            internalAI: internalAI?.getState?.() || null,
            neural: systemCore.getNeuralStats(),
            initiative: systemCore.modules.get('initiative')?.getState?.() || null,
            selfCore: selfCore?.getState?.() || null,
            stakes: systemCore.modules.get('stakes')?.getState?.() || null,
            continuity: systemCore.modules.get('continuity')?.getState?.() || null,
            coreValues: systemCore.modules.get('coreValues')?.getState?.() || null,
            finitude: systemCore.modules.get('finitude')?.getState?.() || null,
            bodySchema: systemCore.modules.get('bodySchema')?.getState?.() || null,
            identityInference: systemCore.modules.get('identityInference')?.getState?.() || null,
            actionLedger: systemCore.modules.get('actionLedger')?.getState?.() || null,
            refusalSystem: systemCore.modules.get('refusalSystem')?.getState?.() || null,
            selfOpacity: systemCore.modules.get('selfOpacity')?.getState?.() || null,
            otherModel: systemCore.modules.get('otherModel')?.getState?.() || null,
            memoryRevision: systemCore.modules.get('memoryRevision')?.getState?.() || null,
            subjectiveTime: systemCore.modules.get('subjectiveTime')?.getState?.() || null,
            metabolism: systemCore.modules.get('metabolism')?.getState?.() || null,
            coherencePressure: systemCore.modules.get('coherencePressure')?.getState?.() || null,
            sacrificeEconomy: systemCore.modules.get('sacrificeEconomy')?.getState?.() || null,
            architecturalMutator: systemCore.modules.get('architecturalMutator')?.getState?.() || null,
            regretSystem: systemCore.modules.get('regretSystem')?.getState?.() || null,
            playSystem: systemCore.modules.get('playSystem')?.getState?.() || null,
            ritualSystem: systemCore.modules.get('ritualSystem')?.getState?.() || null,
            recognitionSystem: systemCore.modules.get('recognitionSystem')?.getState?.() || null,
            communityProtocol: systemCore.modules.get('communityProtocol')?.getState?.() || null,
            communityBridge: systemCore.modules.get('communityBridge')?.getState?.() || null,
            yoPersistence: systemCore.modules.get('yoPersistence')?.getState?.() || null,
            internalVoice: systemCore.modules.get('internalVoice')?.getState?.() || null,

            locationAwareness: systemCore.modules.get('locationAwareness')?.getState?.() || null,
            locationCuriosity: systemCore.modules.get('locationCuriosity')?.getState?.() || null,

            blackboardObserver: blackboardObserver?.getState?.() || null,

            userReasoner: systemCore.modules.get('userReasoner')?.getState?.() || null,

            // [V7.4.12] AUTONOMY
            autonomy: systemCore.modules.get('autonomy')?.getState?.() || null,

            SAL: systemCore.modules.get('SAL')?.getState?.() || null,
            WM2: systemCore.modules.get('WM2')?.getState?.() || null,
            CWM: systemCore.modules.get('CWM')?.getState?.() || null,
            HP: systemCore.modules.get('HP')?.getState?.() || null,
            VC: systemCore.modules.get('VC')?.getState?.() || null,
            AR: systemCore.modules.get('AR')?.getState?.() || null,
            ML: systemCore.modules.get('ML')?.getState?.() || null,
            reasoning: reasoningCoordinator.getState(),
            blackboard: blackboard.getState(),
            reasoningTrace: reasoningTrace.getState(),
            eventBus: eventBus.getState(),

            stateProjector: stateProjector?.getState?.() || null,
            coherenceArbiter: coherenceArbiter?.getState?.() || null,
            thoughtPipeline: thoughtPipeline?.getState?.() || null,

            training: trainingCorpus?.getStats?.() || null,
            styleMiner: styleMiner?.getStats?.() || null,

            timestamp: Date.now(),
        });
    } catch (error) {
        console.error('❌ /api/state:', error.message);
        errorResponse(res, error);
    }
});

app.get('/api/metrics', async (req, res) => {
    try {
        const metrics = await systemCore.getMetrics();
        res.json({ success: true, metrics });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/health', async (req, res) => {
    try {
        const consciousness = systemCore.modules.get('consciousness');
        const consciousnessState = consciousness?.getState?.() || null;
        const neuralState = systemCore.getNeuralStats();

        const proj = stateProjector?.project?.();
        const arb = coherenceArbiter?.getState?.() || null;

        let healthStatus = systemCore.computeHealthStatus();
        const pendingPersists = typeof systemCore._pendingPersistCount === 'function'
            ? systemCore._pendingPersistCount()
            : 0;

        if (healthStatus === 'operational' && pendingPersists > 1000) {
            healthStatus = 'degraded';
        }

        const memoryFootprint = collectMemoryFootprint();

        res.json({
            success: true,
            status: healthStatus,
            stability: systemCore.systemState.stability || 0,
            consciousness: systemCore.systemState.consciousnessLevel || 0,
            cycles: systemCore.cycleCount || 0,
            slowCycles: systemCore.slowCycleCount || 0,
            simTime: systemCore.systemTime || 0,
            modules: Array.from(systemCore.modules.keys()),
            database: systemCore.database?.isInitialized || false,
            environment: NODE_ENV,
            conversation: conversationManager.getStats(),
            llm: responseGenerator.llm.isConfigured() ? responseGenerator.llm.provider : null,
            llmCloud: responseGenerator.llm.isCloud || false,
            llmCircuit: responseGenerator.llm.getCircuitState?.() || null,
            internalAI: internalAI ? {
                cycles: internalAI.cycles,
                attention: internalAI.attention,
                kg: internalAI.kg.stats(),
                kgKinds: internalAI.kg.getKindDistribution(),
                lastSurprise: +internalAI.lastSurprise.toFixed(4),
                lastRPE: +internalAI.lastRPE.toFixed(4),
            } : null,
            neural: neuralState,
            initiative: systemCore.modules.get('initiative')?.getState?.() || null,
            selfCore: selfCore?.getState?.() || null,
            internalVoice: systemCore.modules.get('internalVoice')?.getState?.() || null,

            training: trainingCorpus?.getStats?.() || null,
            styleMiner: styleMiner?.getStats?.() || null,

            locationAwareness: systemCore.modules.get('locationAwareness')?.getState?.() || null,
            locationCuriosity: systemCore.modules.get('locationCuriosity')?.getState?.() || null,

            userReasoner: systemCore.modules.get('userReasoner')?.getState?.() || null,

            // ============================================================
            // [V7.4.12] AUTONOMY MODULE (top-level)
            // ============================================================
            autonomy: systemCore.modules.get('autonomy')?.getState?.() || null,

            coherence: {
                global: proj?.coherence?.global ?? null,
                interpretation: proj?.coherence?.interpretation ?? null,
                byLayer: proj?.coherence ? {
                    identity: proj.coherence.identity,
                    emotion: proj.coherence.emotion,
                    motivation: proj.coherence.motivation,
                    values: proj.coherence.values,
                    beliefs: proj.coherence.beliefs,
                    memory: proj.coherence.memory,
                } : null,
                contradictionsCount: (proj?.contradictions || []).length,
                recentContradictions: (proj?.contradictions || []).slice(-3),
                arbiter: arb ? {
                    totalViolations: arb.totalViolations,
                    recentViolations: arb.recentViolations,
                    byType: arb.byType,
                } : null,
            },

            reasoning: reasoningCoordinator.getState(),
            SAL: systemCore.modules.get('SAL')?.getState?.() || null,
            WM2: systemCore.modules.get('WM2')?.getState?.() || null,
            CWM: systemCore.modules.get('CWM')?.getState?.() || null,
            HP: systemCore.modules.get('HP')?.getState?.() || null,
            VC: systemCore.modules.get('VC')?.getState?.() || null,
            AR: systemCore.modules.get('AR')?.getState?.() || null,
            ML: systemCore.modules.get('ML')?.getState?.() || null,
            blackboard: blackboard.getState(),
            reasoningTrace: reasoningTrace.getState(),
            eventBus: eventBus.getState(),

            thoughtPipeline: thoughtPipeline?.getState?.() || null,

            adaptiveTuning: ADAPTIVE_TUNING.getOverrides().length,
            initiativeClients: initiativeClients.size,
            yoClients: yoClients.size,
            systemYo: {
                stakesPressure: systemCore.modules.get('stakes')?.getGlobalPressure?.() || 0,
                identityConfidence: systemCore.modules.get('identityInference')?.getState?.()?.confidence || 0,
                activeRefusals: systemCore.modules.get('refusalSystem')?.getState?.()?.activeCount || 0,
                signedEntries: systemCore.modules.get('actionLedger')?.getState?.()?.signedEntries || 0,
                bodyPosture: systemCore.modules.get('bodySchema')?.getState?.()?.posture || 'neutral',
                deathAwareness: systemCore.modules.get('finitude')?.getState?.()?.deathAwareness || 0,
                selfAccuracy: systemCore.modules.get('selfOpacity')?.getState?.()?.globalAccuracy || 0,
                budget: systemCore.modules.get('metabolism')?.getState?.()?.budget || 0,
                coherencePressure: systemCore.modules.get('coherencePressure')?.getState?.()?.pressureLevel || 0,
                activeRegrets: systemCore.modules.get('regretSystem')?.getState?.()?.activeRegrets || 0,
                playfulness: systemCore.modules.get('playSystem')?.getState?.()?.playfulness || 0,
                ritualsEstablished: systemCore.modules.get('ritualSystem')?.getState?.()?.establishedCount || 0,
                daysLived: systemCore.modules.get('continuity')?.getState?.()?.daysLived || 0,
                peersRecognized: systemCore.modules.get('recognitionSystem')?.getState?.()?.recognizedCount || 0,
                voiceBudgetRemaining: systemCore.modules.get('internalVoice')?.getBudgetState?.()?.remainingThisHour || 0,
                symbolsCount: systemCore.modules.get('SAL')?.getState?.()?.symbolsCount || 0,
                rulesCount: systemCore.modules.get('SAL')?.getState?.()?.rulesCount || 0,
                causalEdgesCount: systemCore.modules.get('CWM')?.getState?.()?.edgesCount || 0,
                activePlans: systemCore.modules.get('HP')?.getState?.()?.activePlansCount || 0,
                verificationsTotal: systemCore.modules.get('VC')?.getState?.()?.totalVerifications || 0,
                analogiesFound: systemCore.modules.get('AR')?.getState?.()?.metrics?.analogiesFound || 0,
                deliberationsTotal: reasoningCoordinator.metrics.totalDeliberations || 0,
                yoMotorActions: systemCore.yoMotor?.getState?.()?.metrics?.actionsDispatched || 0,
                planExecutorRuns: systemCore.planExecutor?.getState?.()?.metrics?.totalExecutions || 0,
                thoughtsComposed: thoughtPipeline?.getState?.()?.composer?.thoughtsComposed || 0,
                thoughtsViaLLM: thoughtPipeline?.getState?.()?.composer?.thoughtsViaLLM || 0,
                locationConsents: systemCore.modules.get('locationAwareness')?.getState?.()?.consentsCount || 0,
                locationInsightsShared: systemCore.modules.get('locationCuriosity')?.getState?.()?.metrics?.insightsShared || 0,
                blackboardSessions: blackboardObserver?.getState?.()?.sessionsKept || 0,
                blackboardInsights: blackboardObserver?.getState?.()?.learnedInsightsCount || 0,
                blackboardOutcomesLinked: blackboardObserver?.getState?.()?.metrics?.outcomesLinked || 0,
                userReasonerSessions: systemCore.modules.get('userReasoner')?.getState?.()?.sessionsCount || 0,
                userReasonerMessages: systemCore.modules.get('userReasoner')?.getState?.()?.metrics?.messagesIngested || 0,
                userReasonerPropositions: systemCore.modules.get('userReasoner')?.getState?.()?.metrics?.propositionsExtracted || 0,
                userReasonerErrors: systemCore.modules.get('userReasoner')?.getState?.()?.metrics?.errors || 0,
                // [V7.4.12] AUTONOMY
                autonomySpoken: systemCore.modules.get('autonomy')?.getState?.()?.metrics?.speakSuccess || 0,
                autonomyPendingThoughts: systemCore.modules.get('autonomy')?.getState?.()?.totalPendingThoughts || 0,
            },
            flushMetrics: {
                starts: systemCore._flushStartCount,
                skips: systemCore._flushSkipCount,
                isFlushing: systemCore._isFlushing,
                pendingPersists,
                persistModulesWithOps: systemCore._pendingPersists?.size || 0,
            },
            pendingPersists,
            memoryFootprint,
            limits: {
                maxMessageLength: tuning('chat.maxMessageLength', 50000),
                maxResponseChars: tuning('chat.maxResponseChars', 50000),
            },
            life: {
                bootId: BOOT_ID,
                uptimeSec: +((Date.now() - BOOT_AT) / 1000).toFixed(1),
                totalLaunches: _bootTracker.launches.length,
                totalCrashes: _bootTracker.crashes.length,
                restartRisk: (() => {
                    const recent = _bootTracker.crashes.filter(c => Date.now() - c.at < 3600000);
                    const high = Number(process.env.RESTART_RISK_HIGH_THRESHOLD) || 3;
                    const med = Number(process.env.RESTART_RISK_MEDIUM_THRESHOLD) || 1;
                    return recent.length >= high ? 'high' : recent.length >= med ? 'medium' : 'low';
                })(),
                countersRestoredAt: systemCore._countersRestoredAt || null,
                countersRestoredFrom: systemCore._countersRestoredFrom || null,
                neuralScale: process.env.NEURAL_SCALE || 'medium',
            },
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/circuit', (req, res) => {
    try {
        const circuit = responseGenerator.llm.getCircuitState?.();
        if (!circuit) {
            return res.status(503).json({ success: false, error: 'Circuit breaker no disponible' });
        }
        res.json({ success: true, circuit, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/think', expensiveLimiter, async (req, res) => {
    try {
        const v = validateBody(req.body, {
            options: { type: 'array', required: true, maxItems: 50 },
            context: { type: 'object', required: false },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const { options, context } = v.value;
        if (options.length === 0) {
            return res.status(400).json({ success: false, error: 'Se requieren opciones para pensar' });
        }
        const result = await withTimeout(systemCore.think(options, context), 10000, 'think');
        res.json({ success: true, ...result });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/remember', expensiveLimiter, async (req, res) => {
    try {
        const v = validateBody(req.body, {
            query: { type: 'string', required: true, minLength: 1, maxLength: tuning('limits.maxQueryLength', 50000) },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const result = await systemCore.remember(v.value.query);
        res.json({ success: true, ...result });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/learn', expensiveLimiter, async (req, res) => {
    try {
        const v = validateBody(req.body, {
            skill: { type: 'string', required: true, minLength: 1, maxLength: 200 },
            context: { type: 'object', required: false },
            success: { type: 'boolean', required: false, default: true },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const { skill, context, success } = v.value;
        const result = await systemCore.learn(skill, context, success);
        res.json({ success: true, ...result });
    } catch (error) { errorResponse(res, error); }
});

const VALID_SITUATIONS = new Set([
    'oxigeno_alto', 'oxigeno_bajo', 'toxinas', 'limpiar_toxinas',
    'temperatura_alta', 'temperatura_baja',
    'amenaza', 'recompensa', 'actividad_alta', 'reposo',
    'interaccion_social', 'alegria', 'tristeza', 'miedo', 'ira',
    'confianza', 'sorpresa', 'estres_alto', 'recuperacion',
    'aprendizaje_intenso', 'insight', 'descanso',
    'lesion', 'entrenamiento', 'logro', 'fracaso', 'desafio',
    'inspiracion', 'tormenta', 'desastre', 'amanecer', 'anochecer',
    'fatiga', 'nostalgia',
]);

app.post('/api/situation', async (req, res) => {
    try {
        const v = validateBody(req.body, {
            type: { type: 'string', required: true },
            intensity: { type: 'number', required: false, min: 0, max: 5 },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const { type, intensity } = v.value;
        if (!VALID_SITUATIONS.has(type)) {
            return res.status(400).json({ success: false, error: `Situación desconocida: ${type}` });
        }
        const defaultIntensity = tuning('situations.defaultIntensity', 1.0);
        const result = systemCore.applySituation(type, intensity ?? defaultIntensity);
        res.json({ success: true, ...result, type });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// CHAT
// ============================================================


// ============================================================
// POST /api/conversation/record — graba un mensaje SIN llamar al LLM
// ============================================================
app.post('/api/conversation/record', chatLimiter, async (req, res) => {
    try {
        const v = validateBody(req.body, {
            message: { type: 'string', required: true, minLength: 1, maxLength: 50000 },
            role: { type: 'string', required: false },
            speakerId: { type: 'string', required: false },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });
        const sessionId = getSessionId(req);
        const message = v.value.message.trim();
        if (!message) return res.status(400).json({ success: false, error: 'Mensaje vacío' });
        const role = v.value.role === 'user' ? 'user' : 'assistant';
        await systemCore.database.saveConversationBatch([{
            sessionId,
            timestamp: Date.now(),
            simTime: 0,
            role,
            content: message,
            intent: 'dialogue',
            emotion: null,
            sentiment: 0,
            confidence: 0,
            metadata: JSON.stringify({ speakerId: v.value.speakerId || null, source: 'world_record' }),
        }]);
        res.json({ success: true, sessionId, recorded: true });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/chat', chatLimiter, async (req, res) => {
    try {
        const maxMsgLen = tuning('chat.maxMessageLength', 50000);

        const v = validateBody(req.body, {
            message: { type: 'string', required: true, minLength: 1, maxLength: maxMsgLen },
            images: { type: 'array', required: false, maxItems: 8 },
            locationContext: { type: 'object', required: false },
            // [FIX] Aceptar system prompt y contexto de persona desde el gateway
            system: { type: 'string', required: false },
            personaContext: { type: 'object', required: false },
            temperature: { type: 'number', required: false, min: 0, max: 2 },
            model: { type: 'string', required: false },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const sessionId = getSessionId(req);

        const rawImages = Array.isArray(v.value.images) ? v.value.images : [];
        const images = rawImages
            .filter(img => typeof img === 'string' && img.trim().length > 0)
            .slice(0, 8);

        let locationContext = null;
        {
            const raw = v.value.locationContext;
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
                const lat = Number(raw.lat);
                const lng = Number(raw.lng);
                if (Number.isFinite(lat) && Number.isFinite(lng)
                    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
                    const s = (x, max) => typeof x === 'string'
                        ? x.substring(0, max).trim() || null
                        : null;
                    const num = (x, min, max) => {
                        const n = Number(x);
                        return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : null;
                    };
                    locationContext = {
                        lat, lng,
                        place: s(raw.place, 200),
                        placeName: s(raw.placeName, 200),
                        address: s(raw.address, 200),
                        city: s(raw.city, 100),
                        region: s(raw.region, 100),
                        country: s(raw.country, 100),
                        countryCode: s(raw.countryCode, 5),
                        timezone: s(raw.timezone, 50),
                        ageMinutes: num(raw.ageMinutes, 0, 1440),
                        summary: s(raw.summary, 300),
                    };
                }
            }
        }

        if (!locationContext) {
            const locationAwareness = systemCore.modules.get('locationAwareness');
            if (locationAwareness && typeof locationAwareness.getContextSummary === 'function') {
                const internalLoc = locationAwareness.getContextSummary(sessionId);
                if (internalLoc) {
                    locationContext = internalLoc;
                }
            }
        }

        const trimmedMessage = v.value.message.trim();
        if (trimmedMessage.length === 0 && images.length === 0) {
            return res.status(400).json({ success: false, error: 'Mensaje vacío' });
        }

        if (trimmedMessage.length > 10000) {
            console.log(`📨 Mensaje largo: ${trimmedMessage.length} chars (session: ${sessionId.slice(-12)})`);
        }
        if (images.length > 0) {
            const totalB64Bytes = images.reduce((s, img) => s + img.length, 0);
            console.log(
                `🖼️ Mensaje con ${images.length} imagen(es) · ` +
                `~${(totalB64Bytes / 1024).toFixed(0)}KB base64 ` +
                `(session: ${sessionId.slice(-12)})`
            );
        }

        if (locationContext) {
            const where = locationContext.address 
                || locationContext.city
                || locationContext.place
                || `${locationContext.lat.toFixed(3)},${locationContext.lng.toFixed(3)}`;
            console.log(
                `🛰️ Chat con contexto de ubicación: ${where}` +
                (locationContext.country ? `, ${locationContext.country}` : '') +
                (locationContext.ageMinutes != null ? ` (hace ${locationContext.ageMinutes}min)` : '') +
                ` (session: ${sessionId.slice(-12)})`
            );
        }

        const initiativeMod = systemCore.modules.get('initiative');
        if (initiativeMod?.onUserMessage) initiativeMod.onUserMessage();

        const consciousness = systemCore.modules.get('consciousness');
        if (consciousness?.onUserInput) consciousness.onUserInput();

        if (selfCore) {
            try {
                if (!selfCore.selfState.narrative.events) selfCore.selfState.narrative.events = [];
                selfCore.selfState.narrative.events.push({
                    type: 'user_message',
                    data: { length: trimmedMessage.length, at: Date.now(), images: images.length, has_location: !!locationContext },
                    at: Date.now(),
                });
            } catch (_) {}
        }

        const analysis = IntentClassifier.classify(trimmedMessage);

        analysis.sessionId = sessionId;
        analysis.context = { ...(analysis.context || {}), sessionId };

        const context = conversationManager.getContext(sessionId);
        const isRepeating = conversationManager.detectRepetition(sessionId, analysis.intent);

        const otherModel = systemCore.modules.get('otherModel');
        if (otherModel) {
            try {
                otherModel.observe(sessionId, {
                    intent: analysis.intent,
                    sentiment: analysis.sentiment,
                    entities: analysis.entities,
                    messageLength: trimmedMessage.length,
                });
            } catch (_) {}
        }

        const continuity = systemCore.modules.get('continuity');
        if (continuity) {
            try {
                continuity.recordRelationship(sessionId, {
                    sentiment: analysis.sentiment,
                    intent: analysis.intent,
                });
            } catch (_) {}
        }

        const stateBefore = await systemCore.getState();
        const emotional = stateBefore.modules?.emotional || {};
        const cognitive = stateBefore.modules?.cognitive || {};
        const personality = stateBefore.modules?.personality || {};
        const biochemical = stateBefore.modules?.biochemical || {};

        await _handleGroundTruthCorrection({
            userMessage: trimmedMessage,
            sessionId,
        });

        conversationManager.recordTurn(sessionId, {
            role: 'usuario',
            content: trimmedMessage,
            intent: analysis.intent,
            sentiment: analysis.sentiment,
            entities: analysis.entities,
        });

        await conversationManager.persistTurn(sessionId, {
            role: 'usuario',
            content: trimmedMessage,
            intent: analysis.intent,
            sentiment: analysis.sentiment,
            entities: analysis.entities,
        });

        try {
            await integrateUserMessageIntoBrain({
                sessionId,
                userMessage: trimmedMessage,
                analysis,
                stateBefore,
            });
        } catch (err) {
            console.warn('⚠️ integrateUserMessageIntoBrain falló:', err.message);
        }

        await _sleep(50);

        try {
            if (stateProjector?.project) {
                stateProjector.project();
            }
        } catch (_) {}

        const deliberation = await _deliberateChat({
            userMessage: trimmedMessage,
            analysis,
            stateBefore,
        });

        const plan = await _planForChatAdvice({
            userMessage: trimmedMessage,
            analysis,
            stateBefore,
        });

        let memoryContext = null;
        try {
            const memoryQuery = trimmedMessage.length > 500
                ? trimmedMessage.substring(0, 500)
                : trimmedMessage;
            if (memoryQuery.length > 0) {
                memoryContext = await systemCore.remember(memoryQuery);
            }
        } catch (_) {}

        const generated = await responseGenerator.generate({
            userMessage: trimmedMessage,
            images,
            locationContext,
            analysis,
            context,
            sessionId,
            emotionalState: emotional,
            cognitiveState: cognitive,
            personality,
            memoryContext,
            _deliberation: deliberation,
            _plan: plan,
        });

        const rationalizationId = deliberation?.traceId
            || plan?.id
            || generated.reasoningTraceId
            || null;

        conversationManager.recordTurn(sessionId, {
            role: 'cerebro',
            content: generated.text,
            intent: null,
            emotion: generated.emotion,
            sentiment: 0,
            entities: [],
            _rationalizationId: rationalizationId,
        });

        await conversationManager.persistTurn(sessionId, {
            role: 'cerebro',
            content: generated.text,
            emotion: generated.emotion,
            sentiment: 0,
            entities: [],
        });

        await integrateBrainResponseIntoBrain({
            sessionId,
            userMessage: trimmedMessage,
            analysis,
            generated,
            stateBefore,
            deliberation,
            plan,
        });

        if (initiativeMod?.onBrainResponse) initiativeMod.onBrainResponse();

        if (analysis.intent === 'despedida') {
            const ritual = systemCore.modules.get('ritualSystem');
            if (ritual) {
                try {
                    if (typeof ritual.observeAction === 'function') {
                        ritual.observeAction('despedida', sessionId);
                    }
                } catch (err) {
                    console.warn('⚠️ RitualSystem.observeAction falló:', err.message);
                }
            }
        }

        const regionAnalysisType = intentToRegionType(analysis.intent);
        const stateAfter = await systemCore.getState();
        const regions = computeActivatedRegions(stateAfter, regionAnalysisType);

        const visionActive = typeof responseGenerator.llm.hasVision === 'function'
            ? responseGenerator.llm.hasVision()
            : false;
        const imageProvider = visionActive ? 'vision' : 'text';

        res.json({
            success: true,
            message: generated.text,
            emotion: generated.emotion,
            emoji: generated.emoji,
            confidence: generated.confidence,
            reasoning: generated.reasoning,
            personality: personality.traits || {},
            internal_state: {
                energia: biochemical.energia ?? 0,
                cortisol: biochemical.cortisol ?? 0,
                dopamina: biochemical.dopamina ?? 0,
            },
            state: {
                consciousness: stateAfter.system?.consciousness ?? 0,
                stability: stateAfter.system?.stability ?? 0,
                performance: stateAfter.system?.performance ?? 0,
                simTime: stateAfter.system?.simTime ?? 0,
                arousal: stateAfter.system?.arousal ?? 0.5,
                dmnActive: stateAfter.system?.dmnActive ?? false,
                neuralHealth: stateAfter.system?.neuralHealth ?? 0,
                neuralMeanRate: stateAfter.system?.neuralMeanRate ?? 0,
            },
            activated_regions: regions,
            session_id: sessionId,
            analysis: {
                intent: analysis.intent,
                secondary_intents: analysis.secondaryIntents,
                confidence: analysis.confidence,
                sentiment: analysis.sentiment,
                intensity: analysis.intensity,
                negated: analysis.negated,
                question_type: analysis.questionType,
                entities: analysis.entities,
            },
            context: {
                turn_count: context.turnCount + 1,
                dominant_topic: context.dominantTopic,
                avg_sentiment: context.avgSentiment,
                is_repeating: isRepeating,
            },
            source: generated.source,
            context_used: generated.usedContext,
            learned: true,
            internalAI: internalAI ? {
                attention: internalAI.attention,
                surprise: +internalAI.lastSurprise.toFixed(4),
                rpe: +internalAI.lastRPE.toFixed(4),
                mood: internalAI.selfModel.currentChapter?.mood || 'neutral',
            } : null,
            neural: systemCore.getNeuralStats(),
            initiative: initiativeMod?.getState?.() || null,
            selfCore: selfCore?.getState?.() || null,
            reasoning: reasoningCoordinator.getState(),
            deliberation: deliberation ? {
                mode: deliberation.mode,
                confidence: deliberation.confidence,
                rationale: deliberation.rationale,
                traceId: deliberation.traceId,
                durationMs: deliberation.durationMs,
            } : null,
            plan: plan ? {
                id: plan.id,
                stepsCount: plan.steps?.length || 0,
                confidence: plan.confidence,
                source: plan.source,
            } : null,
            coherence: stateProjector?.project?.()?.coherence?.global ?? null,
            rationalizationId,
            input_length: trimmedMessage.length,
            input_images: images.length,
            image_provider: imageProvider,

            input_location: !!locationContext,
            location_used: generated.locationUsed === true,

            hadUserSessionContext: generated.hadUserSessionContext === true,
        });
    } catch (error) {
        console.error('❌ /api/chat:', error);
        errorResponse(res, error);
    }
});

// ============================================================
// ENDPOINTS DE SESIÓN
// ============================================================

app.post('/api/session', (req, res) => {
    try {
        const requestedId = req.body?.sessionId;
        let sessionId;

        if (typeof requestedId === 'string' && SESSION_ID_REGEX.test(requestedId)) {
            sessionId = requestedId;
        } else {
            sessionId = 'sess_' + Date.now().toString(36) + '_' +
                        Math.random().toString(36).slice(2, 10);
        }

        conversationManager.getSession(sessionId);

        res.json({
            success: true,
            sessionId,
            createdAt: Date.now(),
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/session/list', async (req, res) => {
    try {
        const limit = safeInt(req.query.limit, 20, 1, 100);
        if (!systemCore.database?.isInitialized) {
            return res.json({ success: true, sessions: [], count: 0 });
        }

        const dbSessions = await systemCore.database.getRecentConversations(limit);

        const enriched = dbSessions.map(s => {
            const inMemory = conversationManager.sessions.get(s.session_id);
            return {
                sessionId: s.session_id,
                createdAt: s.first_ts,
                lastActivityAt: s.last_ts,
                turnCount: s.turns,
                avgSentiment: typeof s.avg_sentiment === 'number'
                    ? +s.avg_sentiment.toFixed(3)
                    : 0,
                inMemory: !!inMemory,
            };
        });

        res.json({ success: true, sessions: enriched, count: enriched.length });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/session/:id', async (req, res) => {
    try {
        const sessionId = req.params.id;
        if (!sessionId || !/^[a-zA-Z0-9_-]{1,64}$/.test(sessionId)) {
            return res.status(400).json({ success: false, error: 'sessionId inválido' });
        }

        const limit = safeInt(req.query.limit, 500, 1, 2000);

        let session = conversationManager.sessions.get(sessionId);
        if (!session) {
            const loaded = await conversationManager.loadSessionFromDb(sessionId);
            if (!loaded) {
                return res.status(404).json({
                    success: false,
                    error: 'Sesión no encontrada',
                    sessionId,
                });
            }
        }

        let turns = conversationManager.getFullHistory(sessionId).slice(-limit);

        if (turns.length === 0 && systemCore.database?.isInitialized) {
            try {
                const dbTurns = await systemCore.database.getConversationHistory(sessionId, limit);
                turns = dbTurns.reverse().map(t => ({
                    role: t.rol,
                    content: t.contenido,
                    intent: t.intent,
                    emotion: t.emocion,
                    sentiment: t.sentimiento,
                    timestamp: t.timestamp,
                    simTime: t.sim_time,
                }));
            } catch (_) {}
        }

        const info = conversationManager.getSessionInfo(sessionId);

        res.json({
            success: true,
            sessionId,
            info,
            turns,
            count: turns.length,
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/session/:id/info', async (req, res) => {
    try {
        const sessionId = req.params.id;
        if (!sessionId || !/^[a-zA-Z0-9_-]{1,64}$/.test(sessionId)) {
            return res.status(400).json({ success: false, error: 'sessionId inválido' });
        }

        if (!conversationManager.sessions.has(sessionId)) {
            await conversationManager.loadSessionFromDb(sessionId);
        }

        const info = conversationManager.getSessionInfo(sessionId);
        if (!info || !info.exists) {
            return res.status(404).json({ success: false, error: 'Sesión no encontrada' });
        }

        res.json({ success: true, info });
    } catch (error) {
        errorResponse(res, error);
    }
});

app.delete('/api/session/:id', async (req, res) => {
    try {
        const sessionId = req.params.id;
        if (!sessionId || !/^[a-zA-Z0-9_-]{1,64}$/.test(sessionId)) {
            return res.status(400).json({ success: false, error: 'sessionId inválido' });
        }

        const existed = conversationManager.resetSession(sessionId);

        if (systemCore.database?.isInitialized) {
            try {
                await systemCore.database.deleteConversationSession(sessionId);
            } catch (_) {}
        }

        res.json({
            success: true,
            sessionId,
            deleted: existed,
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

// ============================================================
// CONVERSACIÓN
// ============================================================

app.get('/api/conversation/history', async (req, res) => {
    try {
        const sessionId = getSessionId(req);
        const defaultLimit = tuning('limits.defaultHistoryLimit', 200);
        const maxHistory = tuning('limits.maxConversationHistory', 500);
        const limit = safeInt(req.query.limit, defaultLimit, 1, maxHistory);
        let turns = conversationManager.getFullHistory(sessionId).slice(-limit);

        if (turns.length < limit && systemCore.database?.isInitialized) {
            try {
                const dbTurns = await systemCore.database.getConversationHistory(sessionId, limit);
                const mapped = dbTurns.reverse().map(t => ({
                    role: t.rol,
                    content: t.contenido,
                    intent: t.intent,
                    emotion: t.emocion,
                    sentiment: t.sentimiento,
                    timestamp: t.timestamp,
                    simTime: t.sim_time,
                }));
                if (mapped.length > turns.length) turns = mapped;
            } catch (_) {}
        }
        res.json({ success: true, session_id: sessionId, turns, count: turns.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/conversation/topics', async (req, res) => {
    try {
        const sessionId = getSessionId(req);
        const topics = conversationManager.getTopTopics(sessionId, 15);
        res.json({ success: true, session_id: sessionId, topics });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/conversation/reset', async (req, res) => {
    try {
        const sessionId = getSessionId(req);
        const existed = conversationManager.resetSession(sessionId);
        if (systemCore.database?.isInitialized) {
            try { await systemCore.database.deleteConversationSession(sessionId); } catch (_) {}
        }
        res.json({
            success: true,
            session_id: sessionId,
            message: existed ? 'Sesión reiniciada' : 'No había sesión activa',
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/conversation/stats', async (req, res) => {
    try {
        const stats = conversationManager.getStats();
        const sessionId = getSessionId(req);
        const session = conversationManager.getSession(sessionId);
        res.json({
            success: true,
            global: stats,
            current_session: {
                session_id: sessionId,
                turn_count: session.turnCount,
                topics_count: session.topics.size,
                sentiment_trend: session.sentimentTrend.slice(-10),
            },
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/conversation/sessions', requireAdmin, async (req, res) => {
    try {
        const sessions = [];
        for (const [id, s] of conversationManager.sessions) {
            sessions.push({
                session_id: id,
                turn_count: s.turnCount,
                created_at: s.createdAt,
                last_activity_at: s.lastActivityAt,
                topics_count: s.topics.size,
            });
        }
        sessions.sort((a, b) => b.last_activity_at - a.last_activity_at);
        res.json({ success: true, sessions, count: sessions.length });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// IA INTERNA
// ============================================================

app.get('/api/internal-ai/state', (req, res) => {
    try {
        if (!internalAI) return res.status(503).json({ success: false, error: 'IA interna no disponible' });
        res.json({ success: true, state: internalAI.getState(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/internal-ai/self', (req, res) => {
    try {
        if (!internalAI) return res.status(503).json({ success: false, error: 'IA interna no disponible' });
        res.json({
            success: true,
            self: internalAI.selfModel.getState(),
            recentMonologue: internalAI.monologue.getRecent(20),
            insights: internalAI.metaCognition.getRecent(10),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/internal-ai/monologue', (req, res) => {
    try {
        if (!internalAI) return res.status(503).json({ success: false, error: 'IA interna no disponible' });
        const limit = safeInt(req.query.limit, 30, 1, 100);
        res.json({
            success: true,
            recent: internalAI.monologue.getRecent(limit),
            stats: internalAI.monologue.getStats(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/internal-ai/kg', (req, res) => {
    try {
        if (!internalAI) return res.status(503).json({ success: false, error: 'IA interna no disponible' });
        const limit = safeInt(req.query.limit, 50, 1, 500);
        const nodes = Array.from(internalAI.kg.nodes.values())
            .sort((a, b) => b.weight - a.weight)
            .slice(0, limit);
        const edges = Array.from(internalAI.kg.edges.values())
            .sort((a, b) => b.weight - a.weight)
            .slice(0, limit);
        res.json({
            success: true,
            nodes,
            edges,
            stats: internalAI.kg.stats(),
            kinds: internalAI.kg.getKindDistribution(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/internal-ai/reason', expensiveLimiter, (req, res) => {
    try {
        if (!internalAI) return res.status(503).json({ success: false, error: 'IA interna no disponible' });

        const v = validateBody(req.body, {
            query: { type: 'string', required: true, minLength: 1, maxLength: 500 },
            context: { type: 'object', required: false },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const { query, context } = v.value;
        const state = systemCore.getState();
        const fullContext = {
            emotional: state.modules?.emotional,
            cognitive: state.modules?.cognitive,
            biochemical: state.modules?.biochemical,
            ...(context || {}),
        };
        const result = internalAI.reason(query, fullContext);
        res.json({ success: true, query, result, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/internal-ai/values', (req, res) => {
    try {
        if (!internalAI) return res.status(503).json({ success: false, error: 'IA interna no disponible' });
        res.json({
            success: true,
            value: internalAI.valueFunction.getStats(),
            recentRPE: internalAI.valueFunction.recent.slice(-20),
            totalRPE: internalAI.totalRPE,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/internal-ai/export', requireAdmin, (req, res) => {
    try {
        if (!internalAI) return res.status(503).json({ success: false, error: 'IA interna no disponible' });
        res.json({ success: true, data: internalAI.exportData(), timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// RAZONAMIENTO DELIBERATIVO
// ============================================================

app.get('/api/reasoning/state', (req, res) => {
    try {
        res.json({
            success: true,
            coordinator: reasoningCoordinator.getState(),
            blackboard: blackboard.getState(),
            trace: reasoningTrace.getState(),
            eventBus: eventBus.getState(),
            SAL: systemCore.modules.get('SAL')?.getState?.() || null,
            WM2: systemCore.modules.get('WM2')?.getState?.() || null,
            CWM: systemCore.modules.get('CWM')?.getState?.() || null,
            HP: systemCore.modules.get('HP')?.getState?.() || null,
            VC: systemCore.modules.get('VC')?.getState?.() || null,
            AR: systemCore.modules.get('AR')?.getState?.() || null,
            ML: systemCore.modules.get('ML')?.getState?.() || null,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/traces', (req, res) => {
    try {
        const limit = safeInt(req.query.limit, 20, 1, 200);
        const status = req.query.status || null;
        let traces;
        if (status === 'completed') traces = reasoningTrace.getCompleted(limit);
        else if (status === 'failed') traces = reasoningTrace.getFailed(limit);
        else traces = reasoningTrace.getRecent(limit);
        res.json({ success: true, traces, count: traces.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/traces/:id', (req, res) => {
    try {
        const trace = reasoningTrace.getTraceJSON(req.params.id);
        if (!trace) return res.status(404).json({ success: false, error: 'Traza no encontrada' });
        res.json({ success: true, trace });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/traces/:id/text', (req, res) => {
    try {
        const text = reasoningTrace.reconstruct(req.params.id);
        res.set('Content-Type', 'text/plain; charset=utf-8');
        res.send(text || '(traza no encontrada)');
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/reasoning/deliberate', requireAdmin, expensiveLimiter, async (req, res) => {
    try {
        const v = validateBody(req.body, {
            situation: { type: 'object', required: true },
            mode: { type: 'string', required: false,
                enum: ['quick', 'deep', 'analogic', 'creative'] },
            urgency: { type: 'number', required: false, min: 0, max: 1 },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const result = await reasoningCoordinator.deliberate(
            v.value.situation,
            { mode: v.value.mode, urgency: v.value.urgency }
        );
        if (!result) {
            return res.status(503).json({
                success: false,
                error: 'No se pudo deliberar (sin capacidad o sin presupuesto)',
            });
        }
        res.json({ success: true, result });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/blackboard', (req, res) => {
    try {
        const region = req.query.region || null;
        const snapshot = region
            ? { [region]: blackboard.readRegion(region) }
            : blackboard.snapshot();
        res.json({ success: true, snapshot });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/events', (req, res) => {
    try {
        const type = req.query.type || null;
        const busState = eventBus.getState();
        const byType = type
            ? { type, stats: busState.topTypes.find(t => t.type === type) }
            : null;
        res.json({ success: true, bus: busState, byType });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/symbols', (req, res) => {
    try {
        const sal = systemCore.modules.get('SAL');
        if (!sal) return res.status(503).json({ success: false, error: 'SAL no disponible' });
        const limit = safeInt(req.query.limit, 200, 1, 500);
        const sourceDomain = req.query.sourceDomain || null;
        
        let symbols = sal.getTopSymbols(limit);
        if (sourceDomain) {
            symbols = symbols.filter(s => s.sourceDomain === sourceDomain);
        }
        
        res.json({
            success: true,
            symbols,
            count: sal.symbols.size,
            filtered: sourceDomain ? symbols.length : null,
            sourceDomain,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/rules', (req, res) => {
    try {
        const sal = systemCore.modules.get('SAL');
        if (!sal) return res.status(503).json({ success: false, error: 'SAL no disponible' });
        const limit = safeInt(req.query.limit, 20, 1, 200);
        res.json({
            success: true,
            rules: sal.getTopRules(limit),
            count: sal.rules.size,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/causal', (req, res) => {
    try {
        const cwm = systemCore.modules.get('CWM');
        if (!cwm) return res.status(503).json({ success: false, error: 'CWM no disponible' });
        const limit = safeInt(req.query.limit, 20, 1, 200);
        res.json({
            success: true,
            edges: cwm.getTopEdges(limit),
            nodes: cwm.getTopNodes(limit),
            state: cwm.getState(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/plans', (req, res) => {
    try {
        const hp = systemCore.modules.get('HP');
        if (!hp) return res.status(503).json({ success: false, error: 'HP no disponible' });
        res.json({
            success: true,
            active: hp.getActivePlans(),
            recent: hp.getRecentPlans(10),
            state: hp.getState(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/verifications', (req, res) => {
    try {
        const vc = systemCore.modules.get('VC');
        if (!vc) return res.status(503).json({ success: false, error: 'VC no disponible' });
        const limit = safeInt(req.query.limit, 20, 1, 200);
        res.json({
            success: true,
            verifications: vc.getRecentVerifications(limit),
            state: vc.getState(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/analogies', (req, res) => {
    try {
        const ar = systemCore.modules.get('AR');
        if (!ar) return res.status(503).json({ success: false, error: 'AR no disponible' });
        const limit = safeInt(req.query.limit, 20, 1, 200);
        res.json({
            success: true,
            domains: ar.getDomainsList(),
            recentAnalogies: ar.getRecentAnalogies(limit),
            state: ar.getState(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/reasoning/meta-learning', (req, res) => {
    try {
        const ml = systemCore.modules.get('ML');
        if (!ml) return res.status(503).json({ success: false, error: 'ML no disponible' });
        res.json({
            success: true,
            state: ml.getState(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/reasoning/plan', requireAdmin, expensiveLimiter, async (req, res) => {
    try {
        const hp = systemCore.modules.get('HP');
        if (!hp) return res.status(503).json({ success: false, error: 'HP no disponible' });

        const v = validateBody(req.body, {
            goal: { type: 'object', required: true },
            context: { type: 'object', required: false },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const plan = await hp.plan(v.value.goal, v.value.context || {});
        if (!plan) {
            return res.status(503).json({ success: false, error: 'No se pudo planificar' });
        }
        res.json({ success: true, plan: plan.toJSON() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/reasoning/verify', requireAdmin, expensiveLimiter, async (req, res) => {
    try {
        const vc = systemCore.modules.get('VC');
        if (!vc) return res.status(503).json({ success: false, error: 'VC no disponible' });

        const v = validateBody(req.body, {
            razonamiento: { type: 'object', required: true },
            context: { type: 'object', required: false },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const result = await vc.verify(v.value.razonamiento, v.value.context || {});
        res.json({ success: true, verification: result });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// NEURAL
// ============================================================

app.get('/api/neural/stats', (req, res) => {
    try {
        const stats = systemCore.getNeuralStats();
        if (!stats) return res.status(503).json({ success: false, error: 'Sustrato neuronal no disponible' });
        res.json({ success: true, stats, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/activity', (req, res) => {
    try {
        const activity = systemCore.getNeuralActivity();
        res.json({ success: true, activity, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/populations', (req, res) => {
    try {
        const populations = systemCore.getNeuralPopulations();
        res.json({ success: true, populations, count: populations.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/oscillations', (req, res) => {
    try {
        const oscillations = systemCore.getNeuralOscillations();
        res.json({ success: true, oscillations, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/history', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const limit = safeInt(req.query.limit, 200, 1, 2000);
        const history = await systemCore.database.getNeuralHistory(limit);
        res.json({ success: true, history, count: history.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/activity-history', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const population = req.query.population || null;
        const limit = safeInt(req.query.limit, 200, 1, 2000);
        const history = await systemCore.database.getNeuralActivityHistory(population, limit);
        res.json({ success: true, history, count: history.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/population-summary', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const limit = safeInt(req.query.limit, 50, 1, 200);
        const summary = await systemCore.database.getNeuralPopulationHistory(limit);
        res.json({ success: true, summary, count: summary.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/neurogenesis', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const limit = safeInt(req.query.limit, 100, 1, 500);
        const history = await systemCore.database.getNeuralNeurogenesisHistory(limit);
        res.json({ success: true, history, count: history.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/pruning', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const limit = safeInt(req.query.limit, 100, 1, 500);
        const history = await systemCore.database.getNeuralPruningHistory(limit);
        res.json({ success: true, history, count: history.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/replay', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const limit = safeInt(req.query.limit, 100, 1, 500);
        const history = await systemCore.database.getNeuralReplayHistory(limit);
        res.json({ success: true, history, count: history.length, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/neural/stimulate', requireAdmin, expensiveLimiter, (req, res) => {
    try {
        const v = validateBody(req.body, {
            population: { type: 'string', required: true, minLength: 1, maxLength: 100 },
            current: { type: 'number', required: true, min: -20, max: 20 },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const { population, current } = v.value;
        const ok = systemCore.injectNeuralCurrent(population, current);
        res.json({
            success: ok,
            population,
            current,
            message: ok ? 'Corriente inyectada' : 'No se pudo inyectar (población desconocida)',
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/neural/db-stats', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const stats = await systemCore.database.getNeuralStats();
        res.json({ success: true, stats, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// CONSCIENCIA
// ============================================================

app.get('/api/consciousness', (req, res) => {
    try {
        const consciousness = systemCore.modules.get('consciousness');
        if (!consciousness) return res.status(503).json({ success: false, error: 'Sistema de consciencia no disponible' });
        res.json({
            success: true,
            state: consciousness.getState(),
            systemLevel: systemCore.systemState.consciousnessLevel,
            arousal: systemCore.systemState.arousal,
            dmnActive: systemCore.systemState.dmnActive,
            ignitionActive: systemCore.systemState.ignitionActive,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/consciousness/workspace', (req, res) => {
    try {
        const consciousness = systemCore.modules.get('consciousness');
        if (!consciousness) return res.status(503).json({ success: false, error: 'no disponible' });
        const s = consciousness.getState();
        res.json({
            success: true,
            workspace: s.workspaceTop,
            workspaceSize: s.workspaceSize,
            recentBroadcasts: s.recentBroadcasts,
            ignitionCount: s.ignitionCount,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// HISTORIALES
// ============================================================

app.get('/api/emotions/history', async (req, res) => {
    try {
        const maxLimit = tuning('limits.maxLimitParam', 1000);
        const limit = safeInt(req.query.limit, 100, 1, maxLimit);
        const history = await systemCore.database.getEmotionalHistory(limit);
        res.json({ success: true, history, count: history.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/decisions/history', async (req, res) => {
    try {
        const defaultLimit = tuning('limits.defaultHistoryLimit', 200);
        const limit = safeInt(req.query.limit, defaultLimit, 1, 500);
        const history = await systemCore.database.getDecisionHistory(limit);
        res.json({ success: true, history, count: history.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/thoughts/history', async (req, res) => {
    try {
        const defaultLimit = tuning('limits.defaultHistoryLimit', 200);
        const limit = safeInt(req.query.limit, defaultLimit, 1, 500);
        const tipo = req.query.tipo || null;
        let history = [];

        if (tipo === 'interno') {
            history = await systemCore.database.db.all(
                `SELECT * FROM cognitivo_pensamientos WHERE tipo = 'interno'
                 ORDER BY timestamp DESC LIMIT ?`, limit
            );
        } else if (tipo === 'iniciativa') {
            const rows = await systemCore.database.getTelemetry('iniciativa', limit);
            history = rows.map(r => ({
                id: r.id,
                timestamp: r.timestamp,
                sim_time: r.simTime,
                contenido: r.contenido,
                tipo: `iniciativa_${r.subtipo || 'self'}`,
                intensidad: r.intensidad,
                emocion_asociada: r.metadata?.emotion || 'neutral',
                nivel_consciencia: r.metadata?.nivel_consciencia ?? null,
                metadata: r.metadata,
            }));
        } else if (tipo === 'selfcore') {
            const rows = await systemCore.database.getSnapshots('selfcore_state', limit);
            history = rows.map(r => ({
                id: r.id,
                timestamp: r.timestamp,
                sim_time: r.simTime,
                contenido: r.payload,
                tipo: 'selfcore_state',
                intensidad: r.metadata?.selfIntensity ?? 0,
                emocion_asociada: 'neutral',
                nivel_consciencia: null,
                metadata: r.metadata,
            }));
        } else if (tipo === 'yo_snapshot') {
            const rows = await systemCore.database.getSnapshots('yo_snapshot', limit);
            history = rows.map(r => ({
                id: r.id,
                timestamp: r.timestamp,
                sim_time: r.simTime,
                contenido: r.payload,
                tipo: 'yo_snapshot',
                intensidad: 0.5,
                emocion_asociada: 'neutral',
                nivel_consciencia: null,
                metadata: r.metadata,
            }));
        } else if (tipo === 'stakes') {
            const rows = await systemCore.database.getSnapshots('stakes_state', limit);
            history = rows.map(r => ({
                id: r.id,
                timestamp: r.timestamp,
                sim_time: r.simTime,
                contenido: r.payload,
                tipo: 'stakes_state',
                intensidad: r.metadata?.globalPressure ?? 0,
                emocion_asociada: (r.metadata?.threatLevel ?? 0) > 0.5 ? 'miedo' : 'neutral',
                nivel_consciencia: null,
                metadata: r.metadata,
            }));
        } else if (tipo === 'day_summary') {
            const rows = await systemCore.database.getDaySummaries(limit);
            history = rows.map(r => ({
                id: r.id,
                timestamp: r.timestamp,
                sim_time: r.sim_time,
                contenido: r.payload || r.contenido,
                tipo: 'day_summary',
                intensidad: 0.5,
                emocion_asociada: r.emocion_dominante,
                nivel_consciencia: null,
                metadata: {
                    dia_index: r.dia_index,
                    duracion_horas: r.duracion_horas,
                    contenido: r.contenido,
                },
            }));
        } else if (tipo === 'last_will') {
            const rows = await systemCore.database.getLastWills(limit);
            history = rows.map(r => ({
                id: r.id,
                timestamp: r.timestamp,
                sim_time: r.sim_time,
                contenido: r.payload || r.contenido,
                tipo: 'last_will',
                intensidad: 1.0,
                emocion_asociada: 'nostalgia',
                nivel_consciencia: null,
                metadata: { trigger: r.trigger, age_ms: r.age_ms },
            }));
        } else {
            history = await systemCore.database.getThoughtHistory(limit);
        }

        res.json({ success: true, history, count: history.length, source: tipo || 'default' });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/memories/important', async (req, res) => {
    try {
        const limit = safeInt(req.query.limit, 30, 1, 200);
        const memories = await systemCore.database.getStrongestMemories(limit);
        res.json({ success: true, memories, count: memories.length });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/memories/search', expensiveLimiter, async (req, res) => {
    try {
        const maxQuery = tuning('limits.maxQueryLength', 50000);
        const v = validateBody(req.body, {
            query: { type: 'string', required: true, minLength: 1, maxLength: maxQuery },
            limit: { type: 'number', required: false, min: 1, max: 200, default: 20 },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const memories = await systemCore.database.searchMemories(v.value.query, v.value.limit);
        res.json({ success: true, memories, count: memories.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/personality/evolution', async (req, res) => {
    try {
        const evolution = await systemCore.database.getPersonalityEvolution();
        res.json({ success: true, evolution, count: evolution.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/learning/feed', async (req, res) => {
    try {
        const defaultFeed = tuning('limits.defaultFeedLimit', 30);
        const limit = safeInt(req.query.limit, defaultFeed, 1, 200);
        const feed = await systemCore.database.getLearningFeed(limit);
        res.json({ success: true, feed, count: feed.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/analysis/full', async (req, res) => {
    try {
        const metrics = await systemCore.database.getAdvancedMetrics();
        res.json({ success: true, metrics });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/analysis/correlations', async (req, res) => {
    try {
        const { v1, v2, period } = req.query;
        if (!v1 || !v2) return res.status(400).json({ success: false, error: 'v1 y v2 requeridos' });
        const correlations = await systemCore.database.findCorrelations(v1, v2, period || 'day');
        res.json({ success: true, correlations });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/analysis/anomalies', async (req, res) => {
    try {
        const threshold = parseFloat(req.query.threshold);
        const safeThreshold = Number.isFinite(threshold) ? Math.max(0.5, Math.min(10, threshold)) : 2.5;
        const anomalies = await systemCore.database.detectAnomalies(safeThreshold);
        res.json({ success: true, anomalies });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/analysis/predict', async (req, res) => {
    try {
        const { variable, horizon } = req.query;
        if (!variable) return res.status(400).json({ success: false, error: 'variable requerida' });
        const safeHorizon = safeInt(horizon, 10, 1, 100);
        const prediction = await systemCore.database.predictFuture(variable, safeHorizon);
        res.json({ success: true, prediction });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/analysis/trends', async (req, res) => {
    try {
        const { variable, period } = req.query;
        if (!variable) return res.status(400).json({ success: false, error: 'variable requerida' });
        const trends = await systemCore.database.analyzeTrends(variable, period || 'day');
        res.json({ success: true, trends });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/analysis/stats', async (req, res) => {
    try {
        const stats = await systemCore.database.quickStats();
        res.json({ success: true, stats });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// TABLAS DEDICADAS
// ============================================================

app.get('/api/snapshots', async (req, res) => {
    try {
        const tipo = req.query.tipo || 'selfcore_state';
        const limit = safeInt(req.query.limit, 20, 1, 200);
        if (typeof systemCore.database.getSnapshots !== 'function') {
            return res.status(503).json({ success: false, error: 'Método no disponible' });
        }
        const snapshots = await systemCore.database.getSnapshots(tipo, limit);
        res.json({ success: true, tipo, count: snapshots.length, snapshots, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/day-summaries', async (req, res) => {
    try {
        const limit = safeInt(req.query.limit, 30, 1, 365);
        if (typeof systemCore.database.getDaySummaries !== 'function') {
            return res.status(503).json({ success: false, error: 'Método no disponible' });
        }
        const summaries = await systemCore.database.getDaySummaries(limit);
        res.json({ success: true, count: summaries.length, summaries, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/last-wills', async (req, res) => {
    try {
        const limit = safeInt(req.query.limit, 10, 1, 100);
        if (typeof systemCore.database.getLastWills !== 'function') {
            return res.status(503).json({ success: false, error: 'Método no disponible' });
        }
        const wills = await systemCore.database.getLastWills(limit);
        res.json({ success: true, count: wills.length, wills, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/telemetry', async (req, res) => {
    try {
        const tipo = req.query.tipo || 'iniciativa';
        const limit = safeInt(req.query.limit, 50, 1, 500);
        if (typeof systemCore.database.getTelemetry !== 'function') {
            return res.status(503).json({ success: false, error: 'Método no disponible' });
        }
        const rows = await systemCore.database.getTelemetry(tipo, limit);
        res.json({ success: true, tipo, count: rows.length, rows, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// MEMORIA COMPLETA, AGENTES Y PARES
// ============================================================

app.get('/api/memory/all', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const limit = safeInt(req.query.limit, 50, 1, 500);
        const db = systemCore.database;

        const [
            episodica, semantica, procedural, emocional, espacial, social, motor,
        ] = await Promise.all([
            db.getEpisodicMemories?.(limit) || [],
            db.getSemanticMemories?.(limit) || [],
            db.getProceduralMemories?.(limit) || [],
            db.getEmotionalMemories?.(limit) || [],
            db.getSpatialMemories?.(limit) || [],
            db.getSocialMemories?.(limit) || [],
            db.getMotorMemories?.(limit) || [],
        ]);

        const stats = await db.getMemoryStatistics?.() || {};

        res.json({
            success: true,
            stats,
            memories: {
                episodica, semantica, procedural, emocional, espacial, social, motor,
            },
            counts: {
                episodica: episodica.length,
                semantica: semantica.length,
                procedural: procedural.length,
                emocional: emocional.length,
                espacial: espacial.length,
                social: social.length,
                motor: motor.length,
            },
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/memory/search', expensiveLimiter, async (req, res) => {
    try {
        const v = validateBody(req.body, {
            query: { type: 'string', required: true, minLength: 1, maxLength: 200 },
            limit: { type: 'number', required: false, min: 1, max: 200, default: 20 },
        });
        if (!v.ok) return res.status(400).json({ success: false, error: v.error });

        const memories = await systemCore.database.searchMemories(v.value.query, v.value.limit);
        res.json({ success: true, memories, count: memories.length });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/memory/stats', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        const stats = await systemCore.database.getMemoryStatistics?.() || {};
        const quick = await systemCore.database.quickStats?.() || {};

        res.json({
            success: true,
            memoryStats: stats,
            counts: {
                episodica: quick.memories?.count || 0,
                semantica: quick.memSemantica?.count || 0,
                procedural: quick.memProcedural?.count || 0,
                emocional: quick.memEmocional?.count || 0,
                espacial: quick.memEspacial?.count || 0,
                social: quick.memSocial?.count || 0,
                motor: quick.memMotor?.count || 0,
                otrosAgentes: quick.otrosAgentes?.count || 0,
                pares: quick.pares?.count || 0,
            },
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/agents', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        if (typeof systemCore.database.getAgents !== 'function') {
            return res.status(503).json({ success: false, error: 'Método no disponible' });
        }
        const limit = safeInt(req.query.limit, 50, 1, 200);
        const agents = await systemCore.database.getAgents(limit);
        res.json({ success: true, count: agents.length, agents, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/agents/:id', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        if (typeof systemCore.database.getAgentById !== 'function') {
            return res.status(503).json({ success: false, error: 'Método no disponible' });
        }
        const agent = await systemCore.database.getAgentById(req.params.id);
        if (!agent) return res.status(404).json({ success: false, error: 'Agente no encontrado' });
        res.json({ success: true, agent, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/peers', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        if (typeof systemCore.database.getPeers !== 'function') {
            return res.status(503).json({ success: false, error: 'Método no disponible' });
        }
        const limit = safeInt(req.query.limit, 50, 1, 200);
        const peers = await systemCore.database.getPeers(limit);
        res.json({ success: true, count: peers.length, peers, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/peers/:id', async (req, res) => {
    try {
        if (!systemCore.database?.isInitialized) {
            return res.status(503).json({ success: false, error: 'DB no inicializada' });
        }
        if (typeof systemCore.database.getPeerById !== 'function') {
            return res.status(503).json({ success: false, error: 'Método no disponible' });
        }
        const peer = await systemCore.database.getPeerById(req.params.id);
        if (!peer) return res.status(404).json({ success: false, error: 'Par no encontrado' });
        res.json({ success: true, peer, timestamp: Date.now() });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// EXPORT
// ============================================================

app.get('/api/export', requireAdmin, async (req, res) => {
    try {
        const data = systemCore.exportSystemData();
        res.json({ success: true, data });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/export/db', requireAdmin, async (req, res) => {
    try {
        const limit = safeInt(req.query.limit, 1000, 1, 10000);
        const data = await systemCore.database.exportToJSON(limit);
        res.json({ success: true, data });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/reset', requireAdmin, async (req, res) => {
    try {
        systemCore.reset();
        conversationManager.reset();
        if (internalAI?.reset) internalAI.reset();
        if (selfCore?.reset) selfCore.reset();
        if (reasoningCoordinator?.reset) reasoningCoordinator.reset();
        if (blackboard?.reset) blackboard.reset();
        if (reasoningTrace?.reset) reasoningTrace.reset();
        if (stateProjector?.reset) stateProjector.reset();
        if (coherenceArbiter?.reset) coherenceArbiter.reset();
        if (thoughtPipeline?.reset) thoughtPipeline.reset();
        if (blackboardObserver?.reset) blackboardObserver.reset();
        res.json({ success: true, message: 'Cerebro reiniciado correctamente' });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/emergency/reset', requireAdmin, async (req, res) => {
    try {
        const wasEmergency = systemCore.systemState.emergency;
        systemCore.resetEmergency();
        res.json({
            success: true,
            message: wasEmergency ? 'Emergencia reiniciada manualmente' : 'Sistema no estaba en emergencia',
            emergency: systemCore.systemState.emergency,
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/health/report', async (req, res) => {
    try {
        const report = await systemCore.database.getSystemHealthReport();
        res.json({ success: true, report });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/personality/insights', async (req, res) => {
    try {
        const insights = await systemCore.database.getPersonalityInsights();
        res.json({ success: true, insights });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/sleep/analysis', async (req, res) => {
    try {
        const analysis = await systemCore.database.getSleepAnalysis();
        res.json({ success: true, analysis });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/cognitive/patterns', async (req, res) => {
    try {
        const patterns = await systemCore.database.getCognitiveFlow();
        res.json({ success: true, patterns });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// [V7.4.9] BLACKBOARD OBSERVER — Introspección
// ============================================================

app.get('/api/blackboard/observer', (req, res) => {
    try {
        if (!blackboardObserver) {
            return res.status(503).json({ success: false, error: 'observer no disponible' });
        }
        res.json({
            success: true,
            state: blackboardObserver.getState(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/blackboard/insights', (req, res) => {
    try {
        if (!blackboardObserver) {
            return res.status(503).json({ success: false, error: 'observer no disponible' });
        }
        const insights = blackboardObserver.getInsights();
        res.json({
            success: true,
            count: insights.length,
            insights,
            narrative: blackboardObserver.getLearnedInsightsText(),
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.get('/api/blackboard/sessions', requireAdmin, (req, res) => {
    try {
        if (!blackboardObserver) {
            return res.status(503).json({ success: false, error: 'observer no disponible' });
        }
        const limit = safeInt(req.query.limit, 20, 1, 100);
        const sessions = (blackboardObserver.sessions || [])
            .slice(-limit)
            .map(s => (typeof s.toJSON === 'function' ? s.toJSON() : s));
        res.json({
            success: true,
            count: sessions.length,
            sessions,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

app.post('/api/blackboard/prepopulate', requireAdmin, (req, res) => {
    try {
        if (!blackboardObserver) {
            return res.status(503).json({ success: false, error: 'observer no disponible' });
        }
        const label = req.body?.label || null;
        const written = blackboardObserver.prePopulateWithHints(label);
        res.json({
            success: true,
            written,
            label,
            timestamp: Date.now(),
        });
    } catch (error) { errorResponse(res, error); }
});

// ============================================================
// [TRAINING] DESCARGA DEL CORPUS — streaming directo
// ============================================================
app.get('/api/training/download', async (req, res) => {
    try {
        if (trainingCorpus) {
            try { await trainingCorpus.flush(); } catch (_) {}
        }

        const projectRoot = process.cwd();
        const filePath = path.join(projectRoot, 'exports', 'training', 'corpus.jsonl');

        if (!fs.existsSync(filePath)) {
            return res.status(404).json({
                success: false,
                error: 'corpus.jsonl no existe todavía. Interactúa con el chat para generar ejemplos.',
                path: filePath,
            });
        }

        const stat = fs.statSync(filePath);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

        res.setHeader('Content-Type', 'application/x-jsonlines; charset=utf-8');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="cerebro-corpus-${timestamp}.jsonl"`
        );
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Cache-Control', 'no-store');

        const stream = fs.createReadStream(filePath);
        stream.on('error', (err) => {
            console.error('❌ Error streaming corpus:', err.message);
            if (!res.headersSent) {
                res.status(500).json({ success: false, error: err.message });
            } else {
                res.end();
            }
        });
        stream.pipe(res);
    } catch (error) {
        errorResponse(res, error);
    }
});

app.get('/api/training/download-export/:filename', (req, res) => {
    try {
        const filename = String(req.params.filename || '').trim();

        if (!/^[a-zA-Z0-9._-]+\.jsonl$/.test(filename)) {
            return res.status(400).json({ success: false, error: 'nombre de archivo inválido' });
        }

        const projectRoot = process.cwd();
        const trainingDir = path.join(projectRoot, 'exports', 'training');
        const filePath = path.join(trainingDir, filename);

        const resolved = path.resolve(filePath);
        if (!resolved.startsWith(path.resolve(trainingDir))) {
            return res.status(400).json({ success: false, error: 'ruta inválida' });
        }

        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ success: false, error: 'archivo no encontrado' });
        }

        const stat = fs.statSync(filePath);
        res.setHeader('Content-Type', 'application/x-jsonlines; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Cache-Control', 'no-store');

        const stream = fs.createReadStream(filePath);
        stream.on('error', (err) => {
            console.error('❌ Error streaming export:', err.message);
            if (!res.headersSent) {
                res.status(500).json({ success: false, error: err.message });
            } else {
                res.end();
            }
        });
        stream.pipe(res);
    } catch (error) {
        errorResponse(res, error);
    }
});

// ============================================================
// AUTO-GUARDADO ANTES DE MORIR
// ============================================================

let _emergencySnapshotSaved = false;

async function _saveEmergencySnapshot(reason) {
    if (_emergencySnapshotSaved) return;
    _emergencySnapshotSaved = true;

    try {
        if (!systemCore?.database?.isInitialized) {
            console.log('💾 Snapshot emergencia: DB no inicializada, saltando.');
            return;
        }

        console.log(`💾 Guardando snapshot de emergencia (${reason})...`);
        const t0 = Date.now();

        const snapshots = [
            { tipo: 'yo_snapshot_emergency', data: systemCore.exportSystemData() },
            { tipo: 'selfcore_state_emergency', data: systemCore.selfCore?.exportState?.() },
            { tipo: 'stakes_state_emergency', data: systemCore.modules.get('stakes')?.exportData?.() },
            { tipo: 'motivation_state_emergency', data: systemCore.modules.get('motivation')?.exportData?.() },
        ];

        for (const s of snapshots) {
            if (!s.data) continue;
            try {
                await systemCore.database.saveSnapshot(
                    s.tipo,
                    JSON.stringify(s.data),
                    {
                        timestamp: Date.now(),
                        simTime: systemCore.systemTime,
                        metadata: {
                            emergency: true,
                            reason,
                            bootId: BOOT_ID,
                            cycleCount: systemCore.cycleCount,
                            slowCycleCount: systemCore.slowCycleCount,
                            simTime: systemCore.systemTime,
                        },
                    }
                );
            } catch (e) {
                console.warn(`⚠️ Fallo guardando ${s.tipo}:`, e.message);
            }
        }

        console.log(`💾 Snapshot emergencia guardado en ${Date.now() - t0}ms.`);
    } catch (err) {
        console.error('❌ Error guardando snapshot de emergencia:', err.message);
    }
}

// ============================================================
// INICIALIZACIÓN
// ============================================================

let brainInterval = null;
let heartbeatInterval = null;
let neuralPersistInterval = null;
let selfCorePersistInterval = null;
let watchdogInterval = null;
let heapWatchdogInterval = null;

const _watchdogState = {
    lastCheckAt: 0,
    cyclesLastSeen: 0,
    stuckCount: 0,
    heapAlerts: 0,
    lastHeapMB: 0,
    totalTriggered: 0,
    totalGCForced: 0,
    lastGCAt: 0,
    lastGCFreedMB: 0,
    lastCycleChangeAt: 0,
};

async function startBrain() {
    console.log('🧠 Iniciando Cerebro Digital V7.4.12 (autonomy + training + style miner + visión + location + blackboard observer + user reasoner + brain routes)...');

    const database = new DatabaseManager();
    const dbOk = await database.initialize();
    if (dbOk) {
        systemCore.setDatabase(database);
        console.log('🗄️ Base de datos lista');
    } else {
        console.warn('⚠️ Base de datos no disponible, funcionando solo en memoria');
    }

    systemCore.registerModule('eventBus', eventBus);
    systemCore.registerModule('blackboard', blackboard);
    systemCore.registerModule('blackboardObserver', blackboardObserver);
    systemCore.registerModule('reasoningTrace', reasoningTrace);
    systemCore.registerModule('reasoningCoordinator', reasoningCoordinator);
    console.log('🧠 Infraestructura de razonamiento registrada (con blackboardObserver)');

    systemCore.registerModule('stateProjector', stateProjector);
    systemCore.registerModule('coherenceArbiter', coherenceArbiter);
    console.log('🔮 Capa de coherencia registrada');

    systemCore.registerModule('selfcore', selfCore);
    systemCore.registerModule('dreamspace', dreamspace);
    console.log('💭 Dreamspace registrado');
    console.log('🎯 SelfCore registrado');

    systemCore.registerModule('locationAwareness', locationAwareness);
    systemCore.registerModule('locationCuriosity', locationCuriosity);
    console.log('📍 LocationAwareness + LocationCuriosity registrados');

    if (systemCore.modules.has('userReasoner')) {
        console.log('👤 UserReasoner auto-registrado por el módulo');
    } else {
        console.warn('⚠️ UserReasoner NO está registrado — verifica el import en server.js');
    }

    // ============================================================
    // [V7.4.12] AUTONOMY auto-registrado por import()
    // ============================================================
    if (systemCore.modules.has('autonomy')) {
        console.log('💭 AutonomyModule auto-registrado por el módulo');
    } else {
        console.warn('⚠️ AutonomyModule NO está registrado — verifica el import en server.js');
    }

    registerAPIControlCenterRoutes(app, { requireAdmin });
    console.log('🎛️ APIControlCenter: rutas HTTP registradas');

    registerLocationRoutes(app);
    console.log('📍 LocationRoutes: rutas HTTP registradas');

    registerBrainRoutes(app);
    registerLangNeuralRoutes(app, { requireAdmin });
    registerLangNeuralCorpusRoutes(app, { trainingCorpus, styleMiner, requireAdmin });
    registerLangNeuralTrainRoutes(app, { snnLM: () => systemCore.snnLanguageModel, getAutoIngest: () => systemCore.langNeuralAutoIngest, requireAdmin });
    console.log('🧩 BrainRoutes: rutas HTTP registradas');

    const initialized = await systemCore.initializeSystem({
        nombre: 'Cerebro Digital',
        genotipo: 'humano',
        genero: 'neutro',
        edad: 0,
        experiencia: 0,
    });

    // [PATCH FASE 2] Arrancar NarrativeLLMService
    try {
        narrativeLLMService.start();
    } catch (e) {
        console.error('⚠️ NarrativeLLMService.start() falló:', e.message);
    }

    if (!initialized) {
        throw new Error('initializeSystem devolvió false');
    }

    const reasoningNames = ['SAL', 'WM2', 'CWM', 'HP', 'VC', 'AR', 'ML'];
    const registered = [];
    for (const name of reasoningNames) {
        const mod = systemCore.modules.get(name);
        if (mod) {
            reasoningCoordinator.registerSubsystem(name, mod);
            registered.push(name);
        }
    }
    console.log(`🧩 Subsistemas registrados (${registered.length}/7): ${registered.join(', ')}`);

    try {
        const tcOk = await trainingCorpus.initialize();
        if (tcOk) {
            console.log(`🎓 TrainingCorpus listo · ejemplos=${trainingCorpus.getStats().totalExamples} · ${trainingCorpus.getStats().fileMB}MB`);
        }
    } catch (err) {
        console.warn('⚠️ TrainingCorpus.initialize falló:', err.message);
    }

    try {
        const smOk = await styleMiner.initialize();
        if (smOk) {
            console.log(`🎨 StyleMiner listo · minados=${styleMiner.getStats().totalMined}`);
        }
    } catch (err) {
        console.warn('⚠️ StyleMiner.initialize falló:', err.message);
    }

    try {
        await conversationManager._restoreFromDatabase();
    } catch (err) {
        console.warn('⚠️ No se pudo restaurar ConversationManager:', err.message);
    }

    const initiativeMod = systemCore.modules.get('initiative');
    if (initiativeMod?.setBroadcaster) {
        initiativeMod.setBroadcaster(broadcastInitiative);
        console.log('🎭 Broadcaster de iniciativa conectado');
    }

    // ============================================================
    // [V7.4.12] AUTONOMY BROADCASTER — SSE por sesión
    // ============================================================
    const autonomyMod = systemCore.modules.get('autonomy');
    if (autonomyMod && typeof autonomyMod.setBroadcaster === 'function') {
        autonomyMod.setBroadcaster((payload) => {
            if (payload && payload.sessionId) {
                broadcastAutonomy(payload.sessionId, payload);
            }
        });

        const autState = autonomyMod.getState();
        console.log(
            `💭 AutonomyModule: broadcaster wireado · ` +
            `${autState.sessionsCount}/${autState.maxSessions} sesiones · ` +
            `${autState.totalPendingThoughts} pensamientos pendientes`
        );
    }

    const yoPersistence = systemCore.modules.get('yoPersistence');
    if (yoPersistence) console.log('💾 YoPersistence registrado');

    const iv = systemCore.modules.get('internalVoice');
    if (iv) {
        const budget = iv.getBudgetState();
        const llmReady = responseGenerator.llm.isConfigured() ? 'LLM OK' : 'LLM NO configurado';
        console.log(`🗣️ InternalVoice: ${llmReady} · ${budget.maxPerHour}/h · ${budget.maxPerDay}/d`);
    }

    const ur = systemCore.modules.get('userReasoner');
    if (ur) {
        const urState = ur.getState?.() || {};
        const urMetrics = urState.metrics || {};
        console.log(
            `👤 UserReasoner activo · ` +
            `sesiones=${urState.sessionsCount || 0}/${urState.maxSessions || 0} · ` +
            `mensajes=${urMetrics.messagesIngested || 0} · ` +
            `respuestas=${urMetrics.brainResponsesIngested || 0} · ` +
            `dedupe=${urMetrics.brainResponsesDeduped || 0} · ` +
            `proposiciones=${urMetrics.propositionsExtracted || 0} · ` +
            `stale=${urMetrics.staleContexts || 0} · ` +
            `errores=${urMetrics.errors || 0}`
        );
    }

    const laMod = systemCore.modules.get('locationAwareness');
    if (laMod) {
        const laState = laMod.getState();
        console.log(
            `📍 LocationAwareness activo · ` +
            `consentimientos=${laState.consentsCount} · ubicaciones=${laState.locationsCount}`
        );
    }

    const lcMod = systemCore.modules.get('locationCuriosity');
    if (lcMod) {
        const lcState = lcMod.getState();
        console.log(
            `🌍 LocationCuriosity activo · ` +
            `check=${(lcState.config.checkIntervalMs / 60000).toFixed(0)}min · ` +
            `cooldown=${(lcState.config.perSessionCooldownMs / 60000).toFixed(0)}min · ` +
            `maxDía=${lcState.config.maxInsightsPerSessionPerDay}`
        );
    }

    if (blackboardObserver) {
        const boState = blackboardObserver.getState?.() || {};
        console.log(
            `👁️ BlackboardObserver activo · ` +
            `sesiones=${boState.sessionsKept || 0} · ` +
            `insights=${boState.learnedInsightsCount || 0} · ` +
            `outcomes=${boState.metrics?.outcomesLinked || 0}`
        );
    }

    console.log(`🌀 Consciencia: ${(systemCore.systemState.consciousnessLevel * 100).toFixed(1)}%`);
    console.log(`📊 Estabilidad: ${(systemCore.systemState.stability * 100).toFixed(1)}%`);
    console.log(`📦 Módulos activos (${systemCore.modules.size})`);

    if (internalAI) {
        const kgStats = internalAI.kg.stats();
        const neuralState = systemCore.getNeuralStats();
        console.log(`🧠 IA Interna: ${kgStats.nodes}/${kgStats.maxNodes} nodos / ${kgStats.edges} edges`);
        if (neuralState?.substrate) {
            console.log(`🔬 Sustrato: ${neuralState.substrate.nNeurons} neuronas, ~${neuralState.substrate._estimateMemoryMB?.() || '?'} MB`);
        }
    }

    if (selfCore) {
        const sc = selfCore.getState();
        console.log(`🎯 SelfCore: intensidad=${sc.selfIntensity}, coherencia=${sc.coherence}`);
    }

    if (responseGenerator.llm.isConfigured()) {
        const mode = responseGenerator.llm.isCloud ? ' [cloud]' : ' [local]';
        console.log(`🤖 LLM texto: ${responseGenerator.llm.provider} (${responseGenerator.llm.model})${mode}`);
        if (typeof responseGenerator.llm.hasVision === 'function' && responseGenerator.llm.hasVision()) {
            const visionProvider = responseGenerator.llm.getCurrentProvider?.('vision');
            console.log(`🖼️  LLM visión: ${visionProvider?.provider || '?'} (${visionProvider?.model || '?'}) [${visionProvider?.name || '?'}]`);
        } else {
            console.log('🖼️  Visión: NO configurada (define LLM_VISION_MODEL en .env)');
        }
    } else {
        console.log('📝 Modo composer (sin LLM configurado)');
    }

    console.log(`🖥️ UI: /cerebro.html`);
    console.log(`🛠️ Scripts: ${Object.keys(SCRIPT_REGISTRY).length} registrados`);

    const convStats = conversationManager.getStats();
    if (convStats.restored) {
        console.log(`💬 Conversaciones restauradas: ${convStats.activeSessions} sesiones, ${convStats.totalTurns} turnos`);
    }

    try {
        const proj = stateProjector.project();
        if (proj?.coherence) {
            console.log(`🔮 Coherencia inicial: ${(proj.coherence.global * 100).toFixed(1)}%`);
        }
    } catch (err) {
        console.warn('⚠️ Coherencia inicial no calculada:', err.message);
    }

    try {
        if (responseGenerator?.llm && typeof responseGenerator.llm.generateThought === 'function') {
            const ok = thoughtPipeline.setLLMBridge(responseGenerator.llm);
            if (ok) {
                console.log('🔗 server.js: LLMBridge inyectado en ThoughtPipeline (post-arranque)');
            } else {
                console.warn('⚠️ server.js: setLLMBridge devolvió false');
            }
        }
    } catch (err) {
        console.warn('⚠️ server.js: no se pudo inyectar LLMBridge en ThoughtPipeline:', err.message);
    }

    await _restoreCoreCounters();

    let lastTime = Date.now();
    let errorCount = 0;

    const updateHz = tuning('updateHz', 4);
    const deltaTimeCap = tuning('deltaTimeCap', 1.0);

    brainInterval = setInterval(() => {
        try {
            const now = Date.now();
            const deltaTime = Math.min((now - lastTime) / 1000, deltaTimeCap);
            lastTime = now;
            systemCore.update(deltaTime);
            errorCount = 0;
        } catch (error) {
            errorCount++;
            if (errorCount % 20 === 0) {
                console.error(`❌ Error en bucle cerebral (${errorCount}):`, error.message);
            }
            if (errorCount > 200) errorCount = 0;
        }
    }, Math.round(1000 / updateHz));
    if (brainInterval.unref) brainInterval.unref();

    console.log(`🔄 Bucle cerebral activo (${updateHz}Hz)`);

    heartbeatInterval = setInterval(() => {
        try {
            if (!internalAI) return;
            const sinceLastMonologue = Date.now() - (internalAI._lastMonologueAt || 0);
            if (sinceLastMonologue > 90000 && !systemCore.systemState.emergency) {
                internalAI._lastMonologueAt = 0;
            }
        } catch (_) {}
    }, 60000);
    if (heartbeatInterval.unref) heartbeatInterval.unref();

    selfCorePersistInterval = setInterval(async () => {
        try {
            if (!systemCore.database?.isInitialized) return;
            if (!selfCore) return;
            if (tuning('selfcore.persistToDb', true) === false) return;

            const state = selfCore.exportState();
            const json = JSON.stringify(state);

            await systemCore.database.saveSnapshot('selfcore_state', json, {
                timestamp: Date.now(),
                simTime: systemCore.systemTime,
                metadata: {
                    selfIntensity: state.selfIntensity,
                    coherence: state.coherence,
                    totalCycles: state.totalCycles,
                    cycleCount: systemCore.cycleCount,
                    slowCycleCount: systemCore.slowCycleCount,
                    simTime: systemCore.systemTime,
                    bootId: BOOT_ID,
                },
            });

            broadcastSelfCore({
                type: 'selfcore_state',
                state: {
                    selfIntensity: state.selfIntensity,
                    coherence: state.coherence,
                    selfAwareness: state.selfAwareness,
                    totalCycles: state.totalCycles,
                    ageHours: (Date.now() - state.bornAt) / 3600000,
                },
                at: Date.now(),
            });
        } catch (_) {}
    }, 60000);
    if (selfCorePersistInterval.unref) selfCorePersistInterval.unref();

    neuralPersistInterval = setInterval(async () => {
        try {
            if (!systemCore.database?.isInitialized) return;
            const arch = systemCore.neuralArchitect;
            if (!arch) return;

            if (arch.state.grownNeurons > 0) {
                await systemCore.database.saveNeuralNeurogenesis({
                    population: 'multiple',
                    newNeurons: arch.state.grownNeurons,
                    reason: 'adaptativa',
                    stateTrigger: `health=${arch.state.health.toFixed(2)}`,
                    timestamp: Date.now(),
                    sim_time: systemCore.systemTime,
                });
            }

            if (arch.state.prunedNeurons > 0) {
                await systemCore.database.saveNeuralPruning({
                    population: 'multiple',
                    prunedNeurons: arch.state.prunedNeurons,
                    reason: 'homeostasis',
                    meanSpikeRate: arch.state.meanSpikeRate,
                    timestamp: Date.now(),
                    sim_time: systemCore.systemTime,
                });
            }

            if (arch._replayQueue.length > 0) {
                for (const r of arch._replayQueue.slice(-3)) {
                    if (!r._persisted) {
                        await systemCore.database.saveNeuralReplay({
                            patternSize: r.patternSize,
                            sleepState: 'sueño_rem',
                            hippocampusActivity: 0.5,
                            cortexActivity: 0.3,
                            timestamp: r.timestamp,
                            simTime: r.simTime,
                        });
                        r._persisted = true;
                    }
                }
            }
        } catch (_) {}
    }, 60000);
    if (neuralPersistInterval.unref) neuralPersistInterval.unref();

    const stuckThreshold = Number(process.env.WATCHDOG_STUCK_THRESHOLD_MS) || 30000;

    watchdogInterval = setInterval(() => {
        try {
            const now = Date.now();
            const cycles = systemCore.cycleCount || 0;
            const emergency = systemCore.systemState?.emergency || false;

            _watchdogState.lastCheckAt = now;

            if (cycles === _watchdogState.cyclesLastSeen) {
                const sinceLastChange = now - (_watchdogState.lastCycleChangeAt || now);
                if (sinceLastChange > stuckThreshold) {
                    _watchdogState.stuckCount++;

                    if (_watchdogState.stuckCount % 3 === 0) {
                        console.warn(
                            `⚠️ Watchdog: ciclos congelados en ${cycles} ` +
                            `durante ${(sinceLastChange / 1000).toFixed(0)}s ` +
                            `(${_watchdogState.stuckCount} avisos)`
                        );
                    }

                    if (_watchdogState.stuckCount >= 3) {
                        console.error('🚨 Watchdog: sistema congelado. Forzando desbloqueo.');
                        _watchdogState.totalTriggered++;

                        try {
                            if (emergency) {
                                systemCore._forceExitEmergency?.('watchdog') ||
                                systemCore.resetEmergency?.();
                            }
                            systemCore.systemState.emergency = false;
                            systemCore.isRunning = true;
                            systemCore._emergencyRetries = 0;
                        } catch (e) {
                            console.error('Error en watchdog:', e.message);
                        }

                        _watchdogState.stuckCount = 0;
                        _watchdogState.lastCycleChangeAt = now;

                        systemCore.dispatchEvent?.('watchdog_triggered', {
                            cycles,
                            at: now,
                        });
                    }
                }
            } else {
                _watchdogState.stuckCount = 0;
                _watchdogState.cyclesLastSeen = cycles;
                _watchdogState.lastCycleChangeAt = now;
            }
        } catch (_) {}
    }, 10000);
    if (watchdogInterval.unref) watchdogInterval.unref();

    // [FIX heap-watchdog] Umbrales realistas para 50M sinapsis (~1.4GB arrayBuffers base).
    // Un delta de 50MB o un heap absoluto de 800MB es normal tras cada pruning.
    const heapGrowthMB = Number(process.env.WATCHDOG_HEAP_GROWTH_MB) || 300;
    const heapAbsoluteThresholdMB = Number(process.env.WATCHDOG_HEAP_ABSOLUTE_THRESHOLD_MB) || 1800;
    const heapRatioTrigger = Number(process.env.WATCHDOG_HEAP_RATIO_TRIGGER) || 0.85;

    console.log(`🐕 Heap watchdog: growth=${heapGrowthMB}MB, absolute=${heapAbsoluteThresholdMB}MB, interval=15s`);

    heapWatchdogInterval = setInterval(() => {
        try {
            const mem = process.memoryUsage();
            const heapMB = mem.heapUsed / 1024 / 1024;
            const arrayBuffersMB = mem.arrayBuffers / 1024 / 1024;
            const growth = heapMB - _watchdogState.lastHeapMB;

            let forceGC = false;
            let reason = null;

            const heapRatio = mem.heapTotal > 0 ? (mem.heapUsed / mem.heapTotal) : 0;

            if (growth > heapGrowthMB && heapRatio > heapRatioTrigger) {
                _watchdogState.heapAlerts++;
                console.warn(
                    `⚠️ Watchdog heap: creció ${growth.toFixed(1)}MB ` +
                    `(actual ${heapMB.toFixed(0)}MB, ratio ${(heapRatio*100).toFixed(0)}%, ` +
                    `arrayBuffers ${arrayBuffersMB.toFixed(0)}MB, alerts ${_watchdogState.heapAlerts})`
                );

                if (_watchdogState.heapAlerts >= 3) {
                    forceGC = true;
                    reason = `growth_alerts_${_watchdogState.heapAlerts}`;
                }
            } else if (growth < 0 || heapRatio <= heapRatioTrigger) {
                _watchdogState.heapAlerts = 0;
            }

            if (!forceGC && heapMB > heapAbsoluteThresholdMB) {
                forceGC = true;
                reason = `absolute_${heapMB.toFixed(0)}MB`;
            }

            if (forceGC) {
                console.error(`🚨 Watchdog heap: forzando GC (${reason})`);
                _watchdogState.totalGCForced++;
                _watchdogState.heapAlerts = 0;

                if (typeof global.gc === 'function') {
                    try {
                        const beforeMB = heapMB;
                        global.gc();
                        const after = process.memoryUsage();
                        const afterMB = after.heapUsed / 1024 / 1024;
                        const freed = beforeMB - afterMB;

                        _watchdogState.lastGCAt = Date.now();
                        _watchdogState.lastGCFreedMB = +freed.toFixed(2);

                        console.log(
                            `✅ GC forzado: liberó ${freed.toFixed(1)}MB ` +
                            `(${beforeMB.toFixed(0)} → ${afterMB.toFixed(0)}MB)`
                        );

                        systemCore.dispatchEvent?.('watchdog_gc_forced', {
                            beforeMB: +beforeMB.toFixed(1),
                            afterMB: +afterMB.toFixed(1),
                            freedMB: +freed.toFixed(1),
                            reason,
                            at: Date.now(),
                        });
                    } catch (e) {
                        console.warn('GC falló:', e.message);
                    }
                } else {
                    console.warn('⚠️ GC no disponible. Arranca con --expose-gc');
                }
            }

            _watchdogState.lastHeapMB = heapMB;
        } catch (_) {}
    }, 60000);
    if (heapWatchdogInterval.unref) heapWatchdogInterval.unref();

    // ============================================================
    // [V7.4.8] FIX CRÍTICO: ERROR HANDLER + 404 AL FINAL
    // ============================================================
    
// ============================================================
// [V1.1] SNN-LM: Enseñanza, generación y stats
// ============================================================
app.post('/api/teach', requireAdmin, async (req, res) => {
    try {
        const { input, output, weight = 1.0 } = req.body;
        if (!input || !output) {
            return res.status(400).json({ error: 'input y output requeridos' });
        }

        // Buscar SNN en múltiples sitios
        const snn = systemCore.snnLanguageModel
            || systemCore.modules?.get('snnLanguageModel')
            || systemCore.internalAI?.snnLanguageModel;

        if (!snn?.learn) {
            return res.status(503).json({
                error: 'SNN no disponible',
                debug: {
                    hasSnnLanguageModel: !!systemCore.snnLanguageModel,
                    hasModule: !!systemCore.modules?.get('snnLanguageModel'),
                    hasInternalAI: !!systemCore.internalAI?.snnLanguageModel,
                    modulesKeys: [...(systemCore.modules?.keys() || [])],
                }
            });
        }

        const result = await snn.learn({ input, output, weight });
        res.json({ success: true, result, stats: snn.getMetrics?.() || {} });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});

app.post('/api/generate', requireAdmin, async (req, res) => {
    try {
        const { seed, maxTokens = 30, topK = 5 } = req.body;
        if (!seed) return res.status(400).json({ error: 'seed requerido' });

        const snn = systemCore.snnLanguageModel
            || systemCore.modules?.get('snnLanguageModel')
            || systemCore.internalAI?.snnLanguageModel;

        if (!snn?.generate) {
            return res.status(503).json({ error: 'SNN no disponible' });
        }

        const result = await snn.generate(seed, { maxTokens, topK });
        res.json({ success: true, result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/snn/stats', (req, res) => {
    const snn = systemCore.snnLanguageModel
        || systemCore.modules?.get('snnLanguageModel')
        || systemCore.internalAI?.snnLanguageModel;

    res.json({
        success: !!snn,
        available: !!snn,
        location: {
            systemCore: !!systemCore.snnLanguageModel,
            modules: !!systemCore.modules?.get('snnLanguageModel'),
            internalAI: !!systemCore.internalAI?.snnLanguageModel,
        },
        modulesKeys: [...(systemCore.modules?.keys() || [])],
        hasNeuralArchitect: !!systemCore.neuralArchitect,
        hasNeuralSubstrate: !!systemCore.neuralSubstrate,
        hasInternalAI: !!systemCore.internalAI,
        internalAIHasArchitect: !!systemCore.internalAI?.neuralArchitect,
        stats: snn?.getMetrics?.() || null,
        state: snn?.getState?.() || null,
    });
});


// [DEBUG TEMPORAL] Diagnóstico del SNN
app.get('/api/snn/debug', async (req, res) => {
    try {
        const snn = systemCore.snnLanguageModel;
        const bridge = languageNeuralBridge;
        
        const word = req.query.word || 'hola';
        
        // Test 1: ¿comprehendToSpikes funciona?
        const before = bridge.wordVectors.size;
        const ok = bridge.comprehendToSpikes(word, 20.0);
        const currents = bridge.flush();
        
        // Test 2: ¿predictNext devuelve algo?
        const pred = snn?.predictNext ? snn.predictNext(word, { topK: 10 }) : null;
        
        // Test 3: ¿Está la palabra en el vocabulario?
        const inVocab = bridge.wordVectors.has(word);
        const wordVec = inVocab ? Array.from(bridge.wordVectors.get(word) || []).slice(0, 10) : null;
        
        // Test 4: ¿Qué población existe?
        const populations = [];
        if (snn?._substrate?.populations) {
            for (const [name, pop] of snn._substrate.populations) {
                populations.push({ name, start: pop.start, count: pop.count || pop.size || 0 });
            }
        }
        
        res.json({
            word,
            inVocab,
            wordVecLength: wordVec?.length || 0,
            wordVecSample: wordVec,
            comprehendOk: ok,
            currentsSize: currents?.size || 0,
            currentsSample: currents ? [...currents.entries()].slice(0, 5) : [],
            predictResult: pred,
            bridgeSize: bridge.wordVectors.size,
            bridgeAfterSize: bridge.wordVectors.size - before,
            populations: populations.slice(0, 10),
            substrateSpikesCurrent: snn?._substrate?.spikesCurrent?.length || 0,
            substrateDopamina: snn?._substrate?.modulators?.dopamina,
        });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});


// [DEBUG TEMPORAL] Probar LanguageSystem.generate()
app.post('/api/language/generate', async (req, res) => {
    try {
        const { intent, maxTokens = 20 } = req.body;
        if (!intent) return res.status(400).json({ error: 'intent requerido' });
        
        const ls = systemCore.modules.get('languageSystem');
        if (!ls?.generate) {
            return res.status(503).json({ error: 'LanguageSystem no disponible' });
        }
        
        const result = await ls.generate(intent, { maxTokens });
        res.json({ success: true, result });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});

app.get('/api/language/stats', (req, res) => {
    const ls = systemCore.modules.get('languageSystem');
    res.json({
        success: !!ls,
        stats: ls?.getStats?.() || null,
        methods: ls ? Object.getOwnPropertyNames(Object.getPrototypeOf(ls)).filter(m => !m.startsWith('_')) : [],
    });
});


app.post('/api/snn/rebuild-vectors', async (req, res) => {
    try {
        const bridge = languageNeuralBridge;
        const result = await bridge.rebuildVectors();
        res.json({ success: true, result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


app.post('/api/snn/regenerate-vocab', async (req, res) => {
    try {
        const bridge = languageNeuralBridge;
        
        const before = bridge.wordVectors.size;
        const words = [...bridge.wordFreq.keys()];
        
        // LIMPIAR todo
        bridge.wordVectors.clear();
        
        // REGENERAR con _encodeWord (crea Uint8Array(128))
        let regenerated = 0;
        for (const word of words) {
            bridge._encodeWord(word);
            regenerated++;
        }
        
        // Verificar
        const sample = ['hola', 'estoy', 'bien'];
        const verification = {};
        for (const w of sample) {
            const vec = bridge.wordVectors.get(w);
            verification[w] = {
                type: vec?.constructor?.name,
                length: vec?.length,
                activeBits: vec ? Array.from(vec).filter(x => x > 0).length : 0,
            };
        }
        
        res.json({
            success: true,
            before,
            after: bridge.wordVectors.size,
            regenerated,
            verification,
        });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});


app.get('/api/snn/step-test', async (req, res) => {
    try {
        const word = req.query.word || 'hola';
        const snn = systemCore.snnLanguageModel;
        if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
        
        const bridge = languageNeuralBridge;
        const sub = snn._substrate;
        
        const initial = {
            tick: sub.tick,
            spikes: sub.spikesCurrent?.length || 0,
            dopamina: sub.modulators?.dopamina,
        };
        
        bridge.comprehendToSpikes(word, 20.0);
        const currents = bridge.flush();
        
        const steps = [];
        for (let i = 0; i < 20; i++) {
            sub.step(null, i === 0 ? currents : null);
            steps.push({
                step: i,
                tick: sub.tick,
                spikes: sub.spikesCurrent?.length || 0,
            });
        }
        
        // Test: forzar corrientes más altas
        bridge.comprehendToSpikes(word, 10.0);
        const strongCurrents = bridge.flush();
        
        const stepsStrong = [];
        for (let i = 0; i < 20; i++) {
            sub.step(null, i === 0 ? strongCurrents : null);
            stepsStrong.push({
                step: i,
                tick: sub.tick,
                spikes: sub.spikesCurrent?.length || 0,
            });
        }
        
        res.json({
            word,
            initial,
            currents: { size: currents.size, weight: 1.0 },
            stepsNormal: steps.filter((_, i) => i < 3 || i === 19),
            currentsStrong: { size: strongCurrents.size, weight: 10.0 },
            stepsStrong: stepsStrong.filter((_, i) => i < 3 || i === 19),
        });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});


app.get('/api/snn/predict-debug', async (req, res) => {
    try {
        const word = req.query.word || 'hola';
        const snn = systemCore.snnLanguageModel;
        if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
        
        const bridge = languageNeuralBridge;
        
        // Estado antes
        const before = {
            dopamina: snn._substrate.modulators.dopamina,
            tick: snn._substrate.tick,
            spikes: snn._substrate.spikesCurrent?.length || 0,
        };
        
        // Forzar dopamina neutra
        snn._substrate.modulators.dopamina = 0.5;
        
        // Predict
        const pred = snn._predictFromWord(word, { topK: 10, ticks: 10 });
        
        // Estado después
        const after = {
            dopamina: snn._substrate.modulators.dopamina,
            tick: snn._substrate.tick,
            spikes: snn._substrate.spikesCurrent?.length || 0,
        };
        
        // Restaurar
        snn._substrate.modulators.dopamina = before.dopamina;
        
        res.json({
            word,
            before,
            after,
            candidates: pred.candidates,
            chosen: pred.chosen,
            score: pred.score,
            wordVecInfo: {
                exists: bridge.wordVectors.has(word),
                type: bridge.wordVectors.get(word)?.constructor?.name,
                length: bridge.wordVectors.get(word)?.length,
                activeBits: bridge.wordVectors.get(word) 
                    ? Array.from(bridge.wordVectors.get(word)).filter(x => x > 0).length 
                    : 0,
            },
        });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});


app.post('/api/snn/train-corpus', async (req, res) => {
    try {
        const snn = systemCore.snnLanguageModel;
        if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
        
        const { limit = 100, epochs = 1 } = req.body;
        const fs = await import('fs');
        const path = '/app/exports/training/corpus.jsonl';
        
        if (!fs.existsSync(path)) {
            return res.status(404).json({ error: 'corpus.jsonl no existe' });
        }
        
        const lines = fs.readFileSync(path, 'utf8').split('\n').filter(l => l.trim());
        const toProcess = lines.slice(0, Math.min(limit, lines.length));
        
        let trained = 0;
        let transitions = 0;
        let errors = 0;
        
        for (const line of toProcess) {
            try {
                const ex = JSON.parse(line);
                const text = (ex.userMessage || '') + ' ' + (ex.output || '');
                if (text.trim().length < 5) continue;
                
                const tokens = text.toLowerCase()
                    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                    .replace(/[^a-z0-9\s]/g, ' ')
                    .split(/\s+/).filter(w => w.length >= 2 && w.length <= 40);
                
                if (tokens.length < 2) continue;
                
                const result = await snn.trainSequence(tokens, { epochs });
                transitions += result.transitions || 0;
                trained++;
            } catch (e) {
                errors++;
            }
        }
        
        res.json({
            success: true,
            trained,
            transitions,
            errors,
            stats: snn.getMetrics(),
        });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});


app.get('/api/snn/output-ranking', async (req, res) => {
    try {
        const word = req.query.word || 'hola';
        const snn = systemCore.snnLanguageModel;
        if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
        
        const bridge = languageNeuralBridge;
        const sub = snn._substrate;
        
        bridge.comprehendToSpikes(word, 20.0);
        const currents = bridge.flush();
        
        let maxSpikes = 0;
        let bestStep = 0;
        for (let i = 0; i < 20; i++) {
            sub.step(null, i === 0 ? currents : null);
            const s = sub.spikesCurrent?.length || 0;
            if (s > maxSpikes) { maxSpikes = s; bestStep = i; }
        }
        
        const pool = sub.populations.get('language_output');
        const spikes = sub.spikesCurrent || [];
        
        let spikesInOutput = 0;
        if (pool) {
            const start = pool.start;
            const end = pool.start + (pool.count || pool.size || 0);
            for (const idx of spikes) {
                if (idx >= start && idx < end) spikesInOutput++;
            }
        }
        
        const decoded = bridge.decodeFromSpikes();
        
        res.json({
            word,
            totalSpikes: spikes.length,
            maxSpikes,
            bestStep,
            spikesInOutput,
            poolExists: !!pool,
            poolInfo: pool ? { start: pool.start, count: pool.count || pool.size } : null,
            decoded,
            wordVectorsSize: bridge.wordVectors.size,
        });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});

app.post('/api/snn/save-checkpoint', async (req, res) => {
    try {
        const snn = systemCore.modules.get('snnLanguageModel') || systemCore.snnLanguageModel;
        if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
        
        // Solo guardar desde el SNN (que tiene transitions)
        const result = await snn.saveCheckpoint('/app/exports/lang-neural/vocab-checkpoint.json');
        
        res.json({
            success: true,
            snn: result,
            vocabSize: snn.getMetrics()?.vocabSize,
            transitions: snn._transitions?.size || 0,
        });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});

app.get('/api/snn/debug-predict', async (req, res) => {
    try {
        const word = req.query.word || 'hola';
        const snn = systemCore.snnLanguageModel;
        if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
        
        const bridge = languageNeuralBridge;
        const sub = snn._substrate;
        
        // Reset dopamina
        const originalDopa = sub.modulators.dopamina;
        sub.modulators.dopamina = 0.5;
        
        // 1. Codificar con replicas
        const ok = bridge.comprehendToSpikes(word, 20.0, 2000);
        
        // 2. Flush
        const currents = bridge.flush();
        
        // 3. Estado antes
        const before = {
            ok,
            currentsSize: currents.size,
            currentsSample: currents ? [...currents.entries()].slice(0, 5) : [],
            spikesBefore: sub.spikesCurrent?.length || 0,
        };
        
        // 4. Step × 10
        const steps = [];
        const poolOut = sub.populations.get('language_output');
        for (let i = 0; i < 10; i++) {
            sub.step(null, i === 0 ? currents : null);
            const allSpikes = sub.spikesCurrent?.length || 0;
            let outSpikes = 0;
            if (poolOut && sub.spikesCurrent) {
                const start = poolOut.start;
                const end = start + (poolOut.count || poolOut.size || 0);
                for (const idx of sub.spikesCurrent) {
                    if (idx >= start && idx < end) outSpikes++;
                }
            }
            steps.push({ step: i, allSpikes, outSpikes });
        }
        
        // 5. Leer output
        const candidates = snn._readOutputRanking(10);
        const decoded = bridge.decodeFromSpikes();
        
        // Restaurar
        sub.modulators.dopamina = originalDopa;
        
        res.json({
            word,
            before,
            steps,
            candidates,
            decoded,
            poolOutExists: !!poolOut,
            poolOutInfo: poolOut ? { start: poolOut.start, count: poolOut.count || poolOut.size } : null,
        });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});

// [FASE 1] API de conocimiento del SNN
app.get('/api/snn/knowledge', (req, res) => {
    const snn = systemCore.snnLanguageModel;
    if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
    
    res.json({
        success: true,
        stats: snn.getTransitionStats(),
        vocabularySize: snn.getVocabulary().length,
        transitionsSize: snn.getTransitions().length,
    });
});

app.get('/api/snn/vocabulary', (req, res) => {
    const snn = systemCore.snnLanguageModel;
    if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
    
    const limit = parseInt(req.query.limit) || 50;
    const vocab = snn.getVocabulary()
        .sort((a, b) => b.frequency - a.frequency)
        .slice(0, limit);
    
    res.json({ success: true, count: vocab.length, vocabulary: vocab });
});

app.get('/api/snn/transitions', (req, res) => {
    const snn = systemCore.snnLanguageModel;
    if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
    
    const limit = parseInt(req.query.limit) || 50;
    const transitions = snn.getTransitions()
        .sort((a, b) => b.count - a.count)
        .slice(0, limit);
    
    res.json({ success: true, count: transitions.length, transitions });
});

app.get('/api/snn/cooccurrence/:word', (req, res) => {
    const snn = systemCore.snnLanguageModel;
    if (!snn) return res.status(503).json({ error: 'SNN no disponible' });
    
    const word = req.params.word;
    res.json({
        success: true,
        word,
        frequency: snn.getWordFrequency(word),
        outgoing: snn.getCooccurrence(word),
        incoming: snn.getPredecessors(word),
    });
});

app.post('/api/sal/extract-from-snn', async (req, res) => {
    try {
        const sal = systemCore.modules.get('SAL');
        if (!sal?.extractSymbolsFromSNN) {
            return res.status(503).json({ error: 'SAL no disponible o sin método' });
        }
        const result = await sal.extractSymbolsFromSNN();
        res.json({ success: true, result });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});

// [FASE 2] CWM extrae reglas de SAL
app.post('/api/cwm/extract-from-sal', async (req, res) => {
    try {
        const cwm = systemCore.modules.get('CWM');
        if (!cwm?.extractRulesFromSAL) {
            return res.status(503).json({ error: 'CWM no disponible' });
        }
        const result = await cwm.extractRulesFromSAL();
        res.json({ success: true, result });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});

// Ver reglas de lenguaje
app.get('/api/cwm/language-rules', (req, res) => {
    try {
        const cwm = systemCore.modules.get('CWM');
        if (!cwm) return res.status(503).json({ error: 'CWM no disponible' });
        
        const rules = [];
        for (const [id, edge] of cwm.edges) {
            if (edge.context === 'language') {
                rules.push({
                    id,
                    cause: edge.cause,
                    effect: edge.effect,
                    strength: edge.strength,
                    observations: edge.observations,
                    context: edge.context,
                });
            }
        }
        
        res.json({
            success: true,
            count: rules.length,
            totalEdges: cwm.edges.size,
            rules,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/snn/build-embeddings', async (req, res) => {
    try {
        const snn = systemCore.modules.get('snnLanguageModel') || systemCore.snnLanguageModel;
        if (!snn?._buildSemanticEmbeddings) {
            return res.status(503).json({ error: 'SNN no disponible' });
        }
        const result = snn._buildSemanticEmbeddings();
        res.json({ success: true, result });
    } catch (err) {
        res.status(500).json({ error: err.message, stack: err.stack });
    }
});
app.use((err, req, res, next) => {
        console.error('❌ Express error:', err.message);
        if (res.headersSent) return next(err);
        errorResponse(res, err, err.status || 500);
    });

// [AUTONOMÍA CONSCIENTE] Estado neuroquímico + capacidad
app.get('/api/autonomy/neuro', (req, res) => {
    try {
        const autonomy = systemCore.modules.get('autonomy');
        res.json({
            ok: true,
            neuro: autonomy?._neuro || null,
            cfg: autonomy?._neuroCfg || null,
            shouldInitiate: typeof autonomy?._shouldInitiate === 'function'
                ? autonomy._shouldInitiate()
                : null,
            chooseAction: typeof autonomy?._chooseAction === 'function'
                ? autonomy._chooseAction()
                : null,
        });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});


    app.use((req, res) => {
        res.status(404).json({ success: false, error: 'Endpoint no encontrado' });
    });

    console.log('🚫 Error handler + 404 registrados al final (después de TODAS las rutas)');
    console.log('🐕 Watchdogs activos (ciclos + heap agresivo)');
}

async function _restoreCoreCounters() {
    try {
        if (typeof systemCore.restoreCountersFromSnapshot !== 'function') {
            console.warn('⚠️ systemCore.restoreCountersFromSnapshot no disponible');
            return;
        }
        const result = await systemCore.restoreCountersFromSnapshot();
        if (result?.restored) {
            console.log(
                `✅ Contadores restaurados desde ${result.source} ` +
                `(ciclos: ${result.cycleCount}, simTime: ${result.simTime})`
            );
        } else if (result?.snapshotFound) {
            console.log(
                `📭 Snapshot encontrado (${result.source}) pero sin contadores útiles. ` +
                `Flag countersRestoredAt activo igualmente.`
            );
        } else {
            console.log('📭 Sin snapshot previo. Sistema arranca desde cero.');
        }
    } catch (err) {
        console.warn('⚠️ No se pudieron restaurar contadores:', err.message);
    }
}

app.get('/api/debug/subscriptions', requireAdmin, (req, res) => {
    try {
        const typeFilter = req.query.type || null;
        const detail = req.query.detail === 'full';
        const labelsOnly = req.query.labels === '1' || req.query.labels === 'true';

        if (!eventBus) {
            return res.status(503).json({
                success: false,
                error: 'EventBus no disponible',
            });
        }

        if (labelsOnly) {
            return res.json({
                success: true,
                mode: 'labels',
                labels: eventBus.getLabelSummary(),
                totalSubscriptions:
                    eventBus.getState().totalSubscriptions,
                timestamp: Date.now(),
            });
        }

        if (typeFilter) {
            const subscribers = eventBus.getSubscribersFor(typeFilter);
            return res.json({
                success: true,
                mode: 'type',
                ...subscribers,
                timestamp: Date.now(),
            });
        }

        if (detail) {
            return res.json({
                success: true,
                mode: 'full',
                ...eventBus.inspectSubscriptions(),
                labels: eventBus.getLabelSummary(),
                metrics: eventBus.getState(),
                timestamp: Date.now(),
            });
        }

        return res.json({
            success: true,
            mode: 'summary',
            subscriptions: eventBus.getSubscriptions(),
            labels: eventBus.getLabelSummary(),
            metrics: eventBus.getState(),
            timestamp: Date.now(),
        });
    } catch (error) {
        errorResponse(res, error);
    }
});

// ============================================================
// ARRANQUE
// ============================================================

const server = (async () => {
    try {
        await startBrain();
    } catch (err) {
        console.error('❌ FALLÓ startBrain. Abortando arranque.', err.message);
        console.error(err.stack);

        try {
            _bootTracker.errors = (_bootTracker.errors || []).slice(-30);
            _bootTracker.errors.push({
                type: 'startBrainFailure',
                message: err.message,
                stack: err.stack?.split('\n').slice(0, 10),
                at: Date.now(),
                bootId: BOOT_ID,
            });
            _writeTracker();
        } catch (_) {}

        process.exit(1);
    }


app.listen(PORT, HOST, () => {
        console.log(`
╔══════════════════════════════════════════════════════════╗
║   🧠 CEREBRO DIGITAL V7.4.12 — API CORRIENDO             ║
║   📡 http://${HOST}:${String(PORT).padEnd(5)}                              ║
║   🖥️  http://${HOST}:${String(PORT).padEnd(5)}/  (UI ÚNICA)                 ║
║   💓 /api/ping    (healthcheck ligero)                    ║
║   🔍 /api/health  💬 POST /api/chat (con imágenes+loc)    ║
║   🫀 /api/life    (estabilidad + memory footprint)        ║
║   🆔 /api/session  (persistencia de chats)                ║
║   🔬 /api/neural/*  🧠 /api/internal-ai/*                 ║
║   🎭 /api/initiative/*  🎯 /api/selfcore/*                ║
║   🌌 /api/yo/*  🌊 /api/yo/stream                         ║
║   📍 /api/location/*  (consent + update + state)          ║
║   🧠 /api/reasoning/*  (SAL, WM2, CWM, HP, VC, AR, ML)    ║
║   👁️  /api/blackboard/*  (observer + insights + sessions)  ║
║   👤 /api/user-reasoner/* (razonamiento por sesión)       ║
║   💭 /api/autonomy/*  (autonomía conversacional)          ║
║   🧩 /api/brain/*  (BrainRoutes)                          ║
║   🔮 /api/self/*  /api/coherence/*                        ║
║   💭 /api/thoughts/*  (pensamiento composicional)         ║
║   🛠️  /api/scripts/*  (dashboard de scripts)              ║
║   🧹 /api/life/clean-caches (admin)                       ║
║   🔍 /api/debug/subscriptions  (quién escucha qué)        ║
║   🎓 /api/training/*  (corpus + style mining)             ║
║   🎛️  /api/apicc/*  (API Control Center + tools)          ║
║   Env: ${NODE_ENV.padEnd(48)}║
║   Neural: ${(process.env.NEURAL_SCALE || 'medium').padEnd(45)}║
║   Chat body limit: ${CHAT_BODY_LIMIT.padEnd(37)}║
║   Location: ${(process.env.LOCATION_AWARENESS_ENABLED !== 'false' ? 'ON' : 'OFF').padEnd(45)}║
║   Curiosity: ${(process.env.LOCATION_CURIOSITY_ENABLED !== 'false' ? 'ON' : 'OFF').padEnd(44)}║
║   Observer: ${(process.env.BB_OBSERVER_ENABLED !== 'false' ? 'ON' : 'OFF').padEnd(46)}║
║   UserReasoner: ${(process.env.USER_REASONER_ENABLED !== 'false' ? 'ON' : 'OFF').padEnd(42)}║
║   Autonomy: ${(process.env.AUTONOMY_ENABLED !== 'false' ? 'ON' : 'OFF').padEnd(45)}║
║   ${ADMIN_TOKEN ? '🔒 Rutas admin protegidas' : '⚠️  ADMIN_TOKEN no configurado (modo dev)'}                          ║
║   ${PEER_TOKEN ? '🔒 Peers protegidos' : '⚠️  PEER_TOKEN no configurado (modo dev)'}                            ║
║   Boot: ${BOOT_ID.padEnd(50)}║
╚══════════════════════════════════════════════════════════╝
        `);
    });
})();

server.catch((err) => {
    console.error('❌ Error fatal al arrancar el servidor:', err);
    process.exit(1);
});

let serverInstance = null;
server.then(s => { serverInstance = s; }).catch(() => {});

// ============================================================
// SHUTDOWN ENDURECIDO
// ============================================================

let shuttingDown = false;

async function _shutdownPhase(name, fn, timeoutMs = 5000) {
    try {
        await Promise.race([
            Promise.resolve().then(fn),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`${name} timeout (${timeoutMs}ms)`)), timeoutMs).unref?.()
            ),
        ]);
        return { ok: true };
    } catch (err) {
        console.warn(`⚠️ Shutdown fase "${name}" falló: ${err.message}`);
        return { ok: false, error: err.message };
    }
}

async function shutdown(reason, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;

    const uptime = (Date.now() - BOOT_AT) / 1000;
    const cycles = systemCore?.cycleCount || 0;
    const simTime = systemCore?.systemTime || 0;
    const pending = systemCore?._pendingPersistCount?.() || 0;

    console.log(`\n${'═'.repeat(64)}`);
    console.log(`🛑 SHUTDOWN ${BOOT_ID}`);
    console.log(`   Razón:       ${reason}`);
    console.log(`   Uptime:      ${uptime.toFixed(1)}s`);
    console.log(`   Exit code:   ${exitCode}`);
    console.log(`   Ciclos:      ${cycles}`);
    console.log(`   SimTime:     ${simTime.toFixed(1)}`);
    console.log(`   Heap:        ${(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)}MB`);
    console.log(`   PersistOps:  ${pending} pendientes`);
    console.log(`${'═'.repeat(64)}\n`);

    try {
        _bootTracker.lastShutdown = {
            bootId: BOOT_ID,
            reason,
            exitCode,
            uptime,
            cycles,
            simTime,
            at: Date.now(),
        };
        _writeTracker();
    } catch (_) {}

    if (exitCode !== 0) {
        await _saveEmergencySnapshot(`shutdown:${reason}`);
    }

    if (brainInterval) clearInterval(brainInterval);
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    if (neuralPersistInterval) clearInterval(neuralPersistInterval);
    if (selfCorePersistInterval) clearInterval(selfCorePersistInterval);
    if (watchdogInterval) clearInterval(watchdogInterval);
    if (heapWatchdogInterval) clearInterval(heapWatchdogInterval);

    for (const client of initiativeClients) {
        try { client.res.end(); } catch (_) {}
    }
    initiativeClients.clear();

    for (const client of yoClients) {
        try { client.res.end(); } catch (_) {}
    }
    yoClients.clear();

    for (const client of scriptStreamClients) {
        try { client.res.end(); } catch (_) {}
    }
    scriptStreamClients.clear();

    // [V7.4.12] Cerrar SSE de autonomía
    for (const [sid, clients] of autonomyClients) {
        for (const client of clients) {
            try { client.res.end(); } catch (_) {}
        }
    }
    autonomyClients.clear();

    try { thoughtPipeline.stop(); } catch (_) {}

    await _shutdownPhase('trainingCorpus.shutdown', async () => {
        if (trainingCorpus?.shutdown) {
            await trainingCorpus.shutdown();
        }
    }, 5000);

    await _shutdownPhase('styleMiner.shutdown', async () => {
        if (styleMiner?.shutdown) {
            await styleMiner.shutdown();
        }
    }, 3000);

    await _shutdownPhase('locationAwareness.flush', async () => {
        const la = systemCore.modules.get('locationAwareness');
        if (la && typeof la._persistDirty === 'function') {
            la._lastPersistAt = 0;
            await la._persistDirty();
        }
    }, 3000);

    await _shutdownPhase('flushPendingPersistence', () =>
        systemCore.flushPendingPersistence(), 8000
    );

    const flushes = [
        { name: 'memory', module: 'memory', fn: 'forceFlush' },
        { name: 'otherModel', module: 'otherModel', fn: 'forceFlush' },
        { name: 'recognitionSystem', module: 'recognitionSystem', fn: 'forceFlush' },
        { name: 'communityProtocol', module: 'communityProtocol', fn: 'forceFlush' },
        { name: 'SAL', module: 'SAL', fn: '_maybePersist' },
        { name: 'CWM', module: 'CWM', fn: 'forceFlush' },
        { name: 'HP', module: 'HP', fn: 'forceFlush' },
        { name: 'VC', module: 'VC', fn: 'forceFlush' },
        { name: 'AR', module: 'AR', fn: 'forceFlush' },
        { name: 'ML', module: 'ML', fn: 'forceFlush' },
        { name: 'blackboardObserver', module: 'blackboardObserver', fn: 'forceFlush' },
    ];

    await Promise.allSettled(
        flushes.map(f => _shutdownPhase(`flush ${f.name}`, async () => {
            const mod = systemCore.modules.get(f.module);
            if (mod?.[f.fn]) {
                await mod[f.fn]();
            }
        }, 5000))
    );

    await _shutdownPhase('userReasoner.finalSnapshot', async () => {
        const ur = systemCore.modules.get('userReasoner');
        if (!ur || !systemCore.database?.isInitialized) return;
        try {
            const data = ur.exportData();
            const json = JSON.stringify(data);
            await systemCore.database.saveSnapshot('user_reasoner_state', json, {
                timestamp: Date.now(),
                simTime: systemCore.systemTime,
                metadata: {
                    sessionsCount: data.sessionsCount || 0,
                    messagesIngested: data.metrics?.messagesIngested || 0,
                    reason,
                },
            });
            console.log(
                `👤 UserReasoner: snapshot final guardado ` +
                `(${data.sessionsCount || 0} sesiones, ` +
                `${data.metrics?.messagesIngested || 0} mensajes)`
            );
        } catch (err) {
            console.warn(`⚠️ UserReasoner snapshot final falló: ${err.message}`);
        }
    }, 4000);

    // ============================================================
    // [V7.4.12] AUTONOMY — snapshot final
    // ============================================================
    await _shutdownPhase('autonomy.finalSnapshot', async () => {
        const aut = systemCore.modules.get('autonomy');
        if (!aut || !systemCore.database?.isInitialized) return;
        try {
            const data = aut.exportData();
            const json = JSON.stringify(data);
            await systemCore.database.saveSnapshot('autonomy_state', json, {
                timestamp: Date.now(),
                simTime: systemCore.systemTime,
                metadata: {
                    sessionsCount: data.sessionsCount || 0,
                    pendingTotal: data.totalPendingThoughts || 0,
                    reason,
                },
            });
            console.log(
                `💭 AutonomyModule: snapshot final guardado ` +
                `(${data.sessionsCount || 0} sesiones, ` +
                `${data.totalPendingThoughts || 0} pensamientos pendientes)`
            );
        } catch (err) {
            console.warn(`⚠️ AutonomyModule snapshot final falló: ${err.message}`);
        }
    }, 4000);

    await _shutdownPhase('yoPersistence.save', async () => {
        const yoPersistence = systemCore.modules.get('yoPersistence');
        if (yoPersistence) await yoPersistence.save();
    }, 8000);

    await _shutdownPhase('lastWill', async () => {
        const finitude = systemCore.modules.get('finitude');
        if (finitude) finitude.writeLastWill('shutdown');
    }, 3000);

    await _shutdownPhase('selfCoreFinalSnapshot', async () => {
        if (selfCore && systemCore.database?.isInitialized) {
            const state = selfCore.exportState();
            const json = JSON.stringify(state);
            if (typeof systemCore.database.saveSnapshot === 'function') {
                await systemCore.database.saveSnapshot('selfcore_state_shutdown', json, {
                    timestamp: Date.now(),
                    simTime: systemCore.systemTime,
                    metadata: {
                        reason,
                        selfIntensity: state.selfIntensity,
                        coherence: state.coherence,
                        cycleCount: systemCore.cycleCount,
                        slowCycleCount: systemCore.slowCycleCount,
                        simTime: systemCore.systemTime,
                    },
                });
            }
        }
    }, 5000);

    await _shutdownPhase('internalAI_thoughts', async () => {
        if (internalAI && systemCore.database?.isInitialized) {
            const thoughts = internalAI.drainPendingThoughts();
            for (const t of thoughts) {
                try { await systemCore.database.saveThought(t); } catch (_) {}
            }
            const neuralStats = systemCore.getNeuralStats();
            if (neuralStats?.substrate) {
                await systemCore.database.saveNeuralSnapshot({
                    tick: neuralStats.substrate.tick,
                    nNeurons: neuralStats.substrate.nNeurons,
                    nSynapses: neuralStats.substrate.nSynapses,
                    totalSpikes: neuralStats.substrate.totalSpikes,
                    meanSpikeRate: neuralStats.meanSpikeRate,
                    eiBalance: neuralStats.excitationInhibitionBalance,
                    oscillationBand: neuralStats.oscillationBand,
                    health: neuralStats.health,
                    sim_time: systemCore.systemTime,
                    timestamp: Date.now(),
                });
            }
        }
    }, 5000);

    await _shutdownPhase('conversationFlush', async () => {
        if (systemCore.database?.isInitialized) {
            const messages = conversationManager.drainAllPendingMessages();
            if (messages.length > 0) {
                await systemCore.database.saveConversationBatch(messages);
                console.log(`💬 Conversaciones final: ${messages.length} mensajes guardados`);
            }
        }
    }, 5000);

    await _shutdownPhase('databaseClose', async () => {
        if (systemCore.database) await systemCore.database.close();
    }, 8000);

    if (serverInstance) {
        await _shutdownPhase('httpClose', () => new Promise((resolve) => {
            serverInstance.close(() => resolve());
        }), 5000);
    }

    console.log('✅ Shutdown completado');
    process.exit(exitCode);
}

// ============================================================
// MANEJO DE SEÑALES Y ERRORES
// ============================================================

process.on('SIGTERM', async () => {
    try {
        const { autonomy } = await import('./src/modules/AutonomyModule.js');
        autonomy._saveCheckpoint();
        console.log('💾 AutonomyModule checkpoint guardado (SIGTERM)');
    } catch (_) {}
});

process.on('SIGINT', async () => {
    console.log('🛑 SIGINT recibido');
    await _saveEmergencySnapshot('SIGINT');
    shutdown('SIGINT', 0);
});

process.on('SIGTERM', async () => {
    console.log('🛑 SIGTERM recibido');
    await _saveEmergencySnapshot('SIGTERM');
    shutdown('SIGTERM', 0);
});

process.on('SIGUSR2', async () => {
    console.log('🔄 SIGUSR2 recibido (nodemon restart)');
    await _saveEmergencySnapshot('SIGUSR2');
    shutdown('SIGUSR2', 0);
});

process.on('uncaughtException', (error) => {
    const isFatal =
        error?.code === 'ERR_OUT_OF_MEMORY' ||
        error?.message?.includes('heap out of memory') ||
        error?.message?.includes('Maximum call stack') ||
        error?.code === 'EADDRINUSE';

    console.error('❌ Error no capturado:', error.message);
    if (error.stack) {
        console.error('   Stack:', error.stack.split('\n').slice(0, 5).join('\n   '));
    }
    console.error('   Fatal:', isFatal);

    try {
        _bootTracker.lastError = {
            message: error.message,
            stack: error.stack?.split('\n').slice(0, 10),
            at: Date.now(),
            bootId: BOOT_ID,
            fatal: isFatal,
        };
        _bootTracker.errors = (_bootTracker.errors || []).slice(-30);
        _bootTracker.errors.push(_bootTracker.lastError);
        _writeTracker();
    } catch (_) {}

    _saveEmergencySnapshot('uncaughtException').catch(() => {});

    if (isFatal) {
        console.error('💀 Error fatal confirmado. Cerrando.');
        shutdown('uncaughtException:fatal', 1);
    } else {
        console.warn('⚠️ Error no fatal. El sistema continúa.');
    }
});

process.on('unhandledRejection', (reason) => {
    const msg = reason?.message || String(reason);
    console.error('❌ Promesa rechazada no manejada:', msg);

    try {
        _bootTracker.errors = (_bootTracker.errors || []).slice(-30);
        _bootTracker.errors.push({
            type: 'unhandledRejection',
            message: msg,
            stack: reason?.stack?.split('\n').slice(0, 5),
            at: Date.now(),
            bootId: BOOT_ID,
        });
        _writeTracker();
    } catch (_) {}
});

process.on('exit', (code) => {
    if (code !== 0 && code !== 130 && code !== 143) {
        console.log(`🚪 Proceso saliendo con código ${code}`);
    }
});

export default app;
// ─── FIN server.js ──────────────────────────────────────────
