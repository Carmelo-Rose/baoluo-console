"""Local SQLite accounts, revocable sessions, login throttling, and administrator audit."""
from __future__ import annotations

import hashlib
import secrets
import sqlite3
import threading
import time
from pathlib import Path

from .config import get_config

_conn: sqlite3.Connection | None = None
_lock = threading.RLock()

LOGIN_WINDOW_SECONDS = 900  # 15 分钟
MAX_FAILS_PER_USERNAME = 5
MAX_FAILS_PER_IP = 20


def _resolve_path() -> str:
    cfg = get_config()
    path = Path(cfg.database.path)
    if not path.is_absolute():
        path = (Path.cwd() / path).resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    return str(path)


def _connect() -> sqlite3.Connection:
    conn = sqlite3.connect(_resolve_path(), check_same_thread=False)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("""CREATE TABLE IF NOT EXISTS console_admin (
        username TEXT PRIMARY KEY, password TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        created_at REAL NOT NULL, updated_at REAL NOT NULL, session_epoch TEXT NOT NULL,
        visible_menus TEXT)""")
    if "session_epoch" not in {row[1] for row in conn.execute("PRAGMA table_info(console_admin)")}:
        conn.execute("ALTER TABLE console_admin ADD COLUMN session_epoch TEXT")
    if "visible_menus" not in {row[1] for row in conn.execute("PRAGMA table_info(console_admin)")}:
        conn.execute("ALTER TABLE console_admin ADD COLUMN visible_menus TEXT")
    for (username,) in conn.execute("SELECT username FROM console_admin WHERE session_epoch IS NULL").fetchall():
        conn.execute("UPDATE console_admin SET session_epoch=? WHERE username=?", (secrets.token_hex(16), username))
    conn.execute("""CREATE TABLE IF NOT EXISTS console_admin_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, actor TEXT NOT NULL,
        action TEXT NOT NULL, target TEXT NOT NULL)""")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS console_session (
            token_hash TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            created_at REAL NOT NULL,
            last_seen_at REAL NOT NULL,
            expires_at REAL NOT NULL,
            ip TEXT,
            user_agent TEXT
        )
        """
    )
    if "session_epoch" not in {row[1] for row in conn.execute("PRAGMA table_info(console_session)")}:
        conn.execute("ALTER TABLE console_session ADD COLUMN session_epoch TEXT")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS console_login_attempt (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts REAL NOT NULL,
            username TEXT NOT NULL,
            ip TEXT NOT NULL,
            ok INTEGER NOT NULL
        )
        """
    )
    conn.commit()
    return conn


def db() -> sqlite3.Connection:
    global _conn
    if _conn is None:
        with _lock:
            if _conn is None:
                _conn = _connect()
    return _conn


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def create_session(token: str, username: str, ttl_seconds: float, ip: str | None, user_agent: str | None, epoch: str) -> bool:
    now = time.time()
    with _lock:
        inserted = db().execute(
            """INSERT INTO console_session
               (token_hash, username, created_at, last_seen_at, expires_at, ip, user_agent, session_epoch)
               SELECT ?, ?, ?, ?, ?, ?, ?, ? FROM console_admin
               WHERE username=? AND enabled=1 AND session_epoch=?""",
            (_hash_token(token), username, now, now, now + ttl_seconds, ip, user_agent, epoch, username, epoch),
        )
        db().commit()
        return inserted.rowcount == 1


def get_session_username(token: str) -> str | None:
    """返回 session token 对应的用户名；不存在/已过期返回 None（并顺手清掉过期行）。"""
    token_hash = _hash_token(token)
    now = time.time()
    with _lock:
        row = db().execute(
            "SELECT s.username, s.expires_at FROM console_session s JOIN console_admin a ON a.username=s.username "
            "WHERE s.token_hash = ? AND a.enabled=1 AND s.session_epoch=a.session_epoch", (token_hash,)
        ).fetchone()
        if row is None:
            return None
        username, expires_at = row
        if expires_at < now:
            db().execute("DELETE FROM console_session WHERE token_hash = ?", (token_hash,))
            db().commit()
            return None
        db().execute("UPDATE console_session SET last_seen_at = ? WHERE token_hash = ?", (now, token_hash))
        db().commit()
        return username


def delete_session(token: str) -> None:
    with _lock:
        db().execute("DELETE FROM console_session WHERE token_hash = ?", (_hash_token(token),))
        db().commit()


def record_login_attempt(username: str, ip: str, ok: bool) -> None:
    with _lock:
        db().execute(
            "INSERT INTO console_login_attempt (ts, username, ip, ok) VALUES (?, ?, ?, ?)",
            (time.time(), username, ip, int(ok)),
        )
        db().commit()


def is_locked_out(username: str, ip: str) -> bool:
    """同用户名 15 分钟内 5 次失败锁 15 分钟；同 IP 15 分钟内 20 次失败锁 IP。

    用滚动窗口（过去 15 分钟内的失败计数）而不是显式的 locked_until 时间戳：
    失败次数随时间自然滑出窗口，锁定自动解除，不需要额外维护解锁状态。
    """
    window_start = time.time() - LOGIN_WINDOW_SECONDS
    with _lock:
        user_fails = db().execute(
            "SELECT COUNT(*) FROM console_login_attempt WHERE username = ? AND ts > ? AND ok = 0",
            (username, window_start),
        ).fetchone()[0]
        if user_fails >= MAX_FAILS_PER_USERNAME:
            return True
        ip_fails = db().execute(
            "SELECT COUNT(*) FROM console_login_attempt WHERE ip = ? AND ts > ? AND ok = 0",
            (ip, window_start),
        ).fetchone()[0]
        return ip_fails >= MAX_FAILS_PER_IP
