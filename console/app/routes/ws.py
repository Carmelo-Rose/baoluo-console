"""两个 WebSocket 端点：/ws/agent（agent 反向连接）、/ws/ui（浏览器订阅状态/日志）。"""
from __future__ import annotations

import json
import logging

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect

from .. import auth
from ..config import get_config
from ..hub import hub
from ..registry import get_registry

log = logging.getLogger("console.ws")
router = APIRouter()


@router.websocket("/ws/agent")
async def ws_agent(websocket: WebSocket, host_id: str = Query(...), token: str = Query(...)) -> None:
    if not auth.check_agent_token(host_id, token):
        await websocket.close(code=4401)
        return

    reg = get_registry()
    if host_id not in reg.hosts:
        log.warning("agent 尝试用未知 host_id=%s 连接，拒绝", host_id)
        await websocket.close(code=4404)
        return

    await websocket.accept()
    await hub.register_agent(host_id, websocket)
    await hub.push_defs(host_id)

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except ValueError:
                log.warning("host=%s 发来非法 JSON，已丢弃", host_id)
                continue

            mtype = msg.get("type")
            if mtype not in ("log", "heartbeat"):
                log.info("host=%s recv type=%s keys=%s", host_id, mtype, list(msg.keys()))
            if mtype == "snapshot":
                await hub.apply_snapshot(host_id, msg.get("state", {}))
            elif mtype == "ack":
                await hub.apply_ack(host_id, msg)
            elif mtype == "event":
                await hub.apply_event(host_id, msg)
            elif mtype == "log":
                await hub.apply_log(host_id, msg.get("project_id", ""), msg.get("line", ""))
            elif mtype == "heartbeat":
                await hub.heartbeat(host_id)
            elif mtype == "tasks":
                await hub.apply_tasks(host_id, msg.get("tasks", []))
            else:
                log.debug("host=%s 发来未知消息类型 %s", host_id, mtype)
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("agent ws 处理异常 host=%s", host_id)
    finally:
        await hub.unregister_agent(host_id, websocket)


@router.websocket("/ws/ui")
async def ws_ui(websocket: WebSocket, token: str | None = Query(default=None)) -> None:
    # session 模式下前端不再传 ?token=，认的是 cookie；dual/legacy 模式下两者都收，
    # 走跟 REST 端点（auth.require_session）同一套 auth.mode 判定逻辑。
    console_sid = websocket.cookies.get(auth.SESSION_COOKIE_NAME)
    expected = get_config().auth.public_origin or str(websocket.url).replace("ws://", "http://").replace("wss://", "https://").split("/ws/ui")[0]
    if websocket.headers.get("origin") != expected:
        await websocket.close(code=4403)
        return
    username = auth.resolve_ui_username(token, console_sid)
    if username is None:
        await websocket.close(code=4401)
        return

    await websocket.accept()
    await hub.register_ui(websocket, username)
    try:
        while True:
            # 前端不需要往这条连接发业务消息，收到什么都无所谓，只是让连接保持存活。
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    except Exception:
        log.exception("ui ws 处理异常")
    finally:
        hub.unregister_ui(websocket)
