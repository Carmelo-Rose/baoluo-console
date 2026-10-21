"""租户使用统计：定时在本机跑只读扫描脚本，把 JSON 结果缓存在内存和文件里。

扫描脚本（app/scripts/tenant-usage-report.mjs）只读租户目录，不改任何数据；
这里用低优先级子进程跑它，避免和正在服务的租户后端抢 CPU。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import subprocess
import sys
import time
from pathlib import Path

from .config import get_config

log = logging.getLogger("console.usage")

BUNDLED_SCRIPT = Path(__file__).resolve().parent / "scripts" / "tenant-usage-report.mjs"
REPORT_VERSION = 1
BOOT_DELAY_SECONDS = 30.0


class UsageScanner:
    def __init__(self) -> None:
        self.report: dict | None = None
        self.running = False
        self.error = ""
        self.last_attempt_at: float | None = None
        self._task: asyncio.Task | None = None

    @property
    def configured(self) -> bool:
        return bool(get_config().usage.tenant_root)

    def cache_path(self) -> Path:
        cfg = get_config()
        if cfg.usage.cache_file:
            return Path(cfg.usage.cache_file)
        return Path(cfg.database.path).parent / "usage-report.json"

    def status(self) -> dict:
        cfg = get_config().usage
        return {
            "configured": self.configured,
            "running": self.running,
            "generatedAt": self.report.get("generatedAt") if self.report else None,
            "lastAttemptAt": int(self.last_attempt_at * 1000) if self.last_attempt_at else None,
            "error": self.error,
            "intervalMinutes": cfg.interval_minutes,
            "days": cfg.days,
        }

    def load_cache(self) -> None:
        path = self.cache_path()
        try:
            report = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except (OSError, ValueError) as e:
            log.warning("读取使用统计缓存失败 %s: %s", path, e)
            return
        if report.get("version") == REPORT_VERSION:
            self.report = report

    def _command(self) -> list[str]:
        cfg = get_config().usage
        script = cfg.script or str(BUNDLED_SCRIPT)
        return [cfg.node, script, "--tenants", cfg.tenant_root, "--json", "-", "--since-days", str(cfg.days)]

    def _scan(self) -> dict:
        flags = 0
        if sys.platform == "win32":
            flags = subprocess.BELOW_NORMAL_PRIORITY_CLASS | subprocess.CREATE_NO_WINDOW
        result = subprocess.run(self._command(), capture_output=True, timeout=get_config().usage.timeout_seconds,
                                creationflags=flags)
        if result.returncode != 0:
            detail = result.stderr.decode("utf-8", "replace").strip().splitlines()
            raise RuntimeError(detail[-1] if detail else f"扫描脚本退出码 {result.returncode}")
        report = json.loads(result.stdout.decode("utf-8"))
        if report.get("version") != REPORT_VERSION:
            raise RuntimeError(f"扫描结果版本不支持：{report.get('version')}")
        return report

    def _write_cache(self, report: dict) -> None:
        path = self.cache_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)

    async def run_once(self) -> bool:
        """跑一次扫描；已在跑或未配置时直接返回 False。"""
        if self.running or not self.configured:
            return False
        self.running = True
        self.last_attempt_at = time.time()
        try:
            report = await asyncio.to_thread(self._scan)
            await asyncio.to_thread(self._write_cache, report)
            self.report = report
            self.error = ""
            log.info("使用统计扫描完成：%d 个租户，%d ms，%d 条警告",
                     len(report.get("tenants", [])), report.get("durationMs", 0), report.get("warningCount", 0))
            return True
        except subprocess.TimeoutExpired:
            self.error = "扫描超时"
        except (OSError, ValueError, RuntimeError) as e:
            self.error = str(e) or type(e).__name__
        finally:
            self.running = False
        log.warning("使用统计扫描失败：%s", self.error)
        return False

    def trigger(self) -> bool:
        """后台开始一次扫描，供“立即刷新”用。"""
        if self.running or not self.configured:
            return False
        self._task = asyncio.create_task(self.run_once())
        return True

    async def loop(self) -> None:
        """按 interval_minutes 定时扫描；缓存还新鲜就先不跑。"""
        self.load_cache()
        if not self.configured:
            return
        await asyncio.sleep(BOOT_DELAY_SECONDS)
        interval = max(1, get_config().usage.interval_minutes) * 60
        while True:
            generated = (self.report or {}).get("generatedAt", 0) / 1000
            last = max(generated, self.last_attempt_at or 0)
            wait = last + interval - time.time()
            if wait > 0:
                await asyncio.sleep(wait)
                continue
            await self.run_once()


scanner = UsageScanner()
