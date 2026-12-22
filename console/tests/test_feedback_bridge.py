"""Product feedback reads and triage pass through the signed management bridge."""
import hashlib
import hmac
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import auth
from app.routes import baoluo_routes

KEY = "fixture-feedback-bridge-key-longer-than-32"


class FeedbackBridgeTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix="feedback-bridge-")
        key_file = Path(self.fixture.name) / "credential"
        key_file.write_text(KEY, encoding="utf-8")
        self.cfg = SimpleNamespace(admin_url="http://127.0.0.1:9091/internal/admin/v1",
                                   credential_file=str(key_file), timeout_seconds=5)
        app = FastAPI()
        app.include_router(baoluo_routes.router)
        app.dependency_overrides[auth.require_session] = lambda: "operator"
        self.client = TestClient(app)
        self.config_patch = patch.object(baoluo_routes, "get_config", return_value=SimpleNamespace(baoluo=self.cfg))
        self.config_patch.start()

    def tearDown(self):
        self.config_patch.stop()
        self.client.close()
        self.fixture.cleanup()

    def test_product_filter_detail_and_triage_preserve_key_and_revision(self):
        key = "alice/p:scope:123"
        screenshot = "data:image/png;base64,aGVsbG8="
        calls = []

        def upstream(request):
            calls.append(request)
            revision = request.headers["if-match"]
            canonical = "\n".join((request.method, request.url.raw_path.decode("ascii"), "operator",
                                    request.headers["x-baoluo-timestamp"], request.headers["x-baoluo-nonce"],
                                    hashlib.sha256(request.content).hexdigest(), revision))
            self.assertEqual(request.headers["x-baoluo-actor"], "operator")
            self.assertEqual(request.headers["x-baoluo-signature"],
                             hmac.new(KEY.encode(), canonical.encode(), hashlib.sha256).hexdigest())
            if request.url.path.endswith("/feedback/item"):
                self.assertEqual(request.url.params["key"], key)
                return httpx.Response(200, json={"key": key, "kind": "product", "screenshot": screenshot})
            if request.url.path.endswith("/feedback/triage"):
                self.assertEqual(revision, '"r1"')
                self.assertEqual(json.loads(request.content)["key"], key)
                return httpx.Response(200, json={"ok": True, "triage": {"status": "planned"}})
            self.assertEqual(request.url.params["kind"], "product")
            return httpx.Response(200, json={"items": []}, headers={"etag": '"r1"'})

        original = httpx.AsyncClient
        with patch.object(baoluo_routes.httpx, "AsyncClient",
                          lambda **kw: original(transport=httpx.MockTransport(upstream), **kw)):
            listed = self.client.get("/api/baoluo/feedback", params={"kind": "product"})
            self.assertEqual(listed.headers["etag"], '"r1"')
            detail = self.client.get("/api/baoluo/feedback/item", params={"key": key})
            self.assertEqual(detail.json()["screenshot"], screenshot)
            saved = self.client.put("/api/baoluo/feedback/triage", headers={"if-match": '"r1"'},
                                    json={"key": key, "status": "planned", "tags": [], "remark": "", "expected": None})
            self.assertEqual(saved.status_code, 200)
            self.assertEqual(self.client.post("/api/baoluo/feedback/triage").status_code, 404)
            self.assertEqual(self.client.get("/api/baoluo/feedback/unknown").status_code, 404)
        self.assertEqual(len(calls), 3)
