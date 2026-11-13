"""grsai 采集服务离线测试：北京零点调度、补采判定、run_once 单飞、token 保存与状态。"""
import base64
import json
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import grsai as g
from app import grsai_collect as gc
from app.config import AppConfig
from app.grsai_client import GrsaiSession

BEIJING = timezone(timedelta(hours=8))


def _ts(year, month, day, hour, minute, tz=BEIJING):
    return datetime(year, month, day, hour, minute, tzinfo=tz).timestamp()


def _fmt(value):
    return datetime.fromtimestamp(value, BEIJING).strftime("%Y-%m-%d %H:%M")


def _jwt(exp):
    header = base64.urlsafe_b64encode(b'{"alg":"none"}').rstrip(b"=").decode()
    payload = base64.urlsafe_b64encode(json.dumps({"exp": exp}).encode()).rstrip(b"=").decode()
    return f"{header}.{payload}.sig"


class FakeClient:
    def __init__(self, pages, aggregates=None):
        self.pages = pages
        self.aggregates = aggregates or []
        self.session = GrsaiSession(token="fixture-token", is_auth=True)

    def bootstrap(self):
        return self.session

    def credits_logs(self, page=1, limit=50, **kwargs):
        return self.pages[page - 1] if page <= len(self.pages) else {"list": [], "totalPage": len(self.pages)}

    def consumption(self, start_time, end_time):
        return self.aggregates

    def close(self):
        pass


class TestScheduler(unittest.TestCase):
    def test_midnight_boundaries(self):
        now = _ts(2026, 11, 11, 0, 30)
        self.assertEqual(_fmt(g.previous_beijing_run(now)), "2026-11-11 00:00")
        self.assertEqual(_fmt(g.next_beijing_run(now)), "2026-11-12 00:00")
        before = _ts(2026, 11, 10, 23, 59)
        self.assertEqual(_fmt(g.next_beijing_run(before)), "2026-11-11 00:00")
        self.assertEqual(_fmt(g.previous_beijing_run(before)), "2026-11-10 00:00")

    def test_server_local_timezone_does_not_shift_the_schedule(self):
        utc_minus_8 = timezone(timedelta(hours=-8))
        beijing = _ts(2026, 11, 10, 23, 59)
        local = _ts(2026, 11, 10, 7, 59, tz=utc_minus_8)
        self.assertAlmostEqual(beijing, local, places=0)
        self.assertEqual(_fmt(g.next_beijing_run(local)), "2026-11-11 00:00")

    def test_custom_run_time(self):
        now = _ts(2026, 11, 11, 7, 0)
        self.assertEqual(_fmt(g.next_beijing_run(now, "08:00")), "2026-11-11 08:00")
        self.assertEqual(_fmt(g.previous_beijing_run(now, "08:00")), "2026-11-10 08:00")

    def test_needs_catch_up(self):
        now = _ts(2026, 11, 11, 0, 30)
        self.assertTrue(g.needs_catch_up(None, now))
        self.assertFalse(g.needs_catch_up(int(_ts(2026, 11, 11, 0, 5)), now))
        self.assertTrue(g.needs_catch_up(int(_ts(2026, 11, 5, 0, 5)), now))


class TestService(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.sandbox = tempfile.TemporaryDirectory(prefix="grsai-service-test-")
        self.cfg = AppConfig()
        self.cfg.grsai.enabled = True
        self.cfg.grsai.token_file = str(Path(self.sandbox.name) / "grsai-token")
        self.cfg.database.path = str(Path(self.sandbox.name) / "console.db")
        self.svc = g.GrsaiService()
        self._patches = [patch.object(g, "get_config", return_value=self.cfg),
                         patch.object(gc, "get_config", return_value=self.cfg)]
        for item in self._patches:
            item.start()

    def tearDown(self):
        for item in self._patches:
            item.stop()
        self.sandbox.cleanup()

    async def test_run_once_writes_rows_and_clears_error(self):
        pages = [{"list": [{"taskId": "t1", "createTime": "2026-11-10 12:00:00",
                            "modelName": "nano-banana-2.1", "credits": -10, "resultType": 0, "service": "image"}],
                  "totalPage": 1}]
        with patch.object(self.svc, "_client", return_value=FakeClient(pages)):
            ok = await self.svc.run_once()
        self.assertTrue(ok)
        self.assertEqual(self.svc.error, "")
        self.assertEqual(gc.status(self.svc.db_path())["rows"], 1)
        self.assertIsNotNone(self.svc.last_result)

    async def test_run_once_failure_sets_error_without_raising(self):
        class Boom:
            session = None

            def bootstrap(self):
                raise RuntimeError("network down")

            def close(self):
                pass

        with patch.object(self.svc, "_client", return_value=Boom()):
            ok = await self.svc.run_once()
        self.assertFalse(ok)
        self.assertIn("network down", self.svc.error)

    async def test_single_flight_guard(self):
        self.svc.running = True
        self.assertFalse(await self.svc.run_once())
        self.assertFalse(self.svc.trigger())
        self.svc.running = False

    async def test_not_configured_skips(self):
        self.cfg.grsai.enabled = False
        self.assertFalse(await self.svc.run_once())

    def test_save_token_and_status_states(self):
        self.assertEqual(self.svc.token_status()["state"], "missing")
        self.assertEqual(self.svc.save_token(_jwt(int(time.time()) + 30 * 86400))["state"], "valid")
        self.assertEqual(self.svc.token_status()["state"], "valid")
        self.assertEqual(self.svc.save_token(_jwt(int(time.time()) + 3 * 86400))["state"], "expiring")
        self.assertEqual(self.svc.save_token(_jwt(int(time.time()) - 10))["state"], "expired")
        with self.assertRaises(ValueError):
            self.svc.save_token("garbage")

    def test_save_token_refuses_mixed_content(self):
        Path(self.cfg.grsai.token_file).write_text("Token: abc\nother secret", encoding="utf-8")
        with self.assertRaises(FileExistsError):
            self.svc.save_token(_jwt(int(time.time()) + 86400))
        self.assertIn("other secret", Path(self.cfg.grsai.token_file).read_text(encoding="utf-8"))

    def test_probe_state_overrides_to_expired(self):
        self.svc.save_token(_jwt(int(time.time()) + 30 * 86400))
        self.svc._probe = {"isAuth": False, "email": "", "probedAt": time.time()}
        self.assertEqual(self.svc.token_status()["state"], "expired")


if __name__ == "__main__":
    unittest.main()