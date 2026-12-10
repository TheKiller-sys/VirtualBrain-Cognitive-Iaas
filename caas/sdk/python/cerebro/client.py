"""
Cliente base del SDK de Python para Cerebro CaaS.

Sin dependencias externas: solo stdlib (urllib, json, ssl).
Soporta retry exponencial, timeout, SSE y errores tipados.

Contrato real del backend (no inventado):
  - POST /v1/chat                -> {reply, sessionId, ...}   (texto libre vía LLM BYOK)
  - POST /v1/language/generate   -> {text, source, detail}    (intent+concept, NO prompt libre)
  - POST /v1/symbols/extract     -> {items, candidates, ...}  (necesita 3 observaciones previas)
  - POST /v1/rules/extract       -> {items, detail}           (source: sal|miner|analyze)
"""

from __future__ import annotations

import json
import random
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterator, List, Optional

from .version import __version__


class CerebroError(Exception):
    """Error tipado del SDK. Preserva status, code y requestId del backend."""

    def __init__(
        self,
        message: str,
        status: int = 0,
        code: str = "sdk_error",
        request_id: Optional[str] = None,
        details: Any = None,
    ):
        super().__init__(message)
        self.message = message
        self.status = status
        self.code = code
        self.request_id = request_id
        self.details = details

    def __repr__(self) -> str:
        return (
            f"CerebroError(status={self.status}, code={self.code!r}, "
            f"message={self.message!r})"
        )

    @property
    def retryable(self) -> bool:
        """True si reintentar tiene sentido (5xx o 429)."""
        return self.status == 429 or 500 <= self.status < 600


# ---------------------------------------------------------------------------
# Cliente base
# ---------------------------------------------------------------------------


class _BaseClient:
    """Base común: request HTTP, retry, SSE. Todos los sub-clientes heredan."""

    def __init__(
        self,
        api_key: str,
        base_url: str = "https://api.cerebro.dev",
        timeout: float = 45.0,
        max_retries: int = 3,
        verify_ssl: bool = True,
    ):
        if not api_key:
            raise CerebroError("api_key es obligatorio", code="invalid_config")
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.max_retries = max_retries
        self.verify_ssl = verify_ssl

    # -- HTTP ---------------------------------------------------------------

    def _build_request(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        query: Optional[Dict[str, Any]] = None,
        stream: bool = False,
    ) -> urllib.request.Request:
        url = f"{self.base_url}{path}"
        if query:
            clean = {k: v for k, v in query.items() if v is not None}
            if clean:
                url = f"{url}?{urllib.parse.urlencode(clean)}"

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "X-API-Key": self.api_key,
            "Accept": "text/event-stream" if stream else "application/json",
            "User-Agent": f"cerebro-python/{__version__}",
        }
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"

        return urllib.request.Request(url, data=data, headers=headers, method=method)

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        query: Optional[Dict[str, Any]] = None,
    ) -> Any:
        """Request con retry exponencial (429/5xx y errores de red)."""
        last_err: Optional[CerebroError] = None

        for attempt in range(self.max_retries + 1):
            req = self._build_request(method, path, body, query)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    raw = resp.read().decode("utf-8")
                    if not raw:
                        return {}
                    return json.loads(raw)
            except urllib.error.HTTPError as e:
                raw = e.read().decode("utf-8", errors="replace")
                try:
                    payload = json.loads(raw)
                except json.JSONDecodeError:
                    payload = {}

                err_obj = payload.get("error") or {}
                err = CerebroError(
                    message=err_obj.get("message") or f"HTTP {e.code}",
                    status=e.code,
                    code=err_obj.get("code") or "http_error",
                    request_id=err_obj.get("requestId"),
                    details=err_obj.get("details"),
                )
                last_err = err

                if not err.retryable or attempt >= self.max_retries:
                    raise err

                # Respeta Retry-After si viene, si no backoff exponencial.
                retry_after = e.headers.get("Retry-After")
                delay = float(retry_after) if retry_after else (2**attempt) * 0.5
                time.sleep(delay + random.uniform(0, 0.2))
            except urllib.error.URLError as e:
                last_err = CerebroError(
                    message=f"Error de red: {e.reason}",
                    status=0,
                    code="network_error",
                )
                if attempt >= self.max_retries:
                    raise last_err
                time.sleep((2**attempt) * 0.5 + random.uniform(0, 0.2))

        raise last_err or CerebroError("Fallo desconocido", code="unknown")

    def _stream(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
    ) -> Iterator[Dict[str, Any]]:
        """Itera eventos SSE. Cada yield es {'event': str, 'data': dict}."""
        req = self._build_request(method, path, body, stream=True)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                event_name = "message"
                for raw_line in resp:
                    line = raw_line.decode("utf-8").rstrip("\n").rstrip("\r")
                    if not line:
                        event_name = "message"
                        continue
                    if line.startswith("event:"):
                        event_name = line[6:].strip()
                    elif line.startswith("data:"):
                        payload = line[5:].strip()
                        try:
                            data = json.loads(payload)
                        except json.JSONDecodeError:
                            data = {"raw": payload}
                        yield {"event": event_name, "data": data}
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw)
            except json.JSONDecodeError:
                payload = {}
            err_obj = payload.get("error") or {}
            raise CerebroError(
                message=err_obj.get("message") or f"HTTP {e.code}",
                status=e.code,
                code=err_obj.get("code") or "http_error",
                request_id=err_obj.get("requestId"),
            )


