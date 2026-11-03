"""代理 IP 漂移巡检：库登记视角由 BC 定时查，真实出口视角由各机器探针上报。

BC 在服务机上只能看到库登记视角；
真实出口只测圣何塞：服务机在检测开启时临时拉起本机客户端，
流量只走 127.0.0.1 上的检测端口，不改服务机默认上网。测完就关掉客户端。
客户端和节点配置放在数据库目录旁的 probe/，不进仓库。

查法对照 proxy-ops/docs/03-IP质量检测方法论.md。
"""
from __future__ import annotations

import asyncio
import logging
import sys
import time
from pathlib import Path

import httpx

from .config import get_config
from .db import db, _lock

log = logging.getLogger("console.proxy_health")

POLL_INTERVAL_SECONDS = 300.0
EGRESS_INTERVAL_SECONDS = 1200.0
EGRESS_PROXY = "http://127.0.0.1:17890"
HTTP_TIMEOUT = 12.0
IPAPI_BATCH_URL = "http://ip-api.com/batch"
IPAPI_BATCH_RETRIES = 3
# latest_checks() 每个 IP 往前回看多少行来找非 ? 的已知值。
# 5 分钟一轮、失败率约 30%，连续 5 轮全失败的概率 < 1%，足够。
LATEST_LOOKBACK = 5
_CREATE_NO_WINDOW = 0x08000000

_loop: asyncio.AbstractEventLoop | None = None
_wake_checks: asyncio.Event | None = None
_wake_egress: asyncio.Event | None = None
_egress_error = ""


