"""Independent administrator accounts and revocable sessions in local SQLite."""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import time

from . import authdb

_UNSET = object()


def _decode_visible_menus(value: str | None) -> list[str] | None:
    """NULL means every menu, including menus added in future releases."""
    if value is None:
        return None
    try:
        menus = json.loads(value)
    except (TypeError, ValueError):
        return []
    return menus if isinstance(menus, list) and all(isinstance(menu, str) for menu in menus) else []


def password_hash(password: str) -> str:
    if not 12 <= len(password) <= 1024:
        raise ValueError("密码须为 12–1024 个字符")
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt:{salt.hex()}:{digest.hex()}"


_DUMMY = password_hash("unusable-dummy-password")


def verify_password(password: str, stored: str) -> bool:
    try:
        kind, salt, expected = stored.split(":")
        if kind != "scrypt" or len(password) > 1024:
            return False
        digest = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1, dklen=32)
        return hmac.compare_digest(digest.hex(), expected)
    except (ValueError, TypeError):
        return False


def authenticate(username: str, password: str) -> str | None:
    with authdb._lock:
        row = authdb.db().execute("SELECT password,enabled,session_epoch FROM console_admin WHERE username=?", (username,)).fetchone()
    valid = verify_password(password, row[0] if row else _DUMMY)
    return row[2] if row and row[1] and valid else None


def list_admins() -> list[dict]:
    with authdb._lock:
        rows = authdb.db().execute("SELECT username,enabled,created_at,updated_at,visible_menus FROM console_admin ORDER BY username").fetchall()
    return [dict(zip(("username", "enabled", "created_at", "updated_at", "visibleMenus"), (*row[:4], _decode_visible_menus(row[4])))) for row in rows]


def visible_menus(username: str) -> list[str] | None:
    with authdb._lock:
        row = authdb.db().execute("SELECT visible_menus FROM console_admin WHERE username=?", (username,)).fetchone()
    if row is None:
        raise ValueError("管理员不存在")
    return _decode_visible_menus(row[0])


def create_admin(username: str, password: str, actor: str, bootstrap: bool = False, *, visible_menus: list[str] | None = None) -> None:
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", username):
        raise ValueError("管理员名只能使用小写字母、数字及 . _ -，最长 64 位")
    hashed = password_hash(password)
    with authdb._lock, authdb.db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if bootstrap and conn.execute("SELECT COUNT(*) FROM console_admin").fetchone()[0]:
            raise ValueError("首个管理员已经创建，请通过管理台新增")
        now = time.time()
        conn.execute("INSERT INTO console_admin (username,password,enabled,created_at,updated_at,session_epoch,visible_menus) VALUES (?,?,1,?,?,?,?)", (username, hashed, now, now, secrets.token_hex(16), json.dumps(visible_menus, ensure_ascii=False) if visible_menus is not None else None))
        conn.execute("DELETE FROM console_session WHERE username=?", (username,))
        conn.execute("INSERT INTO console_admin_audit (ts,actor,action,target) VALUES (?,?,?,?)", (now, actor, "admin.create", username))


def update_admin(username: str, actor: str, *, password: str | None = None, enabled: bool | None = None, visible_menus: list[str] | None | object = _UNSET) -> None:
    hashed = password_hash(password) if password is not None else None
    if password is None and enabled is None and visible_menus is _UNSET:
        raise ValueError("没有可修改的字段")
    with authdb._lock, authdb.db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT enabled FROM console_admin WHERE username=?", (username,)).fetchone()
        if row is None:
            raise ValueError("管理员不存在")
        if enabled is False and row[0] and conn.execute("SELECT COUNT(*) FROM console_admin WHERE enabled=1").fetchone()[0] <= 1:
            raise ValueError("不能停用最后一个管理员")
        if hashed is not None:
            conn.execute("UPDATE console_admin SET password=? WHERE username=?", (hashed, username))
        if enabled is not None:
            conn.execute("UPDATE console_admin SET enabled=? WHERE username=?", (int(enabled), username))
        if visible_menus is not _UNSET:
            conn.execute("UPDATE console_admin SET visible_menus=? WHERE username=?", (json.dumps(visible_menus, ensure_ascii=False) if visible_menus is not None else None, username))
        conn.execute("UPDATE console_admin SET updated_at=? WHERE username=?", (time.time(), username))
        if hashed is not None or enabled is not None:
            conn.execute("UPDATE console_admin SET session_epoch=? WHERE username=?", (secrets.token_hex(16), username))
            conn.execute("DELETE FROM console_session WHERE username=?", (username,))
            action = "admin.password" if hashed else "admin.enable" if enabled else "admin.disable"
            conn.execute("INSERT INTO console_admin_audit (ts,actor,action,target) VALUES (?,?,?,?)", (time.time(), actor, action, username))
        if visible_menus is not _UNSET:
            conn.execute("INSERT INTO console_admin_audit (ts,actor,action,target) VALUES (?,?,?,?)", (time.time(), actor, "admin.menus", username))
