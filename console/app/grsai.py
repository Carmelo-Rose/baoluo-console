"""grsai 采集服务：Console 进程内每日北京时间定时采集 + 统计/绑定/token 管理。

仿 usage.py 的 UsageScanner：单例、running 单飞、run_once 走 asyncio.to_thread、
trigger 供手动刷新、loop 永不抛进 lifespan。调度按固定北京时间钟点（默认 00:00），
服务器本地时区（UTC-8）绝不参与日期计算；停机漏跑由 needs_catch_up 在启动后补采。
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from datetime import datetime, timedelta
from pathlib import Path

from . import grsai_collect as gc
from .config import get_config
from .grsai_client import GrsaiClient, token_expiry, write_token_file

log = logging.getLogger("console.grsai.service")

BOOT_DELAY_SECONDS = 30.0
RETRY_SECONDS = 300.0
EXPIRING_DAYS = 7.0
_JWT_RE = re.compile(r"^[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+$")


def _run_time_parts(run_time: str) -> tuple[int, int]:
    try:
        hour, minute = str(run_time).split(":")
        return int(hour), int(minute)
    except (ValueError, AttributeError):
        return 0, 0


def previous_beijing_run(now_ts: float, run_time: str = "00:00") -> float:
    """不晚于 now 的最近一个北京时间采集钟点。"""
    hour, minute = _run_time_parts(run_time)
    now = datetime.fromtimestamp(now_ts, gc.BEIJING)
    today = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if now >= today:
        return today.timestamp()
    return (today - timedelta(days=1)).timestamp()


def next_beijing_run(now_ts: float, run_time: str = "00:00") -> float:
    """晚于 now 的下一个北京时间采集钟点。"""
    hour, minute = _run_time_parts(run_time)
    now = datetime.fromtimestamp(now_ts, gc.BEIJING)
    today = now.replace(hour=hour, minute=minute, second=0, microsecond=0)
    if now < today:
        return today.timestamp()
    return (today + timedelta(days=1)).timestamp()


def needs_catch_up(last_success_ts: int | None, now_ts: float, run_time: str = "00:00") -> bool:
    """上次成功早于最近一个钟点（或从未成功）→ 漏跑了，需要立即补采。"""
    if not last_success_ts:
        return True
    return last_success_ts < previous_beijing_run(now_ts, run_time)


class GrsaiService:
    def __init__(self) -> None:
        self.running = False
        self.error = ""
        self.last_attempt_at: float | None = None
        self.last_result: dict | None = None
        self._probe: dict | None = None
        self._task: asyncio.Task | None = None

    @property
    def enabled(self) -> bool:
        return bool(get_config().grsai.enabled)

    @property
    def configured(self) -> bool:
        return self.enabled and bool(self._token_path() or os.environ.get("GRSAI_TOKEN", "").strip())

    def db_path(self) -> Path:
        return Path(get_config().database.path)

    def _token_path(self) -> Path | None:
        raw = get_config().grsai.token_file
        return Path(raw).expanduser().resolve() if raw else None

    def _read_token(self) -> str:
        path = self._token_path()
        if path and path.exists():
            token = gc.extract_token(gc._read_text(path))
            if token:
                return token
        return os.environ.get("GRSAI_TOKEN", "").strip()

    def _client(self) -> GrsaiClient:
        cfg = get_config().grsai
        return GrsaiClient(self._read_token(), base_url=cfg.base_url, timeout=cfg.timeout_seconds)

    def _load_probe_state(self) -> dict | None:
        try:
            conn = gc._connect(self.db_path())
        except OSError:
            return None
        try:
            probed_at = int(gc._state_get(conn, "token_probed_at", "0") or 0)
            if not probed_at:
                return None
            return {"probedAt": probed_at,
                    "isAuth": gc._state_get(conn, "token_is_auth", "") == "1",
                    "email": gc._state_get(conn, "token_email", "")}
        finally:
            conn.close()

    def token_status(self) -> dict:
        path = self._token_path()
        env = os.environ.get("GRSAI_TOKEN", "").strip()
        if not path and not env:
            return {"state": "unconfigured", "expiresAt": None, "daysLeft": None,
                    "isAuth": None, "email": "", "probedAt": None, "error": ""}
        token = self._read_token()
        probe = self._probe or self._load_probe_state()
        now = time.time()
        exp = token_expiry(token) if token else None
        if not token:
            state = "missing"
        elif exp is None:
            state = "unknown"
        elif exp <= now:
            state = "expired"
        elif exp - now <= EXPIRING_DAYS * 86_400:
            state = "expiring"
        else:
            state = "valid"
        if probe and probe.get("isAuth") is False:
            state = "expired"
        return {
            "state": state, "expiresAt": exp,
            "daysLeft": round((exp - now) / 86_400, 1) if exp else None,
            "isAuth": probe.get("isAuth") if probe else None,
            "email": (probe.get("email") if probe else "") or "",
            "probedAt": probe.get("probedAt") if probe else None, "error": "",
        }

    def _probe_sync(self) -> dict:
        client = self._client()
        try:
            session = client.bootstrap()
            gc.persist_session_token(self._token_path(), session)
            self._probe = {"isAuth": session.is_auth, "email": session.email,
                           "expiresAt": session.token_expires_at, "probedAt": time.time()}
            conn = gc._connect(self.db_path())
            try:
                with conn:
                    gc._state_set(conn, "token_probed_at", int(self._probe["probedAt"]))
                    gc._state_set(conn, "token_is_auth", "1" if session.is_auth else "0")
                    gc._state_set(conn, "token_email", session.email or "")
            finally:
                conn.close()
            return self.token_status()
        finally:
            client.close()

    async def probe(self) -> dict:
        return await asyncio.to_thread(self._probe_sync)

    def _run(self) -> dict:
        cfg = get_config().grsai
        client = self._client()
        try:
            result = gc.collect_once(client, self.db_path(), page_size=cfg.page_size,
                                     max_pages=cfg.max_pages, overlap_days=cfg.overlap_days)
            window_start = (datetime.now(gc.BEIJING) - timedelta(days=max(1, cfg.aggregate_window_days) - 1))
            gc.refresh_aggregate(client, self.db_path(), since_ts=gc.parse_day(window_start.strftime("%Y-%m-%d")))
            self.last_result = result
            return result
        finally:
            if client.session:
                gc.persist_session_token(self._token_path(), client.session)
                self._probe = {"isAuth": client.session.is_auth, "email": client.session.email,
                               "expiresAt": client.session.token_expires_at, "probedAt": time.time()}
            client.close()

    async def run_once(self) -> bool:
        if self.running or not self.configured:
            return False
        self.running = True
        self.last_attempt_at = time.time()
        try:
            await asyncio.to_thread(self._run)
            self.error = ""
            return True
        except Exception as e:  # noqa: BLE001 - 采集失败只记录，不抛进调度循环
            self.error = str(e) or type(e).__name__
            log.warning("grsai 采集失败：%s", self.error)
            return False
        finally:
            self.running = False

    def trigger(self) -> bool:
        if self.running or not self.configured:
            return False
        self._task = asyncio.create_task(self.run_once())
        return True

    async def loop(self) -> None:
        if not self.configured:
            return
        try:
            await asyncio.to_thread(gc.ensure_local_video_bindings, self.db_path())
        except OSError:
            log.warning("本地视频 key 关联写入失败", exc_info=True)
        await asyncio.sleep(BOOT_DELAY_SECONDS)
        while True:
            try:
                cfg = get_config().grsai
                state = await asyncio.to_thread(gc.status, self.db_path())
                if needs_catch_up(state.get("lastSuccessAt"), time.time(), cfg.daily_run_time):
                    if not await self.run_once():
                        await asyncio.sleep(RETRY_SECONDS)
                    continue
                wait = next_beijing_run(time.time(), cfg.daily_run_time) - time.time()
                await asyncio.sleep(max(1.0, wait))
                await self.run_once()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - 兜底，循环绝不退出
                self.error = str(e) or type(e).__name__
                log.exception("grsai 采集循环异常")
                await asyncio.sleep(RETRY_SECONDS)

    def save_token(self, raw: str) -> dict:
        token = gc.extract_token((raw or "").strip())
        if not token or not _JWT_RE.match(token):
            raise ValueError("token 格式不正确，应粘贴完整的三段式 JWT")
        path = self._token_path()
        if not path:
            raise ValueError("未配置 grsai.token_file，无法保存 token")
        if path.exists():
            existing = gc._read_text(path).strip()
            if existing and gc.extract_token(existing) != existing:
                raise FileExistsError("token 文件包含其他内容，请先清理为只放 token 的文件")
        write_token_file(path, token)
        self._probe = None
        return self.token_status()

    def provider_hints(self) -> dict[str, str]:
        """可选：读网关 model-providers.yaml，把脱敏 apikey 比对出 provider 名。绝不回传完整 key。"""
        raw = get_config().grsai.provider_key_file
        if not raw:
            return {}
        try:
            import yaml
            data = yaml.safe_load(Path(raw).expanduser().read_text(encoding="utf-8")) or {}
        except (OSError, ValueError, ImportError):
            return {}
        providers = data.get("providers") if isinstance(data, dict) else None
        if not isinstance(providers, list):
            return {}
        keys = gc.known_keys(self.db_path())
        hints: dict[str, str] = {}
        for provider in providers:
            if not isinstance(provider, dict):
                continue
            key = str(provider.get("apiKey") or "")
            identity = f"{provider.get('baseURL', '')} {provider.get('name', '')}".lower()
            if len(key) < 8 or "grsai" not in identity:
                continue
            for masked in keys:
                if len(masked) >= 8 and key[:4] == masked[:4] and key[-4:] == masked[-4:]:
                    hints[masked] = str(provider.get("name") or provider.get("id") or "grsai")
        return hints

    def status(self) -> dict:
        cfg = get_config().grsai
        try:
            base = gc.status(self.db_path())
        except OSError:
            base = {}
        return {
            **base,
            "configured": self.configured, "enabled": self.enabled, "running": self.running,
            "error": self.error, "nextRunAt": int(next_beijing_run(time.time(), cfg.daily_run_time)),
            "creditsPerYuan": cfg.credits_per_yuan, "dailyRunTime": cfg.daily_run_time,
            "lastResult": self.last_result, "token": self.token_status(),
        }


service = GrsaiService()