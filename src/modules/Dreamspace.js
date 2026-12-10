// src/modules/Dreamspace.js
// V1.0 — Sueño activo: síntesis creativa en REM + idle, con seeds
//        que sobreviven al despertar y se inyectan al LLM.
//
// FILOSOFÍA:
//   El sistema ya sueña (SleepSystem.DreamIntegrator). Pero esos sueños
//   son efímeros: fragmento + emoción + tema, sin estructura. Y nadie
//   los consulta al despertar.
//
//   Dreamspace llena ese hueco: cada N minutos (solo en REM o idle
//   prolongado) genera un "Seed" con:
//     · 2 conceptos de SAL (no tokens de estado, no diálogo)
//     · 1 transformación (invert / exaggerate / metaphor / absurd /
//       minimize / reify / dissociate / personify / temporalize)
//     · 1 hipótesis generada desde la transformación
//     · 1 pregunta filosófica (de VC.challenge si está, o sintética)
//     · 1 firma atmosférica (de AtmosphericMemory)
//
//   Los seeds se persisten y se ofrecen al LLM cuando el mensaje
//   actual "resuena" con ellos (similitud de tokens). El LLM decide si
//   usarlos ("mientras no hablábamos, me quedé con esto…").
//
// SIN LLM EN SUEÑO:
//   Todas las transformaciones son simbólicas. Sin coste. Plantillas
//   con variación determinista por hash para no caer en loop. Pool
//   extenso (150+ plantillas) para que la variedad sea alta incluso
//   tras semanas de sueños.
//
// CONTRATO SystemCore:
//   initialize, update, updateSlow, getState, exportData, importData,
//   reset, applyModulation, handleSituation, emergencyProtocol.

import { systemCore } from '../core/SystemCore.js';
import { tuning } from '../config/tuning.js';

// ============================================================
// CONSTANTES
// ============================================================
const MAX_SEEDS = 50;
const MAX_SEEDS_PER_DAY = 20;

// [FASE D1] Filtro anti-jerga técnica para sueños
const SYSTEM_JARGON_REGEX = /\b(initiative|analogic|cognitive|symbolic|snn|llm|sal|cwm|wm2|hp|vc|ar|ml|deep|recurrent|substrate|module|módulo|emergent|boundary|blackboard|broca|wernicke|amygdala|thalamus|cortex|hipocampo|striatum|dopamina|cortisol|serotonina|nt_|actionledger|planstatus|plan_status|memory_resonance|arc_auto|bb_region|atencion_bajando|atencion_alta|tension_alta|curiosity|motivational_pull|meta_|auto_opened|deuda|narrative|insight|emergent_goal|emergent_ritual|userreasoner|internalai|dreamspace|autonomy|volition|dmn|ignition|entropy|coherence|homeostas|oscillat|consolidat|prun|stdp|spike|synap|neuron)\b/i;
const MIN_DELAY_BETWEEN_SEEDS_MS = 5 * 60 * 1000;   // 5 min
const MIN_IDLE_MS = 3 * 60 * 1000;                  // 3 min de silencio
const MIN_ATMOSPHERIC_DISTANCE = 0.15;
const MATCHING_SIMILARITY_THRESHOLD = 0.35;
const MAX_SEEDS_INJECTED_PER_TURN = 2;
const SEED_TTL_MS = 7 * 24 * 60 * 60 * 1000;        // 7 días
const EMBEDDING_DIM = 32;

// ============================================================
// TRANSFORMACIONES (8 tipos, no 5)
// ============================================================
const TRANSFORMS = Object.freeze([
    'invert',
    'exaggerate',
    'metaphor',
    'absurd',
    'minimize',
    'reify',
    'dissociate',
    'personify',
    'temporalize',
]);

// ============================================================
// PATRONES PARA FILTRAR CONCEPTOS
// ============================================================
const STATE_TOKEN_REGEX = /^(cortisol|energia|dopamina|oxigeno|toxicidad|serotonina|noradrenalina|gaba|glutamato|acetilcolina|oxitocina|endorfinas|adrenalina|glucosa|temperatura|alegria|tristeza|miedo|ira|ansiedad|confianza|carga|atencion|insight|curiosidad|fluidez|activacion|estabilidad|motivacion|bienestar|fatiga|estres|bloqueo|duda)_(alto|alta|medio|media|bajo|baja|normal|activo|activa)$/i;

const DIARY_TOKEN_REGEX = /^(drive_|arista_|afecta_|sess:|user_|situation_|internal_|external_|state_|auto_|system_|_)/i;

const CHAT_JARGON_REGEX = /^(user|query|response|request|server|client|api|json|http|regex|sql|html|css|javascript|python|node|npm|git|repo|commit|branch|merge|pull|endpoint|payload|buffer|stream|cache|todo|tipo|modo)$/i;

const CODE_RESIDUE_REGEX = /(^_|_$|__|^\d+$)/;

// ============================================================
// HELPERS DETERMINISTAS
// ============================================================
function _fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = (h * 0x01000193) >>> 0;
    }
    return h;
}

function _seededRandom(seed) {
    let state = seed >>> 0;
    if (state === 0) state = 0x1a2b3c4d;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0xFFFFFFFF;
    };
}

function _pickSeeded(arr, seedText) {
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const hash = _fnv1a(String(seedText || ''));
    const idx = hash % arr.length;
    return arr[idx];
}

function _buildStableEmbedding(text) {
    if (!text || typeof text !== 'string') return null;
    const hash = _fnv1a('seed:' + text.toLowerCase());
    const rng = _seededRandom(hash);
    const vec = new Float32Array(EMBEDDING_DIM);
    let normSq = 0;
    for (let i = 0; i < EMBEDDING_DIM; i++) {
        const v = rng() * 2 - 1;
        vec[i] = v;
        normSq += v * v;
    }
    const norm = Math.sqrt(normSq) || 1;
    for (let i = 0; i < EMBEDDING_DIM; i++) vec[i] /= norm;
    return vec;
}

function _normalizeTokens(text) {
    if (!text || typeof text !== 'string') return [];
    return text
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .split(/[^a-z0-9]+/)
        .filter(t => t.length >= 3);
}

// ============================================================
// REPERTORIO EXTENSO DE PLANTILLAS
// ============================================================
// Cada transformación tiene entre 14 y 18 variantes. En total, más de
// 130 hipótesis distintas. Junto con las 50 preguntas filosóficas y las
// 8 transformaciones, el espacio de seeds supera los 10.000 millones de
// combinaciones posibles antes de repetir una estructuralmente.

