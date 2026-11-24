"""REST 接口：项目清单/状态查询、启停/重启、日志拉取、计划任务只读展示、控制面自身运维接口。"""
from __future__ import annotations

import asyncio
import time

from fastapi import APIRouter, Depends, HTTPException, Query

from .. import auth, proxy_health
from ..config import get_config
from ..db import record_operation, recent_operations
from ..hub import hub
from ..registry import get_registry, registry_status, reload_registry
from .baoluo_routes import announce_gateway_restart

router = APIRouter(prefix="/api")

# How long the Gateway's 1012 close frames get to reach browsers before the process is stopped.
ANNOUNCE_GRACE_SECONDS = 0.8


@router.get("/hosts")
def list_hosts(_: str = Depends(auth.require_session)) -> list[dict]:
    reg = get_registry()
    out = []
    for h in reg.hosts.values():
        conn = hub.agents.get(h.id)
        out.append(
            {
                "id": h.id,
                "name": h.name,
                "online": hub.is_online(h.id),
                "last_heartbeat": conn.last_heartbeat if conn else None,
                "last_snapshot_at": conn.last_snapshot_at if conn else None,
            }
        )
    return out


@router.get("/projects")
def list_projects(_: str = Depends(auth.require_session)) -> list[dict]:
    reg = get_registry()
    out = []
    for p in reg.projects:
        state = hub.project_state.get(p.id, {})
        online = hub.is_online(p.host)
        out.append(
            {
                "id": p.id,
                "name": p.name,
                "name_zh": p.name_zh,
                "host": p.host,
                "cwd": p.cwd,
                "start": p.start,
                "port": p.port,
                "tags": p.tags,
                "gpu": p.gpu,
                "autostart": p.autostart,
                "manage": p.manage,
                "data_dir": p.data_dir,
                "log_dir": p.log_dir,
                "runtime_dir": p.runtime_dir,
                "host_online": online,
                "status": state.get("status", "unknown") if online else "unknown",
                "pid": state.get("pid"),
                "external": state.get("external", False),
                "message": state.get("message"),
            }
        )
    return out


async def _do_action(project_id: str, action: str, username: str) -> dict:
    reg = get_registry()
    proj = reg.project(project_id)
    if proj is None:
        raise HTTPException(status_code=404, detail="unknown project")
    if proj.manage != "own":
        raise HTTPException(status_code=409, detail=f"{project_id} 是 observe 模式，Console 不能启停")
    if not hub.is_online(proj.host):
        raise HTTPException(status_code=409, detail=f"host {proj.host} 不在线")

    if action in ("stop", "restart") and project_id == get_config().baoluo.gateway_project_id:
        # Open browsers get a 1012 close first, so users see "system updating" instead of a broken page.
        if await announce_gateway_restart(username):
            await asyncio.sleep(ANNOUNCE_GRACE_SECONDS)

    timeout = 25.0 if action in ("start", "restart") else 15.0
    result = await hub.send_command(proj.host, action, project_id, timeout=timeout)
    record_operation(
        proj.host, project_id, action, bool(result.get("ok")), result.get("error", "") or result.get("message", ""),
        username=username,
    )

    if not result.get("ok"):
        status_code = 504 if result.get("pending") else 502
        raise HTTPException(status_code=status_code, detail=result.get("error", "agent 返回失败"))
    return result


@router.post("/projects/{project_id}/start")
async def start_project(project_id: str, username: str = Depends(auth.require_session)) -> dict:
    return await _do_action(project_id, "start", username)


@router.post("/projects/{project_id}/stop")
async def stop_project(project_id: str, username: str = Depends(auth.require_session)) -> dict:
    return await _do_action(project_id, "stop", username)


@router.post("/projects/{project_id}/restart")
async def restart_project(project_id: str, username: str = Depends(auth.require_session)) -> dict:
    return await _do_action(project_id, "restart", username)


@router.get("/projects/{project_id}/logs")
async def get_logs(project_id: str, tail: int = 200, _: str = Depends(auth.require_session)) -> dict:
    reg = get_registry()
    proj = reg.project(project_id)
    if proj is None:
        raise HTTPException(status_code=404, detail="unknown project")
    if not hub.is_online(proj.host):
        raise HTTPException(status_code=409, detail=f"host {proj.host} 不在线")

    result = await hub.send_command(proj.host, "tail_log", project_id, timeout=10.0, extra={"tail": tail})
    if not result.get("ok"):
        raise HTTPException(status_code=502, detail=result.get("error", "agent 返回失败"))
    return {"lines": result.get("lines", [])}


