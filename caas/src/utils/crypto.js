// caas/src/utils/crypto.js
// AES-256-GCM para cifrar API keys BYOK. Formato: iv(12) | tag(16) | ciphertext.
import crypto from 'node:crypto';
import { env } from '../config/env.js';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;

function masterKey() {
  return Buffer.from(env.BYOK_MASTER_KEY, 'hex');
}

/**
 * Cifra un texto plano. Devuelve base64 de iv|tag|ciphertext.
 */
export function encrypt(plaintext) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('encrypt: plaintext inválido');
  }
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALGO, masterKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

/**
 * Descifra un payload producido por encrypt().
 */
export function decrypt(payload) {
  if (typeof payload !== 'string' || payload.length === 0) {
    throw new Error('decrypt: payload inválido');
  }
  const buf = Buffer.from(payload, 'base64');
  if (buf.length < IV_LEN + 16) throw new Error('decrypt: payload corrupto');
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + 16);
  const ciphertext = buf.subarray(IV_LEN + 16);
  const decipher = crypto.createDecipheriv(ALGO, masterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Hash SHA-256 (hex) para almacenar API keys sin guardarlas en claro.
 */
export function hashApiKey(apiKey) {
  return crypto.createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

/**
 * Genera una API key con prefijo reconocible.
 */
export function generateApiKey(prefix = 'cbk') {
  const raw = crypto.randomBytes(32).toString('base64url');
  return `${prefix}_${raw}`;
}

export function keyPrefix(apiKey) {
  return apiKey.slice(0, 12);
}

export function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
