"""grsai 采集器离线测试：签名复刻、时间解析、分页去重与增量停止。"""
import base64
import hashlib
import json
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app import grsai_collect as gc
from app.grsai_client import GrsaiClient, GrsaiSession, _aes_encrypt, sign_payload

BEIJING = timezone(timedelta(hours=8))


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _synthetic_session() -> tuple[GrsaiSession, bytes, bytes]:
    """按站点 kis 结构造一组已知密钥，返回 session 和最终签名密钥/IV。"""
    key_material = "K" * 32
    iv_material = "I" * 16
    aes_key = "FoS1kkymlpWEqOdWmjFnxdOBWHUGXqqI"
    aes_iv = "KcWIXBcTt8G4mKIR"
    parts = ["f" * 32 for _ in range(100)]
    parts[99] = key_material
    parts[55] = iv_material
    session = GrsaiSession(
        token="fixture-token",
        kis=_b64("=sj+Ow2R/v".join(parts).encode("utf-8")),
        ra1=_b64(_aes_encrypt(aes_key.encode(), key_material.encode(), iv_material.encode())),
        ra2=_b64(_aes_encrypt(aes_iv.encode(), key_material.encode(), iv_material.encode())),
        random=209900552,
        is_auth=True,
    )
    return session, aes_key.encode(), aes_iv.encode()


class TestSignature(unittest.TestCase):
    def test_matches_reference_encryption(self):
        session, aes_key, aes_iv = _synthetic_session()
        payload = {"endTime": 1762041599, "startTime": 1761955200, "model": "nano-banana-2"}
        material = "".join(
            f"{name}={_b64(json.dumps(payload[name], ensure_ascii=False, separators=(',', ':')).encode())}"
            for name in sorted(payload)
        )
        expected = hashlib.md5(_b64(_aes_encrypt(material.encode(), aes_key, aes_iv)).encode()).hexdigest()
        self.assertEqual(sign_payload(payload, session), expected)

    def test_empty_payload_still_signs(self):
        session, aes_key, aes_iv = _synthetic_session()
        expected = hashlib.md5(_b64(_aes_encrypt(b"", aes_key, aes_iv)).encode()).hexdigest()
        self.assertEqual(sign_payload({}, session), expected)

    def test_unsigned_without_session(self):
        self.assertEqual(sign_payload({"a": 1}, GrsaiSession(token="")), "")


class TestParsing(unittest.TestCase):
    def test_create_time_string_is_beijing(self):
        self.assertEqual(gc.parse_create_ts("2026-11-01 08:30:00"),
                         int(datetime(2026, 11, 1, 8, 30, tzinfo=BEIJING).timestamp()))

    def test_create_time_milliseconds(self):
        self.assertEqual(gc.parse_create_ts(1761955200000), 1761955200)

    def test_parse_day(self):
        self.assertEqual(gc.parse_day("2026-11-01"),
                         int(datetime(2026, 11, 1, tzinfo=BEIJING).timestamp()))
        self.assertEqual(gc.parse_day("2026-11-01", end_of_day=True) - gc.parse_day("2026-11-01"), 86399)

    def test_task_key_falls_back_to_hash(self):
        first = gc.log_key({"createTime": "2026-11-01 08:30:00", "modelName": "m", "credits": 1})
        second = gc.log_key({"createTime": "2026-11-01 08:30:00", "modelName": "m", "credits": 1})
        other = gc.log_key({"createTime": "2026-11-01 08:30:00", "modelName": "m", "credits": 2})
        self.assertEqual(first, second)
        self.assertNotEqual(first, other)


class FakeClient:
    session = GrsaiSession(token="fixture-token", is_auth=True)

    def __init__(self, pages: list[dict]):
        self.pages = pages
        self.calls: list[int] = []

    def bootstrap(self):
        return self.session

    def credits_logs(self, page: int = 1, limit: int = 50):
        self.calls.append(page)
        return self.pages[page - 1] if page <= len(self.pages) else {"list": [], "totalPage": len(self.pages)}

    def consumption(self, start_time: int, end_time: int):
        return []


