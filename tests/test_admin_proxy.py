import asyncio
import hashlib
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "console"))
os.environ.setdefault("CONSOLE_PROJECTS", str(Path(__file__).resolve().parents[1] / "console/projects.yaml"))
os.environ.setdefault("CONSOLE_CONFIG", str(Path(tempfile.mkdtemp()) / "missing.yaml"))

from app import admin_accounts, authdb, db, proxy_health
from app.config import ProxyTargetCfg, get_config
from app.main import app


@pytest.fixture(autouse=True)
def isolated_database(tmp_path, monkeypatch):
    for module in (authdb, db):
        if module._conn:
            module._conn.close()
        module._conn = None
    monkeypatch.setattr(get_config().database, "path", str(tmp_path / "console.db"))
    monkeypatch.setattr(get_config().proxy_health, "targets", [])
    yield
    for module in (authdb, db):
        if module._conn:
            module._conn.close()
        module._conn = None


def test_menu_migration_and_legacy_short_password():
    path = get_config().database.path
    salt = bytes.fromhex("0123456789abcdef0123456789abcdef")
    digest = hashlib.scrypt(b"old", salt=salt, n=16384, r=8, p=1, dklen=32)
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE TABLE console_admin (username TEXT PRIMARY KEY, password TEXT NOT NULL, enabled INTEGER NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL, session_epoch TEXT NOT NULL)")
        conn.execute("INSERT INTO console_admin VALUES (?, ?, 1, 0, 0, 'epoch')", ("old", f"scrypt:{salt.hex()}:{digest.hex()}"))
    assert admin_accounts.authenticate("old", "old") == "epoch"
    assert admin_accounts.visible_menus("old") is None
    with pytest.raises(ValueError):
        admin_accounts.password_hash("old")


def test_admin_menu_update_preserves_session_and_null_means_all():
    admin_accounts.create_admin("admin", "fixture-password", "bootstrap")
    client = TestClient(app)
    assert client.post("/api/auth/login", headers={"origin": "http://testserver"}, json={"username": "admin", "password": "fixture-password"}).status_code == 200
    assert client.get("/api/auth/me").json()["visibleMenus"] is None
    response = client.put("/api/admins/admin", headers={"origin": "http://testserver"}, json={"visibleMenus": ["overview"]})
    assert response.status_code == 200
    assert client.get("/api/auth/me").json()["visibleMenus"] == ["overview"]
    response = client.put("/api/admins/admin", headers={"origin": "http://testserver"}, json={"visibleMenus": None})
    assert response.status_code == 200
    assert client.get("/api/auth/me").json()["visibleMenus"] is None


def test_proxy_health_requires_explicit_targets_and_keeps_history(monkeypatch):
    async def fail_if_requested(*args, **kwargs):
        raise AssertionError("unconfigured monitoring must not make network requests")
    monkeypatch.setattr(proxy_health, "_fetch_ipapi_batch", fail_if_requested)
    assert asyncio.run(proxy_health.poll_once()) == []
    assert not proxy_health.runtime_status()["checks_configured"]
    get_config().proxy_health.targets = [ProxyTargetCfg(ip="192.0.2.1", label="fixture")]
    proxy_health._ensure_tables()
    with db.db() as conn:
        conn.execute("INSERT INTO proxy_checks (ts, ip, label, api_country, info_country, guide_country, consistent, proxy_flag, hosting_flag) VALUES (1, '192.0.2.1', 'fixture', 'US', 'US', 'US', 1, 'False', 'False')")
    assert proxy_health.runtime_status()["checks_configured"]
    assert proxy_health.latest_checks()[0]["ip"] == "192.0.2.1"
    assert proxy_health.change_log()["check_samples"] == 1


def test_proxy_health_can_be_polled_with_synthetic_targets(monkeypatch):
    get_config().proxy_health.targets = [ProxyTargetCfg(ip="192.0.2.1", label="fixture")]

    async def batch(client, ips):
        assert ips == ["192.0.2.1"]
        return {"192.0.2.1": {"country": "US"}}

    async def view(client, ip, api):
        assert (ip, api) == ("192.0.2.1", {"country": "US"})
        return {"api_country": "US", "info_country": "US", "guide_country": "US", "consistent": True, "proxy_flag": "False", "hosting_flag": "False"}

    monkeypatch.setattr(proxy_health, "_fetch_ipapi_batch", batch)
    monkeypatch.setattr(proxy_health, "_fetch_db_view", view)
    assert asyncio.run(proxy_health.poll_once())[0]["ip"] == "192.0.2.1"
    assert proxy_health.latest_checks()[0]["ip"] == "192.0.2.1"


def test_proxy_probe_stops_child_on_cancellation(tmp_path, monkeypatch):
    (tmp_path / "xray.exe").touch()
    (tmp_path / "config.json").touch()
    monkeypatch.setattr(proxy_health, "_probe_dir", lambda: tmp_path)

    class Process:
        returncode = None
        terminated = False

        def terminate(self):
            self.terminated = True
            self.returncode = 0

        async def wait(self):
            return self.returncode

    process = Process()
    entered = asyncio.Event()

    async def spawn(*args, **kwargs):
        return process

    ports = iter((False, True))

    async def check_port(*args):
        return next(ports)

    class Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def get(self, *args):
            entered.set()
            await asyncio.Event().wait()

    monkeypatch.setattr(proxy_health.asyncio, "create_subprocess_exec", spawn)
    monkeypatch.setattr(proxy_health, "_wait_port", check_port)
    monkeypatch.setattr(proxy_health.httpx, "AsyncClient", lambda **kwargs: Client())

    async def exercise():
        task = asyncio.create_task(proxy_health.probe_egress_once())
        await asyncio.wait_for(entered.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert process.terminated
    asyncio.run(exercise())


def test_missing_egress_client_reports_error(tmp_path, monkeypatch):
    monkeypatch.setattr(proxy_health, "_probe_dir", lambda: tmp_path)
    monkeypatch.setattr(proxy_health, "is_enabled", lambda name: True)
    monkeypatch.setattr(proxy_health, "_egress_error", "")
    waiting = asyncio.Event()

    async def wait(*args):
        waiting.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(proxy_health, "_wait", wait)

    async def exercise():
        task = asyncio.create_task(proxy_health.run_egress_loop())
        await asyncio.wait_for(waiting.wait(), 2)
        assert proxy_health.runtime_status()["egress_error"] == "真实出口客户端还没装好"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(exercise())


def test_lifespan_cancels_proxy_tasks(monkeypatch):
    import app.main as main
    started = []
    cancelled = []

    async def loop(name):
        started.append(name)
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.append(name)

    monkeypatch.setattr(main.proxy_health, "run_checks_loop", lambda: loop("checks"))
    monkeypatch.setattr(main.proxy_health, "run_egress_loop", lambda: loop("egress"))
    monkeypatch.setattr(main.hub, "reap_stale_agents", lambda: loop("reap"))
    monkeypatch.setattr(main, "_watch_registry_mtime", lambda: loop("watch"))
    monkeypatch.setattr(main.usage_scanner, "loop", lambda: loop("usage"))

    async def exercise():
        async with main.lifespan(app):
            await asyncio.sleep(0)
        assert sorted(started) == sorted(cancelled) == ["checks", "egress", "reap", "usage", "watch"]
    asyncio.run(exercise())
