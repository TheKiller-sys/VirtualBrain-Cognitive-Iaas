# @cerebro/sdk (JavaScript)

SDK oficial de JavaScript/Node para **Cerebro CaaS**. Sin dependencias: usa `fetch` nativo (Node 18+).

## Instalación

```bash
npm install @cerebro/sdk
```

## Quickstart

```js
import { Cerebro } from '@cerebro/sdk';

const brain = new Cerebro({ apiKey: 'cbk_...', baseUrl: 'http://localhost:3000' });

const r = await brain.chat.send('¿Qué recuerdas de mí?');
console.log(r.reply, r.sessionId);

await brain.memory.store('El usuario prefiere respuestas cortas', { kind: 'semantic' });
console.log(await brain.memory.search('preferencias'));

await brain.identity.update({ name: 'Aether', values: ['honestidad', 'precisión'] });
console.log(await brain.identity.get());
```

## Registro

```js
import { Cerebro } from '@cerebro/sdk';

const acct = await Cerebro.register('yo@ejemplo.com', 'password123', {
  baseUrl: 'http://localhost:3000',
});
const brain = new Cerebro({ apiKey: acct.apiKey, baseUrl: 'http://localhost:3000' });
```

## Contratos reales (no inventados)

| Método | Qué hace | Nota |
|---|---|---|
| `chat.send(msg)` | Texto libre vía LLM BYOK | Requiere BYOK configurado |
| `chat.stream(msg)` | AsyncIterator SSE: `start`, `message`, `done`, `error` | Igual que `send` con streaming |
| `language.generate(intent, {concept})` | Construcción gramatical aprendida | **NO es un LLM**. Devuelve `text: null` si el cerebro no ha aprendido |
| `symbols.extract(text, {register:false})` | Candidatos desde SAL | Necesita **3 observaciones previas** |
| `rules.extract({source:'sal'\|'miner'\|'analyze'})` | Aristas causales | `sal` = desde símbolos, `miner` = desde observaciones, `analyze` = desde texto |
| `training.corpus(text)` | Entrena el LanguageSystem | Llama `understand()` por línea |
| `tools.execute(tool, args)` | ToolDispatcher | Usa `tryDispatch(text, analysis, ctx)` |

## Errores

```js
import { Cerebro, CerebroError } from '@cerebro/sdk';

try {
  await brain.chat.send('hola');
} catch (e) {
  if (e instanceof CerebroError) {
    console.log(e.status, e.code, e.requestId, e.retryable);
  }
}
```

## Streaming

```js
for await (const ev of brain.chat.stream('Cuéntame algo')) {
  if (ev.event === 'message') console.log(ev.data.reply);
  if (ev.event === 'done') break;
}
```

## Sub-clientes

`chat`, `sessions`, `memory`, `identity`, `language`, `symbols`, `rules`,
`training`, `tools`, `autonomy`, `byok`, `admin`, `auth`.

## Licencia

MIT
