"""使用分析第二期后端：只读快照各租户 analytics.sqlite，归档后按上海日汇总。

三源口径互相独立：
- 产品埋点：租户 storages/analytics.sqlite（成员主键是租户目录名，不用 DeepSeek user_id）
- 生图费用估算：既有 /api/usage 扫描结果按出图单价估算
- grsai 平台参考金额：现有平台消费日汇总

严禁把 prompt、模型回复、密钥或自由文本写入归档库。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sqlite3
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

from .config import get_config
from . import grsai_collect as gc
from .grsai import service as grsai_service
from .usage import scanner as usage_scanner

log = logging.getLogger("console.usage.analytics")

SHANGHAI = timezone(timedelta(hours=8))
DAY_MS = 86_400_000
MAX_SPAN_DAYS = 366
DEFAULT_DAYS = 30
BOOT_DELAY_SECONDS = 30.0
ARCHIVE_NAME = "usage-analytics-archive.sqlite"

# 与 frontend-react usage-logic.ts 的 IMAGE_CALL_PRICE_MILLI 保持一致（毫元）。
IMAGE_CALL_PRICE_MILLI: dict[str, int] = {
    "gpt-image-2": 30,
    "gpt-image-2.5": 30,
    "gpt-image-2.6": 30,
    "gpt-image-2.5-flare": 100,
    "gpt-image-2.6-flare": 100,
    "gpt-image-2-vip": 100,
    "gpt-image-2.5-sunburst": 120,
    "gpt-image-2.6-sunburst": 120,
    "nano-banana-2": 60,
    "nano-banana-2.1": 60,
    "nano-banana-3": 70,
    "nano-banana-2-lite": 22,
    "nano-banana-fast": 22,
    "nano-banana-pro": 90,
    "nano-banana-2-cl": 300,
    "nano-banana-2-2k-cl": 450,
    "nano-banana-pro-cl": 500,
    "nano-banana-2-4k-cl": 650,
    "nano-banana-pro-4k-vip": 900,
}

FEATURE_REGISTRY: dict[str, dict[str, Any]] = {
    "image_gen": {
        "label": "Image2 生图",
        "actions": {
            "entry_action": "入口点击",
            "submit": "提交生成",
            "completed": "生成完成",
            "result_action": "结果被使用",
        },
        "funnel": True,
    },
}

# 勾选/取消勾选、清除选择不是结果被使用，不能计入漏斗第三步和采纳口径。
NON_USAGE_RESULT_ACTIONS = frozenset({"toggle_select", "batch_clear_selection"})
NON_USAGE_RESULT_LABELS = {
    "toggle_select": "勾选",
    "batch_clear_selection": "清除选择",
}

SAFE_TOKEN = re.compile(r"^[A-Za-z0-9_.:@+-]{1,128}$")
SAFE_EVENT = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

STATUS_LABELS = {
    "new": "新活跃",
    "continuing": "持续活跃",
    "returning": "回流",
    "silent": "沉默",
}

EMPTY_FUNNEL = {
    "steps": [
        {"id": "submit", "event": "image_gen.submit", "label": "提交", "jobs": 0, "events": 0, "users": 0},
        {"id": "completed", "event": "image_gen.completed", "label": "完成", "jobs": 0, "events": 0, "users": 0},
        {"id": "resultUsed", "event": "image_gen.result_action", "label": "结果被使用", "jobs": 0, "events": 0, "users": 0},
    ],
    "conversion": {"submitToCompleted": None, "completedToResultUsed": None, "submitToResultUsed": None},
    "entryActions": [],
    "resultActions": [],
    "jobLinked": {"submitted": 0, "completed": 0, "resultUsed": 0},
}


def shanghai_day(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, SHANGHAI).strftime("%Y-%m-%d")


def shanghai_today() -> str:
    return datetime.now(SHANGHAI).strftime("%Y-%m-%d")


def parse_day(value: str) -> str:
    if not DATE_RE.match(value):
        raise ValueError("日期格式应为 YYYY-MM-DD")
    datetime.strptime(value, "%Y-%m-%d")
    return value


def day_start_ms(day: str) -> int:
    return int(datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=SHANGHAI).timestamp() * 1000)


def add_days(day: str, delta: int) -> str:
    base = datetime.strptime(day, "%Y-%m-%d")
    return (base + timedelta(days=delta)).strftime("%Y-%m-%d")


def week_start(day: str) -> str:
    date = datetime.strptime(day, "%Y-%m-%d")
    return (date - timedelta(days=date.weekday())).strftime("%Y-%m-%d")


def iter_days(start: str, end: str) -> list[str]:
    days = []
    current = start
    while current <= end:
        days.append(current)
        current = add_days(current, 1)
    return days


def safe_token(value: object, pattern: re.Pattern[str] = SAFE_TOKEN) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or not pattern.match(text):
        return None
    return text


def _dir_writable(path: Path) -> bool:
    """实际尝试在目录里创建并删除探测文件。Windows 上 os.access(W_OK) 不能反映目录 ACL。"""
    if not path.is_dir():
        return False
    probe = path / f".ua-write-{os.getpid()}-{time.time_ns()}"
    try:
        fd = os.open(str(probe), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except OSError:
        return False
    try:
        os.close(fd)
    finally:
        try:
            os.unlink(str(probe))
        except OSError:
            pass
    return True


def _sqlite_uri(path: Path, query: str) -> str:
    resolved = path.resolve()
    return "file:" + quote(resolved.as_posix(), safe="/:") + "?" + query


def list_tenant_homes(root: Path) -> list[tuple[str, Path]]:
    """与 tenant-usage-report.mjs 相同：目录名即网关登录名，需有 sessions 或 storages。"""
    if not root.is_dir():
        return []
    homes: list[tuple[str, Path]] = []
    try:
        names = sorted(root.iterdir(), key=lambda p: p.name)
    except OSError:
        return []
    for entry in names:
        if entry.name.startswith("."):
            continue
        try:
            if not entry.is_dir():
                continue
        except OSError:
            continue
        if (entry / "sessions").exists() or (entry / "storages").exists():
            homes.append((entry.name, entry))
    return homes


def snapshot_analytics_db(db_path: Path, dest_path: Path) -> str:
    """只读快照到 dest_path。默认 mode=ro + backup；仅目录不可写且无 -wal 时回退 immutable=1。

    返回实际采用的打开方式：backup 或 immutable。
    """
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    if dest_path.exists():
        dest_path.unlink()
    wal_path = Path(str(db_path) + "-wal")
    directory = db_path.parent
    try:
        _backup_readonly(db_path, dest_path)
        return "backup"
    except sqlite3.Error:
        # 目录不可写时 SQLite 可能无法创建 -shm；无 WAL 才能安全回退 immutable。
        if (not _dir_writable(directory)) and (not wal_path.exists()):
            if dest_path.exists():
                dest_path.unlink()
            _copy_immutable(db_path, dest_path)
            return "immutable"
        raise


def _backup_readonly(db_path: Path, dest_path: Path) -> None:
    src = sqlite3.connect(_sqlite_uri(db_path, "mode=ro"), uri=True, timeout=5)
    try:
        dst = sqlite3.connect(str(dest_path))
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()


def _copy_immutable(db_path: Path, dest_path: Path) -> None:
    src = sqlite3.connect(_sqlite_uri(db_path, "immutable=1"), uri=True, timeout=5)
    try:
        dst = sqlite3.connect(str(dest_path))
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()


def _table_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return {str(row[1]) for row in rows}


def _read_props(raw: object) -> dict[str, Any]:
    if not isinstance(raw, str) or not raw:
        return {}
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def extract_safe_fields(row: sqlite3.Row) -> dict[str, Any] | None:
    """从明细行抽出可归档字段。DeepSeek user_id 只忽略，不当成员主键。"""
    event_id = safe_token(row["event_id"] if "event_id" in row.keys() else None)
    event_name = safe_token(row["event_name"] if "event_name" in row.keys() else None, SAFE_EVENT)
    occurred = row["occurred_at"] if "occurred_at" in row.keys() else None
    if not event_id or not event_name:
        return None
    try:
        occurred_at = int(occurred)
    except (TypeError, ValueError):
        return None
    if occurred_at <= 0:
        return None
    props = _read_props(row["props_json"] if "props_json" in row.keys() else None)
    job_id = (
        safe_token(row["job_id"] if "job_id" in row.keys() else None)
        or safe_token(props.get("job_id"))
        or safe_token(props.get("jobId"))
    )
    status = safe_token(row["status"] if "status" in row.keys() else None) or safe_token(props.get("status")) or ""
    model = safe_token(row["model"] if "model" in row.keys() else None) or safe_token(props.get("model")) or ""
    source = safe_token(row["source"] if "source" in row.keys() else None) or ""
    entry = safe_token(props.get("entry"))
    result_action = None
    entry_action = None
    action = safe_token(props.get("action"))
    if event_name == "image_gen.result_action":
        result_action = action
    elif event_name == "image_gen.entry_action":
        entry_action = action
        entry = entry or action
    elif event_name == "image_gen.submit":
        entry = entry or safe_token(props.get("entry"))
    return {
        "event_id": event_id,
        "occurred_at": occurred_at,
        "day": shanghai_day(occurred_at),
        "event_name": event_name,
        "status": status,
        "model": model,
        "job_id": job_id,
        "entry": entry,
        "entry_action": entry_action,
        "result_action": result_action,
        "source": source,
    }


def read_snapshot_events(snapshot_path: Path) -> list[dict[str, Any]]:
    conn = sqlite3.connect(str(snapshot_path))
    conn.row_factory = sqlite3.Row
    try:
        tables = {str(r[0]) for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "analytics_events" not in tables:
            return []
        columns = _table_columns(conn, "analytics_events")
        wanted = [name for name in (
            "event_id", "occurred_at", "event_name", "source", "job_id",
            "status", "model", "props_json", "user_id",
        ) if name in columns]
        if "event_id" not in wanted or "event_name" not in wanted or "occurred_at" not in wanted:
            return []
        # Experience details belong to the tenant. Only legacy events enter the central archive.
        rows = conn.execute(f"SELECT {', '.join(wanted)} FROM analytics_events WHERE event_name <> 'ux.action'")
        events = []
        for row in rows:
            item = extract_safe_fields(row)
            if item is not None:
                events.append(item)
        return events
    finally:
        conn.close()


class AnalyticsArchive:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()

    def connect(self) -> sqlite3.Connection:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.path), timeout=10)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=5000")
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS analytics_events (
                tenant_user TEXT NOT NULL,
                event_id TEXT NOT NULL,
                occurred_at INTEGER NOT NULL,
                day TEXT NOT NULL,
                event_name TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT '',
                model TEXT NOT NULL DEFAULT '',
                job_id TEXT,
                entry TEXT,
                entry_action TEXT,
                result_action TEXT,
                source TEXT,
                PRIMARY KEY (tenant_user, event_id)
            );
            CREATE INDEX IF NOT EXISTS idx_archive_day ON analytics_events(day);
            CREATE INDEX IF NOT EXISTS idx_archive_user_day ON analytics_events(tenant_user, day);
            CREATE INDEX IF NOT EXISTS idx_archive_event ON analytics_events(event_name, day);
            CREATE INDEX IF NOT EXISTS idx_archive_job ON analytics_events(job_id);
            CREATE TABLE IF NOT EXISTS analytics_daily (
                day TEXT NOT NULL,
                tenant_user TEXT NOT NULL,
                event_name TEXT NOT NULL,
                status TEXT NOT NULL,
                model TEXT NOT NULL,
                count INTEGER NOT NULL,
                PRIMARY KEY (day, tenant_user, event_name, status, model)
            );
            CREATE TABLE IF NOT EXISTS tenant_scan (
                tenant_user TEXT PRIMARY KEY,
                has_analytics_data INTEGER NOT NULL,
                last_event_at INTEGER,
                last_synced_at INTEGER,
                open_mode TEXT,
                error TEXT
            );
            CREATE TABLE IF NOT EXISTS sync_state (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
        """)
        return conn

    def state_get(self, conn: sqlite3.Connection, key: str, default: str = "") -> str:
        row = conn.execute("SELECT value FROM sync_state WHERE key=?", (key,)).fetchone()
        return str(row[0]) if row else default

    def state_set(self, conn: sqlite3.Connection, key: str, value: object) -> None:
        conn.execute(
            "INSERT INTO sync_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, str(value)),
        )

    def upsert_events(self, conn: sqlite3.Connection, tenant_user: str, events: list[dict[str, Any]]) -> int:
        inserted = 0
        sql = """INSERT OR IGNORE INTO analytics_events (
            tenant_user, event_id, occurred_at, day, event_name, status, model,
            job_id, entry, entry_action, result_action, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"""
        for event in events:
            cur = conn.execute(sql, (
                tenant_user, event["event_id"], event["occurred_at"], event["day"],
                event["event_name"], event["status"], event["model"], event["job_id"],
                event["entry"], event["entry_action"], event["result_action"], event["source"],
            ))
            inserted += cur.rowcount
        return inserted

    def rebuild_daily(self, conn: sqlite3.Connection) -> None:
        conn.execute("DELETE FROM analytics_daily")
        conn.execute("""
            INSERT INTO analytics_daily(day, tenant_user, event_name, status, model, count)
            SELECT day, tenant_user, event_name, status, model, COUNT(*)
            FROM analytics_events
            GROUP BY day, tenant_user, event_name, status, model
        """)


