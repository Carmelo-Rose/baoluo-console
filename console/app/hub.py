"""连接枢纽：维护 agent 反向连接表，把 REST 命令转成 WS 消息发给对应 agent，
把 agent 上报的状态/日志广播给订阅的前端 WS 连接。

消息协议（agent <-> hub，JSON over WebSocket）：

  agent -> hub
    {"type": "snapshot", "state": {project_id: {status, pid, external}, ...}}
        agent 收到 project_defs 后，用 procman.check_status() 现算的初始状态。
    {"type": "ack", "request_id", "ok", "project_id"?, "status"?, "pid"?,
     "external"?, "message"?, "lines"?}
        对某条 cmd 的响应。带 request_id，用来唤醒 send_command() 里等待的 future。
        如果同时带了 project_id + status，顺带当一次状态更新处理。
    {"type": "event", "project_id", "status", "pid", "external", "message"}
        不是任何请求的响应，而是 agent 自己观察到的状态变化（比如进程自己退出了）。
    {"type": "log", "project_id", "line"}
        实时日志行。
    {"type": "heartbeat", "host_id", "ts"}
    {"type": "tasks", "host_id", "tasks": [{Name, Path, State, LastRunTime,
     LastTaskResult, NextRunTime}, ...]}
        本机 Windows 计划任务快照（Stage 4，只读），每 60s 上报一次，agent
        连接建立时也会立即发一次。字段原样来自 list-tasks.ps1 的
        Get-ScheduledTask/-Info，未做任何裁剪——展示层过滤（tasks.yaml 的
        隐藏名单/展示名覆盖）在 hub.apply_tasks() 里做一次，存下来的和广播
        出去的都是过滤后的结果。

  hub -> agent
    {"type": "project_defs", "projects": [...]}
        agent 连接建立后，hub 立即推送归属该 host_id 的项目定义（唯一数据源在
        服务机的 projects.yaml，agent 不维护配置副本）。
    {"type": "cmd", "request_id", "action": "start"|"stop"|"restart"|"tail_log",
     "project_id", "tail"?}

  hub -> ui（浏览器端 WS，只出不进，前端不需要发东西回来）
    {"type": "host_status", "host_id", "online"}
    {"type": "snapshot", "host_id", "state": {...}}
    {"type": "project_state", "project_id", "state": {...}}
    {"type": "log", "host_id", "project_id", "line"}
    {"type": "tasks", "host_id", "tasks": [...]}
        整机全量快照，不是增量——前端收到就直接整体替换这个 host 的任务
        列表，不用像 project_state 那样按 id 合并。
"""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Optional

from fastapi import WebSocket

from .registry import get_registry
from .tasks_config import apply as apply_tasks_config

log = logging.getLogger("console.hub")

# agent 每 HEARTBEAT_INTERVAL=15s 发一次心跳（见 agent/agent.py）。3 倍留够
# 抖动余量，超过这个还没收到心跳就判定连接已经死了（reap_stale_agents）。
HEARTBEAT_STALE_AFTER = 45.0
REAP_INTERVAL = 10.0


@dataclass
class AgentConn:
    host_id: str
    ws: WebSocket
    connected_at: float = field(default_factory=time.time)
    last_heartbeat: float = field(default_factory=time.time)
    last_snapshot_at: Optional[float] = None


