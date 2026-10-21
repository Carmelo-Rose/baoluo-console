"""租户使用统计：读缓存的扫描结果，手动触发重新扫描。"""
from fastapi import APIRouter, Depends

from .. import auth
from ..db import record_operation
from ..usage import scanner

router = APIRouter(prefix="/api/usage")


@router.get("")
def usage(_: str = Depends(auth.require_session)) -> dict:
    return {"status": scanner.status(), "report": scanner.report}


@router.post("/refresh")
async def refresh(actor: str = Depends(auth.require_session)) -> dict:
    started = scanner.trigger()
    if started:
        record_operation("console", "usage", "refresh", True, "手动刷新使用统计", actor)
    return {"started": started, "status": scanner.status()}