def archive_path() -> Path:
    return Path(get_config().database.path).parent / ARCHIVE_NAME


def snapshot_dir() -> Path:
    return Path(get_config().database.path).parent / "analytics-snapshots"


class AnalyticsService:
    def __init__(self) -> None:
        self.running = False
        self.error = ""
        self.last_synced_at: int | None = None
        self._task: asyncio.Task | None = None
        self._sync_lock = threading.Lock()

    @property
    def configured(self) -> bool:
        return bool(get_config().usage.tenant_root)

    def archive(self) -> AnalyticsArchive:
        return AnalyticsArchive(archive_path())

    def status(self) -> dict[str, Any]:
        last = self.last_synced_at
        if last is None and archive_path().exists():
            try:
                conn = self.archive().connect()
                try:
                    raw = self.archive().state_get(conn, "last_synced_at")
                    last = int(raw) if raw else None
                finally:
                    conn.close()
            except (OSError, sqlite3.Error, ValueError):
                last = None
        return {
            "configured": self.configured,
            "running": self.running,
            "lastSyncedAt": last,
            "error": self.error,
        }

    def sync_once(self) -> dict[str, Any]:
        """增量同步全部租户埋点。未配置租户根目录时返回空结果，不报错。"""
        with self._sync_lock:
            return self._sync_once_locked()

    def _sync_once_locked(self) -> dict[str, Any]:
        self.running = True
        started = int(time.time() * 1000)
        warnings: list[str] = []
        scanned = 0
        with_data = 0
        inserted = 0
        try:
            archive = self.archive()
            conn = archive.connect()
            try:
                root_raw = get_config().usage.tenant_root
                homes = list_tenant_homes(Path(root_raw)) if root_raw else []
                snap_root = snapshot_dir()
                snap_root.mkdir(parents=True, exist_ok=True)
                for user, home in homes:
                    scanned += 1
                    db_path = home / "storages" / "analytics.sqlite"
                    if not db_path.is_file():
                        conn.execute(
                            """INSERT INTO tenant_scan(tenant_user, has_analytics_data, last_event_at, last_synced_at, open_mode, error)
                               VALUES(?,?,?,?,?,?)
                               ON CONFLICT(tenant_user) DO UPDATE SET
                                 has_analytics_data=excluded.has_analytics_data,
                                 last_synced_at=excluded.last_synced_at,
                                 open_mode=excluded.open_mode,
                                 error=excluded.error""",
                            (user, 0, None, started, None, None),
                        )
                        continue
                    tmp_dir = Path(tempfile.mkdtemp(prefix=f"analytics-{user}-", dir=str(snap_root)))
                    snapshot = tmp_dir / "analytics.sqlite"
                    try:
                        mode = snapshot_analytics_db(db_path, snapshot)
                        events = read_snapshot_events(snapshot)
                        added = archive.upsert_events(conn, user, events)
                        inserted += added
                        last_event = max((e["occurred_at"] for e in events), default=None)
                        has_data = 1 if events or _snapshot_has_table(snapshot) else 0
                        if has_data:
                            with_data += 1
                        conn.execute(
                            """INSERT INTO tenant_scan(tenant_user, has_analytics_data, last_event_at, last_synced_at, open_mode, error)
                               VALUES(?,?,?,?,?,?)
                               ON CONFLICT(tenant_user) DO UPDATE SET
                                 has_analytics_data=excluded.has_analytics_data,
                                 last_event_at=COALESCE(excluded.last_event_at, tenant_scan.last_event_at),
                                 last_synced_at=excluded.last_synced_at,
                                 open_mode=excluded.open_mode,
                                 error=excluded.error""",
                            (user, has_data, last_event, started, mode, None),
                        )
                    except (OSError, sqlite3.Error, ValueError) as e:
                        warnings.append(f"{user}: {e}")
                        conn.execute(
                            """INSERT INTO tenant_scan(tenant_user, has_analytics_data, last_event_at, last_synced_at, open_mode, error)
                               VALUES(?,?,?,?,?,?)
                               ON CONFLICT(tenant_user) DO UPDATE SET
                                 last_synced_at=excluded.last_synced_at,
                                 error=excluded.error""",
                            (user, 0, None, started, None, str(e) or type(e).__name__),
                        )
                    finally:
                        for leftover in tmp_dir.glob("*"):
                            try:
                                leftover.unlink()
                            except OSError:
                                pass
                        try:
                            tmp_dir.rmdir()
                        except OSError:
                            pass
                archive.rebuild_daily(conn)
                archive.state_set(conn, "last_synced_at", started)
                archive.state_set(conn, "covered_tenants", scanned)
                archive.state_set(conn, "tenants_with_analytics", with_data)
                conn.commit()
            finally:
                conn.close()
            self.last_synced_at = started
            self.error = ""
            return {
                "scanned": scanned,
                "withAnalytics": with_data,
                "inserted": inserted,
                "warnings": warnings,
                "lastSyncedAt": started,
            }
        except (OSError, sqlite3.Error) as e:
            self.error = str(e) or type(e).__name__
            log.warning("埋点归档同步失败：%s", self.error)
            raise
        finally:
            self.running = False

    async def run_once(self) -> bool:
        if self.running or not self.configured:
            return False
        try:
            await asyncio.to_thread(self.sync_once)
            return True
        except (OSError, sqlite3.Error):
            return False

    def trigger(self) -> bool:
        if self.running or not self.configured:
            return False
        self._task = asyncio.create_task(self.run_once())
        return True

    async def loop(self) -> None:
        if not self.configured:
            return
        await asyncio.sleep(BOOT_DELAY_SECONDS)
        interval = max(1, get_config().usage.interval_minutes) * 60
        while True:
            await self.run_once()
            await asyncio.sleep(interval)

    def resolve_range(self, days: int | None, start: str | None, end: str | None) -> tuple[str, str, int]:
        today = shanghai_today()
        if start or end:
            if not start or not end:
                raise ValueError("start 与 end 需要同时提供")
            start_day = parse_day(start)
            end_day = parse_day(end)
        else:
            span = DEFAULT_DAYS if days is None else int(days)
            if span < 1:
                raise ValueError("days 须为正整数")
            if span > MAX_SPAN_DAYS:
                raise ValueError(f"时间跨度不能超过 {MAX_SPAN_DAYS} 天")
            end_day = today
            start_day = add_days(today, -(span - 1))
        if start_day > end_day:
            raise ValueError("起始日期不能晚于结束日期")
        span = (datetime.strptime(end_day, "%Y-%m-%d") - datetime.strptime(start_day, "%Y-%m-%d")).days + 1
        if span > MAX_SPAN_DAYS:
            raise ValueError(f"时间跨度不能超过 {MAX_SPAN_DAYS} 天")
        return start_day, end_day, span

    def query(self, days: int | None = None, start: str | None = None, end: str | None = None) -> dict[str, Any]:
        start_day, end_day, span = self.resolve_range(days, start, end)
        if self.configured:
            try:
                self.sync_once()
            except (OSError, sqlite3.Error) as e:
                self.error = str(e) or type(e).__name__
        return build_report(start_day, end_day, span, self)


