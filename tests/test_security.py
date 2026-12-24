import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "console"))
os.environ["CONSOLE_PROJECTS"] = str(Path(__file__).resolve().parents[1] / "console/projects.example.yaml")
os.environ["CONSOLE_CONFIG"] = str(Path(tempfile.mkdtemp()) / "missing.yaml")
os.environ["DATABASE_URL"] = "postgresql://invalid-host/does-not-exist"

import pytest
from fastapi.testclient import TestClient
from app import auth, authdb, db, admin_accounts
from app.config import get_config
from app.main import app


def test_template_statistics_bridge_requires_login_and_signs_the_administrator(tmp_path, monkeypatch):
    import httpx
    from app.routes import baoluo_routes

    admin_accounts.create_admin("operator", "fixture-password", "<bootstrap>")
    credential = tmp_path / "service-key"
    credential.write_text("fixture-key-with-at-least-thirty-two-characters", encoding="utf-8")
    monkeypatch.setattr(get_config().baoluo, "credential_file", str(credential))
    monkeypatch.setattr(get_config().baoluo, "admin_url", "http://127.0.0.1:9091/internal/admin/v1")
    calls = []

    def upstream(request):
        calls.append(request)
        assert request.url.path == "/internal/admin/v1/product-template-usage"
        assert request.url.query == b"tenant=alice"
        assert request.headers["x-baoluo-actor"] == "operator"
        assert len(request.headers["x-baoluo-signature"]) == 64
        return httpx.Response(200, json={"templates": [], "tenants": []})

    original = httpx.AsyncClient
    monkeypatch.setattr(baoluo_routes.httpx, "AsyncClient", lambda **kwargs: original(transport=httpx.MockTransport(upstream), **kwargs))
    with TestClient(app) as client:
        assert client.get("/api/baoluo/product-template-usage?tenant=alice").status_code == 401
        assert client.post("/api/auth/login", headers={"origin": "http://testserver"},
                           json={"username": "operator", "password": "fixture-password"}).status_code == 200
        result = client.get("/api/baoluo/product-template-usage?tenant=alice", headers={"x-baoluo-actor": "forged"})
        assert result.status_code == 200
        assert result.json() == {"templates": [], "tenants": []}
        assert len(calls) == 1


def test_feedback_bridge_signs_reads_and_triage_writes(tmp_path, monkeypatch):
    import httpx
    from app.routes import baoluo_routes

    admin_accounts.create_admin("operator", "fixture-password", "<bootstrap>")
    credential = tmp_path / "service-key"
    credential.write_text("fixture-key-with-at-least-thirty-two-characters", encoding="utf-8")
    monkeypatch.setattr(get_config().baoluo, "credential_file", str(credential))
    monkeypatch.setattr(get_config().baoluo, "admin_url", "http://127.0.0.1:9091/internal/admin/v1")
    calls = []

    def upstream(request):
        calls.append(request)
        assert request.headers["x-baoluo-actor"] == "operator"
        if request.method == "PUT":
            assert request.url.path == "/internal/admin/v1/feedback/triage"
            assert request.headers["if-match"] == '"rev"'
            return httpx.Response(200, json={"ok": True})
        assert request.url.path == "/internal/admin/v1/feedback/export"
        assert request.url.query == b"rating=negative"
        return httpx.Response(200, json={"items": []}, headers={"etag": '"rev"'})

    original = httpx.AsyncClient
    monkeypatch.setattr(baoluo_routes.httpx, "AsyncClient", lambda **kwargs: original(transport=httpx.MockTransport(upstream), **kwargs))
    with TestClient(app) as client:
        assert client.get("/api/baoluo/feedback/export?rating=negative").status_code == 401
        assert client.post("/api/auth/login", headers={"origin": "http://testserver"},
                           json={"username": "operator", "password": "fixture-password"}).status_code == 200
        exported = client.get("/api/baoluo/feedback/export?rating=negative")
        assert exported.status_code == 200 and exported.headers["etag"] == '"rev"'
        saved = client.put("/api/baoluo/feedback/triage", headers={"origin": "http://testserver", "if-match": '"rev"'},
                           json={"key": "alice/m:s1:a", "status": "confirmed", "tags": [], "remark": "", "expected": None})
        assert saved.status_code == 200
        assert len(calls) == 2


