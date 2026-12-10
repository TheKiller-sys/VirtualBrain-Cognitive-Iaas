"""Ejemplo 2: streaming SSE."""
import os
from cerebro import Cerebro

brain = Cerebro(
    api_key=os.environ["CEREBRO_API_KEY"],
    base_url=os.environ.get("CEREBRO_BASE_URL", "http://localhost:3000"),
)

for ev in brain.chat.stream("Explícame qué es un grafo causal"):
    if ev["event"] == "start":
        print("[start]", ev["data"].get("ts"))
    elif ev["event"] == "message":
        print("[reply]", ev["data"].get("reply"))
    elif ev["event"] == "done":
        print("[done]", ev["data"].get("sessionId"))
        break
    elif ev["event"] == "error":
        print("[error]", ev["data"].get("code"), ev["data"].get("message"))
