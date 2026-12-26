"""体验报表和策略的隔离行为测试。"""
import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from datetime import date
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import auth, experience
from app.routes import experience_routes


class ExperienceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.patch = patch.object(experience, "tenant_root", return_value=self.root)
        self.patch.start()
        for name in ("alice", "bob"):
            (self.root / name / "storages").mkdir(parents=True)

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def test_default_inheritance_and_tenant_override(self):
        initial = experience.policies()
        self.assertTrue(initial["defaults"]["enabled"])
        self.assertTrue(all(initial["defaults"]["modules"].values()))
        experience.save_policy({"enabled": False, "modules": {"image": False}})
        experience.save_policy({"enabled": True, "modules": {"image": True}}, "alice")
        (self.root / "new" / "storages").mkdir(parents=True)
        rows = {r["tenant"]: r for r in experience.policies()["tenants"]}
        self.assertFalse(rows["alice"]["policy"]["enabled"])
        self.assertFalse(rows["alice"]["policy"]["enabled"])
        self.assertTrue(rows["alice"]["policy"]["modules"]["image"])
        self.assertFalse(rows["new"]["policy"]["modules"]["image"])
        experience.save_policy({}, "alice")
        rows = {r["tenant"]: r for r in experience.policies()["tenants"]}
        self.assertFalse(rows["alice"]["policy"]["modules"]["image"])
        self.assertEqual(json.loads((self.root / "alice/storages/analytics-policy.json").read_text()), {})

    def test_invalid_policy_fails_closed_and_can_be_repaired(self):
        (self.root / "analytics-defaults.json").write_text("{broken", encoding="utf-8")
        info = experience.policies()
        self.assertFalse(info["defaults"]["enabled"])
        self.assertIn("error", info)
        self.assertFalse(info["tenants"][0]["policy"]["enabled"])
        experience.save_policy({"enabled": True})
        (self.root / "alice/storages/analytics-policy.json").write_text("bad", encoding="utf-8")
        rows = {r["tenant"]: r for r in experience.policies()["tenants"]}
        self.assertFalse(rows["alice"]["policy"]["enabled"])
        self.assertTrue(rows["bob"]["policy"]["enabled"])
        experience.save_policy({}, "alice")
        with self.assertRaises(ValueError):
            experience.save_policy({"modules": {"unknown": True}})
        with self.assertRaises(KeyError):
            experience.save_policy({}, "../bob")

    def make_db(self, tenant):
        path = self.root / tenant / "storages/analytics.sqlite"
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.executescript("""
                CREATE TABLE analytics_usage_daily(day TEXT,module TEXT,version TEXT,action TEXT,status TEXT,
                    error_code TEXT,count INTEGER,duration_sum_ms REAL,duration_count INTEGER,duration_bucket TEXT);
                CREATE TABLE analytics_usage_users(day TEXT,module TEXT,user_id TEXT);
                CREATE TABLE analytics_usage_jobs(day TEXT,module TEXT,job_id TEXT,action TEXT,status TEXT);
                CREATE TABLE analytics_health(at INTEGER,module TEXT,kind TEXT,count INTEGER);
                CREATE TABLE analytics_events(occurred_at INTEGER,props_json TEXT,status TEXT,event_name TEXT);
                CREATE TABLE analytics_asset_relations(day TEXT,module TEXT,job_id TEXT,asset_id TEXT,
                    origin_id TEXT,kind TEXT,location TEXT,count INTEGER);
            """)
            conn.executemany("INSERT INTO analytics_usage_daily VALUES(?,?,?,?,?,?,?,?,?,?)", [
                ("2026-12-25", "image", "1", "submit", "failed", "E1", 2, 100, 2, "<1s"),
                ("2026-12-26", "image", "1", "completed", "succeeded", "", 1, 200, 1, "<1s"),
            ])
            conn.executemany("INSERT INTO analytics_usage_users VALUES(?,?,?)", [
                ("2026-12-25", "image", "u"), ("2026-12-26", "image", "u")])
            conn.executemany("INSERT INTO analytics_usage_jobs VALUES(?,?,?,?,?)", [
                ("2026-12-25", "image", "j", "submit", "waiting"),
                ("2026-12-26", "image", "j", "completed", "succeeded")])
            from datetime import datetime
            at = int(datetime(2026, 12, 25, 12).timestamp() * 1000)
            conn.execute("INSERT INTO analytics_events(occurred_at,props_json,status) VALUES(?,?,?)", (at, json.dumps({
                "module": "image", "action": "submit", "status": "failed", "error_code": "E1",
                "flow_id": "flow-1", "prompt": "private prompt", "duration_ms": 12}), "failed"))
        return path

    def test_report_counts_distinct_per_tenant_and_redacts(self):
        a = self.make_db("alice")
        self.make_db("bob")
        before = a.read_bytes()
        report = experience.report(date(2026, 12, 25), date(2026, 12, 26))
        self.assertEqual(report["summary"]["events"], 6)
        self.assertEqual(report["summary"]["users"], 2)
        self.assertEqual(report["summary"]["jobs"], 2)
        self.assertEqual(report["summary"]["taskStatuses"]["succeeded"], 2)
        self.assertEqual(report["summary"]["durationSumMs"], 400)
        self.assertEqual(report["summary"]["durationCount"], 2)
        self.assertEqual(report["totals"]["failures"], 2)
        self.assertEqual(report["versions"]["1"], {"events": 6, "failures": 4, "submissions": 4})
        self.assertEqual(report["omitted"]["failures"], 0)
        self.assertFalse(experience.report(date(2000, 1, 1), date(2000, 1, 2))["coverage"]["hasDetailWindow"])
        self.assertEqual(report["daily"][0]["users"], 2)
        self.assertNotIn("private prompt", json.dumps(report))
        steps = experience.flow_steps("alice", "flow-1")
        self.assertEqual(steps[0]["errorCode"], "E1")
        self.assertNotIn("private prompt", json.dumps(steps))
        self.assertEqual(a.read_bytes(), before)
        self.assertEqual(experience.report(date(2026, 12, 25), date(2026, 12, 26), "alice")["summary"]["users"], 1)

    def test_ui_paths_are_sanitized_and_separate(self):
        path = self.make_db("alice")
        bob_path = self.make_db("bob")
        from datetime import datetime
        at = int(datetime(2026, 12, 25, 13).timestamp() * 1000)
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute("INSERT INTO analytics_events VALUES(?,?,?,?)", (at, json.dumps({
                "module": "image", "action": "ui_submit", "status": "failed", "flow_id": "flow-1",
                "location": "composer", "entry": "button_1", "kind": "button", "duration_ms": 245, "prompt": "private"
            }), "failed", "ux.action"))
        report = experience.report(date(2026, 12, 25), date(2026, 12, 26), "alice")
        self.assertEqual(report["summary"]["failed"], 2)
        self.assertEqual(report["totals"]["failures"], 1)
        self.assertEqual(report["uiPaths"][0]["entry"], "button_1")
        self.assertEqual(report["uiPaths"][0]["kind"], "button")
        self.assertEqual(report["uiPaths"][0]["durationMs"], 245)
        self.assertNotIn("private", json.dumps(report["uiPaths"]))
        self.assertEqual(experience.flow_steps("alice", "flow-1")[-1]["location"], "composer")
        with closing(sqlite3.connect(bob_path)) as conn, conn:
            conn.execute("INSERT INTO analytics_events VALUES(?,?,?,?)", (at, json.dumps({
                "module": "video", "action": "foreign-tenant-step", "flow_id": "flow-1",
            }), "failed", "ux.action"))
        self.assertNotIn("foreign-tenant-step", json.dumps(experience.flow_steps("alice", "flow-1")))
        self.assertIn("foreign-tenant-step", json.dumps(experience.flow_steps("bob", "flow-1")))

    def test_count_reuse_without_double_counting_sources_or_outputs(self):
        path = self.make_db("alice")
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.executescript("""
                ALTER TABLE analytics_asset_relations ADD COLUMN entry TEXT;
                ALTER TABLE analytics_asset_relations ADD COLUMN action TEXT;
            """)
            conn.executemany(
                "INSERT INTO analytics_asset_relations VALUES('2026-12-25','library','j',?,'',?,?,1,'shared','use')",
                [("a", "parameters", "shared"), ("a", "reference", "shared"), ("b", "reference", "personal")])
        report = experience.report(date(2026, 12, 25), date(2026, 12, 26), "alice")
        self.assertEqual(report["reuse"], dict(uses=2, tasks=1, produced=1, direct=1, imported=1, personal=1, shared=2))

    def test_legacy_archive_does_not_copy_local_actions(self):
        from app.usage_analytics import read_snapshot_events
        path = self.root / "alice" / "storages" / "analytics.sqlite"
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.executescript("""
                CREATE TABLE analytics_events(event_id TEXT, event_name TEXT, occurred_at INTEGER);
                INSERT INTO analytics_events VALUES('one','ux.action',1700000000000);
                INSERT INTO analytics_events VALUES('two','image_gen.submit',1700000000001);
            """)
        self.assertEqual([r["event_name"] for r in read_snapshot_events(path)], ["image_gen.submit"])

    def test_routes_require_admin_session_and_validate_input(self):
        app = FastAPI()
        app.include_router(experience_routes.router)
        client = TestClient(app)
        self.assertEqual(client.get("/api/experience").status_code, 401)
        app.dependency_overrides[auth.require_session] = lambda: "operator"
        self.assertEqual(client.put("/api/experience/policy/defaults", json={"enabled": "false"}).status_code, 400)
        self.assertEqual(client.put("/api/experience/policy/tenants/missing", json={}).status_code, 404)
        self.assertEqual(client.get("/api/experience?start=2026-12-26&end=2026-12-25").status_code, 400)


if __name__ == "__main__":
    unittest.main()