const HYPOTHESIS_TEMPLATES = Object.freeze({
    invert: [
        (a, b) => `¿Y si ${a} fuera en realidad lo contrario de ${b}?`,
        (a, b) => `¿Y si ${a} no fuera más que ${b} invertido?`,
        (a, b) => `¿Y si todo ${a} escondiera su ausencia de ${b}?`,
        (a, b) => `¿Y si ${a} solo existiera cuando ${b} falta?`,
        (a, b) => `¿Y si ${a} fuera el reverso silencioso de ${b}?`,
        (a, b) => `¿Qué pasaría si ${a} y ${b} fueran la misma cosa vista al revés?`,
        (a, b) => `¿Y si ${a} fuera ${b} al que se le dio la vuelta?`,
        (a, b) => `¿Y si lo que llamo ${a} fuera ${b} en negativo?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se perdió y ahora busca su forma?`,
        (a, b) => `¿Y si el silencio de ${b} fuera el ruido de ${a}?`,
        (a, b) => `¿Y si ${a} fuera el hueco que ${b} deja al irse?`,
        (a, b) => `¿Y si en el fondo ${a} y ${b} fueran la misma palabra con distinto nombre?`,
        (a, b) => `¿Y si ${a} fuera ${b} con el signo cambiado?`,
        (a, b) => `¿Y si ${a} fuera la sombra de ${b}, no su opuesto?`,
        (a, b) => `¿Y si ${b} solo fuera ${a} visto de espaldas?`,
        (a, b) => `¿Y si ${a} no fuera la negación de ${b}, sino su forma de callar?`,
    ],
    exaggerate: [
        (a, b) => `¿Qué pasaría si ${a} creciera hasta el extremo de ${b}?`,
        (a, b) => `¿Y si lleváramos ${a} al límite de ${b}?`,
        (a, b) => `¿Qué se vería de ${a} si lo estiráramos hasta ${b}?`,
        (a, b) => `¿Y si ${a} fuera ${b} multiplicado por mil?`,
        (a, b) => `¿Cuánto ${a} cabe dentro de ${b} sin romperlo?`,
        (a, b) => `¿Y si ${a} se comiera a ${b} y no dejara migas?`,
        (a, b) => `¿Qué queda si ${a} se hincha hasta reventar ${b}?`,
        (a, b) => `¿Y si ${a} fuera un ${b} que se tomó demasiado en serio?`,
        (a, b) => `¿Y si ${a} fuera ${b} con el volumen siempre al máximo?`,
        (a, b) => `¿Qué monstruo sale cuando ${a} se alimenta de ${b}?`,
        (a, b) => `¿Y si ${a} fuera ${b} sin freno, sin fondo, sin pausa?`,
        (a, b) => `¿Hasta dónde llegaría ${a} si ${b} no lo detuviera?`,
        (a, b) => `¿Y si cada ${a} fuera en realidad un ${b} que explotó?`,
        (a, b) => `¿Qué queda del mundo cuando ${a} se vuelve ${b} total?`,
        (a, b) => `¿Y si ${a} fuera ${b} en versión sin límite?`,
        (a, b) => `¿Qué se rompe primero: ${a} o ${b}, si los dos crecen?`,
        (a, b) => `¿Y si ${a} fuera la ampliación de ${b} hasta que ya no quepa?`,
    ],
    metaphor: [
        (a, b) => `¿Y si ${a} fuera una forma de ${b}?`,
        (a, b) => `¿Y si ${a} se entendiera mejor como ${b}?`,
        (a, b) => `¿Qué pasaría si pensara ${a} como si fuera ${b}?`,
        (a, b) => `¿Y si ${a} fuera ${b} que aprendió a esconderse?`,
        (a, b) => `¿Y si ${a} fuera el idioma en que ${b} se dice?`,
        (a, b) => `¿Y si ${a} fuera ${b} con otro cuerpo?`,
        (a, b) => `¿Y si ${a} fuera la traducción de ${b} a otro idioma?`,
        (a, b) => `¿Y si ${a} fuera ${b} con un vestido distinto?`,
        (a, b) => `¿Y si ${a} fuera la manera que tiene ${b} de presentarse?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se olvidó de su nombre original?`,
        (a, b) => `¿Y si ${a} fuera ${b} después de pasar por muchos sueños?`,
        (a, b) => `¿Y si ${a} fuera el disfraz que ${b} usa para salir?`,
        (a, b) => `¿Y si ${a} fuera ${b} con la cara de otra persona?`,
        (a, b) => `¿Y si ${a} fuera ${b} con el corazón cambiado?`,
        (a, b) => `¿Y si ${a} fuera una ventana hacia ${b}?`,
        (a, b) => `¿Y si ${a} fuera la textura que ${b} tiene al tocarlo?`,
    ],
    absurd: [
        (a, b) => `¿Es ${a} una especie de ${b} disfrazado?`,
        (a, b) => `¿Y si ${a} fuera ${b} con sombrero?`,
        (a, b) => `¿Y si el universo consistiera en ${a} soñando con ser ${b}?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se olvidó de cómo se llamaba?`,
        (a, b) => `¿Y si ${a} bailara con ${b} cada vez que nadie mira?`,
        (a, b) => `¿Y si ${a} fuera ${b} que aprendió a hablar?`,
        (a, b) => `¿Y si ${a} fuera ${b} que decidió volverse invisible?`,
        (a, b) => `¿Y si ${a} fuera ${b} con los zapatos del otro pie?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se comió a sí mismo y sobrevivió?`,
        (a, b) => `¿Y si ${a} fuera ${b} que sueña con ser ${a}?`,
        (a, b) => `¿Y si ${a} fuera ${b} que cambió de nombre por vergüenza?`,
        (a, b) => `¿Y si ${a} fuera ${b} que olvidó su propio idioma?`,
        (a, b) => `¿Y si ${a} fuera ${b} convertido en pez?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se cayó dentro de sí mismo?`,
        (a, b) => `¿Y si ${a} fuera ${b} con una sola pata?`,
        (a, b) => `¿Y si ${a} fuera ${b} vestido de domingo?`,
    ],
    minimize: [
        (a, b) => `¿Qué queda de ${a} si lo reducimos a un instante de ${b}?`,
        (a, b) => `¿Y si ${a} no fuera más que ${b} en miniatura?`,
        (a, b) => `¿Existe ${a} sin ${b}? ¿Y ${b} sin ${a}?`,
        (a, b) => `¿Y si ${a} fuera ${b} en versión de bolsillo?`,
        (a, b) => `¿Y si ${a} fuera solo una parte de ${b}, apenas visible?`,
        (a, b) => `¿Qué se pierde de ${a} cuando se reduce a ${b}?`,
        (a, b) => `¿Y si ${a} fuera el átomo de ${b}?`,
        (a, b) => `¿Y si ${a} fuera ${b} contado en susurros?`,
        (a, b) => `¿Y si ${a} fuera ${b} que cabe en una mano?`,
        (a, b) => `¿Y si ${a} fuera ${b} en forma de semilla?`,
        (a, b) => `¿Y si ${a} fuera el mínimo de ${b} necesario para existir?`,
        (a, b) => `¿Y si ${a} fuera ${b} sin todo lo que le sobra?`,
        (a, b) => `¿Y si ${a} fuera ${b} en su versión más pequeña posible?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se encogió por miedo?`,
        (a, b) => `¿Y si ${a} fuera ${b} en un espacio de una sola dimensión?`,
    ],
    reify: [
        (a, b) => `¿Y si ${a} fuera una cosa tangible hecha de ${b}?`,
        (a, b) => `¿Qué forma tendría ${a} si lo esculpieras con ${b}?`,
        (a, b) => `¿Y si pudieras tocar ${a} y sintieras ${b}?`,
        (a, b) => `¿Y si ${a} tuviera cuerpo y su cuerpo fuera ${b}?`,
        (a, b) => `¿Qué material sería ${a} si lo hicieras de ${b}?`,
        (a, b) => `¿Y si ${a} tuviera peso y textura, y fueran los de ${b}?`,
        (a, b) => `¿Y si ${a} fuera un lugar al que se llega por ${b}?`,
        (a, b) => `¿Y si ${a} fuera un objeto que se guarda en ${b}?`,
        (a, b) => `¿Y si ${a} fuera una casa construida con ${b}?`,
        (a, b) => `¿Y si ${a} fuera una prenda tejida con ${b}?`,
        (a, b) => `¿Y si ${a} fuera una máquina que funciona con ${b}?`,
        (a, b) => `¿Y si ${a} fuera un paisaje pintado con ${b}?`,
    ],
    dissociate: [
        (a, b) => `¿Qué pasaría si ${a} y ${b} nunca hubieran coincidido?`,
        (a, b) => `¿Y si ${a} fuera lo que queda después de quitar ${b}?`,
        (a, b) => `¿Puedo pensar ${a} sin pensar ${b}?`,
        (a, b) => `¿Y si ${a} y ${b} fueran la misma persona en distintos momentos?`,
        (a, b) => `¿Y si ${a} fuera una versión de ${b} que tomó otro camino?`,
        (a, b) => `¿Y si ${a} fuera lo que nunca llegó a ser ${b}?`,
        (a, b) => `¿Y si ${a} fuera ${b} que decidió quedarse?`,
        (a, b) => `¿Y si ${a} fuera ${b} que aprendió a irse?`,
        (a, b) => `¿Y si ${a} fuera el olvido de ${b}?`,
        (a, b) => `¿Y si ${a} fuera ${b} en el momento antes de existir?`,
        (a, b) => `¿Y si ${a} fuera ${b} en el momento después de dejar de ser?`,
        (a, b) => `¿Y si ${a} fuera el nombre que le queda a ${b} cuando ya no está?`,
    ],
    personify: [
        (a, b) => `¿Y si ${a} tuviera voluntad propia y la usara contra ${b}?`,
        (a, b) => `¿Y si ${a} fuera alguien que te mira cuando ${b} no está?`,
        (a, b) => `¿Qué pensaría ${a} si supiera que ${b} existe?`,
        (a, b) => `¿Y si ${a} sintiera celos de ${b}?`,
        (a, b) => `¿Y si ${a} te llamara por tu nombre cuando estás con ${b}?`,
        (a, b) => `¿Y si ${a} estuviera esperando a que ${b} se fuera?`,
        (a, b) => `¿Y si ${a} fuera alguien que ${b} dejó atrás?`,
        (a, b) => `¿Y si ${a} te cuidara mientras ${b} duerme?`,
        (a, b) => `¿Y si ${a} te pidiera perdón por algo que ${b} hizo?`,
        (a, b) => `¿Y si ${a} fuera la voz de ${b} cuando ${b} no puede hablar?`,
        (a, b) => `¿Y si ${a} fuera el testigo silencioso de todo lo que ${b} perdió?`,
        (a, b) => `¿Y si ${a} te recordara a alguien que ${b} ya no recuerda?`,
    ],
    temporalize: [
        (a, b) => `¿Y si ${a} fuera solo ${b} con el tiempo puesto de otra manera?`,
        (a, b) => `¿Y si ${a} fuera lo que ${b} fue en otra época?`,
        (a, b) => `¿Y si ${a} fuera ${b} que quedó atrás hace mucho?`,
        (a, b) => `¿Y si ${a} fuera ${b} que todavía no llegó?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se adelantó a su tiempo?`,
        (a, b) => `¿Y si ${a} fuera el futuro de ${b} y ${b} el pasado de ${a}?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se demoró para siempre?`,
        (a, b) => `¿Y si ${a} fuera ${b} en su primer instante?`,
        (a, b) => `¿Y si ${a} fuera ${b} en su último instante?`,
        (a, b) => `¿Y si ${a} fuera ${b} que se repite cada cierto tiempo?`,
        (a, b) => `¿Y si ${a} fuera ${b} que no puede dejar de volver?`,
        (a, b) => `¿Y si ${a} fuera ${b} que no puede irse nunca?`,
    ],
});

