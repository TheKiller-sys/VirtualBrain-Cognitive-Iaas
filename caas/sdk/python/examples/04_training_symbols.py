"""Ejemplo 4: entrenamiento de lenguaje + símbolos.

OJO: SAL necesita 3 observaciones previas para proponer un símbolo
(minOccurrencesForSymbol=3 en src/config/reasoning-tuning.js).
"""
import os
from cerebro import Cerebro

brain = Cerebro(
    api_key=os.environ["CEREBRO_API_KEY"],
    base_url=os.environ.get("CEREBRO_BASE_URL", "http://localhost:3000"),
)

corpus = "\n".join(
    [
        "el gato duerme en el sofá",
        "el gato come pescado",
        "el gato duerme en la cama",
        "el perro duerme en el sofá",
    ]
)

print("training:", brain.training.corpus(corpus, format="lines"))
print("stats:", brain.language.stats())

for _ in range(3):
    brain.symbols.extract("el gato duerme en el sofá", domain="language", register=True)

print("símbolos:", brain.symbols.list())
print("reglas:", brain.rules.extract(source="sal"))
