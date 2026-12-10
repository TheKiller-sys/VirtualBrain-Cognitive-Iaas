// Ejemplo 5: BYOK + admin + manejo de errores.
import { Cerebro, CerebroError } from '../src/index.js';

const brain = new Cerebro({
  apiKey: process.env.CEREBRO_API_KEY,
  baseUrl: process.env.CEREBRO_BASE_URL || 'http://localhost:3000',
});

// Guardar una key de LLM (se cifra con AES-256-GCM en el servidor)
try {
  const saved = await brain.byok.save('openai', process.env.OPENAI_API_KEY, {
    label: 'producción',
  });
  console.log('key guardada:', saved.key.id, saved.key.key_prefix);

  // La lista NUNCA devuelve la key en claro
  const keys = await brain.byok.list();
  console.log('keys:', keys.keys.map((k) => ({ id: k.id, provider: k.provider })));
} catch (e) {
  if (e instanceof CerebroError) console.error('BYOK falló:', e.code, e.message);
}

// Cuota y uso
console.log('quota:', await brain.admin.quota());
console.log('usage:', await brain.admin.usage({ days: 7 }));
console.log('health:', await brain.admin.health());

// Manejo de rate limit / cuota
try {
  for (let i = 0; i < 100; i++) await brain.chat.send('ping');
} catch (e) {
  if (e instanceof CerebroError) {
    console.log(`error ${e.status} ${e.code} (retryable=${e.retryable})`);
  }
}