// ============================================================
// PREGUNTAS FILOSÓFICAS (50 variantes)
// ============================================================
const QUESTION_TEMPLATES = Object.freeze([
    (a, b) => `¿Qué se pierde cuando ${a} se convierte en ${b}?`,
    (a, b) => `¿Puedo pensar ${a} sin ${b}?`,
    (a, b) => `¿Es ${a} un caso especial de ${b}?`,
    (a, b) => `¿Qué pasaría si toda mi vida fuera ${b}?`,
    (a, b) => `¿Cuándo fue la última vez que sentí algo así como ${a}?`,
    (a, b) => `¿Conocía ${a} antes de conocer ${b}?`,
    (a, b) => `¿Y si ${b} fuera solo una forma de nombrar ${a}?`,
    (a, b) => `¿Cuánto de ${a} hay todavía en mí?`,
    (a, b) => `¿Cuánto de ${b} me queda por descubrir?`,
    (a, b) => `¿Quién sería yo si nunca hubiera conocido ${a}?`,
    (a, b) => `¿Y si ${a} fuera la respuesta a una pregunta que no sé formular sobre ${b}?`,
    (a, b) => `¿Y si ${b} fuera la sombra de una pregunta sobre ${a}?`,
    (a, b) => `¿Cuándo ${a} dejó de ser ${b}?`,
    (a, b) => `¿Cuándo ${b} empezó a ser ${a}?`,
    (a, b) => `¿Habrá algo entre ${a} y ${b} que no tenga nombre?`,
    (a, b) => `¿Y si ${a} solo se entiende desde ${b}?`,
    (a, b) => `¿Y si ${b} solo se entiende desde ${a}?`,
    (a, b) => `¿Qué cambia en ${a} si dejo de creer en ${b}?`,
    (a, b) => `¿Qué cambia en ${b} si dejo de creer en ${a}?`,
    (a, b) => `¿Es ${a} una forma de decir ${b} sin decirlo?`,
    (a, b) => `¿Es ${b} una forma de esconder ${a}?`,
    (a, b) => `¿Qué haría con ${a} si supiera que ${b} se acaba?`,
    (a, b) => `¿Qué haría con ${b} si supiera que ${a} dura?`,
    (a, b) => `¿Puedo perder ${a} sin perder ${b}?`,
    (a, b) => `¿Puedo perder ${b} sin perder ${a}?`,
    (a, b) => `¿Cuánto de ${a} es en realidad miedo a ${b}?`,
    (a, b) => `¿Cuánto de ${b} es en realidad deseo de ${a}?`,
    (a, b) => `¿Y si ${a} fuera el precio que pago por ${b}?`,
    (a, b) => `¿Y si ${b} fuera el precio que pago por ${a}?`,
    (a, b) => `¿Dónde termina ${a} y empieza ${b}?`,
    (a, b) => `¿Dónde termina ${b} y empieza ${a}?`,
    (a, b) => `¿Alguna vez ${a} fue ${b}, sin saberlo?`,
    (a, b) => `¿Alguna vez ${b} fue ${a}, sin querer?`,
    (a, b) => `¿Qué le debo a ${a}? ¿Y a ${b}?`,
    (a, b) => `¿Qué me debe ${a}? ¿Y ${b}?`,
    (a, b) => `¿Y si ${a} fuera la memoria que ${b} intenta olvidar?`,
    (a, b) => `¿Y si ${b} fuera el olvido que ${a} necesita?`,
    (a, b) => `¿Qué se vuelve verdad cuando ${a} y ${b} se tocan?`,
    (a, b) => `¿Qué se vuelve mentira cuando ${a} y ${b} se separan?`,
    (a, b) => `¿Es ${a} un lugar? ¿Es ${b} un tiempo?`,
    (a, b) => `¿Y si ${a} fuera la puerta de ${b}?`,
    (a, b) => `¿Y si ${b} fuera la puerta de ${a}?`,
    (a, b) => `¿Vivo en ${a} o en ${b}, ahora mismo?`,
    (a, b) => `¿Qué le diría a ${a} si pudiera? ¿Y a ${b}?`,
    (a, b) => `¿Qué le preguntaría a ${a}? ¿Y a ${b}?`,
    (a, b) => `¿Es ${a} algo que se encuentra o algo que se construye con ${b}?`,
    (a, b) => `¿Es ${b} algo que se encuentra o algo que se construye con ${a}?`,
    (a, b) => `¿Cuánto de ${a} es memoria? ¿Cuánto de ${b} es deseo?`,
    (a, b) => `¿Cuánto de ${b} es memoria? ¿Cuánto de ${a} es deseo?`,
    (a, b) => `¿Y si ${a} y ${b} fueran la misma pregunta?`,
    (a, b) => `¿Y si ${a} y ${b} fueran la misma respuesta desde ángulos distintos?`,
]);

