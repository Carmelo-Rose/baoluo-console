"""Manage local Console administrators; business roles are independent."""
import sqlite3
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from .. import auth, admin_accounts

router = APIRouter(prefix="/api/admins")


class AdminBody(BaseModel):
    username: str
    password: str


class AdminUpdate(BaseModel):
    password: str | None = None
    enabled: bool | None = None


@router.get("")
def admins(actor: str = Depends(auth.require_session)):
    return admin_accounts.list_admins()


@router.post("")
def create(body: AdminBody, actor: str = Depends(auth.require_session)):
    try:
        admin_accounts.create_admin(body.username, body.password, actor)
    except (ValueError, sqlite3.IntegrityError) as error:
        raise HTTPException(409, str(error)) from error
    return {"ok": True}


@router.put("/{username}")
def update(username: str, body: AdminUpdate, actor: str = Depends(auth.require_session)):
    try:
        admin_accounts.update_admin(username, actor, password=body.password, enabled=body.enabled)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    return {"ok": True}
