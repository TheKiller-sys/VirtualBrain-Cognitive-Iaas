"""Ejemplo 1: chat básico con memoria."""
import os
from cerebro import Cerebro

brain = Cerebro(
    api_key=os.environ["CEREBRO_API_KEY"],
    base_url=os.environ.get("CEREBRO_BASE_URL", "http://localhost:3000"),
)

r = brain.chat.send("Hola, ¿quién eres?")
print("reply:", r.get("reply"))
print("sessionId:", r.get("sessionId"))

brain.memory.store(
    "El usuario se llama Josué y prefiere español",
    kind="semantic",
    importance=0.9,
)

found = brain.memory.search("cómo se llama el usuario")
print("memorias:", [m["content"] for m in found["items"]])
