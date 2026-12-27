"""Exercise the storage bridge's exact routes, signed actor, and revision forwarding."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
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
_sandbox = tempfile.TemporaryDirectory(prefix="storage-bridge-config-")
_config_root = Path(_sandbox.name)
(_config_root / "projects.yaml").write_text('{"hosts":{},"projects":[]}', encoding="utf-8")
(_config_root / "config.yaml").write_text(json.dumps({
    "database": {"path": str(_config_root / "console.db")},
    "logging": {"file": str(_config_root / "console.log")},
}), encoding="utf-8")
with patch.dict(os.environ, {"CONSOLE_PROJECTS": str(_config_root / "projects.yaml"),
                             "CONSOLE_CONFIG": str(_config_root / "config.yaml")}):
    from app import auth
    from app.routes import baoluo_routes

KEY = "fixture-storage-bridge-key-longer-than-32-chars"


class StorageBridgeTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix="storage-bridge-")
        key_file = Path(self.fixture.name) / "credential"
        key_file.write_text(KEY, encoding="utf-8")
        self.cfg = SimpleNamespace(admin_url="http://127.0.0.1:9091/internal/admin/v1",
                                   credential_file=str(key_file), timeout_seconds=5)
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

    def _request(self, upstream, method: str, url: str, **kwargs):
        original = httpx.AsyncClient
        with patch.object(baoluo_routes.httpx, "AsyncClient",
                          lambda **options: original(transport=httpx.MockTransport(upstream), **options)):
            return self.client.request(method, url, **kwargs)

    def test_get_snapshot_uses_the_exact_storage_route(self):
        seen = []

        def upstream(request):
            seen.append(request)
            return httpx.Response(200, json={"revision": 4, "overview": {"status": "ready"}},
                                  headers={"etag": '"gateway-r4"'})

        response = self._request(upstream, "GET", "/api/baoluo/storage")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["revision"], 4)
        self.assertEqual(response.headers["etag"], '"gateway-r4"')
        self.assertEqual(seen[0].url.path, "/internal/admin/v1/storage")
        self.assertEqual(seen[0].headers["x-baoluo-actor"], "operator")

    def test_action_replaces_browser_actor_and_signs_the_storage_revision(self):
        seen = []

        def upstream(request):
            seen.append(request)
            canonical = "\n".join((request.method, request.url.raw_path.decode("ascii"), "operator",
                                    request.headers["x-baoluo-timestamp"], request.headers["x-baoluo-nonce"],
                                    hashlib.sha256(request.content).hexdigest(), '"gateway-r5"'))
            self.assertEqual(request.headers["x-baoluo-signature"],
                             hmac.new(KEY.encode(), canonical.encode(), hashlib.sha256).hexdigest())
            return httpx.Response(200, json={"taskId": "task-5", "status": "queued"})

        body = {"action": "index.refresh", "target": "catalog", "actor": "forged", "expectedRevision": 12}
        response = self._request(upstream, "POST", "/api/baoluo/storage/actions",
                                 headers={"if-match": '"gateway-r5"', "x-baoluo-actor": "browser-forgery"}, json=body)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(seen[0].url.path, "/internal/admin/v1/storage/actions")
        self.assertEqual(seen[0].headers["x-baoluo-actor"], "operator")
        self.assertEqual(json.loads(seen[0].content)["actor"], "operator")
        self.assertEqual(json.loads(seen[0].content)["expectedRevision"], 12)
        self.assertNotIn("forged", seen[0].content.decode())

    def test_storage_proxy_does_not_open_arbitrary_subpaths(self):
        response = self.client.get("/api/baoluo/storage/anything")
        self.assertEqual(response.status_code, 404)

    def test_storage_requires_a_valid_console_session(self):
        self.app.dependency_overrides.clear()
        self.assertEqual(self.client.get("/api/baoluo/storage").status_code, 401)

    def test_get_and_post_cannot_be_swapped_or_redirected_by_query(self):
        for method, path in [("GET", "storage/actions"), ("POST", "storage"), ("PUT", "storage/actions"),
                             ("GET", "storage?target=other")]:
            self.assertEqual(self.client.request(method, "/api/baoluo/" + path).status_code, 404)
        self.assertEqual(self.client.post("/api/baoluo/storage/actions", json=[]).status_code, 400)

    def test_non_loopback_gateway_is_rejected(self):
        self.cfg.admin_url = "http://gateway.example/internal/admin/v1"
        response = self.client.get("/api/baoluo/storage")
        self.assertEqual(response.status_code, 503)


if __name__ == "__main__":
    unittest.main()
