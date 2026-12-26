"""租户体验统计。只读租户数据库，策略文件按字段继承。"""
from __future__ import annotations

import json
from contextlib import closing
import os
import re
import sqlite3
import tempfile
import threading
from collections import Counter
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote

from .config import get_config
from .usage_analytics import list_tenant_homes

MODULES = ("general", "image", "library", "video", "tools", "files", "pipeline",
           "cut", "compliance", "remake", "sourcing", "luopan", "finance", "feedback")
TOKEN = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_lock = threading.RLock()


def tenant_root() -> Path:
    raw = get_config().usage.tenant_root
    if not raw:
        raise ValueError("未配置租户根目录")
    return Path(raw).resolve()


def homes() -> dict[str, Path]:
    root = tenant_root()
    return {name: path for name, path in list_tenant_homes(root)
            if not path.is_symlink() and path.resolve().parent == root}


def policy_path(tenant: str | None = None) -> Path:
    if tenant is None:
        return tenant_root() / "analytics-defaults.json"
    home = homes().get(tenant)
    if home is None:
        raise KeyError("租户不存在")
    storage = home / "storages"
    if storage.is_symlink() or storage.resolve().parent != home.resolve():
        raise ValueError("租户目录不可用")
    return storage / "analytics-policy.json"


def validate_policy(value: object) -> dict:
    if not isinstance(value, dict) or set(value) - {"enabled", "modules"}:
        raise ValueError("策略字段无效")
    result: dict[str, Any] = {}
    if "enabled" in value:
        if type(value["enabled"]) is not bool:
            raise ValueError("enabled 必须为布尔值")
        result["enabled"] = value["enabled"]
    if "modules" in value:
        modules = value["modules"]
        if not isinstance(modules, dict) or set(modules) - set(MODULES):
            raise ValueError("模块无效")
        if any(type(v) is not bool for v in modules.values()):
            raise ValueError("模块开关必须为布尔值")
        result["modules"] = dict(modules)
    return result


def read_policy(path: Path) -> dict:
    if path.is_symlink():
        raise ValueError("策略文件不可用")
    try:
        with path.open(encoding="utf-8") as handle:
            return validate_policy(json.load(handle))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        raise ValueError("策略文件读取失败") from exc


def write_policy(path: Path, policy: dict) -> None:
    policy = validate_policy(policy)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix=".analytics-", delete=False) as f:
            tmp = Path(f.name)
            json.dump(policy, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if tmp is not None and tmp.exists():
            tmp.unlink()


def effective(defaults: dict, overrides: dict) -> dict:
    return {"enabled": defaults.get("enabled", True) and overrides.get("enabled", True),
            "modules": {m: overrides.get("modules", {}).get(m, defaults.get("modules", {}).get(m, True))
                        for m in MODULES}}


def policies() -> dict:
    with _lock:
        error = None
        try:
            defaults = effective(read_policy(policy_path()), {})
        except ValueError:
            defaults = {"enabled": False, "modules": {m: False for m in MODULES}}
            error = "策略文件读取失败"
        tenants = []
        for tenant in homes():
            try:
                overrides = read_policy(policy_path(tenant))
                policy = effective(defaults, overrides) if not error else defaults
                tenants.append({"tenant": tenant, "policy": policy, "overrides": overrides})
            except ValueError:
                tenants.append({"tenant": tenant, "policy": {"enabled": False, "modules": {m: False for m in MODULES}},
                                "overrides": {}, "error": "策略文件读取失败"})
        result = {"defaults": defaults, "tenants": tenants}
        if error:
            result["error"] = error
        return result


def save_policy(value: dict, tenant: str | None = None) -> dict:
    with _lock:
        write_policy(policy_path(tenant), value)
        return policies()


def _token(value: object) -> str | None:
    return value if isinstance(value, str) and TOKEN.fullmatch(value) else None


def _rows(conn: sqlite3.Connection, table: str, column: str, start: object, end: object, limit: int | None = None) -> list[dict]:
    # 表名和列名只来自下方固定常量。
    exists = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
    if not exists:
        return []
    suffix = f" ORDER BY {column} DESC LIMIT {int(limit)}" if limit is not None else ""
    return [dict(row) for row in conn.execute(
        f"SELECT * FROM {table} WHERE {column} >= ? AND {column} < ?" + suffix, (start, end))]


def _count(conn: sqlite3.Connection, table: str, column: str, start: object, end: object) -> int:
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
        return 0
    return conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {column} >= ? AND {column} < ?",
                        (start, end)).fetchone()[0]