def test_template_names_bridge_forwards_signed_writes(tmp_path, monkeypatch):
    import httpx
    from app.routes import baoluo_routes

    admin_accounts.create_admin("operator", "fixture-password", "<bootstrap>")
    credential = tmp_path / "service-key"
    credential.write_text("fixture-key-with-at-least-thirty-two-characters", encoding="utf-8")
    monkeypatch.setattr(get_config().baoluo, "credential_file", str(credential))
    monkeypatch.setattr(get_config().baoluo, "admin_url", "http://127.0.0.1:9091/internal/admin/v1")
    calls = []

    def upstream(request):
        calls.append(request)
        assert request.method == "PUT"
        assert request.url.path == "/internal/admin/v1/product-template-names/shelves/shomarne/it-cap"
        assert request.headers["if-match"] == '"r1"'
        assert request.headers["x-baoluo-actor"] == "operator"
        return httpx.Response(200, json={"ok": True})

    original = httpx.AsyncClient
    monkeypatch.setattr(baoluo_routes.httpx, "AsyncClient", lambda **kwargs: original(transport=httpx.MockTransport(upstream), **kwargs))
    with TestClient(app) as client:
        assert client.post("/api/auth/login", headers={"origin": "http://testserver"},
                           json={"username": "operator", "password": "fixture-password"}).status_code == 200
        result = client.put("/api/baoluo/product-template-names/shelves/shomarne/it-cap",
                            headers={"origin": "http://testserver", "if-match": '"r1"'}, json={"name": "型麦-IT帽"})
        assert result.status_code == 200
        assert len(calls) == 1


def test_luopan_backfill_bridge_authenticates_and_signs_job_requests(tmp_path, monkeypatch):
    import httpx
    from app.routes import baoluo_routes

    admin_accounts.create_admin("operator", "fixture-password", "<bootstrap>")
    credential = tmp_path / "service-key"
    credential.write_text("fixture-key-with-at-least-thirty-two-characters", encoding="utf-8")
    monkeypatch.setattr(get_config().baoluo, "credential_file", str(credential))
    monkeypatch.setattr(get_config().baoluo, "admin_url", "http://127.0.0.1:9091/internal/admin/v1")
    calls = []

    def upstream(request):
        calls.append(request)
        assert request.headers["x-baoluo-actor"] == "operator"
        assert len(request.headers["x-baoluo-signature"]) == 64
        if request.method == "POST":
            assert request.url.path == "/internal/admin/v1/settings/luopan/main/backfill"
            assert request.headers["if-match"] == '"rev"'
            assert request.content == b'{"user":"alice","fingerprint":"fixture"}'
        else:
            assert request.url.path == "/internal/admin/v1/settings/luopan/backfill/job1"
        return httpx.Response(200, json={"ok": True, "job": {"id": "job1"}})

    original = httpx.AsyncClient
    monkeypatch.setattr(baoluo_routes.httpx, "AsyncClient", lambda **kwargs: original(transport=httpx.MockTransport(upstream), **kwargs))
    with TestClient(app) as client:
        assert client.post("/api/baoluo/settings/luopan/main/backfill", headers={"origin": "http://testserver"}, json={"user": "alice"}).status_code == 401
        assert client.post("/api/auth/login", headers={"origin": "http://testserver"},
                           json={"username": "operator", "password": "fixture-password"}).status_code == 200
        started = client.post("/api/baoluo/settings/luopan/main/backfill",
                              headers={"origin": "http://testserver", "if-match": '"rev"', "x-baoluo-actor": "forged"}, json={"user": "alice", "fingerprint": "fixture"})
        assert started.status_code == 200 and started.json()["job"]["id"] == "job1"
        assert client.get("/api/baoluo/settings/luopan/backfill/job1").status_code == 200
        assert len(calls) == 2


def test_luopan_recovery_bridge_is_narrow_and_authenticated(monkeypatch, tmp_path):
    import httpx
    from app.routes import baoluo_routes

    admin_accounts.create_admin("operator", "fixture-password", "<bootstrap>")
    credential = tmp_path / "service-key"
    credential.write_text("fixture-key-with-at-least-thirty-two-characters", encoding="utf-8")
    monkeypatch.setattr(get_config().baoluo, "credential_file", str(credential))
    monkeypatch.setattr(get_config().baoluo, "admin_url", "http://127.0.0.1:9091/internal/admin/v1")
    calls = []
    def upstream(request):
        calls.append((request.method, request.url.path, request.headers["x-baoluo-actor"]))
        return httpx.Response(200, json={"ok": True})
    original = httpx.AsyncClient
    monkeypatch.setattr(baoluo_routes.httpx, "AsyncClient", lambda **kwargs: original(transport=httpx.MockTransport(upstream), **kwargs))
    with TestClient(app) as client:
        assert client.get('/api/baoluo/luopan/holds').status_code == 401
        assert client.post('/api/auth/login', headers={'origin': 'http://testserver'}, json={'username': 'operator', 'password': 'fixture-password'}).status_code == 200
        assert client.post('/api/baoluo/luopan/holds/recover', json={}).status_code == 403
        assert client.get('/api/baoluo/luopan/holds').status_code == 200
        assert client.post('/api/baoluo/luopan/holds/recover', headers={'origin': 'http://testserver', 'if-match': '"rev"'}, json={}).status_code == 200
        assert client.get('/api/baoluo/luopan/arbitrary').status_code == 404
        assert client.post('/api/baoluo/luopan/holds', headers={'origin': 'http://testserver'}, json={}).status_code == 404
        assert calls == [('GET', '/internal/admin/v1/luopan/holds', 'operator'), ('POST', '/internal/admin/v1/luopan/holds/recover', 'operator')]


