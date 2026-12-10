// src/core/DatabaseManager.js
// V7.0 — Base de datos con persistencia completa + capa de razonamiento.
//
// CAMBIOS V7.0:
//   - Migración v7: razonamiento_trazas, razonamiento_simbolos,
//     razonamiento_reglas, razonamiento_causal, razonamiento_planes,
//     razonamiento_verificaciones. Vista vista_razonamiento_resumen.
//   - Nuevos métodos de guardado y lectura para razonamiento.
//
// CAMBIOS V5.0 (conservados):
//   - Migración v6: memoria_motor, yo_otros_agentes, yo_pares.
//   - Índice único en memoria_emocional.contenido.
//   - saveMemoryBundle() para persistencia bulk.
//
// CAMBIOS V4.6 (conservados): migración v5, tablas dedicadas.

import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import { TUNING } from '../config/tuning.js';
// --- AÑADIR ESTA LÍNEA ---
import { systemCore } from './SystemCore.js';
// --------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================
// TIPOS RESERVADOS
// ============================================================
const RESERVED_THOUGHT_TYPES = new Set([
    'selfcore_state',
    'selfcore_state_shutdown',
    'yo_snapshot',
    'stakes_state',
    'day_summary',
    'last_will',
    'iniciativa_self',
    'iniciativa_outreach',
]);

const RESERVED_TYPE_TO_TABLE = {
    'selfcore_state': 'sistema_snapshots',
    'selfcore_state_shutdown': 'sistema_snapshots',
    'yo_snapshot': 'sistema_snapshots',
    'stakes_state': 'sistema_snapshots',
    'day_summary': 'sistema_resumenes_diarios',
    'last_will': 'sistema_testamentos',
    'iniciativa_self': 'sistema_telemetria',
    'iniciativa_outreach': 'sistema_telemetria',
};

