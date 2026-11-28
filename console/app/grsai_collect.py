"""grsai 消费日志采集：分页拉取 getCreditsLogList，按 taskId 去重写入 Console SQLite。

用法（在 console/ 目录下，CONSOLE_CONFIG 指向实际配置）：
  python -m app.grsai_collect --login --token-file /path/to/grsai-token
  python -m app.grsai_collect --probe
  python -m app.grsai_collect --since 2026-11-01
  python -m app.grsai_collect --status
  python -m app.grsai_collect --query --since 2026-11-01
"""
from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .config import get_config
from .grsai_catalog import model_info
from .grsai_client import GrsaiClient, GrsaiError, GrsaiSession, write_token_file

log = logging.getLogger("console.grsai")

BEIJING = timezone(timedelta(hours=8))
CREATE_TIME_FORMATS = ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y/%m/%d %H:%M:%S")


def _connect(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=10)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("""CREATE TABLE IF NOT EXISTS grsai_task_logs (
        log_key TEXT PRIMARY KEY, task_id TEXT, create_time TEXT, create_ts INTEGER,
        service TEXT, model TEXT, credits REAL, use_second INTEGER, result_type INTEGER,
        remark TEXT, raw TEXT NOT NULL, collected_at REAL NOT NULL)""")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_grsai_logs_ts ON grsai_task_logs(create_ts)")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_grsai_logs_model ON grsai_task_logs(model)")
    conn.execute("""CREATE TABLE IF NOT EXISTS grsai_consumption_daily (
        date TEXT NOT NULL, model TEXT NOT NULL, apikey TEXT NOT NULL,
        consumed_credits REAL NOT NULL, collected_at REAL NOT NULL,
        PRIMARY KEY(date,model,apikey))""")
    conn.execute("CREATE TABLE IF NOT EXISTS grsai_collect_state (key TEXT PRIMARY KEY, value TEXT)")
    # 脱敏 apikey → 租户/标签 的手动绑定。key 是站点返回的掩码串（如 sk-c********3267）。
    # 事实表只存 apikey，归属在查询时关联，改绑即重映射全部历史。
    conn.execute("""CREATE TABLE IF NOT EXISTS grsai_key_bindings (
        apikey TEXT PRIMARY KEY, tenant TEXT, label TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '', updated_at REAL NOT NULL, updated_by TEXT NOT NULL DEFAULT '')""")
    return conn


def _state_get(conn: sqlite3.Connection, key: str, default: str = "") -> str:
    row = conn.execute("SELECT value FROM grsai_collect_state WHERE key=?", (key,)).fetchone()
    return row[0] if row else default


def _state_set(conn: sqlite3.Connection, key: str, value: object) -> None:
    conn.execute("INSERT INTO grsai_collect_state(key,value) VALUES(?,?) "
                 "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, str(value)))


def parse_day(value: str, end_of_day: bool = False) -> int:
    """把 YYYY-MM-DD 按北京时间转成 unix 秒。"""
    try:
        day = datetime.strptime(value.strip(), "%Y-%m-%d").replace(tzinfo=BEIJING)
    except ValueError as e:
        raise SystemExit(f"日期格式应为 YYYY-MM-DD：{value}") from e
    if end_of_day:
        day += timedelta(days=1, seconds=-1)
    return int(day.timestamp())


def parse_create_ts(value: object) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        number = float(value)
        return int(number / 1000) if number > 1e12 else int(number)
    text = str(value).strip()
    if text.isdigit():
        return parse_create_ts(int(text))
    for fmt in CREATE_TIME_FORMATS:
        try:
            return int(datetime.strptime(text, fmt).replace(tzinfo=BEIJING).timestamp())
        except ValueError:
            continue
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=BEIJING)
        return int(parsed.timestamp())
    except ValueError:
        return None


def _number(value: object) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value).replace(",", "").strip())
    except ValueError:
        return None


def log_key(item: dict) -> str:
    task_id = str(item.get("taskId") or "").strip()
    if task_id:
        return "task:" + task_id
    material = "|".join(str(item.get(field) or "") for field in
                        ("createTime", "modelName", "model", "credits", "resultType", "remark", "service"))
    return "hash:" + hashlib.md5(material.encode("utf-8")).hexdigest()


def _row(item: dict, collected_at: float) -> tuple:
    create_time = item.get("createTime")
    create_ts = parse_create_ts(create_time)
    return (
        log_key(item),
        str(item.get("taskId") or "") or None,
        str(create_time) if create_time not in (None, "") else None,
        create_ts,
        str(item.get("service") or "") or None,
        str(item.get("modelName") or item.get("model") or "") or None,
        _number(item.get("credits")),
        int(_number(item.get("useSecond")) or 0) or None,
        int(_number(item.get("resultType"))) if _number(item.get("resultType")) is not None else None,
        str(item.get("remark") or "") or None,
        json.dumps(item, ensure_ascii=False),
        collected_at,
    )


