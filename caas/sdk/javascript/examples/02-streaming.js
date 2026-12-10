// Ejemplo 2: streaming SSE.
import { Cerebro } from '../src/index.js';

const brain = new Cerebro({
  apiKey: process.env.CEREBRO_API_KEY,
  baseUrl: process.env.CEREBRO_BASE_URL || 'http://localhost:3000',
});

for await (const ev of brain.chat.stream('Explícame qué es un grafo causal')) {
  switch (ev.event) {
    case 'start':
      console.log('[start]', ev.data.ts);
      break;
    case 'message':
      console.log('[reply]', ev.data.reply);
      break;
    case 'done':
      console.log('[done]', ev.data.sessionId);
      break;
    case 'error':
      console.error('[error]', ev.data.code, ev.data.message);
      break;
  }
}
