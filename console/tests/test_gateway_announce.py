"""Stopping or restarting the Gateway project tells open browsers first, and never blocks on it."""
from __future__ import annotations

import asyncio
import atexit
import hashlib
import hmac
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_sandbox = tempfile.TemporaryDirectory(prefix="gateway-announce-config-")
atexit.register(_sandbox.cleanup)
_config_root = Path(_sandbox.name)
(_config_root / "projects.yaml").write_text('{"hosts":{},"projects":[]}', encoding="utf-8")
(_config_root / "config.yaml").write_text(json.dumps({
    "database": {"path": str(_config_root / "console.db")},
    "logging": {"file": str(_config_root / "console.log")},
}), encoding="utf-8")
os.environ["CONSOLE_PROJECTS"] = str(_config_root / "projects.yaml")
os.environ["CONSOLE_CONFIG"] = str(_config_root / "config.yaml")
from app.routes import api, baoluo_routes

KEY = "fixture-announce-key-longer-than-32-chars"


class AnnounceGatewayRestartTests(unittest.TestCase):
    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix="gateway-announce-")
        key_file = Path(self.fixture.name) / "credential"
        key_file.write_text(KEY, encoding="utf-8")
        self.cfg = SimpleNamespace(admin_url="http://127.0.0.1:9091/internal/admin/v1", credential_file=str(key_file))
        patcher = patch.object(baoluo_routes, "get_config", return_value=SimpleNamespace(baoluo=self.cfg))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.fixture.cleanup)

    def _announce(self, upstream) -> int:
        original = httpx.AsyncClient
        with patch.object(baoluo_routes.httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(upstream), **kw)):
            return asyncio.run(baoluo_routes.announce_gateway_restart("operator"))

    def test_posts_a_signed_request_and_reports_how_many_browsers_were_told(self):
        seen = []

        def upstream(request):
            seen.append(request)
            canonical = "\n".join((request.method, request.url.raw_path.decode("ascii"), "operator",
                                    request.headers["x-baoluo-timestamp"], request.headers["x-baoluo-nonce"],
                                    hashlib.sha256(request.content).hexdigest(), ""))
            expected = hmac.new(KEY.encode(), canonical.encode(), hashlib.sha256).hexdigest()
            self.assertEqual(request.headers["x-baoluo-signature"], expected)
            return httpx.Response(200, json={"ok": True, "announced": 3})

        self.assertEqual(self._announce(upstream), 3)
        self.assertEqual(len(seen), 1)
        self.assertEqual(seen[0].method, "POST")
        self.assertEqual(seen[0].url.path, "/internal/admin/v1/announce-restart")
        self.assertEqual(seen[0].headers["x-baoluo-actor"], "operator")

    def test_reports_zero_when_nobody_was_told_or_the_gateway_refuses(self):
        self.assertEqual(self._announce(lambda _r: httpx.Response(200, json={"ok": True, "announced": 0})), 0)
        self.assertEqual(self._announce(lambda _r: httpx.Response(401, json={"error": "no"})), 0)
        self.assertEqual(self._announce(lambda _r: httpx.Response(200, json={"ok": True})), 0)

    def test_never_raises_when_the_gateway_is_down_or_misconfigured(self):
        def down(_request):
            raise httpx.ConnectError("refused")

        self.assertEqual(self._announce(down), 0)
        self.cfg.admin_url = "http://example.com/internal/admin/v1"
        self.assertEqual(self._announce(down), 0)
        self.cfg.admin_url = "http://127.0.0.1:9091/internal/admin/v1"
        self.cfg.credential_file = str(Path(self.fixture.name) / "missing")
        self.assertEqual(self._announce(down), 0)
        short = Path(self.fixture.name) / "short"
        short.write_text("too-short", encoding="utf-8")
        self.cfg.credential_file = str(short)
        self.assertEqual(self._announce(down), 0)


class DoActionTests(unittest.TestCase):
    """The announcement happens before the agent is told to stop the Gateway, and only then."""

    def _run(self, project_id: str, action: str, announced: int):
        calls: list[str] = []
        project = SimpleNamespace(manage="own", host="host-1")
        registry = SimpleNamespace(project=lambda _id: project)

        async def announce(_actor):
            calls.append("announce")
            return announced

        async def send_command(*_args, **_kwargs):
            calls.append("command")
            return {"ok": True}

        async def sleep(seconds):
            calls.append(f"sleep:{seconds}")

        config = SimpleNamespace(baoluo=SimpleNamespace(gateway_project_id="dsh-gateway"))
        with patch.object(api, "get_registry", return_value=registry), \
                patch.object(api, "get_config", return_value=config), \
                patch.object(api, "announce_gateway_restart", announce), \
                patch.object(api, "record_operation"), \
                patch.object(api.asyncio, "sleep", sleep), \
                patch.object(api.hub, "is_online", return_value=True), \
                patch.object(api.hub, "send_command", AsyncMock(side_effect=send_command)):
            asyncio.run(api._do_action(project_id, action, "operator"))
        return calls

    def test_restart_and_stop_of_the_gateway_announce_then_wait_then_act(self):
        for action in ("restart", "stop"):
            self.assertEqual(self._run("dsh-gateway", action, 2),
                             ["announce", f"sleep:{api.ANNOUNCE_GRACE_SECONDS}", "command"])

    def test_no_wait_when_nobody_was_told(self):
        self.assertEqual(self._run("dsh-gateway", "restart", 0), ["announce", "command"])

    def test_start_and_other_projects_are_not_announced(self):
        self.assertEqual(self._run("dsh-gateway", "start", 2), ["command"])
        self.assertEqual(self._run("other-project", "restart", 2), ["command"])


if __name__ == "__main__":
    unittest.main()