def _upsert(conn: sqlite3.Connection, items: list[dict], collected_at: float) -> int:
    rows = [_row(item, collected_at) for item in items]
    with conn:
        conn.executemany("""INSERT INTO grsai_task_logs
            (log_key,task_id,create_time,create_ts,service,model,credits,use_second,result_type,remark,raw,collected_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(log_key) DO UPDATE SET
                task_id=excluded.task_id, create_time=excluded.create_time, create_ts=excluded.create_ts,
                service=excluded.service, model=excluded.model, credits=excluded.credits,
                use_second=excluded.use_second, result_type=excluded.result_type, remark=excluded.remark,
                raw=excluded.raw, collected_at=excluded.collected_at""", rows)
    return len(rows)


def _replace_consumption(conn: sqlite3.Connection, items: list[dict], start_date: str,
                         end_date: str, collected_at: float) -> int:
    """汇总接口已扣减退款，按日期区间整段替换，避免退款调整后留下旧行。"""
    values = []
    for item in items:
        date = str(item.get("date") or "")
        if not date:
            continue
        values.append((date, str(item.get("model") or ""), str(item.get("apikey") or ""),
                       float(item.get("consumedCredits") or 0), collected_at))
    with conn:
        conn.execute("DELETE FROM grsai_consumption_daily WHERE date BETWEEN ? AND ?",
                     (start_date, end_date))
        conn.executemany("""INSERT INTO grsai_consumption_daily
            (date,model,apikey,consumed_credits,collected_at) VALUES (?,?,?,?,?)
            ON CONFLICT(date,model,apikey) DO UPDATE SET
                consumed_credits=excluded.consumed_credits, collected_at=excluded.collected_at""", values)
    return len(values)


def _default_since(conn: sqlite3.Connection, overlap_days: int) -> int:
    newest = int(_state_get(conn, "newest_create_ts", "0") or 0)
    if newest:
        return newest - max(0, overlap_days) * 86_400
    cfg = get_config().grsai
    return parse_day(cfg.backfill_start)


def collect_once(client: GrsaiClient, db_path: Path, since_ts: int | None = None,
                 page_size: int = 100, max_pages: int = 2000, overlap_days: int = 2) -> dict:
    started = time.time()
    conn = _connect(db_path)
    try:
        session = client.bootstrap()
        if not session.is_auth:
            raise GrsaiError("token 登录态失效，请重新执行 --login 或更新 token 文件")
        since = since_ts if since_ts is not None else _default_since(conn, overlap_days)
        page = 1
        pages = 0
        fetched = 0
        written = 0
        newest_ts: int | None = None
        oldest_ts: int | None = None
        total_pages = 0
        warning = ""
        while page <= max_pages:
            data = client.credits_logs(page=page, limit=page_size)
            items = data.get("list") if isinstance(data.get("list"), list) else []
            if not items:
                break
            pages += 1
            fetched += len(items)
            for item in items:
                ts = parse_create_ts(item.get("createTime"))
                if ts is not None:
                    newest_ts = ts if newest_ts is None else max(newest_ts, ts)
                    oldest_ts = ts if oldest_ts is None else min(oldest_ts, ts)
            fresh = []
            for item in items:
                ts = parse_create_ts(item.get("createTime"))
                if ts is None or ts >= since:
                    fresh.append(item)
            if fresh:
                written += _upsert(conn, fresh, started)
            try:
                total_pages = int(data.get("totalPage") or 0)
            except (TypeError, ValueError):
                total_pages = 0
            if oldest_ts is not None and oldest_ts < since:
                break
            if total_pages and page >= total_pages:
                break
            page += 1
        else:
            warning = f"达到 max_pages={max_pages} 上限，可能还有更早的数据"
        aggregate_rows = 0
        aggregate_warning = ""
        try:
            start_date = datetime.fromtimestamp(since, BEIJING).strftime("%Y-%m-%d")
            end_date = datetime.now(BEIJING).strftime("%Y-%m-%d")
            rows = client.consumption(parse_day(start_date), parse_day(end_date, end_of_day=True))
            aggregate_rows = _replace_consumption(conn, rows, start_date, end_date, started)
        except Exception as e:
            aggregate_warning = f"汇总接口失败：{e}"
        if aggregate_warning:
            warning = "；".join(part for part in (warning, aggregate_warning) if part)
        with conn:
            _state_set(conn, "last_run_at", int(started))
            _state_set(conn, "last_success_at", int(started))
            _state_set(conn, "last_error", "")
            _state_set(conn, "last_pages", pages)
            _state_set(conn, "last_fetched", fetched)
            if newest_ts is not None:
                _state_set(conn, "newest_create_ts", newest_ts)
            if not aggregate_warning:
                _state_set(conn, "last_aggregate_at", int(started))
                _state_set(conn, "last_aggregate_rows", aggregate_rows)
        return {
            "ok": True, "since": since, "pages": pages, "fetched": fetched, "written": written,
            "newestCreateTs": newest_ts, "oldestCreateTs": oldest_ts, "aggregateRows": aggregate_rows,
            "aggregateWarning": aggregate_warning,
            "warning": warning, "durationMs": int((time.time() - started) * 1000),
        }
    except Exception as e:
        with conn:
            _state_set(conn, "last_run_at", int(started))
            _state_set(conn, "last_error", str(e) or type(e).__name__)
        raise
    finally:
        conn.close()


