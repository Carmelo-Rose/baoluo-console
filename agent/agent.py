"""Console Agent — 常驻本机，反向连接控制面，接收启停指令，回报状态与日志。

设计要点：
- agent 主动连控制面（WS），不开任何入站端口 —— 不需要在本机装 sshd，不需要
  固定 IP，天然穿 NAT。
- 登录用户会话下常驻（不是 Windows 服务）：GUI/GPU 程序需要交互式桌面会话，
  服务跑在 session 0 里启不起来。
- 项目清单不在本地维护：agent 连上后由控制面推送归属本机（host_id 匹配）的
  项目定义，单一数据源在服务机的 projects.yaml。
- 断线用指数退避重连（1s → 30s 封顶），重连后重新收到项目定义、重新上报由
  procman.check_status() 现算出的状态快照 —— 状态的真相一直在本机磁盘
  （state.json）+ psutil 现场校验，agent/控制面重启都不会丢。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from typing import Optional

import yaml
import websockets
from websockets.exceptions import WebSocketException

sys.path.insert(0, str(Path(__file__).resolve().parent))
import procman  # noqa: E402

AGENT_DIR = Path(__file__).resolve().parent
AGENT_DATA_DIR = Path(os.environ.get("CONSOLE_AGENT_DATA_DIR", AGENT_DIR))
AGENT_DATA_DIR.mkdir(parents=True, exist_ok=True)
CONFIG_PATH = Path(os.environ.get("CONSOLE_AGENT_CONFIG", AGENT_DIR / "agent.yaml"))

HEARTBEAT_INTERVAL = 15.0
RECONNECT_MIN = 1.0
RECONNECT_MAX = 30.0
POLL_INTERVAL = 10.0
TASKS_POLL_INTERVAL = 60.0
DEFAULT_RESTART_BACKOFF = [5.0, 15.0, 60.0, 300.0]

log = logging.getLogger("console.agent")


def load_config() -> SimpleNamespace:
    with CONFIG_PATH.open("r", encoding="utf-8") as f:
        data = yaml.safe_load(f) or {}
    missing = [k for k in ("host_id", "server_url", "token") if not data.get(k)]
    if missing:
        raise SystemExit(f"agent.yaml 缺少字段: {missing}")

    # 跨机死人开关：控制面自己挂了的时候，它没法给自己报警——只能靠某个 agent
    # 从外面探测。默认关闭，只在 agent.yaml 里显式写 watchdog.enabled: true
    # 才会跑（目前只给本机开，服务机的 agent 跟 hub 同机没必要自己探测自己）。
    watchdog_raw = data.get("watchdog") or {}
    server_url = str(data["server_url"]).rstrip("/")
    return SimpleNamespace(
        host_id=data["host_id"],
        server_url=server_url,
        token=data["token"],
        watchdog_enabled=bool(watchdog_raw.get("enabled", False)),
        watchdog_webhook_url=watchdog_raw.get("webhook_url", ""),
        watchdog_check_url=watchdog_raw.get("check_url") or f"{server_url}/health",
        watchdog_interval=float(watchdog_raw.get("interval", 60.0)),
        watchdog_failures_before_alert=int(watchdog_raw.get("failures_before_alert", 5)),
    )


def _http_get_ok(url: str, timeout: float = 10.0) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except (urllib.error.URLError, OSError, ValueError):
        return False


def _send_lark_alert(webhook_url: str, text: str) -> None:
    payload = json.dumps({"msg_type": "text", "content": {"text": text}}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        webhook_url, data=payload, headers={"Content-Type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=10.0) as resp:
            resp.read()
    except (urllib.error.URLError, OSError) as e:
        log.warning("watchdog 飞书告警发送失败: %s", e)


async def watchdog_loop(cfg: SimpleNamespace) -> None:
    """每 watchdog_interval 秒探测一次控制面 /health，连续失败到阈值就报警一次。

    ok 之后如果之前报过警，会发一条"恢复正常"，避免一直发个不停也避免悄无
    声息地一直红着没人知道。
    """
    if not cfg.watchdog_enabled:
        return
    if not cfg.watchdog_webhook_url:
        log.warning("watchdog.enabled=true 但没配 webhook_url，watchdog 不会启动")
        return

    log.info(
        "watchdog 已启动：探测 %s，间隔 %.0fs，连续失败 %d 次才报警",
        cfg.watchdog_check_url, cfg.watchdog_interval, cfg.watchdog_failures_before_alert,
    )
    loop = asyncio.get_running_loop()
    consecutive_failures = 0
    alerted = False
    while True:
        await asyncio.sleep(cfg.watchdog_interval)
        ok = await loop.run_in_executor(None, _http_get_ok, cfg.watchdog_check_url)
        if ok:
            if alerted:
                await loop.run_in_executor(
                    None, _send_lark_alert, cfg.watchdog_webhook_url,
                    f"[恢复] host={cfg.host_id} 对 {cfg.watchdog_check_url} 的探测已恢复正常。",
                )
            consecutive_failures = 0
            alerted = False
            continue

        consecutive_failures += 1
        log.warning(
            "watchdog 探测失败 (%d/%d): %s",
            consecutive_failures, cfg.watchdog_failures_before_alert, cfg.watchdog_check_url,
        )
        if consecutive_failures >= cfg.watchdog_failures_before_alert and not alerted:
            alerted = True
            await loop.run_in_executor(
                None, _send_lark_alert, cfg.watchdog_webhook_url,
                f"[告警] host={cfg.host_id} 连续 {consecutive_failures} 次探测 {cfg.watchdog_check_url} "
                f"失败，控制面（Console hub）可能已经挂了。",
            )


def _project_from_dict(d: dict) -> SimpleNamespace:
    return SimpleNamespace(
        id=d["id"],
        name=d.get("name", d["id"]),
        host=d["host"],
        cwd=d["cwd"],
        start=d["start"],
        stop=d.get("stop"),
        port=d.get("port"),
        tags=d.get("tags", []),
        gpu=d.get("gpu", False),
        autostart=d.get("autostart", False),
        direct_file_logging=d.get("direct_file_logging", False),
        data_dir=d.get("data_dir"),
        log_dir=d.get("log_dir"),
        runtime_dir=d.get("runtime_dir"),
        expected=d.get("expected", "manual"),
        manage=d.get("manage", "own"),
        restart=d.get("restart", "no"),
        restart_backoff=d.get("restart_backoff") or list(DEFAULT_RESTART_BACKOFF),
        restart_max=d.get("restart_max", 5),
        restart_window=d.get("restart_window", 600.0),
        health=d.get("health") or {"type": "none"},
        stop_kill_ancestors=d.get("stop_kill_ancestors") or [],
        depends_on=d.get("depends_on") or [],
        depends_timeout=d.get("depends_timeout", 30.0),
    )


class AgentSession:
    def __init__(self, cfg: SimpleNamespace) -> None:
        self.cfg = cfg
        self.projects: dict[str, SimpleNamespace] = {}
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self._send_lock: Optional[asyncio.Lock] = None
        # 重启策略状态，按 project_id 存，跨断线重连保留（只有手动 start/restart
        # 才清空）——这是"这个进程今天已经自己重启过几次了"的记账本，不是连接
        # 状态。
        self._restart_state: dict[str, dict] = {}
        self._last_known_status: dict[str, dict] = {}
        self._started_at: dict[str, float] = {}
        self._current_ws = None
        self._manually_stopped: set[str] = set()
        self._command_generation: dict[str, int] = {}
        self._project_locks: dict[str, asyncio.Lock] = {}

    async def run_forever(self) -> None:
        self.loop = asyncio.get_running_loop()
        self._send_lock = asyncio.Lock()
        delay = RECONNECT_MIN
        ws_scheme = "wss" if self.cfg.server_url.startswith("https") else "ws"
        base = self.cfg.server_url.split("://", 1)[-1]
        url = f"{ws_scheme}://{base}/ws/agent?host_id={self.cfg.host_id}&token={self.cfg.token}"
        while True:
            try:
                async with websockets.connect(url, ping_interval=20, ping_timeout=20) as ws:
                    log.info("已连接控制面 %s", self.cfg.server_url)
                    delay = RECONNECT_MIN
                    await self._session(ws)
            except (WebSocketException, OSError) as e:
                log.warning("连接断开: %s", e)
            except Exception:
                log.exception("会话异常")
            log.info("%.1fs 后重连", delay)
            await asyncio.sleep(delay)
            delay = min(delay * 2, RECONNECT_MAX)

    async def _session(self, ws) -> None:
        self._current_ws = ws
        heartbeat_task = asyncio.create_task(self._heartbeat_loop(ws))
        reader_task = asyncio.create_task(self._reader_loop(ws))
        poll_task = asyncio.create_task(self._poll_loop(ws))
        tasks_task = asyncio.create_task(self._tasks_loop(ws))
        try:
            # 心跳、读循环、轮询谁先出错/结束都要让整个会话收尾，否则某一个
            # 悄悄挂了，另外两个还在假装一切正常，连接就此卡死不会重连。
            done, _pending = await asyncio.wait(
                {heartbeat_task, reader_task, poll_task, tasks_task}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in done:
                task.result()
        finally:
            if self._current_ws is ws:
                self._current_ws = None
            heartbeat_task.cancel()
            reader_task.cancel()
            poll_task.cancel()
            tasks_task.cancel()

    async def _reader_loop(self, ws) -> None:
        async for raw in ws:
            await self._handle_message(ws, raw)

    async def _heartbeat_loop(self, ws) -> None:
        while True:
            await asyncio.sleep(HEARTBEAT_INTERVAL)
            await self._send(ws, {"type": "heartbeat", "host_id": self.cfg.host_id, "ts": time.time()})

    async def _send(self, ws, msg: dict) -> None:
        assert self._send_lock is not None
        async with self._send_lock:
            await ws.send(json.dumps(msg, ensure_ascii=False))

    async def _send_current(self, msg: dict) -> bool:
        ws = self._current_ws
        if ws is None:
            return False
        try:
            await self._send(ws, msg)
            return True
        except (WebSocketException, OSError):
            log.warning("发送项目事件失败，等待控制面重连")
            return False

    async def _handle_message(self, ws, raw: str) -> None:
        try:
            msg = json.loads(raw)
        except ValueError:
            log.warning("收到非法 JSON，已丢弃")
            return
        mtype = msg.get("type")
        if mtype == "project_defs":
            self.projects = {p["id"]: _project_from_dict(p) for p in msg.get("projects", [])}
            log.info("收到 %d 个项目定义", len(self.projects))
            await self._send_snapshot(ws)
            await self._start_autostart(ws)
        elif mtype == "cmd":
            await self._handle_cmd(ws, msg)
        else:
            log.debug("忽略未知消息类型: %s", mtype)

    async def _send_snapshot(self, ws) -> None:
        snapshot = {}
        for pid, proj in self.projects.items():
            snapshot[pid] = await self.loop.run_in_executor(None, procman.check_status, proj)
        await self._send(ws, {"type": "snapshot", "state": snapshot})

    def _make_callbacks(self):
        def on_log(pid: str, line: str) -> None:
            asyncio.run_coroutine_threadsafe(
                self._send_current({"type": "log", "project_id": pid, "line": line}), self.loop
            )

        def on_exit(pid: str, rc: Optional[int]) -> None:
            asyncio.run_coroutine_threadsafe(self._handle_exit(pid, rc), self.loop)

        return on_log, on_exit

    async def _handle_exit(self, project_id: str, rc: Optional[int]) -> None:
        """procman 的日志泵线程发现受管子进程退出时调用（跨线程，经 run_coroutine_threadsafe 转回事件循环）。

        只覆盖本 agent 自己拉起的进程——被接管的 external 进程死掉不会走这条
        路径，靠 _poll_loop 定期轮询兜底。
        """
        project = self.projects.get(project_id)
        if project is None:
            return
        current = await self.loop.run_in_executor(None, procman.check_status, project)
        if current["status"] != "stopped":
            return
        status = {"status": "stopped", "pid": None, "external": False, "message": f"进程已退出 (code={rc})"}
        delivered = await self._send_current({"type": "event", "project_id": project_id, **status})
        if delivered:
            self._last_known_status[project_id] = status
        await self._maybe_restart(project, status, is_unhealthy=False)

    async def _do_start(self, ws, project) -> dict:
        await self._wait_for_deps(project)
        on_log, on_exit = self._make_callbacks()
        result = await self.loop.run_in_executor(None, procman.start, project, on_log, on_exit)
        if result.get("status") == "running":
            self._started_at[project.id] = time.time()
        self._last_known_status[project.id] = result
        return result

    async def _wait_for_deps(self, project) -> None:
        """Stage 9：启动前等 depends_on 里的项目健康，只是一道闸门，不是 DAG 调度器。

        超时就照常启动并打日志，不会一直卡住——`depends_on` 只应该用来吸收
        "重启/开机时谁先谁后"这种偶发的顺序问题，不是强依赖保证。
        """
        depends_on = getattr(project, "depends_on", None) or []
        if not depends_on:
            return
        timeout = float(getattr(project, "depends_timeout", 30.0) or 30.0)
        deadline = time.time() + timeout
        for dep_id in depends_on:
            dep = self.projects.get(dep_id)
            if dep is None:
                log.warning("project=%s 声明依赖 %s，但本机未知这个项目，跳过等待", project.id, dep_id)
                continue
            while True:
                status = await self.loop.run_in_executor(None, procman.check_status, dep)
                if status["status"] == "running":
                    healthy = await self.loop.run_in_executor(None, procman.probe_health, dep)
                    if healthy:
                        break
                remaining = deadline - time.time()
                if remaining <= 0:
                    log.warning(
                        "project=%s 等待依赖 %s 超时（%.0fs），照常启动", project.id, dep_id, timeout,
                    )
                    break
                await asyncio.sleep(min(1.0, remaining))

    def _restart_entry(self, project_id: str) -> dict:
        return self._restart_state.setdefault(
            project_id, {"attempts": [], "crashlooped": False, "next_retry_at": None, "unhealthy_count": 0}
        )

    def _project_lock(self, project_id: str) -> asyncio.Lock:
        return self._project_locks.setdefault(project_id, asyncio.Lock())

    def _reset_restart_state(self, project_id: str) -> None:
        self._restart_state[project_id] = {
            "attempts": [], "crashlooped": False, "next_retry_at": None, "unhealthy_count": 0
        }

    async def _start_autostart(self, ws) -> None:
        for project in self.projects.values():
            if not project.autostart or project.id in self._manually_stopped:
                continue
            if getattr(project, "manage", "own") != "own":
                continue  # observe 模式的项目，agent 绝不主动拉起它，哪怕 autostart 被误写成 true
            async with self._project_lock(project.id):
                if project.id in self._manually_stopped:
                    continue
                status = await self.loop.run_in_executor(None, procman.check_status, project)
                self._last_known_status[project.id] = status
                if status["status"] not in ("running", "conflict"):
                    status = await self._do_start(ws, project)
                elif status["status"] == "running":
                    self._started_at.setdefault(project.id, time.time())
                    if project.direct_file_logging:
                        on_log, on_exit = self._make_callbacks()
                        await self.loop.run_in_executor(None, procman.watch_direct_file, project, on_log, on_exit)
                await self._send(ws, {"type": "event", "project_id": project.id, **status})

    async def _poll_loop(self, ws) -> None:
        """每 POLL_INTERVAL 秒给所有项目跑一遍 check_status + probe_health。

        这是 on_exit 回调覆盖不到的那一半：被接管的 external 进程死掉、状态
        变成 conflict、健康探针连续失败但进程本身还活着——这些都只能靠现场
        探测发现，不会有任何回调主动通知 agent。
        """
        while True:
            await asyncio.sleep(POLL_INTERVAL)
            for project in list(self.projects.values()):
                try:
                    await self._poll_one(ws, project)
                except Exception:
                    log.exception("轮询 project=%s 失败", project.id)

    async def _poll_one(self, ws, project) -> None:
        status = await self.loop.run_in_executor(None, procman.check_status, project)
        prev = self._last_known_status.get(project.id)
        changed = prev is None or prev.get("status") != status.get("status") or prev.get("pid") != status.get("pid")
        self._last_known_status[project.id] = status

        health_cfg = getattr(project, "health", None) or {}
        is_unhealthy = False
        if status["status"] == "running" and health_cfg.get("type", "none") != "none":
            started_at = self._started_at.get(project.id, 0.0)
            grace = float(health_cfg.get("grace", 60.0))
            rstate = self._restart_entry(project.id)
            if time.time() - started_at >= grace:
                healthy = await self.loop.run_in_executor(None, procman.probe_health, project)
                rstate["unhealthy_count"] = 0 if healthy else rstate["unhealthy_count"] + 1
                threshold = int(health_cfg.get("failures", 3))
                is_unhealthy = rstate["unhealthy_count"] >= threshold
                if not healthy:
                    log.warning(
                        "project=%s 健康探测失败 (%d/%d)", project.id, rstate["unhealthy_count"], threshold
                    )

        if changed:
            await self._send(ws, {"type": "event", "project_id": project.id, **status})

        await self._maybe_restart(project, status, is_unhealthy)

    async def _tasks_loop(self, ws) -> None:
        """每 TASKS_POLL_INTERVAL 秒上报一次本机 Windows 计划任务快照（Stage 4，只读）。

        连接刚建立就先发一次（不等第一个 60s），页面首次打开不用干等；单次
        采集失败只记日志不中断循环——只读展示功能，不值得像项目状态那样把
        整个 WS 会话拖下水重连。
        """
        while True:
            try:
                await self._poll_tasks(ws)
            except Exception:
                log.exception("轮询计划任务失败")
            await asyncio.sleep(TASKS_POLL_INTERVAL)

    async def _poll_tasks(self, ws) -> None:
        tasks = await self.loop.run_in_executor(None, procman.list_scheduled_tasks)
        await self._send(ws, {"type": "tasks", "host_id": self.cfg.host_id, "tasks": tasks})

    async def _maybe_restart(self, project, status: dict, is_unhealthy: bool) -> None:
        if project.id in self._manually_stopped:
            return
        if getattr(project, "manage", "own") != "own":
            return  # observe 模式的项目只读接管，agent 绝不会主动帮它重启

        restart_policy = getattr(project, "restart", "no")
        if restart_policy == "no":
            return

        rstate = self._restart_entry(project.id)
        if rstate["crashlooped"]:
            return  # 已经判定 crashloop，停止自动重试，等一次手动 start/restart 才重置

        need_restart = False
        if status["status"] in ("stopped", "conflict") and restart_policy in ("on-failure", "always", "on-unhealthy"):
            need_restart = True
        elif status["status"] == "running" and is_unhealthy and restart_policy == "on-unhealthy":
            need_restart = True
        if not need_restart:
            return

        now = time.time()
        if rstate["next_retry_at"] is not None and now < rstate["next_retry_at"]:
            return  # 还在上一次排的退避等待期内，不重复排期

        window = float(getattr(project, "restart_window", 600.0))
        rstate["attempts"] = [t for t in rstate["attempts"] if now - t < window]

        restart_max = int(getattr(project, "restart_max", 5))
        if len(rstate["attempts"]) >= restart_max:
            rstate["crashlooped"] = True
            rstate["next_retry_at"] = None
            log.error(
                "project=%s 在 %.0fs 内已重启 %d 次，判定 crashlooped，停止自动重试（需要手动 start 重置）",
                project.id, window, len(rstate["attempts"]),
            )
            await self._send_current(
                {
                    "type": "event", "project_id": project.id, "status": "crashlooped",
                    "pid": None, "external": False,
                    "message": f"{window:.0f}s 内自动重启 {len(rstate['attempts'])} 次，已停止自动重试",
                },
            )
            return

        backoff = getattr(project, "restart_backoff", None) or DEFAULT_RESTART_BACKOFF
        idx = min(len(rstate["attempts"]), len(backoff) - 1)
        delay = float(backoff[idx])
        rstate["attempts"].append(now)
        rstate["next_retry_at"] = now + delay
        log.warning(
            "project=%s 判定需要重启，%.0fs 后执行（本窗口第 %d 次 / 上限 %d）",
            project.id, delay, len(rstate["attempts"]), restart_max,
        )

        generation = self._command_generation.get(project.id, 0)
        if status["status"] == "running":
            async with self._project_lock(project.id):
                if project.id in self._manually_stopped or self._command_generation.get(project.id, 0) != generation:
                    return
                await self.loop.run_in_executor(None, procman.stop, project)
                stopped = {"status": "stopped", "pid": None, "external": False, "message": "unhealthy，自动停止等待重启"}
                self._last_known_status[project.id] = stopped
                await self._send_current({"type": "event", "project_id": project.id, **stopped})

        asyncio.create_task(self._delayed_restart(project.id, delay, generation))

    async def _delayed_restart(self, project_id: str, delay: float, generation: int) -> None:
        await asyncio.sleep(delay)
        async with self._project_lock(project_id):
            project = self.projects.get(project_id)
            if project is None or project_id in self._manually_stopped:
                return
            if self._command_generation.get(project_id, 0) != generation:
                return
            cur = await self.loop.run_in_executor(None, procman.check_status, project)
            if cur["status"] in ("running", "conflict"):
                return
            if project_id in self._manually_stopped or self._command_generation.get(project_id, 0) != generation:
                return
            result = await self._do_start(self._current_ws, project)
            await self._send_current({"type": "event", "project_id": project_id, **result})

    async def _handle_cmd(self, ws, msg: dict) -> None:
        req_id = msg.get("request_id")
        action = msg.get("action")
        project_id = msg.get("project_id")
        proj = self.projects.get(project_id)

        if proj is None:
            await self._send(
                ws,
                {"type": "ack", "request_id": req_id, "ok": False, "error": f"本机未知项目 {project_id}"},
            )
            return

        try:
            if action in ("start", "stop", "restart"):
                self._command_generation[project_id] = self._command_generation.get(project_id, 0) + 1
                self._manually_stopped.add(project_id)
                async with self._project_lock(project_id):
                    if action == "start":
                        self._reset_restart_state(project_id)
                        result = await self._do_start(ws, proj)
                        if result.get("status") == "running":
                            self._manually_stopped.discard(project_id)
                    elif action == "stop":
                        result = await self.loop.run_in_executor(None, procman.stop, proj)
                        self._last_known_status[project_id] = result
                    else:
                        self._reset_restart_state(project_id)
                        await self.loop.run_in_executor(None, procman.stop, proj)
                        result = await self._do_start(ws, proj)
                        if result.get("status") == "running":
                            self._manually_stopped.discard(project_id)
            elif action == "tail_log":
                tail = int(msg.get("tail", 200))
                lines = await self.loop.run_in_executor(None, procman.tail_log, proj, tail)
                await self._send(ws, {"type": "ack", "request_id": req_id, "ok": True, "lines": lines})
                return
            else:
                await self._send(
                    ws, {"type": "ack", "request_id": req_id, "ok": False, "error": f"未知动作 {action}"}
                )
                return
        except Exception as e:
            log.exception("动作 %s 执行失败 project=%s", action, project_id)
            await self._send(ws, {"type": "ack", "request_id": req_id, "ok": False, "error": str(e)})
            return

        await self._send(ws, {"type": "ack", "request_id": req_id, "ok": True, "project_id": project_id, **result})


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        handlers=[
            logging.StreamHandler(),
            logging.FileHandler(AGENT_DATA_DIR / "agent.log", encoding="utf-8"),
        ],
    )
    cfg = load_config()
    log.info("启动 agent host_id=%s server=%s", cfg.host_id, cfg.server_url)
    session = AgentSession(cfg)

    async def _run() -> None:
        await asyncio.gather(session.run_forever(), watchdog_loop(cfg))

    asyncio.run(_run())


if __name__ == "__main__":
    main()
