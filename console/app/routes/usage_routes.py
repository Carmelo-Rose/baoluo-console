"""租户使用统计：读缓存的扫描结果，手动触发重新扫描。"""
from fastapi import APIRouter, Depends, HTTPException

from .. import auth
from ..db import record_operation
from ..usage import scanner
from ..usage_analytics import service as analytics_service

router = APIRouter(prefix="/api/usage")


@router.get("")
def usage(_: str = Depends(auth.require_session)) -> dict:
    return {"status": scanner.status(), "report": scanner.report}


@router.get("/analytics")
def usage_analytics(
    days: str | None = None,
    start: str | None = None,
    end: str | None = None,
    _: str = Depends(auth.require_session),
) -> dict:
    try:
        parsed_days = None
        if days is not None:
            if not days.isdigit():
                raise ValueError("days 须为正整数")
            parsed_days = int(days)
        return analytics_service.query(days=parsed_days, start=start, end=end)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.post("/refresh")
async def refresh(actor: str = Depends(auth.require_session)) -> dict:
    started = scanner.trigger()
    analytics_service.trigger()
    if started:
        record_operation("console", "usage", "refresh", True, "手动刷新使用统计", actor)
    return {"started": started, "status": scanner.status()}
