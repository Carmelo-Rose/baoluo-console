"""配置加载：读 config.yaml，允许环境变量覆盖 token。"""
from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel


class ServerCfg(BaseModel):
    host: str = "0.0.0.0"
    port: int = 8090


class AuthCfg(BaseModel):
    secure_cookie: bool = False
    public_origin: str = ""


class BaoluoCfg(BaseModel):
    admin_url: str = "http://127.0.0.1:9091/internal/admin/v1"
    credential_file: str = ""
    gateway_project_id: str = "dsh-gateway"
    timeout_seconds: float = 15.0


class HostAuthCfg(BaseModel):
    # 每台机器 agent 连 /ws/agent 用的专属 token，取代过去所有机器共用一个 auth.token。
    # 注意：这是 config.yaml（不进 git）里的新块，跟 projects.yaml 里同名的
    # hosts:（只放显示名，会提交进 git）是两个不同文件、不同用途，不要改错。
    agent_token: str = ""


class DatabaseCfg(BaseModel):
    path: str = "./data/console.db"


class LoggingCfg(BaseModel):
    level: str = "INFO"
    file: str = "./data/console.log"


class AppConfig(BaseModel):
    server: ServerCfg = ServerCfg()
    auth: AuthCfg = AuthCfg()
    baoluo: BaoluoCfg = BaoluoCfg()
    hosts: dict[str, HostAuthCfg] = {}
    database: DatabaseCfg = DatabaseCfg()
    logging: LoggingCfg = LoggingCfg()


CONFIG_PATH = Path(os.environ.get("CONSOLE_CONFIG", "config.yaml"))


@lru_cache(maxsize=1)
def get_config() -> AppConfig:
    data: dict = {}
    if CONFIG_PATH.exists():
        with CONFIG_PATH.open("r", encoding="utf-8") as f:
            data = yaml.safe_load(f) or {}

    cfg = AppConfig(**data)

    db_path = Path(cfg.database.path)
    if not db_path.is_absolute():
        db_path = (Path.cwd() / db_path).resolve()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.database.path = str(db_path)

    log_path = Path(cfg.logging.file)
    if not log_path.is_absolute():
        log_path = (Path.cwd() / log_path).resolve()
    log_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.logging.file = str(log_path)

    return cfg
