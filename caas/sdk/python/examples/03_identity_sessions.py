"""Ejemplo 3: identidad + sesiones."""
import os
from cerebro import Cerebro

brain = Cerebro(
    api_key=os.environ["CEREBRO_API_KEY"],
    base_url=os.environ.get("CEREBRO_BASE_URL", "http://localhost:3000"),
)

brain.identity.update(
    name="Aether",
    persona="Ingeniero directo, sin adulación, honesto sobre limitaciones.",
    values=["honestidad", "precisión", "autonomía"],
    traits={"verbosity": 0.4, "formality": 0.6},
)
print("identidad:", brain.identity.get())

s = brain.sessions.create(title="Prueba de sesión")
sid = s["session"]["id"]
print("sesión:", sid)

brain.chat.send("Recuerda que hoy es martes", session_id=sid)
msgs = brain.sessions.messages(sid)
print("historial:", len(msgs["messages"]), "mensajes")

brain.sessions.close(sid)
