"""Tests del SDK Python: contrato HTTP contra servidor mock local."""

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

import sys, os

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from cerebro import Cerebro, CerebroError  # noqa: E402


class MockHandler(BaseHTTPRequestHandler):
    routes = {}
    captured = {}

    def log_message(self, *args):
        pass

    def _handle(self, method):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        body = json.loads(raw) if raw else None

        MockHandler.captured = {
            "method": method,
            "path": self.path,
            "headers": dict(self.headers),
            "body": body,
        }

        key = f"{method} {self.path.split('?')[0]}"
        handler = MockHandler.routes.get(key)
        if handler is None:
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps({"error": {"code": "not_found", "message": "no route"}}).encode()
            )
            return

        status, payload, headers = handler(self.path, body)
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")

    def do_PUT(self):
        self._handle("PUT")

    def do_DELETE(self):
        self._handle("DELETE")


class SDKTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), MockHandler)
        cls.port = cls.server.server_address[1]
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        MockHandler.routes = {}
        MockHandler.captured = {}

    def client(self, **kw):
        return Cerebro(api_key=kw.pop("api_key", "cbk_test"), base_url=self.base_url, **kw)

    # -- chat ---------------------------------------------------------------

    def test_chat_send_contract(self):
        MockHandler.routes["POST /v1/chat"] = lambda p, b: (
            200,
            {"reply": "hola", "sessionId": "s1"},
            None,
        )
        brain = self.client()
        r = brain.chat.send("Hola", session_id="s1")

        self.assertEqual(r["reply"], "hola")
        cap = MockHandler.captured
        self.assertEqual(cap["method"], "POST")
        self.assertEqual(cap["path"], "/v1/chat")
        self.assertEqual(cap["headers"]["X-Api-Key"], "cbk_test")
        self.assertEqual(cap["headers"]["Authorization"], "Bearer cbk_test")
        self.assertEqual(cap["body"]["message"], "Hola")
        self.assertEqual(cap["body"]["sessionId"], "s1")

    def test_error_401_typed(self):
        MockHandler.routes["POST /v1/chat"] = lambda p, b: (
            401,
            {"error": {"code": "unauthorized", "message": "API key inválida", "requestId": "r1"}},
            None,
        )
        brain = self.client(max_retries=0)
        with self.assertRaises(CerebroError) as ctx:
            brain.chat.send("x")
        e = ctx.exception
        self.assertEqual(e.status, 401)
        self.assertEqual(e.code, "unauthorized")
        self.assertEqual(e.request_id, "r1")
        self.assertFalse(e.retryable)

    def test_retry_429(self):
        calls = {"n": 0}

        def handler(p, b):
            calls["n"] += 1
            if calls["n"] == 1:
                return (
                    429,
                    {"error": {"code": "rate_limited", "message": "slow"}},
                    {"Retry-After": "0"},
                )
            return 200, {"reply": "ok"}, None

        MockHandler.routes["POST /v1/chat"] = handler
        brain = self.client(max_retries=2)
        r = brain.chat.send("x")
        self.assertEqual(r["reply"], "ok")
        self.assertEqual(calls["n"], 2)

    # -- memory -------------------------------------------------------------

    def test_memory_search_query_params(self):
        MockHandler.routes["GET /v1/memory/search"] = lambda p, b: (200, {"items": []}, None)
        brain = self.client()
        brain.memory.search("hola mundo", limit=5, kind="semantic")
        path = MockHandler.captured["path"]
        self.assertTrue(path.startswith("/v1/memory/search?"))
        self.assertIn("limit=5", path)
        self.assertIn("kind=semantic", path)
        self.assertIn("q=hola", path)

    def test_memory_store_body(self):
        MockHandler.routes["POST /v1/memory"] = lambda p, b: (201, {"memory": {"id": "m1"}}, None)
        brain = self.client()
        brain.memory.store("texto", kind="semantic", importance=0.9)
        body = MockHandler.captured["body"]
        self.assertEqual(body["content"], "texto")
        self.assertEqual(body["kind"], "semantic")
        self.assertEqual(body["importance"], 0.9)

    # -- identity -----------------------------------------------------------

    def test_identity_update(self):
        MockHandler.routes["PUT /v1/identity"] = lambda p, b: (200, {"identity": {}}, None)
        brain = self.client()
        brain.identity.update(name="Aether", values=["honestidad"])
        body = MockHandler.captured["body"]
        self.assertEqual(body["name"], "Aether")
        self.assertEqual(body["values"], ["honestidad"])

    # -- language / symbols / rules ----------------------------------------

    def test_language_generate_uses_intent(self):
        MockHandler.routes["POST /v1/language/generate"] = lambda p, b: (
            200,
            {"text": None, "source": "insufficient_data"},
            None,
        )
        brain = self.client()
        r = brain.language.generate("saludar", concept="hola")
        self.assertIsNone(r["text"])
        body = MockHandler.captured["body"]
        self.assertEqual(body["intent"], "saludar")
        self.assertEqual(body["concept"], "hola")

    def test_symbols_extract_register_flag(self):
        MockHandler.routes["POST /v1/symbols/extract"] = lambda p, b: (200, {"items": []}, None)
        brain = self.client()
        brain.symbols.extract("texto", domain="language", register=True)
        body = MockHandler.captured["body"]
        self.assertEqual(body["domain"], "language")
        self.assertTrue(body["register"])

    def test_rules_extract_source(self):
        MockHandler.routes["POST /v1/rules/extract"] = lambda p, b: (200, {"items": []}, None)
        brain = self.client()
        brain.rules.extract(source="miner")
        self.assertEqual(MockHandler.captured["body"]["source"], "miner")

    # -- config -------------------------------------------------------------

    def test_empty_api_key_raises(self):
        with self.assertRaises(CerebroError) as ctx:
            Cerebro(api_key="")
        self.assertEqual(ctx.exception.code, "invalid_config")

    def test_register_static(self):
        MockHandler.routes["POST /v1/auth/register"] = lambda p, b: (
            201,
            {"tenant": {"id": "t1"}, "apiKey": "cbk_new"},
            None,
        )
        r = Cerebro.register("a@b.c", "password123", base_url=self.base_url)
        self.assertEqual(r["apiKey"], "cbk_new")
        self.assertEqual(MockHandler.captured["body"]["email"], "a@b.c")


if __name__ == "__main__":
    unittest.main(verbosity=2)