class AggregateClient(FakeClient):
    def __init__(self, pages: list[dict], aggregates: list[dict]):
        super().__init__(pages)
        self.aggregates = aggregates

    def consumption(self, start_time: int, end_time: int):
        return self.aggregates


def _record(task_id: str, create_time: str, credits: float, model: str = "nano-banana-2") -> dict:
    return {"taskId": task_id, "createTime": create_time, "modelName": model,
            "credits": credits, "resultType": 0, "service": "image"}


class TestCollector(unittest.TestCase):
    def setUp(self):
        self.sandbox = tempfile.TemporaryDirectory(prefix="grsai-collect-test-")
        self.db_path = Path(self.sandbox.name) / "console.db"
        self.pages = [
            {"list": [_record("t1", "2026-11-10 12:00:00", 10),
                      _record("t2", "2026-11-09 09:00:00", 5)], "totalPage": 3},
            {"list": [_record("t3", "2026-11-01 00:00:01", 3),
                      _record("t4", "2026-10-31 23:59:59", 1)], "totalPage": 3},
            {"list": [_record("t5", "2026-10-01 10:00:00", 99)], "totalPage": 3},
        ]

    def tearDown(self):
        self.sandbox.cleanup()

    def test_stops_when_page_crosses_since_and_dedups(self):
        client = FakeClient(self.pages)
        since = gc.parse_day("2026-11-01")
        first = gc.collect_once(client, self.db_path, since_ts=since, page_size=2)
        self.assertEqual(first["pages"], 2)
        self.assertEqual(first["fetched"], 4)
        self.assertEqual(first["written"], 3)
        self.assertEqual(client.calls, [1, 2])

        second = gc.collect_once(FakeClient(self.pages), self.db_path, since_ts=since, page_size=2)
        self.assertEqual(second["written"], 3)
        summary = gc.query_summary(self.db_path, since, gc.parse_day("2026-11-12", end_of_day=True))
        self.assertEqual(summary["totalTasks"], 3)
        self.assertEqual(summary["totalCredits"], 18)
        self.assertEqual(gc.status(self.db_path)["rows"], 3)

    def test_page_limit_warns(self):
        result = gc.collect_once(FakeClient(self.pages), self.db_path, since_ts=0, page_size=2, max_pages=1)
        self.assertEqual(result["pages"], 1)
        self.assertTrue(result["warning"])

    def test_rejects_anonymous_session(self):
        class Anonymous(FakeClient):
            session = GrsaiSession(token="anonymous", is_auth=False)

        with self.assertRaises(Exception):
            gc.collect_once(Anonymous(self.pages), self.db_path, since_ts=0)

    def test_records_without_create_time_are_kept(self):
        pages = [{"list": [_record("no-time", "", 4)], "totalPage": 1}]
        result = gc.collect_once(FakeClient(pages), self.db_path, since_ts=gc.parse_day("2026-11-01"))
        self.assertEqual(result["written"], 1)
        self.assertEqual(gc.status(self.db_path)["rows"], 1)

    def test_aggregate_overrides_raw_log_total(self):
        pages = [{"list": [_record("a1", "2026-11-10 12:00:00", -10)], "totalPage": 1}]
        aggregates = [{"date": "2026-11-10", "model": "nano-banana-2", "apikey": "k", "consumedCredits": 8}]
        since = gc.parse_day("2026-11-01")
        result = gc.collect_once(AggregateClient(pages, aggregates), self.db_path, since_ts=since)
        self.assertEqual(result["aggregateRows"], 1)
        summary = gc.query_summary(self.db_path, since, gc.parse_day("2026-11-12", end_of_day=True))
        self.assertEqual(summary["source"], "aggregate")
        self.assertEqual(summary["totalConsumedCredits"], 8)
        self.assertEqual(summary["totalTasks"], 1)
        self.assertEqual(summary["byDay"][0]["consumedCredits"], 8)