def _snapshot_has_table(snapshot_path: Path) -> bool:
    conn = sqlite3.connect(str(snapshot_path))
    try:
        row = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='analytics_events'"
        ).fetchone()
        return row is not None
    finally:
        conn.close()


def _load_events(conn: sqlite3.Connection, start: str | None = None, end: str | None = None,
                 user: str | None = None) -> list[sqlite3.Row]:
    sql = "SELECT * FROM analytics_events WHERE 1=1"
    params: list[Any] = []
    if start:
        sql += " AND day >= ?"
        params.append(start)
    if end:
        sql += " AND day <= ?"
        params.append(end)
    if user:
        sql += " AND tenant_user = ?"
        params.append(user)
    sql += " ORDER BY occurred_at, tenant_user, event_id"
    return conn.execute(sql, params).fetchall()


def _tenant_scan_map(conn: sqlite3.Connection) -> dict[str, sqlite3.Row]:
    return {str(row["tenant_user"]): row for row in conn.execute("SELECT * FROM tenant_scan")}


def _rate(part: int, total: int) -> float | None:
    if total <= 0:
        return None
    return round(part / total, 4)


def _feature_of(event_name: str) -> tuple[str, str]:
    if "." in event_name:
        feature, action = event_name.split(".", 1)
        return feature, action
    return event_name, ""


