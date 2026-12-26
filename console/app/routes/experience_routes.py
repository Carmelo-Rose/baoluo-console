"""管理员体验报表和采集策略。"""
from datetime import date, timedelta

from fastapi import APIRouter, Depends, HTTPException

from .. import auth, experience
from ..db import record_operation

router = APIRouter(prefix="/api/experience", dependencies=[Depends(auth.require_session)])


def _error(exc: Exception) -> HTTPException:
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail="租户不存在")
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    return HTTPException(status_code=503, detail="体验统计暂不可用")


@router.get("")
def get_report(start: date | None = None, end: date | None = None, tenant: str | None = None):
    end = end or date.today()
    if end < date(1970, 1, 7):
        raise HTTPException(status_code=400, detail="日期范围无效")
    start = start or end - timedelta(days=6)
    try:
        return experience.report(start, end, tenant)
    except (ValueError, KeyError, OSError) as exc:
        raise _error(exc) from exc


@router.get("/policy")
def get_policy():
    try:
        return experience.policies()
    except (ValueError, KeyError, OSError) as exc:
        raise _error(exc) from exc


@router.put("/policy/defaults")
def put_defaults(body: dict, actor: str = Depends(auth.require_session)):
    return _save(body, None, actor)


@router.put("/policy/tenants/{tenant}")
def put_tenant(tenant: str, body: dict, actor: str = Depends(auth.require_session)):
    return _save(body, tenant, actor)


def _save(body: dict, tenant: str | None, actor: str):
    try:
        value = experience.validate_policy(body)
        result = experience.save_policy(value, tenant)
    except (ValueError, KeyError, OSError) as exc:
        raise _error(exc) from exc
    record_operation("console", "experience", "policy", True,
                     "更新全局体验采集策略" if tenant is None else "更新租户体验采集策略", actor)
    return result


@router.get("/flows/{flow_id}")
def get_flow(flow_id: str, tenant: str):
    try:
        return {"steps": experience.flow_steps(tenant, flow_id)}
    except (ValueError, KeyError, OSError) as exc:
        raise _error(exc) from exc
