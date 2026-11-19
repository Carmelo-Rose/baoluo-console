"""grsai 路由离线测试：统计/状态/绑定/token，写来源保护与审计。独立运行以避免 get_config 缓存串扰。"""
from __future__ import annotations

import atexit
import base64
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_sandbox = tempfile.TemporaryDirectory(prefix="grsai-routes-config-")
atexit.register(_sandbox.cleanup)
_root = Path(_sandbox.name)
(_root / "projects.yaml").write_text('{"hosts":{},"projects":[]}', encoding="utf-8")
(_root / "config.yaml").write_text(json.dumps({
    "database": {"path": str(_root / "console.db")},
    "logging": {"file": str(_root / "console.log")},
    "grsai": {"enabled": True, "token_file": str(_root / "grsai-token"), "credits_per_yuan": 20000},
}), encoding="utf-8")
os.environ["CONSOLE_PROJECTS"] = str(_root / "projects.yaml")
os.environ["CONSOLE_CONFIG"] = str(_root / "config.yaml")

from app import auth, db
from app import grsai as g
from app import grsai_collect as gc
from app.config import AppConfig, get_config
from app.routes import grsai_routes

ORIGIN = {"Origin": "http://testserver"}


def _jwt(exp):
    header = base64.urlsafe_b64encode(b'{"alg":"none"}').rstrip(b"=").decode()
    payload = base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).rstrip(b"=").decode()
    return f"{header}.{payload}.sig"


def _make_app():
    app = FastAPI()
    app.include_router(grsai_routes.router)
    app.dependency_overrides[auth.require_session] = lambda: "operator"

    @app.middleware("http")
    async def write_origin(request, call_next):
        if request.url.path.startswith("/api/") and request.method not in ("GET", "HEAD", "OPTIONS"):
            expected = get_config().auth.public_origin or str(request.base_url).rstrip("/")
            if request.headers.get("origin") != expected or request.headers.get("sec-fetch-site") == "cross-site":
                return JSONResponse({"detail": "跨站或缺少来源的写请求已拒绝"}, status_code=403)
        return await call_next(request)

    return app


class GrsaiRouteTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix="grsai-routes-")
        self.db_path = Path(self.fixture.name) / "console.db"
        self.token_path = Path(self.fixture.name) / "grsai-token"
        self.app = _make_app()
        self.client = TestClient(self.app)
        self.cfg = AppConfig()
        self.cfg.grsai.enabled = True
        self.cfg.grsai.token_file = str(self.token_path)
        self.cfg.database.path = str(self.db_path)
        self._patches = [
            patch.object(grsai_routes.service, "db_path", return_value=self.db_path),
            patch.object(grsai_routes.service, "probe", new=AsyncMock(return_value={})),
            patch.object(grsai_routes.service, "trigger", return_value=True),
            patch.object(g, "get_config", return_value=self.cfg),
        ]
        for item in self._patches:
            item.start()

    def tearDown(self):
        for item in self._patches:
            item.stop()
        self.client.close()
        self.fixture.cleanup()

    def _seed(self):
        conn = gc._connect(self.db_path)
        try:
            with conn:
                gc._replace_consumption(conn, [
                    {"date": "2026-11-10", "model": "nano-banana-2.1", "apikey": "sk-c********3267", "consumedCredits": 1200},
                    {"date": "2026-11-10", "model": "wan-3.0", "apikey": "sk-3********8487", "consumedCredits": 3300},
                ], "2026-11-10", "2026-11-10", time.time())
        finally:
            conn.close()

    def test_status_shape(self):
        response = self.client.get("/api/grsai/status")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertIn("configured", body)
        self.assertIn("nextRunAt", body)
        self.assertIn("token", body)

    def test_stats_default_range_and_data(self):
        self._seed()
        response = self.client.get("/api/grsai/stats", params={"since": "2026-11-01", "until": "2026-11-12"})
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["totals"]["consumedCredits"], 4500)
        self.assertEqual(body["creditsPerYuan"], 20000)
        self.assertEqual(len(body["byKey"]), 2)
        default = self.client.get("/api/grsai/stats")
        self.assertEqual(default.status_code, 200)
        self.assertIn("byDay", default.json())

    def test_stats_date_validation(self):
        self.assertEqual(self.client.get("/api/grsai/stats", params={"since": "2026-13-01"}).status_code, 400)
        self.assertEqual(self.client.get("/api/grsai/stats", params={"since": "bad"}).status_code, 400)
        self.assertEqual(self.client.get("/api/grsai/stats", params={"since": "2026-11-12", "until": "2026-11-01"}).status_code, 400)
        self.assertEqual(self.client.get("/api/grsai/stats", params={"since": "2020-01-01", "until": "2026-11-01"}).status_code, 400)

    def test_refresh_requires_origin(self):
        self.assertEqual(self.client.post("/api/grsai/refresh").status_code, 403)
        response = self.client.post("/api/grsai/refresh", headers=ORIGIN)
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()["started"])

    def test_bindings_crud_and_audit(self):
        self._seed()
        bad = self.client.post("/api/grsai/bindings", headers=ORIGIN, json={"apikey": "sk-c********3267"})
        self.assertEqual(bad.status_code, 400)
        bad_key = self.client.post("/api/grsai/bindings", headers=ORIGIN, json={"apikey": "bad key!", "label": "x"})
        self.assertEqual(bad_key.status_code, 400)
        ok = self.client.post("/api/grsai/bindings", headers=ORIGIN,
                              json={"apikey": "sk-c********3267", "tenant": "alice", "label": "图片"})
        self.assertEqual(ok.status_code, 200)
        listing = self.client.get("/api/grsai/bindings").json()
        self.assertEqual(listing["bindings"][0]["tenant"], "alice")
        self.assertIn("sk-3********8487", listing["knownKeys"])
        deleted = self.client.delete("/api/grsai/bindings/sk-c********3267", headers=ORIGIN)
        self.assertTrue(deleted.json()["deleted"])
        actions = [op["action"] for op in db.recent_operations(50)]
        self.assertIn("binding", actions)

    def test_full_key_is_stored_masked(self):
        full = "sk-deadbeefdeadbeefdeadbeefdeadbeef"
        response = self.client.post("/api/grsai/bindings", headers=ORIGIN,
                                    json={"apikey": full, "tenant": "yangyuqin", "label": "A组"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["apikey"], "sk-d********beef")
        self.assertNotIn(full, response.text)
        stored = gc.list_bindings(self.db_path)
        self.assertEqual(stored[0]["apikey"], "sk-d********beef")

    def test_token_save_never_echoes_token(self):
        token = _jwt(int(time.time()) + 30 * 86400)
        response = self.client.post("/api/grsai/token", headers=ORIGIN, json={"token": token})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(token, response.text)
        self.assertEqual(response.json()["token"]["state"], "valid")
        self.assertEqual(self.token_path.read_text(encoding="utf-8"), token)

    def test_token_garbage_and_mixed_content(self):
        self.assertEqual(self.client.post("/api/grsai/token", headers=ORIGIN, json={"token": "garbage"}).status_code, 400)
        self.token_path.write_text("Token: abc\nother secret", encoding="utf-8")
        response = self.client.post("/api/grsai/token", headers=ORIGIN, json={"token": _jwt(int(time.time()) + 86400)})
        self.assertEqual(response.status_code, 409)


if __name__ == "__main__":
    unittest.main()