def _result_action_name(row: sqlite3.Row) -> str:
    raw = row["result_action"] if "result_action" in row.keys() else None
    return str(raw or "unknown")


def is_non_usage_result_action(action: object) -> bool:
    return str(action or "") in NON_USAGE_RESULT_ACTIONS


def _is_non_usage_result_event(row: sqlite3.Row) -> bool:
    if str(row["event_name"]) != "image_gen.result_action":
        return False
    raw = row["result_action"] if "result_action" in row.keys() else None
    return is_non_usage_result_action(raw)


def _funnel_from_events(events: list[sqlite3.Row]) -> dict[str, Any]:
    submit_jobs: set[tuple[str, str]] = set()
    submit_unlinked = 0
    submit_events = 0
    submit_users: set[str] = set()
    completed_jobs: set[tuple[str, str]] = set()
    completed_events = 0
    completed_users: set[str] = set()
    result_jobs: set[tuple[str, str]] = set()
    result_events = 0
    result_users: set[str] = set()
    entry_counts: dict[str, dict[str, Any]] = {}
    result_counts: dict[str, dict[str, Any]] = {}

    for row in events:
        user = str(row["tenant_user"])
        name = str(row["event_name"])
        job_id = row["job_id"]
        if name == "image_gen.submit":
            submit_events += 1
            submit_users.add(user)
            if job_id:
                submit_jobs.add((user, str(job_id)))
            else:
                submit_unlinked += 1
        elif name == "image_gen.completed":
            completed_events += 1
            completed_users.add(user)
            if job_id:
                completed_jobs.add((user, str(job_id)))
        elif name == "image_gen.result_action":
            action = _result_action_name(row)
            raw_action = row["result_action"] if "result_action" in row.keys() else None
            if is_non_usage_result_action(raw_action):
                # 勾选/清除选择不计入「结果被使用」和结果操作使用口径。
                continue
            result_events += 1
            result_users.add(user)
            if job_id:
                result_jobs.add((user, str(job_id)))
            bucket = result_counts.setdefault(str(action), {"action": str(action), "count": 0, "users": set()})
            bucket["count"] += 1
            bucket["users"].add(user)
        elif name == "image_gen.entry_action":
            action = row["entry_action"] or row["entry"] or "unknown"
            bucket = entry_counts.setdefault(str(action), {"action": str(action), "count": 0, "users": set()})
            bucket["count"] += 1
            bucket["users"].add(user)

    submit_count = len(submit_jobs) + submit_unlinked
    completed_linked = {job for job in completed_jobs if job in submit_jobs} if submit_jobs else set()
    # 画板 submit 目前不带 job_id：完成步仍按 completed 的 job_id 去重计数，
    # 关联转化只在 submit 也带 job_id 时计算。
    completed_count = len(completed_jobs)
    used_linked = {job for job in result_jobs if job in completed_jobs}
    used_count = len(used_linked) if completed_jobs else len(result_jobs)

    steps = [
        {"id": "submit", "event": "image_gen.submit", "label": "提交",
         "jobs": submit_count, "events": submit_events, "users": len(submit_users),
         "linkedJobs": len(submit_jobs), "unlinkedEvents": submit_unlinked},
        {"id": "completed", "event": "image_gen.completed", "label": "完成",
         "jobs": completed_count, "events": completed_events, "users": len(completed_users),
         "linkedJobs": len(completed_linked)},
        {"id": "resultUsed", "event": "image_gen.result_action", "label": "结果被使用",
         "jobs": used_count, "events": result_events, "users": len(result_users),
         "linkedJobs": len(used_linked)},
    ]
    return {
        "steps": steps,
        "conversion": {
            "submitToCompleted": _rate(len(completed_linked) if submit_jobs else completed_count, submit_count),
            "completedToResultUsed": _rate(used_count, completed_count),
            "submitToResultUsed": _rate(used_count, submit_count),
        },
        "entryActions": [
            {"action": item["action"], "count": item["count"], "users": len(item["users"])}
            for item in sorted(entry_counts.values(), key=lambda r: (-r["count"], r["action"]))
        ],
        "resultActions": [
            {"action": item["action"], "count": item["count"], "users": len(item["users"])}
            for item in sorted(result_counts.values(), key=lambda r: (-r["count"], r["action"]))
        ],
        "jobLinked": {
            "submitted": len(submit_jobs),
            "completed": len(completed_linked),
            "resultUsed": len(used_linked),
        },
    }


