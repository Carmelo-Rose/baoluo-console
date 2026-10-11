"""Operator-only bootstrap and history migration: python -m app.manage."""
import argparse
import getpass
import json
import os
import sqlite3

from .admin_accounts import create_admin
from . import db


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    init = sub.add_parser("init-admin")
    init.add_argument("username")
    migrate = sub.add_parser("import-history")
    migrate.add_argument("--sqlite")
    args = parser.parse_args()
    if args.command == "init-admin":
        password = os.environ.pop("CONSOLE_INITIAL_PASSWORD", "") or getpass.getpass("New administrator password: ")
        create_admin(args.username, password, "<bootstrap>", bootstrap=True)
        print("Independent administrator created; no Baoluo business role was granted.")
    else:
        if args.sqlite:
            source = sqlite3.connect(args.sqlite)
            rows = source.execute("SELECT id,ts,host_id,project_id,action,ok,message,username FROM operations").fetchall()
            origin = "sqlite:" + os.path.abspath(args.sqlite)
        else:
            import psycopg
            source = psycopg.connect(os.environ["CONSOLE_HISTORY_DATABASE_URL"])
            rows = source.execute("SELECT id,ts,host_id,project_id,action,ok,message,username FROM operations ORDER BY id").fetchall()
            origin = "postgres-console-v1"
        with db._lock, db.db() as target:
            target.execute("CREATE TABLE IF NOT EXISTS imported_operations (source TEXT,id INTEGER,PRIMARY KEY(source,id))")
            count = 0
            for record in rows:
                if target.execute("INSERT OR IGNORE INTO imported_operations VALUES (?,?)", (origin, record[0])).rowcount:
                    target.execute("INSERT INTO operations (ts,host_id,project_id,action,ok,message,username) VALUES (?,?,?,?,?,?,?)", record[1:])
                    count += 1
        source.close()
        print(json.dumps({"imported": count, "source_rows": len(rows)}))


if __name__ == "__main__":
    main()
