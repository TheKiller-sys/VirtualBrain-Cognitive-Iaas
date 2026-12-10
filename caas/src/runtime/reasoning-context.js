// caas/src/runtime/reasoning-context.js
// Razonamiento deliberativo. Solo se ejecuta si el intent lo justifica:
// razonar siempre cuadruplica la latencia y el coste.
import { logger } from '../utils/logger.js';

const REASONING_INTENTS = new Set([
  'reasoning',
  'planning',
  'analysis',
  'problem_solving',
  'comparison',
  'causal',
  'debug',
  'math',
]);

// Sin \b: en JS no matchea tras vocal acentuada. Lookahead negativo en su lugar.
const TRIGGER_PATTERNS = [
  /(?:^|[\s¿¡])por ?qu[eé](?![a-záéíóúñ])/i,
  /(?:^|[\s¿¡])c[oó]mo(?![a-záéíóúñ]).*\b(funciona|resolver|calcular)\b/i,
  /(?:^|[\s¿¡])paso a paso(?![a-záéíóúñ])/i,
  /(?:^|[\s¿¡])compara(r)?(?![a-záéíóúñ])/i,
  /(?:^|[\s¿¡])analiza(?![a-záéíóúñ])/i,
  /(?:^|[\s¿¡])plan(ifica|ear)(?![a-záéíóúñ])/i,
  /(?:^|[\s¿¡])cu[aá]l es la causa(?![a-záéíóúñ])/i,
];

export function shouldReason(intent, message) {
  if (intent && REASONING_INTENTS.has(intent)) return true;
  if (typeof message !== 'string') return false;
  // Los patrones interrogativos se evalúan SIEMPRE, no solo en mensajes largos:
  // "¿por qué se cae el servidor?" son 30 chars y merece deliberación.
  if (TRIGGER_PATTERNS.some((re) => re.test(message))) return true;
  // Mensajes largos sin patrón explícito también se razonan.
  return message.length > 120;
}

/**
 * Ejecuta el ReasoningCoordinator del cerebro del tenant.
 * Si el módulo no está disponible o falla, devuelve un resultado degradado:
 * el chat NUNCA se cae porque el razonador falle.
 */
export async function runReasoning(brain, { message, intent, sessionId }) {
  const coordinator = brain?.modules?.get('reasoningCoordinator');
  if (!coordinator) {
    return { ran: false, reason: 'reasoning_module_unavailable', text: '' };
  }

  const started = Date.now();
  try {
    const fn =
      coordinator.reason ||
      coordinator.deliberate ||
      coordinator.run ||
      coordinator.process;
    if (typeof fn !== 'function') {
      return { ran: false, reason: 'no_entrypoint', text: '' };
    }

    const result = await fn.call(coordinator, {
      input: message,
      intent,
      sessionId,
      context: { tenantId: brain.tenantId },
    });

    const text =
      typeof result === 'string'
        ? result
        : result?.conclusion || result?.summary || result?.text || '';

    return {
      ran: true,
      ms: Date.now() - started,
      text: text ? `Razonamiento previo:\n${text}` : '',
      raw: result,
    };
  } catch (err) {
    logger.warn({ err, tenantId: brain.tenantId }, 'reasoning-context: falló, se continúa sin razonar');
    return { ran: false, reason: 'error', error: err.message, text: '' };
  }
}