def refresh_aggregate(client: GrsaiClient, db_path: Path, since_ts: int,
                      until_ts: int | None = None) -> dict:
    """只刷新站点汇总口径（按日×模型×API Key），不抓明细日志。"""
    started = time.time()
    conn = _connect(db_path)
    try:
        session = client.bootstrap()
        if not session.is_auth:
            raise GrsaiError("token 登录态失效，请重新执行 --login 或更新 token 文件")
        start_date = datetime.fromtimestamp(since_ts, BEIJING).strftime("%Y-%m-%d")
        end_date = datetime.fromtimestamp(until_ts, BEIJING).strftime("%Y-%m-%d") if until_ts else \
            datetime.now(BEIJING).strftime("%Y-%m-%d")
        rows = client.consumption(parse_day(start_date), parse_day(end_date, end_of_day=True))
        count = _replace_consumption(conn, rows, start_date, end_date, started)
        with conn:
            _state_set(conn, "last_aggregate_at", int(started))
            _state_set(conn, "last_aggregate_rows", count)
        return {"ok": True, "startDate": start_date, "endDate": end_date, "aggregateRows": count,
                "totalConsumedCredits": sum(float(row.get("consumedCredits") or 0) for row in rows)}
    finally:
        conn.close()


def status(db_path: Path) -> dict:
    conn = _connect(db_path)
    try:
        count, oldest, newest = conn.execute(
            "SELECT COUNT(*), MIN(create_ts), MAX(create_ts) FROM grsai_task_logs").fetchone()
        aggregate_rows = conn.execute("SELECT COUNT(*) FROM grsai_consumption_daily").fetchone()[0]
        return {
            "rows": count or 0,
            "aggregateRows": aggregate_rows or 0,
            "oldestCreateTs": oldest,
            "newestCreateTs": newest,
            "lastRunAt": int(_state_get(conn, "last_run_at", "0") or 0) or None,
            "lastSuccessAt": int(_state_get(conn, "last_success_at", "0") or 0) or None,
            "lastAggregateAt": int(_state_get(conn, "last_aggregate_at", "0") or 0) or None,
            "lastError": _state_get(conn, "last_error", ""),
            "lastPages": int(_state_get(conn, "last_pages", "0") or 0) or None,
            "lastFetched": int(_state_get(conn, "last_fetched", "0") or 0) or None,
        }
    finally:
        conn.close()


