"""Ejemplo 5: BYOK + admin + manejo de errores."""
import os
from cerebro import Cerebro, CerebroError

brain = Cerebro(
    api_key=os.environ["CEREBRO_API_KEY"],
    base_url=os.environ.get("CEREBRO_BASE_URL", "http://localhost:3000"),
)

try:
    saved = brain.byok.save("openai", os.environ["OPENAI_API_KEY"], label="producción")
    print("key guardada:", saved["key"]["id"], saved["key"]["key_prefix"])

    keys = brain.byok.list()
    print("keys:", [(k["id"], k["provider"]) for k in keys["keys"]])
except CerebroError as e:
    print("BYOK falló:", e.code, e.message)

print("quota:", brain.admin.quota())
print("usage:", brain.admin.usage(days=7))
print("health:", brain.admin.health())

try:
    for _ in range(100):
        brain.chat.send("ping")
except CerebroError as e:
    print(f"error {e.status} {e.code} (retryable={e.retryable})")