@router.post("/registry/reload")
async def reload_registry_endpoint(_: str = Depends(auth.require_session)) -> dict:
    try:
        reg = reload_registry()
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"projects.yaml 解析失败，仍在使用旧配置: {e}")
    pushed = {}
    for host_id in list(hub.agents.keys()):
        pushed[host_id] = await hub.push_defs(host_id)
    return {"ok": True, "hosts": len(reg.hosts), "projects": len(reg.projects), "pushed": pushed}


@router.get("/tasks")
def list_tasks(_: str = Depends(auth.require_session)) -> list[dict]:
    reg = get_registry()
    out = []
    for h in reg.hosts.values():
        online = hub.is_online(h.id)
        for t in hub.tasks_state.get(h.id, []):
            out.append({**t, "host": h.id, "host_online": online})
    return out


@router.get("/operations")
def list_operations(limit: int = Query(default=100, ge=1, le=1000), _: str = Depends(auth.require_session)) -> list[dict]:
    return recent_operations(limit)


@router.get("/health/detail")
def health_detail(_: str = Depends(auth.require_session)) -> dict:
    reg = get_registry()
    now = time.time()
    hosts_detail = []
    for h in reg.hosts.values():
        conn = hub.agents.get(h.id)
        hosts_detail.append(
            {
                "id": h.id,
                "name": h.name,
                "online": hub.is_online(h.id),
                "heartbeat_age": (now - conn.last_heartbeat) if conn else None,
                "last_snapshot_at": conn.last_snapshot_at if conn else None,
            }
        )

    status_counts: dict[str, int] = {}
    for p in reg.projects:
        online = hub.is_online(p.host)
        status = hub.project_state.get(p.id, {}).get("status", "unknown") if online else "unknown"
        status_counts[status] = status_counts.get(status, 0) + 1

    return {
        "hosts": hosts_detail,
        "project_status_counts": status_counts,
        "registry": registry_status(),
    }


@router.get("/proxy-health/latest")
def proxy_health_latest(_: str = Depends(auth.require_session)) -> dict:
    """库登记视角（BC 定时巡检）+ 真实出口视角（各机器探针上报）最新快照。"""
    return {"checks": proxy_health.latest_checks(),
            "probes": proxy_health.latest_probes(),
            "changes": proxy_health.change_log(),
            "runtime": proxy_health.runtime_status()}


@router.get("/proxy-health/history")
def proxy_health_history(ip: str = Query(...), limit: int = Query(default=100, ge=1, le=500),
                         _: str = Depends(auth.require_session)) -> list[dict]:
    return proxy_health.history(ip, limit)


@router.post("/proxy-health/report")
async def proxy_health_report(request: dict, _: str = Depends(auth.require_session)) -> dict:
    """探针上报真实出口。body: {source, egress_ip, loc, colo, claude}。

    注意：无头探针（Mac 定时任务）调这个接口要先 POST /api/auth/login 拿
    console-sid cookie，并在 Origin 头里带上 BC 地址过写请求中间件。
    """
    try:
        source = str(request.get("source", "")).strip() or "unknown"
        egress_ip = str(request.get("egress_ip", "")).strip()
        loc = str(request.get("loc", "")).strip()
        colo = str(request.get("colo", "")).strip()
        claude = str(request.get("claude", "")).strip()
    except Exception:
        raise HTTPException(status_code=400, detail="请求体格式错误")
    if not egress_ip or not loc:
        raise HTTPException(status_code=400, detail="egress_ip 和 loc 必填")
    return proxy_health.record_probe(source, egress_ip, loc, colo, claude)


@router.post("/proxy-health/control")
def proxy_health_control(request: dict, _: str = Depends(auth.require_session)) -> dict:
    """手动开关库登记或真实出口。body: {name: checks|egress, enabled: bool}。"""
    name = str(request.get("name", "")).strip()
    if name not in ("checks", "egress"):
        raise HTTPException(status_code=400, detail="name 只能是 checks 或 egress")
    if "enabled" not in request:
        raise HTTPException(status_code=400, detail="enabled 必填")
    return proxy_health.set_enabled(name, bool(request.get("enabled")))