class TestHttpRoundTrip(unittest.TestCase):
    """走真实 httpx 请求，确认 Authorization / xtx 与分页参数都按站点格式发出。"""

    def test_signed_requests_and_pagination(self):
        session, _, _ = _synthetic_session()
        pages = [
            {"list": [_record("h1", "2026-11-10 12:00:00", 10)], "totalPage": 2},
            {"list": [_record("h2", "2026-11-01 10:00:00", 2)], "totalPage": 2},
        ]
        seen: list[tuple[str | None, str | None, str]] = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
                if self.path == "/client/common/getConfig":
                    data = {"token": session.token, "kis": session.kis, "ra1": session.ra1,
                            "ra2": session.ra2, "random": session.random, "isAuth": True,
                            "email": "fixture@example.com"}
                elif self.path == "/client/grsai/getConsumption":
                    data = {"list": []}
                else:
                    seen.append((self.headers.get("Authorization"), self.headers.get("xtx"),
                                 sign_payload(payload, session)))
                    data = pages[int(payload["page"]) - 1]
                body = json.dumps({"code": 0, "data": data}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory(prefix="grsai-http-test-") as sandbox:
                client = GrsaiClient("fixture-token", base_url=f"http://127.0.0.1:{server.server_port}", timeout=5)
                try:
                    result = gc.collect_once(client, Path(sandbox) / "console.db",
                                             since_ts=gc.parse_day("2026-11-01"), page_size=1)
                finally:
                    client.close()
            self.assertEqual(result["written"], 2)
            self.assertEqual(result["pages"], 2)
            self.assertEqual(len(seen), 2)
            for authorization, xtx, expected in seen:
                self.assertEqual(authorization, "fixture-token")
                self.assertEqual(xtx, expected)
        finally:
            server.shutdown()
            server.server_close()


class TestBindingsAndStats(unittest.TestCase):
    def setUp(self):
        self.sandbox = tempfile.TemporaryDirectory(prefix="grsai-stats-test-")
        self.db_path = Path(self.sandbox.name) / "console.db"
        self.since = gc.parse_day("2026-11-01")
        self.until = gc.parse_day("2026-11-12", end_of_day=True)
        self.aggregates = [
            {"date": "2026-11-10", "model": "nano-banana-2.1", "apikey": "sk-c********3267", "consumedCredits": 1200},
            {"date": "2026-11-10", "model": "wan-3.0", "apikey": "sk-3********8487", "consumedCredits": 3300},
        ]

    def tearDown(self):
        self.sandbox.cleanup()

    def _seed(self, aggregates=None, pages=None):
        pages = pages if pages is not None else [{"list": [], "totalPage": 1}]
        gc.collect_once(AggregateClient(pages, aggregates if aggregates is not None else self.aggregates),
                        self.db_path, since_ts=self.since)

    def _stats(self):
        return gc.query_stats(self.db_path, self.since, self.until, credits_per_yuan=20000)

    def test_binding_crud(self):
        gc.save_binding(self.db_path, "sk-c********3267", "alice", "图片", "note", "op")
        rows = gc.list_bindings(self.db_path)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["tenant"], "alice")
        gc.save_binding(self.db_path, "sk-c********3267", "bob", "", "", "op")
        self.assertEqual(gc.list_bindings(self.db_path)[0]["tenant"], "bob")
        self.assertTrue(gc.delete_binding(self.db_path, "sk-c********3267"))
        self.assertEqual(gc.list_bindings(self.db_path), [])
        self.assertFalse(gc.delete_binding(self.db_path, "sk-c********3267"))

    def test_query_stats_groups_yuan_and_category(self):
        self._seed()
        stats = self._stats()
        self.assertEqual(stats["source"], "aggregate")
        self.assertEqual(stats["totals"]["consumedCredits"], 4500)
        self.assertEqual(stats["totals"]["yuan"], 0.225)
        self.assertEqual(stats["totals"]["keys"], 2)
        self.assertEqual(gc.known_keys(self.db_path), ["sk-3********8487", "sk-c********3267"])
        by_key = {row["apikey"]: row for row in stats["byKey"]}
        self.assertEqual(by_key["sk-c********3267"]["consumedCredits"], 1200)
        self.assertEqual(by_key["sk-c********3267"]["yuan"], 0.06)
        self.assertEqual({row["group"] for row in stats["byTenant"]}, {"未绑定"})
        by_model = {row["model"]: row for row in stats["byModel"]}
        self.assertEqual(by_model["nano-banana-2.1"]["category"], "image")
        self.assertEqual(by_model["wan-3.0"]["category"], "video")
        self.assertAlmostEqual(sum(row["sharePct"] for row in stats["byModel"]), 100.0, places=1)

    def test_nano_banana_3_is_a_per_request_image_model(self):
        info = gc.model_info("nano-banana-3")
        self.assertEqual((info.category, info.billing, info.unit_credits), ("image", "per-request", 1400))
        self._seed([{
            "date": "2026-11-10", "model": info.name, "apikey": "sk-c********3267", "consumedCredits": 1400,
        }])
        row, = self._stats()["byModel"]
        self.assertEqual((row["model"], row["category"], row["yuan"]), ("nano-banana-3", "image", 0.07))

    def test_local_video_binding_keeps_mask_and_counts_calls(self):
        full = "sk-deadbeefdeadbeefdeadbeefdeadbeef"
        saved = gc.save_binding(self.db_path, full, "yangyuqin", "A组", "本地关联", "op")
        self.assertEqual(saved["apikey"], "sk-d********beef")
        self.assertNotIn("deadbeefdeadbeefdeadbeefdead", json.dumps(saved))
        report = {"tenants": [{"user": "yangyuqin", "days": [
            {"date": "2026-11-10", "features": [["tool", "generate_video", 2, 0], ["tool", "other", 9, 0]]},
            {"date": "2026-12-01", "features": [["tool", "generate_video", 5, 0]]},
        ]}]}
        counts = gc.video_tasks_by_tenant(report, "2026-11-01", "2026-11-12")
        stats = gc.query_stats(self.db_path, self.since, self.until, credits_per_yuan=20000, video_tasks=counts)
        row = next(item for item in stats["byKey"] if item["apikey"] == "sk-d********beef")
        self.assertEqual(row["consumedCredits"], 0)
        self.assertEqual(row["videoTasks"], 2)
        self.assertEqual(row["tenant"], "yangyuqin")
        self.assertEqual(stats["totals"]["videoTasks"], 2)
        self.assertEqual(stats["totals"]["consumedCredits"], 0)
        self.assertEqual(gc.ensure_local_video_bindings(self.db_path), len(gc.LOCAL_VIDEO_BINDINGS))
        self.assertEqual(gc.ensure_local_video_bindings(self.db_path), 0)

    def test_rebinding_remaps_history(self):
        self._seed()
        gc.save_binding(self.db_path, "sk-c********3267", "alice", "图片", "", "op")
        gc.save_binding(self.db_path, "sk-3********8487", None, "公共", "", "op")
        groups = {row["group"]: row for row in self._stats()["byTenant"]}
        self.assertEqual(groups["alice"]["consumedCredits"], 1200)
        self.assertEqual(groups["公共"]["consumedCredits"], 3300)
        gc.save_binding(self.db_path, "sk-c********3267", "bob", "", "", "op")
        groups = {row["group"] for row in self._stats()["byTenant"]}
        self.assertIn("bob", groups)
        self.assertNotIn("alice", groups)

    def test_query_stats_logs_fallback_negates(self):
        pages = [{"list": [_record("a1", "2026-11-10 12:00:00", -10)], "totalPage": 1}]
        self._seed(aggregates=[], pages=pages)
        stats = self._stats()
        self.assertEqual(stats["source"], "logs")
        self.assertEqual(stats["totals"]["consumedCredits"], 10)
        self.assertEqual(stats["byKey"], [])

    def test_persist_session_token_guard(self):
        path = self.db_path.parent / "grsai-token"
        session = GrsaiSession(token="abc.def.ghi", is_auth=True)
        self.assertTrue(gc.persist_session_token(path, session))
        self.assertEqual(path.read_text(encoding="utf-8"), "abc.def.ghi")
        path.write_text("Token: abc\nother secret", encoding="utf-8")
        self.assertFalse(gc.persist_session_token(path, session))
        self.assertIn("other secret", path.read_text(encoding="utf-8"))
        self.assertFalse(gc.persist_session_token(path, GrsaiSession(token="x", is_auth=False)))


