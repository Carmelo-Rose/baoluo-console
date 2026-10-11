"""Independent administrator login, HTTP sessions, and host authentication."""
from __future__ import annotations

import secrets

from fastapi import Cookie, HTTPException, Request

from . import authdb, admin_accounts
from .config import get_config

SESSION_COOKIE_NAME = "console-sid"
SESSION_TTL_SECONDS = 24 * 3600  # 24 小时，到期需要重新登录；随时可以在 #/tasks 之外手动退出

def client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def login(username: str, password: str, ip: str) -> str | None:
    """尝试登录。成功返回新 session 的原始 token（调用方负责设进 cookie），
    失败返回 None。无论成不成功都会记一条 console_login_attempt。"""
    with authdb._lock:
        if authdb.is_locked_out(username, ip):
            return None

        epoch = admin_accounts.authenticate(username, password)
        ok = epoch is not None

        authdb.record_login_attempt(username, ip, ok)
        if not ok:
            return None

        token = secrets.token_urlsafe(32)
        return token if authdb.create_session(token, username, SESSION_TTL_SECONDS, ip, None, epoch) else None


def require_session(
    request: Request,
    console_sid: str | None = Cookie(default=None, alias=SESSION_COOKIE_NAME),
) -> str:
    """Verify the local session and account state on every HTTP request."""
    if console_sid:
        username = authdb.get_session_username(console_sid)
        if username is not None:
            return username
    raise HTTPException(status_code=401, detail="not authenticated")


def resolve_ui_username(query_token: str | None, console_sid: str | None) -> str | None:
    """Verify the browser session for the UI WebSocket."""
    return authdb.get_session_username(console_sid) if console_sid else None


def check_agent_token(host_id: str, token: str) -> bool:
    """/ws/agent 用：每台机器一个专属 token，独立于浏览器管理会话。"""
    cfg = get_config()
    host_cfg = cfg.hosts.get(host_id)
    return bool(host_cfg and host_cfg.agent_token and token == host_cfg.agent_token)
