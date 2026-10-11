"""Check fake lab configuration and Console signing locally, without network I/O."""
import ast
import asyncio
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import sys
import tempfile

import httpx
import yaml

ROOT = Path(__file__).resolve().parents[1]

def check(lab):
    config = yaml.safe_load((ROOT / "console/config.example.yaml").read_text(encoding="utf-8"))
    config["database"]["path"] = str(lab / "console.db")
    config["logging"]["file"] = str(lab / "app.log")
    # Public, disposable test fixture; never a production credential.
    service_key = "fixture-key-with-at-least-thirty-two-characters"
    key_file = lab / "fixture-service-key"
    key_file.write_text(service_key, encoding="utf-8")
    config["baoluo"]["credential_file"] = str(key_file)
    config_file = lab / "fixture-config.yaml"
    config_file.write_text(yaml.safe_dump(config), encoding="utf-8")
    os.environ["CONSOLE_CONFIG"] = str(config_file)
    os.environ["CONSOLE_PROJECTS"] = str(ROOT / "console/projects.example.yaml")
    os.environ["CONSOLE_TASKS_CONFIG"] = str(ROOT / "console/tasks.example.yaml")
    sys.path.insert(0, str(ROOT / "console"))
    from app.config import AppConfig
    from app.registry import Registry
    AppConfig.model_validate(config)
    Registry.model_validate(yaml.safe_load((ROOT / "console/projects.example.yaml").read_text(encoding="utf-8")))
    gateway = yaml.safe_load((ROOT / "integration/gateway.example.yaml").read_text(encoding="utf-8"))
    assert gateway["listen"]["host"] == "127.0.0.1"
    assert gateway["internalAdmin"]["host"] == "127.0.0.1"
    assert ":19091/" in config["baoluo"]["admin_url"]
    for path in ROOT.rglob("*.py"):
        ast.parse(path.read_text(encoding="utf-8-sig"), filename=str(path))
    from app import admin_accounts, authdb
    from app.main import app
    from app.routes import baoluo_routes
    admin_accounts.create_admin("lab-admin", "fixture-password", "<test>", bootstrap=True)
    seen = []
    def upstream(request):
        assert request.url.host == "127.0.0.1"
        assert request.url.port == 19091
        assert request.url.path == "/internal/admin/v1/roles"
        assert request.headers["x-baoluo-actor"] == "lab-admin"
        signed = "\n".join((request.method, request.url.raw_path.decode("ascii"), "lab-admin", request.headers["x-baoluo-timestamp"], request.headers["x-baoluo-nonce"], hashlib.sha256(request.content).hexdigest(), request.headers.get("if-match", "")))
        expected = hmac.new(service_key.encode(), signed.encode(), hashlib.sha256).hexdigest()
        assert hmac.compare_digest(request.headers["x-baoluo-signature"], expected)
        seen.append(True)
        return httpx.Response(200, json={"roles": [], "users": []}, headers={"etag": "fixture-revision"})
    original_client = httpx.AsyncClient
    async def run():
        async with original_client(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:18090", headers={"Origin": "http://127.0.0.1:18090"}) as client:
            assert (await client.get("/api/baoluo/roles")).status_code == 401
            response = await client.post("/api/auth/login", json={"username": "lab-admin", "password": "fixture-password"})
            assert response.status_code == 200
            baoluo_routes.httpx.AsyncClient = lambda **kwargs: original_client(transport=httpx.MockTransport(upstream))
            try:
                response = await client.get("/api/baoluo/roles", headers={"x-baoluo-actor": "untrusted-browser-actor"})
                assert response.status_code == 200
                assert response.headers["etag"] == "fixture-revision"
                assert seen == [True]
            finally:
                baoluo_routes.httpx.AsyncClient = original_client
    try:
        asyncio.run(run())
    finally:
        if authdb._conn is not None:
            authdb._conn.close()
            authdb._conn = None
        logging.shutdown()
    print(json.dumps({"example_schema": "passed", "python_syntax": "passed", "unauthenticated_access": "rejected", "independent_fixture_login": "passed", "signed_bridge_and_browser_actor_override": "passed", "upstream": "MockTransport only", "network_requests": 0, "cloud_verification": "not run"}))

if __name__ == "__main__":
    temp_root = Path(tempfile.gettempdir()).resolve()
    with tempfile.TemporaryDirectory(prefix="baoluo-fixture-check-", dir=temp_root) as directory:
        lab = Path(directory).resolve()
        assert lab.parent == temp_root
        check(lab)