def _adoption_from_events(events: list[sqlite3.Row]) -> dict[str, Any]:
    features: dict[str, dict[str, Any]] = {}
    for name, meta in FEATURE_REGISTRY.items():
        features[name] = {
            "feature": name,
            "label": meta["label"],
            "registered": True,
            "funnel": bool(meta.get("funnel")),
            "users": set(),
            "events": 0,
            "actions": {},
        }
    for row in events:
        feature, action = _feature_of(str(row["event_name"]))
        item = features.get(feature)
        if item is None:
            item = {
                "feature": feature,
                "label": feature,
                "registered": False,
                "funnel": False,
                "users": set(),
                "events": 0,
                "actions": {},
            }
            features[feature] = item
        non_usage = _is_non_usage_result_event(row)
        if not non_usage:
            item["users"].add(str(row["tenant_user"]))
            item["events"] += 1
            action_key = action or "_"
            action_name = action
            action_label = FEATURE_REGISTRY.get(feature, {}).get("actions", {}).get(action, action or feature)
        else:
            # 原始动作分布仍展示勾选/清除选择，但不计入功能采纳和「结果被使用」。
            action_name = _result_action_name(row)
            action_key = action_name
            action_label = NON_USAGE_RESULT_LABELS.get(action_name, action_name)
        bucket = item["actions"].setdefault(action_key, {
            "action": action_name,
            "label": action_label,
            "users": set(),
            "events": 0,
        })
        bucket["users"].add(str(row["tenant_user"]))
        bucket["events"] += 1
    rows = []
    for item in features.values():
        if not item["registered"] and item["events"] == 0:
            continue
        rows.append({
            "feature": item["feature"],
            "label": item["label"],
            "registered": item["registered"],
            "funnel": item["funnel"],
            "users": len(item["users"]),
            "events": item["events"],
            "actions": [
                {"action": bucket["action"], "label": bucket["label"],
                 "users": len(bucket["users"]), "events": bucket["events"]}
                for bucket in sorted(item["actions"].values(), key=lambda r: (-r["events"], r["action"]))
            ],
        })
    rows.sort(key=lambda r: (not r["registered"], -r["users"], -r["events"], r["feature"]))
    return {
        "registry": [
            {"feature": name, "label": meta["label"], "actions": list(meta["actions"]), "funnel": bool(meta.get("funnel"))}
            for name, meta in FEATURE_REGISTRY.items()
        ],
        "features": rows,
    }


