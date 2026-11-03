"""登录 / 登出 / 查询当前登录用户。独立于 api.py 的业务端点，避免混在一起。

命名成 auth_routes.py 而不是 auth.py，是为了跟 console/app/auth.py（真正做
校验的那个模块）区分开，这里只负责把 HTTP 请求接进 auth.py。
"""
from __future__ import annotations

from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response
from pydantic import BaseModel

from .. import auth, authdb, admin_accounts
from ..config import get_config

router = APIRouter(prefix="/api/auth")


class LoginBody(BaseModel):
    username: str
    password: str


@router.post("/login")
def login(body: LoginBody, request: Request, response: Response) -> dict:
    token = auth.login(body.username, body.password, auth.client_ip(request))
    if token is None:
        # 统一错误文案：不区分"用户名不存在"/"密码错"/"不是 admin"，避免把账号
        # 存在性和角色信息泄露给尝试登录的人。
        raise HTTPException(status_code=401, detail="用户名或密码错误")
    response.set_cookie(
        auth.SESSION_COOKIE_NAME,
        token,
        max_age=auth.SESSION_TTL_SECONDS,
        httponly=True,
        samesite="strict",
        secure=get_config().auth.secure_cookie,
    )
    return {"ok": True, "username": body.username}


@router.post("/logout")
def logout(response: Response, console_sid: str | None = Cookie(default=None, alias=auth.SESSION_COOKIE_NAME)) -> dict:
    if console_sid:
        authdb.delete_session(console_sid)
    response.delete_cookie(auth.SESSION_COOKIE_NAME)
    return {"ok": True}


@router.get("/me")
def me(username: str = Depends(auth.require_session)) -> dict:
    return {"username": username, "visibleMenus": admin_accounts.visible_menus(username)}