def _usage_counts(conn: sqlite3.Connection, start: str, stop: str) -> dict:
    """在源库按范围聚合，避免把用户和任务明细全部载入内存。"""
    placeholders = ",".join("?" for _ in MODULES)
    args = (start, stop, *MODULES)
    where = f"day >= ? AND day < ? AND module IN ({placeholders})"
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    result = {}
    scopes = (("all", "''"), ("day", "day"), ("module", "module"))
    for scope, expr in scopes:
        counts = {}
        if "analytics_usage_users" in tables:
            for row in conn.execute(
                f"SELECT {expr} AS scope, COUNT(DISTINCT user_id) FROM analytics_usage_users WHERE {where} "
                "AND user_id != '' GROUP BY scope", args):
                counts[row[0]] = {"users": row[1], "statuses": Counter(), "jobs": 0}
        if "analytics_usage_jobs" in tables:
            sql = f"""SELECT scope, status, COUNT(*) FROM (
                SELECT {expr} AS scope, module, job_id,
                CASE WHEN action IN ('submit','completed') THEN status ELSE 'unknown' END AS status,
                ROW_NUMBER() OVER (PARTITION BY {expr if scope != 'all' else "''"}, module, job_id
                    ORDER BY CASE action WHEN 'completed' THEN 2 WHEN 'submit' THEN 1 ELSE 0 END DESC, day DESC) AS rn
                FROM analytics_usage_jobs WHERE {where} AND job_id != '' AND action NOT GLOB 'ui_*'
            ) WHERE rn=1 GROUP BY scope, status"""
            # SQLite 不允许在窗口 ORDER BY 中使用位置列常量。
            for scope_key, status, n in conn.execute(sql, args):
                entry = counts.setdefault(scope_key, {"users": 0, "statuses": Counter(), "jobs": 0})
                entry["jobs"] += n
                entry["statuses"][_token(status) or "unknown"] += n
        result[scope] = counts
    return result

def _reuse(conn: sqlite3.Connection, start: str, stop: str) -> dict | None:
    """按取用位置和原始来源分别计数，多素材作品按任务去重。"""
    columns = {r[1] for r in conn.execute("PRAGMA table_info(analytics_asset_relations)")}
    if not {"action", "entry", "location", "job_id", "asset_id"} <= columns:
        return None
    row = conn.execute("""
        WITH uses AS (
            SELECT job_id, asset_id,
                   MAX(CASE WHEN location='shared' THEN 1 ELSE 0 END) AS direct,
                   MAX(CASE WHEN location='personal' AND entry='shared' THEN 1 ELSE 0 END) AS imported,
                   MAX(CASE WHEN location='personal' THEN 1 ELSE 0 END) AS personal,
                   MAX(CASE WHEN entry='shared' THEN 1 ELSE 0 END) AS shared_origin
            FROM analytics_asset_relations
            WHERE day >= ? AND day < ? AND module='library' AND action='use'
              AND job_id != '' AND asset_id != ''
            GROUP BY job_id, asset_id
        ), outputs AS (
            SELECT DISTINCT job_id FROM analytics_usage_jobs
            WHERE day >= ? AND day < ? AND module='image' AND action='completed'
              AND status IN ('succeeded', 'partial')
        )
        SELECT COUNT(*) AS uses, COUNT(DISTINCT uses.job_id) AS tasks,
               COUNT(DISTINCT outputs.job_id) AS produced,
               COALESCE(SUM(direct),0) AS direct, COALESCE(SUM(imported),0) AS imported,
               COALESCE(SUM(personal),0) AS personal, COALESCE(SUM(shared_origin),0) AS shared
        FROM uses LEFT JOIN outputs ON uses.job_id=outputs.job_id
    """, (start, stop, start, stop)).fetchone()
    return dict(row)