def _member_activity(all_events: list[sqlite3.Row]) -> dict[str, dict[str, Any]]:
    members: dict[str, dict[str, Any]] = {}
    for row in all_events:
        user = str(row["tenant_user"])
        item = members.setdefault(user, {"days": set(), "firstDay": None, "lastDay": None})
        day = str(row["day"])
        item["days"].add(day)
        if item["firstDay"] is None or day < item["firstDay"]:
            item["firstDay"] = day
        if item["lastDay"] is None or day > item["lastDay"]:
            item["lastDay"] = day
    return members


def _retention_status(activity: dict[str, Any] | None, start: str, end: str, prev_start: str, prev_end: str) -> str:
    if not activity or not activity["days"]:
        return "silent"
    days: set[str] = activity["days"]
    current = any(start <= day <= end for day in days)
    previous = any(prev_start <= day <= prev_end for day in days)
    first = activity["firstDay"]
    if current and first and start <= first <= end:
        return "new"
    if current and previous:
        return "continuing"
    if current and not previous:
        return "returning"
    return "silent"


def _retention_report(all_events: list[sqlite3.Row], start: str, end: str, span: int,
                      users: list[str]) -> dict[str, Any]:
    activity = _member_activity(all_events)
    prev_end = add_days(start, -1)
    prev_start = add_days(prev_end, -(span - 1))
    members = []
    counts = {"new": 0, "continuing": 0, "returning": 0, "silent": 0}
    known = set(users) | set(activity)
    for user in sorted(known):
        status = _retention_status(activity.get(user), start, end, prev_start, prev_end)
        counts[status] += 1
        info = activity.get(user) or {}
        members.append({
            "user": user,
            "status": status,
            "statusLabel": STATUS_LABELS[status],
            "firstActiveDay": info.get("firstDay"),
            "lastActiveDay": info.get("lastDay"),
            "activeDays": len([d for d in info.get("days", set()) if start <= d <= end]),
        })

    cohorts: dict[str, dict[str, Any]] = {}
    range_weeks = []
    cursor = week_start(start)
    last_week = week_start(end)
    while cursor <= last_week:
        range_weeks.append(cursor)
        cursor = add_days(cursor, 7)
    for user, info in activity.items():
        first = info.get("firstDay")
        if not first:
            continue
        cohort = week_start(first)
        bucket = cohorts.setdefault(cohort, {"cohortWeek": cohort, "users": set(), "weeks": {}})
        bucket["users"].add(user)
        for day in info["days"]:
            week = week_start(day)
            bucket["weeks"].setdefault(week, set()).add(user)
    cohort_rows = []
    for cohort, bucket in sorted(cohorts.items()):
        size = len(bucket["users"])
        periods = []
        week = cohort
        index = 0
        while week <= last_week:
            retained = len(bucket["weeks"].get(week, set()))
            periods.append({
                "weekIndex": index,
                "weekStart": week,
                "retained": retained,
                "rate": _rate(retained, size),
            })
            week = add_days(week, 7)
            index += 1
            if index > 52:
                break
        cohort_rows.append({"cohortWeek": cohort, "size": size, "periods": periods})
    return {
        "window": {"start": start, "end": end, "previousStart": prev_start, "previousEnd": prev_end},
        "summary": {**counts, "labels": STATUS_LABELS},
        "cohorts": cohort_rows,
        "members": members,
    }


def _image_models_from_features(features: list, verified: bool) -> list[dict[str, Any]]:
    models: dict[str, dict[str, Any]] = {}
    for row in features or []:
        if not isinstance(row, (list, tuple)) or len(row) < 3:
            continue
        category, feature, count = row[0], row[1], row[2]
        if category not in ("image2Model", "image2ModelImages", "image2ModelImagesMissing"):
            continue
        model = "未知模型" if feature in ("?", "", None) else str(feature)
        item = models.setdefault(model, {"model": model, "jobs": 0, "images": 0, "hasImages": False, "missing": False})
        n = int(count or 0)
        if category == "image2Model":
            item["jobs"] += n
        elif category == "image2ModelImages":
            item["images"] += n
            item["hasImages"] = True
        elif n > 0:
            item["missing"] = True
    out = []
    for item in models.values():
        if item["jobs"] <= 0:
            continue
        unit = IMAGE_CALL_PRICE_MILLI.get(item["model"])
        images = item["images"] if verified and item["hasImages"] and not item["missing"] else None
        per_job = str(item["model"]).startswith("nano-banana-3 图层拆分 · ")
        quantity = item["jobs"] if per_job else images
        amount_milli = None if unit is None or quantity is None else quantity * unit
        out.append({
            "model": item["model"],
            "jobs": item["jobs"],
            "images": images,
            "estimateYuan": None if amount_milli is None else round(amount_milli / 1000, 4),
            "unpriced": amount_milli is None,
        })
    return out