def query_summary(db_path: Path, since: int, until: int) -> dict:
    conn = _connect(db_path)
    try:
        rows = conn.execute(
            "SELECT create_ts, model, credits FROM grsai_task_logs "
            "WHERE create_ts IS NOT NULL AND create_ts BETWEEN ? AND ?", (since, until)).fetchall()
        since_date = datetime.fromtimestamp(since, BEIJING).strftime("%Y-%m-%d")
        until_date = datetime.fromtimestamp(until, BEIJING).strftime("%Y-%m-%d")
        aggregates = conn.execute(
            "SELECT date, model, consumed_credits FROM grsai_consumption_daily "
            "WHERE date BETWEEN ? AND ?", (since_date, until_date)).fetchall()
    finally:
        conn.close()
    by_day: dict[str, dict] = {}
    by_model: dict[str, dict] = {}
    total_credits = 0.0
    for ts, model, credits in rows:
        day = datetime.fromtimestamp(ts, BEIJING).strftime("%Y-%m-%d")
        amount = float(credits or 0)
        total_credits += amount
        day_row = by_day.setdefault(day, {"date": day, "credits": 0.0, "consumedCredits": 0.0, "tasks": 0})
        day_row["credits"] += amount
        day_row["tasks"] += 1
        model_row = by_model.setdefault(model or "未知模型",
                                        {"model": model or "未知模型", "credits": 0.0, "consumedCredits": 0.0, "tasks": 0})
        model_row["credits"] += amount
        model_row["tasks"] += 1
    aggregate_days: set[str] = set()
    aggregate_models: set[str] = set()
    aggregate_total = 0.0
    for date, model, consumed in aggregates:
        amount = float(consumed or 0)
        aggregate_total += amount
        aggregate_days.add(date)
        aggregate_models.add(model or "未知模型")
        by_day.setdefault(date, {"date": date, "credits": 0.0, "consumedCredits": 0.0, "tasks": 0})
        by_day[date]["consumedCredits"] += amount
        model_row = by_model.setdefault(model or "未知模型",
                                        {"model": model or "未知模型", "credits": 0.0, "consumedCredits": 0.0, "tasks": 0})
        model_row["consumedCredits"] += amount
    if aggregates:
        total_consumed = aggregate_total
        for day, day_row in by_day.items():
            if day not in aggregate_days:
                day_row["consumedCredits"] = -day_row["credits"]
                total_consumed -= day_row["credits"]
        for name, model_row in by_model.items():
            if name not in aggregate_models:
                model_row["consumedCredits"] = -model_row["credits"]
        source = "aggregate"
    else:
        total_consumed = -total_credits
        for row in list(by_day.values()) + list(by_model.values()):
            row["consumedCredits"] = -row["credits"]
        source = "logs"
    return {
        "since": since, "until": until, "source": source, "totalCredits": total_credits,
        "totalConsumedCredits": total_consumed, "totalTasks": len(rows), "aggregateRows": len(aggregates),
        "byDay": sorted(by_day.values(), key=lambda item: item["date"]),
        "byModel": sorted(by_model.values(), key=lambda item: item["consumedCredits"], reverse=True),
    }


def list_bindings(db_path: Path) -> list[dict]:
    conn = _connect(db_path)
    try:
        rows = conn.execute(
            "SELECT apikey,tenant,label,note,updated_at,updated_by FROM grsai_key_bindings ORDER BY apikey").fetchall()
    finally:
        conn.close()
    return [{"apikey": r[0], "tenant": r[1], "label": r[2], "note": r[3], "updatedAt": r[4], "updatedBy": r[5]}
            for r in rows]


def mask_apikey(apikey: str) -> str:
    """完整 sk- 只留站点同款掩码（前 4 + 8 个星 + 后 4）。已经是掩码的原样返回。"""
    key = (apikey or "").strip()
    if key.startswith("sk-") and "*" not in key and len(key) >= 12:
        return f"{key[:4]}********{key[-4:]}"
    return key


# 另一 grsai 账号的 key，只存掩码。视频次数按租户记到这把 key，不是站点账单。
LOCAL_VIDEO_BINDINGS = (
    ("sk-3********2b24", "yangyuqin", "A组"),
    ("sk-9********6a3e", "linzixing", "A组"),
    ("sk-4********1d5e", "wangjunni", "A组"),
    ("sk-4********c868", "xuwenwu", "A组"),
    ("sk-2********4b17", "yechengqiao", "Q组"),
    ("sk-6********d095", "liaotianxiang", "Q组"),
    ("sk-6********1e55", "wusicheng", "Q组"),
    ("sk-1********fd99", "zhangzhenkai", "Q组"),
    ("sk-0********96d4", "zhuxuanhui", "Q组"),
    ("sk-e********6bb3", "lijian", ""),
)
_LOCAL_VIDEO_NOTE = "本地关联：该租户的视频生成次数记在这把 key 上，不是 grsai 账单"


def ensure_local_video_bindings(db_path: Path, actor: str = "local-video") -> int:
    """缺的才补。已有绑定（含人工改过的）不覆盖。"""
    existing = {row["apikey"] for row in list_bindings(db_path)}
    added = 0
    for apikey, tenant, label in LOCAL_VIDEO_BINDINGS:
        if apikey in existing:
            continue
        save_binding(db_path, apikey, tenant, label, _LOCAL_VIDEO_NOTE, actor)
        added += 1
    return added


