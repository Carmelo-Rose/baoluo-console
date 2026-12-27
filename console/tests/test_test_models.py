"""Run directly with the Console PYTHONPATH; all writes use temporary fixtures."""
import concurrent.futures
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
_SANDBOX = tempfile.TemporaryDirectory(prefix="test-models-suite-")
_SANDBOX_PATH = Path(_SANDBOX.name)
_CONFIG = _SANDBOX_PATH / "config.yaml"
_CONFIG.write_text(json.dumps({
    "database": {"path": str(_SANDBOX_PATH / "console.db")},
    "logging": {"file": str(_SANDBOX_PATH / "console.log")},
}), encoding="utf-8")
_PROJECTS = _SANDBOX_PATH / "projects.yaml"
_PROJECTS.write_text('{"hosts":{},"projects":[]}', encoding="utf-8")
os.environ["CONSOLE_CONFIG"] = str(_CONFIG)
os.environ["CONSOLE_PROJECTS"] = str(_PROJECTS)
os.environ["DATABASE_URL"] = "postgresql://invalid-host/does-not-exist"

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from app import admin_accounts, auth, authdb
from app.main import require_write_origin
from app.routes import auth_routes, test_models as models


class TestIsolatedModels(unittest.TestCase):
    def test_storage_directory_can_be_configured(self):
        with tempfile.TemporaryDirectory(prefix="test-models-config-") as root:
            with patch.dict(os.environ, {"BAOLUO_TEST_MODELS_DIR": root}):
                self.assertEqual(models._configured_data_dir(), Path(root))

    @classmethod
    def setUpClass(cls):
        admin_accounts.create_admin("test-operator", "fixture-password-only", "<bootstrap>")
        cls.app = FastAPI()
        cls.app.middleware("http")(require_write_origin)
        cls.app.include_router(auth_routes.router)
        cls.app.include_router(models.router)

    @classmethod
    def tearDownClass(cls):
        if authdb._conn is not None:
            authdb._conn.close()
            authdb._conn = None
        for handler in list(logging.getLogger().handlers):
            if isinstance(handler, logging.FileHandler):
                logging.getLogger().removeHandler(handler)
                handler.close()
        _SANDBOX.cleanup()

    def setUp(self):
        self.fixture = tempfile.TemporaryDirectory(prefix="test-models-state-")
        self.path = Path(self.fixture.name)
        self.patch = patch.object(models, "DATA_DIR", self.path)
        self.patch.start()
        self.client = TestClient(self.app)
        result = self.client.post("/api/auth/login", headers={"origin": "http://testserver"},
                                  json={"username": "test-operator", "password": "fixture-password-only"})
        self.assertEqual(result.status_code, 200)

    def tearDown(self):
        self.client.close()
        self.patch.stop()
        self.fixture.cleanup()

    def get(self):
        response = self.client.get("/api/test-models")
        self.assertEqual(response.status_code, 200, response.text)
        return response

    def put(self, path, body, etag=None, **headers):
        headers["origin"] = "http://testserver"
        if etag is not None:
            headers["if-match"] = etag
        return self.client.put("/api/test-models/" + path, content=json.dumps(body), headers=headers)

    def credential(self):
        response = self.put("credential", {"apiKey": "fixture-only-key"}, self.get().headers["etag"])
        self.assertEqual(response.status_code, 200)
        return response

    def test_actual_session_origin_and_revocation(self):
        anonymous = TestClient(self.app)
        for verb, path in (("get", ""), ("put", "/route"), ("put", "/credential")):
            response = getattr(anonymous, verb)("/api/test-models" + path,
                                               headers={"origin": "http://testserver"})
            self.assertEqual(response.status_code, 401)
        tag = self.get().headers["etag"]
        body = {"slot": "conversation", "model": None}
        self.assertEqual(self.client.put("/api/test-models/route", json=body,
                                         headers={"if-match": tag}).status_code, 403)
        self.assertEqual(self.put("route", body, tag, **{"sec-fetch-site": "cross-site"}).status_code, 403)
        token = self.client.cookies.get(auth.SESSION_COOKIE_NAME)
        authdb.delete_session(token)
        self.assertEqual(self.client.get("/api/test-models").status_code, 401)
        anonymous.close()

    def test_contract_catalog_and_no_production_fallback(self):
        result = self.get()
        self.assertTrue(result.headers["etag"].startswith('"test-models-'))
        self.assertEqual(result.headers["cache-control"], "no-store")
        self.assertEqual(result.json()["routes"], dict.fromkeys(models.SLOTS))
        self.assertFalse(result.json()["credentialConfigured"])
        self.assertFalse((self.path / models.KEY_FILE).exists())
        gateway = ROOT.parent / "gateway/src/admin-models.ts"
        source = gateway.read_text(encoding="utf-8")
        def parse_catalog(name):
            block = re.search(r"export const " + name + r" = \[(.*?)\] as const", source, re.S).group(1)
            return [{"id": model_id, "capabilities": re.findall(r"'([^']+)'", capabilities)}
                    for model_id, capabilities in re.findall(
                        r"\{ id: '([^']+)', capabilities: \[([^\]]+)\] \}", block)]
        self.assertEqual(result.json()["models"], parse_catalog("PLAN_MODEL_CATALOG"))
        self.assertEqual(result.json()["endpoint"],
                         re.search(r"QIANWEN_PLAN_ENDPOINT = '([^']+)'", source).group(1))
        providers = {entry["id"]: entry for entry in result.json()["providers"]}
        self.assertEqual(list(providers), ["qianwen-plan", "openai"])
        self.assertEqual(providers["qianwen-plan"]["models"], parse_catalog("PLAN_MODEL_CATALOG"))
        self.assertEqual(providers["qianwen-plan"]["endpoint"], result.json()["endpoint"])
        self.assertEqual(providers["openai"]["endpoint"], models.OPENAI_ENDPOINT)
        self.assertEqual(providers["openai"]["models"], parse_catalog("OPENAI_MODEL_CATALOG"))
        self.assertEqual(providers["openai"]["models"], models.OPENAI_MODEL_CATALOG)
        self.assertFalse(providers["openai"]["credentialConfigured"])
        slots = re.search(r"MODEL_SLOTS = \[([^\]]+)\]", source).group(1)
        self.assertEqual(list(models.SLOTS), re.findall(r"'([^']+)'", slots))
        # Preprovisioned policy without marker is valid.
        (self.path / models.POLICY_FILE).write_text(
            json.dumps({"version": 1, "routes": dict.fromkeys(models.SLOTS)}), encoding="utf-8")
        self.assertEqual(self.get().json()["routes"], dict.fromkeys(models.SLOTS))

    def test_key_route_capability_and_null_restore(self):
        initial = self.get().headers["etag"]
        body = {"slot": "conversation", "model": "qwen3.8-max"}
        self.assertEqual(self.put("route", body, initial).status_code, 409)
        result = self.credential()
        self.assertNotIn("fixture-only-key", result.text)
        self.assertTrue(result.json()["credentialConfigured"])
        self.assertNotEqual(result.headers["etag"], initial)
        self.assertEqual((self.path / models.KEY_FILE).read_text(), "fixture-only-key")
        tag = result.headers["etag"]
        self.assertEqual(self.put("route", {"slot": "videoToPrompt", "model": "qwen3.8-27b"}, tag).status_code, 422)
        self.assertEqual(self.put("route", {"slot": "imageToPrompt", "model": "kimi-k3"}, tag).status_code, 422)
        saved = self.put("route", body, tag)
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(saved.json()["routes"]["conversation"], {"provider": "qianwen-plan", "model": "qwen3.8-max"})
        restored = self.put("route", {"slot": "conversation", "model": None}, saved.headers["etag"])
        self.assertEqual(restored.status_code, 200)
        self.assertIsNone(restored.json()["routes"]["conversation"])
        self.assertEqual(json.loads((self.path / models.POLICY_FILE).read_text())["version"], 1)

    def test_plan_provider_has_its_own_key_and_catalog(self):
        tag = self.get().headers["etag"]
        plan = {"slot": "imageToPrompt", "model": "qwen3.8-flash", "provider": "qianwen-plan"}
        self.assertEqual(self.put("route", plan, tag).status_code, 409)
        self.assertEqual(self.put("route", {**plan, "provider": "other"}, tag).status_code, 422)
        self.assertEqual(self.put("route", {**plan, "provider": "qianwen"}, tag).status_code, 422)
        saved = self.put("credential", {"apiKey": "fixture-plan-key"}, tag)
        self.assertEqual(saved.status_code, 200)
        self.assertNotIn("fixture-plan-key", saved.text)
        self.assertEqual((self.path / models.KEY_FILE).read_text(), "fixture-plan-key")
        tag = saved.headers["etag"]
        # Platform-only and text-only models cannot fill an image slot. qwen4-max can.
        self.assertEqual(self.put("route", {**plan, "model": "qwen3.8-omni-flash"}, tag).status_code, 422)
        self.assertEqual(self.put("route", {**plan, "model": "glm-5.3"}, tag).status_code, 422)
        routed = self.put("route", {**plan, "model": "qwen4-max"}, tag)
        self.assertEqual(routed.status_code, 200)
        self.assertEqual(routed.json()["routes"]["imageToPrompt"], {"provider": "qianwen-plan", "model": "qwen4-max"})
        omitted = self.put("route", {"slot": "conversation", "model": "qwen3.8-max"}, routed.headers["etag"])
        self.assertEqual(omitted.json()["routes"]["conversation"], {"provider": "qianwen-plan", "model": "qwen3.8-max"})

    def test_openai_managed_models_are_conversation_only_and_keep_separate_key(self):
        tag = self.get().headers["etag"]
        route = {"slot": "conversation", "model": "gpt-6.1-terra", "provider": "openai"}
        self.assertEqual(self.put("route", route, tag).status_code, 409)
        key_saved = self.put("credential", {"apiKey": "fixture-openai-key", "provider": "openai"}, tag)
        self.assertEqual(key_saved.status_code, 200)
        self.assertNotIn("fixture-openai-key", key_saved.text)
        self.assertTrue(key_saved.json()["providers"][1]["credentialConfigured"])
        self.assertEqual((self.path / ".openai-managed-api-key").read_text(), "fixture-openai-key")
        self.assertFalse((self.path / models.KEY_FILE).exists())

        tag = key_saved.headers["etag"]
        for model in ("gpt-6-luna", "gpt-6.1-terra", "gpt-6.3-astra"):
            route["model"] = model
            assigned = self.put("route", route, tag)
            self.assertEqual(assigned.status_code, 200)
            tag = assigned.headers["etag"]
        self.assertEqual(assigned.json()["routes"]["conversation"],
                         {"provider": "openai", "model": "gpt-6.3-astra"})
        for slot in ("imageToPrompt", "videoToPrompt", "dewuJudge", "complianceVision", "productAngle"):
            blocked = self.put("route", {"slot": slot, "model": "gpt-6-luna", "provider": "openai"}, assigned.headers["etag"])
            self.assertEqual(blocked.status_code, 422, slot)

    def test_removed_platform_route_stays_readable(self):
        policy = {"version": 1, "routes": dict.fromkeys(models.SLOTS)}
        policy["routes"]["conversation"] = {"provider": "qianwen", "model": "qwen3.8-max"}
        (self.path / models.POLICY_FILE).write_text(json.dumps(policy), encoding="utf-8")
        loaded = self.get()
        self.assertEqual(loaded.json()["routes"]["conversation"], {"provider": "qianwen", "model": "qwen3.8-max"})
        self.assertEqual([item["id"] for item in loaded.json()["providers"]], ["qianwen-plan"])

    def test_etag_missing_stale_and_concurrent_requests(self):
        current = self.credential().headers["etag"]
        body = {"slot": "conversation", "model": "qwen3.8-max"}
        self.assertEqual(self.put("route", body).status_code, 428)
        self.assertEqual(self.put("route", body, '"production-tag"').status_code, 412)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.put("route", body, current), range(2)))
        self.assertEqual(sorted(result.status_code for result in results), [200, 412])
        self.assertNotEqual(self.get().headers["etag"], current)

    def test_cross_process_compare_and_swap(self):
        current = self.credential().headers["etag"]
        script = (
            "import warnings; warnings.filterwarnings('ignore', category=UserWarning); "
            "import sys; from pathlib import Path; from fastapi import HTTPException; "
            "from app.routes import test_models as m; m.DATA_DIR=Path(sys.argv[1]); "
            "\ntry:\n r=m._operate(sys.argv[2],('route',{'slot':sys.argv[3],'model':'qwen3.8-max'})); print(r.status_code)"
            "\nexcept HTTPException as e: print(e.status_code)"
        )
        children = [subprocess.Popen([sys.executable, "-c", script, str(self.path), current, slot],
                                     cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                    for slot in ("conversation", "imageToPrompt")]
        results = [child.communicate(timeout=20) for child in children]
        self.assertEqual(sorted(int(out.strip()) for out, err in results if not err.strip()), [200, 412])
        for child in children:
            self.assertEqual(child.returncode, 0)

    def test_input_errors_never_echo_credential(self):
        tag = self.get().headers["etag"]
        for key in ("", "fixture-secret\ninjected", "\0fixture-secret", "\ud800", 23, None, "x" * 4097):
            result = self.put("credential", {"apiKey": key}, tag)
            self.assertEqual(result.status_code, 422)
            self.assertNotIn("fixture-secret", result.text)
        for body in ({"slot": [], "model": None}, {"slot": "unknown", "model": None},
                     {"slot": "conversation", "model": {}}, {"slot": "conversation"},
                     {"slot": "conversation", "model": None, "extra": True}):
            self.assertEqual(self.put("route", body, tag).status_code, 422)
        for raw in ('{"apiKey":"fixture-secret","apiKey":"other"}', "{", "[" * 1200 + "]" * 1200):
            result = self.client.put("/api/test-models/credential", content=raw,
                                     headers={"origin": "http://testserver", "if-match": tag})
            self.assertEqual(result.status_code, 422)
            self.assertNotIn("fixture-secret", result.text)
        self.assertEqual(self.client.put("/api/test-models/credential", content="x" * 20001,
                                         headers={"origin": "http://testserver", "if-match": tag}).status_code, 413)

    def test_missing_directory_corrupt_and_missing_initialized_policy_fail_closed(self):
        with patch.object(models, "DATA_DIR", self.path / "missing"):
            self.assertEqual(self.client.get("/api/test-models").status_code, 503)
            self.assertFalse((self.path / "missing").exists())
        self.credential()
        policy = self.path / models.POLICY_FILE
        valid = policy.read_bytes()
        for invalid in (b"not-json", b'{"version":1,"routes":{}}',
                        json.dumps({"version": 1, "routes": dict.fromkeys(models.SLOTS, {"provider": "qianwen", "model": None})}).encode()):
            policy.write_bytes(invalid)
            self.assertEqual(self.client.get("/api/test-models").status_code, 503)
        policy.write_bytes(valid)
        (self.path / models.KEY_FILE).write_bytes(b"\xff")
        result = self.client.get("/api/test-models")
        self.assertEqual(result.status_code, 503)
        self.assertNotIn("fixture-only-key", result.text)
        (self.path / models.KEY_FILE).unlink()
        policy.unlink()
        self.assertEqual(self.client.get("/api/test-models").status_code, 503)

    def test_linked_and_nonregular_files_are_rejected(self):
        outside = self.path / 'unrelated-fixture'
        outside.write_text('fixture-only-key', encoding='utf-8')
        key = self.path / models.KEY_FILE
        os.link(outside, key)
        self.assertEqual(self.client.get('/api/test-models').status_code, 503)
        self.assertEqual(outside.read_text(), 'fixture-only-key')
        key.unlink()
        key.mkdir()
        self.assertEqual(self.client.get('/api/test-models').status_code, 503)
        key.rmdir()
        (self.path / models.REVISION_FILE).write_text('malformed', encoding='utf-8')
        self.assertEqual(self.client.get('/api/test-models').status_code, 503)
    def test_atomic_failure_retains_old_file_and_cleans_temp(self):
        current = self.credential().headers["etag"]
        policy = self.path / models.POLICY_FILE
        old = policy.read_bytes()
        replace = os.replace

        def fail_policy(source, destination):
            if Path(destination).name == models.POLICY_FILE:
                raise OSError("simulated replace failure")
            return replace(source, destination)

        with patch.object(models.os, "replace", side_effect=fail_policy):
            response = self.put("route", {"slot": "conversation", "model": "qwen3.8-max"}, current)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(policy.read_bytes(), old)
        self.assertFalse(list(self.path.glob("*.tmp")))
        self.assertNotEqual(self.get().headers["etag"], current)


if __name__ == "__main__":
    unittest.main(verbosity=2)
