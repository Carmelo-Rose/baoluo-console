import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "console"))
os.environ.setdefault("CONSOLE_PROJECTS", str(Path(__file__).resolve().parents[1] / "console/projects.yaml"))
os.environ.setdefault("CONSOLE_CONFIG", str(Path(tempfile.mkdtemp()) / "missing.yaml"))

import pytest
from fastapi.testclient import TestClient
from app import admin_accounts
from app.config import get_config
from app.main import app

ORIGIN = {"origin": "http://testserver"}


def write_tenant_fixture(root: Path, now_ms: int) -> None:
    session = root / "alice" / "sessions" / "--proj--" / "session-1"
    session.mkdir(parents=True)
    events = [
        {"type": "session", "version": 4, "id": "session-1", "createdAt": now_ms, "isSeeded": False, "delegationDepth": 0, "agentPreset": "standard"},
        {"type": "turn/start", "seq": 1, "time": now_ms + 1, "data": {"turn": 1}},
        {"type": "user/message", "seq": 2, "time": now_ms + 2, "data": {"source": {"kind": "user"}, "content": [{"type": "text", "text": "不会被统计的内容"}]}},
        {"type": "request/header", "seq": 3, "time": now_ms + 3, "data": {"header": {"config": {"provider": "deepseek", "model": "deepseek-flash"}}}},
        {"type": "tool/call", "seq": 4, "time": now_ms + 4, "data": {"callId": "c1", "name": "product_set", "arguments": "{}"}},
        {"type": "tool/result", "seq": 5, "time": now_ms + 5, "data": {"message": {"toolCallId": "c1", "isError": True}}},
    ]
    (session / "session.v4.jsonl").write_text("\n".join(json.dumps(e, ensure_ascii=False) for e in events) + "\n", encoding="utf-8")
    histories = {
        "alice": {
            "j1": {"createdAt": now_ms, "model": {"model": "gpt-image-2.5"}, "snapshot": {"succeeded": 1}},
        },
        "bob": {
            "j1": {"createdAt": now_ms, "model": {"model": "gpt-image-2.5"}, "aspectRatio": "3:4",
                   "snapshot": {"succeeded": 2, "failed": 0,
                                "slots": [{"model": {"model": "retry-model"}}],
                                "referenceModels": [{"model": "reference-model", "status": "succeeded"}]}},
            "j2": {"createdAt": now_ms, "model": {"model": "gpt-image-2.5"}, "snapshot": {"succeeded": 0, "failed": 1}},
            "j3": {"createdAt": now_ms - 86_400_000, "snapshot": {"model": "legacy-model", "succeeded": 3}},
            "j4": {"createdAt": now_ms, "snapshot": {"succeeded": 1}},
            "j5": {"createdAt": now_ms, "model": {"model": "zero-model"}, "snapshot": {"succeeded": 0, "failed": 1}},
            "j6": {"createdAt": now_ms, "model": {"model": "  "}, "snapshot": {"model": "legacy-space", "succeeded": 0}},
            "j7": {"createdAt": now_ms, "model": {"model": ""}, "snapshot": {"model": " ", "succeeded": 0}},
            "j8": {"createdAt": now_ms, "model": {"model": "missing-output"}},
        },
    }
    for user, jobs in histories.items():
        storages = root / user / "storages"
        storages.mkdir(parents=True)
        (storages / "image2_history.json").write_text(
            json.dumps({"unit": {"name": "image2_history", "version": 2}, "tables": {"jobs": jobs}}), encoding="utf-8"
        )
    clicked = root / "alice" / "storages"
    clicked.mkdir(parents=True, exist_ok=True)
    outside = now_ms - 200 * 86_400_000
    lines = [
        {"v": 1, "at": now_ms, "plugin": "image2", "action": "storyboard", "target": "job_abc"},
        {"v": 1, "at": now_ms, "plugin": "image2", "action": "retry", "target": "job_abc"},
        {"v": 1, "at": now_ms, "plugin": "image2", "action": "edit", "target": "job_abc"},
        {"v": 1, "at": now_ms, "plugin": "image2", "action": "storyboard", "target": "job_abc"},
        {"v": 1, "at": outside, "plugin": "image2", "action": "download"},
        {"v": 1, "at": now_ms, "plugin": "image2", "action": "edit", "target": "bad target"},
        {"v": 1, "at": now_ms, "plugin": "image2", "action": "edit", "prompt": "不会被统计的提示词"},
    ]
    text = "".join(json.dumps(line, ensure_ascii=False) + "\n" for line in lines) + "not json\n"
    (clicked / "ui_actions.jsonl").write_text(text, encoding="utf-8")