# ---------------------------------------------------------------------------
# Sub-clientes
# ---------------------------------------------------------------------------


class ChatClient(_BaseClient):
    """Generación de texto libre (va al LLM del tenant vía BYOK)."""

    def send(
        self,
        message: str,
        session_id: Optional[str] = None,
        provider: Optional[str] = None,
        model: Optional[str] = None,
        label: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self._request(
            "POST",
            "/v1/chat",
            {
                "message": message,
                "sessionId": session_id,
                "provider": provider,
                "model": model,
                "label": label,
            },
        )

    def stream(
        self,
        message: str,
        session_id: Optional[str] = None,
        provider: Optional[str] = None,
        model: Optional[str] = None,
    ) -> Iterator[Dict[str, Any]]:
        """Itera eventos SSE: 'start', 'message', 'done', 'error'."""
        return self._stream(
            "POST",
            "/v1/chat",
            {
                "message": message,
                "sessionId": session_id,
                "provider": provider,
                "model": model,
                "stream": True,
            },
        )


class SessionsClient(_BaseClient):
    def list(self, limit: int = 50, include_closed: bool = False) -> Dict[str, Any]:
        return self._request(
            "GET",
            "/v1/sessions",
            query={"limit": limit, "includeClosed": "true" if include_closed else None},
        )

    def create(
        self, title: Optional[str] = None, metadata: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        return self._request("POST", "/v1/sessions", {"title": title, "metadata": metadata})

    def get(self, session_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/v1/sessions/{session_id}")

    def messages(self, session_id: str, limit: int = 40) -> Dict[str, Any]:
        return self._request(
            "GET", f"/v1/sessions/{session_id}/messages", query={"limit": limit}
        )

    def close(self, session_id: str) -> Dict[str, Any]:
        return self._request("POST", f"/v1/sessions/{session_id}/close")

    def delete(self, session_id: str) -> Dict[str, Any]:
        return self._request("DELETE", f"/v1/sessions/{session_id}")


class MemoryClient(_BaseClient):
    def store(
        self,
        content: str,
        kind: str = "episodic",
        importance: float = 0.5,
        session_id: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        return self._request(
            "POST",
            "/v1/memory",
            {
                "content": content,
                "kind": kind,
                "importance": importance,
                "sessionId": session_id,
                "metadata": metadata,
            },
        )

    def search(
        self, query: str, limit: int = 10, kind: Optional[str] = None
    ) -> Dict[str, Any]:
        return self._request(
            "GET", "/v1/memory/search", query={"q": query, "limit": limit, "kind": kind}
        )

    def stats(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/memory/stats")

    def delete(self, memory_id: str) -> Dict[str, Any]:
        return self._request("DELETE", f"/v1/memory/{memory_id}")


class IdentityClient(_BaseClient):
    def get(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/identity")

    def update(
        self,
        name: Optional[str] = None,
        persona: Optional[str] = None,
        values: Optional[List[str]] = None,
        traits: Optional[Dict[str, Any]] = None,
        style: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        return self._request(
            "PUT",
            "/v1/identity",
            {
                "name": name,
                "persona": persona,
                "values": values,
                "traits": traits,
                "style": style,
            },
        )


class LanguageClient(_BaseClient):
    """
    LanguageSystem NO es un LLM. `generate()` selecciona una construcción
    gramatical aprendida y la rellena. Si el cerebro no ha aprendido nada,
    devuelve text=None con source='insufficient_data'.

    Para texto libre usa chat.send().
    """

    def generate(
        self,
        intent: str,
        concept: Optional[str] = None,
        max_tokens: Optional[int] = None,
        temperature: Optional[float] = None,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return self._request(
            "POST",
            "/v1/language/generate",
            {
                "intent": intent,
                "concept": concept,
                "maxTokens": max_tokens,
                "temperature": temperature,
                "sessionId": session_id,
            },
        )

    def teach(
        self, text: str, weight: float = 1.0, source: str = "api"
    ) -> Dict[str, Any]:
        return self._request(
            "POST", "/v1/language/teach", {"text": text, "weight": weight, "source": source}
        )

    def vocabulary(self, limit: int = 100) -> Dict[str, Any]:
        return self._request("GET", "/v1/language/vocabulary", query={"limit": limit})

    def transitions(self, limit: int = 100) -> Dict[str, Any]:
        return self._request("GET", "/v1/language/transitions", query={"limit": limit})

    def stats(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/language/stats")


class SymbolsClient(_BaseClient):
    """
    La extracción necesita 3 observaciones previas para proponer candidatos
    (minOccurrencesForSymbol=3 en reasoning-tuning.js). Con register=False
    solo devuelve candidatos; con register=True los persiste.
    """

    def list(self, limit: int = 50, min_strength: float = 0.0) -> Dict[str, Any]:
        return self._request(
            "GET", "/v1/symbols", query={"limit": limit, "minStrength": min_strength}
        )

    def extract(
        self,
        text: str,
        max_symbols: int = 20,
        domain: str = "api_text",
        register: bool = False,
    ) -> Dict[str, Any]:
        return self._request(
            "POST",
            "/v1/symbols/extract",
            {
                "text": text,
                "maxSymbols": max_symbols,
                "domain": domain,
                "register": register,
            },
        )

    def get(self, symbol_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/v1/symbols/{symbol_id}")

    def reinforce(self, symbol_id: str, amount: float = 0.1) -> Dict[str, Any]:
        return self._request(
            "POST", f"/v1/symbols/{symbol_id}/reinforce", {"amount": amount}
        )


class RulesClient(_BaseClient):
    """
    NO existe extractRules(text). Las fuentes reales son:
      sal     -> cwm.extractRulesFromSAL()  (símbolos -> aristas)
      miner   -> cwm.runMiner()             (observaciones -> aristas)
      analyze -> cwm.analyze(text)          (texto -> aristas relevantes)
    """

    def list(self, limit: int = 50, min_confidence: float = 0.0) -> Dict[str, Any]:
        return self._request(
            "GET", "/v1/rules", query={"limit": limit, "minConfidence": min_confidence}
        )

    def extract(
        self, source: str = "sal", text: Optional[str] = None, max_rules: int = 50
    ) -> Dict[str, Any]:
        return self._request(
            "POST",
            "/v1/rules/extract",
            {"source": source, "text": text, "maxRules": max_rules},
        )

    def observe(
        self, variable: str, value: Any, context: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        return self._request(
            "POST", "/v1/rules/observe", {"variable": variable, "value": value, "context": context}
        )

    def evidence(self, rule_id: str) -> Dict[str, Any]:
        return self._request("GET", f"/v1/rules/{rule_id}/evidence")


class TrainingClient(_BaseClient):
    def corpus(
        self, corpus: str, format: str = "lines", weight: float = 1.0
    ) -> Dict[str, Any]:
        return self._request(
            "POST", "/v1/train/corpus", {"corpus": corpus, "format": format, "weight": weight}
        )

    def sequence(self, sequences: List[List[str]]) -> Dict[str, Any]:
        return self._request("POST", "/v1/train/sequence", {"sequences": sequences})

    def status(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/train/status")


class ToolsClient(_BaseClient):
    def list(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/tools")

    def execute(self, tool: str, args: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return self._request("POST", "/v1/tools/execute", {"tool": tool, "args": args or {}})


class AutonomyClient(_BaseClient):
    def state(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/autonomy")

    def trigger(
        self, session_id: Optional[str] = None, kind: str = "thought"
    ) -> Dict[str, Any]:
        return self._request(
            "POST", "/v1/autonomy/trigger", {"sessionId": session_id, "kind": kind}
        )

    def sessions(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/autonomy/sessions")


class BYOKClient(_BaseClient):
    def list(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/byok")

    def save(
        self, provider: str, api_key: str, label: Optional[str] = None
    ) -> Dict[str, Any]:
        return self._request(
            "POST", "/v1/byok", {"provider": provider, "apiKey": api_key, "label": label}
        )

    def delete(self, key_id: str) -> Dict[str, Any]:
        return self._request("DELETE", f"/v1/byok/{key_id}")

    def validate(self, key_id: str) -> Dict[str, Any]:
        return self._request("POST", f"/v1/byok/{key_id}/validate")


class AdminClient(_BaseClient):
    def quota(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/admin/quota")

    def usage(self, days: int = 7) -> Dict[str, Any]:
        return self._request("GET", "/v1/admin/usage", query={"days": days})

    def health(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/admin/health")

    def plans(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/admin/plans")

    def keys(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/admin/keys")


class AuthClient(_BaseClient):
    def me(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/auth/me")


# ---------------------------------------------------------------------------
# Cliente principal
# ---------------------------------------------------------------------------


class Cerebro:
    """
    Cliente principal. Todos los sub-clientes comparten la misma config.

    Ejemplo:
        brain = Cerebro(api_key="cbk_...", base_url="http://localhost:3000")
        r = brain.chat.send("Hola")
        brain.memory.store("El usuario prefiere respuestas cortas")
        print(brain.memory.search("preferencias"))
    """

    def __init__(
        self,
        api_key: str,
        base_url: str = "https://api.cerebro.dev",
        timeout: float = 45.0,
        max_retries: int = 3,
        verify_ssl: bool = True,
    ):
        cfg = dict(
            api_key=api_key,
            base_url=base_url,
            timeout=timeout,
            max_retries=max_retries,
            verify_ssl=verify_ssl,
        )
        self.chat = ChatClient(**cfg)
        self.sessions = SessionsClient(**cfg)
        self.memory = MemoryClient(**cfg)
        self.identity = IdentityClient(**cfg)
        self.language = LanguageClient(**cfg)
        self.symbols = SymbolsClient(**cfg)
        self.rules = RulesClient(**cfg)
        self.training = TrainingClient(**cfg)
        self.tools = ToolsClient(**cfg)
        self.autonomy = AutonomyClient(**cfg)
        self.byok = BYOKClient(**cfg)
        self.admin = AdminClient(**cfg)
        self.auth = AuthClient(**cfg)

    def __repr__(self) -> str:
        return f"Cerebro(base_url={self.chat.base_url!r})"

    @staticmethod
    def register(
        email: str,
        password: str,
        name: Optional[str] = None,
        base_url: str = "https://api.cerebro.dev",
        plan: str = "free",
    ) -> Dict[str, Any]:
        """
        Registra un tenant nuevo. Devuelve {tenant, apiKey, token, plan}.
        Guarda apiKey: no se vuelve a mostrar.
        """
        tmp = _BaseClient(api_key="bootstrap", base_url=base_url)
        return tmp._request(
            "POST", "/v1/auth/register", {"email": email, "password": password, "name": name, "plan": plan}
        )

    @staticmethod
    def login(
        email: str,
        password: str,
        base_url: str = "https://api.cerebro.dev",
    ) -> Dict[str, Any]:
        """Login por email/password. Devuelve {tenant, token, plan}."""
        tmp = _BaseClient(api_key="bootstrap", base_url=base_url)
        return tmp._request("POST", "/v1/auth/login", {"email": email, "password": password})
