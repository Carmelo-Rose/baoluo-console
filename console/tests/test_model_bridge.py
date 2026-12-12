"""Exercise model-control routing and revision forwarding with an isolated upstream."""
from __future__ import annotations

import atexit
import hashlib
import hmac
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_sandbox = tempfile.TemporaryDirectory(prefix="model-bridge-config-")
atexit.register(_sandbox.cleanup)
_config_root = Path(_sandbox.name)
(_config_root / "projects.yaml").write_text('{"hosts":{},"projects":[]}', encoding="utf-8")
(_config_root / "config.yaml").write_text(json.dumps({
    "database": {"path": str(_config_root / "console.db")},
    "logging": {"file": str(_config_root / "console.log")},
}), encoding="utf-8")
os.environ["CONSOLE_PROJECTS"] = str(_config_root / "projects.yaml")
os.environ["CONSOLE_CONFIG"] = str(_config_root / "config.yaml")
from app import auth
from app.routes import baoluo_routes


class ModelBridgeTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix="model-bridge-")
        self.key = "fixture-model-control-key-longer-than-32"
        key_file = Path(self.fixture.name) / "credential"
        key_file.write_text(self.key, encoding="utf-8")
        self.cfg = SimpleNamespace(
            admin_url="http://127.0.0.1:9091/internal/admin/v1",
            model_admin_url="http://127.0.0.1:9092/internal/admin/v1",
            credential_file=str(key_file), timeout_seconds=5,
        )
        self.app = FastAPI()
        self.app.include_router(baoluo_routes.router)
        self.app.dependency_overrides[auth.require_session] = lambda: "operator"
        self.client = TestClient(self.app)
        self.config_patch = patch.object(baoluo_routes, "get_config", return_value=SimpleNamespace(baoluo=self.cfg))
        self.config_patch.start()

    def tearDown(self):
        self.config_patch.stop()
        self.client.close()
        self.fixture.cleanup()

    def _request(self, upstream, method, url, **kwargs):
        original = httpx.AsyncClient
        with patch.object(baoluo_routes.httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(upstream), **kw)):
            return self.client.request(method, url, **kwargs)

    def test_model_write_targets_model_control_and_signs_revision(self):
        def upstream(request):
            self.assertEqual(request.url.host, "127.0.0.1")
            self.assertEqual(request.url.port, 9092)
            self.assertEqual(request.url.path, "/internal/admin/v1/models/publish-all")
            self.assertEqual(request.headers["if-match"], '"revision-1"')
            self.assertEqual(request.headers["x-baoluo-actor"], "operator")
            canonical = "\n".join((request.method, request.url.raw_path.decode("ascii"), "operator",
                                    request.headers["x-baoluo-timestamp"], request.headers["x-baoluo-nonce"],
                                    hashlib.sha256(request.content).hexdigest(), '"revision-1"'))
            expected = hmac.new(self.key.encode(), canonical.encode(), hashlib.sha256).hexdigest()
            self.assertEqual(request.headers["x-baoluo-signature"], expected)
            return httpx.Response(200, json={"ok": True}, headers={"etag": '"revision-2"'})

        response = self._request(upstream, "POST", "/api/baoluo/models/publish-all",
                                 headers={"if-match": '"revision-1"', "x-baoluo-actor": "forged"}, json={})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["etag"], '"revision-2"')

    def test_model_selection_targets_gateway_even_when_model_control_is_configured(self):
        def upstream(request):
            self.assertEqual(request.url.port, 9091)
            self.assertEqual(request.url.path, "/internal/admin/v1/models/selection")
            self.assertEqual(request.headers["if-match"], '"revision-7"')
            self.assertEqual(request.headers["x-baoluo-actor"], "operator")
            canonical = "\n".join((request.method, request.url.raw_path.decode("ascii"), "operator",
                                    request.headers["x-baoluo-timestamp"], request.headers["x-baoluo-nonce"],
                                    hashlib.sha256(request.content).hexdigest(), '"revision-7"'))
            expected = hmac.new(self.key.encode(), canonical.encode(), hashlib.sha256).hexdigest()
            self.assertEqual(request.headers["x-baoluo-signature"], expected)
            return httpx.Response(200, json={"version": 1, "global": [], "tenants": {}, "users": [],
                                             "publishedDefault": None}, headers={"etag": '"revision-8"'})

        response = self._request(upstream, "PUT", "/api/baoluo/models/selection",
                                 headers={"if-match": '"revision-7"'},
                                 json={"version": 1, "global": [], "tenants": {}})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["etag"], '"revision-8"')

    def test_non_model_requests_remain_on_gateway(self):
        def upstream(request):
            self.assertEqual(request.url.port, 9091)
            self.assertEqual(request.url.path, "/internal/admin/v1/status")
            return httpx.Response(200, json={"ok": True})
        self.assertEqual(self._request(upstream, "GET", "/api/baoluo/status").status_code, 200)

    def test_upstream_html_is_not_returned_to_model_ui(self):
        def upstream(_request):
            return httpx.Response(200, text="<html>unexpected</html>", headers={"content-type": "text/html"})
        response = self._request(upstream, "GET", "/api/baoluo/models")
        self.assertEqual(response.status_code, 502)
        self.assertNotIn("<html>", response.text)
        self.assertIn("detail", response.json())

    def test_non_loopback_model_upstream_is_rejected(self):
        self.cfg.model_admin_url = "http://example.test/internal/admin/v1"
        response = self.client.get("/api/baoluo/models")
        self.assertEqual(response.status_code, 503)

    @unittest.skipUnless(shutil.which("node"), "Node is required for the model-control fixture")
    def test_real_model_control_receives_draft_and_publishes_to_tenants(self):
        fixture = Path(__file__).parent / "fixtures" / "model-control.mjs"
        env = {**os.environ, "DSH_GATEWAY_DATA": self.fixture.name}
        process = subprocess.Popen(["node", "--experimental-transform-types", str(fixture), self.fixture.name],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        lines = queue.Queue()
        threading.Thread(target=lambda: lines.put(process.stdout.readline()), daemon=True).start()
        try:
            line = lines.get(timeout=15).strip()
            if not line:
                self.fail(f"model-control fixture exited: {process.stderr.read()}")
            port = int(line)
            self.cfg.model_admin_url = f"http://127.0.0.1:{port}/internal/admin/v1"
            initial = self.client.get("/api/baoluo/models")
            self.assertEqual(initial.status_code, 200, initial.text)
            credential = self.client.put("/api/baoluo/models/credential", headers={"if-match": initial.headers["etag"]},
                                         json={"apiKey": "fixture-model-key"})
            self.assertEqual(credential.status_code, 200, credential.text)
            route = self.client.put("/api/baoluo/models/route", headers={"if-match": credential.headers["etag"]},
                                    json={"slot": "imageToPrompt", "model": "qwen3.8-flash"})
            self.assertEqual(route.status_code, 200, route.text)
            registry = Path(self.fixture.name) / "tenant-deployments.json"
            self.assertEqual(json.loads(registry.read_text(encoding="utf-8"))["assignments"], {})
            published = self.client.post("/api/baoluo/models/publish-all", headers={"if-match": route.headers["etag"]}, json={})
            self.assertEqual(published.status_code, 200, published.text)
            state = json.loads(registry.read_text(encoding="utf-8"))
            self.assertEqual(state["assignments"]["test"]["releaseId"], "stable")
            self.assertEqual(state["defaults"]["newTenants"], state["assignments"]["test"])
            policy = json.loads(Path(state["policies"][state["assignments"]["test"]["policyRevision"]]["file"]).read_text(encoding="utf-8"))
            self.assertEqual(policy["routes"]["imageToPrompt"]["model"], "qwen3.8-flash")
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=10)
            process.stdout.close()
            process.stderr.close()


if __name__ == "__main__":
    unittest.main()