@pytest.fixture(autouse=True)
def local_database(tmp_path):
    for module in (authdb, db):
        if module._conn:
            module._conn.close()
        module._conn = None
    get_config().database.path = str(tmp_path / "console.db")
    yield
    for module in (authdb, db):
        if module._conn:
            module._conn.close()
        module._conn = None


def test_independent_admins_revoke_sessions_and_protect_last_admin():
    conn = authdb.db()
    conn.execute("INSERT INTO console_session (token_hash,username,created_at,last_seen_at,expires_at) VALUES (?,?,0,0,9999999999)", (authdb._hash_token("legacy-business-cookie"), "operator"))
    conn.commit()
    admin_accounts.create_admin("operator", "first-secret-password", "<bootstrap>", bootstrap=True)
    assert authdb.get_session_username("legacy-business-cookie") is None
    with pytest.raises(ValueError):
        admin_accounts.create_admin("other", "other-secret-password", "<bootstrap>", bootstrap=True)
    assert auth.login("business-admin", "anything", "127.0.0.1") is None
    token = auth.login("operator", "first-secret-password", "127.0.0.1")
    epoch = admin_accounts.authenticate("operator", "first-secret-password")
    assert authdb.get_session_username(token) == "operator"
    with pytest.raises(ValueError, match="最后"):
        admin_accounts.update_admin("operator", "operator", enabled=False)
    admin_accounts.update_admin("operator", "operator", password="replacement-password")
    assert authdb.create_session("stale-authentication", "operator", 3600, None, None, epoch) is False
    assert authdb.get_session_username(token) is None
    assert auth.login("operator", "first-secret-password", "127.0.0.1") is None
    token = auth.login("operator", "replacement-password", "127.0.0.1")
    admin_accounts.create_admin("second", "second-secret-password", "operator")
    admin_accounts.update_admin("operator", "second", enabled=False)
    assert authdb.get_session_username(token) is None
    assert auth.login("operator", "replacement-password", "127.0.0.1") is None


def test_console_is_available_with_gateway_and_postgres_down():
    admin_accounts.create_admin("operator", "first-secret-password", "<bootstrap>")
    get_config().baoluo.credential_file = str(Path(get_config().database.path).parent / "key")
    Path(get_config().baoluo.credential_file).write_text("test-key-with-at-least-thirty-two-characters")
    get_config().baoluo.admin_url = "http://127.0.0.1:1/internal/admin/v1"
    with TestClient(app) as client:
        assert client.get("/api/projects").status_code == 401
        assert client.get("/api/projects", headers={"x-console-token":"legacy"}).status_code == 401
        assert client.post("/api/auth/login", json={"username":"operator", "password":"first-secret-password"}).status_code == 403
        headers = {"origin":"http://testserver"}
        assert client.post("/api/auth/login", headers=headers, json={"username":"operator", "password":"first-secret-password"}).status_code == 200
        assert client.get("/api/projects").status_code == 200
        assert client.get("/api/baoluo/status").status_code == 503
        assert client.put("/api/admins/operator", headers={"origin":"http://evil.invalid"}, json={"password":"new-secret-password"}).status_code == 403
        assert client.get("/api/admins").status_code == 200
        assert "password" not in client.get("/api/admins").text
        assert client.get("/api/baoluo/%2e%2e/auth/me").status_code == 404
        db.record_operation("ailab", "gateway", "start", True, "started", "operator")
        assert db.recent_operations()[0]["username"] == "operator"
        assert client.put("/api/admins/operator", headers=headers, json={"password":"new-secret-password"}).status_code == 200
        assert client.get("/api/projects").status_code == 401