@pytest.mark.skipif(shutil.which("node") is None, reason="node is required for the usage scanner")
def test_usage_scan_requires_login_runs_the_scanner_and_serves_the_cached_report(tmp_path, monkeypatch):
    admin_accounts.create_admin("usage-admin", "fixture-password", "<bootstrap>")
    root = tmp_path / "tenants"
    now_ms = int(time.time() * 1000)
    write_tenant_fixture(root, now_ms)
    usage = get_config().usage
    monkeypatch.setattr(usage, "tenant_root", str(root))
    monkeypatch.setattr(usage, "cache_file", str(tmp_path / "cache" / "usage-report.json"))

    with TestClient(app) as client:
        assert client.get("/api/usage").status_code == 401
        assert client.post("/api/auth/login", headers=ORIGIN,
                           json={"username": "usage-admin", "password": "fixture-password"}).status_code == 200
        assert client.post("/api/usage/refresh", headers={"origin": "http://evil.invalid"}).status_code == 403

        started = client.post("/api/usage/refresh", headers=ORIGIN).json()
        assert started["started"] is True
        deadline = time.time() + 60
        body = client.get("/api/usage").json()
        while body["status"]["running"] and time.time() < deadline:
            time.sleep(0.2)
            body = client.get("/api/usage").json()

        assert body["status"]["error"] == ""
        report = body["report"]
        assert report["version"] == 1
        tenants = {t["user"]: t for t in report["tenants"]}
        assert tenants["alice"]["totals"]["userMessages"] == 1
        assert tenants["alice"]["totals"]["toolErrors"] == 1
        assert ["tool", "product_set", 1, 1] in tenants["alice"]["features"]
        assert report["categories"]["ui"] == "界面操作"
        assert ["ui", "image2/storyboard", 2, 0] in tenants["alice"]["features"]
        assert ["ui", "image2/retry", 1, 0] in tenants["alice"]["features"]
        assert ["ui", "image2/edit", 1, 0] in tenants["alice"]["features"]
        assert all(feature[1] != "image2/download" for feature in tenants["alice"]["features"])
        dumped = json.dumps(report, ensure_ascii=False)
        assert "job_abc" not in dumped
        assert "不会被统计的提示词" not in dumped
        assert "bad target" not in dumped
        assert ["model", "deepseek/deepseek-flash", 1, 0] in tenants["alice"]["features"]
        assert report["categories"]["image2ModelImages"] == "Image2模型出图"
        assert tenants["bob"]["totals"]["image2Images"] == 6
        assert ["image2Model", "gpt-image-2.5", 2, 1] in tenants["bob"]["features"]
        assert ["image2ModelImages", "gpt-image-2.5", 2, 0] in tenants["bob"]["features"]
        assert ["image2Model", "legacy-model", 1, 0] in tenants["bob"]["features"]
        assert ["image2ModelImages", "legacy-model", 3, 0] in tenants["bob"]["features"]
        assert ["image2ModelImages", "未知模型", 1, 0] in tenants["bob"]["features"]
        assert ["image2ModelImages", "zero-model", 0, 0] in tenants["bob"]["features"]
        assert ["image2ModelImagesMissing", "missing-output", 1, 0] in tenants["bob"]["features"]
        assert not any(row[:2] == ["image2ModelImages", "missing-output"] for row in tenants["bob"]["features"])
        assert ["image2Model", "legacy-space", 1, 1] in tenants["bob"]["features"]
        assert ["image2Model", "未知模型", 2, 1] in tenants["bob"]["features"]
        assert ["image2ModelImages", "gpt-image-2.5", 1, 0] in tenants["alice"]["features"]
        assert all(feature[1] not in {"retry-model", "reference-model"} for feature in tenants["bob"]["features"])
        assert len(tenants["bob"]["days"]) == 2
        assert len(tenants["alice"]["days"]) == 1
        assert "不会被统计的内容" not in json.dumps(report, ensure_ascii=False)
        assert (tmp_path / "cache" / "usage-report.json").exists()
        operations = client.get("/api/operations?limit=5").json()
        assert any(op["project_id"] == "usage" and op["username"] == "usage-admin" for op in operations)


def test_usage_reports_unconfigured_without_starting_a_scan(monkeypatch):
    from app.usage import scanner
    monkeypatch.setattr(get_config().usage, "tenant_root", "")
    assert scanner.status()["configured"] is False
    assert scanner.trigger() is False