// ============================================================
// MIGRACIONES
// ============================================================
const MIGRATIONS = [
    {
        version: 1,
        name: 'schema_base_v43',
        async run(db) {}
    },
    {
        version: 2,
        name: 'v44_internal_ai_tables',
        async run(db) {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS internal_kg_nodes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    concept TEXT UNIQUE NOT NULL,
                    kind TEXT DEFAULT 'generic',
                    weight REAL DEFAULT 0.4,
                    hits INTEGER DEFAULT 1,
                    created_at INTEGER,
                    updated_at INTEGER
                );
                CREATE TABLE IF NOT EXISTS internal_kg_edges (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    source TEXT NOT NULL,
                    relation TEXT NOT NULL,
                    target TEXT NOT NULL,
                    weight REAL DEFAULT 0.5,
                    count INTEGER DEFAULT 1,
                    created_at INTEGER,
                    updated_at INTEGER,
                    UNIQUE(source, relation, target)
                );
                CREATE INDEX IF NOT EXISTS idx_kg_nodes_weight ON internal_kg_nodes(weight DESC);
                CREATE INDEX IF NOT EXISTS idx_kg_edges_source ON internal_kg_edges(source);
                CREATE INDEX IF NOT EXISTS idx_kg_edges_target ON internal_kg_edges(target);

                CREATE TABLE IF NOT EXISTS internal_beliefs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    statement TEXT UNIQUE NOT NULL,
                    confidence REAL DEFAULT 0.5,
                    updated_at INTEGER,
                    created_at INTEGER
                );
                CREATE TABLE IF NOT EXISTS internal_narrative (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    started INTEGER, ended INTEGER, duration_ms INTEGER,
                    mood TEXT, dominant_drive TEXT, event_count INTEGER DEFAULT 0,
                    summary TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS internal_questions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    question TEXT UNIQUE NOT NULL,
                    opened_at INTEGER, resolved_at INTEGER, resolution TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_internal_beliefs_updated ON internal_beliefs(updated_at DESC);
                CREATE INDEX IF NOT EXISTS idx_internal_narrative_started ON internal_narrative(started DESC);
                CREATE INDEX IF NOT EXISTS idx_internal_questions_opened ON internal_questions(opened_at DESC);

                CREATE TABLE IF NOT EXISTS internal_broadcasts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    content TEXT NOT NULL, source TEXT, salience REAL,
                    sim_time REAL DEFAULT 0, timestamp INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_broadcasts_ts ON internal_broadcasts(timestamp DESC);
                CREATE INDEX IF NOT EXISTS idx_broadcasts_source ON internal_broadcasts(source);

                CREATE TABLE IF NOT EXISTS internal_surprises (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    modality TEXT, surprise REAL, top_surprise REAL,
                    timestamp INTEGER, sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_surprises_ts ON internal_surprises(timestamp DESC);

                CREATE TABLE IF NOT EXISTS internal_rpe (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    rpe REAL, reward REAL, expected REAL,
                    timestamp INTEGER, sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_rpe_ts ON internal_rpe(timestamp DESC);

                CREATE VIEW IF NOT EXISTS vista_internal_activity AS
                SELECT
                    (SELECT COUNT(*) FROM internal_kg_nodes) AS kg_nodes,
                    (SELECT COUNT(*) FROM internal_kg_edges) AS kg_edges,
                    (SELECT COUNT(*) FROM internal_beliefs) AS beliefs,
                    (SELECT COUNT(*) FROM internal_questions WHERE resolved_at IS NULL) AS open_questions,
                    (SELECT COUNT(*) FROM internal_broadcasts) AS broadcasts,
                    (SELECT COUNT(*) FROM internal_surprises
                        WHERE timestamp > (strftime('%s','now')*1000 - 3600000)) AS recent_surprises,
                    (SELECT AVG(rpe) FROM internal_rpe
                        WHERE timestamp > (strftime('%s','now')*1000 - 3600000)) AS avg_rpe_1h,
                    (SELECT COUNT(*) FROM cognitivo_pensamientos WHERE tipo = 'interno') AS internal_thoughts
            `);
        }
    },
    {
        version: 3,
        name: 'v45_neural_tables',
        async run(db) {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS neural_snapshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    tick INTEGER, n_neurons INTEGER, n_synapses INTEGER,
                    total_spikes INTEGER, mean_spike_rate REAL, ei_balance REAL,
                    oscillation_band TEXT, health REAL, timestamp INTEGER,
                    sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_neural_snapshots_ts ON neural_snapshots(timestamp DESC);
                CREATE INDEX IF NOT EXISTS idx_neural_snapshots_sim ON neural_snapshots(sim_time DESC);

                CREATE TABLE IF NOT EXISTS neural_activity (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    population TEXT NOT NULL, rate REAL DEFAULT 0,
                    rate_ema REAL DEFAULT 0, mean_v REAL DEFAULT -65,
                    spikes_window INTEGER DEFAULT 0, timestamp INTEGER,
                    sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_neural_activity_pop ON neural_activity(population, timestamp DESC);
                CREATE INDEX IF NOT EXISTS idx_neural_activity_ts ON neural_activity(timestamp DESC);

                CREATE TABLE IF NOT EXISTS neural_neurogenesis (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    population TEXT NOT NULL, new_neurons INTEGER,
                    reason TEXT, state_trigger TEXT, timestamp INTEGER,
                    sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_neural_neuro_ts ON neural_neurogenesis(timestamp DESC);

                CREATE TABLE IF NOT EXISTS neural_pruning (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    population TEXT, pruned_neurons INTEGER, reason TEXT,
                    mean_spike_rate REAL, timestamp INTEGER,
                    sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_neural_pruning_ts ON neural_pruning(timestamp DESC);

                CREATE TABLE IF NOT EXISTS neural_replay (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    pattern_size INTEGER, sleep_state TEXT,
                    hippocampus_activity REAL, cortex_activity REAL,
                    timestamp INTEGER, sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_neural_replay_ts ON neural_replay(timestamp DESC);

                CREATE VIEW IF NOT EXISTS vista_neural_resumen AS
                SELECT
                    (SELECT COUNT(*) FROM neural_snapshots) AS total_snapshots,
                    (SELECT n_neurons FROM neural_snapshots ORDER BY timestamp DESC LIMIT 1) AS current_neurons,
                    (SELECT n_synapses FROM neural_snapshots ORDER BY timestamp DESC LIMIT 1) AS current_synapses,
                    (SELECT total_spikes FROM neural_snapshots ORDER BY timestamp DESC LIMIT 1) AS total_spikes,
                    (SELECT AVG(mean_spike_rate) FROM neural_snapshots
                        WHERE timestamp > (strftime('%s','now')*1000 - 3600000)) AS avg_rate_1h,
                    (SELECT AVG(ei_balance) FROM neural_snapshots
                        WHERE timestamp > (strftime('%s','now')*1000 - 3600000)) AS avg_ei_1h,
                    (SELECT SUM(new_neurons) FROM neural_neurogenesis) AS total_grown,
                    (SELECT SUM(pruned_neurons) FROM neural_pruning) AS total_pruned,
                    (SELECT COUNT(*) FROM neural_replay) AS total_replays;

                CREATE VIEW IF NOT EXISTS vista_neural_oscillation AS
                SELECT oscillation_band, COUNT(*) AS occurrences,
                       AVG(mean_spike_rate) AS avg_rate, AVG(health) AS avg_health,
                       MAX(timestamp) AS last_seen
                FROM neural_snapshots
                GROUP BY oscillation_band
                ORDER BY occurrences DESC;
            `);
        }
    },
    {
        version: 4,
        name: 'v451_simtime_and_indexes',
        async run(db) {
            const tables = [
                'sistema_estados', 'sistema_metricas', 'sistema_eventos',
                'bioquimica_estados', 'bioquimica_neurotransmisores',
                'bioquimica_hormonas', 'bioquimica_signos_vitales',
                'emociones_estados', 'emociones_dimensiones',
                'cognitivo_estados', 'cognitivo_decisiones', 'cognitivo_pensamientos',
                'cognitivo_aprendizaje',
                'memoria_episodica', 'memoria_trabajo',
                'personalidad_rasgos', 'personalidad_subrasgos', 'personalidad_estados',
                'motivacion_impulsos', 'motivacion_estados',
                'sueno_estados', 'motor_estados', 'motor_acciones',
                'social_interacciones', 'patrones_detectados',
                'conversaciones',
                'internal_kg_nodes', 'internal_kg_edges',
                'internal_beliefs', 'internal_narrative', 'internal_questions',
                'internal_broadcasts', 'internal_surprises', 'internal_rpe',
                'neural_snapshots', 'neural_activity',
                'neural_neurogenesis', 'neural_pruning', 'neural_replay',
            ];

            for (const table of tables) {
                try {
                    const exists = await db.get(
                        `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, table
                    );
                    if (!exists) continue;
                    const cols = await db.all(`PRAGMA table_info(${table})`);
                    const names = cols.map(c => c.name);
                    if (!names.includes('sim_time')) {
                        try {
                            await db.exec(`ALTER TABLE ${table} ADD COLUMN sim_time REAL DEFAULT 0`);
                        } catch (err) {
                            if (!/duplicate column/i.test(err.message)) {
                                console.warn(`⚠️ sim_time a ${table}: ${err.message}`);
                            }
                        }
                    }
                } catch (err) {
                    console.warn(`⚠️ sim_time ${table}: ${err.message}`);
                }
            }

            try {
                await db.exec('DROP TRIGGER IF EXISTS trigger_evolucion_personalidad');
                await db.exec(`
                    CREATE TRIGGER trigger_evolucion_personalidad
                    AFTER UPDATE ON personalidad_rasgos
                    WHEN ABS(NEW.apertura - OLD.apertura) > 0.02
                       OR ABS(NEW.conciencia - OLD.conciencia) > 0.02
                       OR ABS(NEW.extraversion - OLD.extraversion) > 0.02
                       OR ABS(NEW.amabilidad - OLD.amabilidad) > 0.02
                       OR ABS(NEW.neuroticismo - OLD.neuroticismo) > 0.02
                    BEGIN
                        INSERT INTO personalidad_evolucion (timestamp, sim_time, rasgo, valor_anterior, valor_nuevo, delta, causa)
                        SELECT NEW.timestamp, NEW.sim_time, 'apertura', OLD.apertura, NEW.apertura, NEW.apertura - OLD.apertura, 'cambio_natural'
                        WHERE ABS(NEW.apertura - OLD.apertura) > 0.02
                        UNION ALL
                        SELECT NEW.timestamp, NEW.sim_time, 'conciencia', OLD.conciencia, NEW.conciencia, NEW.conciencia - OLD.conciencia, 'cambio_natural'
                        WHERE ABS(NEW.conciencia - OLD.conciencia) > 0.02
                        UNION ALL
                        SELECT NEW.timestamp, NEW.sim_time, 'extraversion', OLD.extraversion, NEW.extraversion, NEW.extraversion - OLD.extraversion, 'cambio_natural'
                        WHERE ABS(NEW.extraversion - OLD.extraversion) > 0.02
                        UNION ALL
                        SELECT NEW.timestamp, NEW.sim_time, 'amabilidad', OLD.amabilidad, NEW.amabilidad, NEW.amabilidad - OLD.amabilidad, 'cambio_natural'
                        WHERE ABS(NEW.amabilidad - OLD.amabilidad) > 0.02
                        UNION ALL
                        SELECT NEW.timestamp, NEW.sim_time, 'neuroticismo', OLD.neuroticismo, NEW.neuroticismo, NEW.neuroticismo - OLD.neuroticismo, 'cambio_natural'
                        WHERE ABS(NEW.neuroticismo - OLD.neuroticismo) > 0.02;
                    END
                `);
            } catch (err) {
                console.warn('⚠️ trigger personalidad:', err.message);
            }

            const extraIndexes = [
                'CREATE INDEX IF NOT EXISTS idx_conv_temas_freq ON conversacion_temas(frecuencia DESC)',
                'CREATE INDEX IF NOT EXISTS idx_neural_activity_pop_ts ON neural_activity(population, timestamp DESC)',
            ];
            for (const idx of extraIndexes) {
                try { await db.exec(idx); }
                catch (err) { console.warn(`⚠️ ${idx.substring(0, 60)}…`, err.message); }
            }
        }
    },
    {
        version: 5,
        name: 'v46_dedicated_tables',
        async run(db) {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS sistema_snapshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    tipo TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    size_bytes INTEGER DEFAULT 0,
                    metadata TEXT,
                    timestamp INTEGER,
                    sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_snapshots_tipo_ts ON sistema_snapshots(tipo, timestamp DESC);
                CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON sistema_snapshots(timestamp DESC);

                CREATE TABLE IF NOT EXISTS sistema_resumenes_diarios (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    dia_index INTEGER,
                    contenido TEXT NOT NULL,
                    emocion_dominante TEXT DEFAULT 'neutral',
                    duracion_horas REAL,
                    payload TEXT,
                    timestamp INTEGER,
                    sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_resumenes_dia ON sistema_resumenes_diarios(dia_index DESC);
                CREATE INDEX IF NOT EXISTS idx_resumenes_ts ON sistema_resumenes_diarios(timestamp DESC);

                CREATE TABLE IF NOT EXISTS sistema_testamentos (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    trigger TEXT, contenido TEXT NOT NULL, age_ms INTEGER,
                    payload TEXT, timestamp INTEGER, sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_testamentos_ts ON sistema_testamentos(timestamp DESC);
                CREATE INDEX IF NOT EXISTS idx_testamentos_trigger ON sistema_testamentos(trigger);

                CREATE TABLE IF NOT EXISTS sistema_telemetria (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    tipo TEXT NOT NULL, subtipo TEXT, contenido TEXT,
                    intensidad REAL DEFAULT 0, metadata TEXT,
                    timestamp INTEGER, sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_telemetria_tipo_ts ON sistema_telemetria(tipo, timestamp DESC);
                CREATE INDEX IF NOT EXISTS idx_telemetria_ts ON sistema_telemetria(timestamp DESC);
            `);

            // Migrar datos existentes
            try {
                const snapshotRows = await db.all(`
                    SELECT contenido, tipo, timestamp, sim_time
                    FROM cognitivo_pensamientos
                    WHERE tipo IN ('selfcore_state', 'selfcore_state_shutdown', 'yo_snapshot', 'stakes_state')
                `);
                for (const row of snapshotRows) {
                    if (!row.contenido) continue;
                    let payload = row.contenido.replace(
                        /^\[(selfcore_state|selfcore_state_shutdown|yo_snapshot|stakes_state)\]\s*/, ''
                    );
                    const size = Buffer.byteLength(payload, 'utf8');
                    await db.run(
                        `INSERT INTO sistema_snapshots (tipo, payload, size_bytes, timestamp, sim_time)
                         VALUES (?, ?, ?, ?, ?)`,
                        [row.tipo, payload, size, row.timestamp || Date.now(), row.sim_time || 0]
                    );
                }
                if (snapshotRows.length > 0) console.log(`   📦 Migrados ${snapshotRows.length} snapshots`);
            } catch (err) { console.warn(`⚠️ snapshots: ${err.message}`); }

            try {
                const dayRows = await db.all(`
                    SELECT contenido, timestamp, sim_time
                    FROM cognitivo_pensamientos WHERE tipo = 'day_summary'
                `);
                for (const row of dayRows) {
                    if (!row.contenido) continue;
                    let payload = row.contenido.replace(/^\[day_summary\]\s*/, '');
                    let parsed = null;
                    try { parsed = JSON.parse(payload); } catch (_) {}
                    await db.run(
                        `INSERT INTO sistema_resumenes_diarios
                            (dia_index, contenido, emocion_dominante, duracion_horas, payload, timestamp, sim_time)
                         VALUES (?, ?, ?, ?, ?, ?, ?)`,
                        [
                            parsed?.index ?? null,
                            parsed?.summaryText || payload.substring(0, 500),
                            parsed?.dominantMood || 'neutral',
                            parsed?.durationHours ?? null,
                            payload,
                            row.timestamp || Date.now(),
                            row.sim_time || 0,
                        ]
                    );
                }
                if (dayRows.length > 0) console.log(`   📅 Migrados ${dayRows.length} resúmenes`);
            } catch (err) { console.warn(`⚠️ day_summary: ${err.message}`); }

            try {
                const willRows = await db.all(`
                    SELECT contenido, timestamp, sim_time
                    FROM cognitivo_pensamientos WHERE tipo = 'last_will'
                `);
                for (const row of willRows) {
                    if (!row.contenido) continue;
                    let payload = row.contenido.replace(/^\[last_will\]\s*/, '');
                    let parsed = null;
                    try { parsed = JSON.parse(payload); } catch (_) {}
                    await db.run(
                        `INSERT INTO sistema_testamentos
                            (trigger, contenido, age_ms, payload, timestamp, sim_time)
                         VALUES (?, ?, ?, ?, ?, ?)`,
                        [
                            parsed?.trigger || 'unknown',
                            payload.substring(0, 8000),
                            parsed?.age || 0,
                            payload,
                            row.timestamp || Date.now(),
                            row.sim_time || 0,
                        ]
                    );
                }
                if (willRows.length > 0) console.log(`   📜 Migrados ${willRows.length} testamentos`);
            } catch (err) { console.warn(`⚠️ last_will: ${err.message}`); }

            try {
                const initRows = await db.all(`
                    SELECT contenido, tipo, intensidad, emocion_asociada, nivel_consciencia, timestamp, sim_time
                    FROM cognitivo_pensamientos
                    WHERE tipo IN ('iniciativa_self', 'iniciativa_outreach')
                `);
                for (const row of initRows) {
                    if (!row.contenido) continue;
                    const subtipo = row.tipo === 'iniciativa_outreach' ? 'outreach' : 'self';
                    const metadata = JSON.stringify({
                        emocion_asociada: row.emocion_asociada,
                        nivel_consciencia: row.nivel_consciencia,
                    });
                    await db.run(
                        `INSERT INTO sistema_telemetria
                            (tipo, subtipo, contenido, intensidad, metadata, timestamp, sim_time)
                         VALUES (?, ?, ?, ?, ?, ?, ?)`,
                        [
                            'iniciativa', subtipo,
                            row.contenido.substring(0, 500),
                            row.intensidad ?? 0, metadata,
                            row.timestamp || Date.now(),
                            row.sim_time || 0,
                        ]
                    );
                }
                if (initRows.length > 0) console.log(`   🎭 Migradas ${initRows.length} iniciativas`);
            } catch (err) { console.warn(`⚠️ iniciativas: ${err.message}`); }

            try {
                const deleted = await db.run(`
                    DELETE FROM cognitivo_pensamientos
                    WHERE tipo IN ('selfcore_state', 'selfcore_state_shutdown', 'yo_snapshot',
                                   'stakes_state', 'day_summary', 'last_will',
                                   'iniciativa_self', 'iniciativa_outreach')
                `);
                if (deleted.changes > 0) console.log(`   🧹 Limpiados ${deleted.changes} registros`);
            } catch (err) { console.warn(`⚠️ limpieza: ${err.message}`); }
        }
    },
    {
        version: 6,
        name: 'v50_full_memory_and_agents',
        async run(db) {
            // 1. Tabla de memoria motora
            await db.exec(`
                CREATE TABLE IF NOT EXISTS memoria_motor (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    timestamp INTEGER,
                    sim_time REAL DEFAULT 0,
                    habilidad TEXT UNIQUE,
                    nivel REAL DEFAULT 0,
                    practicas INTEGER DEFAULT 0,
                    precision REAL DEFAULT 0.5,
                    fluidez REAL DEFAULT 0.5,
                    importancia REAL DEFAULT 0.5,
                    ultimo_acceso INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_mem_motor_habilidad ON memoria_motor(habilidad);
                CREATE INDEX IF NOT EXISTS idx_mem_motor_nivel ON memoria_motor(nivel DESC);
            `);

            // 2. Índice único en memoria_emocional.contenido
            try {
                const dupCheck = await db.get(`
                    SELECT contenido, COUNT(*) AS c
                    FROM memoria_emocional
                    GROUP BY contenido
                    HAVING c > 1
                    LIMIT 1
                `);
                if (!dupCheck) {
                    await db.exec(`
                        CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_emoc_contenido
                        ON memoria_emocional(contenido)
                    `);
                } else {
                    console.warn('⚠️ memoria_emocional tiene duplicados; índice único no creado');
                }
            } catch (err) {
                console.warn(`⚠️ idx_mem_emoc: ${err.message}`);
            }

            // 3. Tabla de otros agentes
            await db.exec(`
                CREATE TABLE IF NOT EXISTS yo_otros_agentes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    agente_id TEXT UNIQUE NOT NULL,
                    nombre TEXT,
                    first_seen_at INTEGER,
                    last_seen_at INTEGER,
                    interactions INTEGER DEFAULT 0,
                    inferred TEXT,
                    theory_of_mind TEXT,
                    patterns TEXT,
                    relationship TEXT,
                    significant_moments TEXT,
                    payload TEXT,
                    updated_at INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_otros_agentes_last_seen ON yo_otros_agentes(last_seen_at DESC);
                CREATE INDEX IF NOT EXISTS idx_otros_agentes_interactions ON yo_otros_agentes(interactions DESC);
            `);

            // 4. Tabla de pares
            await db.exec(`
                CREATE TABLE IF NOT EXISTS yo_pares (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    peer_id TEXT UNIQUE NOT NULL,
                    nombre TEXT,
                    signature TEXT,
                    first_contact_at INTEGER,
                    last_contact_at INTEGER,
                    contacts INTEGER DEFAULT 0,
                    inferred TEXT,
                    recognition TEXT,
                    connection TEXT,
                    shared_moments TEXT,
                    inbox TEXT,
                    outbox TEXT,
                    payload TEXT,
                    updated_at INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_pares_last_contact ON yo_pares(last_contact_at DESC);
                CREATE INDEX IF NOT EXISTS idx_pares_contacts ON yo_pares(contacts DESC);
            `);

            console.log('   ✅ v6: memoria_motor + yo_otros_agentes + yo_pares creados');
        }
    },
    {
        version: 7,
        name: 'v70_reasoning_layer',
        async run(db) {
            // 1. Trazas de razonamiento
            await db.exec(`
                CREATE TABLE IF NOT EXISTS razonamiento_trazas (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    trace_id TEXT UNIQUE NOT NULL,
                    mode TEXT NOT NULL,
                    status TEXT NOT NULL,
                    situation TEXT,
                    conclusion TEXT,
                    confidence REAL,
                    cost REAL DEFAULT 0,
                    duration_ms INTEGER DEFAULT 0,
                    errors TEXT,
                    metadata TEXT,
                    payload TEXT,
                    started_at INTEGER,
                    ended_at INTEGER,
                    sim_time REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_raz_trazas_ts ON razonamiento_trazas(started_at DESC);
                CREATE INDEX IF NOT EXISTS idx_raz_trazas_mode ON razonamiento_trazas(mode);
                CREATE INDEX IF NOT EXISTS idx_raz_trazas_status ON razonamiento_trazas(status);
            `);

            // 2. Símbolos emergentes
            await db.exec(`
                CREATE TABLE IF NOT EXISTS razonamiento_simbolos (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    symbol_id TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    definition TEXT,
                    strength REAL DEFAULT 0.3,
                    grounding_count INTEGER DEFAULT 0,
                    grounding TEXT,
                    created_at INTEGER,
                    last_used_at INTEGER,
                    sim_time REAL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_raz_simbolos_name ON razonamiento_simbolos(name);
                CREATE INDEX IF NOT EXISTS idx_raz_simbolos_strength ON razonamiento_simbolos(strength DESC);
            `);

            // 3. Reglas emergentes
            await db.exec(`
                CREATE TABLE IF NOT EXISTS razonamiento_reglas (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    rule_id TEXT UNIQUE NOT NULL,
                    antecedent TEXT NOT NULL,
                    consequent TEXT NOT NULL,
                    confidence REAL DEFAULT 0.5,
                    evidence_count INTEGER DEFAULT 0,
                    counterexample_count INTEGER DEFAULT 0,
                    evidence TEXT,
                    counterexamples TEXT,
                    created_at INTEGER,
                    last_used_at INTEGER,
                    sim_time REAL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_raz_reglas_confidence ON razonamiento_reglas(confidence DESC);
                CREATE INDEX IF NOT EXISTS idx_raz_reglas_used ON razonamiento_reglas(last_used_at DESC);
            `);

            // 4. Modelo causal
            await db.exec(`
                CREATE TABLE IF NOT EXISTS razonamiento_causal (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    edge_id TEXT UNIQUE NOT NULL,
                    cause TEXT NOT NULL,
                    effect TEXT NOT NULL,
                    strength REAL DEFAULT 0.5,
                    evidence_count INTEGER DEFAULT 0,
                    delay_ms INTEGER DEFAULT 0,
                    context TEXT,
                    confounders TEXT,
                    created_at INTEGER,
                    last_updated_at INTEGER,
                    sim_time REAL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_raz_causal_cause ON razonamiento_causal(cause);
                CREATE INDEX IF NOT EXISTS idx_raz_causal_effect ON razonamiento_causal(effect);
                CREATE INDEX IF NOT EXISTS idx_raz_causal_strength ON razonamiento_causal(strength DESC);
            `);

            // 5. Planes
            await db.exec(`
                CREATE TABLE IF NOT EXISTS razonamiento_planes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    plan_id TEXT UNIQUE NOT NULL,
                    goal TEXT NOT NULL,
                    steps TEXT NOT NULL,
                    status TEXT NOT NULL,
                    confidence REAL DEFAULT 0.5,
                    cost REAL DEFAULT 0,
                    result TEXT,
                    created_at INTEGER,
                    started_at INTEGER,
                    ended_at INTEGER,
                    sim_time REAL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_raz_planes_status ON razonamiento_planes(status);
                CREATE INDEX IF NOT EXISTS idx_raz_planes_ts ON razonamiento_planes(created_at DESC);
            `);

            // 6. Verificaciones
            await db.exec(`
                CREATE TABLE IF NOT EXISTS razonamiento_verificaciones (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    verification_id TEXT UNIQUE NOT NULL,
                    trace_id TEXT,
                    verdict TEXT NOT NULL,
                    confidence REAL DEFAULT 0.5,
                    problems TEXT,
                    counterexamples TEXT,
                    biases TEXT,
                    payload TEXT,
                    created_at INTEGER,
                    sim_time REAL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_raz_verif_trace ON razonamiento_verificaciones(trace_id);
                CREATE INDEX IF NOT EXISTS idx_raz_verif_verdict ON razonamiento_verificaciones(verdict);
            `);

            // 7. Vista resumen
            await db.exec(`
                CREATE VIEW IF NOT EXISTS vista_razonamiento_resumen AS
                SELECT
                    (SELECT COUNT(*) FROM razonamiento_trazas) AS total_trazas,
                    (SELECT COUNT(*) FROM razonamiento_trazas WHERE status = 'completed') AS trazas_completadas,
                    (SELECT COUNT(*) FROM razonamiento_trazas WHERE status = 'failed') AS trazas_fallidas,
                    (SELECT AVG(confidence) FROM razonamiento_trazas WHERE status = 'completed') AS confianza_promedio,
                    (SELECT AVG(duration_ms) FROM razonamiento_trazas WHERE status = 'completed') AS duracion_promedio,
                    (SELECT COUNT(*) FROM razonamiento_simbolos) AS total_simbolos,
                    (SELECT COUNT(*) FROM razonamiento_reglas) AS total_reglas,
                    (SELECT COUNT(*) FROM razonamiento_reglas WHERE confidence >= 0.7) AS reglas_fuertes,
                    (SELECT COUNT(*) FROM razonamiento_causal) AS total_causal,
                    (SELECT COUNT(*) FROM razonamiento_planes WHERE status = 'completed') AS planes_completados,
                    (SELECT COUNT(*) FROM razonamiento_verificaciones WHERE verdict = 'valid') AS verificaciones_ok
            `);

            console.log('   ✅ v7: razonamiento_trazas + simbolos + reglas + causal + planes + verificaciones creados');
        }
    }
];

const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// ============================================================
// DATABASE MANAGER
// ============================================================
export class DatabaseManager {
    constructor() {
        this.db = null;
        this.isInitialized = false;
        this.dbPath = process.env.DATABASE_PATH ||
            path.join(__dirname, '../../database/cerebro.db');
        this.backupInterval = null;

        this.cache = new Map();
        this.cacheTimeout = TUNING.historicalCacheTTL;
        this._columnCache = new Map();
        this._columnCacheTTL = TUNING.columnCacheTTL;

        this._countCache = { data: null, at: 0, ttl: TUNING.metricsCacheTTL };

        this.metrics = {
            queries: 0,
            cacheHits: 0,
            cacheMisses: 0,
            avgQueryTime: 0,
            errors: 0,
        };

        this._timestampedTables = new Set([
            'sistema_estados', 'sistema_metricas', 'sistema_eventos',
            'bioquimica_estados', 'bioquimica_neurotransmisores',
            'bioquimica_hormonas', 'bioquimica_signos_vitales',
            'emociones_estados', 'emociones_dimensiones',
            'cognitivo_estados', 'cognitivo_decisiones', 'cognitivo_pensamientos',
            'cognitivo_aprendizaje',
            'memoria_episodica', 'memoria_trabajo',
            'personalidad_rasgos', 'personalidad_subrasgos', 'personalidad_estados',
            'motivacion_impulsos', 'motivacion_estados',
            'sueno_estados', 'motor_estados', 'motor_acciones',
            'social_interacciones', 'patrones_detectados',
            'conversaciones',
            'internal_kg_nodes', 'internal_kg_edges',
            'internal_beliefs', 'internal_narrative', 'internal_questions',
            'internal_broadcasts', 'internal_surprises', 'internal_rpe',
            'neural_snapshots', 'neural_activity',
            'neural_neurogenesis', 'neural_pruning', 'neural_replay',
            'sistema_snapshots', 'sistema_resumenes_diarios',
            'sistema_testamentos', 'sistema_telemetria',
            'memoria_motor', 'yo_otros_agentes', 'yo_pares',
            'razonamiento_trazas', 'razonamiento_simbolos', 'razonamiento_reglas',
            'razonamiento_causal', 'razonamiento_planes', 'razonamiento_verificaciones',
        ]);

        this._schemaVersion = 0;
        this._migrationLog = [];
    }

    async initialize() {
        try {
            const dbDir = path.dirname(this.dbPath);
            if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

            this.db = await open({
                filename: this.dbPath,
                driver: sqlite3.Database,
            });

            await this._configurePragmas();
            await this.createAllTables();
            await this._ensureSchemaVersionTable();
            await this._runMigrations();
            await this.createAllIndexes();
            await this.createAllViews();
            await this.createAllTriggers();
            await this.createAllFunctions();
            await this.initializeData();

            this.isInitialized = true;
            this.startAutoBackup();

            console.log(`🗄️ Base de datos V7.0 inicializada (schema v${this._schemaVersion})`);
            if (this._migrationLog.length > 0) {
                console.log(`   Migraciones: ${this._migrationLog.map(m => `v${m.version}`).join(', ')}`);
            }
            return true;
        } catch (error) {
            console.error('❌ Error inicializando DB:', error.message);
            try {
                if (this.backupInterval) clearInterval(this.backupInterval);
                if (this.db) {
                    try { await this.db.close(); } catch (_) {}
                    this.db = null;
                }
            } catch (_) {}
            this.isInitialized = false;
            return false;
        }
    }

    async _configurePragmas() {
        await this.db.exec('PRAGMA journal_mode = WAL');
        await this.db.exec('PRAGMA synchronous = NORMAL');
        await this.db.exec('PRAGMA cache_size = -200000');
        await this.db.exec('PRAGMA temp_store = MEMORY');
        await this.db.exec('PRAGMA mmap_size = 268435456');
        await this.db.exec('PRAGMA wal_autocheckpoint = 1000');
        await this.db.exec('PRAGMA foreign_keys = ON');
        await this.db.exec('PRAGMA busy_timeout = 5000');
    }

    async _ensureSchemaVersionTable() {
        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS schema_version (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at INTEGER NOT NULL,
                duration_ms INTEGER DEFAULT 0
            )
        `);
        const row = await this.db.get('SELECT MAX(version) AS v FROM schema_version');
        this._schemaVersion = row?.v ?? 0;
    }

    async _runMigrations() {
        const pending = MIGRATIONS.filter(m => m.version > this._schemaVersion);
        if (pending.length === 0) return;

        console.log(`🔄 Schema actual v${this._schemaVersion}, aplicando ${pending.length} migración(es)...`);

        for (const migration of pending) {
            const start = Date.now();
            try {
                await migration.run(this.db);
                const duration = Date.now() - start;
                await this.db.run(
                    `INSERT INTO schema_version (version, name, applied_at, duration_ms)
                     VALUES (?, ?, ?, ?)`,
                    [migration.version, migration.name, Date.now(), duration]
                );
                this._schemaVersion = migration.version;
                this._migrationLog.push({
                    version: migration.version,
                    name: migration.name,
                    durationMs: duration,
                });
                console.log(`   ✅ v${migration.version} (${migration.name}) — ${duration}ms`);
            } catch (err) {
                console.error(`   ❌ Error en migración v${migration.version}: ${err.message}`);
                throw err;
            }
        }
    }

    getSchemaVersion() {
        return {
            version: this._schemaVersion,
            latest: LATEST_SCHEMA_VERSION,
            applied: this._migrationLog.slice(),
        };
    }

    async getSchemaHistory() {
        try {
            return await this.db.all(
                'SELECT version, name, applied_at, duration_ms FROM schema_version ORDER BY version ASC'
            );
        } catch (_) { return []; }
    }

    startAutoBackup() {
        const interval = parseInt(process.env.DB_BACKUP_INTERVAL) || 3600000;
        this.backupInterval = setInterval(() => {
            this.createBackup().catch(err => console.error('Backup error:', err.message));
        }, interval);
        if (this.backupInterval.unref) this.backupInterval.unref();
    }

    async createBackup() {
        try {
            if (fs.existsSync(this.dbPath)) {
                const stat = fs.statSync(this.dbPath);
                if (stat.size < TUNING.autoBackupMinSizeKb * 1024) return null;
            }
            const backupDir = path.join(path.dirname(this.dbPath), 'backups');
            if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });

            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const backupPath = path.join(backupDir, `cerebro_${timestamp}.db`);

            try { await this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
            fs.copyFileSync(this.dbPath, backupPath);

            const backups = fs.readdirSync(backupDir)
                .filter(f => f.startsWith('cerebro_') && f.endsWith('.db'))
                .sort();
            while (backups.length > TUNING.autoBackupMaxFiles) {
                const old = backups.shift();
                try { fs.unlinkSync(path.join(backupDir, old)); } catch (_) {}
            }
            return backupPath;
        } catch (error) {
            console.error('❌ Error creando backup:', error.message);
            return null;
        }
    }

    _invalidateCache(prefix = null) {
        if (prefix === null) this.cache.clear();
        else {
            for (const key of this.cache.keys()) {
                if (key.startsWith(prefix)) this.cache.delete(key);
            }
        }
        this._countCache.at = 0;
    }

    async _getTableColumns(table) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
            throw new Error(`Nombre de tabla inválido: ${table}`);
        }
        const cached = this._columnCache.get(table);
        if (cached && (Date.now() - cached.at) < this._columnCacheTTL) return cached.cols;
        const cols = await this.db.all(`PRAGMA table_info(${table})`);
        const names = cols.map(c => c.name);
        this._columnCache.set(table, { cols: names, at: Date.now() });
        return names;
    }

    _trackQuery(startTime) {
        const dt = Date.now() - startTime;
        this.metrics.queries++;
        this.metrics.avgQueryTime = this.metrics.avgQueryTime * 0.9 + dt * 0.1;
    }

    // ============================================================
    // TABLAS BASE
    // ============================================================
    async createAllTables() {
        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS sistema_estados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                estabilidad REAL DEFAULT 0, rendimiento REAL DEFAULT 0,
                nivel_consciencia REAL DEFAULT 0, integridad REAL DEFAULT 1,
                emergencia INTEGER DEFAULT 0, alertas_activas INTEGER DEFAULT 0,
                datos TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS sistema_metricas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                cpu_usage REAL, memory_usage REAL,
                query_count INTEGER, cache_hits INTEGER, cache_misses INTEGER,
                avg_response_time REAL, active_connections INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS sistema_eventos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                tipo TEXT, fuente TEXT, datos TEXT, importancia INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS sistema_alertas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                nivel TEXT, mensaje TEXT, modulo TEXT,
                resuelta INTEGER DEFAULT 0, tiempo_resolucion INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS sistema_backups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, ruta TEXT, tamaño INTEGER, tipo TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS sistema_metricas_avanzadas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                clave TEXT, valor TEXT, categoria TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS bioquimica_estados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                oxigeno REAL DEFAULT 0, energia REAL DEFAULT 0, toxicidad REAL DEFAULT 0,
                temperatura REAL DEFAULT 37, ph REAL DEFAULT 7.4, glucosa REAL DEFAULT 80,
                lactato REAL DEFAULT 10, creatinina REAL DEFAULT 1, urea REAL DEFAULT 20,
                estado_hidratacion REAL DEFAULT 80, dioxido_carbono REAL DEFAULT 0,
                monoxido_carbono REAL DEFAULT 0, oxido_nitrico REAL DEFAULT 5,
                recuperacion REAL DEFAULT 75, fatiga_acumulada REAL DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS bioquimica_neurotransmisores (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                dopamina REAL DEFAULT 50, serotonina REAL DEFAULT 50, noradrenalina REAL DEFAULT 50,
                cortisol REAL DEFAULT 20, oxitocina REAL DEFAULT 30, gaba REAL DEFAULT 50,
                glutamato REAL DEFAULT 50, endorfinas REAL DEFAULT 30, acetilcolina REAL DEFAULT 50,
                adrenalina REAL DEFAULT 10, histamina REAL DEFAULT 20, melatonina REAL DEFAULT 20,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS bioquimica_hormonas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                hormona_crecimiento REAL DEFAULT 25, testosterona REAL DEFAULT 30,
                estradiol REAL DEFAULT 20, insulina REAL DEFAULT 15, glucagon REAL DEFAULT 10,
                leptina REAL DEFAULT 20, grelina REAL DEFAULT 20,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS bioquimica_signos_vitales (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                frecuencia_cardiaca REAL DEFAULT 72, presion_sistolica REAL DEFAULT 120,
                presion_diastolica REAL DEFAULT 80, saturacion_oxigeno REAL DEFAULT 98,
                ritmo_respiratorio REAL DEFAULT 16, variabilidad_cardiaca REAL DEFAULT 50,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS emociones_estados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                alegria REAL DEFAULT 20, tristeza REAL DEFAULT 10, miedo REAL DEFAULT 5,
                ira REAL DEFAULT 5, asco REAL DEFAULT 3, sorpresa REAL DEFAULT 8,
                confianza REAL DEFAULT 50, verguenza REAL DEFAULT 5, orgullo REAL DEFAULT 15,
                culpa REAL DEFAULT 5, envidia REAL DEFAULT 3, gratitud REAL DEFAULT 20,
                esperanza REAL DEFAULT 30, aceptacion REAL DEFAULT 40, frustracion REAL DEFAULT 20,
                nostalgia REAL DEFAULT 15, conexion REAL DEFAULT 45, soledad REAL DEFAULT 10,
                ansiedad REAL DEFAULT 20, bienestar REAL DEFAULT 65, depresion REAL DEFAULT 10,
                euforia REAL DEFAULT 5,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS emociones_dimensiones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                valencia REAL DEFAULT 0.6, activacion REAL DEFAULT 0.5, dominio REAL DEFAULT 0.7,
                intensidad REAL DEFAULT 0.5, complejidad REAL DEFAULT 0.3, polaridad REAL DEFAULT 0.6,
                regulacion REAL DEFAULT 0.7, estabilidad REAL DEFAULT 80, resiliencia REAL DEFAULT 75,
                sensibilidad REAL DEFAULT 50, humor REAL DEFAULT 60,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS cognitivo_estados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                atencion REAL DEFAULT 80, concentracion REAL DEFAULT 75,
                memoria_trabajo REAL DEFAULT 70, velocidad_procesamiento REAL DEFAULT 65,
                razonamiento REAL DEFAULT 70, toma_decisiones REAL DEFAULT 75,
                planificacion REAL DEFAULT 65, flexibilidad REAL DEFAULT 60,
                inhibicion REAL DEFAULT 70, creatividad REAL DEFAULT 40,
                intuicion REAL DEFAULT 45, curiosidad REAL DEFAULT 50,
                insight REAL DEFAULT 30, fluidez REAL DEFAULT 65,
                carga REAL DEFAULT 30, fatiga REAL DEFAULT 20, estres REAL DEFAULT 25,
                autoconciencia REAL DEFAULT 65, monitoreo REAL DEFAULT 70,
                regulacion REAL DEFAULT 60, aprendizaje REAL DEFAULT 70,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS cognitivo_decisiones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                decision TEXT, opciones TEXT, contexto TEXT,
                confianza REAL DEFAULT 0.5, tiempo_procesamiento REAL DEFAULT 0,
                emocion_dominante TEXT, resultado TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS cognitivo_pensamientos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                contenido TEXT, tipo TEXT DEFAULT 'consciente',
                intensidad REAL DEFAULT 0.5, emocion_asociada TEXT,
                nivel_consciencia REAL DEFAULT 0.5,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS cognitivo_aprendizaje (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                habilidad TEXT, nivel_anterior REAL, nivel_nuevo REAL,
                ganancia REAL, metodo TEXT, exito INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ============================================================
        // TABLAS DE MEMORIA — TODAS las 8 (7 + motor)
        // ============================================================
        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS memoria_episodica (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                contenido TEXT, contexto TEXT,
                fuerza REAL DEFAULT 0.5, importancia REAL DEFAULT 0.5,
                emocion_asociada TEXT DEFAULT 'neutral',
                consolidada INTEGER DEFAULT 0, accesos INTEGER DEFAULT 0,
                ultimo_acceso INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_mem_epi_ts ON memoria_episodica(timestamp DESC);
            CREATE INDEX IF NOT EXISTS idx_mem_epi_fuerza ON memoria_episodica(fuerza DESC);
            CREATE INDEX IF NOT EXISTS idx_mem_epi_imp ON memoria_episodica(importancia DESC);

            CREATE TABLE IF NOT EXISTS memoria_semantica (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                concepto TEXT UNIQUE, significado TEXT,
                fuerza REAL DEFAULT 0.3, contextos INTEGER DEFAULT 1,
                ultima_actualizacion INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_mem_sem_concepto ON memoria_semantica(concepto);
            CREATE INDEX IF NOT EXISTS idx_mem_sem_fuerza ON memoria_semantica(fuerza DESC);

            CREATE TABLE IF NOT EXISTS memoria_procedural (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                habilidad TEXT UNIQUE, nivel REAL DEFAULT 0, practicas INTEGER DEFAULT 0,
                eficiencia REAL DEFAULT 0.5, complejidad REAL DEFAULT 5,
                importancia REAL DEFAULT 0.5, ultima_practica INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_mem_proc_habilidad ON memoria_procedural(habilidad);
            CREATE INDEX IF NOT EXISTS idx_mem_proc_nivel ON memoria_procedural(nivel DESC);

            CREATE TABLE IF NOT EXISTS memoria_trabajo (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                contenido TEXT, fuerza REAL DEFAULT 0.5, tipo TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS memoria_emocional (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                contenido TEXT, emocion TEXT,
                intensidad REAL DEFAULT 0.5, importancia REAL DEFAULT 0.5,
                ultimo_acceso INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_mem_emoc_emocion ON memoria_emocional(emocion);
            CREATE INDEX IF NOT EXISTS idx_mem_emoc_imp ON memoria_emocional(importancia DESC);

            CREATE TABLE IF NOT EXISTS memoria_espacial (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ubicacion TEXT UNIQUE, coordenadas_x REAL DEFAULT 0,
                coordenadas_y REAL DEFAULT 0, coordenadas_z REAL DEFAULT 0,
                precision REAL DEFAULT 0.5, importancia REAL DEFAULT 0.5,
                ultimo_acceso INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_mem_esp_ubic ON memoria_espacial(ubicacion);

            CREATE TABLE IF NOT EXISTS memoria_social (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                entidad TEXT UNIQUE, relacion TEXT,
                confianza REAL DEFAULT 0.5, conexion REAL DEFAULT 0.5,
                interacciones INTEGER DEFAULT 0, ultima_interaccion INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_mem_soc_entidad ON memoria_social(entidad);

            CREATE TABLE IF NOT EXISTS memoria_motor (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                habilidad TEXT UNIQUE,
                nivel REAL DEFAULT 0, practicas INTEGER DEFAULT 0,
                precision REAL DEFAULT 0.5, fluidez REAL DEFAULT 0.5,
                importancia REAL DEFAULT 0.5, ultimo_acceso INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_mem_motor_habilidad ON memoria_motor(habilidad);
            CREATE INDEX IF NOT EXISTS idx_mem_motor_nivel ON memoria_motor(nivel DESC);
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS personalidad_rasgos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                apertura REAL DEFAULT 0.5, conciencia REAL DEFAULT 0.5,
                extraversion REAL DEFAULT 0.5, amabilidad REAL DEFAULT 0.5,
                neuroticismo REAL DEFAULT 0.5,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS personalidad_subrasgos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                curiosidad REAL DEFAULT 0.5, creatividad REAL DEFAULT 0.5,
                imaginacion REAL DEFAULT 0.5, disciplina REAL DEFAULT 0.5,
                organizacion REAL DEFAULT 0.5, responsabilidad REAL DEFAULT 0.5,
                sociabilidad REAL DEFAULT 0.5, asertividad REAL DEFAULT 0.5,
                energia REAL DEFAULT 0.5, empatia REAL DEFAULT 0.5,
                cooperacion REAL DEFAULT 0.5, confianza REAL DEFAULT 0.5,
                ansiedad REAL DEFAULT 0.5, vulnerabilidad REAL DEFAULT 0.5,
                inestabilidad REAL DEFAULT 0.5,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS personalidad_estados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                estabilidad REAL DEFAULT 0.7, flexibilidad REAL DEFAULT 0.5,
                adaptabilidad REAL DEFAULT 0.6, integridad REAL DEFAULT 0.8,
                madurez REAL DEFAULT 0.4, sabiduria REAL DEFAULT 0.3,
                autenticidad REAL DEFAULT 0.6, bienestar REAL DEFAULT 0.6,
                satisfaccion REAL DEFAULT 0.5, proposito REAL DEFAULT 0.4,
                autoconocimiento REAL DEFAULT 0.5,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS personalidad_evolucion (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                rasgo TEXT, valor_anterior REAL, valor_nuevo REAL,
                delta REAL, causa TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS motivacion_impulsos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                hambre REAL DEFAULT 0.3, sed REAL DEFAULT 0.2, confort REAL DEFAULT 0.4,
                seguridad REAL DEFAULT 0.6, curiosidad REAL DEFAULT 0.5, logro REAL DEFAULT 0.4,
                afiliacion REAL DEFAULT 0.5, poder REAL DEFAULT 0.3, autonomia REAL DEFAULT 0.6,
                competencia REAL DEFAULT 0.4, estatus REAL DEFAULT 0.3, pertenencia REAL DEFAULT 0.5,
                reconocimiento REAL DEFAULT 0.4, contribucion REAL DEFAULT 0.3,
                exploracion REAL DEFAULT 0.5, significado REAL DEFAULT 0.3,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS motivacion_estados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                intensidad REAL DEFAULT 0.5, satisfaccion REAL DEFAULT 0.6,
                urgencia REAL DEFAULT 0.3, persistencia REAL DEFAULT 0.5,
                flexibilidad REAL DEFAULT 0.4, impulso_actual TEXT,
                nivel_activacion REAL DEFAULT 0.5, foco_motivacional REAL DEFAULT 0.6,
                frustracion REAL DEFAULT 0.2, esperanza REAL DEFAULT 0.6,
                determinacion REAL DEFAULT 0.5,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS motivacion_metas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                tipo TEXT, descripcion TEXT, impulso_asociado TEXT,
                prioridad INTEGER DEFAULT 5, progreso REAL DEFAULT 0,
                completada INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS sueno_estados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                estado TEXT DEFAULT 'despierto', presion_sueno REAL DEFAULT 0,
                deuda_sueno REAL DEFAULT 0, profundidad REAL DEFAULT 0,
                calidad_sueno REAL DEFAULT 0.8, eficiencia_sueno REAL DEFAULT 0.7,
                tiempo_dormido REAL DEFAULT 0, ciclos_completos INTEGER DEFAULT 0,
                despertares INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS sueno_sueños (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                contenido TEXT, tipo TEXT, emocion TEXT, tema TEXT,
                intensidad REAL DEFAULT 0.5, vividness REAL DEFAULT 0.5,
                duracion REAL DEFAULT 10,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS motor_estados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER UNIQUE, sim_time REAL DEFAULT 0,
                coordinacion REAL DEFAULT 80, fuerza REAL DEFAULT 75,
                velocidad REAL DEFAULT 70, precision REAL DEFAULT 72,
                agilidad REAL DEFAULT 65, equilibrio REAL DEFAULT 68,
                resistencia REAL DEFAULT 75, fatiga REAL DEFAULT 20,
                recuperacion REAL DEFAULT 70, control_voluntario REAL DEFAULT 78,
                control_automatico REAL DEFAULT 82, fluidez REAL DEFAULT 74,
                tension REAL DEFAULT 25, relajacion REAL DEFAULT 60,
                estabilidad REAL DEFAULT 76, precision_fina REAL DEFAULT 70,
                fuerza_explosiva REAL DEFAULT 65, tiempo_reaccion REAL DEFAULT 60,
                propiocepcion REAL DEFAULT 65, reflejos REAL DEFAULT 75,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS motor_habilidades (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                nombre TEXT UNIQUE, tipo TEXT, complejidad INTEGER DEFAULT 5,
                energia_requerida REAL DEFAULT 1, nivel REAL DEFAULT 70,
                practicas INTEGER DEFAULT 0, eficiencia REAL DEFAULT 0.8,
                mastery REAL DEFAULT 0, ultimo_uso INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS motor_acciones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                tipo TEXT, duracion REAL, exito INTEGER DEFAULT 1,
                calidad REAL DEFAULT 0.7, probabilidad REAL DEFAULT 0.7,
                es_reflejo INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS social_interacciones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                con_quien TEXT, tipo TEXT, duracion REAL,
                calidad REAL, emocion_dominante TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS social_relaciones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                entidad TEXT UNIQUE, tipo_relacion TEXT,
                confianza REAL DEFAULT 0.5, conexion REAL DEFAULT 0.5,
                interacciones INTEGER DEFAULT 0, ultima_interaccion INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS patrones_detectados (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                tipo TEXT, patron TEXT,
                confianza REAL DEFAULT 0.5, frecuencia INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS analisis_anomalias (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                variable TEXT, valor REAL, esperado REAL,
                desviacion REAL, gravedad REAL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS analisis_predicciones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                variable TEXT, valor_actual REAL, valor_predicho REAL,
                horizonte INTEGER, confianza REAL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS redes_sinapticas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                origen TEXT, destino TEXT, fuerza REAL DEFAULT 0.5,
                plasticidad REAL DEFAULT 0.5, ultima_actualizacion INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS config_parametros (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                clave TEXT UNIQUE, valor TEXT, tipo TEXT, descripcion TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS config_umbrales (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                variable TEXT UNIQUE, minimo REAL, maximo REAL,
                critico REAL, advertencia REAL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS conversaciones (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                timestamp INTEGER, sim_time REAL DEFAULT 0,
                rol TEXT NOT NULL, contenido TEXT, intent TEXT, emocion TEXT,
                sentimiento REAL DEFAULT 0, confianza REAL DEFAULT 0,
                metadata TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS conversacion_temas (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL, tema TEXT NOT NULL,
                frecuencia INTEGER DEFAULT 1, ultima_mencion INTEGER,
                sentimiento REAL DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(session_id, tema)
            );
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS yo_otros_agentes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agente_id TEXT UNIQUE NOT NULL,
                nombre TEXT,
                first_seen_at INTEGER,
                last_seen_at INTEGER,
                interactions INTEGER DEFAULT 0,
                inferred TEXT,
                theory_of_mind TEXT,
                patterns TEXT,
                relationship TEXT,
                significant_moments TEXT,
                payload TEXT,
                updated_at INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_otros_agentes_last_seen ON yo_otros_agentes(last_seen_at DESC);
            CREATE INDEX IF NOT EXISTS idx_otros_agentes_interactions ON yo_otros_agentes(interactions DESC);

            CREATE TABLE IF NOT EXISTS yo_pares (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                peer_id TEXT UNIQUE NOT NULL,
                nombre TEXT,
                signature TEXT,
                first_contact_at INTEGER,
                last_contact_at INTEGER,
                contacts INTEGER DEFAULT 0,
                inferred TEXT,
                recognition TEXT,
                connection TEXT,
                shared_moments TEXT,
                inbox TEXT,
                outbox TEXT,
                payload TEXT,
                updated_at INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_pares_last_contact ON yo_pares(last_contact_at DESC);
            CREATE INDEX IF NOT EXISTS idx_pares_contacts ON yo_pares(contacts DESC);
        `);
    }

    async createAllIndexes() {
        const indexes = [
            'CREATE INDEX IF NOT EXISTS idx_sistema_estados_ts ON sistema_estados(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_sistema_eventos_ts ON sistema_eventos(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_bio_estados_ts ON bioquimica_estados(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_bio_nt_ts ON bioquimica_neurotransmisores(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_emo_estados_ts ON emociones_estados(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_cog_estados_ts ON cognitivo_estados(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_cog_dec_ts ON cognitivo_decisiones(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_cog_pens_ts ON cognitivo_pensamientos(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_cog_pens_tipo ON cognitivo_pensamientos(tipo)',
            'CREATE INDEX IF NOT EXISTS idx_pers_rasgos_ts ON personalidad_rasgos(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_pers_evo_ts ON personalidad_evolucion(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_mot_estados_ts ON motivacion_estados(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_sueno_estados_ts ON sueno_estados(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_motor_estados_ts ON motor_estados(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_motor_habilidades_nombre ON motor_habilidades(nombre)',
            'CREATE INDEX IF NOT EXISTS idx_patrones_det_ts ON patrones_detectados(timestamp)',
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_redes_sinap_unique ON redes_sinapticas(origen, destino)',
            'CREATE INDEX IF NOT EXISTS idx_conv_session_ts ON conversaciones(session_id, timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_conv_ts ON conversaciones(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_conv_temas_session ON conversacion_temas(session_id, tema)',
            'CREATE INDEX IF NOT EXISTS idx_snapshots_tipo_ts ON sistema_snapshots(tipo, timestamp DESC)',
            'CREATE INDEX IF NOT EXISTS idx_resumenes_dia ON sistema_resumenes_diarios(dia_index DESC)',
            'CREATE INDEX IF NOT EXISTS idx_testamentos_ts ON sistema_testamentos(timestamp DESC)',
            'CREATE INDEX IF NOT EXISTS idx_telemetria_tipo_ts ON sistema_telemetria(tipo, timestamp DESC)',
        ];

        for (const idx of indexes) {
            try { await this.db.exec(idx); }
            catch (err) { console.warn(`⚠️ ${idx.substring(0, 60)}…`, err.message); }
        }
    }

    async createAllViews() {
        const views = [
            `CREATE VIEW IF NOT EXISTS vista_salud_sistema AS
             SELECT timestamp, estabilidad, rendimiento, nivel_consciencia,
                    (estabilidad + rendimiento + nivel_consciencia) / 3 AS salud_general,
                    CASE WHEN estabilidad > 0.7 AND rendimiento > 0.6 THEN 'Óptimo'
                         WHEN estabilidad > 0.5 AND rendimiento > 0.4 THEN 'Normal'
                         ELSE 'Crítico' END AS estado_salud
             FROM sistema_estados`,
            `CREATE VIEW IF NOT EXISTS vista_resumen_emocional AS
             SELECT timestamp, alegria, tristeza, miedo, ira, confianza, ansiedad, bienestar,
                    (alegria + confianza) AS emociones_positivas,
                    (tristeza + miedo + ira + ansiedad) AS emociones_negativas,
                    (alegria + confianza) - (tristeza + miedo + ira + ansiedad) AS balance_emocional
             FROM emociones_estados`,
            `CREATE VIEW IF NOT EXISTS vista_conversacion_resumen AS
             SELECT session_id, COUNT(*) AS total_turnos,
                    MIN(timestamp) AS primera_interaccion,
                    MAX(timestamp) AS ultima_interaccion,
                    AVG(sentimiento) AS sentimiento_medio,
                    SUM(CASE WHEN rol = 'usuario' THEN 1 ELSE 0 END) AS turnos_usuario,
                    SUM(CASE WHEN rol = 'cerebro' THEN 1 ELSE 0 END) AS turnos_cerebro
             FROM conversaciones GROUP BY session_id`,
            `CREATE VIEW IF NOT EXISTS vista_snapshots_por_tipo AS
             SELECT tipo, COUNT(*) AS total, AVG(size_bytes) AS avg_size,
                    MAX(timestamp) AS last_snapshot, MIN(timestamp) AS first_snapshot
             FROM sistema_snapshots GROUP BY tipo ORDER BY total DESC`,
            `CREATE VIEW IF NOT EXISTS vista_memoria_completa AS
             SELECT 'episodica' AS tipo, COUNT(*) AS n FROM memoria_episodica
             UNION ALL SELECT 'semantica', COUNT(*) FROM memoria_semantica
             UNION ALL SELECT 'procedural', COUNT(*) FROM memoria_procedural
             UNION ALL SELECT 'emocional', COUNT(*) FROM memoria_emocional
             UNION ALL SELECT 'espacial', COUNT(*) FROM memoria_espacial
             UNION ALL SELECT 'social', COUNT(*) FROM memoria_social
             UNION ALL SELECT 'motor', COUNT(*) FROM memoria_motor`,
            `CREATE VIEW IF NOT EXISTS vista_otros_resumen AS
             SELECT agente_id, nombre, interactions, last_seen_at,
                    (SELECT COUNT(*) FROM yo_pares WHERE peer_id = agente_id) AS is_peer
             FROM yo_otros_agentes ORDER BY last_seen_at DESC`,
        ];

        for (const v of views) {
            try { await this.db.exec(v); }
            catch (err) { console.warn('⚠️ Vista:', err.message); }
        }
    }

    async createAllTriggers() {
        const triggers = [
            `CREATE TRIGGER IF NOT EXISTS trigger_anomalia_miedo
             AFTER INSERT ON emociones_estados
             WHEN NEW.miedo > 70
             BEGIN
                INSERT INTO analisis_anomalias (timestamp, sim_time, variable, valor, esperado, desviacion, gravedad)
                VALUES (NEW.timestamp, NEW.sim_time, 'miedo', NEW.miedo, 20, NEW.miedo - 20,
                        CASE WHEN NEW.miedo > 85 THEN 0.9 ELSE 0.5 END);
             END`,
            `CREATE TRIGGER IF NOT EXISTS trigger_conversacion_tema
             AFTER INSERT ON conversaciones
             WHEN NEW.rol = 'usuario' AND NEW.intent IS NOT NULL
             BEGIN
                INSERT INTO conversacion_temas (session_id, tema, frecuencia, ultima_mencion, sentimiento)
                VALUES (NEW.session_id, NEW.intent, 1, NEW.timestamp, NEW.sentimiento)
                ON CONFLICT(session_id, tema) DO UPDATE SET
                    frecuencia = frecuencia + 1,
                    ultima_mencion = NEW.timestamp,
                    sentimiento = (sentimiento * frecuencia + NEW.sentimiento) / (frecuencia + 1);
             END`,
        ];
        for (const t of triggers) {
            try { await this.db.exec(t); }
            catch (err) { console.warn('⚠️ Trigger:', err.message); }
        }
    }

    async createAllFunctions() {
        const driver = this.db.driver || (this.db.config && this.db.config.driver);
        const raw = this.db.db || driver;
        if (!raw || typeof raw.aggregate !== 'function') {
            console.error('❌ No se pudieron registrar funciones SQLite.');
            return false;
        }

        raw.aggregate('MEDIAN', {
            start: [],
            step: function (arr, value) { if (value != null) arr.push(value); },
            result: function (arr) {
                if (!arr || arr.length === 0) return null;
                const sorted = arr.slice().sort((a, b) => a - b);
                const mid = Math.floor(sorted.length / 2);
                return sorted.length % 2 === 0
                    ? (sorted[mid - 1] + sorted[mid]) / 2
                    : sorted[mid];
            },
        });

        raw.aggregate('STDDEV', {
            start: { n: 0, sum: 0, sumSq: 0 },
            step: function (state, value) {
                if (value != null) {
                    state.n += 1;
                    state.sum += value;
                    state.sumSq += value * value;
                }
            },
            result: function (state) {
                if (state.n < 2) return 0;
                const mean = state.sum / state.n;
                return Math.sqrt(Math.max(0, (state.sumSq / state.n) - mean * mean));
            },
        });

        raw.aggregate('CORR', {
            start: { n: 0, sumX: 0, sumY: 0, sumXY: 0, sumX2: 0, sumY2: 0 },
            step: function (state, x, y) {
                if (x == null || y == null) return;
                state.n += 1;
                state.sumX += x;
                state.sumY += y;
                state.sumXY += x * y;
                state.sumX2 += x * x;
                state.sumY2 += y * y;
            },
            result: function (state) {
                if (state.n < 2) return 0;
                const n = state.n;
                const num = n * state.sumXY - state.sumX * state.sumY;
                const den = Math.sqrt(
                    (n * state.sumX2 - state.sumX * state.sumX) *
                    (n * state.sumY2 - state.sumY * state.sumY)
                );
                return den === 0 ? 0 : num / den;
            },
        });

        console.log('📊 Funciones personalizadas registradas: MEDIAN, STDDEV, CORR');
        return true;
    }

    async initializeData() {
        const count = await this.db.get('SELECT COUNT(*) AS c FROM sistema_estados');
        if (count.c === 0) {
            await this.saveState('sistema_estados', {
                estabilidad: 0.8,
                rendimiento: 0.7,
                nivel_consciencia: 0.1,
                integridad: 0.9,
                emergencia: 0,
                alertas_activas: 0,
                datos: JSON.stringify({ initialized: true, version: '7.0' }),
            });

            const umbrales = [
                { v: 'oxigeno', min: 70, max: 100, cri: 30, adv: 50 },
                { v: 'energia', min: 40, max: 100, cri: 15, adv: 25 },
                { v: 'cortisol', min: 0, max: 40, cri: 80, adv: 60 },
                { v: 'toxicidad', min: 0, max: 20, cri: 70, adv: 50 },
                { v: 'estabilidad', min: 0.6, max: 1.0, cri: 0.3, adv: 0.5 },
            ];
            for (const u of umbrales) {
                await this.db.run(
                    `INSERT OR IGNORE INTO config_umbrales (variable, minimo, maximo, critico, advertencia)
                     VALUES (?, ?, ?, ?, ?)`,
                    [u.v, u.min, u.max, u.cri, u.adv]
                );
            }
            const params = [
                { k: 'auto_save_interval', v: '100', t: 'integer', d: 'Intervalo de guardado' },
                { k: 'neuroplasticity_rate', v: '0.15', t: 'float', d: 'Neuroplasticidad' },
                { k: 'learning_rate', v: '0.12', t: 'float', d: 'Tasa de aprendizaje' },
            ];
            for (const p of params) {
                await this.db.run(
                    `INSERT OR IGNORE INTO config_parametros (clave, valor, tipo, descripcion)
                     VALUES (?, ?, ?, ?)`,
                    [p.k, p.v, p.t, p.d]
                );
            }
        }
    }

    // ============================================================
    // MÉTODO GENÉRICO saveState
    // ============================================================
    async saveState(table, data) {
        if (!this._timestampedTables.has(table)) {
            throw new Error(`saveState: tabla no timestamped o desconocida: ${table}`);
        }
        const payload = { ...data };
        payload.timestamp = payload.timestamp ?? Date.now();

        const validColumns = await this._getTableColumns(table);
        if (!validColumns.length) throw new Error(`Tabla sin columnas: ${table}`);

        const columns = Object.keys(payload).filter(c => validColumns.includes(c));
        if (columns.length === 0) {
            throw new Error(`Ninguna columna válida para ${table}. Recibidas: ${Object.keys(payload).join(',')}`);
        }

        const placeholders = columns.map(() => '?').join(',');
        const values = columns.map(k => payload[k]);
        const query = `INSERT OR REPLACE INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`;

        const startTime = Date.now();
        try {
            const result = await this.db.run(query, values);
            this._trackQuery(startTime);
            this._countCache.at = 0;
            return result;
        } catch (error) {
            this.metrics.errors++;
            console.error(`❌ Error guardando en ${table}:`, error.message);
            throw error;
        }
    }

    // ============================================================
    // MÉTODOS DE GUARDADO ESPECÍFICOS
    // ============================================================
    async saveSystemState(state) {
        return this.saveState('sistema_estados', {
            estabilidad: state.stability ?? 0,
            rendimiento: state.performance ?? 0,
            nivel_consciencia: state.consciousnessLevel ?? 0,
            integridad: state.integrity ?? 1,
            emergencia: state.emergency ? 1 : 0,
            alertas_activas: state.activeAlerts ?? 0,
            datos: JSON.stringify({ time: state.systemTime, cycles: state.cycleCount }),
        });
    }

    async saveEmotionalState(state) {
        return this.saveState('emociones_estados', {
            sim_time: state.sim_time ?? 0,
            alegria: state.alegria ?? 20, tristeza: state.tristeza ?? 10,
            miedo: state.miedo ?? 5, ira: state.ira ?? 5, asco: state.asco ?? 3,
            sorpresa: state.sorpresa ?? 8, confianza: state.confianza ?? 50,
            verguenza: state.verguenza ?? 5, orgullo: state.orgullo ?? 15,
            culpa: state.culpa ?? 5, envidia: state.envidia ?? 3,
            gratitud: state.gratitud ?? 20, esperanza: state.esperanza ?? 30,
            aceptacion: state.aceptacion ?? 40, frustracion: state.frustracion ?? 20,
            nostalgia: state.nostalgia ?? 15, conexion: state.conexion ?? 45,
            soledad: state.soledad ?? 10, ansiedad: state.ansiedad ?? 20,
            bienestar: state.bienestar ?? 65, depresion: state.depresion ?? 10,
            euforia: state.euforia ?? 5,
        });
    }

    async saveBiochemicalState(state) {
        await this.saveState('bioquimica_estados', {
            sim_time: state.sim_time ?? 0,
            oxigeno: state.oxigeno ?? 0, energia: state.energia ?? 0,
            toxicidad: state.toxicidad ?? 0, temperatura: state.temperatura ?? 37,
            ph: state.ph ?? 7.4, glucosa: state.glucosa ?? 80,
            lactato: state.lactato ?? 10, creatinina: state.creatinina ?? 1,
            urea: state.urea ?? 20, estado_hidratacion: state.estadoHidratacion ?? 80,
            dioxido_carbono: state.dioxidoCarbono ?? 0,
            monoxido_carbono: state.monoxidoCarbono ?? 0,
            oxido_nitrico: state.oxidoNitrico ?? 5,
            recuperacion: state.recuperacion ?? 75,
            fatiga_acumulada: state.fatigaAcumulada ?? 0,
        });
        await this.saveState('bioquimica_neurotransmisores', {
            sim_time: state.sim_time ?? 0,
            dopamina: state.dopamina ?? 50, serotonina: state.serotonina ?? 50,
            noradrenalina: state.noradrenalina ?? 50, cortisol: state.cortisol ?? 20,
            oxitocina: state.oxitocina ?? 30, gaba: state.gaba ?? 50,
            glutamato: state.glutamato ?? 50, endorfinas: state.endorfinas ?? 30,
            acetilcolina: state.acetilcolina ?? 50, adrenalina: state.adrenalina ?? 10,
            histamina: state.histamina ?? 20, melatonina: state.melatonina ?? 20,
        });
        await this.saveState('bioquimica_signos_vitales', {
            sim_time: state.sim_time ?? 0,
            frecuencia_cardiaca: state.frecuenciaCardiaca ?? 72,
            presion_sistolica: state.presionArterial?.sistolica ?? 120,
            presion_diastolica: state.presionArterial?.diastolica ?? 80,
            saturacion_oxigeno: state.saturacionOxigeno ?? 98,
            ritmo_respiratorio: state.ritmoRespiratorio ?? 16,
            variabilidad_cardiaca: state.variabilidadCardiaca ?? 50,
        });
    }

    async saveCognitiveState(state) {
        return this.saveState('cognitivo_estados', {
            sim_time: state.sim_time ?? 0,
            atencion: state.atencion ?? 0, concentracion: state.concentracion ?? 0,
            memoria_trabajo: state.memoriaTrabajo ?? 0,
            velocidad_procesamiento: state.velocidadProcesamiento ?? 0,
            razonamiento: state.razonamiento ?? 0,
            toma_decisiones: state.tomaDecisiones ?? 0,
            planificacion: state.planificacion ?? 0,
            flexibilidad: state.flexibilidad ?? 0,
            inhibicion: state.inhibicion ?? 0,
            creatividad: state.creatividad ?? 0,
            intuicion: state.intuicion ?? 0,
            curiosidad: state.curiosidad ?? 0,
            insight: state.insight ?? 0, fluidez: state.fluidez ?? 0,
            carga: state.carga ?? 0, fatiga: state.fatiga ?? 0,
            estres: state.estres ?? 0, autoconciencia: state.autoconciencia ?? 0,
            monitoreo: state.monitoreo ?? 0, regulacion: state.regulacion ?? 0,
            aprendizaje: state.aprendizaje ?? 0,
        });
    }

    async savePersonality(traits, simTime = 0) {
        return this.saveState('personalidad_rasgos', {
            timestamp: Date.now(),
            sim_time: simTime,
            apertura: traits.openness ?? 0.5,
            conciencia: traits.conscientiousness ?? 0.5,
            extraversion: traits.extraversion ?? 0.5,
            amabilidad: traits.agreeableness ?? 0.5,
            neuroticismo: traits.neuroticism ?? 0.5,
        });
    }

    async saveMotivationState(state) {
        return this.saveState('motivacion_estados', {
            sim_time: state.sim_time ?? 0,
            intensidad: state.intensidadMotivacional ?? 0,
            satisfaccion: state.satisfaccionGeneral ?? 0,
            urgencia: state.urgencia ?? 0,
            persistencia: state.persistencia ?? 0,
            flexibilidad: state.flexibilidadMotivacional ?? 0,
            impulso_actual: state.impulsoActual || '',
            nivel_activacion: state.nivelActivacion ?? 0,
            foco_motivacional: state.focoMotivacional ?? 0,
            frustracion: state.frustracion ?? 0,
            esperanza: state.esperanza ?? 0,
            determinacion: state.determinacion ?? 0,
        });
    }

    async saveDecision(decision) {
        const result = await this.db.run(
            `INSERT INTO cognitivo_decisiones
                (timestamp, sim_time, decision, opciones, contexto, confianza,
                 tiempo_procesamiento, emocion_dominante, resultado)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                decision.timestamp ?? Date.now(), decision.sim_time ?? 0,
                typeof decision.decision === 'object'
                    ? JSON.stringify(decision.decision)
                    : String(decision.decision || ''),
                JSON.stringify(decision.opciones || []).substring(0, 2000),
                JSON.stringify(decision.contexto || {}).substring(0, 2000),
                decision.confianza ?? decision.confidence ?? 0.5,
                decision.tiempo_procesamiento ?? decision.processingTime ?? 0,
                decision.emocion_dominante || decision.emocion || 'neutral',
                decision.resultado || 'pendiente',
            ]
        );
        this._countCache.at = 0;
        return result;
    }

    async saveThought(thought) {
        const tipo = thought.tipo || 'consciente';
        if (RESERVED_THOUGHT_TYPES.has(tipo)) {
            const targetTable = RESERVED_TYPE_TO_TABLE[tipo] || 'sistema_telemetria';
            console.warn(`⚠️ saveThought() rechazó "${tipo}". Usa el método dedicado para ${targetTable}.`);
            return null;
        }

        const result = await this.db.run(
            `INSERT INTO cognitivo_pensamientos
                (timestamp, sim_time, contenido, tipo, intensidad, emocion_asociada, nivel_consciencia)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                thought.timestamp ?? Date.now(), thought.sim_time ?? 0,
                thought.contenido || '', tipo,
                thought.intensidad ?? 0.5,
                thought.emocion_asociada || 'neutral',
                thought.nivel_consciencia ?? 0.5,
            ]
        );
        this._countCache.at = 0;
        return result;
    }

    async saveConnection(origin, destination, strength = 0.5) {
        const existing = await this.db.get(
            'SELECT id FROM redes_sinapticas WHERE origen = ? AND destino = ?',
            [origin, destination]
        );
        if (existing) {
            await this.db.run(
                'UPDATE redes_sinapticas SET fuerza = ?, ultima_actualizacion = ? WHERE id = ?',
                [strength, Date.now(), existing.id]
            );
        } else {
            await this.db.run(
                `INSERT INTO redes_sinapticas (origen, destino, fuerza, plasticidad, ultima_actualizacion)
                 VALUES (?, ?, ?, ?, ?)`,
                [origin, destination, strength, 0.5, Date.now()]
            );
        }
    }

    async saveSleepState(state) {
        return this.saveState('sueno_estados', {
            sim_time: state.sim_time ?? 0,
            estado: state.estado || 'despierto',
            presion_sueno: state.presionSueño ?? state.presion_sueno ?? 0,
            deuda_sueno: state.deudaSueño ?? state.deuda_sueno ?? 0,
            profundidad: state.profundidad ?? 0,
            calidad_sueno: state.calidadSueño ?? state.calidad_sueno ?? 0.8,
            eficiencia_sueno: state.eficienciaSueño ?? state.eficiencia_sueno ?? 0.7,
            tiempo_dormido: state.tiempoDormido ?? state.tiempo_dormido ?? 0,
            ciclos_completos: state.ciclosCompletos ?? state.ciclos_completos ?? 0,
            despertares: state.despertares ?? 0,
        });
    }

    async saveDream(dream) {
        return this.db.run(
            `INSERT INTO sueno_sueños
                (timestamp, sim_time, contenido, tipo, emocion, tema, intensidad, vividness, duracion)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                dream.timestamp ?? Date.now(), dream.sim_time ?? 0,
                dream.contenido || dream.tema || '',
                dream.tipo || 'narrativo',
                dream.emocion || 'neutral',
                dream.tema || '',
                dream.intensidad ?? 0.5,
                dream.vividness ?? 0.5,
                dream.duracion ?? 10,
            ]
        );
    }

    async saveMotorState(state) {
        return this.saveState('motor_estados', {
            sim_time: state.sim_time ?? 0,
            coordinacion: state.coordinacion ?? 80, fuerza: state.fuerza ?? 75,
            velocidad: state.velocidad ?? 70, precision: state.precision ?? 72,
            agilidad: state.agilidad ?? 65, equilibrio: state.equilibrio ?? 68,
            resistencia: state.resistencia ?? 75, fatiga: state.fatiga ?? 20,
            recuperacion: state.recuperacion ?? 70,
            control_voluntario: state.controlVoluntario ?? 78,
            control_automatico: state.controlAutomatico ?? 82,
            fluidez: state.fluidez ?? 74, tension: state.tension ?? 25,
            relajacion: state.relajacion ?? 60, estabilidad: state.estabilidad ?? 76,
            precision_fina: state.precisionFina ?? 70,
            fuerza_explosiva: state.fuerzaExplosiva ?? 65,
            tiempo_reaccion: state.tiempoReaccion ?? 60,
            propiocepcion: state.propiocepcion ?? 65,
            reflejos: state.reflejos ?? 75,
        });
    }

    async saveSkill(skill) {
        const existing = await this.db.get(
            'SELECT id FROM memoria_procedural WHERE habilidad = ?',
            [skill.habilidad || skill.nombre]
        );
        const now = Date.now();
        if (existing) {
            await this.db.run(
                `UPDATE memoria_procedural
                 SET nivel = ?, practicas = ?, eficiencia = ?, importancia = ?, ultima_practica = ?
                 WHERE id = ?`,
                [
                    skill.nivel ?? 0, skill.practicas ?? 0,
                    skill.eficiencia ?? 0.5, skill.importancia ?? 0.5,
                    now, existing.id,
                ]
            );
        } else {
            await this.db.run(
                `INSERT INTO memoria_procedural
                    (habilidad, nivel, practicas, eficiencia, complejidad, importancia, ultima_practica)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    skill.habilidad || skill.nombre || 'desconocida',
                    skill.nivel ?? 0, skill.practicas ?? 0,
                    skill.eficiencia ?? 0.5, skill.complejidad ?? 5,
                    skill.importancia ?? 0.5, now,
                ]
            );
        }
        this._invalidateCache('memories');
    }

    async saveMotorAction(action) {
        const result = await this.db.run(
            `INSERT INTO motor_acciones
                (timestamp, sim_time, tipo, duracion, exito, calidad, probabilidad, es_reflejo)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                action.timestamp ?? Date.now(), action.sim_time ?? 0,
                action.tipo || 'desconocida', action.duracion ?? 0,
                action.exito ? 1 : 0, action.calidad ?? 0.7,
                action.probabilidad ?? 0.7, action.esReflejo ? 1 : 0,
            ]
        );
        this._countCache.at = 0;
        return result;
    }

    async saveLearningEvent(event) {
        const result = await this.db.run(
            `INSERT INTO cognitivo_aprendizaje
                (timestamp, sim_time, habilidad, nivel_anterior, nivel_nuevo, ganancia, metodo, exito)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                event.timestamp ?? Date.now(), event.sim_time ?? 0,
                event.habilidad || 'general',
                event.nivel_anterior ?? 0, event.nivel_nuevo ?? 0,
                event.ganancia ?? 0, event.metodo || 'interacción',
                event.exito === false ? 0 : 1,
            ]
        );
        this._invalidateCache('learning');
        this._countCache.at = 0;
        return result;
    }

    async saveSituationEvent(type, intensity, source = 'api') {
        const result = await this.db.run(
            `INSERT INTO sistema_eventos (timestamp, sim_time, tipo, fuente, datos, importancia)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
                Date.now(), 0, 'situation', source,
                JSON.stringify({ type, intensity }),
                Math.round(intensity * 5),
            ]
        );
        this._countCache.at = 0;
        return result;
    }

    // ============================================================
    // MEMORIAS — GUARDADO
    // ============================================================
    async saveMemory(memory) {
        const now = Date.now();
        const result = await this.db.run(
            `INSERT INTO memoria_episodica
                (timestamp, sim_time, contenido, contexto, fuerza, importancia,
                 emocion_asociada, consolidada, accesos, ultimo_acceso)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                memory.timestamp ?? now, memory.sim_time ?? 0,
                memory.contenido || '', memory.contexto || '',
                memory.fuerza ?? 0.5, memory.importancia ?? 0.5,
                memory.emocion_asociada || 'neutral',
                memory.consolidada ? 1 : 0,
                memory.accesos ?? 0, now,
            ]
        );
        this._invalidateCache('memories');
        this._invalidateCache('memory_');
        this._countCache.at = 0;
        return result;
    }

    async saveEmotionalMemory(memory) {
        if (!memory || !memory.contenido) return null;
        const now = Date.now();
        try {
            return await this.db.run(
                `INSERT INTO memoria_emocional
                    (timestamp, sim_time, contenido, emocion, intensidad, importancia, ultimo_acceso)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(contenido) DO UPDATE SET
                    emocion = excluded.emocion,
                    intensidad = (memoria_emocional.intensidad + excluded.intensidad) / 2,
                    importancia = MAX(memoria_emocional.importancia, excluded.importancia),
                    ultimo_acceso = excluded.ultimo_acceso,
                    sim_time = excluded.sim_time`,
                [
                    memory.timestamp ?? now, memory.sim_time ?? 0,
                    memory.contenido,
                    memory.emocion || 'neutral',
                    memory.intensidad ?? 0.5,
                    memory.importancia ?? 0.5,
                    now,
                ]
            );
        } catch (err) {
            await this.db.run(
                `DELETE FROM memoria_emocional WHERE contenido = ?`,
                [memory.contenido]
            );
            return await this.db.run(
                `INSERT INTO memoria_emocional
                    (timestamp, sim_time, contenido, emocion, intensidad, importancia, ultimo_acceso)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    memory.timestamp ?? now, memory.sim_time ?? 0,
                    memory.contenido,
                    memory.emocion || 'neutral',
                    memory.intensidad ?? 0.5,
                    memory.importancia ?? 0.5,
                    now,
                ]
            );
        }
    }

    async saveSpatialMemory(memory) {
        if (!memory || !memory.ubicacion) return null;
        const now = Date.now();
        return this.db.run(
            `INSERT INTO memoria_espacial
                (ubicacion, coordenadas_x, coordenadas_y, coordenadas_z,
                 precision, importancia, ultimo_acceso)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(ubicacion) DO UPDATE SET
                precision = (memoria_espacial.precision + excluded.precision) / 2,
                importancia = MAX(memoria_espacial.importancia, excluded.importancia),
                coordenadas_x = COALESCE(excluded.coordenadas_x, memoria_espacial.coordenadas_x),
                coordenadas_y = COALESCE(excluded.coordenadas_y, memoria_espacial.coordenadas_y),
                coordenadas_z = COALESCE(excluded.coordenadas_z, memoria_espacial.coordenadas_z),
                ultimo_acceso = excluded.ultimo_acceso`,
            [
                memory.ubicacion,
                memory.coordenadas_x ?? 0,
                memory.coordenadas_y ?? 0,
                memory.coordenadas_z ?? 0,
                memory.precision ?? 0.5,
                memory.importancia ?? 0.5,
                now,
            ]
        );
    }

    async saveSocialMemory(memory) {
        if (!memory || !memory.entidad) return null;
        const now = Date.now();
        return this.db.run(
            `INSERT INTO memoria_social
                (entidad, relacion, confianza, conexion, interacciones, ultima_interaccion)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(entidad) DO UPDATE SET
                confianza = (memoria_social.confianza + excluded.confianza) / 2,
                conexion = (memoria_social.conexion + excluded.conexion) / 2,
                interacciones = memoria_social.interacciones + 1,
                ultima_interaccion = excluded.ultima_interaccion,
                relacion = COALESCE(excluded.relacion, memoria_social.relacion)`,
            [
                memory.entidad,
                memory.relacion || 'conocido',
                memory.confianza ?? 0.5,
                memory.conexion ?? 0.5,
                1,
                now,
            ]
        );
    }

    async saveMotorMemory(memory) {
        if (!memory || !memory.habilidad) return null;
        const now = Date.now();
        return this.db.run(
            `INSERT INTO memoria_motor
                (timestamp, sim_time, habilidad, nivel, practicas, precision, fluidez, importancia, ultimo_acceso)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(habilidad) DO UPDATE SET
                nivel = (memoria_motor.nivel + excluded.nivel) / 2,
                practicas = memoria_motor.practicas + 1,
                precision = (memoria_motor.precision + excluded.precision) / 2,
                fluidez = (memoria_motor.fluidez + excluded.fluidez) / 2,
                importancia = MAX(memoria_motor.importancia, excluded.importancia),
                ultimo_acceso = excluded.ultimo_acceso,
                sim_time = excluded.sim_time`,
            [
                memory.timestamp ?? now, memory.sim_time ?? 0,
                memory.habilidad,
                memory.nivel ?? 0,
                1,
                memory.precision ?? 0.5,
                memory.fluidez ?? 0.5,
                memory.importancia ?? 0.5,
                now,
            ]
        );
    }

    async saveMemoryBundle(bundle) {
        if (!bundle || typeof bundle !== 'object') return { saved: 0 };
        let saved = 0;

        if (Array.isArray(bundle.episodica)) {
            for (const m of bundle.episodica) {
                try { await this.saveMemory(m); saved++; } catch (_) {}
            }
        }
        if (Array.isArray(bundle.emocional)) {
            for (const m of bundle.emocional) {
                try { await this.saveEmotionalMemory(m); saved++; } catch (_) {}
            }
        }
        if (Array.isArray(bundle.espacial)) {
            for (const m of bundle.espacial) {
                try { await this.saveSpatialMemory(m); saved++; } catch (_) {}
            }
        }
        if (Array.isArray(bundle.social)) {
            for (const m of bundle.social) {
                try { await this.saveSocialMemory(m); saved++; } catch (_) {}
            }
        }
        if (Array.isArray(bundle.motor)) {
            for (const m of bundle.motor) {
                try { await this.saveMotorMemory(m); saved++; } catch (_) {}
            }
        }
        if (Array.isArray(bundle.semantica)) {
            for (const m of bundle.semantica) {
                try {
                    await this.db.run(
                        `INSERT INTO memoria_semantica
                            (concepto, significado, fuerza, contextos, ultima_actualizacion)
                         VALUES (?, ?, ?, ?, ?)
                         ON CONFLICT(concepto) DO UPDATE SET
                            fuerza = MAX(memoria_semantica.fuerza, excluded.fuerza),
                            contextos = memoria_semantica.contextos + 1,
                            ultima_actualizacion = excluded.ultima_actualizacion`,
                        [
                            m.concepto, m.significado || '',
                            m.fuerza ?? 0.3, m.contextos ?? 1,
                            m.ultima_actualizacion ?? Date.now(),
                        ]
                    );
                    saved++;
                } catch (_) {}
            }
        }
        if (Array.isArray(bundle.procedural)) {
            for (const m of bundle.procedural) {
                try { await this.saveSkill(m); saved++; } catch (_) {}
            }
        }

        return { saved };
    }

    // ============================================================
    // MEMORIAS — RECUPERACIÓN
    // ============================================================
    async getEpisodicMemories(limit = 500) {
        const safeLimit = Math.max(1, Math.min(5000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM memoria_episodica ORDER BY timestamp DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getSemanticMemories(limit = 2000) {
        const safeLimit = Math.max(1, Math.min(10000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM memoria_semantica ORDER BY fuerza DESC, contextos DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getProceduralMemories(limit = 500) {
        const safeLimit = Math.max(1, Math.min(2000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM memoria_procedural ORDER BY nivel DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getEmotionalMemories(limit = 500) {
        const safeLimit = Math.max(1, Math.min(2000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM memoria_emocional ORDER BY importancia DESC, timestamp DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getSpatialMemories(limit = 500) {
        const safeLimit = Math.max(1, Math.min(2000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM memoria_espacial ORDER BY importancia DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getSocialMemories(limit = 500) {
        const safeLimit = Math.max(1, Math.min(2000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM memoria_social ORDER BY conexion DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getMotorMemories(limit = 500) {
        const safeLimit = Math.max(1, Math.min(2000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM memoria_motor ORDER BY nivel DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    // ============================================================
    // OTROS AGENTES
    // ============================================================
    async saveAgent(agent) {
        if (!agent || !agent.id) return null;
        const now = Date.now();
        const payload = JSON.stringify(agent);
        return this.db.run(
            `INSERT INTO yo_otros_agentes
                (agente_id, nombre, first_seen_at, last_seen_at, interactions,
                 inferred, theory_of_mind, patterns, relationship,
                 significant_moments, payload, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(agente_id) DO UPDATE SET
                nombre = excluded.nombre,
                last_seen_at = excluded.last_seen_at,
                interactions = excluded.interactions,
                inferred = excluded.inferred,
                theory_of_mind = excluded.theory_of_mind,
                patterns = excluded.patterns,
                relationship = excluded.relationship,
                significant_moments = excluded.significant_moments,
                payload = excluded.payload,
                updated_at = excluded.updated_at`,
            [
                agent.id,
                agent.name || null,
                agent.firstSeenAt ?? now,
                agent.lastSeenAt ?? now,
                agent.interactions ?? 0,
                agent.inferred ? JSON.stringify(agent.inferred) : null,
                agent.theoryOfMind ? JSON.stringify(agent.theoryOfMind) : null,
                agent.patterns ? JSON.stringify(agent.patterns) : null,
                agent.relationship ? JSON.stringify(agent.relationship) : null,
                agent.significantMoments ? JSON.stringify(agent.significantMoments) : null,
                payload,
                now,
            ]
        );
    }

    async getAgents(limit = 100) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            const rows = await this.db.all(
                `SELECT * FROM yo_otros_agentes ORDER BY last_seen_at DESC LIMIT ?`,
                safeLimit
            );
            return rows.map(r => {
                if (r.payload) {
                    try { return JSON.parse(r.payload); } catch (_) {}
                }
                return {
                    id: r.agente_id,
                    name: r.nombre,
                    firstSeenAt: r.first_seen_at,
                    lastSeenAt: r.last_seen_at,
                    interactions: r.interactions,
                    inferred: r.inferred ? JSON.parse(r.inferred) : null,
                    theoryOfMind: r.theory_of_mind ? JSON.parse(r.theory_of_mind) : null,
                    patterns: r.patterns ? JSON.parse(r.patterns) : null,
                    relationship: r.relationship ? JSON.parse(r.relationship) : null,
                    significantMoments: r.significant_moments
                        ? JSON.parse(r.significant_moments)
                        : null,
                };
            });
        } catch (_) { return []; }
    }

    async getAgentById(agenteId) {
        try {
            const r = await this.db.get(
                `SELECT * FROM yo_otros_agentes WHERE agente_id = ?`,
                [agenteId]
            );
            if (!r) return null;
            if (r.payload) {
                try { return JSON.parse(r.payload); } catch (_) {}
            }
            return {
                id: r.agente_id,
                name: r.nombre,
                firstSeenAt: r.first_seen_at,
                lastSeenAt: r.last_seen_at,
                interactions: r.interactions,
            };
        } catch (_) { return null; }
    }

    // ============================================================
    // PARES
    // ============================================================
    async savePeer(peer) {
        if (!peer || !peer.id) return null;
        const now = Date.now();
        const payload = JSON.stringify(peer);
        return this.db.run(
            `INSERT INTO yo_pares
                (peer_id, nombre, signature, first_contact_at, last_contact_at,
                 contacts, inferred, recognition, connection, shared_moments,
                 inbox, outbox, payload, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(peer_id) DO UPDATE SET
                nombre = excluded.nombre,
                signature = excluded.signature,
                last_contact_at = excluded.last_contact_at,
                contacts = excluded.contacts,
                inferred = excluded.inferred,
                recognition = excluded.recognition,
                connection = excluded.connection,
                shared_moments = excluded.shared_moments,
                inbox = excluded.inbox,
                outbox = excluded.outbox,
                payload = excluded.payload,
                updated_at = excluded.updated_at`,
            [
                peer.id,
                peer.name || peer.nombre || null,
                peer.signature ? JSON.stringify(peer.signature) : null,
                peer.firstContactAt ?? now,
                peer.lastContactAt ?? now,
                peer.contacts ?? 0,
                peer.inferred ? JSON.stringify(peer.inferred) : null,
                peer.recognition ? JSON.stringify(peer.recognition) : null,
                peer.connection ? JSON.stringify(peer.connection) : null,
                peer.sharedMoments ? JSON.stringify(peer.sharedMoments) : null,
                peer.inbox ? JSON.stringify(peer.inbox) : null,
                peer.outbox ? JSON.stringify(peer.outbox) : null,
                payload,
                now,
            ]
        );
    }

    async getPeers(limit = 100) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            const rows = await this.db.all(
                `SELECT * FROM yo_pares ORDER BY last_contact_at DESC LIMIT ?`,
                safeLimit
            );
            return rows.map(r => {
                if (r.payload) {
                    try { return JSON.parse(r.payload); } catch (_) {}
                }
                return {
                    id: r.peer_id,
                    name: r.nombre,
                    signature: r.signature ? JSON.parse(r.signature) : null,
                    firstContactAt: r.first_contact_at,
                    lastContactAt: r.last_contact_at,
                    contacts: r.contacts,
                };
            });
        } catch (_) { return []; }
    }

    async getPeerById(peerId) {
        try {
            const r = await this.db.get(
                `SELECT * FROM yo_pares WHERE peer_id = ?`,
                [peerId]
            );
            if (!r) return null;
            if (r.payload) {
                try { return JSON.parse(r.payload); } catch (_) {}
            }
            return { id: r.peer_id, name: r.nombre };
        } catch (_) { return null; }
    }

    // ============================================================
    // CONVERSACIÓN
    // ============================================================
    async saveConversationBatch(messages) {
        if (!Array.isArray(messages) || messages.length === 0) return 0;
        const maxContent = TUNING.chat.maxMessageLength;
        const stmt = `INSERT INTO conversaciones
            (session_id, timestamp, sim_time, rol, contenido, intent, emocion, sentimiento, confianza, metadata)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        let count = 0;
        for (const m of messages) {
            try {
                await this.db.run(stmt, [
                    m.sessionId,
                    m.timestamp ?? Date.now(),
                    m.simTime ?? m.sim_time ?? 0,
                    m.role ?? m.rol ?? 'usuario',
                    (m.content || '').substring(0, maxContent),
                    m.intent || null,
                    m.emotion || m.emocion || null,
                    m.sentiment ?? m.sentimiento ?? 0,
                    m.confidence ?? m.confianza ?? 0,
                    m.metadata || '{}',
                ]);
                count++;
            } catch (err) {
                console.warn(`⚠️ Error guardando mensaje: ${err.message}`);
            }
        }
        this._countCache.at = 0;
        return count;
    }

    async getConversationHistory(sessionId, limit = 50) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        return this.db.all(
            `SELECT id, session_id, timestamp, sim_time, rol, contenido, intent,
                    emocion, sentimiento, confianza, metadata
             FROM conversaciones WHERE session_id = ?
             ORDER BY timestamp DESC LIMIT ?`,
            [sessionId, safeLimit]
        );
    }

    async getRecentConversations(limit = 50) {
        const safeLimit = Math.max(1, Math.min(200, limit));
        return this.db.all(
            `SELECT session_id, MAX(timestamp) AS last_ts, MIN(timestamp) AS first_ts,
                    COUNT(*) AS turns, AVG(sentimiento) AS avg_sentiment
             FROM conversaciones GROUP BY session_id
             ORDER BY last_ts DESC LIMIT ?`,
            [safeLimit]
        );
    }

    async getConversationTopics(sessionId, limit = 10) {
        const safeLimit = Math.max(1, Math.min(100, limit));
        return this.db.all(
            `SELECT tema, frecuencia, ultima_mencion, sentimiento
             FROM conversacion_temas WHERE session_id = ?
             ORDER BY frecuencia DESC, ultima_mencion DESC LIMIT ?`,
            [sessionId, safeLimit]
        );
    }

    async deleteConversationSession(sessionId) {
        const r1 = await this.db.run('DELETE FROM conversaciones WHERE session_id = ?', [sessionId]);
        const r2 = await this.db.run('DELETE FROM conversacion_temas WHERE session_id = ?', [sessionId]);
        this._countCache.at = 0;
        return { messages: r1.changes || 0, topics: r2.changes || 0 };
    }

    async getGlobalConversationHistory(limit = 100) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        return this.db.all(
            `SELECT id, session_id, timestamp, sim_time, rol, contenido, intent,
                    emocion, sentimiento, confianza
             FROM conversaciones ORDER BY timestamp DESC LIMIT ?`,
            [safeLimit]
        );
    }

    // ============================================================
    // CONSULTAS BÁSICAS
    // ============================================================
    async getState(table) {
        return this.db.get(`SELECT * FROM ${table} ORDER BY timestamp DESC LIMIT 1`);
    }

    async getStateHistory(table, limit = 100) {
        return this.db.all(`SELECT * FROM ${table} ORDER BY timestamp DESC LIMIT ?`, limit);
    }

    async getLatest(table, limit = 1) {
        const key = `${table}_latest_${limit}`;
        const cached = this.cache.get(key);
        if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
            this.metrics.cacheHits++;
            return cached.data;
        }
        this.metrics.cacheMisses++;
        const data = await this.db.all(
            `SELECT * FROM ${table} ORDER BY timestamp DESC LIMIT ?`,
            limit
        );
        this.cache.set(key, { data, timestamp: Date.now() });
        return data;
    }

    async getStrongestMemories(limit = 50) {
        const key = `memories_strongest_${limit}`;
        const cached = this.cache.get(key);
        if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
            this.metrics.cacheHits++;
            return cached.data;
        }
        this.metrics.cacheMisses++;
        const data = await this.db.all(
            `SELECT * FROM memoria_episodica ORDER BY fuerza DESC, importancia DESC LIMIT ?`,
            limit
        );
        this.cache.set(key, { data, timestamp: Date.now() });
        return data;
    }

    async searchMemories(query, limit = 20) {
        const safeQuery = String(query).substring(0, 200);
        return this.db.all(
            `SELECT *, (CASE WHEN contenido LIKE ? THEN 1.0 ELSE 0.5 END) AS relevancia
             FROM memoria_episodica WHERE contenido LIKE ?
             ORDER BY relevancia DESC, importancia DESC, fuerza DESC LIMIT ?`,
            [`%${safeQuery}%`, `%${safeQuery}%`, limit]
        );
    }

    async getEmotionalHistory(limit = 100) {
        return this.db.all(
            `SELECT * FROM emociones_estados ORDER BY timestamp DESC LIMIT ?`,
            limit
        );
    }

    async getDecisionHistory(limit = 50) {
        return this.db.all(
            `SELECT * FROM cognitivo_decisiones ORDER BY timestamp DESC LIMIT ?`,
            limit
        );
    }

    async getThoughtHistory(limit = 50) {
        return this.db.all(
            `SELECT * FROM cognitivo_pensamientos ORDER BY timestamp DESC LIMIT ?`,
            limit
        );
    }

    async getRecentThoughts(limit = 10) {
        return this.getThoughtHistory(limit);
    }

    async getRecentMemories(limit = 10) {
        return this.db.all(
            `SELECT * FROM memoria_episodica ORDER BY timestamp DESC LIMIT ?`,
            limit
        );
    }

    async getLastState() { return this.getState('sistema_estados'); }
    async getLastEmotionalState() { return this.getState('emociones_estados'); }
    async getLastBiochemicalState() { return this.getState('bioquimica_estados'); }
    async getLastCognitiveState() { return this.getState('cognitivo_estados'); }
    async getCurrentPersonality() { return this.getState('personalidad_rasgos'); }

    // ============================================================
    // FEED DE APRENDIZAJE
    // ============================================================
    async getLearningFeed(limit = 30) {
        const events = [];
        const safeLimit = Math.min(limit, 200);

        try {
            const learning = await this.db.all(
                `SELECT timestamp, habilidad, nivel_anterior, nivel_nuevo, ganancia, metodo, exito
                 FROM cognitivo_aprendizaje ORDER BY timestamp DESC LIMIT ?`,
                [safeLimit]
            );
            learning.forEach(l => {
                events.push({
                    kind: 'skill',
                    timestamp: l.timestamp,
                    icon: l.exito ? '📚' : '⚠️',
                    title: `Aprendizaje: ${l.habilidad} (${Math.round(l.nivel_anterior)}→${Math.round(l.nivel_nuevo)})`,
                    meta: `método: ${l.metodo || 'interacción'}, ganancia: ${(l.ganancia || 0).toFixed(2)}`,
                });
            });
        } catch (_) {}

        try {
            const memories = await this.db.all(
                `SELECT timestamp, contenido, emocion_asociada, fuerza
                 FROM memoria_episodica WHERE consolidada = 1
                 ORDER BY timestamp DESC LIMIT ?`,
                [safeLimit]
            );
            memories.forEach(m => {
                events.push({
                    kind: 'memory',
                    timestamp: m.timestamp,
                    icon: '💾',
                    title: `Memoria: ${(m.contenido || '').substring(0, 60)}`,
                    meta: `emoción: ${m.emocion_asociada || 'neutral'}, fuerza: ${(m.fuerza || 0).toFixed(2)}`,
                });
            });
        } catch (_) {}

        try {
            const evol = await this.db.all(
                `SELECT timestamp, rasgo, valor_anterior, valor_nuevo, delta
                 FROM personalidad_evolucion ORDER BY timestamp DESC LIMIT ?`,
                [Math.floor(safeLimit / 2)]
            );
            evol.forEach(e => {
                if (Math.abs(e.delta || 0) < 0.01) return;
                events.push({
                    kind: 'personality',
                    timestamp: e.timestamp,
                    icon: e.delta > 0 ? '🧬' : '🔻',
                    title: `Rasgo "${e.rasgo}" ${e.delta > 0 ? 'aumentó' : 'disminuyó'}`,
                    meta: `${(e.valor_anterior || 0).toFixed(2)} → ${(e.valor_nuevo || 0).toFixed(2)}`,
                });
            });
        } catch (_) {}

        try {
            const patrones = await this.db.all(
                `SELECT timestamp, tipo, patron, confianza
                 FROM patrones_detectados ORDER BY timestamp DESC LIMIT ?`,
                [Math.floor(safeLimit / 2)]
            );
            patrones.forEach(p => {
                events.push({
                    kind: 'pattern',
                    timestamp: p.timestamp,
                    icon: '🔍',
                    title: `Patrón: ${p.patron} (${p.tipo})`,
                    meta: `confianza: ${(p.confianza || 0).toFixed(2)}`,
                });
            });
        } catch (_) {}

        try {
            const neuro = await this.db.all(
                `SELECT timestamp, population, new_neurons, reason
                 FROM neural_neurogenesis ORDER BY timestamp DESC LIMIT ?`,
                [Math.floor(safeLimit / 3)]
            );
            neuro.forEach(n => {
                events.push({
                    kind: 'neurogenesis',
                    timestamp: n.timestamp,
                    icon: '🌱',
                    title: `Neurogénesis: +${n.new_neurons} en ${n.population}`,
                    meta: `razón: ${n.reason || 'adaptativa'}`,
                });
            });
        } catch (_) {}

        try {
            const symbols = await this.db.all(
                `SELECT created_at AS timestamp, name, strength
                 FROM razonamiento_simbolos ORDER BY created_at DESC LIMIT ?`,
                [Math.floor(safeLimit / 3)]
            );
            symbols.forEach(s => {
                events.push({
                    kind: 'symbol',
                    timestamp: s.timestamp,
                    icon: '🧩',
                    title: `Símbolo emergente: "${s.name}"`,
                    meta: `fuerza: ${(s.strength || 0).toFixed(2)}`,
                });
            });
        } catch (_) {}

        try {
            const rules = await this.db.all(
                `SELECT created_at AS timestamp, antecedent, consequent, confidence
                 FROM razonamiento_reglas ORDER BY created_at DESC LIMIT ?`,
                [Math.floor(safeLimit / 3)]
            );
            rules.forEach(r => {
                events.push({
                    kind: 'rule',
                    timestamp: r.timestamp,
                    icon: '🔗',
                    title: `Regla emergente: ${r.antecedent} → ${r.consequent}`,
                    meta: `confianza: ${(r.confidence || 0).toFixed(2)}`,
                });
            });
        } catch (_) {}

        events.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        return events.slice(0, safeLimit);
    }

    // ============================================================
    // ANÁLISIS
    // ============================================================
    async getAlignedSeries(tableA, colA, tableB, colB, periodMs = 60000, sinceMs = null) {
        const since = sinceMs ?? (Date.now() - 86400000);
        const bucketExprA = `CAST(timestamp / ${periodMs} AS INTEGER) * ${periodMs}`;
        const bucketExprB = `CAST(timestamp / ${periodMs} AS INTEGER) * ${periodMs}`;

        const [rowsA, rowsB] = await Promise.all([
            this.db.all(
                `SELECT ${bucketExprA} AS bucket, AVG(${colA}) AS value
                 FROM ${tableA} WHERE timestamp > ? AND ${colA} IS NOT NULL
                 GROUP BY bucket ORDER BY bucket`,
                since
            ),
            this.db.all(
                `SELECT ${bucketExprB} AS bucket, AVG(${colB}) AS value
                 FROM ${tableB} WHERE timestamp > ? AND ${colB} IS NOT NULL
                 GROUP BY bucket ORDER BY bucket`,
                since
            ),
        ]);

        const mapB = new Map(rowsB.map(r => [r.bucket, r.value]));
        const aligned = [];
        for (const a of rowsA) {
            if (mapB.has(a.bucket)) {
                aligned.push({ bucket: a.bucket, x: a.value, y: mapB.get(a.bucket) });
            }
        }
        return aligned;
    }

    async getEmotionalTrends(period = 'day') {
        const periodMap = { hour: 3600000, day: 86400000, week: 604800000, month: 2592000000 };
        const interval = periodMap[period] ?? 86400000;
        const since = Date.now() - interval;

        return this.db.all(
            `SELECT timestamp, alegria, tristeza, miedo, ira, confianza, ansiedad, bienestar,
                    (alegria + confianza) AS emociones_positivas,
                    (tristeza + miedo + ira + ansiedad) AS emociones_negativas,
                    CASE WHEN (alegria + confianza) > (tristeza + miedo + ira + ansiedad)
                         THEN 'positivo' ELSE 'negativo' END AS tendencia_emocional
             FROM emociones_estados WHERE timestamp > ? ORDER BY timestamp ASC LIMIT 1000`,
            since
        );
    }

    async getCognitivePerformance() {
        return this.db.all(
            `SELECT timestamp, atencion, concentracion, razonamiento, toma_decisiones,
                    (atencion + concentracion + razonamiento + toma_decisiones) / 4 AS rendimiento_cognitivo,
                    fatiga, carga
             FROM cognitivo_estados ORDER BY timestamp DESC LIMIT 100`
        );
    }

    async getPersonalityEvolution() {
        return this.db.all(
            `SELECT timestamp, apertura, conciencia, extraversion, amabilidad, neuroticismo,
                    (apertura + conciencia + extraversion + amabilidad + (1 - neuroticismo)) / 5 AS salud_personalidad
             FROM personalidad_rasgos ORDER BY timestamp ASC LIMIT 500`
        );
    }

    async getSystemHealthReport() {
        const last = await this.db.get(
            `SELECT timestamp, sim_time FROM sistema_estados ORDER BY timestamp DESC LIMIT 1`
        );
        if (!last) return null;

        const tolerance = 5000;
        const [sys, emo, bio, nt, cog, pers] = await Promise.all([
            this.db.get(
                `SELECT * FROM sistema_estados WHERE timestamp BETWEEN ? AND ? ORDER BY ABS(timestamp - ?) LIMIT 1`,
                last.timestamp - tolerance, last.timestamp + tolerance, last.timestamp
            ),
            this.db.get(
                `SELECT * FROM emociones_estados WHERE timestamp BETWEEN ? AND ? ORDER BY ABS(timestamp - ?) LIMIT 1`,
                last.timestamp - tolerance, last.timestamp + tolerance, last.timestamp
            ),
            this.db.get(
                `SELECT * FROM bioquimica_estados WHERE timestamp BETWEEN ? AND ? ORDER BY ABS(timestamp - ?) LIMIT 1`,
                last.timestamp - tolerance, last.timestamp + tolerance, last.timestamp
            ),
            this.db.get(
                `SELECT * FROM bioquimica_neurotransmisores WHERE timestamp BETWEEN ? AND ? ORDER BY ABS(timestamp - ?) LIMIT 1`,
                last.timestamp - tolerance, last.timestamp + tolerance, last.timestamp
            ),
            this.db.get(
                `SELECT * FROM cognitivo_estados WHERE timestamp BETWEEN ? AND ? ORDER BY ABS(timestamp - ?) LIMIT 1`,
                last.timestamp - tolerance, last.timestamp + tolerance, last.timestamp
            ),
            this.db.get(
                `SELECT * FROM personalidad_rasgos WHERE timestamp BETWEEN ? AND ? ORDER BY ABS(timestamp - ?) LIMIT 1`,
                last.timestamp - tolerance, last.timestamp + tolerance, last.timestamp
            ),
        ]);

        const stability = sys?.estabilidad ?? 0;
        const bienestar = emo?.bienestar ?? 50;
        let estado = 'CRÍTICO';
        if (stability > 0.7 && bienestar > 50) estado = 'EXCELENTE';
        else if (stability > 0.5 && bienestar > 30) estado = 'BUENO';
        else if (stability > 0.3 && bienestar > 20) estado = 'REGULAR';

        return {
            timestamp: last.timestamp,
            estabilidad: stability,
            rendimiento: sys?.rendimiento ?? 0,
            nivel_consciencia: sys?.nivel_consciencia ?? 0,
            bienestar,
            ansiedad: emo?.ansiedad ?? 0,
            oxigeno: bio?.oxigeno ?? 0,
            energia: bio?.energia ?? 0,
            cortisol: nt?.cortisol ?? 0,
            atencion: cog?.atencion ?? 0,
            carga: cog?.carga ?? 0,
            apertura: pers?.apertura ?? 0,
            conciencia: pers?.conciencia ?? 0,
            salud_general: (stability + (sys?.rendimiento ?? 0) + (sys?.nivel_consciencia ?? 0) + bienestar / 100) / 4,
            estado_general: estado,
        };
    }

    async getMemoryStatistics() {
        const stats = await this.db.get(
            `SELECT COUNT(*) AS total_memorias,
                    SUM(CASE WHEN consolidada = 1 THEN 1 ELSE 0 END) AS consolidadas,
                    AVG(fuerza) AS fuerza_promedio, AVG(importancia) AS importancia_promedio,
                    MAX(fuerza) AS fuerza_maxima, MIN(fuerza) AS fuerza_minima,
                    AVG(accesos) AS accesos_promedio,
                    COUNT(DISTINCT emocion_asociada) AS emociones_distintas
             FROM memoria_episodica`
        );
        try {
            const [sem, proc, emoc, esp, soc, mot] = await Promise.all([
                this.db.get(`SELECT COUNT(*) AS c FROM memoria_semantica`),
                this.db.get(`SELECT COUNT(*) AS c FROM memoria_procedural`),
                this.db.get(`SELECT COUNT(*) AS c FROM memoria_emocional`),
                this.db.get(`SELECT COUNT(*) AS c FROM memoria_espacial`),
                this.db.get(`SELECT COUNT(*) AS c FROM memoria_social`),
                this.db.get(`SELECT COUNT(*) AS c FROM memoria_motor`),
            ]);
            stats.semantica = sem.c;
            stats.procedural = proc.c;
            stats.emocional = emoc.c;
            stats.espacial = esp.c;
            stats.social = soc.c;
            stats.motor = mot.c;
            stats.totalTodas = stats.total_memorias + sem.c + proc.c + emoc.c + esp.c + soc.c + mot.c;
        } catch (_) {}
        return stats;
    }

    async getPatternAnalysis() {
        return this.db.all(
            `SELECT tipo, COUNT(*) AS frecuencia,
                    AVG(confianza) AS confianza_promedio, MAX(timestamp) AS ultima_deteccion
             FROM patrones_detectados GROUP BY tipo ORDER BY frecuencia DESC`
        );
    }

    async getNetworkMetrics() {
        return this.db.get(
            `SELECT (SELECT COUNT(*) FROM redes_sinapticas) AS total_conexiones,
                    (SELECT AVG(fuerza) FROM redes_sinapticas) AS fuerza_promedio,
                    (SELECT COUNT(*) FROM memoria_semantica) AS conceptos,
                    (SELECT COUNT(*) FROM memoria_procedural) AS habilidades`
        );
    }

    async getSystemMetrics() {
        const now = Date.now();
        if (this._countCache.data && (now - this._countCache.at) < this._countCache.ttl) {
            return this._countCache.data;
        }
        const [states, emotions, memories, decisions, thoughts, skills, conversations] = await Promise.all([
            this.db.get('SELECT COUNT(*) AS c FROM sistema_estados'),
            this.db.get('SELECT COUNT(*) AS c FROM emociones_estados'),
            this.db.get('SELECT COUNT(*) AS c FROM memoria_episodica'),
            this.db.get('SELECT COUNT(*) AS c FROM cognitivo_decisiones'),
            this.db.get('SELECT COUNT(*) AS c FROM cognitivo_pensamientos'),
            this.db.get('SELECT COUNT(*) AS c FROM memoria_procedural'),
            this.db.get('SELECT COUNT(*) AS c FROM conversaciones').catch(() => ({ c: 0 })),
        ]);
        const data = {
            totalStates: states.c,
            totalEmotions: emotions.c,
            totalMemories: memories.c,
            totalDecisions: decisions.c,
            totalThoughts: thoughts.c,
            totalSkills: skills.c,
            totalConversations: conversations.c,
        };
        this._countCache.data = data;
        this._countCache.at = now;
        return data;
    }

    async analyzeTrends(variable, period = 'hour') {
        const periodMap = { hour: 3600000, day: 86400000, week: 604800000, month: 2592000000 };
        const interval = periodMap[period] ?? 86400000;
        const since = Date.now() - interval;

        const tableMap = {
            oxigeno: 'bioquimica_estados', energia: 'bioquimica_estados',
            toxicidad: 'bioquimica_estados', temperatura: 'bioquimica_estados',
            glucosa: 'bioquimica_estados',
            alegria: 'emociones_estados', tristeza: 'emociones_estados',
            miedo: 'emociones_estados', ira: 'emociones_estados',
            ansiedad: 'emociones_estados', bienestar: 'emociones_estados',
            atencion: 'cognitivo_estados', concentracion: 'cognitivo_estados',
            estabilidad: 'sistema_estados', nivel_consciencia: 'sistema_estados',
        };
        const table = tableMap[variable];
        if (!table) throw new Error(`Variable ${variable} no soportada`);
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(variable)) {
            throw new Error(`Variable inválida: ${variable}`);
        }

        return this.db.all(
            `SELECT timestamp, ${variable} AS valor
             FROM ${table} WHERE timestamp > ? AND ${variable} IS NOT NULL
             ORDER BY timestamp ASC LIMIT 2000`,
            since
        );
    }

    async findCorrelations(v1, v2, period = 'day') {
        const periodMap = { hour: 3600000, day: 86400000, week: 604800000, month: 2592000000 };
        const interval = periodMap[period] ?? 86400000;
        const since = Date.now() - interval;

        const pairs = [
            { t1: 'bioquimica_estados', c1: 'oxigeno', t2: 'emociones_estados', c2: 'alegria' },
            { t1: 'bioquimica_estados', c1: 'energia', t2: 'emociones_estados', c2: 'confianza' },
            { t1: 'bioquimica_neurotransmisores', c1: 'cortisol', t2: 'emociones_estados', c2: 'miedo' },
            { t1: 'bioquimica_neurotransmisores', c1: 'dopamina', t2: 'emociones_estados', c2: 'alegria' },
            { t1: 'cognitivo_estados', c1: 'atencion', t2: 'bioquimica_estados', c2: 'energia' },
            { t1: 'cognitivo_estados', c1: 'razonamiento', t2: 'emociones_estados', c2: 'confianza' },
        ];

        const pair = pairs.find(p =>
            (p.c1 === v1 && p.c2 === v2) || (p.c1 === v2 && p.c2 === v1)
        );
        if (!pair) return { correlacion: 0, muestras: 0, error: 'Par no soportado' };

        const bucketMs = period === 'hour' ? 10000
            : period === 'week' || period === 'month' ? 3600000 : 300000;

        try {
            const aligned = await this.getAlignedSeries(pair.t1, pair.c1, pair.t2, pair.c2, bucketMs, since);
            return this._computeCorrelation(aligned, v1, v2);
        } catch (err) {
            return { correlacion: 0, muestras: 0, error: err.message };
        }
    }

    _computeCorrelation(aligned, v1, v2) {
        const n = aligned.length;
        if (n < 2) return { correlacion: 0, muestras: n, variable1: v1, variable2: v2 };
        let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0, sumY2 = 0;
        for (const r of aligned) {
            sumX += r.x;
            sumY += r.y;
            sumXY += r.x * r.y;
            sumX2 += r.x * r.x;
            sumY2 += r.y * r.y;
        }
        const num = n * sumXY - sumX * sumY;
        const den = Math.sqrt((n * sumX2 - sumX * sumX) * (n * sumY2 - sumY * sumY));
        return {
            variable1: v1,
            variable2: v2,
            correlacion: den === 0 ? 0 : num / den,
            muestras: n,
            media_v1: sumX / n,
            media_v2: sumY / n,
            significancia: Math.abs(num / den) * Math.sqrt(n),
        };
    }

    async detectAnomalies(threshold = 2.5) {
        const since = Date.now() - 86400000 * 7;
        try {
            return await this.db.all(
                `WITH stats AS (
                    SELECT variable, AVG(valor) AS media, STDDEV(valor) AS desviacion
                    FROM analisis_anomalias GROUP BY variable
                 )
                 SELECT a.*, s.media, s.desviacion,
                        CASE WHEN s.desviacion = 0 THEN 0
                             ELSE (a.valor - s.media) / s.desviacion END AS z_score,
                        CASE
                            WHEN s.desviacion = 0 THEN 'BAJA'
                            WHEN ABS((a.valor - s.media) / s.desviacion) > ? THEN 'CRÍTICA'
                            WHEN ABS((a.valor - s.media) / s.desviacion) > 2 THEN 'ALTA'
                            WHEN ABS((a.valor - s.media) / s.desviacion) > 1.5 THEN 'MEDIA'
                            ELSE 'BAJA'
                        END AS severidad
                 FROM analisis_anomalias a JOIN stats s ON a.variable = s.variable
                 WHERE a.timestamp > ? ORDER BY a.timestamp DESC LIMIT 500`,
                [threshold, since]
            );
        } catch (err) {
            return this.db.all(
                `SELECT * FROM analisis_anomalias WHERE timestamp > ? ORDER BY timestamp DESC LIMIT 500`,
                since
            );
        }
    }

    async predictFuture(variable, horizon = 10) {
        const tableMap = {
            oxigeno: 'bioquimica_estados', energia: 'bioquimica_estados',
            alegria: 'emociones_estados', tristeza: 'emociones_estados',
            miedo: 'emociones_estados', confianza: 'emociones_estados',
            atencion: 'cognitivo_estados', razonamiento: 'cognitivo_estados',
        };
        const table = tableMap[variable];
        if (!table) return { error: `Variable ${variable} no soportada` };

        const rows = await this.db.all(
            `SELECT ${variable} AS v, timestamp FROM ${table}
             WHERE ${variable} IS NOT NULL ORDER BY timestamp DESC LIMIT 60`
        );
        if (rows.length < 5) return { error: 'Datos insuficientes', muestras: rows.length };

        const n = rows.length;
        let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;
        rows.forEach((r, i) => {
            const x = i + 1, y = r.v ?? 0;
            sumX += x;
            sumY += y;
            sumXY += x * y;
            sumX2 += x * x;
        });
        const denom = (n * sumX2 - sumX * sumX);
        const pendiente = denom !== 0 ? (n * sumXY - sumX * sumY) / denom : 0;
        const intercepto = (sumY - pendiente * sumX) / n;
        const prediccion = intercepto + pendiente * (n + horizon);

        return {
            variable,
            valor_actual: rows[0].v,
            valor_predicho: prediccion,
            pendiente,
            horizonte: horizon,
            muestras: n,
            confianza: Math.min(0.95, 0.4 + n / 100),
        };
    }

    async getDecisionPatterns() {
        return this.db.all(
            `SELECT decision, COUNT(*) AS frecuencia, AVG(confianza) AS confianza_promedio,
                    AVG(tiempo_procesamiento) AS tiempo_promedio,
                    SUM(CASE WHEN resultado = 'exito' THEN 1 ELSE 0 END) AS exitos,
                    SUM(CASE WHEN resultado = 'fallo' THEN 1 ELSE 0 END) AS fallos
             FROM cognitivo_decisiones GROUP BY decision ORDER BY frecuencia DESC LIMIT 20`
        );
    }

    async getThoughtPatterns() {
        return this.db.all(
            `SELECT tipo, COUNT(*) AS frecuencia,
                    AVG(intensidad) AS intensidad_promedio,
                    AVG(nivel_consciencia) AS consciencia_promedio
             FROM cognitivo_pensamientos GROUP BY tipo ORDER BY frecuencia DESC`
        );
    }

    async getMotorSkillReport() {
        return this.db.all(
            `SELECT nombre, tipo, nivel, practicas, eficiencia, mastery, complejidad,
                    CASE
                        WHEN mastery > 80 THEN 'experto'
                        WHEN mastery > 60 THEN 'avanzado'
                        WHEN mastery > 40 THEN 'intermedio'
                        ELSE 'principiante'
                    END AS nivel_habilidad
             FROM motor_habilidades ORDER BY mastery DESC`
        );
    }

    async getSocialNetwork() {
        return this.db.all(
            `SELECT entidad, tipo_relacion, confianza, conexion, interacciones,
                    CASE
                        WHEN confianza > 0.7 AND conexion > 0.7 THEN 'fuerte'
                        WHEN confianza > 0.5 AND conexion > 0.5 THEN 'media'
                        ELSE 'débil'
                    END AS calidad_relacion
             FROM social_relaciones ORDER BY conexion DESC`
        );
    }

    async getSleepAnalysis() {
        return this.db.all(
            `SELECT estado, COUNT(*) AS frecuencia,
                    AVG(presion_sueno) AS presion_promedio,
                    AVG(profundidad) AS profundidad_promedio,
                    AVG(calidad_sueno) AS calidad_promedio
             FROM sueno_estados GROUP BY estado ORDER BY frecuencia DESC`
        );
    }

    async getNeurotransmitterBalance() {
        return this.db.get(
            `SELECT AVG(dopamina) AS dopamina, AVG(serotonina) AS serotonina,
                    AVG(noradrenalina) AS noradrenalina, AVG(cortisol) AS cortisol,
                    AVG(oxitocina) AS oxitocina, AVG(gaba) AS gaba, AVG(glutamato) AS glutamato,
                    AVG(dopamina) / NULLIF(AVG(cortisol), 0) AS ratio_dopa_cort,
                    AVG(serotonina) / NULLIF(AVG(cortisol), 0) AS ratio_sero_cort
             FROM bioquimica_neurotransmisores`
        );
    }

    async getSystemPerformance() {
        return this.db.get(
            `SELECT AVG(estabilidad) AS estabilidad_promedio,
                    AVG(rendimiento) AS rendimiento_promedio,
                    AVG(nivel_consciencia) AS consciencia_promedio,
                    MAX(estabilidad) AS estabilidad_max,
                    MIN(estabilidad) AS estabilidad_min,
                    COUNT(*) AS muestras
             FROM sistema_estados`
        );
    }

    async getPersonalityInsights() {
        const r = await this.db.get(
            `SELECT * FROM personalidad_rasgos ORDER BY timestamp DESC LIMIT 1`
        );
        if (!r) return null;
        const health = (r.apertura + r.conciencia + r.extraversion + r.amabilidad + (1 - r.neuroticismo)) / 5;
        let perfil = 'BALANCEADO';
        if (r.apertura > 0.7 && r.conciencia > 0.7) perfil = 'VISIONARIO';
        else if (r.apertura > 0.7 && r.extraversion > 0.7) perfil = 'CREATIVO_SOCIAL';
        else if (r.conciencia > 0.7 && r.amabilidad > 0.7) perfil = 'ORGANIZADO_EMPATICO';
        else if (r.neuroticismo > 0.7) perfil = 'SENSIBLE';
        return { ...r, salud_personalidad: health, perfil_personalidad: perfil };
    }

    async getCognitiveFlow() {
        return this.db.all(
            `SELECT timestamp, atencion, concentracion, razonamiento, creatividad,
                    (atencion + concentracion + razonamiento + creatividad) / 4 AS estado_flow,
                    CASE
                        WHEN (atencion + concentracion + razonamiento + creatividad) / 4 > 70
                            AND carga < 50 THEN 'FLOW'
                        WHEN (atencion + concentracion + razonamiento + creatividad) / 4 < 30
                            OR carga > 70 THEN 'ESTRES'
                        ELSE 'NEUTRAL'
                    END AS estado_cognitivo
             FROM cognitivo_estados ORDER BY timestamp DESC LIMIT 100`
        );
    }

    async getAdvancedMetrics() {
        return {
            system: await this.getSystemPerformance(),
            emotional: await this.getEmotionalTrends('day'),
            cognitive: await this.getCognitivePerformance(),
            personality: await this.getPersonalityEvolution(),
            memory: await this.getMemoryStatistics(),
            sleep: await this.getSleepAnalysis(),
            motor: await this.getMotorSkillReport(),
            social: await this.getSocialNetwork(),
            neurotransmitters: await this.getNeurotransmitterBalance(),
            patterns: await this.getPatternAnalysis(),
            decisions: await this.getDecisionPatterns(),
            thoughts: await this.getThoughtPatterns(),
        };
    }

    // ============================================================
    // EXPORT / IMPORT
    // ============================================================
    async exportToJSON(limit = 100) {
        const data = { timestamp: Date.now(), version: '7.0', tables: {} };
        const tables = await this.db.all(
            `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
        );

        for (const t of tables) {
            try {
                const cols = await this._getTableColumns(t.name);
                const hasTimestamp = cols.includes('timestamp');
                const hasId = cols.includes('id');
                let query;
                if (hasTimestamp) query = `SELECT * FROM ${t.name} ORDER BY timestamp DESC LIMIT ?`;
                else if (hasId) query = `SELECT * FROM ${t.name} ORDER BY id DESC LIMIT ?`;
                else query = `SELECT * FROM ${t.name} LIMIT ?`;
                data.tables[t.name] = await this.db.all(query, limit);
            } catch (err) {
                data.tables[t.name] = { error: err.message };
            }
        }
        return data;
    }

    async importFromJSON(data) {
        if (!data || !data.tables) return { imported: 0, skipped: 0, errors: [] };
        const stats = { imported: 0, skipped: 0, errors: [] };

        for (const table of Object.keys(data.tables)) {
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) continue;
            const rows = data.tables[table];
            if (!Array.isArray(rows) || rows.length === 0) continue;

            const validColumns = await this._getTableColumns(table);
            if (!validColumns.length) {
                stats.errors.push(`Tabla desconocida: ${table}`);
                continue;
            }

            for (const row of rows) {
                const columns = Object.keys(row).filter(c => validColumns.includes(c));
                if (columns.length === 0) {
                    stats.skipped++;
                    continue;
                }
                const placeholders = columns.map(() => '?').join(',');
                const values = columns.map(c => row[c]);
                try {
                    await this.db.run(
                        `INSERT OR IGNORE INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`,
                        values
                    );
                    stats.imported++;
                } catch (err) {
                    stats.skipped++;
                    if (stats.errors.length < 20) stats.errors.push(`${table}: ${err.message}`);
                }
            }
        }
        this._invalidateCache(null);
        return stats;
    }

    // ============================================================
    // MANTENIMIENTO
    // ============================================================
    async optimize() {
        try { await this.db.exec('ANALYZE'); } catch (_) {}
        await this.db.exec('REINDEX');
        await this.db.exec('VACUUM');
        this._invalidateCache(null);
        this._columnCache.clear();
        return true;
    }

    async checkIntegrity() {
        const integrity = await this.db.all('PRAGMA integrity_check');
        const fk = await this.db.all('PRAGMA foreign_key_check');
        return {
            integrity: integrity[0]?.integrity_check === 'ok',
            foreignKeys: fk.length === 0,
            details: integrity,
            foreignKeyDetails: fk,
        };
    }

    async getDatabaseStats() {
        const sizeRow = await this.db.get(
            'SELECT page_count * page_size AS size FROM pragma_page_count(), pragma_page_size()'
        );
        return {
            size: sizeRow?.size ?? 0,
            tables: await this.db.all("SELECT name FROM sqlite_master WHERE type='table'"),
            indexes: await this.db.all("SELECT name FROM sqlite_master WHERE type='index'"),
            triggers: await this.db.all("SELECT name FROM sqlite_master WHERE type='trigger'"),
            views: await this.db.all("SELECT name FROM sqlite_master WHERE type='view'"),
        };
    }

    async quickStats() {
        const count = async (t) => {
            try {
                return (await this.db.get(`SELECT COUNT(*) AS c FROM ${t}`)).c;
            } catch (_) { return 0; }
        };
        return {
            states: { count: await count('sistema_estados') },
            emotions: { count: await count('emociones_estados') },
            biochemical: { count: await count('bioquimica_estados') },
            cognitive: { count: await count('cognitivo_estados') },
            memories: { count: await count('memoria_episodica') },
            decisions: { count: await count('cognitivo_decisiones') },
            thoughts: { count: await count('cognitivo_pensamientos') },
            patterns: { count: await count('patrones_detectados') },
            connections: { count: await count('redes_sinapticas') },
            conversations: { count: await count('conversaciones') },
            neuralSnapshots: { count: await count('neural_snapshots') },
            neuralActivity: { count: await count('neural_activity') },
            neuralNeurogenesis: { count: await count('neural_neurogenesis') },
            neuralPruning: { count: await count('neural_pruning') },
            neuralReplay: { count: await count('neural_replay') },
            snapshots: { count: await count('sistema_snapshots') },
            daySummaries: { count: await count('sistema_resumenes_diarios') },
            lastWills: { count: await count('sistema_testamentos') },
            telemetry: { count: await count('sistema_telemetria') },
            memSemantica: { count: await count('memoria_semantica') },
            memProcedural: { count: await count('memoria_procedural') },
            memEmocional: { count: await count('memoria_emocional') },
            memEspacial: { count: await count('memoria_espacial') },
            memSocial: { count: await count('memoria_social') },
            memMotor: { count: await count('memoria_motor') },
            otrosAgentes: { count: await count('yo_otros_agentes') },
            pares: { count: await count('yo_pares') },
            // [V7.0] Razonamiento
            razonamientoTrazas: { count: await count('razonamiento_trazas') },
            razonamientoSimbolos: { count: await count('razonamiento_simbolos') },
            razonamientoReglas: { count: await count('razonamiento_reglas') },
            razonamientoCausal: { count: await count('razonamiento_causal') },
            razonamientoPlanes: { count: await count('razonamiento_planes') },
            razonamientoVerificaciones: { count: await count('razonamiento_verificaciones') },
        };
    }

    async cleanup(daysToKeep = 30) {
        const cutoff = Date.now() - daysToKeep * 86400000;
        const tables = [
            'sistema_estados', 'sistema_metricas', 'sistema_eventos',
            'bioquimica_estados', 'bioquimica_neurotransmisores',
            'bioquimica_hormonas', 'bioquimica_signos_vitales',
            'emociones_estados', 'emociones_dimensiones',
            'cognitivo_estados', 'cognitivo_pensamientos',
            'motor_estados', 'motor_acciones', 'social_interacciones',
            'conversaciones',
            'neural_snapshots', 'neural_activity',
            'razonamiento_trazas',
        ];
        let totalDeleted = 0;
        for (const t of tables) {
            try {
                const r = await this.db.run(`DELETE FROM ${t} WHERE timestamp < ?`, cutoff);
                totalDeleted += r.changes || 0;
            } catch (_) {}
        }
        await this.db.exec('VACUUM');
        this._invalidateCache(null);
        return totalDeleted;
    }

    async getMetrics() {
        const sizeRow = await this.db.get(
            'SELECT page_count * page_size AS size FROM pragma_page_count(), pragma_page_size()'
        );
        const count = async (type) =>
            (await this.db.get(
                `SELECT COUNT(*) AS c FROM sqlite_master WHERE type=?`, type
            )).c;

        return {
            ...this.metrics,
            cacheSize: this.cache.size,
            isInitialized: this.isInitialized,
            databaseSize: sizeRow?.size ?? 0,
            tableCount: await count('table'),
            viewCount: await count('view'),
            triggerCount: await count('trigger'),
            indexCount: await count('index'),
            schemaVersion: this._schemaVersion,
            latestSchemaVersion: LATEST_SCHEMA_VERSION,
        };
    }

    async close() {
        if (this.backupInterval) clearInterval(this.backupInterval);
        if (this.db) {
            try { await this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
            try { await this.db.close(); } catch (_) {}
            this.isInitialized = false;
        }
    }

    // ============================================================
    // PERSISTENCIA INTERNA (IA, neural, snapshots, etc.)
    // ============================================================
    async saveInternalKgNodes(nodes) {
        if (!Array.isArray(nodes) || nodes.length === 0) return 0;
        let count = 0;
        for (const n of nodes) {
            try {
                await this.db.run(
                    `INSERT INTO internal_kg_nodes (concept, kind, weight, hits, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?)
                     ON CONFLICT(concept) DO UPDATE SET
                        weight = MAX(weight, excluded.weight),
                        hits = hits + excluded.hits,
                        kind = excluded.kind,
                        updated_at = excluded.updated_at`,
                    [
                        n.concept, n.kind || 'generic', n.weight ?? 0.4,
                        n.hits ?? 1, n.created ?? Date.now(), n.updated ?? Date.now(),
                    ]
                );
                count++;
            } catch (_) {}
        }
        return count;
    }

    async saveInternalKgEdges(edges) {
        if (!Array.isArray(edges) || edges.length === 0) return 0;
        let count = 0;
        for (const e of edges) {
            try {
                await this.db.run(
                    `INSERT INTO internal_kg_edges (source, relation, target, weight, count, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(source, relation, target) DO UPDATE SET
                        weight = MAX(weight, excluded.weight),
                        count = count + excluded.count,
                        updated_at = excluded.updated_at`,
                    [
                        e.a, e.rel, e.b, e.weight ?? 0.5, e.count ?? 1,
                        e.last ?? Date.now(), e.last ?? Date.now(),
                    ]
                );
                count++;
            } catch (_) {}
        }
        return count;
    }

    async saveInternalBeliefs(beliefs) {
        if (!Array.isArray(beliefs) || beliefs.length === 0) return 0;
        let count = 0;
        for (const b of beliefs) {
            try {
                await this.db.run(
                    `INSERT INTO internal_beliefs (statement, confidence, updated_at, created_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(statement) DO UPDATE SET
                        confidence = excluded.confidence,
                        updated_at = excluded.updated_at`,
                    [b.text, b.confidence ?? 0.5, b.updated ?? Date.now(), Date.now()]
                );
                count++;
            } catch (_) {}
        }
        return count;
    }

    async saveInternalNarrative(chapter) {
        if (!chapter) return;
        try {
            await this.db.run(
                `INSERT INTO internal_narrative
                    (started, ended, duration_ms, mood, dominant_drive, event_count, summary)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    chapter.started,
                    chapter.ended || Date.now(),
                    chapter.duration || 0,
                    chapter.mood || 'neutral',
                    chapter.dominantDrive || 'curiosidad',
                    chapter.events?.length || 0,
                    (chapter.events || []).slice(0, 5).map(e => e.text).join(' | '),
                ]
            );
        } catch (_) {}
    }

    async saveInternalQuestion(question, resolved = false, resolution = null) {
        if (!question) return;
        try {
            if (resolved) {
                await this.db.run(
                    `UPDATE internal_questions SET resolved_at = ?, resolution = ? WHERE question = ?`,
                    [Date.now(), resolution, question]
                );
            } else {
                await this.db.run(
                    `INSERT OR IGNORE INTO internal_questions (question, opened_at) VALUES (?, ?)`,
                    [question, Date.now()]
                );
            }
        } catch (_) {}
    }

    async saveInternalBroadcast(broadcast) {
        if (!broadcast || !broadcast.content) return;
        try {
            await this.db.run(
                `INSERT INTO internal_broadcasts
                    (content, source, salience, sim_time, timestamp)
                 VALUES (?, ?, ?, ?, ?)`,
                [
                    String(broadcast.content).substring(0, 500),
                    broadcast.source || 'unknown',
                    broadcast.salience ?? 0.5,
                    broadcast.simTime ?? 0,
                    broadcast.timestamp ?? Date.now(),
                ]
            );
        } catch (_) {}
    }

    async saveInternalSurprise(modality, surprise, topSurprise, simTime = 0) {
        try {
            await this.db.run(
                `INSERT INTO internal_surprises (modality, surprise, top_surprise, timestamp, sim_time)
                 VALUES (?, ?, ?, ?, ?)`,
                [modality, surprise, topSurprise, Date.now(), simTime]
            );
        } catch (_) {}
    }

    async saveInternalRPE(rpe, reward, expected, simTime = 0) {
        try {
            await this.db.run(
                `INSERT INTO internal_rpe (rpe, reward, expected, timestamp, sim_time)
                 VALUES (?, ?, ?, ?, ?)`,
                [rpe, reward, expected, Date.now(), simTime]
            );
        } catch (_) {}
    }

    async getInternalActivity() {
        try { return await this.db.get('SELECT * FROM vista_internal_activity'); }
        catch (_) { return null; }
    }

    async getInternalThoughts(limit = 50) {
        try {
            return await this.db.all(
                `SELECT * FROM cognitivo_pensamientos WHERE tipo = 'interno'
                 ORDER BY timestamp DESC LIMIT ?`,
                Math.max(1, Math.min(500, limit))
            );
        } catch (_) { return []; }
    }

    async getInternalRPEHistory(limit = 100) {
        try {
            return await this.db.all(
                `SELECT * FROM internal_rpe ORDER BY timestamp DESC LIMIT ?`,
                Math.max(1, Math.min(500, limit))
            );
        } catch (_) { return []; }
    }

    async getInternalBroadcasts(limit = 50) {
        try {
            return await this.db.all(
                `SELECT * FROM internal_broadcasts ORDER BY timestamp DESC LIMIT ?`,
                Math.max(1, Math.min(500, limit))
            );
        } catch (_) { return []; }
    }

    async exportInternalAIState() {
        const [nodes, edges, beliefs, narrative, broadcasts, surprises, rpe] = await Promise.all([
            this.db.all(`SELECT * FROM internal_kg_nodes ORDER BY weight DESC LIMIT 500`).catch(() => []),
            this.db.all(`SELECT * FROM internal_kg_edges ORDER BY weight DESC LIMIT 500`).catch(() => []),
            this.db.all(`SELECT * FROM internal_beliefs ORDER BY updated_at DESC LIMIT 200`).catch(() => []),
            this.db.all(`SELECT * FROM internal_narrative ORDER BY started DESC LIMIT 50`).catch(() => []),
            this.db.all(`SELECT * FROM internal_broadcasts ORDER BY timestamp DESC LIMIT 100`).catch(() => []),
            this.db.all(`SELECT * FROM internal_surprises ORDER BY timestamp DESC LIMIT 100`).catch(() => []),
            this.db.all(`SELECT * FROM internal_rpe ORDER BY timestamp DESC LIMIT 100`).catch(() => []),
        ]);
        return { nodes, edges, beliefs, narrative, broadcasts, surprises, rpe };
    }

    // ============================================================
    // SNAPSHOTS Y TABLAS DEDICADAS
    // ============================================================
    async saveSnapshot(tipo, payload, opts = {}) {
        if (!tipo) throw new Error('saveSnapshot: tipo requerido');

        let payloadStr;
        let metadata = opts.metadata || null;

        if (typeof payload === 'string') payloadStr = payload;
        else if (payload && typeof payload === 'object') {
            try { payloadStr = JSON.stringify(payload); }
            catch (err) { throw new Error(`saveSnapshot: no serializable: ${err.message}`); }
        } else {
            throw new Error('saveSnapshot: payload debe ser string u objeto');
        }

        const size = Buffer.byteLength(payloadStr, 'utf8');
        const metadataStr = metadata
            ? (typeof metadata === 'string' ? metadata : JSON.stringify(metadata))
            : null;

        const result = await this.db.run(
            `INSERT INTO sistema_snapshots
                (tipo, payload, size_bytes, metadata, timestamp, sim_time)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
                tipo, payloadStr, size, metadataStr,
                opts.timestamp ?? Date.now(), opts.simTime ?? 0,
            ]
        );
        this._countCache.at = 0;
        return result;
    }

    async getSnapshots(tipo, limit = 50) {
        if (!tipo) return [];
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            const rows = await this.db.all(
                `SELECT id, tipo, payload, size_bytes, metadata, timestamp, sim_time
                 FROM sistema_snapshots WHERE tipo = ?
                 ORDER BY timestamp DESC LIMIT ?`,
                [tipo, safeLimit]
            );
            return rows.map(r => ({
                id: r.id,
                tipo: r.tipo,
                payload: r.payload,
                sizeBytes: r.size_bytes,
                metadata: r.metadata ? JSON.parse(r.metadata) : null,
                timestamp: r.timestamp,
                simTime: r.sim_time,
            }));
        } catch (_) { return []; }
    }

    async getLatestSnapshot(tipo) {
        const list = await this.getSnapshots(tipo, 1);
        return list[0] || null;
    }

    async saveDaySummary(summary) {
        const now = Date.now();
        let payload = null;
        if (summary.payload) {
            payload = typeof summary.payload === 'string'
                ? summary.payload
                : JSON.stringify(summary.payload);
        }
        const result = await this.db.run(
            `INSERT INTO sistema_resumenes_diarios
                (dia_index, contenido, emocion_dominante, duracion_horas, payload, timestamp, sim_time)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                summary.diaIndex ?? summary.index ?? null,
                summary.contenido || summary.summaryText || '',
                summary.emocionDominante || summary.dominantMood || 'neutral',
                summary.duracionHoras ?? summary.durationHours ?? null,
                payload,
                summary.timestamp ?? now,
                summary.simTime ?? 0,
            ]
        );
        this._countCache.at = 0;
        return result;
    }

    async getDaySummaries(limit = 30) {
        const safeLimit = Math.max(1, Math.min(365, limit));
        try {
            return await this.db.all(
                `SELECT * FROM sistema_resumenes_diarios ORDER BY timestamp DESC LIMIT ?`,
                [safeLimit]
            );
        } catch (_) { return []; }
    }

    async saveLastWill(will) {
        const now = Date.now();
        let payload = null;
        if (will.payload || will) {
            try {
                payload = typeof will === 'string' ? will : JSON.stringify(will.payload || will);
            } catch (_) {}
        }
        const result = await this.db.run(
            `INSERT INTO sistema_testamentos
                (trigger, contenido, age_ms, payload, timestamp, sim_time)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
                will.trigger || 'manual',
                (will.contenido || payload || '').substring(0, 8000),
                will.ageMs ?? will.age ?? 0,
                payload,
                will.timestamp ?? now,
                will.simTime ?? 0,
            ]
        );
        this._countCache.at = 0;
        return result;
    }

    async getLastWills(limit = 10) {
        const safeLimit = Math.max(1, Math.min(100, limit));
        try {
            return await this.db.all(
                `SELECT * FROM sistema_testamentos ORDER BY timestamp DESC LIMIT ?`,
                [safeLimit]
            );
        } catch (_) { return []; }
    }

    async saveTelemetry(tipo, subtipo, contenido, intensidad = 0, opts = {}) {
        if (!tipo) throw new Error('saveTelemetry: tipo requerido');
        const metadata = opts.metadata
            ? (typeof opts.metadata === 'string' ? opts.metadata : JSON.stringify(opts.metadata))
            : null;
        const result = await this.db.run(
            `INSERT INTO sistema_telemetria
                (tipo, subtipo, contenido, intensidad, metadata, timestamp, sim_time)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                tipo,
                subtipo || null,
                (contenido || '').substring(0, 2000),
                intensidad,
                metadata,
                opts.timestamp ?? Date.now(),
                opts.simTime ?? 0,
            ]
        );
        this._countCache.at = 0;
        return result;
    }

    async getTelemetry(tipo, limit = 50) {
        if (!tipo) return [];
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            const rows = await this.db.all(
                `SELECT * FROM sistema_telemetria WHERE tipo = ?
                 ORDER BY timestamp DESC LIMIT ?`,
                [tipo, safeLimit]
            );
            return rows.map(r => ({
                id: r.id,
                tipo: r.tipo,
                subtipo: r.subtipo,
                contenido: r.contenido,
                intensidad: r.intensidad,
                metadata: r.metadata ? JSON.parse(r.metadata) : null,
                timestamp: r.timestamp,
                simTime: r.sim_time,
            }));
        } catch (_) { return []; }
    }

    // ============================================================
    // NEURAL
    // ============================================================
    async saveNeuralSnapshot(snapshot) {
        if (!snapshot) return 0;
        try {
            const r = await this.db.run(
                `INSERT INTO neural_snapshots
                    (tick, n_neurons, n_synapses, total_spikes, mean_spike_rate,
                     ei_balance, oscillation_band, health, timestamp, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    snapshot.tick ?? 0, snapshot.nNeurons ?? 0,
                    snapshot.nSynapses ?? 0, snapshot.totalSpikes ?? 0,
                    snapshot.meanSpikeRate ?? 0, snapshot.eiBalance ?? 0.5,
                    snapshot.oscillationBand || 'alpha', snapshot.health ?? 0,
                    snapshot.timestamp ?? Date.now(), snapshot.sim_time ?? 0,
                ]
            );
            return r.lastID || 0;
        } catch (err) {
            console.warn('⚠️ saveNeuralSnapshot:', err.message);
            return 0;
        }
    }

    async saveNeuralActivity(activityMap, simTime = 0) {
        if (!activityMap || typeof activityMap !== 'object') return 0;
        const now = Date.now();
        let count = 0;
        const stmt = `INSERT INTO neural_activity
            (population, rate, rate_ema, mean_v, spikes_window, timestamp, sim_time)
            VALUES (?, ?, ?, ?, ?, ?, ?)`;
        for (const [popName, act] of Object.entries(activityMap)) {
            try {
                await this.db.run(stmt, [
                    popName,
                    act.rate ?? 0,
                    act.rateEMA ?? 0,
                    act.meanV ?? -65,
                    act.spikesWindow ?? 0,
                    now,
                    simTime,
                ]);
                count++;
            } catch (_) {}
        }
        return count;
    }

    async saveNeuralNeurogenesis(event) {
        if (!event) return 0;
        try {
            const r = await this.db.run(
                `INSERT INTO neural_neurogenesis
                    (population, new_neurons, reason, state_trigger, timestamp, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    event.population || 'unknown',
                    event.newNeurons ?? 0,
                    event.reason || 'adaptativa',
                    event.stateTrigger || 'normal',
                    event.timestamp ?? Date.now(),
                    event.sim_time ?? 0,
                ]
            );
            return r.lastID || 0;
        } catch (err) { return 0; }
    }

    async saveNeuralPruning(event) {
        if (!event) return 0;
        try {
            const r = await this.db.run(
                `INSERT INTO neural_pruning
                    (population, pruned_neurons, reason, mean_spike_rate, timestamp, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    event.population || 'all',
                    event.prunedNeurons ?? 0,
                    event.reason || 'homeostasis',
                    event.meanSpikeRate ?? 0,
                    event.timestamp ?? Date.now(),
                    event.sim_time ?? 0,
                ]
            );
            return r.lastID || 0;
        } catch (err) { return 0; }
    }

    async saveNeuralReplay(event) {
        if (!event) return 0;
        try {
            const r = await this.db.run(
                `INSERT INTO neural_replay
                    (pattern_size, sleep_state, hippocampus_activity, cortex_activity, timestamp, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    event.patternSize ?? 0,
                    event.sleepState || 'sueño_rem',
                    event.hippocampusActivity ?? 0,
                    event.cortexActivity ?? 0,
                    event.timestamp ?? Date.now(),
                    event.sim_time ?? 0,
                ]
            );
            return r.lastID || 0;
        } catch (err) { return 0; }
    }

    async getNeuralHistory(limit = 200) {
        const safeLimit = Math.max(1, Math.min(2000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM neural_snapshots ORDER BY timestamp DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getNeuralStats() {
        try {
            const summary = await this.db.get(`SELECT * FROM vista_neural_resumen`);
            const oscillations = await this.db.all(`SELECT * FROM vista_neural_oscillation`);
            return { summary, oscillations };
        } catch (_) { return { summary: null, oscillations: [] }; }
    }

    async getNeuralActivityHistory(population = null, limit = 200) {
        const safeLimit = Math.max(1, Math.min(2000, limit));
        try {
            if (population) {
                return await this.db.all(
                    `SELECT * FROM neural_activity WHERE population = ?
                     ORDER BY timestamp DESC LIMIT ?`,
                    [population, safeLimit]
                );
            }
            return await this.db.all(
                `SELECT * FROM neural_activity ORDER BY timestamp DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getNeuralPopulationHistory(limit = 50) {
        const safeLimit = Math.max(1, Math.min(200, limit));
        try {
            return await this.db.all(
                `SELECT population, AVG(rate_ema) AS avg_rate,
                        MAX(rate_ema) AS max_rate, AVG(mean_v) AS avg_v,
                        COUNT(*) AS samples, MAX(timestamp) AS last_seen
                 FROM neural_activity
                 WHERE timestamp > (strftime('%s','now')*1000 - 3600000)
                 GROUP BY population
                 ORDER BY avg_rate DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getNeuralNeurogenesisHistory(limit = 100) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            return await this.db.all(
                `SELECT * FROM neural_neurogenesis ORDER BY timestamp DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getNeuralPruningHistory(limit = 100) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            return await this.db.all(
                `SELECT * FROM neural_pruning ORDER BY timestamp DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getNeuralReplayHistory(limit = 100) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            return await this.db.all(
                `SELECT * FROM neural_replay ORDER BY timestamp DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    // ============================================================
    // [V7.0] RAZONAMIENTO DELIBERATIVO
    // ============================================================
    async saveReasoningTrace(trace) {
        if (!trace || !trace.id) return null;
        try {
            const payloadStr = JSON.stringify(trace.root ? trace.root.toJSON?.() || trace.root : null);
            const situationStr = typeof trace.situation === 'string'
                ? trace.situation
                : JSON.stringify(trace.situation || {});
            const conclusionStr = trace.conclusion
                ? (typeof trace.conclusion === 'string'
                    ? trace.conclusion
                    : JSON.stringify(trace.conclusion))
                : null;
            const errorsStr = Array.isArray(trace.errors)
                ? JSON.stringify(trace.errors.slice(-10))
                : null;
            const metadataStr = trace.metadata
                ? (typeof trace.metadata === 'string'
                    ? trace.metadata
                    : JSON.stringify(trace.metadata))
                : null;

            return await this.db.run(
                `INSERT INTO razonamiento_trazas
                    (trace_id, mode, status, situation, conclusion, confidence,
                     cost, duration_ms, errors, metadata, payload, started_at, ended_at, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(trace_id) DO UPDATE SET
                    status = excluded.status,
                    conclusion = excluded.conclusion,
                    confidence = excluded.confidence,
                    cost = excluded.cost,
                    duration_ms = excluded.duration_ms,
                    errors = excluded.errors,
                    metadata = excluded.metadata,
                    payload = excluded.payload,
                    ended_at = excluded.ended_at`,
                [
                    trace.id,
                    trace.mode || 'deep',
                    trace.status || 'running',
                    situationStr.substring(0, 2000),
                    conclusionStr ? conclusionStr.substring(0, 5000) : null,
                    trace.confidence ?? null,
                    trace.cost ?? 0,
                    trace.durationMs ?? 0,
                    errorsStr,
                    metadataStr,
                    payloadStr ? payloadStr.substring(0, 50000) : null,
                    trace.startedAt ?? Date.now(),
                    trace.endedAt ?? null,
                    systemCore?.systemTime ?? 0,
                ]
            );
        } catch (err) {
            console.warn('⚠️ saveReasoningTrace:', err.message);
            return null;
        }
    }

    async getReasoningTraces(limit = 50, status = null) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            if (status) {
                return await this.db.all(
                    `SELECT * FROM razonamiento_trazas WHERE status = ?
                     ORDER BY started_at DESC LIMIT ?`,
                    [status, safeLimit]
                );
            }
            return await this.db.all(
                `SELECT * FROM razonamiento_trazas ORDER BY started_at DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getReasoningTraceById(traceId) {
        try {
            return await this.db.get(
                `SELECT * FROM razonamiento_trazas WHERE trace_id = ?`,
                [traceId]
            );
        } catch (_) { return null; }
    }

    async saveReasoningSymbols(symbols) {
        if (!Array.isArray(symbols) || symbols.length === 0) return 0;
        let count = 0;
        for (const s of symbols) {
            try {
                const groundingStr = s.grounding
                    ? JSON.stringify(s.grounding.slice(-20))
                    : null;
                await this.db.run(
                    `INSERT INTO razonamiento_simbolos
                        (symbol_id, name, definition, strength, grounding_count,
                         grounding, created_at, last_used_at, sim_time)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(symbol_id) DO UPDATE SET
                        strength = excluded.strength,
                        grounding_count = excluded.grounding_count,
                        grounding = excluded.grounding,
                        last_used_at = excluded.last_used_at`,
                    [
                        s.id || s.symbol_id,
                        s.name,
                        s.definition || null,
                        s.strength ?? 0.3,
                        s.grounding?.length ?? s.groundingCount ?? 0,
                        groundingStr,
                        s.createdAt ?? Date.now(),
                        s.lastUsedAt ?? Date.now(),
                        systemCore?.systemTime ?? 0,
                    ]
                );
                count++;
            } catch (_) {}
        }
        return count;
    }

    async getReasoningSymbols(limit = 100) {
        const safeLimit = Math.max(1, Math.min(1000, limit));
        try {
            const rows = await this.db.all(
                `SELECT * FROM razonamiento_simbolos
                 ORDER BY strength DESC LIMIT ?`,
                safeLimit
            );
            return rows.map(r => ({
                id: r.symbol_id,
                name: r.name,
                definition: r.definition,
                strength: r.strength,
                groundingCount: r.grounding_count,
                grounding: r.grounding ? JSON.parse(r.grounding) : [],
                createdAt: r.created_at,
                lastUsedAt: r.last_used_at,
            }));
        } catch (_) { return []; }
    }

    async saveReasoningRules(rules) {
        if (!Array.isArray(rules) || rules.length === 0) return 0;
        let count = 0;
        for (const r of rules) {
            try {
                const antecedentStr = typeof r.antecedent === 'string'
                    ? r.antecedent
                    : JSON.stringify(r.antecedent);
                const consequentStr = typeof r.consequent === 'string'
                    ? r.consequent
                    : JSON.stringify(r.consequent);
                const evidenceStr = r.evidence
                    ? JSON.stringify(r.evidence.slice(-SAL_CFG?.maxEvidencePerRule ?? 30))
                    : null;
                const counterStr = r.counterexamples
                    ? JSON.stringify(r.counterexamples.slice(-10))
                    : null;

                await this.db.run(
                    `INSERT INTO razonamiento_reglas
                        (rule_id, antecedent, consequent, confidence,
                         evidence_count, counterexample_count, evidence, counterexamples,
                         created_at, last_used_at, sim_time)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(rule_id) DO UPDATE SET
                        confidence = excluded.confidence,
                        evidence_count = excluded.evidence_count,
                        counterexample_count = excluded.counterexample_count,
                        evidence = excluded.evidence,
                        counterexamples = excluded.counterexamples,
                        last_used_at = excluded.last_used_at`,
                    [
                        r.id,
                        antecedentStr,
                        consequentStr,
                        r.confidence ?? 0.5,
                        r.evidence?.length ?? 0,
                        r.counterexamples?.length ?? 0,
                        evidenceStr,
                        counterStr,
                        r.createdAt ?? Date.now(),
                        r.lastUsedAt ?? 0,
                        systemCore?.systemTime ?? 0,
                    ]
                );
                count++;
            } catch (_) {}
        }
        return count;
    }

    async getReasoningRules(limit = 100) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            return await this.db.all(
                `SELECT * FROM razonamiento_reglas
                 WHERE confidence >= 0.3
                 ORDER BY confidence DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async saveReasoningCausalEdge(edge) {
        if (!edge || !edge.cause || !edge.effect) return null;
        const now = Date.now();
        const edgeId = `${edge.cause}|${edge.effect}`;
        try {
            return await this.db.run(
                `INSERT INTO razonamiento_causal
                    (edge_id, cause, effect, strength, evidence_count,
                     delay_ms, context, confounders, created_at, last_updated_at, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(edge_id) DO UPDATE SET
                    strength = excluded.strength,
                    evidence_count = excluded.evidence_count,
                    delay_ms = excluded.delay_ms,
                    context = excluded.context,
                    confounders = excluded.confounders,
                    last_updated_at = excluded.last_updated_at`,
                [
                    edgeId,
                    edge.cause,
                    edge.effect,
                    edge.strength ?? 0.5,
                    edge.evidenceCount ?? 1,
                    edge.delayMs ?? 0,
                    edge.context ? JSON.stringify(edge.context) : null,
                    edge.confounders ? JSON.stringify(edge.confounders) : null,
                    edge.createdAt ?? now,
                    now,
                    systemCore?.systemTime ?? 0,
                ]
            );
        } catch (err) {
            console.warn('⚠️ saveReasoningCausalEdge:', err.message);
            return null;
        }
    }

    async getReasoningCausalEdges(limit = 200) {
        const safeLimit = Math.max(1, Math.min(2000, limit));
        try {
            return await this.db.all(
                `SELECT * FROM razonamiento_causal
                 WHERE strength >= 0.15
                 ORDER BY strength DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async saveReasoningPlan(plan) {
        if (!plan || !plan.id) return null;
        try {
            const goalStr = typeof plan.goal === 'string'
                ? plan.goal
                : JSON.stringify(plan.goal || {});
            const stepsStr = JSON.stringify(plan.steps || []);
            const resultStr = plan.result
                ? (typeof plan.result === 'string'
                    ? plan.result
                    : JSON.stringify(plan.result))
                : null;

            return await this.db.run(
                `INSERT INTO razonamiento_planes
                    (plan_id, goal, steps, status, confidence, cost, result,
                     created_at, started_at, ended_at, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(plan_id) DO UPDATE SET
                    status = excluded.status,
                    confidence = excluded.confidence,
                    cost = excluded.cost,
                    result = excluded.result,
                    ended_at = excluded.ended_at`,
                [
                    plan.id,
                    goalStr.substring(0, 500),
                    stepsStr.substring(0, 20000),
                    plan.status || 'pending',
                    plan.confidence ?? 0.5,
                    plan.cost ?? 0,
                    resultStr,
                    plan.createdAt ?? Date.now(),
                    plan.startedAt ?? null,
                    plan.endedAt ?? null,
                    systemCore?.systemTime ?? 0,
                ]
            );
        } catch (err) {
            console.warn('⚠️ saveReasoningPlan:', err.message);
            return null;
        }
    }

    async getReasoningPlans(limit = 50, status = null) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            if (status) {
                return await this.db.all(
                    `SELECT * FROM razonamiento_planes WHERE status = ?
                     ORDER BY created_at DESC LIMIT ?`,
                    [status, safeLimit]
                );
            }
            return await this.db.all(
                `SELECT * FROM razonamiento_planes ORDER BY created_at DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async saveReasoningVerification(verification) {
        if (!verification) return null;
        try {
            const id = verification.id
                || `verif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const problemsStr = verification.problems
                ? JSON.stringify(verification.problems)
                : null;
            const counterStr = verification.counterexamples
                ? JSON.stringify(verification.counterexamples)
                : null;
            const biasesStr = verification.biases
                ? JSON.stringify(verification.biases)
                : null;
            const payloadStr = verification.payload
                ? (typeof verification.payload === 'string'
                    ? verification.payload
                    : JSON.stringify(verification.payload))
                : null;

            return await this.db.run(
                `INSERT INTO razonamiento_verificaciones
                    (verification_id, trace_id, verdict, confidence,
                     problems, counterexamples, biases, payload, created_at, sim_time)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(verification_id) DO UPDATE SET
                    verdict = excluded.verdict,
                    confidence = excluded.confidence,
                    problems = excluded.problems,
                    counterexamples = excluded.counterexamples,
                    biases = excluded.biases`,
                [
                    id,
                    verification.traceId ?? null,
                    verification.verdict || 'unknown',
                    verification.confidence ?? 0.5,
                    problemsStr,
                    counterStr,
                    biasesStr,
                    payloadStr,
                    verification.createdAt ?? Date.now(),
                    systemCore?.systemTime ?? 0,
                ]
            );
        } catch (err) {
            console.warn('⚠️ saveReasoningVerification:', err.message);
            return null;
        }
    }

    async getReasoningVerifications(limit = 100, traceId = null) {
        const safeLimit = Math.max(1, Math.min(500, limit));
        try {
            if (traceId) {
                return await this.db.all(
                    `SELECT * FROM razonamiento_verificaciones WHERE trace_id = ?
                     ORDER BY created_at DESC LIMIT ?`,
                    [traceId, safeLimit]
                );
            }
            return await this.db.all(
                `SELECT * FROM razonamiento_verificaciones
                 ORDER BY created_at DESC LIMIT ?`,
                safeLimit
            );
        } catch (_) { return []; }
    }

    async getReasoningSummary() {
        try {
            return await this.db.get('SELECT * FROM vista_razonamiento_resumen');
        } catch (_) { return null; }
    }

    async cleanupReasoning(daysToKeep = 30) {
        const cutoff = Date.now() - daysToKeep * 86400000;
        let deleted = 0;
        try {
            const r1 = await this.db.run(
                `DELETE FROM razonamiento_trazas WHERE started_at < ?`, cutoff
            );
            deleted += r1.changes || 0;
            const r2 = await this.db.run(
                `DELETE FROM razonamiento_planes WHERE created_at < ?`, cutoff
            );
            deleted += r2.changes || 0;
            const r3 = await this.db.run(
                `DELETE FROM razonamiento_verificaciones WHERE created_at < ?`, cutoff
            );
            deleted += r3.changes || 0;
        } catch (_) {}
        return deleted;
    }
}

// Cierra la clase DatabaseManager
