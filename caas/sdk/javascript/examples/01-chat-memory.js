// Ejemplo 1: chat básico con memoria.
import { Cerebro } from '../src/index.js';

const brain = new Cerebro({
  apiKey: process.env.CEREBRO_API_KEY,
  baseUrl: process.env.CEREBRO_BASE_URL || 'http://localhost:3000',
});

const r = await brain.chat.send('Hola, ¿quién eres?');
console.log('reply:', r.reply);
console.log('sessionId:', r.sessionId);

await brain.memory.store('El usuario se llama Josué y prefiere español', {
  kind: 'semantic',
  importance: 0.9,
});

const found = await brain.memory.search('cómo se llama el usuario');
console.log('memorias:', found.items.map((m) => m.content));