def video_tasks_by_tenant(report: dict | None, since_date: str, until_date: str) -> dict[str, int]:
    """使用统计里 generate_video 的调用次数，按北京时间日期过滤。"""
    counts: dict[str, int] = {}
    if not isinstance(report, dict):
        return counts
    for tenant in report.get("tenants") or []:
        if not isinstance(tenant, dict):
            continue
        user = str(tenant.get("user") or "")
        if not user:
            continue
        total = 0
        for day in tenant.get("days") or []:
            if not isinstance(day, dict):
                continue
            date = str(day.get("date") or "")
            if not date or date < since_date or date > until_date:
                continue
            for row in day.get("features") or []:
                if (isinstance(row, (list, tuple)) and len(row) >= 3
                        and row[0] == "tool" and row[1] == "generate_video"):
                    total += int(row[2] or 0)
        counts[user] = total
    return counts


def save_binding(db_path: Path, apikey: str, tenant: str | None, label: str, note: str, actor: str) -> dict:
    apikey = mask_apikey(apikey)
    tenant = (tenant or "").strip() or None
    label = (label or "").strip()
    note = (note or "").strip()
    now = time.time()
    conn = _connect(db_path)
    try:
        with conn:
            conn.execute("""INSERT INTO grsai_key_bindings(apikey,tenant,label,note,updated_at,updated_by)
                VALUES(?,?,?,?,?,?)
                ON CONFLICT(apikey) DO UPDATE SET
                    tenant=excluded.tenant, label=excluded.label, note=excluded.note,
                    updated_at=excluded.updated_at, updated_by=excluded.updated_by""",
                         (apikey, tenant, label, note, now, actor))
    finally:
        conn.close()
    return {"apikey": apikey, "tenant": tenant, "label": label, "note": note, "updatedAt": now, "updatedBy": actor}


def delete_binding(db_path: Path, apikey: str) -> bool:
    conn = _connect(db_path)
    try:
        with conn:
            cursor = conn.execute("DELETE FROM grsai_key_bindings WHERE apikey=?", (apikey,))
        return cursor.rowcount > 0
    finally:
        conn.close()


def known_keys(db_path: Path) -> list[str]:
    conn = _connect(db_path)
    try:
        rows = conn.execute("SELECT DISTINCT apikey FROM grsai_consumption_daily ORDER BY apikey").fetchall()
    finally:
        conn.close()
    return [r[0] for r in rows if r[0]]


def query_stats(db_path: Path, since: int, until: int, credits_per_yuan: float | None = None,
                video_tasks: dict[str, int] | None = None) -> dict:
    """管理台统计：在 query_summary（退款口径）之上叠加人民币换算、模型分类、按 key/租户归属。

    归属在查询时关联绑定表，改绑即重映射历史；事实数据不变。
    """
    base = query_summary(db_path, since, until)
    rate = credits_per_yuan if credits_per_yuan is not None else get_config().grsai.credits_per_yuan
    if not rate or rate <= 0:
        rate = 20000.0

    def yuan(credits: float) -> float:
        return round(float(credits) / rate, 4)

    since_date = datetime.fromtimestamp(since, BEIJING).strftime("%Y-%m-%d")
    until_date = datetime.fromtimestamp(until, BEIJING).strftime("%Y-%m-%d")
    conn = _connect(db_path)
    try:
        agg = conn.execute(
            "SELECT date,model,apikey,consumed_credits FROM grsai_consumption_daily "
            "WHERE date BETWEEN ? AND ?", (since_date, until_date)).fetchall()
    finally:
        conn.close()
    bindings = {row["apikey"]: row for row in list_bindings(db_path)}
    video_tasks = video_tasks or {}

    total_consumed = float(base["totalConsumedCredits"])
    by_key: dict[str, dict] = {}
    by_tenant: dict[str, dict] = {}

    def attach(apikey: str, amount: float) -> None:
        binding = bindings.get(apikey)
        key_row = by_key.setdefault(apikey, {
            "apikey": apikey, "tenant": None, "label": "", "consumedCredits": 0.0})
        key_row["consumedCredits"] += amount
        if binding:
            key_row["tenant"] = binding["tenant"]
            key_row["label"] = binding["label"]
        tenant_name = key_row["tenant"] or ""
        key_row["videoTasks"] = int(video_tasks.get(tenant_name) or 0) if tenant_name else 0
        group = (binding["tenant"] if binding and binding["tenant"] else
                 binding["label"] if binding and binding["label"] else "未绑定")
        tenant_row = by_tenant.setdefault(group, {
            "group": group, "tenant": key_row["tenant"], "label": key_row["label"],
            "consumedCredits": 0.0, "keys": [], "videoTasks": key_row["videoTasks"]})
        tenant_row["consumedCredits"] += amount
        tenant_row["videoTasks"] = key_row["videoTasks"]
        if apikey not in tenant_row["keys"]:
            tenant_row["keys"].append(apikey)

    for _date, _model, apikey, consumed in agg:
        attach(apikey, float(consumed or 0))
    for apikey in bindings:
        if apikey not in by_key:
            attach(apikey, 0.0)
    counted: set[str] = set()
    total_video = 0
    for row in by_key.values():
        tenant_name = row.get("tenant") or ""
        if tenant_name and tenant_name not in counted:
            counted.add(tenant_name)
            total_video += int(row["videoTasks"])

    by_day = [{**row, "yuan": yuan(row["consumedCredits"])} for row in base["byDay"]]
    by_model = []
    for row in base["byModel"]:
        info = model_info(row["model"])
        share = (float(row["consumedCredits"]) / total_consumed * 100) if total_consumed else 0.0
        by_model.append({**row, "name": info.name, "category": info.category,
                         "yuan": yuan(row["consumedCredits"]), "sharePct": round(share, 2)})
    key_rows = [{**row, "yuan": yuan(row["consumedCredits"])}
                for row in sorted(by_key.values(), key=lambda r: r["consumedCredits"], reverse=True)]
    tenant_rows = [{**row, "yuan": yuan(row["consumedCredits"])}
                   for row in sorted(by_tenant.values(), key=lambda r: r["consumedCredits"], reverse=True)]

    return {
        "since": since, "until": until, "source": base["source"], "creditsPerYuan": rate,
        "totals": {
            "consumedCredits": total_consumed, "yuan": yuan(total_consumed),
            "credits": float(base["totalCredits"]), "tasks": base["totalTasks"],
            "keys": len(key_rows), "days": len(by_day), "videoTasks": total_video,
        },
        "byDay": by_day, "byModel": by_model, "byKey": key_rows, "byTenant": tenant_rows,
        "aggregateRows": base["aggregateRows"],
    }