class Hub:
    def __init__(self) -> None:
        self.agents: dict[str, AgentConn] = {}
        self.ui_clients: dict[WebSocket, str] = {}  # ws -> username（登录用户，见 auth.py）
        self.project_state: dict[str, dict[str, Any]] = {}
        self.tasks_state: dict[str, list[dict]] = {}
        self._pending: dict[str, asyncio.Future] = {}
        self._lock = asyncio.Lock()

    # ---------- agent 生命周期 ----------

    async def register_agent(self, host_id: str, ws: WebSocket) -> None:
        async with self._lock:
            old = self.agents.get(host_id)
            self.agents[host_id] = AgentConn(host_id=host_id, ws=ws)
        if old is not None and old.ws is not ws:
            try:
                await old.ws.close()
            except Exception:
                pass
            log.info("host=%s 旧连接被新连接替换", host_id)
        log.info("agent 上线 host=%s", host_id)
        await self.broadcast_ui({"type": "host_status", "host_id": host_id, "online": True})

    async def unregister_agent(self, host_id: str, ws: WebSocket) -> None:
        async with self._lock:
            cur = self.agents.get(host_id)
            if cur is not None and cur.ws is ws:
                del self.agents[host_id]
            else:
                return  # 已经被更新的连接替换了，不是这次要处理的下线事件

        log.info("agent 下线 host=%s", host_id)
        changed = [pid for pid, st in self.project_state.items() if st.get("host") == host_id]
        for pid in changed:
            self.project_state[pid]["status"] = "unknown"
        await self.broadcast_ui({"type": "host_status", "host_id": host_id, "online": False})
        for pid in changed:
            await self.broadcast_ui({"type": "project_state", "project_id": pid, "state": self.project_state[pid]})

    def is_online(self, host_id: str) -> bool:
        return host_id in self.agents

    async def reap_stale_agents(self) -> None:
        """后台常驻任务：定期清掉心跳超时的 agent 连接。

        hub.py:135(原) 只写 last_heartbeat，从没人读过——WS 连接本身没断的话
        （比如网络单向黑洞、对端进程僵死但 TCP 没断），旧代码里这个 host 会
        一直显示在线。这里补上真正会踢掉它的一半。
        """
        while True:
            await asyncio.sleep(REAP_INTERVAL)
            now = time.time()
            stale = [
                (host_id, conn)
                for host_id, conn in list(self.agents.items())
                if now - conn.last_heartbeat > HEARTBEAT_STALE_AFTER
            ]
            for host_id, conn in stale:
                log.warning(
                    "host=%s 心跳超时 %.0fs，判定离线并关闭连接", host_id, now - conn.last_heartbeat
                )
                try:
                    await conn.ws.close()
                except Exception:
                    pass
                await self.unregister_agent(host_id, conn.ws)

    async def push_defs(self, host_id: str) -> bool:
        """把归属 host_id 的项目定义推给它。连接建立时、registry 热重载后都会调。"""
        conn = self.agents.get(host_id)
        if conn is None:
            return False
        reg = get_registry()
        defs = [p.model_dump() for p in reg.projects_for_host(host_id)]
        try:
            await conn.ws.send_json({"type": "project_defs", "projects": defs})
            return True
        except Exception:
            log.warning("push_defs 发送失败 host=%s", host_id)
            return False

    # ---------- agent 上报的状态 ----------

    async def apply_snapshot(self, host_id: str, snapshot: dict[str, dict]) -> None:
        conn = self.agents.get(host_id)
        if conn is not None:
            conn.last_snapshot_at = time.time()
        for pid, st in snapshot.items():
            merged = dict(self.project_state.get(pid, {}))
            merged.update(st)
            merged["host"] = host_id
            self.project_state[pid] = merged
        await self.broadcast_ui({"type": "snapshot", "host_id": host_id, "state": snapshot})

    async def apply_ack(self, host_id: str, msg: dict) -> None:
        req_id = msg.get("request_id")
        if req_id and req_id in self._pending:
            fut = self._pending.pop(req_id)
            if not fut.done():
                fut.set_result(msg)
        if msg.get("project_id") and "status" in msg:
            await self._update_project_state(host_id, msg)

    async def apply_event(self, host_id: str, msg: dict) -> None:
        if msg.get("project_id"):
            await self._update_project_state(host_id, msg)

    async def _update_project_state(self, host_id: str, msg: dict) -> None:
        pid = msg["project_id"]
        st = dict(self.project_state.get(pid, {}))
        st["host"] = host_id
        for k in ("status", "pid", "external", "message"):
            if k in msg:
                st[k] = msg[k]
        self.project_state[pid] = st
        await self.broadcast_ui({"type": "project_state", "project_id": pid, "state": st})

    async def apply_log(self, host_id: str, project_id: str, line: str) -> None:
        await self.broadcast_ui({"type": "log", "host_id": host_id, "project_id": project_id, "line": line})

    async def apply_tasks(self, host_id: str, tasks: list[dict]) -> None:
        filtered = apply_tasks_config(tasks)
        self.tasks_state[host_id] = filtered
        await self.broadcast_ui({"type": "tasks", "host_id": host_id, "tasks": filtered})

    async def heartbeat(self, host_id: str) -> None:
        conn = self.agents.get(host_id)
        if conn:
            conn.last_heartbeat = time.time()

    # ---------- 向 agent 下发命令 ----------

    async def send_command(
        self, host_id: str, action: str, project_id: str, timeout: float = 15.0, extra: Optional[dict] = None
    ) -> dict:
        conn = self.agents.get(host_id)
        if conn is None:
            return {"ok": False, "error": f"host {host_id} 不在线"}

        req_id = uuid.uuid4().hex
        fut: asyncio.Future = asyncio.get_event_loop().create_future()
        self._pending[req_id] = fut

        payload = {"type": "cmd", "request_id": req_id, "action": action, "project_id": project_id}
        if extra:
            payload.update(extra)

        log.info("send_command -> host=%s action=%s project=%s req=%s", host_id, action, project_id, req_id)
        try:
            await conn.ws.send_json(payload)
        except Exception as e:
            self._pending.pop(req_id, None)
            log.warning("send_command send_json failed req=%s: %s", req_id, e)
            return {"ok": False, "error": str(e)}
        log.info("send_command sent, waiting on future req=%s timeout=%s", req_id, timeout)

        try:
            result = await asyncio.wait_for(fut, timeout=timeout)
            log.info("send_command resolved req=%s result=%s", req_id, result)
            return result
        except asyncio.TimeoutError:
            log.warning("send_command TIMED OUT req=%s", req_id)
            return {"ok": False, "error": "等待 agent 响应超时", "pending": True}
        finally:
            # 客户端中途断开会 cancel 这个协程（TimeoutError 不会触发），如果只在
            # except 分支里 pop，被取消的请求会永远留在 _pending 里等一个再也不
            # 会到来的 ack——finally 保证不管走哪条路径都清理掉。
            self._pending.pop(req_id, None)

    # ---------- 前端 UI 连接 ----------

    async def register_ui(self, ws: WebSocket, username: str) -> None:
        self.ui_clients[ws] = username

    def unregister_ui(self, ws: WebSocket) -> None:
        self.ui_clients.pop(ws, None)

    async def broadcast_ui(self, message: dict) -> None:
        dead = []
        for ws in list(self.ui_clients):
            try:
                from . import authdb, auth
                if authdb.get_session_username(ws.cookies.get(auth.SESSION_COOKIE_NAME, "")) != self.ui_clients[ws]:
                    await ws.close(code=4401)
                    dead.append(ws)
                    continue
                await ws.send_json(message)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.ui_clients.pop(ws, None)


hub = Hub()
