"""Manage local Console administrators; business roles are independent."""
import sqlite3
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from .. import auth, admin_accounts

router = APIRouter(prefix="/api/admins")


class AdminBody(BaseModel):
    username: str
    password: str
    visibleMenus: list[str] | None = None


class AdminUpdate(BaseModel):
    password: str | None = None
    enabled: bool | None = None
    visibleMenus: list[str] | None = None


@router.get("")
def admins(actor: str = Depends(auth.require_session)):
    return admin_accounts.list_admins()


@router.post("")
def create(body: AdminBody, actor: str = Depends(auth.require_session)):
    try:
        admin_accounts.create_admin(body.username, body.password, actor, visible_menus=body.visibleMenus)
    except (ValueError, sqlite3.IntegrityError) as error:
        raise HTTPException(409, str(error)) from error
    return {"ok": True}


@router.put("/{username}")
def update(username: str, body: AdminUpdate, actor: str = Depends(auth.require_session)):
    try:
        menu_update = {"visible_menus": body.visibleMenus} if "visibleMenus" in body.model_fields_set else {}
        admin_accounts.update_admin(username, actor, password=body.password, enabled=body.enabled, **menu_update)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    return {"ok": True}
