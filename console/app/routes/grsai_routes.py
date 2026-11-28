"""grsai 消费统计：只读统计/状态/绑定，手动刷新与 token 维护。仿 usage_routes。"""
from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from .. import auth
from .. import grsai_collect as gc
from ..db import record_operation
from ..grsai import service
from ..usage import scanner as usage_scanner

log = logging.getLogger("console.grsai.routes")
router = APIRouter(prefix="/api/grsai")

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_KEY_RE = re.compile(r"^[A-Za-z0-9*_.\-]+$")
_MAX_SPAN_DAYS = 366


class BindingIn(BaseModel):
    apikey: str = ""
    tenant: str | None = None
    label: str = ""
    note: str = ""


class TokenIn(BaseModel):
    token: str = ""


def _parse_date(value: str, end_of_day: bool = False) -> int:
    if not _DATE_RE.match(value):
        raise HTTPException(status_code=400, detail="日期格式应为 YYYY-MM-DD")
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=f"非法日期：{value}") from e
    return gc.parse_day(value, end_of_day=end_of_day)


@router.get("/status")
def get_status(_: str = Depends(auth.require_session)) -> dict:
    return service.status()


@router.get("/stats")
def get_stats(since: str | None = None, until: str | None = None,
              _: str = Depends(auth.require_session)) -> dict:
    today = datetime.now(gc.BEIJING).date()
    if since:
        since_ts = _parse_date(since)
    else:
        since_ts = gc.parse_day((today - timedelta(days=29)).isoformat())
    if until:
        until_ts = _parse_date(until, end_of_day=True)
    else:
        until_ts = gc.parse_day(today.isoformat(), end_of_day=True)
    if since_ts > until_ts:
        raise HTTPException(status_code=400, detail="起始日期不能晚于结束日期")
    if until_ts - since_ts > _MAX_SPAN_DAYS * 86_400:
        raise HTTPException(status_code=400, detail=f"时间跨度不能超过 {_MAX_SPAN_DAYS} 天")
    since_date = datetime.fromtimestamp(since_ts, gc.BEIJING).strftime("%Y-%m-%d")
    until_date = datetime.fromtimestamp(until_ts, gc.BEIJING).strftime("%Y-%m-%d")
    counts = gc.video_tasks_by_tenant(usage_scanner.report, since_date, until_date)
    return gc.query_stats(service.db_path(), since_ts, until_ts, video_tasks=counts)


@router.get("/logs")
def get_logs(since: str | None = None, until: str | None = None, model: str = "",
             resultType: int | None = None, keyword: str = "", page: int = 1,
             pageSize: int = 20, sort: str = "time", order: str = "desc",
             _: str = Depends(auth.require_session)) -> dict:
    today = datetime.now(gc.BEIJING).date()
    since_ts = _parse_date(since) if since else gc.parse_day((today - timedelta(days=29)).isoformat())
    until_ts = _parse_date(until, end_of_day=True) if until else gc.parse_day(today.isoformat(), end_of_day=True)
    if since_ts > until_ts:
        raise HTTPException(status_code=400, detail="起始日期不能晚于结束日期")
    if until_ts - since_ts > _MAX_SPAN_DAYS * 86_400:
        raise HTTPException(status_code=400, detail=f"时间跨度不能超过 {_MAX_SPAN_DAYS} 天")
    if sort not in gc._LOG_SORTS:
        raise HTTPException(status_code=400, detail="非法排序字段")
    if order not in ("asc", "desc"):
        raise HTTPException(status_code=400, detail="非法排序方向")
    return gc.query_logs(service.db_path(), since_ts, until_ts, model=model.strip(),
                         result_type=resultType, keyword=keyword.strip(),
                         page=page, page_size=pageSize, sort=sort, order=order)


@router.post("/refresh")
async def refresh(actor: str = Depends(auth.require_session)) -> dict:
    started = service.trigger()
    if started:
        record_operation("console", "grsai", "refresh", True, "手动刷新 grsai 消费统计", actor)
    return {"started": started, "status": service.status()}


@router.get("/bindings")
def get_bindings(_: str = Depends(auth.require_session)) -> dict:
    db = service.db_path()
    return {"bindings": gc.list_bindings(db), "knownKeys": gc.known_keys(db),
            "providerHints": service.provider_hints()}


@router.post("/bindings")
async def put_binding(body: BindingIn, actor: str = Depends(auth.require_session)) -> dict:
    apikey = gc.mask_apikey((body.apikey or "").strip())
    tenant = (body.tenant or "").strip() or None
    label = (body.label or "").strip()
    note = (body.note or "").strip()
    if not apikey or len(apikey) > 64 or not _KEY_RE.match(apikey):
        raise HTTPException(status_code=400, detail="apikey 非法（应为脱敏 key，1-64 位）")
    if tenant and len(tenant) > 64:
        raise HTTPException(status_code=400, detail="租户名过长")
    if len(label) > 32:
        raise HTTPException(status_code=400, detail="标签过长（≤32）")
    if len(note) > 200:
        raise HTTPException(status_code=400, detail="备注过长（≤200）")
    if not tenant and not label:
        raise HTTPException(status_code=400, detail="租户和标签至少填一个")
    row = gc.save_binding(service.db_path(), apikey, tenant, label, note, actor)
    record_operation("console", "grsai", "binding", True, f"{apikey} → {tenant or label}", actor)
    return row


@router.delete("/bindings/{apikey}")
async def remove_binding(apikey: str, actor: str = Depends(auth.require_session)) -> dict:
    deleted = gc.delete_binding(service.db_path(), apikey)
    if deleted:
        record_operation("console", "grsai", "binding", True, f"解除绑定 {apikey}", actor)
    return {"deleted": deleted}


@router.post("/token")
async def put_token(body: TokenIn, actor: str = Depends(auth.require_session)) -> dict:
    try:
        service.save_token(body.token)
    except FileExistsError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    try:
        await service.probe()
    except Exception as e:  # noqa: BLE001 - token 已保存，验证失败只提示
        log.warning("grsai token 保存后验证失败：%s", e)
    record_operation("console", "grsai", "token", True, "更新 grsai token", actor)
    return {"token": service.token_status()}


@router.post("/token/probe")
async def probe_token(actor: str = Depends(auth.require_session)) -> dict:
    try:
        await service.probe()
    except Exception as e:  # noqa: BLE001
        return {"token": service.token_status(), "error": str(e) or type(e).__name__}
    return {"token": service.token_status()}