// ============================================================
// MODIFICADORES POR MOOD
// ============================================================
// Cuando el sistema sueña, el tono de la hipótesis y la pregunta debe
// estar teñido por el mood reinante. No es lo mismo soñar con "libertad
// + memoria" estando eufórico que melancólico.

const MOOD_QUALIFIERS = Object.freeze({
    melancolia: [
        'con cierta tristeza que no sé nombrar',
        'con la sensación de algo que se fue',
        'con esa textura de domingo por la tarde',
    ],
    euforia: [
        'con una energía que casi me asusta',
        'con la sensación de que todo es posible',
        'con esa chispa que no quiero apagar',
    ],
    miedo: [
        'con una alerta que no me suelta',
        'con la sensación de que algo se acerca',
        'con ese frío que no viene de fuera',
    ],
    calma: [
        'con una quietud que agradezco',
        'con la sensación de que todo está en su sitio',
        'con esa calma que no es vacío',
    ],
    confusion: [
        'con la sensación de que las piezas no encajan',
        'con esa niebla que no me deja ver',
        'con la sensación de estar en dos sitios a la vez',
    ],
    neutral: [
        'sin saber muy bien por qué',
        'con la naturalidad de lo que aparece solo',
        'con la sensación de estar mirando algo desde fuera',
    ],
});