def _ensure_tables() -> None:
    with _lock, db() as conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS proxy_checks (
            id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL,
            ip TEXT NOT NULL, label TEXT NOT NULL,
            api_country TEXT, info_country TEXT, guide_country TEXT,
            consistent INTEGER NOT NULL, proxy_flag TEXT, hosting_flag TEXT)""")
        conn.execute("""CREATE TABLE IF NOT EXISTS probe_reports (
            id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL,
            source TEXT NOT NULL, egress_ip TEXT, loc TEXT, colo TEXT, claude TEXT)""")
        conn.execute("""CREATE TABLE IF NOT EXISTS proxy_switches (
            name TEXT PRIMARY KEY, enabled INTEGER NOT NULL)""")
        conn.execute("INSERT OR IGNORE INTO proxy_switches (name, enabled) VALUES ('checks', 1), ('egress', 0)")
        conn.commit()


def _norm(country: str | None) -> str:
    c = (country or "").strip().upper()
    if c.startswith("UNITED STATES") or c == "USA":
        return "US"
    if c.startswith("HONG KONG"):
        return "HK"
    mapping = {"GERMANY": "DE", "JAPAN": "JP", "SINGAPORE": "SG",
               "NETHERLANDS": "NL", "TAIWAN": "TW", "KOREA": "KR",
               "CANADA": "CA", "AUSTRALIA": "AU", "UNITED KINGDOM": "GB"}
    for full, code in mapping.items():
        if c == full or c.startswith(full):
            return code
    return c or "?"


async def _fetch_ipapi_batch(client: httpx.AsyncClient, ips: list[str]) -> dict[str, dict]:
    """用批量接口一次拿完全部 IP 的 country/proxy/hosting。

    为什么要批量：逐个 GET `ip-api.com/json/<ip>` 实测连接失败率 20~40%
    （DNS 正常但 time_connect 卡 4 秒后超时），而 POST /batch 稳定。
    BC 每 5 分钟只查 3 个 IP，远低于免费额度，失败是接口端的连接不稳，不是限流。

    返回 {ip: {country, proxy, hosting}}，拿不到的 IP 不在结果里，
    由调用方决定回退到单条 GET 还是沿用上一轮已知值。
    """
    payload = [{"query": ip} for ip in ips]
    for attempt in range(IPAPI_BATCH_RETRIES):
        try:
            resp = await client.post(
                IPAPI_BATCH_URL,
                params={"fields": "status,message,country,proxy,hosting,query"},
                json=payload)
            resp.raise_for_status()
            data = resp.json()
            if not isinstance(data, list):
                raise ValueError(f"批量返回不是数组: {str(data)[:80]}")
            views: dict[str, dict] = {}
            for item in data:
                ip = item.get("query")
                if not ip or item.get("status") != "success":
                    continue
                views[ip] = {
                    "country": item.get("country") or "?",
                    "proxy": str(item.get("proxy", "?")),
                    "hosting": str(item.get("hosting", "?")),
                }
            if views:
                return views
            raise ValueError("批量返回全部失败")
        except Exception as e:
            log.warning("proxy_health ip-api 批量第 %d/%d 次失败: %s",
                        attempt + 1, IPAPI_BATCH_RETRIES, e)
            if attempt + 1 < IPAPI_BATCH_RETRIES:
                await asyncio.sleep(1.5 * (attempt + 1))
    return {}


async def _fetch_db_view(client: httpx.AsyncClient, ip: str,
                         api_view: dict | None = None) -> dict:
    """查三库对该 IP 的国家判定 + 代理标记。任一库失败记 ?，不抛异常。

    api_view 由 _fetch_ipapi_batch 预先提供；为 None 时退回单条 GET（批量全失败的情况）。
    """
    api_c = info_c = guide_c = "?"
    proxy_flag = hosting_flag = "?"
    if api_view is not None:
        api_c = api_view.get("country") or "?"
        proxy_flag = str(api_view.get("proxy", "?"))
        hosting_flag = str(api_view.get("hosting", "?"))
    else:
        try:
            r = await client.get(f"http://ip-api.com/json/{ip}?fields=country,proxy,hosting")
            d = r.json()
            api_c = d.get("country", "?") or "?"
            proxy_flag = str(d.get("proxy", "?"))
            hosting_flag = str(d.get("hosting", "?"))
        except Exception as e:
            log.warning("proxy_health ip-api %s 失败: %s", ip, e)
    try:
        r = await client.get(f"https://ipinfo.io/{ip}/json")
        info_c = r.json().get("country", "?") or "?"
    except Exception as e:
        log.warning("proxy_health ipinfo %s 失败: %s", ip, e)
    try:
        r = await client.get(f"https://ip.guide/{ip}")
        guide_c = (r.json().get("location") or {}).get("country", "?") or "?"
    except Exception as e:
        log.warning("proxy_health ip.guide %s 失败: %s", ip, e)
    codes = {_norm(api_c), _norm(info_c), _norm(guide_c)} - {"?"}
    return {"api_country": api_c, "info_country": info_c, "guide_country": guide_c,
            "consistent": len(codes) <= 1, "proxy_flag": proxy_flag,
            "hosting_flag": hosting_flag}


async def poll_once() -> list[dict]:
    _ensure_tables()
    now = time.time()
    rows: list[dict] = []
    targets = get_config().proxy_health.targets
    if not targets:
        return rows
    async with httpx.AsyncClient(timeout=HTTP_TIMEOUT, trust_env=False) as client:
        # ip-api 先批量拿一次，避免逐个 GET 的高失败率
        api_views = await _fetch_ipapi_batch(client, [t.ip for t in targets])
        for target in targets:
            try:
                view = await _fetch_db_view(client, target.ip, api_views.get(target.ip))
            except Exception as e:  # 兜底：绝不让巡检任务崩掉
                log.error("proxy_health 巡检 %s 异常: %s", target.ip, e)
                view = {"api_country": "?", "info_country": "?", "guide_country": "?",
                        "consistent": False, "proxy_flag": "?", "hosting_flag": "?"}
            row = {"ts": now, "ip": target.ip, "label": target.label, **view}
            rows.append(row)
    with _lock, db() as conn:
        conn.executemany(
            "INSERT INTO proxy_checks (ts,ip,label,api_country,info_country,guide_country,"
            "consistent,proxy_flag,hosting_flag) VALUES (?,?,?,?,?,?,?,?,?)",
            [(r["ts"], r["ip"], r["label"], r["api_country"], r["info_country"],
              r["guide_country"], int(r["consistent"]), r["proxy_flag"],
              r["hosting_flag"]) for r in rows])
        # 只留最近 7 天，300 秒一轮、3 个目标约 6000 行
        conn.execute("DELETE FROM proxy_checks WHERE ts < ?", (now - 7 * 86400,))
        conn.execute("DELETE FROM probe_reports WHERE ts < ?", (now - 7 * 86400,))
        conn.commit()
    return rows


def _bind_loop() -> None:
    global _loop, _wake_checks, _wake_egress
    loop = asyncio.get_running_loop()
    if _loop is not loop:
        _loop = loop
        _wake_checks = asyncio.Event()
        _wake_egress = asyncio.Event()


def wake(name: str) -> None:
    loop = _loop
    target = _wake_checks if name == "checks" else _wake_egress
    if loop is None or target is None:
        return
    loop.call_soon_threadsafe(target.set)


async def _wait(event: asyncio.Event, seconds: float) -> None:
    event.clear()
    try:
        await asyncio.wait_for(event.wait(), timeout=seconds)
    except asyncio.TimeoutError:
        pass


def is_enabled(name: str) -> bool:
    _ensure_tables()
    with _lock:
        row = db().execute("SELECT enabled FROM proxy_switches WHERE name=?", (name,)).fetchone()
    return bool(row and row[0])


def runtime_status() -> dict:
    return {"checks": is_enabled("checks"), "egress": is_enabled("egress"),
            "checks_interval": int(POLL_INTERVAL_SECONDS),
            "egress_interval": int(EGRESS_INTERVAL_SECONDS),
            "egress_error": _egress_error,
            "checks_configured": bool(get_config().proxy_health.targets)}


def set_enabled(name: str, enabled: bool) -> dict:
    if name not in ("checks", "egress"):
        raise ValueError(name)
    _ensure_tables()
    with _lock, db() as conn:
        conn.execute(
            "INSERT INTO proxy_switches (name, enabled) VALUES (?, ?) "
            "ON CONFLICT(name) DO UPDATE SET enabled=excluded.enabled",
            (name, int(enabled)))
        conn.commit()
    wake(name)
    return runtime_status()


def _probe_dir() -> Path:
    return Path(get_config().database.path).resolve().parent.parent / "probe"


def _trace_field(text: str, key: str) -> str:
    prefix = key + "="
    for line in text.splitlines():
        if line.startswith(prefix):
            return line.split("=", 1)[1].strip()
    return ""


async def _wait_port(port: int, timeout: float) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            _reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.close()
            await writer.wait_closed()
            return True
        except OSError:
            await asyncio.sleep(0.2)
    return False


async def _stop_process(proc: asyncio.subprocess.Process | None) -> None:
    if proc is None or proc.returncode is not None:
        return
    try:
        proc.terminate()
    except ProcessLookupError:
        await proc.wait()
        return
    try:
        await asyncio.wait_for(proc.wait(), 5)
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            log.debug("proxy_health 检测进程已退出")
        await proc.wait()


async def probe_egress_once(force: bool = False) -> dict:
    """经本机检测端口走圣何塞，只在这一次测量期间拉起客户端。"""
    global _egress_error
    probe_dir = _probe_dir()
    exe = probe_dir / "xray.exe"
    config = probe_dir / "config.json"
    if not exe.is_file() or not config.is_file():
        raise RuntimeError("真实出口客户端还没装好")
    if await _wait_port(17890, 0.01):
        raise RuntimeError("检测端口已被占用")
    kwargs: dict = {"stdout": asyncio.subprocess.DEVNULL, "stderr": asyncio.subprocess.DEVNULL}
    if sys.platform == "win32":
        kwargs["creationflags"] = _CREATE_NO_WINDOW
    proc = await asyncio.create_subprocess_exec(str(exe), "run", "-c", str(config), **kwargs)
    try:
        if not await _wait_port(17890, 8) or proc.returncode is not None:
            raise RuntimeError("检测客户端没有听上本机端口")
        async with httpx.AsyncClient(proxy=EGRESS_PROXY, timeout=20, trust_env=False) as client:
            trace = (await client.get("https://www.cloudflare.com/cdn-cgi/trace")).text
            claude_resp = await client.post(
                "https://api.anthropic.com/v1/messages",
                json={}, headers={"content-type": "application/json"})
            body = claude_resp.text
        loc = _trace_field(trace, "loc") or "?"
        ip = _trace_field(trace, "ip") or "?"
        colo = _trace_field(trace, "colo")
        if claude_resp.status_code == 401 or "x-api-key header is required" in body:
            claude = "401放行"
        elif claude_resp.status_code == 403 or "not allowed" in body.lower():
            claude = "403封锁"
        else:
            claude = "未知"
        if not force and not is_enabled("egress"):
            return {"skipped": True}
        row = record_probe("服务机", ip, loc, colo, claude)
        _egress_error = ""
        log.info("proxy_health 真实出口 loc=%s claude=%s colo=%s", loc, claude, colo)
        return row
    finally:
        await _stop_process(proc)


async def run_checks_loop() -> None:
    _bind_loop()
    assert _wake_checks is not None
    log.info("proxy_health 库登记循环启动，间隔 %s 秒", POLL_INTERVAL_SECONDS)
    if not get_config().proxy_health.targets:
        log.warning("proxy_health 未配置巡检目标，请设置 proxy_health.targets")
    while True:
        if not is_enabled("checks"):
            await _wait(_wake_checks, 2)
            continue
        try:
            rows = await poll_once()
            bad = [r for r in rows if not r["consistent"]]
            if bad:
                log.warning("proxy_health 发现 %d 个库不一致: %s",
                            len(bad), [(r["label"], r["ip"]) for r in bad])
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.error("proxy_health 巡检轮次异常: %s", e)
        await _wait(_wake_checks, POLL_INTERVAL_SECONDS)


async def run_egress_loop() -> None:
    global _egress_error
    _bind_loop()
    assert _wake_egress is not None
    log.info("proxy_health 真实出口循环启动，间隔 %s 秒，默认关闭", EGRESS_INTERVAL_SECONDS)
    while True:
        if not is_enabled("egress"):
            await _wait(_wake_egress, 2)
            continue
        try:
            await probe_egress_once()
            _egress_error = ""
        except asyncio.CancelledError:
            raise
        except httpx.TimeoutException:
            _egress_error = "服务机连不上圣何塞，这个 IP 从这边没有回应"
            log.error("proxy_health 真实出口超时：圣何塞 IP 不可达")
        except Exception as e:
            _egress_error = (str(e) or type(e).__name__)[:200]
            log.error("proxy_health 真实出口异常: %s", e)
        await _wait(_wake_egress, EGRESS_INTERVAL_SECONDS)


_CARRY_KEYS = ("api_country", "info_country", "guide_country", "proxy_flag", "hosting_flag")


def _carry_known(prev: dict | None, cur: dict) -> dict:
    """某一家库超时会记成 ?。沿用上一轮的已知值，避免超时被看成漂移。"""
    if prev is None:
        return cur
    merged = dict(cur)
    for key in _CARRY_KEYS:
        if str(cur.get(key) or "?") in ("", "?"):
            merged[key] = prev[key]
    codes = {_norm(merged["api_country"]), _norm(merged["info_country"]),
             _norm(merged["guide_country"])} - {"?"}
    merged["consistent"] = len(codes) <= 1
    return merged


def latest_checks() -> list[dict]:
    """每个目标的最新一次巡检结果，并把这一轮的 ? 用上一轮已知值回填。

    为什么要回填：ip-api / ipinfo / ip.guide 都会偶发超时并记成 ?。
    如果直接把最新一行原样返回，管理台「库登记（当前）」就会在 3 个库
    都没拿到时显示 `?` + `proxy:? hosting:?`，看起来像「判定变了」，
    实际只是这次没查到。change_log() 用 _carry_known() 回填过，
    这里必须一致，否则同一份数据在两个栏位给出相反结论。

    做法：每个 IP 往前多取几行，从最新往前合并，遇到非 ? 就定下来。
    """
    _ensure_tables()
    with _lock:
        conn = db()
        result: list[dict] = []
        for target in get_config().proxy_health.targets:
            rows = conn.execute(
                "SELECT ts,ip,label,api_country,info_country,guide_country,consistent,"
                "proxy_flag,hosting_flag FROM proxy_checks WHERE ip=? "
                "ORDER BY ts DESC,id DESC LIMIT ?",
                (target.ip, LATEST_LOOKBACK)).fetchall()
            if not rows:
                continue
            latest = {"ts": rows[0][0], "ip": rows[0][1], "label": rows[0][2],
                      "api_country": rows[0][3], "info_country": rows[0][4],
                      "guide_country": rows[0][5], "consistent": bool(rows[0][6]),
                      "proxy_flag": rows[0][7], "hosting_flag": rows[0][8]}
            # 从第二新往前找，逐个补齐仍为 ? 的字段；值一旦定下就不再被更早的行覆盖
            filled = dict(latest)
            for r in rows[1:]:
                older = {"api_country": r[3], "info_country": r[4], "guide_country": r[5],
                         "proxy_flag": r[7], "hosting_flag": r[8]}
                filled = _carry_known(older, filled)
                if all(str(filled.get(k) or "?") not in ("", "?") for k in _CARRY_KEYS):
                    break
            result.append({
                "ts": latest["ts"], "ip": latest["ip"], "label": latest["label"],
                "api_country": filled["api_country"], "info_country": filled["info_country"],
                "guide_country": filled["guide_country"],
                "consistent": bool(filled["consistent"]),
                "proxy_flag": filled["proxy_flag"], "hosting_flag": filled["hosting_flag"],
                # 明确标出这一轮原始结果里哪些库没查到，前端可以弱化显示
                "carried": [k for k in _CARRY_KEYS
                            if str(latest.get(k) or "?") in ("", "?")],
            })
        return result


def history(ip: str, limit: int = 100) -> list[dict]:
    _ensure_tables()
    limit = max(1, min(limit, 500))
    with _lock:
        rows = db().execute(
            "SELECT ts,ip,label,api_country,info_country,guide_country,consistent,"
            "proxy_flag,hosting_flag FROM proxy_checks WHERE ip=? "
            "ORDER BY ts DESC,id DESC LIMIT ?", (ip, limit)).fetchall()
    return [{"ts": r[0], "ip": r[1], "label": r[2], "api_country": r[3],
             "info_country": r[4], "guide_country": r[5], "consistent": bool(r[6]),
             "proxy_flag": r[7], "hosting_flag": r[8]} for r in rows]


def record_probe(source: str, egress_ip: str, loc: str, colo: str, claude: str) -> dict:
    _ensure_tables()
    now = time.time()
    row = {"ts": now, "source": source[:64], "egress_ip": egress_ip[:64],
           "loc": loc[:16], "colo": colo[:16], "claude": claude[:32]}
    with _lock, db() as conn:
        conn.execute("INSERT INTO probe_reports (ts,source,egress_ip,loc,colo,claude)"
                     " VALUES (?,?,?,?,?,?)",
                     (row["ts"], row["source"], row["egress_ip"], row["loc"],
                      row["colo"], row["claude"]))
        conn.commit()
    return row


def _check_sig(row: dict) -> tuple:
    return (_norm(row["api_country"]), _norm(row["info_country"]), _norm(row["guide_country"]),
            str(row["proxy_flag"]), str(row["hosting_flag"]))


def _span_summary(prev: dict | None, cur: dict, fields: list[tuple[str, str]]) -> str:
    if prev is None:
        return "开始记录"
    parts = [f"{label} {prev.get(key)} → {cur.get(key)}"
             for key, label in fields if str(prev.get(key)) != str(cur.get(key))]
    return "；".join(parts) or "无变化"


def _open_span(events: list[dict], open_by_key: dict[str, dict], key: str, event: dict) -> None:
    prev = open_by_key.get(key)
    if prev is not None:
        prev["until"] = event["ts"]
    open_by_key[key] = event
    events.append(event)


def change_log(limit: int = 120) -> dict:
    """相同结论合并成一段。页面用这个看「什么时候变的」，不看每 5 分钟的重复行。"""
    _ensure_tables()
    limit = max(1, min(limit, 300))
    events: list[dict] = []
    open_by_key: dict[str, dict] = {}
    with _lock:
        conn = db()
        check_samples = conn.execute("SELECT COUNT(*) FROM proxy_checks").fetchone()[0]
        probe_samples = conn.execute("SELECT COUNT(*) FROM probe_reports").fetchone()[0]
        since = conn.execute("SELECT MIN(ts) FROM proxy_checks").fetchone()[0]
        for target in get_config().proxy_health.targets:
            rows = conn.execute(
                "SELECT ts,ip,label,api_country,info_country,guide_country,consistent,"
                "proxy_flag,hosting_flag FROM proxy_checks WHERE ip=? ORDER BY ts ASC,id ASC",
                (target.ip,)).fetchall()
            prev = None
            prev_sig = None
            for raw in rows:
                cur = {"ts": raw[0], "ip": raw[1], "label": raw[2], "api_country": raw[3],
                       "info_country": raw[4], "guide_country": raw[5], "consistent": bool(raw[6]),
                       "proxy_flag": raw[7], "hosting_flag": raw[8]}
                cur = _carry_known(prev, cur)
                sig = _check_sig(cur)
                if sig == prev_sig:
                    continue
                event = {
                    "id": f"check-{cur['ip']}-{cur['ts']}",
                    "kind": "check", "ts": cur["ts"], "until": None,
                    "label": cur["label"], "ip": cur["ip"],
                    "consistent": cur["consistent"],
                    "detail": (f"ip-api {cur['api_country']} · ipinfo {cur['info_country']} · "
                               f"ip.guide {cur['guide_country']} · "
                               f"proxy:{cur['proxy_flag']} hosting:{cur['hosting_flag']}"),
                    "summary": _span_summary(prev, cur, [
                        ("api_country", "ip-api"), ("info_country", "ipinfo"),
                        ("guide_country", "ip.guide"), ("proxy_flag", "proxy"),
                        ("hosting_flag", "hosting"),
                    ]),
                }
                _open_span(events, open_by_key, f"check:{cur['ip']}", event)
                prev, prev_sig = cur, sig
        probe_rows = conn.execute(
            "SELECT ts,source,egress_ip,loc,colo,claude FROM probe_reports ORDER BY ts ASC,id ASC"
        ).fetchall()
    prev_by_source: dict[str, dict] = {}
    for raw in probe_rows:
        cur = {"ts": raw[0], "source": raw[1], "egress_ip": raw[2],
               "loc": raw[3], "colo": raw[4], "claude": raw[5]}
        prev = prev_by_source.get(cur["source"])
        sig = (cur["egress_ip"], cur["loc"], cur["colo"], cur["claude"])
        prev_sig = None if prev is None else (prev["egress_ip"], prev["loc"], prev["colo"], prev["claude"])
        if sig == prev_sig:
            continue
        event = {
            "id": f"probe-{cur['source']}-{cur['ts']}",
            "kind": "probe", "ts": cur["ts"], "until": None,
            "label": cur["source"], "loc": cur["loc"], "claude": cur["claude"],
            "detail": f"出口 {cur['egress_ip']} · loc {cur['loc']} · colo {cur['colo']} · {cur['claude']}",
            "summary": _span_summary(prev, cur, [
                ("egress_ip", "出口"), ("loc", "loc"), ("colo", "colo"), ("claude", "Claude"),
            ]),
        }
        _open_span(events, open_by_key, f"probe:{cur['source']}", event)
        prev_by_source[cur["source"]] = cur
    events.sort(key=lambda item: item["ts"], reverse=True)
    return {"check_samples": check_samples, "probe_samples": probe_samples,
            "since": since, "events": events[:limit]}


def latest_probes() -> list[dict]:
    _ensure_tables()
    with _lock:
        rows = db().execute(
            "SELECT ts,source,egress_ip,loc,colo,claude FROM probe_reports "
            "ORDER BY ts DESC,id DESC LIMIT 50").fetchall()
    seen: dict[str, dict] = {}
    for r in rows:
        if r[1] not in seen:
            seen[r[1]] = {"ts": r[0], "source": r[1], "egress_ip": r[2],
                          "loc": r[3], "colo": r[4], "claude": r[5]}
    return list(seen.values())
