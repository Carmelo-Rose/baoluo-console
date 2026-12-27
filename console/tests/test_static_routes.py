"""双轨静态入口：React 默认首页、Vue 替补 /vue，以及静态资源 no-cache。"""
from __future__ import annotations

import atexit
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_sandbox = tempfile.TemporaryDirectory(prefix="static-routes-config-")
atexit.register(_sandbox.cleanup)
_root = Path(_sandbox.name)
(_root / "projects.yaml").write_text('{"hosts":{},"projects":[]}', encoding="utf-8")
(_root / "config.yaml").write_text(
    json.dumps(
        {
            "database": {"path": str(_root / "console.db")},
            "logging": {"file": str(_root / "console.log")},
        }
    ),
    encoding="utf-8",
)
os.environ["CONSOLE_PROJECTS"] = str(_root / "projects.yaml")
os.environ["CONSOLE_CONFIG"] = str(_root / "config.yaml")
os.environ["CONSOLE_TASKS_CONFIG"] = str(_root / "tasks.yaml")
(_root / "tasks.yaml").write_text("{}", encoding="utf-8")

from app.main import WEB_DIR, app  # noqa: E402
from app.release_identity import console_digest  # noqa: E402


class StaticRouteTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.client = TestClient(app)

    def test_root_serves_react_index(self) -> None:
        response = self.client.get("/")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("cache-control"), "no-cache")
        self.assertEqual(response.headers.get("x-console-build"), console_digest(WEB_DIR.parent / "app"))
        body = response.text
        self.assertIn("/static/react/", body)
        self.assertNotIn("/static/arco/", body)
        self.assertEqual(
            (WEB_DIR / "index.html").read_text(encoding="utf-8"),
            (WEB_DIR / "react" / "index.html").read_text(encoding="utf-8"),
        )

    def test_vue_fallback_serves_arco_index(self) -> None:
        response = self.client.get("/vue")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("cache-control"), "no-cache")
        self.assertIn("/static/arco/", response.text)
        self.assertEqual(
            response.text,
            (WEB_DIR / "arco" / "index.html").read_text(encoding="utf-8"),
        )

    def test_static_assets_are_reachable(self) -> None:
        react_index = (WEB_DIR / "react" / "index.html").read_text(encoding="utf-8")
        arco_index = (WEB_DIR / "arco" / "index.html").read_text(encoding="utf-8")
        react_asset = next(
            part.split('"')[0]
            for part in react_index.split("/static/react/")[1:]
            if part.split('"')[0]
        )
        arco_asset = next(
            part.split('"')[0]
            for part in arco_index.split("/static/arco/")[1:]
            if part.split('"')[0]
        )
        for path in (
            f"/static/react/{react_asset}",
            f"/static/arco/{arco_asset}",
            "/static/release-viewer/index.html",
        ):
            response = self.client.get(path)
            self.assertEqual(response.status_code, 200, path)
            self.assertEqual(response.headers.get("cache-control"), "no-cache", path)


if __name__ == "__main__":
    unittest.main()
