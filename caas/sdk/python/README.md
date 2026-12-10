# cerebro-sdk (Python)

SDK oficial de Python para **Cerebro CaaS**. Sin dependencias externas: solo stdlib.

## Instalación

```bash
pip install cerebro-sdk
```

## Quickstart

```python
from cerebro import Cerebro

brain = Cerebro(api_key="cbk_...", base_url="http://localhost:3000")

# Chat (texto libre, va al LLM del tenant vía BYOK)
r = brain.chat.send("¿Qué recuerdas de mí?")
print(r["reply"], r["sessionId"])

# Memoria
brain.memory.store("El usuario prefiere respuestas cortas", kind="semantic")
print(brain.memory.search("preferencias"))

# Identidad
brain.identity.update(name="Aether", values=["honestidad", "precisión"])
print(brain.identity.get())
```

## Registro

```python
from cerebro import Cerebro

acct = Cerebro.register("yo@ejemplo.com", "password123", base_url="http://localhost:3000")
api_key = acct["apiKey"]  # guárdala: no se vuelve a mostrar
brain = Cerebro(api_key=api_key, base_url="http://localhost:3000")
```

## Contratos reales (no inventados)

| Método | Qué hace | Nota |
|---|---|---|
| `chat.send(msg)` | Texto libre vía LLM BYOK | Requiere BYOK configurado |
| `chat.stream(msg)` | SSE: `start`, `message`, `done`, `error` | Igual que `send` con streaming |
| `language.generate(intent, concept)` | Construcción gramatical aprendida | **NO es un LLM**. Devuelve `text=None` si el cerebro no ha aprendido |
| `symbols.extract(text, register=False)` | Candidatos desde SAL | Necesita **3 observaciones previas** para proponer símbolos |
| `rules.extract(source='sal'\|'miner'\|'analyze')` | Aristas causales | `sal` = desde símbolos, `miner` = desde observaciones, `analyze` = desde texto |
| `training.corpus(text)` | Entrena el LanguageSystem | Llama `understand()` por línea |
| `tools.execute(tool, args)` | ToolDispatcher | Usa `tryDispatch(text, analysis, ctx)` |

## Errores

```python
from cerebro import Cerebro, CerebroError

try:
    brain.chat.send("hola")
except CerebroError as e:
    print(e.status, e.code, e.request_id)
    if e.retryable:
        ...  # 429 o 5xx
```

## Streaming

```python
for ev in brain.chat.stream("Cuéntame algo"):
    if ev["event"] == "message":
        print(ev["data"]["reply"])
    elif ev["event"] == "done":
        break
```

## Sub-clientes

`chat`, `sessions`, `memory`, `identity`, `language`, `symbols`, `rules`,
`training`, `tools`, `autonomy`, `byok`, `admin`, `auth`.

## Licencia

MIT