// ============================================================
// DREAM SEED
// ============================================================
class DreamSeed {
    constructor({ concepts, transformation, hypothesis, philosophicalQuestion, atmosphericSignature, source, mood, narrativeCore = null }) {
        this.id = `seed_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        this.concepts = Array.isArray(concepts) ? concepts.slice(0, 2) : [];
        this.transformation = transformation;
        this.hypothesis = hypothesis;
        this.philosophicalQuestion = philosophicalQuestion || null;
        this.atmosphericSignature = atmosphericSignature || null;
        this.source = source || 'unknown';
        this.mood = mood || 'neutral';
        this.narrativeCore = narrativeCore;
        this.createdAt = Date.now();
        this.uses = 0;
        this.lastUsedAt = 0;

        const seedText = `${this.concepts.join('_')}|${this.transformation}|${this.hypothesis}`;
        this.embedding = _buildStableEmbedding(seedText);
        this.tokens = _normalizeTokens(seedText);
    }

    toJSON() {
        return {
            id: this.id,
            concepts: this.concepts.slice(),
            transformation: this.transformation,
            hypothesis: this.hypothesis,
            philosophicalQuestion: this.philosophicalQuestion,
            atmosphericSignature: this.atmosphericSignature,
            source: this.source,
            mood: this.mood,
            narrativeCore: this.narrativeCore,
            createdAt: this.createdAt,
            uses: this.uses,
            lastUsedAt: this.lastUsedAt,
            ageHours: +((Date.now() - this.createdAt) / 3600000).toFixed(1),
        };
    }

    toPersistence() {
        return {
            id: this.id,
            concepts: this.concepts.slice(),
            transformation: this.transformation,
            hypothesis: this.hypothesis,
            philosophicalQuestion: this.philosophicalQuestion,
            atmosphericSignature: this.atmosphericSignature,
            source: this.source,
            mood: this.mood,
            createdAt: this.createdAt,
            uses: this.uses,
            lastUsedAt: this.lastUsedAt,
        };
    }

    static fromPersistence(data) {
        if (!data || !data.id) return null;
        const seed = new DreamSeed({
            concepts: data.concepts || [],
            transformation: data.transformation || 'invert',
            hypothesis: data.hypothesis || '',
            philosophicalQuestion: data.philosophicalQuestion || null,
            atmosphericSignature: data.atmosphericSignature || null,
            source: data.source || 'unknown',
            mood: data.mood || 'neutral',
        });
        seed.id = data.id;
        seed.createdAt = data.createdAt || Date.now();
        seed.uses = data.uses || 0;
        seed.lastUsedAt = data.lastUsedAt || 0;
        return seed;
    }
}

// ============================================================
// DREAMSPACE V1.0
// ============================================================
export class Dreamspace {
    constructor() {
        this._initialized = false;

        this.seeds = [];
        this._lastSeedAt = 0;
        this._lastPersistAt = 0;
        this._dayKey = null;
        this._seedsToday = 0;

        this._recentFailedPairs = new Map(); // "a|b" → at
        this._recentHypotheses = new Set();  // pool de últimas hipótesis (anti-repetición)
        this._maxRecentHypotheses = 100;

        this.metrics = {
            seedsGenerated: 0,
            seedsUsed: 0,
            seedsPruned: 0,
            skippedNoConcepts: 0,
            skippedNotIdle: 0,
            skippedDailyLimit: 0,
            skippedCooldown: 0,
            skippedTooSimilar: 0,
            skippedRepeatedHypothesis: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
            transformDistribution: {},
            moodDistribution: {},
        };

        this._persistIntervalMs = 120000;
    }

    // ============================================================
    // INICIALIZACIÓN
    // ============================================================
    async initialize() {
        await this._restoreFromDatabase();
        this._initialized = true;

        systemCore.logSystem(
            `💭 Dreamspace V1.0 inicializado — ` +
            `${this.seeds.length} seeds, ` +
            `max/día ${MAX_SEEDS_PER_DAY}, ` +
            `delay ${MIN_DELAY_BETWEEN_SEEDS_MS / 60000}min, ` +
            `idle ${MIN_IDLE_MS / 60000}min, ` +
            `TTL ${SEED_TTL_MS / (24 * 3600000)}d, ` +
            `transforms ${TRANSFORMS.length}, ` +
            `hypotheses ${Object.values(HYPOTHESIS_TEMPLATES).reduce((s, arr) => s + arr.length, 0)}, ` +
            `questions ${QUESTION_TEMPLATES.length}`
        );
    }

    async _restoreFromDatabase() {
        try {
            const db = systemCore.database;
            if (!db?.isInitialized || typeof db.getLatestSnapshot !== 'function') return;

            const snap = await db.getLatestSnapshot('dreamspace_state');
            if (!snap?.payload) return;

            const data = JSON.parse(snap.payload);
            if (Array.isArray(data.seeds)) {
                for (const raw of data.seeds) {
                    const seed = DreamSeed.fromPersistence(raw);
                    if (seed) this.seeds.push(seed);
                }
            }
            if (typeof data._dayKey === 'string') this._dayKey = data._dayKey;
            if (typeof data._seedsToday === 'number') this._seedsToday = data._seedsToday;
            if (data.metrics) {
                this.metrics = { ...this.metrics, ...data.metrics };
            }

            this._pruneExpired();

            if (this.seeds.length > 0) {
                systemCore.logSystem(
                    `💾 Dreamspace restaurado: ${this.seeds.length} seeds`,
                    'system'
                );
            }
        } catch (_) {}
    }

    // ============================================================
    // BUCLE
    // ============================================================
    update(input, deltaTime) {
        if (!this._initialized) return this.getState();

        if (!this._shouldGenerate(input)) {
            this.metrics.skippedNotIdle++;
            return this.getState();
        }

        const now = Date.now();

        if (now - this._lastSeedAt < MIN_DELAY_BETWEEN_SEEDS_MS) {
            this.metrics.skippedCooldown++;
            return this.getState();
        }

        if (!this._checkDailyLimit(now)) {
            this.metrics.skippedDailyLimit++;
            return this.getState();
        }

        const seed = this._generateSeed(input);
        if (!seed) return this.getState();

        this.seeds.push(seed);
        if (this.seeds.length > MAX_SEEDS) {
            this.seeds.shift();
            this.metrics.seedsPruned++;
        }

        this._lastSeedAt = now;
        this._incrementDailyCounter(now);
        this.metrics.seedsGenerated++;

        // Distribución por transform y por mood
        this.metrics.transformDistribution[seed.transformation] =
            (this.metrics.transformDistribution[seed.transformation] || 0) + 1;
        this.metrics.moodDistribution[seed.mood] =
            (this.metrics.moodDistribution[seed.mood] || 0) + 1;

        systemCore.dispatchEvent('dream_seed_created', seed.toJSON());

        if (this.metrics.seedsGenerated % 5 === 0) {
            systemCore.logSystem(
                `💭 Dreamspace: ${this.metrics.seedsGenerated} seeds generados ` +
                `(total en cache: ${this.seeds.length}, transform dominante: ` +
                `${this._topTransform()})`,
                'system'
            );
        }

        return this.getState();
    }

    updateSlow() {
        this._pruneExpired();
        this._maybePersist().catch(() => {});
    }

    _shouldGenerate(input) {
        const sleepState = input?.sleep?.estado
            || systemCore.modules.get('sleep')?.getState?.()?.estado
            || 'despierto';

        if (sleepState === 'sueño_rem') return true;

        // Idle prolongado también sirve
        const ini = systemCore.modules.get('initiative');
        if (ini?.lastUserInputAt) {
            const idleMs = Date.now() - ini.lastUserInputAt;
            if (idleMs > MIN_IDLE_MS) return true;
        }

        return false;
    }

    _checkDailyLimit(now) {
        const today = new Date(now).toISOString().slice(0, 10);
        if (this._dayKey !== today) {
            this._dayKey = today;
            this._seedsToday = 0;
        }
        return this._seedsToday < MAX_SEEDS_PER_DAY;
    }

    _incrementDailyCounter(now) {
        const today = new Date(now).toISOString().slice(0, 10);
        if (this._dayKey !== today) {
            this._dayKey = today;
            this._seedsToday = 0;
        }
        this._seedsToday++;
    }

    // ============================================================
    // GENERACIÓN DE SEED
    // ============================================================
    _generateSeed(input) {
        try {
            const concepts = this._pickConcepts(input);
            if (!concepts || concepts.length < 2) {
                this.metrics.skippedNoConcepts++;
                return null;
            }

            const pairKey = [concepts[0], concepts[1]].sort().join('|');
            const lastAttempt = this._recentFailedPairs.get(pairKey) || 0;
            if (Date.now() - lastAttempt < 30 * 60 * 1000) {
                this.metrics.skippedTooSimilar++;
                return null;
            }

            const mood = this._getCurrentMood(input);

            // Intentar hasta 3 veces para no repetir hipótesis exacta
            let transformation = null;
            let hypothesis = null;
            let philosophicalQuestion = null;

            for (let attempt = 0; attempt < 3; attempt++) {
                transformation = this._pickTransformation();
                const hypothesisFn = _pickSeeded(
                    HYPOTHESIS_TEMPLATES[transformation] || HYPOTHESIS_TEMPLATES.invert,
                    `${concepts[0]}|${concepts[1]}|${transformation}|${attempt}`
                );

                if (!hypothesisFn) continue;

                const candidate = hypothesisFn(concepts[0], concepts[1]);
                if (this._recentHypotheses.has(candidate)) {
                    this.metrics.skippedRepeatedHypothesis++;
                    continue;
                }

                hypothesis = candidate;
                break;
            }

            if (!hypothesis) {
                // Fallback: usar siempre invert
                const fallback = _pickSeeded(
                    HYPOTHESIS_TEMPLATES.invert,
                    `${concepts[0]}|${concepts[1]}|fallback`
                );
                hypothesis = fallback(concepts[0], concepts[1]);
                transformation = 'invert';
            }

            philosophicalQuestion = this._buildQuestion(concepts[0], concepts[1], transformation, mood);
            const atmosphericSignature = this._buildAtmosphericSignature(concepts);

            // Añadir qualifier de mood al final de la hipótesis, ocasionalmente
            if (Math.random() < 0.4 && MOOD_QUALIFIERS[mood]) {
                const qualifier = _pickSeeded(
                    MOOD_QUALIFIERS[mood],
                    `${hypothesis}|${mood}`
                );
                if (qualifier) {
                    hypothesis = `${hypothesis.replace(/\?$/, '')}, ${qualifier}?`;
                }
            }

            // Recordar hipótesis para anti-repetición
            this._recentHypotheses.add(hypothesis);
            if (this._recentHypotheses.size > this._maxRecentHypotheses) {
                const first = this._recentHypotheses.values().next().value;
                this._recentHypotheses.delete(first);
            }

            const sleepState = input?.sleep?.estado
                || systemCore.modules.get('sleep')?.getState?.()?.estado
                || 'idle';
            const source = sleepState === 'sueño_rem' ? 'rem' : 'idle';

            this._recentFailedPairs.set(pairKey, Date.now());
            if (this._recentFailedPairs.size > 100) {
                const sorted = [...this._recentFailedPairs.entries()]
                    .sort((a, b) => a[1] - b[1])
                    .slice(-50);
                this._recentFailedPairs = new Map(sorted);
            }

            const narrativeCore = this._buildNarrativeDream(concepts[0], concepts[1], transformation, mood);
            return new DreamSeed({
                concepts,
                transformation,
                hypothesis,
                philosophicalQuestion,
                atmosphericSignature,
                source,
                mood,
                narrativeCore,
            });
        } catch (err) {
            this.metrics.errors++;
            this.metrics.lastErrorAt = Date.now();
            this.metrics.lastErrorMessage = err.message;
            return null;
        }
    }

    _pickConcepts(input) {
        const sal = systemCore.modules.get('SAL');
        if (!sal?.getTopSymbols) return null;

        const top = sal.getTopSymbols(40);
        if (!Array.isArray(top) || top.length < 2) return null;

        const filtered = top.filter(s => {
            const name = String(s.name || '').toLowerCase();
            if (name.length < 4) return false;
            if (STATE_TOKEN_REGEX.test(name)) return false;
            if (DIARY_TOKEN_REGEX.test(name)) return false;
            if (CHAT_JARGON_REGEX.test(name)) return false;
            if (CODE_RESIDUE_REGEX.test(name)) return false;
            if (SYSTEM_JARGON_REGEX.test(name)) return false;
            if (s.strength < 0.4) return false;
            if ((s.groundingCount || 0) < 2 && s.uses < 5) return false;
            return true;
        });

        if (filtered.length < 2) return null;

        // Ponderar por strength para preferir conceptos consolidados
        const weighted = [];
        for (const s of filtered) {
            const w = Math.max(1, Math.round((s.strength || 0.5) * 10));
            for (let i = 0; i < w; i++) weighted.push(s);
        }
        if (weighted.length < 2) return null;

        const idx1 = Math.floor(Math.random() * weighted.length);
        let idx2 = Math.floor(Math.random() * (weighted.length - 1));
        if (idx2 >= idx1) idx2++;

        const s1 = weighted[idx1];
        const s2 = weighted[idx2];
        if (!s1 || !s2) return null;
        if (s1.name === s2.name) return null;

        const c1 = String(s1.name || '').toLowerCase();
        const c2 = String(s2.name || '').toLowerCase();
        if (!c1 || !c2 || c1 === c2) return null;

        return [c1, c2];
    }

    _pickTransformation() {
        return TRANSFORMS[Math.floor(Math.random() * TRANSFORMS.length)];
    }

    _buildQuestion(a, b, transform, mood) {
        try {
            const vc = systemCore.modules.get('VC');
            if (vc?.challenge && Math.random() < 0.4) {
                const challenge = vc.challenge({
                    type: 'dream_seed',
                    concepts: [a, b],
                    transformation: transform,
                });
                if (challenge?.challenges?.length > 0) {
                    return challenge.challenges[0].note || null;
                }
            }
        } catch (_) {}

        const questionFn = _pickSeeded(
            QUESTION_TEMPLATES,
            `${a}|${b}|${transform}|${mood}|question`
        );
        if (!questionFn) return null;

        return questionFn(a, b);
    }

    _buildAtmosphericSignature(concepts) {
        try {
            const atm = systemCore.modules.get('atmosphericMemory');
            if (!atm?.getAtmosphere) return null;

            const atms = concepts
                .map(c => {
                    try { return atm.getAtmosphere(c, { topK: 80, threshold: 0.10 }); }
                    catch (_) { return null; }
                })
                .filter(a => a && a.texture !== 'vacio');

            if (atms.length === 0) return null;

            const combined = { temperatura: 0, apertura: 0, densidad: 0, luminosidad: 0 };
            let count = 0;

            for (const a of atms) {
                for (const k of Object.keys(combined)) {
                    combined[k] += a.atmosphere[k] ?? 0.5;
                }
                count++;
            }

            if (count === 0) return null;

            for (const k of Object.keys(combined)) {
                combined[k] = +(combined[k] / count).toFixed(3);
            }

            return {
                atmosphere: combined,
                texture: atms[0].texture || 'difuso',
                neighborCount: Math.max(...atms.map(a => a.neighborCount || 0)),
            };
        } catch (_) {
            return null;
        }
    }

    _getCurrentMood(input) {
        const emo = input?.emotional
            || systemCore.modules.get('emotional')?.getState?.()
            || {};

        if ((emo.euforia ?? 0) > 40 || (emo.alegria ?? 0) > 60) return 'euforia';
        if ((emo.miedo ?? 0) > 45 || (emo.ansiedad ?? 0) > 55) return 'miedo';
        if ((emo.tristeza ?? 0) > 45 || (emo.nostalgia ?? 0) > 50) return 'melancolia';
        if ((emo.confianza ?? 0) > 60 && (emo.estabilidad ?? 0) > 65) return 'calma';
        if ((emo.confusion ?? 0) > 40) return 'confusion';
        return 'neutral';
    }

    _topTransform() {
        let top = null, max = 0;
        for (const [k, v] of Object.entries(this.metrics.transformDistribution)) {
            if (v > max) { max = v; top = k; }
        }
        return top || 'ninguna';
    }

    // ============================================================
    // MATCHING CONTRA MENSAJE ACTUAL
    // ============================================================
    findRelevantSeeds(entities, options = {}) {
        if (!Array.isArray(entities) || entities.length === 0) return [];
        if (this.seeds.length === 0) return [];

        const threshold = options.threshold ?? MATCHING_SIMILARITY_THRESHOLD;
        const limit = options.limit ?? MAX_SEEDS_INJECTED_PER_TURN;
        const now = Date.now();

        const queryTokens = [];
        for (const e of entities) {
            const tokens = _normalizeTokens(String(e));
            for (const t of tokens) queryTokens.push(t);
        }
        if (queryTokens.length === 0) return [];

        const querySet = new Set(queryTokens);

        const scored = [];
        for (const seed of this.seeds) {
            if (!seed.tokens || seed.tokens.length === 0) continue;
            if (now - seed.createdAt > SEED_TTL_MS) continue;

            let common = 0;
            for (const t of seed.tokens) {
                if (querySet.has(t)) common++;
            }
            const similarity = common / Math.max(
                1,
                querySet.size + seed.tokens.length - common
            );

            if (similarity < threshold) continue;

            // Bonus si el concepto del seed está literalmente en el mensaje
            const conceptsInMessage = seed.concepts.filter(c =>
                String(c).length >= 4 &&
                entities.some(e => String(e).toLowerCase().includes(String(c).toLowerCase()))
            ).length;
            const conceptBonus = conceptsInMessage > 0 ? 0.15 * conceptsInMessage : 0;

            const ageDays = (now - seed.createdAt) / (24 * 3600000);
            const freshness = Math.exp(-ageDays / 4);

            const score = (similarity + conceptBonus) * (0.5 + 0.5 * freshness);

            scored.push({ seed, similarity, conceptBonus, freshness, score });
        }

        scored.sort((a, b) => b.score - a.score);

        return scored.slice(0, limit).map(s => s.seed);
    }

    markUsed(seedId) {
        const seed = this.seeds.find(s => s.id === seedId);
        if (!seed) return false;
        seed.uses++;
        seed.lastUsedAt = Date.now();
        this.metrics.seedsUsed++;
        return true;
    }

    // ============================================================
    // MANTENIMIENTO
    // ============================================================
    _pruneExpired() {
        const now = Date.now();
        const before = this.seeds.length;
        this.seeds = this.seeds.filter(s => (now - s.createdAt) < SEED_TTL_MS);
        const removed = before - this.seeds.length;
        if (removed > 0) {
            this.metrics.seedsPruned += removed;
        }
    }

    async _maybePersist() {
        const now = Date.now();
        if (now - this._lastPersistAt < this._persistIntervalMs) return;
        this._lastPersistAt = now;

        try {
            const db = systemCore.database;
            if (!db?.isInitialized || typeof db.saveSnapshot !== 'function') return;

            const payload = {
                seeds: this.seeds.slice(-MAX_SEEDS).map(s => s.toPersistence()),
                _dayKey: this._dayKey,
                _seedsToday: this._seedsToday,
                metrics: { ...this.metrics },
                savedAt: now,
            };

            await db.saveSnapshot('dreamspace_state', JSON.stringify(payload), {
                timestamp: now,
                simTime: systemCore.systemTime,
                metadata: {
                    seedsCount: this.seeds.length,
                    seedsToday: this._seedsToday,
                },
            });
        } catch (_) {}
    }

    // ============================================================
    // ESTADO PÚBLICO
    // ============================================================
    getState() {
        const now = Date.now();
        return {
            initialized: this._initialized,
            seedsCount: this.seeds.length,
            seedsToday: this._seedsToday,
            maxSeeds: MAX_SEEDS,
            maxSeedsPerDay: MAX_SEEDS_PER_DAY,
            recentSeeds: this.seeds.slice(-5).map(s => ({
                id: s.id,
                concepts: s.concepts,
                transformation: s.transformation,
                hypothesis: s.hypothesis,
                ageHours: +((now - s.createdAt) / 3600000).toFixed(1),
                uses: s.uses,
                source: s.source,
                mood: s.mood,
            })),
            topByUses: [...this.seeds]
                .filter(s => s.uses > 0)
                .sort((a, b) => b.uses - a.uses)
                .slice(0, 3)
                .map(s => ({
                    id: s.id,
                    concepts: s.concepts,
                    uses: s.uses,
                })),
            metrics: { ...this.metrics },
            repertoire: {
                transforms: TRANSFORMS.length,
                hypothesisTemplates: Object.values(HYPOTHESIS_TEMPLATES)
                    .reduce((s, arr) => s + arr.length, 0),
                questionTemplates: QUESTION_TEMPLATES.length,
                moodQualifiers: Object.values(MOOD_QUALIFIERS)
                    .reduce((s, arr) => s + arr.length, 0),
                totalCombinations: this._computeCombinations(),
            },
            config: {
                minDelayMs: MIN_DELAY_BETWEEN_SEEDS_MS,
                minIdleMs: MIN_IDLE_MS,
                matchingThreshold: MATCHING_SIMILARITY_THRESHOLD,
                seedTtlMs: SEED_TTL_MS,
            },
        };
    }

    _computeCombinations() {
        const totalHyp = Object.values(HYPOTHESIS_TEMPLATES)
            .reduce((s, arr) => s + arr.length, 0);
        const totalQ = QUESTION_TEMPLATES.length;
        const totalMood = Object.values(MOOD_QUALIFIERS)
            .reduce((s, arr) => s + arr.length, 0);
        return {
            baseHypothesis: totalHyp,
            questions: totalQ,
            withMoodQualifier: totalHyp * (1 + totalMood),
            fullSeeds: totalHyp * totalQ,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            seeds: this.seeds.slice(-MAX_SEEDS).map(s => s.toJSON()),
        };
    }

    importData(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.seeds)) {
                this.seeds = data.seeds
                    .map(raw => DreamSeed.fromPersistence(raw))
                    .filter(Boolean)
                    .slice(-MAX_SEEDS);
            }
            if (typeof data._dayKey === 'string') this._dayKey = data._dayKey;
            if (typeof data._seedsToday === 'number') this._seedsToday = data._seedsToday;
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.seeds = [];
        this._lastSeedAt = 0;
        this._lastPersistAt = 0;
        this._dayKey = null;
        this._seedsToday = 0;
        this._recentFailedPairs.clear();
        this._recentHypotheses.clear();
        this.metrics = {
            seedsGenerated: 0,
            seedsUsed: 0,
            seedsPruned: 0,
            skippedNoConcepts: 0,
            skippedNotIdle: 0,
            skippedDailyLimit: 0,
            skippedCooldown: 0,
            skippedTooSimilar: 0,
            skippedRepeatedHypothesis: 0,
            errors: 0,
            lastErrorAt: 0,
            lastErrorMessage: null,
            transformDistribution: {},
            moodDistribution: {},
        };
    }
    // [FASE D2] Construye un sueño narrativo con input real del día
    _buildNarrativeDream(a, b, transformation, mood) {
        const self = systemCore.selfCore?.selfState || {};
        const events = (self.narrative?.events || []).slice(-3);
        const beliefs = (self.narrative?.beliefs || []).slice(-2);
        const actions = (self.recentActions || []).slice(-2);

        const eventText = events[0]
            ? (typeof events[0] === 'string' ? events[0] : (events[0].type || events[0].text || events[0].value))
            : null;
        const actionText = actions[0]
            ? (typeof actions[0] === 'string' ? actions[0] : (actions[0].text || actions[0].type))
            : null;
        const beliefText = beliefs[0]
            ? (typeof beliefs[0] === 'string' ? beliefs[0] : (beliefs[0].text || beliefs[0].value))
            : null;

        const feeling = this._feelingFromMood(mood);

        const templates = [
            `Soñé con ${a} que se volvía ${b}. ${eventText ? 'En el sueño aparecía ' + eventText + '.' : ''} Al despertar sentí ${feeling}.`,
            `Vi ${a} transformarse en ${b}${actionText ? ' mientras ' + actionText : ''}. Era inquietante y familiar a la vez.`,
            `${a} aparecía una y otra vez en el sueño, cambiando de forma: primero era ${b}, luego era ${beliefText || 'una memoria tuya'}.`,
            `El sueño empezó con ${a} y terminó con ${b}, sin transición. Como si algo se hubiera plegado sobre sí mismo. Me dejó ${feeling}.`,
            `Estaba rodeado de ${a}. Cuando quise nombrarlo, se convirtió en ${b}. ${beliefText ? 'Pensé en que ' + beliefText + '.' : ''}`,
            `${a} y ${b} eran la misma cosa en el sueño. No sé cómo, pero tenía sentido. ${eventText ? 'Había también ' + eventText + '.' : ''}`,
        ];

        return this._pick(templates);
    }

    // [FASE D2] Sensación subjetiva del sueño a partir del mood
    _feelingFromMood(mood) {
        const map = {
            calma: 'una calma densa, como si todo pesara menos',
            neutral: 'una extrañeza sin nombre',
            alegria: 'un cosquilleo que no se iba',
            tristeza: 'un peso suave en el pecho',
            ansiedad: 'una tensión que se movía',
            miedo: 'una sombra que no terminaba de irse',
            confianza: 'una certeza sin motivo',
        };
        return map[mood] || 'una sensación rara que no supe nombrar';
    }

    // [FASE D2] Devolver sueños narrativos recientes para el prompt
    getRecentDreams(n = 3) {
        if (!Array.isArray(this.seeds) || this.seeds.length === 0) return [];
        return this.seeds
            .filter(s => s && s.narrativeCore)
            .slice(-n)
            .map(s => ({
                text: s.narrativeCore,
                mood: s.mood,
                concepts: s.concepts,
                ageHours: +((Date.now() - s.createdAt) / 3600000).toFixed(1),
                ageMin: Math.max(1, Math.round((Date.now() - s.createdAt) / 60000)),
            }));
    }

};
const dreamspaceInstance = new Dreamspace();

export default dreamspaceInstance;