class TestQueryLogs(unittest.TestCase):
    def setUp(self):
        self.sandbox = tempfile.TemporaryDirectory(prefix="grsai-logs-test-")
        self.db_path = Path(self.sandbox.name) / "console.db"
        self.since = gc.parse_day("2026-11-01")
        self.until = gc.parse_day("2026-11-12", end_of_day=True)

        def rec(task_id, create_time, credits, model, result_type, remark):
            return {"taskId": task_id, "createTime": create_time, "modelName": model,
                    "credits": credits, "resultType": result_type, "service": "chat", "remark": remark}

        pages = [{"list": [
            rec("t1", "2026-11-10 12:00:00", -10, "gpt-4o", 0, "消耗积分"),
            rec("t2", "2026-11-10 09:00:00", -5, "gpt-4o", 1, "消耗积分"),
            rec("t3", "2026-11-09 08:00:00", 5, "gpt-image-2", 2, "退款冲正"),
            rec("t4", "2026-11-01 00:00:01", -3, "gpt-image-2", 0, "消耗积分"),
        ], "totalPage": 1}]
        gc.collect_once(FakeClient(pages), self.db_path, since_ts=self.since)

    def tearDown(self):
        self.sandbox.cleanup()

    def _query(self, **kwargs):
        return gc.query_logs(self.db_path, self.since, self.until, credits_per_yuan=20000, **kwargs)

    def test_filter_by_model_and_summary(self):
        result = self._query(model="gpt-4o")
        self.assertEqual(result["total"], 2)
        self.assertEqual(len(result["rows"]), 2)
        self.assertEqual(result["summary"]["totals"]["consumedCredits"], 15)
        self.assertEqual(result["summary"]["totals"]["tasks"], 2)
        self.assertEqual(result["summary"]["totals"]["models"], 1)
        self.assertEqual(result["summary"]["byModel"][0]["model"], "gpt-4o")
        self.assertEqual(result["models"], ["gpt-4o", "gpt-image-2"])

    def test_filter_by_result_type_refund_negates(self):
        result = self._query(result_type=2)
        self.assertEqual(result["total"], 1)
        self.assertEqual(result["rows"][0]["taskId"], "t3")
        self.assertEqual(result["summary"]["totals"]["consumedCredits"], -5)

    def test_keyword_matches_remark(self):
        result = self._query(keyword="退款")
        self.assertEqual(result["total"], 1)
        self.assertEqual(result["rows"][0]["taskId"], "t3")

    def test_pagination_and_sort(self):
        first = self._query(page_size=2, sort="credits", order="asc")
        self.assertEqual(first["total"], 4)
        self.assertEqual([r["taskId"] for r in first["rows"]], ["t1", "t2"])
        second = self._query(page=2, page_size=2, sort="credits", order="asc")
        self.assertEqual([r["taskId"] for r in second["rows"]], ["t4", "t3"])

    def test_time_range_excludes_older(self):
        result = gc.query_logs(self.db_path, gc.parse_day("2026-11-09"),
                               gc.parse_day("2026-11-10", end_of_day=True), credits_per_yuan=20000)
        self.assertEqual(result["total"], 3)
        self.assertNotIn("t4", [r["taskId"] for r in result["rows"]])


if __name__ == "__main__":
    unittest.main()
