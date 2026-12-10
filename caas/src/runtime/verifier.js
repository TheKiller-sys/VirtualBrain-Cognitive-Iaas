// caas/src/runtime/verifier.js
// Verificación de la respuesta. Reglas deterministas y baratas:
// no llamamos a otro LLM para verificar (coste x2 y latencia x2).
import { logger } from '../utils/logger.js';

const LEAK_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/, // OpenAI-style key
  /Bearer\s+[A-Za-z0-9._-]{20,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/**
 * @returns {{ok:boolean, issues:string[], text:string}}
 */
export function verifyResponse(text, { userMessage = '', identity = null } = {}) {
  const issues = [];
  let out = typeof text === 'string' ? text : '';

  if (!out.trim()) issues.push('respuesta vacía');

  for (const re of LEAK_PATTERNS) {
    if (re.test(out)) {
      issues.push('posible fuga de credencial');
      out = out.replace(re, '[REDACTED]');
    }
  }

  // El modelo no debe atribuirse una identidad distinta a la configurada.
  const name = identity?.name;
  if (name) {
    const claimsOther = /\b(soy|me llamo)\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)/i.exec(out);
    if (claimsOther && claimsOther[2].toLowerCase() !== name.toLowerCase()) {
      issues.push(`identidad inconsistente: dice llamarse ${claimsOther[2]}`);
    }
  }

  // Truncado defensivo: una respuesta de 40K chars rompe el dashboard.
  const MAX = 12000;
  if (out.length > MAX) {
    out = `${out.slice(0, MAX)}\n[respuesta truncada]`;
    issues.push('respuesta truncada');
  }

  if (issues.length) logger.debug({ issues }, 'verifier: incidencias detectadas');
  return { ok: issues.length === 0, issues, text: out };
}
