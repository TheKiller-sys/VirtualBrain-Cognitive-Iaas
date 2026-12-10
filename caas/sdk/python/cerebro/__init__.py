"""
Cerebro CaaS — SDK oficial de Python.

Uso:
    from cerebro import Cerebro

    brain = Cerebro(api_key="cbk_...")
    r = brain.chat.send("Hola")
    print(r["reply"])
"""

from .client import Cerebro, CerebroError
from .version import __version__

__all__ = ["Cerebro", "CerebroError", "__version__"]