def _usage_cost(report: dict | None, start: str, end: str) -> dict[str, Any]:
    empty = {"available": False, "byDay": [], "byModel": [], "totalYuan": None, "unpricedModels": 0}
    if not report:
        return empty
    verified = "image2ModelImagesMissing" in (report.get("categories") or {})
    by_day: dict[str, dict[str, Any]] = {day: {"date": day, "estimateYuan": 0.0, "unpricedModels": 0, "models": {}} for day in iter_days(start, end)}
    by_model: dict[str, dict[str, Any]] = {}
    total = 0.0
    priced_any = False
    unpriced_models: set[str] = set()
    for tenant in report.get("tenants") or []:
        for day in tenant.get("days") or []:
            date = day.get("date")
            if date not in by_day:
                continue
            for item in _image_models_from_features(day.get("features") or [], verified):
                model_row = by_model.setdefault(item["model"], {
                    "model": item["model"], "jobs": 0, "images": 0, "estimateYuan": 0.0, "unpriced": False,
                })
                model_row["jobs"] += item["jobs"]
                if item["images"] is not None:
                    model_row["images"] += item["images"]
                day_models = by_day[date]["models"]
                day_model = day_models.setdefault(item["model"], {"model": item["model"], "estimateYuan": 0.0, "unpriced": False})
                if item["estimateYuan"] is None:
                    model_row["unpriced"] = True
                    day_model["unpriced"] = True
                    by_day[date]["unpricedModels"] += 1
                    unpriced_models.add(item["model"])
                else:
                    priced_any = True
                    model_row["estimateYuan"] = round(model_row["estimateYuan"] + item["estimateYuan"], 4)
                    day_model["estimateYuan"] = round(day_model["estimateYuan"] + item["estimateYuan"], 4)
                    by_day[date]["estimateYuan"] = round(by_day[date]["estimateYuan"] + item["estimateYuan"], 4)
                    total += item["estimateYuan"]
    return {
        "available": True,
        "byDay": [
            {"date": day, "estimateYuan": row["estimateYuan"], "unpricedModels": row["unpricedModels"]}
            for day, row in by_day.items()
        ],
        "byModel": [
            {**row, "estimateYuan": None if row["unpriced"] and row["estimateYuan"] == 0 else row["estimateYuan"]}
            for row in sorted(by_model.values(), key=lambda r: (-(r["estimateYuan"] or 0), r["model"]))
        ],
        "totalYuan": round(total, 4) if priced_any or not unpriced_models else None,
        "unpricedModels": len(unpriced_models),
    }


def _grsai_cost(start: str, end: str) -> dict[str, Any]:
    empty = {"available": False, "byDay": [], "byModel": [], "totalYuan": None, "creditsPerYuan": None}
    try:
        db = grsai_service.db_path()
        if not Path(db).exists():
            return empty
        since = gc.parse_day(start)
        until = gc.parse_day(end, end_of_day=True)
        stats = gc.query_stats(Path(db), since, until)
    except Exception as e:  # noqa: BLE001 - 平台库缺失时费用对照降级
        log.warning("读取 grsai 日汇总失败：%s", e)
        return empty
    by_day_map = {row["date"]: row for row in stats.get("byDay") or []}
    by_day = []
    for day in iter_days(start, end):
        row = by_day_map.get(day) or {}
        by_day.append({
            "date": day,
            "referenceYuan": float(row.get("yuan") or 0),
            "consumedCredits": float(row.get("consumedCredits") or 0),
        })
    by_model = [
        {
            "model": row.get("model") or "未知模型",
            "referenceYuan": float(row.get("yuan") or 0),
            "consumedCredits": float(row.get("consumedCredits") or 0),
        }
        for row in stats.get("byModel") or []
    ]
    totals = stats.get("totals") or {}
    return {
        "available": True,
        "byDay": by_day,
        "byModel": by_model,
        "totalYuan": float(totals.get("yuan") or 0),
        "creditsPerYuan": stats.get("creditsPerYuan"),
        "source": stats.get("source"),
    }


def _cost_compare(usage_cost: dict[str, Any], grsai_cost: dict[str, Any], start: str, end: str) -> dict[str, Any]:
    usage_days = {row["date"]: row for row in usage_cost.get("byDay") or []}
    grsai_days = {row["date"]: row for row in grsai_cost.get("byDay") or []}
    by_day = []
    for day in iter_days(start, end):
        by_day.append({
            "date": day,
            "imageEstimateYuan": (usage_days.get(day) or {}).get("estimateYuan"),
            "grsaiReferenceYuan": (grsai_days.get(day) or {}).get("referenceYuan"),
        })
    models = {}
    for row in usage_cost.get("byModel") or []:
        models.setdefault(row["model"], {"model": row["model"], "imageEstimateYuan": None, "grsaiReferenceYuan": None})
        models[row["model"]]["imageEstimateYuan"] = row.get("estimateYuan")
    for row in grsai_cost.get("byModel") or []:
        models.setdefault(row["model"], {"model": row["model"], "imageEstimateYuan": None, "grsaiReferenceYuan": None})
        models[row["model"]]["grsaiReferenceYuan"] = row.get("referenceYuan")
    return {
        "note": "生图费用估算与 grsai 平台参考金额口径不同，两个字段独立返回，绝不相加。",
        "imageEstimate": {
            "label": "生图费用估算",
            "caption": "按出图单价估算，与平台消费参考金额口径不同",
            "available": usage_cost.get("available"),
            "totalYuan": usage_cost.get("totalYuan"),
            "unpricedModels": usage_cost.get("unpricedModels"),
        },
        "grsaiReference": {
            "label": "grsai 平台参考金额",
            "caption": "来自现有平台消费日汇总，按积分折算人民币",
            "available": grsai_cost.get("available"),
            "totalYuan": grsai_cost.get("totalYuan"),
            "creditsPerYuan": grsai_cost.get("creditsPerYuan"),
        },
        "byDay": by_day,
        "byModel": sorted(models.values(), key=lambda r: r["model"]),
        "totals": {
            "imageEstimateYuan": usage_cost.get("totalYuan"),
            "grsaiReferenceYuan": grsai_cost.get("totalYuan"),
        },
    }