_LOG_SORTS = {"time": "create_ts", "credits": "credits", "model": "model"}


def query_logs(db_path: Path, since: int, until: int, *, model: str = "",
               result_type: int | None = None, keyword: str = "", service: str = "",
               page: int = 1, page_size: int = 20, sort: str = "time",
               order: str = "desc", credits_per_yuan: float | None = None) -> dict:
    """明细日志筛选：只读本地镜像 grsai_task_logs，分页+排序+筛选范围聚合。

    明细不含 apikey，无法按租户归属；租户/Key 汇总走 query_stats（日汇总表）。
    """
    rate = credits_per_yuan if credits_per_yuan is not None else get_config().grsai.credits_per_yuan
    if not rate or rate <= 0:
        rate = 20000.0
    page = max(1, int(page))
    page_size = min(200, max(1, int(page_size)))
    sort_col = _LOG_SORTS.get(sort, "create_ts")
    direction = "ASC" if str(order).lower() == "asc" else "DESC"

    where = ["create_ts IS NOT NULL", "create_ts BETWEEN ? AND ?"]
    params: list = [since, until]
    if model:
        where.append("model = ?")
        params.append(model)
    if service:
        where.append("service = ?")
        params.append(service)
    if result_type is not None:
        where.append("result_type = ?")
        params.append(int(result_type))
    if keyword:
        where.append("(task_id LIKE ? OR remark LIKE ? OR model LIKE ?)")
        like = f"%{keyword}%"
        params += [like, like, like]
    clause = " AND ".join(where)

    conn = _connect(db_path)
    try:
        total = conn.execute(f"SELECT COUNT(*) FROM grsai_task_logs WHERE {clause}", params).fetchone()[0]
        rows = conn.execute(
            f"SELECT log_key,task_id,create_time,create_ts,service,model,credits,use_second,result_type,remark "
            f"FROM grsai_task_logs WHERE {clause} ORDER BY {sort_col} {direction}, log_key LIMIT ? OFFSET ?",
            params + [page_size, (page - 1) * page_size]).fetchall()
        consumed, model_count = conn.execute(
            f"SELECT COALESCE(-SUM(credits),0), COUNT(DISTINCT model) FROM grsai_task_logs WHERE {clause}",
            params).fetchone()
        day_rows = conn.execute(
            f"SELECT date(create_ts + 28800,'unixepoch') d, COALESCE(-SUM(credits),0), COUNT(*) "
            f"FROM grsai_task_logs WHERE {clause} GROUP BY d ORDER BY d", params).fetchall()
        model_rows = conn.execute(
            f"SELECT model, COALESCE(-SUM(credits),0), COUNT(*) FROM grsai_task_logs WHERE {clause} "
            f"GROUP BY model ORDER BY 2 DESC", params).fetchall()
        models = [r[0] for r in conn.execute(
            "SELECT DISTINCT model FROM grsai_task_logs WHERE model IS NOT NULL AND model<>'' "
            "ORDER BY model").fetchall()]
    finally:
        conn.close()

    consumed = float(consumed or 0)

    def yuan(value: float) -> float:
        return round(float(value) / rate, 4)

    by_day = [{"date": d, "consumedCredits": float(c), "credits": -float(c), "tasks": n, "yuan": yuan(c)}
              for d, c, n in day_rows]
    by_model = []
    for name, c, n in model_rows:
        info = model_info(name or "")
        share = (float(c) / consumed * 100) if consumed else 0.0
        by_model.append({"model": name or "", "name": info.name, "category": info.category,
                         "consumedCredits": float(c), "credits": -float(c), "tasks": n,
                         "yuan": yuan(c), "sharePct": round(share, 2)})
    items = [{"logKey": r[0], "taskId": r[1], "createTime": r[2], "createTs": r[3],
              "service": r[4], "model": r[5], "credits": r[6], "useSecond": r[7],
              "resultType": r[8], "remark": r[9]} for r in rows]
    return {
        "since": since, "until": until, "page": page, "pageSize": page_size, "total": total,
        "rows": items, "models": models, "creditsPerYuan": rate,
        "summary": {
            "totals": {"consumedCredits": consumed, "credits": -consumed, "yuan": yuan(consumed),
                       "tasks": total, "models": int(model_count or 0)},
            "byDay": by_day, "byModel": by_model,
        },
    }


