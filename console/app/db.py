"""Project operation history remains available when managed databases are down."""
from __future__ import annotations
import sqlite3
import threading
import time
from .config import get_config

_conn: sqlite3.Connection | None = None
_lock = threading.RLock()


def db() -> sqlite3.Connection:
    global _conn
    with _lock:
        if _conn is None:
            conn = sqlite3.connect(get_config().database.path, check_same_thread=False)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA busy_timeout=5000")
            conn.execute("""CREATE TABLE IF NOT EXISTS operations (
                id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL,
                host_id TEXT NOT NULL, project_id TEXT NOT NULL, action TEXT NOT NULL,
                ok INTEGER NOT NULL, message TEXT, username TEXT)""")
            columns = {row[1] for row in conn.execute("PRAGMA table_info(operations)")}
            if "username" not in columns:
                conn.execute("ALTER TABLE operations ADD COLUMN username TEXT")
            conn.commit()
            _conn = conn
        return _conn


def record_operation(host_id: str, project_id: str, action: str, ok: bool, message: str = "", username: str | None = None) -> None:
    with _lock, db() as conn:
        conn.execute("INSERT INTO operations (ts,host_id,project_id,action,ok,message,username) VALUES (?,?,?,?,?,?,?)",
                     (time.time(), host_id, project_id, action, int(ok), message, username))


def recent_operations(limit: int = 100) -> list[dict]:
    with _lock:
        rows = db().execute("SELECT ts,host_id,project_id,action,ok,message,username FROM operations ORDER BY ts DESC,id DESC LIMIT ?", (limit,)).fetchall()
    result = [dict(zip(("ts", "host_id", "project_id", "action", "ok", "message", "username"), row)) for row in rows]
    for entry in result:
        entry["ok"] = bool(entry["ok"])
    return result