def empty_report(start: str, end: str, span: int, service: AnalyticsService) -> dict[str, Any]:
    usage_cost = _usage_cost(usage_scanner.report, start, end)
    grsai_cost = _grsai_cost(start, end)
    return {
        "range": {"start": start, "end": end, "days": span, "timeZone": "Asia/Shanghai"},
        "sources": {
            "hasAnalyticsData": False,
            "lastSyncedAt": service.status().get("lastSyncedAt"),
            "coveredTenants": 0,
            "tenantsWithAnalytics": 0,
            "tenantsMissingAnalytics": 0,
            "configured": service.configured,
            "error": service.error,
            "analytics": {
                "id": "analytics",
                "label": "产品埋点",
                "caption": "来自各租户 storages/analytics.sqlite；成员主键为租户目录名（网关登录名），不用埋点里的 DeepSeek user_id。时间按 Asia/Shanghai 切日。",
            },
            "usageEstimate": {
                "id": "usageEstimate",
                "label": "生图费用估算",
                "caption": "来自租户用量扫描，按成功出图张数与既有单价估算。",
            },
            "grsai": {
                "id": "grsai",
                "label": "grsai 平台参考金额",
                "caption": "来自现有平台消费日汇总。与生图费用估算独立，绝不相加。",
            },
        },
        "retention": {
            "window": {"start": start, "end": end, "previousStart": add_days(start, -span), "previousEnd": add_days(start, -1)},
            "summary": {"new": 0, "continuing": 0, "returning": 0, "silent": 0, "labels": STATUS_LABELS},
            "cohorts": [],
            "members": [],
        },
        "adoption": _adoption_from_events([]),
        "funnel": {"imageGen": dict(EMPTY_FUNNEL)},
        "costs": _cost_compare(usage_cost, grsai_cost, start, end),
        "members": [],
    }


def build_report(start: str, end: str, span: int, service: AnalyticsService) -> dict[str, Any]:
    path = archive_path()
    if not path.exists():
        return empty_report(start, end, span, service)
    archive = service.archive()
    conn = archive.connect()
    try:
        scan = _tenant_scan_map(conn)
        all_events = _load_events(conn)
        range_events = [row for row in all_events if start <= str(row["day"]) <= end]
        last_synced = archive.state_get(conn, "last_synced_at")
        covered = int(archive.state_get(conn, "covered_tenants", "0") or 0)
        with_data = int(archive.state_get(conn, "tenants_with_analytics", "0") or 0)
    finally:
        conn.close()

    users = sorted(scan) if scan else sorted({str(row["tenant_user"]) for row in all_events})
    has_data = any(int(row["has_analytics_data"] or 0) for row in scan.values()) or bool(all_events)
    if not has_data:
        report = empty_report(start, end, span, service)
        report["sources"]["coveredTenants"] = covered or len(users)
        report["sources"]["tenantsMissingAnalytics"] = covered or len(users)
        report["sources"]["lastSyncedAt"] = int(last_synced) if last_synced else report["sources"]["lastSyncedAt"]
        report["members"] = [
            {
                "user": user,
                "hasAnalyticsData": False,
                "retentionStatus": "silent",
                "retentionStatusLabel": STATUS_LABELS["silent"],
                "adoption": [],
                "funnel": dict(EMPTY_FUNNEL),
            }
            for user in users
        ]
        return report

    retention = _retention_report(all_events, start, end, span, users)
    adoption = _adoption_from_events(range_events)
    funnel = _funnel_from_events(range_events)
    usage_cost = _usage_cost(usage_scanner.report, start, end)
    grsai_cost = _grsai_cost(start, end)
    retention_by_user = {row["user"]: row for row in retention["members"]}
    members = []
    for user in users:
        user_events = [row for row in range_events if str(row["tenant_user"]) == user]
        scan_row = scan.get(user)
        member_has = bool(scan_row and int(scan_row["has_analytics_data"] or 0)) or bool(
            [row for row in all_events if str(row["tenant_user"]) == user]
        )
        status_row = retention_by_user.get(user) or {
            "status": "silent", "statusLabel": STATUS_LABELS["silent"],
        }
        members.append({
            "user": user,
            "hasAnalyticsData": member_has,
            "retentionStatus": status_row["status"],
            "retentionStatusLabel": status_row["statusLabel"],
            "firstActiveDay": status_row.get("firstActiveDay"),
            "lastActiveDay": status_row.get("lastActiveDay"),
            "activeDays": status_row.get("activeDays", 0),
            "adoption": _adoption_from_events(user_events)["features"],
            "funnel": _funnel_from_events(user_events),
        })
    missing = sum(1 for user in users if not (scan.get(user) and int(scan[user]["has_analytics_data"] or 0)))
    return {
        "range": {"start": start, "end": end, "days": span, "timeZone": "Asia/Shanghai"},
        "sources": {
            "hasAnalyticsData": True,
            "lastSyncedAt": int(last_synced) if last_synced else service.last_synced_at,
            "coveredTenants": covered or len(users),
            "tenantsWithAnalytics": with_data,
            "tenantsMissingAnalytics": missing,
            "configured": service.configured,
            "error": service.error,
            "analytics": {
                "id": "analytics",
                "label": "产品埋点",
                "caption": "来自各租户 storages/analytics.sqlite；成员主键为租户目录名（网关登录名），不用埋点里的 DeepSeek user_id。时间按 Asia/Shanghai 切日。",
            },
            "usageEstimate": {
                "id": "usageEstimate",
                "label": "生图费用估算",
                "caption": "来自租户用量扫描，按成功出图张数与既有单价估算。",
            },
            "grsai": {
                "id": "grsai",
                "label": "grsai 平台参考金额",
                "caption": "来自现有平台消费日汇总。与生图费用估算独立，绝不相加。",
            },
        },
        "retention": retention,
        "adoption": adoption,
        "funnel": {"imageGen": funnel},
        "costs": _cost_compare(usage_cost, grsai_cost, start, end),
        "members": members,
    }


service = AnalyticsService()