def _read_text(path: Path) -> str:
    raw = path.read_bytes()
    for encoding in ("utf-8-sig", "gb18030", "utf-16"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def extract_token(text: str) -> str:
    """兼容“一份文件里记多个密钥”的情况，取 Token 那一行或第一个 JWT。"""
    text = text.strip().lstrip("\ufeff")
    if not text:
        return ""
    if "\n" not in text and not re.search(r"[:：]", text):
        return text
    match = re.search(r"(?im)^\s*Token\s*[:：]\s*(\S+)\s*$", text)
    if match:
        return match.group(1).strip()
    match = re.search(r'(?i)"token"\s*:\s*"([^"]+)"', text)
    if match:
        return match.group(1).strip()
    match = re.search(r"(eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+)", text)
    return match.group(1) if match else ""


def _token_file(args, cfg) -> Path | None:
    raw = args.token_file or cfg.grsai.token_file
    if raw:
        return Path(raw).expanduser().resolve()
    return None


def _token(args, cfg) -> str:
    if args.token:
        return args.token.strip()
    path = _token_file(args, cfg)
    if path and path.exists():
        return extract_token(_read_text(path))
    return os.environ.get("GRSAI_TOKEN", "").strip()


def persist_session_token(path: Path | None, session: GrsaiSession) -> bool:
    """登录态有效时把续期后的 token 写回私有文件；混写文件拒绝覆盖。返回是否写入。"""
    if not path or not session.is_auth or not session.token:
        return False
    if path.exists():
        existing = _read_text(path).strip()
        if existing and extract_token(existing) != existing:
            log.warning("token 文件里还有其他内容，已跳过硬写回；建议单独用一个只放 token 的文件")
            return False
    write_token_file(path, session.token)
    return True


def _save_session_token(args, cfg, session: GrsaiSession) -> None:
    persist_session_token(_token_file(args, cfg), session)


def _db_path(args, cfg) -> Path:
    return Path(args.db).expanduser().resolve() if args.db else Path(cfg.database.path)


def _fmt_ts(value: int | None) -> str:
    return datetime.fromtimestamp(value, BEIJING).strftime("%Y-%m-%d %H:%M:%S") if value else "-"


def cmd_login(client: GrsaiClient, args, cfg) -> int:
    mail = args.email or input("grsai 登录邮箱：").strip()
    if not mail:
        print("邮箱不能为空", file=sys.stderr)
        return 2
    client.send_login_mail(mail)
    code = input(f"已发送验证码到 {mail}，请输入验证码：").strip()
    session = client.mail_login(mail, code)
    if not session.is_auth:
        print("验证码登录失败：getConfig 仍显示未登录", file=sys.stderr)
        return 1
    path = _token_file(args, cfg)
    if path:
        write_token_file(path, session.token)
        print(f"登录成功，token 已写入 {path}")
    else:
        print("登录成功，但未配置 grsai.token_file；请把下面的 token 保存到私有文件：")
        print(session.token)
    print(f"账号：{session.email or mail}，token 到期：{_fmt_ts(session.token_expires_at)}")
    return 0


def cmd_probe(client: GrsaiClient, args, cfg) -> int:
    session = client.bootstrap()
    print(json.dumps({
        "isAuth": session.is_auth, "email": session.email, "nickName": session.nick_name,
        "tokenExpiresAt": session.token_expires_at, "baseUrl": client.base_url,
    }, ensure_ascii=False, indent=2))
    if not session.is_auth:
        print("token 未登录：请先执行 --login，或更新 grsai.token_file", file=sys.stderr)
        return 2
    _save_session_token(args, cfg, session)
    data = client.credits_logs(page=1, limit=args.page_size)
    items = data.get("list") if isinstance(data.get("list"), list) else []
    print(json.dumps({
        "total": data.get("total"), "totalPage": data.get("totalPage"),
        "sample": [{key: item.get(key) for key in ("taskId", "modelName", "credits", "createTime", "resultType", "service")}
                   for item in items[:5]],
    }, ensure_ascii=False, indent=2))
    return 0


def _print(value: object, as_json: bool) -> None:
    if as_json:
        print(json.dumps(value, ensure_ascii=False, indent=2))
    else:
        print(json.dumps(value, ensure_ascii=False))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="grsai 消费日志采集")
    parser.add_argument("--token-file", help="存 token 的私有文件（默认读 grsai.token_file）")
    parser.add_argument("--token", help="直接传 token，仅用于临时调试")
    parser.add_argument("--base-url", help="覆盖 grsai.base_url")
    parser.add_argument("--db", help="覆盖 Console 数据库路径")
    parser.add_argument("--since", help="起始日期 YYYY-MM-DD；默认从上次采集时间回退 overlap-days，首次用 backfill_start")
    parser.add_argument("--overlap-days", type=int, default=2, help="增量采集向前重叠的天数（默认 2）")
    parser.add_argument("--page-size", type=int, default=100)
    parser.add_argument("--max-pages", type=int, default=2000)
    parser.add_argument("--email", help="--login 时使用，免交互输入邮箱")
    parser.add_argument("--json", action="store_true", help="输出缩进 JSON")
    parser.add_argument("--login", action="store_true", help="邮箱验证码登录并保存 token")
    parser.add_argument("--probe", action="store_true", help="检查 token 并打印第一页样例，不写库")
    parser.add_argument("--aggregate", action="store_true", help="只刷新站点汇总表（按日×模型×API Key）")
    parser.add_argument("--status", action="store_true", help="查看采集状态和已入库条数")
    parser.add_argument("--query", action="store_true", help="按天/模型汇总已入库日志")
    parser.add_argument("--until", help="--query 的结束日期，默认今天")
    parser.add_argument("--loop", action="store_true", help="常驻循环采集")
    parser.add_argument("--interval-minutes", type=int, help="--loop 的间隔，默认 grsai.interval_minutes")
    args = parser.parse_args(argv)

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s",
                        stream=sys.stderr)
    cfg = get_config()
    db_path = _db_path(args, cfg)

    if args.status:
        _print(status(db_path), args.json)
        return 0
    if args.query:
        since = parse_day(args.since or cfg.grsai.backfill_start)
        until = parse_day(args.until or datetime.now(BEIJING).strftime("%Y-%m-%d"), end_of_day=True)
        _print(query_summary(db_path, since, until), args.json)
        return 0

    base_url = args.base_url or cfg.grsai.base_url
    client = GrsaiClient(_token(args, cfg), base_url=base_url, timeout=cfg.grsai.timeout_seconds)
    try:
        if args.login:
            return cmd_login(client, args, cfg)
        if args.probe:
            return cmd_probe(client, args, cfg)
        if args.aggregate:
            since_agg = parse_day(args.since or cfg.grsai.backfill_start)
            until_agg = parse_day(args.until) if args.until else None
            try:
                _print(refresh_aggregate(client, db_path, since_agg, until_agg), args.json)
            finally:
                if client.session:
                    _save_session_token(args, cfg, client.session)
            return 0
        since = parse_day(args.since) if args.since else None
        interval = args.interval_minutes or cfg.grsai.interval_minutes

        def run_once() -> dict:
            try:
                return collect_once(client, db_path, since_ts=since, page_size=args.page_size,
                                    max_pages=args.max_pages, overlap_days=args.overlap_days)
            finally:
                if client.session:
                    _save_session_token(args, cfg, client.session)

        if not args.loop:
            _print(run_once(), args.json)
            return 0
        while True:
            try:
                _print(run_once(), args.json)
            except Exception as e:
                log.error("grsai 采集失败：%s", e)
            time.sleep(max(1, interval) * 60)
    except GrsaiError as e:
        print(f"grsai 采集失败：{e}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130
    finally:
        client.close()


if __name__ == "__main__":
    raise SystemExit(main())