def read_tenant(home: Path, start: date, end: date) -> dict:
    path = home / "storages" / "analytics.sqlite"
    if not path.is_file():
        return {"hasData": False}
    if path.is_symlink() or path.parent.is_symlink() or path.resolve().parent.parent != home.resolve():
        return {"hasData": False, "error": "unavailable"}
    uri = "file:" + quote(path.resolve().as_posix(), safe="/:") + "?mode=ro"
    conn = None
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=3)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=ON")
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='analytics_usage_daily'").fetchone():
            return {"hasData": False, "error": "unsupported_schema"}
        stop = end + timedelta(days=1)
        args = (start.isoformat(), stop.isoformat())
        daily = _rows(conn, "analytics_usage_daily", "day", *args)
        counts = _usage_counts(conn, *args)
        reuse = _reuse(conn, *args)
        jobs = [dict(r) for r in conn.execute(
            "SELECT day,module,job_id,action,status FROM analytics_usage_jobs "
            "WHERE day >= ? AND day < ? AND action NOT GLOB 'ui_*' ORDER BY day DESC LIMIT 500", args
        )] if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='analytics_usage_jobs'").fetchone() else []
        assets = _rows(conn, "analytics_asset_relations", "day", *args, limit=500)
        # 健康记录的时间戳使用本机时区，与源库本地日期一致。
        lo = int(datetime.combine(start, datetime.min.time()).timestamp() * 1000)
        hi = int(datetime.combine(stop, datetime.min.time()).timestamp() * 1000)
        health = _rows(conn, "analytics_health", "at", lo, hi, limit=500)
        failures = []
        event_table = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='analytics_events'").fetchone()
        last_event = conn.execute("SELECT MAX(occurred_at) FROM analytics_events").fetchone()[0] if event_table else None
        event_rows = conn.execute(
            "SELECT occurred_at, props_json FROM analytics_events WHERE occurred_at >= ? AND occurred_at < ? "
            "AND status = 'failed' AND NOT (COALESCE(event_name,'')='ux.action' AND json_valid(props_json) AND COALESCE(json_extract(props_json,'$.action'),'') GLOB 'ui_*') "
            "ORDER BY occurred_at DESC LIMIT 200", (lo, hi)
        ) if event_table else ()
        for row in event_rows:
            try:
                props = json.loads(row["props_json"] or "{}")
                if not isinstance(props, dict):
                    continue
                failures.append({"day": datetime.fromtimestamp(int(row["occurred_at"]) / 1000).date().isoformat(),
                                 "module": _token(props.get("module")), "action": _token(props.get("action")),
                                 "errorCode": _token(props.get("error_code")), "flowId": _token(props.get("flow_id")),
                                 "durationMs": props.get("duration_ms") if type(props.get("duration_ms")) in (int, float) and 0 <= props["duration_ms"] < 1e12 else None})
            except (ValueError, TypeError, OverflowError, OSError):
                continue
        dropped = conn.execute(
            "SELECT COALESCE(SUM(count), 0) FROM analytics_health WHERE at >= ? AND at < ? AND kind='dropped'",
            (lo, hi)
        ).fetchone()[0] if health else None
        totals = {
            "tasks": _count(conn, "analytics_usage_jobs", "day", *args),
            "assets": _count(conn, "analytics_asset_relations", "day", *args),
            "health": _count(conn, "analytics_health", "at", lo, hi),
            "failures": conn.execute("SELECT COUNT(*) FROM analytics_events WHERE status='failed' AND NOT (COALESCE(event_name,'')='ux.action' AND json_valid(props_json) AND COALESCE(json_extract(props_json,'$.action'),'') GLOB 'ui_*') "
                                     "AND occurred_at >= ? AND occurred_at < ?", (lo, hi)).fetchone()[0]
                        if event_table else 0,
        }
        return {"hasData": True, "reuse": reuse, "daily": daily, "counts": counts, "jobs": jobs, "assets": assets,
                "health": health, "failures": failures[:200], "lastEventAt": last_event, "totals": totals, "dropped": dropped}
    except (sqlite3.Error, OSError, KeyError, ValueError):
        return {"hasData": False, "error": "unavailable"}
    finally:
        if conn is not None:
            conn.close()


def _metric() -> dict:
    return {"events": 0, "users": 0, "jobs": 0, "failed": 0, "actions": Counter(),
            "statuses": Counter(), "durationSumMs": 0, "durationCount": 0, "taskStatuses": Counter()}


