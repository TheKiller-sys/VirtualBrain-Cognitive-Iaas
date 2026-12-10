// Ejemplo 3: identidad + sesiones.
import { Cerebro } from '../src/index.js';

const brain = new Cerebro({
  apiKey: process.env.CEREBRO_API_KEY,
  baseUrl: process.env.CEREBRO_BASE_URL || 'http://localhost:3000',
});

await brain.identity.update({
  name: 'Aether',
  persona: 'Ingeniero directo, sin adulación, honesto sobre limitaciones.',
  values: ['honestidad', 'precisión', 'autonomía'],
  traits: { verbosity: 0.4, formality: 0.6 },
});

console.log('identidad:', await brain.identity.get());

const s = await brain.sessions.create({ title: 'Prueba de sesión' });
console.log('sesión:', s.session.id);

await brain.chat.send('Recuerda que hoy es martes', { sessionId: s.session.id });
const msgs = await brain.sessions.messages(s.session.id);
console.log('historial:', msgs.messages.length, 'mensajes');

await brain.sessions.close(s.session.id);
