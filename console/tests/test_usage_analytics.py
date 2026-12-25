"""使用分析第二期后端：WAL 只读快照、归档去重、上海日切天与 /api/usage/analytics。"""
from __future__ import annotations

import json
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from fastapi import FastAPI
from fastapi.testclient import TestClient
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

_sandbox = tempfile.TemporaryDirectory(prefix="usage-analytics-config-")
_root = Path(_sandbox.name)
(_root / "projects.yaml").write_text('{"hosts":{},"projects":[]}', encoding="utf-8")
(_root / "config.yaml").write_text(json.dumps({
    "database": {"path": str(_root / "console.db")},
    "logging": {"file": str(_root / "console.log")},
    "usage": {"tenant_root": str(_root / "tenants"), "interval_minutes": 60},
    "grsai": {"enabled": True, "credits_per_yuan": 20000},
}), encoding="utf-8")
os.environ["CONSOLE_PROJECTS"] = str(_root / "projects.yaml")
os.environ["CONSOLE_CONFIG"] = str(_root / "config.yaml")
os.environ["CONSOLE_TASKS_CONFIG"] = str(_root / "tasks.yaml")
(_root / "tasks.yaml").write_text("{}", encoding="utf-8")

from app import auth  # noqa: E402
from app.config import get_config  # noqa: E402
from app.routes import usage_routes  # noqa: E402
from app.usage import scanner as usage_scanner  # noqa: E402
from app import usage_analytics as ua  # noqa: E402
from app import grsai_collect as gc  # noqa: E402

SHANGHAI = timezone(timedelta(hours=8))
ORIGIN = {"Origin": "http://testserver"}


def _ms(year, month, day, hour=12, minute=0) -> int:
    return int(datetime(year, month, day, hour, minute, tzinfo=SHANGHAI).timestamp() * 1000)


def _create_analytics_db(path: Path, rows: list[dict], wal: bool = False) -> sqlite3.Connection | None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    if wal:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA wal_autocheckpoint=0")
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS analytics_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT UNIQUE,
            occurred_at INTEGER,
            received_at INTEGER,
            event_name TEXT,
            source TEXT,
            session_id TEXT,
            job_id TEXT,
            user_id TEXT,
            device_id TEXT,
            status TEXT,
            model TEXT,
            props_json TEXT
        );
    """)
    for row in rows:
        conn.execute(
            """INSERT INTO analytics_events (
                event_id, occurred_at, received_at, event_name, source, session_id,
                job_id, user_id, device_id, status, model, props_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                row["event_id"], row["occurred_at"], row.get("received_at", row["occurred_at"]),
                row["event_name"], row.get("source", "client"), row.get("session_id"),
                row.get("job_id"), row.get("user_id", "deepseek-user-should-not-be-member"),
                row.get("device_id"), row.get("status"), row.get("model"),
                json.dumps(row.get("props") or {}, ensure_ascii=False),
            ),
        )
    conn.commit()
    if wal:
        return conn
    conn.close()
    return None


def _tenant(root: Path, name: str) -> Path:
    home = root / name
    (home / "storages").mkdir(parents=True, exist_ok=True)
    return home


def _deny_directory_write(path: Path):
    """让目录真正不可写。Windows 上 chmod 不会形成写拒绝 ACL，改用 icacls。"""
    if os.name == "nt":
        user = os.environ.get("USERNAME") or os.getlogin()
        subprocess.run(
            ["icacls", str(path), "/deny", f"{user}:(OI)(CI)(WD,AD,WA)"],
            check=True, capture_output=True, text=True,
        )

        def restore() -> None:
            subprocess.run(
                ["icacls", str(path), "/remove:d", user],
                check=False, capture_output=True, text=True,
            )

        return restore
    bits = stat.S_IMODE(path.stat().st_mode)
    os.chmod(path, 0o555)

    def restore() -> None:
        os.chmod(path, bits)

    return restore


def _make_app() -> FastAPI:
    app = FastAPI()
    app.include_router(usage_routes.router)
    app.dependency_overrides[auth.require_session] = lambda: "operator"
    return app


class SnapshotTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fixture = tempfile.TemporaryDirectory(prefix="analytics-snap-")
        self.dir = Path(self.fixture.name)

    def tearDown(self) -> None:
        self.fixture.cleanup()

    def test_wal_uncheckpointed_rows_are_visible_via_readonly_backup(self) -> None:
        db = self.dir / "storages" / "analytics.sqlite"
        writer = _create_analytics_db(db, [{
            "event_id": "wal-1",
            "occurred_at": _ms(2026, 12, 25),
            "event_name": "image_gen.submit",
            "job_id": "job-wal",
            "props": {"entry": "canvas", "model": "gpt-image-2.5"},
        }], wal=True)
        self.assertIsNotNone(writer)
        try:
            self.assertTrue(Path(str(db) + "-wal").exists())
            dest = self.dir / "snap.sqlite"
            mode = ua.snapshot_analytics_db(db, dest)
            self.assertEqual(mode, "backup")
            events = ua.read_snapshot_events(dest)
            self.assertEqual([e["event_id"] for e in events], ["wal-1"])
            self.assertEqual(events[0]["job_id"], "job-wal")
        finally:
            writer.close()

    def test_readonly_dir_without_wal_can_still_be_snapshotted(self) -> None:
        db = self.dir / "analytics.sqlite"
        _create_analytics_db(db, [{
            "event_id": "imm-1",
            "occurred_at": _ms(2026, 12, 20),
            "event_name": "send_button_click",
            "props": {},
        }], wal=False)
        dest_dir = Path(tempfile.mkdtemp(prefix="analytics-imm-dest-"))
        dest = dest_dir / "snap-imm.sqlite"
        restore = _deny_directory_write(self.dir)
        try:
            self.assertFalse(ua._dir_writable(self.dir))
            mode = ua.snapshot_analytics_db(db, dest)
            self.assertIn(mode, {"backup", "immutable"})
            events = ua.read_snapshot_events(dest)
            self.assertEqual(events[0]["event_id"], "imm-1")
        finally:
            restore()
            for leftover in dest_dir.glob("*"):
                leftover.unlink()
            dest_dir.rmdir()

    def test_immutable_fallback_when_readonly_backup_fails_and_no_wal(self) -> None:
        db = self.dir / "analytics.sqlite"
        _create_analytics_db(db, [{
            "event_id": "imm-2",
            "occurred_at": _ms(2026, 12, 20),
            "event_name": "send_button_click",
            "props": {},
        }], wal=False)
        restore = _deny_directory_write(self.dir)
        dest_dir = Path(tempfile.mkdtemp(prefix="analytics-fallback-dest-"))
        dest = dest_dir / "snap.sqlite"
        try:
            self.assertFalse(ua._dir_writable(self.dir))
            with patch.object(ua, "_backup_readonly", side_effect=sqlite3.OperationalError("readonly")):
                mode = ua.snapshot_analytics_db(db, dest)
            self.assertEqual(mode, "immutable")
            self.assertEqual(ua.read_snapshot_events(dest)[0]["event_id"], "imm-2")
        finally:
            restore()
            for leftover in dest_dir.glob("*"):
                leftover.unlink()
            dest_dir.rmdir()

    def test_does_not_fallback_immutable_when_wal_exists_and_backup_fails(self) -> None:
        db = self.dir / "analytics.sqlite"
        writer = _create_analytics_db(db, [{
            "event_id": "wal-fail",
            "occurred_at": _ms(2026, 12, 21),
            "event_name": "image_gen.submit",
            "props": {},
        }], wal=True)
        dest = self.dir / "snap-no-fallback.sqlite"
        try:
            with patch.object(ua, "_backup_readonly", side_effect=sqlite3.OperationalError("busy")):
                with self.assertRaises(sqlite3.OperationalError):
                    ua.snapshot_analytics_db(db, dest)
        finally:
            writer.close()

    def test_does_not_use_immutable_when_wal_exists(self) -> None:
        db = self.dir / "analytics.sqlite"
        writer = _create_analytics_db(db, [{
            "event_id": "wal-keep",
            "occurred_at": _ms(2026, 12, 21),
            "event_name": "image_gen.completed",
            "job_id": "job-keep",
            "status": "succeeded",
            "props": {"job_id": "job-keep"},
        }], wal=True)
        try:
            dest = self.dir / "snap-wal.sqlite"
            mode = ua.snapshot_analytics_db(db, dest)
            self.assertEqual(mode, "backup")
            self.assertEqual(ua.read_snapshot_events(dest)[0]["event_id"], "wal-keep")
        finally:
            writer.close()


class ArchiveAndQueryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fixture = tempfile.TemporaryDirectory(prefix="analytics-archive-")
        self.base = Path(self.fixture.name)
        self.tenants = self.base / "tenants"
        self.tenants.mkdir()
        self.db_path = self.base / "console.db"
        self.cfg = get_config()
        self._orig_db = self.cfg.database.path
        self._orig_root = self.cfg.usage.tenant_root
        self.cfg.database.path = str(self.db_path)
        self.cfg.usage.tenant_root = str(self.tenants)
        ua.service.last_synced_at = None
        ua.service.error = ""
        usage_scanner.report = None

    def tearDown(self) -> None:
        self.cfg.database.path = self._orig_db
        self.cfg.usage.tenant_root = self._orig_root
        usage_scanner.report = None
        self.fixture.cleanup()

    def test_missing_analytics_db_degrades_without_error(self) -> None:
        home = _tenant(self.tenants, "alice")
        (home / "sessions").mkdir()
        report = ua.service.query(days=7)
        self.assertFalse(report["sources"]["hasAnalyticsData"])
        self.assertEqual(report["retention"]["cohorts"], [])
        self.assertEqual(report["funnel"]["imageGen"]["steps"][0]["jobs"], 0)
        self.assertEqual(report["members"][0]["user"], "alice")
        self.assertFalse(report["members"][0]["hasAnalyticsData"])
        self.assertEqual(report["adoption"]["features"][0]["feature"], "image_gen")

    def test_member_key_is_tenant_directory_not_deepseek_user_id(self) -> None:
        home = _tenant(self.tenants, "alice")
        _create_analytics_db(home / "storages" / "analytics.sqlite", [{
            "event_id": "e1",
            "occurred_at": _ms(2026, 12, 24),
            "event_name": "image_gen.submit",
            "user_id": "deepseek-uid-999",
            "job_id": "job-1",
            "props": {"entry": "conversation", "model": "gpt-image-2.5"},
        }])
        report = ua.service.query(start="2026-12-20", end="2026-12-25")
        self.assertTrue(report["sources"]["hasAnalyticsData"])
        self.assertEqual(report["members"][0]["user"], "alice")
        dumped = json.dumps(report, ensure_ascii=False)
        self.assertNotIn("deepseek-uid-999", dumped)
        archive = ua.archive_path()
        conn = sqlite3.connect(str(archive))
        users = [row[0] for row in conn.execute("SELECT DISTINCT tenant_user FROM analytics_events")]
        conn.close()
        self.assertEqual(users, ["alice"])

    def test_event_id_dedup_on_rescan(self) -> None:
        home = _tenant(self.tenants, "bob")
        rows = [{
            "event_id": "dup-1",
            "occurred_at": _ms(2026, 12, 22),
            "event_name": "image_gen.submit",
            "job_id": "job-dup",
            "props": {"entry": "canvas"},
        }]
        _create_analytics_db(home / "storages" / "analytics.sqlite", rows)
        first = ua.service.sync_once()
        second = ua.service.sync_once()
        self.assertEqual(first["inserted"], 1)
        self.assertEqual(second["inserted"], 0)
        conn = sqlite3.connect(str(ua.archive_path()))
        count = conn.execute("SELECT COUNT(*) FROM analytics_events").fetchone()[0]
        daily = conn.execute("SELECT count FROM analytics_daily").fetchone()[0]
        conn.close()
        self.assertEqual(count, 1)
        self.assertEqual(daily, 1)

    def test_shanghai_day_boundary_not_utc(self) -> None:
        home = _tenant(self.tenants, "carol")
        # 2026-12-24 16:30 UTC == 2026-12-25 00:30 Asia/Shanghai
        utc_evening = int(datetime(2026, 12, 24, 16, 30, tzinfo=timezone.utc).timestamp() * 1000)
        utc_afternoon = int(datetime(2026, 12, 24, 15, 30, tzinfo=timezone.utc).timestamp() * 1000)
        _create_analytics_db(home / "storages" / "analytics.sqlite", [
            {"event_id": "sh-1", "occurred_at": utc_evening, "event_name": "image_gen.submit",
             "job_id": "j1", "props": {"entry": "canvas"}},
            {"event_id": "sh-2", "occurred_at": utc_afternoon, "event_name": "image_gen.submit",
             "job_id": "j2", "props": {"entry": "canvas"}},
        ])
        ua.service.sync_once()
        conn = sqlite3.connect(str(ua.archive_path()))
        days = dict(conn.execute("SELECT event_id, day FROM analytics_events"))
        conn.close()
        self.assertEqual(days["sh-1"], "2026-12-25")
        self.assertEqual(days["sh-2"], "2026-12-24")
        report = ua.service.query(start="2026-12-25", end="2026-12-25")
        self.assertEqual(report["funnel"]["imageGen"]["steps"][0]["events"], 1)

    def test_prompt_and_secrets_are_not_archived(self) -> None:
        home = _tenant(self.tenants, "dave")
        _create_analytics_db(home / "storages" / "analytics.sqlite", [{
            "event_id": "secret-1",
            "occurred_at": _ms(2026, 12, 23),
            "event_name": "image_gen.result_action",
            "job_id": "job-s",
            "props": {
                "action": "download",
                "prompt": "一段不该落盘的提示词",
                "api_key": "sk-secret",
                "reply": "模型回复也不该落盘",
            },
        }])
        ua.service.sync_once()
        raw = ua.archive_path().read_bytes()
        self.assertNotIn("一段不该落盘的提示词".encode("utf-8"), raw)
        self.assertNotIn(b"sk-secret", raw)
        self.assertNotIn("模型回复也不该落盘".encode("utf-8"), raw)
        conn = sqlite3.connect(str(ua.archive_path()))
        row = conn.execute("SELECT result_action, job_id FROM analytics_events").fetchone()
        conn.close()
        self.assertEqual(row, ("download", "job-s"))

    def test_funnel_links_by_job_id_and_reports_entry_result_distributions(self) -> None:
        home = _tenant(self.tenants, "erin")
        t = _ms(2026, 12, 24)
        _create_analytics_db(home / "storages" / "analytics.sqlite", [
            {"event_id": "en-1", "occurred_at": t, "event_name": "image_gen.entry_action",
             "props": {"action": "template_card"}},
            {"event_id": "en-2", "occurred_at": t + 1, "event_name": "image_gen.entry_action",
             "props": {"action": "history"}},
            {"event_id": "su-1", "occurred_at": t + 2, "event_name": "image_gen.submit",
             "job_id": "job-a", "props": {"entry": "canvas", "model": "gpt-image-2.5"}},
            {"event_id": "su-2", "occurred_at": t + 3, "event_name": "image_gen.submit",
             "job_id": "job-b", "props": {"entry": "conversation", "model": "gpt-image-2.5"}},
            {"event_id": "su-dup", "occurred_at": t + 4, "event_name": "image_gen.submit",
             "job_id": "job-a", "props": {"entry": "canvas"}},
            {"event_id": "co-1", "occurred_at": t + 5, "event_name": "image_gen.completed",
             "job_id": "job-a", "status": "succeeded", "model": "gpt-image-2.5",
             "props": {"job_id": "job-a", "status": "succeeded"}},
            {"event_id": "co-orphan", "occurred_at": t + 6, "event_name": "image_gen.completed",
             "job_id": "job-z", "status": "failed", "props": {"job_id": "job-z"}},
            {"event_id": "re-1", "occurred_at": t + 7, "event_name": "image_gen.result_action",
             "job_id": "job-a", "props": {"action": "download", "job_id": "job-a"}},
            {"event_id": "re-2", "occurred_at": t + 8, "event_name": "image_gen.result_action",
             "job_id": "job-a", "props": {"action": "reedit", "job_id": "job-a"}},
            {"event_id": "re-orphan", "occurred_at": t + 9, "event_name": "image_gen.result_action",
             "job_id": "job-missing", "props": {"action": "download", "job_id": "job-missing"}},
        ])
        report = ua.service.query(start="2026-12-24", end="2026-12-24")
        funnel = report["funnel"]["imageGen"]
        steps = {step["id"]: step for step in funnel["steps"]}
        self.assertEqual(steps["submit"]["jobs"], 2)
        self.assertEqual(steps["completed"]["jobs"], 2)
        self.assertEqual(funnel["jobLinked"]["submitted"], 2)
        self.assertEqual(funnel["jobLinked"]["completed"], 1)
        self.assertEqual(funnel["jobLinked"]["resultUsed"], 1)
        self.assertEqual(steps["resultUsed"]["jobs"], 1)
        entry = {row["action"]: row["count"] for row in funnel["entryActions"]}
        self.assertEqual(entry["template_card"], 1)
        self.assertEqual(entry["history"], 1)
        result = {row["action"]: row["count"] for row in funnel["resultActions"]}
        self.assertEqual(result["download"], 2)
        self.assertEqual(result["reedit"], 1)
        member = report["members"][0]
        self.assertEqual(member["user"], "erin")
        self.assertEqual(member["funnel"]["jobLinked"]["resultUsed"], 1)

    def test_result_used_excludes_toggle_select_and_batch_clear_selection(self) -> None:
        home = _tenant(self.tenants, "nina")
        other = _tenant(self.tenants, "owen")
        t = _ms(2026, 12, 24)
        _create_analytics_db(home / "storages" / "analytics.sqlite", [
            {"event_id": "n-su", "occurred_at": t, "event_name": "image_gen.submit",
             "job_id": "job-n", "props": {"entry": "canvas"}},
            {"event_id": "n-co", "occurred_at": t + 1, "event_name": "image_gen.completed",
             "job_id": "job-n", "status": "succeeded", "props": {"job_id": "job-n"}},
            {"event_id": "n-dl", "occurred_at": t + 2, "event_name": "image_gen.result_action",
             "job_id": "job-n", "props": {"action": "download", "job_id": "job-n"}},
            {"event_id": "n-re", "occurred_at": t + 3, "event_name": "image_gen.result_action",
             "job_id": "job-n", "props": {"action": "reedit", "job_id": "job-n"}},
            {"event_id": "n-tg", "occurred_at": t + 4, "event_name": "image_gen.result_action",
             "job_id": "job-n", "props": {"action": "toggle_select", "job_id": "job-n"}},
            {"event_id": "n-cl", "occurred_at": t + 5, "event_name": "image_gen.result_action",
             "job_id": "job-n", "props": {"action": "batch_clear_selection", "job_id": "job-n"}},
        ])
        _create_analytics_db(other / "storages" / "analytics.sqlite", [
            {"event_id": "o-tg", "occurred_at": t + 6, "event_name": "image_gen.result_action",
             "job_id": "job-o", "props": {"action": "toggle_select", "job_id": "job-o"}},
            {"event_id": "o-cl", "occurred_at": t + 7, "event_name": "image_gen.result_action",
             "props": {"action": "batch_clear_selection"}},
        ])
        report = ua.service.query(start="2026-12-24", end="2026-12-24")
        funnel = report["funnel"]["imageGen"]
        steps = {step["id"]: step for step in funnel["steps"]}
        self.assertEqual(steps["resultUsed"]["events"], 2)
        self.assertEqual(steps["resultUsed"]["users"], 1)
        self.assertEqual(steps["resultUsed"]["jobs"], 1)
        self.assertEqual(funnel["jobLinked"]["resultUsed"], 1)
        self.assertEqual(funnel["conversion"]["completedToResultUsed"], 1.0)
        result = {row["action"]: row["count"] for row in funnel["resultActions"]}
        self.assertEqual(result["download"], 1)
        self.assertEqual(result["reedit"], 1)
        self.assertNotIn("toggle_select", result)
        self.assertNotIn("batch_clear_selection", result)
        features = {row["feature"]: row for row in report["adoption"]["features"]}
        image_gen = features["image_gen"]
        self.assertEqual(image_gen["users"], 1)
        self.assertEqual(image_gen["events"], 4)
        actions = {row["action"]: row for row in image_gen["actions"]}
        self.assertEqual(actions["result_action"]["label"], "结果被使用")
        self.assertEqual(actions["result_action"]["events"], 2)
        self.assertEqual(actions["toggle_select"]["label"], "勾选")
        self.assertEqual(actions["toggle_select"]["events"], 2)
        self.assertEqual(actions["batch_clear_selection"]["label"], "清除选择")
        self.assertEqual(actions["batch_clear_selection"]["events"], 2)
        members = {row["user"]: row for row in report["members"]}
        self.assertEqual(members["nina"]["funnel"]["steps"][2]["events"], 2)
        self.assertEqual(members["owen"]["funnel"]["steps"][2]["events"], 0)
        self.assertEqual(members["owen"]["funnel"]["steps"][2]["users"], 0)

    def test_prompt_reverse_dot_split_enters_adoption_without_funnel(self) -> None:
        home = _tenant(self.tenants, "paul")
        _create_analytics_db(home / "storages" / "analytics.sqlite", [
            {"event_id": "pr-1", "occurred_at": _ms(2026, 12, 24),
             "event_name": "prompt_reverse.start", "props": {}},
            {"event_id": "pr-2", "occurred_at": _ms(2026, 12, 24) + 1,
             "event_name": "prompt_reverse.complete", "props": {}},
            {"event_id": "ig-1", "occurred_at": _ms(2026, 12, 24) + 2,
             "event_name": "image_gen.submit", "job_id": "job-p", "props": {"entry": "canvas"}},
        ])
        report = ua.service.query(start="2026-12-24", end="2026-12-24")
        features = {row["feature"]: row for row in report["adoption"]["features"]}
        self.assertIn("prompt_reverse", features)
        self.assertEqual(features["prompt_reverse"]["label"], "prompt_reverse")
        self.assertFalse(features["prompt_reverse"]["registered"])
        self.assertFalse(features["prompt_reverse"]["funnel"])
        self.assertEqual(features["prompt_reverse"]["users"], 1)
        self.assertEqual(features["prompt_reverse"]["events"], 2)
        actions = {row["action"] for row in features["prompt_reverse"]["actions"]}
        self.assertEqual(actions, {"start", "complete"})
        self.assertNotIn("prompt_reverse", report["funnel"])
        self.assertEqual(list(report["funnel"]), ["imageGen"])

    def test_unknown_feature_events_enter_adoption_without_funnel(self) -> None:
        home = _tenant(self.tenants, "frank")
        _create_analytics_db(home / "storages" / "analytics.sqlite", [
            {"event_id": "u1", "occurred_at": _ms(2026, 12, 24),
             "event_name": "video_gen.submit", "props": {"model": "x"}},
            {"event_id": "u2", "occurred_at": _ms(2026, 12, 24),
             "event_name": "image_gen.submit", "job_id": "j", "props": {"entry": "canvas"}},
        ])
        report = ua.service.query(start="2026-12-24", end="2026-12-24")
        features = {row["feature"]: row for row in report["adoption"]["features"]}
        self.assertTrue(features["image_gen"]["registered"])
        self.assertTrue(features["image_gen"]["funnel"])
        self.assertFalse(features["video_gen"]["registered"])
        self.assertFalse(features["video_gen"]["funnel"])
        self.assertEqual(features["video_gen"]["users"], 1)
        self.assertEqual(features["video_gen"]["events"], 1)
        self.assertEqual(features["video_gen"]["actions"][0]["action"], "submit")

    def test_retention_member_states(self) -> None:
        home = _tenant(self.tenants, "gina")
        other = _tenant(self.tenants, "hank")
        silent = _tenant(self.tenants, "ivy")
        _create_analytics_db(home / "storages" / "analytics.sqlite", [
            {"event_id": "g-old", "occurred_at": _ms(2026, 12, 10), "event_name": "send_button_click", "props": {}},
            {"event_id": "g-prev", "occurred_at": _ms(2026, 12, 18), "event_name": "send_button_click", "props": {}},
            {"event_id": "g-now", "occurred_at": _ms(2026, 12, 24), "event_name": "send_button_click", "props": {}},
        ])
        _create_analytics_db(other / "storages" / "analytics.sqlite", [
            {"event_id": "h-new", "occurred_at": _ms(2026, 12, 24), "event_name": "send_button_click", "props": {}},
        ])
        _create_analytics_db(silent / "storages" / "analytics.sqlite", [
            {"event_id": "i-old", "occurred_at": _ms(2026, 12, 1), "event_name": "send_button_click", "props": {}},
        ])
        returning = _tenant(self.tenants, "jane")
        _create_analytics_db(returning / "storages" / "analytics.sqlite", [
            {"event_id": "j-old", "occurred_at": _ms(2026, 12, 1), "event_name": "send_button_click", "props": {}},
            {"event_id": "j-now", "occurred_at": _ms(2026, 12, 24), "event_name": "send_button_click", "props": {}},
        ])
        report = ua.service.query(start="2026-12-22", end="2026-12-25")
        states = {row["user"]: row["status"] for row in report["retention"]["members"]}
        self.assertEqual(states["gina"], "continuing")
        self.assertEqual(states["hank"], "new")
        self.assertEqual(states["ivy"], "silent")
        self.assertEqual(states["jane"], "returning")
        self.assertTrue(report["retention"]["cohorts"])
        labels = {row["user"]: row["retentionStatusLabel"] for row in report["members"]}
        self.assertEqual(labels["hank"], "新活跃")
        self.assertEqual(labels["gina"], "持续活跃")
        self.assertEqual(labels["jane"], "回流")
        self.assertEqual(labels["ivy"], "沉默")

    def test_cost_dual_series_are_independent_and_never_summed(self) -> None:
        home = _tenant(self.tenants, "kate")
        (home / "sessions").mkdir()
        usage_scanner.report = {
            "categories": {"image2ModelImages": "Image2模型出图", "image2ModelImagesMissing": "缺失"},
            "tenants": [{
                "user": "kate",
                "days": [{
                    "date": "2026-12-24",
                    "features": [
                        ["image2Model", "gpt-image-2.5", 1, 0],
                        ["image2ModelImages", "gpt-image-2.5", 2, 0],
                    ],
                }],
            }],
        }
        gc_db = Path(self.cfg.database.path)
        conn = gc._connect(gc_db)
        conn.execute(
            "INSERT INTO grsai_consumption_daily(date,model,apikey,consumed_credits,collected_at) VALUES (?,?,?,?,?)",
            ("2026-12-24", "gpt-image-2.5", "sk-****", 40000, time.time()),
        )
        conn.commit()
        conn.close()
        report = ua.service.query(start="2026-12-24", end="2026-12-24")
        costs = report["costs"]
        day = costs["byDay"][0]
        self.assertEqual(day["imageEstimateYuan"], 0.06)
        self.assertEqual(day["grsaiReferenceYuan"], 2.0)
        self.assertNotIn("totalYuan", day)
        self.assertEqual(costs["totals"]["imageEstimateYuan"], 0.06)
        self.assertEqual(costs["totals"]["grsaiReferenceYuan"], 2.0)
        self.assertNotEqual(
            costs["totals"]["imageEstimateYuan"] + costs["totals"]["grsaiReferenceYuan"],
            costs["totals"]["imageEstimateYuan"],
        )
        dumped = json.dumps(costs)
        self.assertNotIn("combined", dumped)
        self.assertNotIn("sumYuan", dumped)
        model = next(row for row in costs["byModel"] if row["model"] == "gpt-image-2.5")
        self.assertEqual(model["imageEstimateYuan"], 0.06)
        self.assertEqual(model["grsaiReferenceYuan"], 2.0)


class RouteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fixture = tempfile.TemporaryDirectory(prefix="analytics-routes-")
        self.base = Path(self.fixture.name)
        self.tenants = self.base / "tenants"
        self.tenants.mkdir()
        self.cfg = get_config()
        self._orig_db = self.cfg.database.path
        self._orig_root = self.cfg.usage.tenant_root
        self.cfg.database.path = str(self.base / "console.db")
        self.cfg.usage.tenant_root = str(self.tenants)
        ua.service.last_synced_at = None
        self.authed = TestClient(_make_app())
        bare = FastAPI()
        bare.include_router(usage_routes.router)
        self.anon = TestClient(bare)

    def tearDown(self) -> None:
        self.cfg.database.path = self._orig_db
        self.cfg.usage.tenant_root = self._orig_root
        self.fixture.cleanup()

    def test_analytics_requires_session(self) -> None:
        self.assertEqual(self.anon.get("/api/usage/analytics").status_code, 401)
        self.assertEqual(self.anon.get("/api/usage").status_code, 401)

    def test_usage_payload_shape_unchanged(self) -> None:
        body = self.authed.get("/api/usage").json()
        self.assertEqual(set(body), {"status", "report"})

    def test_analytics_range_params_and_empty_structure(self) -> None:
        home = _tenant(self.tenants, "leo")
        (home / "storages").mkdir(exist_ok=True)
        response = self.authed.get("/api/usage/analytics?days=7")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["range"]["days"], 7)
        self.assertEqual(body["range"]["timeZone"], "Asia/Shanghai")
        self.assertIn("sources", body)
        self.assertIn("retention", body)
        self.assertIn("adoption", body)
        self.assertIn("funnel", body)
        self.assertIn("costs", body)
        self.assertIn("members", body)
        self.assertFalse(body["sources"]["hasAnalyticsData"])
        self.assertEqual(body["funnel"]["imageGen"]["jobLinked"], {"submitted": 0, "completed": 0, "resultUsed": 0})
        bad = self.authed.get("/api/usage/analytics?start=2026-12-10")
        self.assertEqual(bad.status_code, 400)
        bad_order = self.authed.get("/api/usage/analytics?start=2026-12-20&end=2026-12-10")
        self.assertEqual(bad_order.status_code, 400)
        bad_fmt = self.authed.get("/api/usage/analytics?start=12-01-2026&end=2026-12-10")
        self.assertEqual(bad_fmt.status_code, 400)
        for raw in ("0", "-1", "abc"):
            bad_days = self.authed.get(f"/api/usage/analytics?days={raw}")
            self.assertEqual(bad_days.status_code, 400, raw)

    def test_analytics_reads_wal_tenant_db_through_route(self) -> None:
        home = _tenant(self.tenants, "mia")
        writer = _create_analytics_db(home / "storages" / "analytics.sqlite", [{
            "event_id": "route-wal",
            "occurred_at": _ms(2026, 12, 24),
            "event_name": "image_gen.submit",
            "job_id": "job-route",
            "user_id": "deepseek-should-ignore",
            "props": {"entry": "canvas", "model": "gpt-image-2.5"},
        }], wal=True)
        try:
            body = self.authed.get("/api/usage/analytics?start=2026-12-24&end=2026-12-24").json()
            self.assertTrue(body["sources"]["hasAnalyticsData"])
            self.assertEqual(body["members"][0]["user"], "mia")
            self.assertEqual(body["funnel"]["imageGen"]["steps"][0]["jobs"], 1)
        finally:
            writer.close()

    def test_analytics_route_excludes_non_usage_result_actions(self) -> None:
        home = _tenant(self.tenants, "quinn")
        t = _ms(2026, 12, 24)
        _create_analytics_db(home / "storages" / "analytics.sqlite", [
            {"event_id": "q-su", "occurred_at": t, "event_name": "image_gen.submit",
             "job_id": "job-q", "props": {"entry": "canvas"}},
            {"event_id": "q-co", "occurred_at": t + 1, "event_name": "image_gen.completed",
             "job_id": "job-q", "status": "succeeded", "props": {"job_id": "job-q"}},
            {"event_id": "q-dl", "occurred_at": t + 2, "event_name": "image_gen.result_action",
             "job_id": "job-q", "props": {"action": "download", "job_id": "job-q"}},
            {"event_id": "q-tg", "occurred_at": t + 3, "event_name": "image_gen.result_action",
             "job_id": "job-q", "props": {"action": "toggle_select", "job_id": "job-q"}},
            {"event_id": "q-cl", "occurred_at": t + 4, "event_name": "image_gen.result_action",
             "job_id": "job-q", "props": {"action": "batch_clear_selection", "job_id": "job-q"}},
            {"event_id": "q-pr", "occurred_at": t + 5, "event_name": "prompt_reverse.start",
             "props": {}},
        ])
        body = self.authed.get("/api/usage/analytics?start=2026-12-24&end=2026-12-24").json()
        self.assertTrue(body["sources"]["hasAnalyticsData"])
        steps = {step["id"]: step for step in body["funnel"]["imageGen"]["steps"]}
        self.assertEqual(steps["resultUsed"]["label"], "结果被使用")
        self.assertEqual(steps["resultUsed"]["events"], 1)
        self.assertEqual(steps["resultUsed"]["users"], 1)
        result_actions = {row["action"] for row in body["funnel"]["imageGen"]["resultActions"]}
        self.assertEqual(result_actions, {"download"})
        features = {row["feature"]: row for row in body["adoption"]["features"]}
        image_actions = {row["action"]: row for row in features["image_gen"]["actions"]}
        self.assertEqual(image_actions["result_action"]["events"], 1)
        self.assertEqual(image_actions["result_action"]["label"], "结果被使用")
        self.assertEqual(image_actions["toggle_select"]["events"], 1)
        self.assertNotEqual(image_actions["toggle_select"]["label"], "结果被使用")
        self.assertEqual(features["prompt_reverse"]["label"], "prompt_reverse")
        self.assertFalse(features["prompt_reverse"]["funnel"])

    def test_analytics_route_empty_without_tracking_data(self) -> None:
        home = _tenant(self.tenants, "rita")
        (home / "sessions").mkdir()
        body = self.authed.get("/api/usage/analytics?days=7").json()
        self.assertFalse(body["sources"]["hasAnalyticsData"])
        self.assertEqual(body["funnel"]["imageGen"]["steps"][2]["id"], "resultUsed")
        self.assertEqual(body["funnel"]["imageGen"]["steps"][2]["events"], 0)
        self.assertEqual(body["funnel"]["imageGen"]["resultActions"], [])
        self.assertEqual(body["retention"]["summary"]["new"], 0)
        self.assertEqual(body["adoption"]["features"][0]["feature"], "image_gen")
        self.assertEqual(body["members"][0]["user"], "rita")
        self.assertFalse(body["members"][0]["hasAnalyticsData"])


if __name__ == "__main__":
    unittest.main()
