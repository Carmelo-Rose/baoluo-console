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
    model_admin_url: str = ""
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


class UsageCfg(BaseModel):
    # 网关租户根目录（每个登录名一个 DSH_HOME）；留空则“使用统计”页显示未配置。
    tenant_root: str = ""
    node: str = "node"
    # 留空用 app/scripts/ 里随 Console 发布的扫描脚本副本。
    script: str = ""
    days: int = 90
    interval_minutes: int = 60
    timeout_seconds: float = 600.0
    # 留空则放在数据库旁边：<database 目录>/usage-report.json
    cache_file: str = ""


class GrsaiCfg(BaseModel):
    # grsai 没有公开统计接口，按站点消费日志页实际调用的内部接口采集。
    enabled: bool = False
    base_url: str = "https://eb.grsaiapi.com"
    # 邮箱验证码登录后保存 token 的私有文件；留空则只认 GRSAI_TOKEN 环境变量。
    token_file: str = ""
    backfill_start: str = "2026-11-01"
    page_size: int = 100
    max_pages: int = 2000
    interval_minutes: int = 60
    timeout_seconds: float = 30.0
    # 官方参考汇率 ¥1 = 20,000 积分，仅用于把 credits 折算成人民币展示。
    credits_per_yuan: float = 20000.0
    # 每日重拉近 N 天的站点汇总，吸收滞后到账的退款冲正。
    aggregate_window_days: int = 3
    # 增量日志回看重叠天数，防漏掉延迟入账的条目。
    overlap_days: int = 2
    # 每日自动采集时刻（北京时间 HH:MM）；Console 进程内调度用，CLI --loop 仍用 interval_minutes。
    daily_run_time: str = "00:00"
    # 可选：网关 model-providers.yaml 路径，仅用于把脱敏 apikey 比对出 provider 名，绝不回传完整 key。
    provider_key_file: str = ""


class ProxyTargetCfg(BaseModel):
    ip: str
    label: str


class ProxyHealthCfg(BaseModel):
    # Deployment-specific network addresses stay in the local config file.
    targets: list[ProxyTargetCfg] = []


class AppConfig(BaseModel):
    server: ServerCfg = ServerCfg()
    auth: AuthCfg = AuthCfg()
    baoluo: BaoluoCfg = BaoluoCfg()
    usage: UsageCfg = UsageCfg()
    grsai: GrsaiCfg = GrsaiCfg()
    proxy_health: ProxyHealthCfg = ProxyHealthCfg()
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