def report(start: date, end: date, tenant: str | None = None) -> dict:
    if start < date(1970, 1, 1) or end == date.max or end < start or (end - start).days >= 366:
        raise ValueError("日期范围须为 1–366 天")
    policy_info = policies()
    all_homes = homes()
    if tenant is not None and tenant not in all_homes:
        raise KeyError("租户不存在")
    selected = [tenant] if tenant is not None else list(all_homes)
    policy_rows = {r["tenant"]: r for r in policy_info["tenants"]}
    summary = _metric()
    days: dict[str, dict] = {}
    versions: dict[str, dict] = {}
    modules: dict[str, dict] = {}
    tasks, failures, health, assets, tenants = [], [], [], [], []
    ui_paths = []
    last_event_at = None
    totals = Counter()
    dropped = []
    reuse = Counter()

    def targets(day: str, module: str) -> list[tuple[tuple, dict]]:
        return [(("all",), summary), (("day", day), days.setdefault(day, _metric())),
                (("module", module), modules.setdefault(module, _metric()))]

    for name in selected:
        if name not in policy_rows:
            raise KeyError("租户状态已变更，请刷新")
        data = read_tenant(all_homes[name], start, end)
        tenants.append({**policy_rows[name], "hasData": data["hasData"],
                        **({"error": data["error"]} if "error" in data else {})})
        if not data["hasData"]:
            continue
        paths, path_total = _ui_paths(all_homes[name], start, end)
        ui_paths.extend({**r, "tenant": name} for r in paths)
        totals["uiPaths"] += path_total
        totals.update(data["totals"])
        if data.get("reuse"):
            reuse.update(data["reuse"])
        if data["dropped"] is not None:
            dropped.append(data["dropped"])
        if isinstance(data.get("lastEventAt"), int):
            last_event_at = max(last_event_at or 0, data["lastEventAt"])
        for row in data["daily"]:
            day, module = row["day"], row["module"]
            if module not in MODULES:
                continue
            if str(row["action"]).startswith("ui_"):
                continue
            count = int(row["count"])
            version = _token(row["version"]) or "unknown"
            by_version = versions.setdefault(version, {"events": 0, "failures": 0, "submissions": 0})
            by_version["events"] += count
            if row["action"] == "submit":
                by_version["submissions"] += count
            if row["status"] == "failed":
                by_version["failures"] += count
            for _, metric in targets(day, module):
                metric["events"] += count
                metric["failed"] += count if row["status"] == "failed" else 0
                metric["actions"][_token(row["action"]) or "unknown"] += count
                metric["statuses"][_token(row["status"]) or "unknown"] += count
                if row["action"] == "completed":
                    metric["durationSumMs"] += row["duration_sum_ms"] or 0
                    metric["durationCount"] += row["duration_count"] or 0
        for scope, counts in data["counts"].items():
            for scope_key, values in counts.items():
                metric = (summary if scope == "all" else
                          days.setdefault(scope_key, _metric()) if scope == "day" else
                          modules.setdefault(scope_key, _metric()))
                metric["users"] += values["users"]
                metric["jobs"] += values["jobs"]
                metric["taskStatuses"].update(values["statuses"])
        for row in data["jobs"]:
            if row["module"] not in MODULES or not row["job_id"]:
                continue
            day, module, job = row["day"], row["module"], row["job_id"]
            tasks.append({"tenant": name, "day": day, "module": module, "jobId": _token(job),
                          "action": _token(row["action"]), "status": _token(row["status"])})
        failures.extend({**r, "tenant": name} for r in data["failures"])
        health.extend({"tenant": name, "at": r["at"], "module": _token(r["module"]),
                       "kind": r["kind"] if r["kind"] in ("enabled", "disabled", "dropped") else None,
                       "count": r["count"]} for r in data["health"])
        for r in data["assets"]:
            assets.append({"tenant": name, "day": r["day"], "module": _token(r["module"]),
                           "jobId": _token(r["job_id"]), "assetId": _token(r["asset_id"]),
                           "originId": _token(r["origin_id"]), "kind": _token(r["kind"]),
                           "location": _token(r["location"]), "count": r["count"]})
    returned = {"tasks": min(len(tasks), 500), "failures": min(len(failures), 200),
                "health": min(len(health), 500), "assets": min(len(assets), 500), "uiPaths": min(len(ui_paths), 200)}
    detail_start = date.today() - timedelta(days=89)
    return {"coverage": {"hasDetailWindow": start >= detail_start, "detailStart": detail_start.isoformat()},
            "totals": dict(totals), "omitted": {k: max(0, totals[k] - n) for k, n in returned.items()},
            "range": {"start": start.isoformat(), "end": end.isoformat(), "timeZone": "local"},
            "versions": versions, "reuse": dict(reuse) if reuse else None,
            "sources": {"lastEventAt": last_event_at, "dropped": sum(dropped) if dropped else None}, "tenants": tenants, "summary": summary,
            "daily": [{"day": k, **v} for k, v in sorted(days.items())],
            "modules": [{"module": k, **v} for k, v in sorted(modules.items())],
            "uiPaths": sorted(ui_paths, key=lambda r: r["at"], reverse=True)[:200],
            "tasks": sorted(tasks, key=lambda r: r["day"], reverse=True)[:500],
            "failures": sorted(failures, key=lambda r: r["day"], reverse=True)[:200],
            "health": sorted(health, key=lambda r: r["at"], reverse=True)[:500], "assets": assets[:500]}



def _code(value: object) -> str | None:
    # 与采集端固定分类码格式一致，拒绝自由文本和路径。
    return value if isinstance(value, str) and re.fullmatch(r"[a-z][a-z0-9_]{0,63}", value) else None


UI_KINDS = frozenset("button link field select toggle tab menu form control surface navigation window".split())


def _kind(value: object) -> str | None:
    return value if isinstance(value, str) and value in UI_KINDS else None


def _ui_paths(home: Path, start: date, end: date) -> tuple[list[dict], int]:
    path = home / "storages" / "analytics.sqlite"
    if not path.is_file() or path.is_symlink() or path.parent.is_symlink() or path.resolve().parent.parent != home.resolve():
        return [], 0
    uri = "file:" + quote(path.resolve().as_posix(), safe="/:") + "?mode=ro"
    lo = int(datetime.combine(start, datetime.min.time()).timestamp() * 1000)
    hi = int(datetime.combine(end + timedelta(days=1), datetime.min.time()).timestamp() * 1000)
    try:
        with closing(sqlite3.connect(uri, uri=True, timeout=3)) as conn:
            conn.execute("PRAGMA query_only=ON")
            if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='analytics_events'").fetchone():
                return [], 0
            where = ("event_name='ux.action' AND occurred_at >= ? AND occurred_at < ? "
                     "AND json_valid(props_json) AND json_extract(props_json,'$.action') GLOB 'ui_*'")
            total = conn.execute("SELECT COUNT(*) FROM analytics_events WHERE " + where, (lo, hi)).fetchone()[0]
            rows = conn.execute("SELECT occurred_at,props_json FROM analytics_events WHERE " + where +
                                " ORDER BY occurred_at DESC LIMIT 200", (lo, hi))
            result = []
            for at, raw in rows:
                props = json.loads(raw)
                if not isinstance(props, dict):
                    continue
                result.append({"at": at, "flowId": _token(props.get("flow_id")),
                               "module": _code(props.get("module")), "action": _code(props.get("action")),
                               "location": _code(props.get("location")), "entry": _code(props.get("entry")),
                               "kind": _kind(props.get("kind")),
                               "durationMs": props.get("duration_ms") if type(props.get("duration_ms")) in (int, float)
                               and 0 <= props["duration_ms"] <= 2_147_483_647 else None})
            return result, total
    except (sqlite3.Error, OSError, ValueError):
        return [], 0

def flow_steps(tenant: str, flow_id: str) -> list[dict]:
    if not _token(flow_id):
        raise ValueError("流程标识无效")
    home = homes().get(tenant)
    if home is None:
        raise KeyError("租户不存在")
    path = home / "storages" / "analytics.sqlite"
    if not path.is_file() or path.is_symlink() or path.parent.is_symlink() or path.resolve().parent.parent != home.resolve():
        return []
    uri = "file:" + quote(path.resolve().as_posix(), safe="/:") + "?mode=ro"
    try:
        with closing(sqlite3.connect(uri, uri=True, timeout=3)) as conn:
            conn.execute("PRAGMA query_only=ON")
            exists = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='analytics_events'").fetchone()
            if not exists:
                return []
            rows = conn.execute(
                "SELECT occurred_at, props_json, event_name FROM analytics_events "
                "WHERE json_valid(props_json) AND json_extract(props_json, '$.flow_id') = ? "
                "ORDER BY occurred_at LIMIT 200", (flow_id,)).fetchall()
            steps = []
            for at, raw, event_name in rows:
                props = json.loads(raw)
                ui = event_name == "ux.action" and str(props.get("action", "")).startswith("ui_")
                steps.append({"at": at, "location": _code(props.get("location")) if ui else None,
                              "entry": _code(props.get("entry")) if ui else None,
                              "kind": _kind(props.get("kind")) if ui else None, "module": _token(props.get("module")),
                              "action": _token(props.get("action")), "status": _token(props.get("status")),
                              "errorCode": _token(props.get("error_code")),
                              "durationMs": props.get("duration_ms") if type(props.get("duration_ms")) in (int, float)
                              and 0 <= props["duration_ms"] < 1e12 else None})
            return steps
    except (sqlite3.Error, OSError, ValueError, TypeError) as exc:
        raise OSError("流程数据暂不可用") from exc
