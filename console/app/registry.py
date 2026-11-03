"""项目清单：解析 projects.yaml，这是全局唯一数据源，agent 不持有配置副本。"""
from __future__ import annotations

import os
import time
from pathlib import Path
from typing import List, Optional

import yaml
from pydantic import BaseModel, Field


class HostDef(BaseModel):
    id: str
    name: str


class HealthCfg(BaseModel):
    type: str = "none"  # none | tcp | http —— none 表示没配探针，probe_health 直接算健康
    url: str = ""  # http 用；tcp 没设 port 时退回 ProjectDef.port
    port: Optional[int] = None
    interval: float = 30.0
    timeout: float = 5.0
    failures: int = 3  # 连续几次失败才判定 unhealthy
    grace: float = 60.0  # 启动后多久才开始探测，给慢启动的项目留时间


class KillAncestorRule(BaseModel):
    """stop 时额外清理的祖先进程规则：名字 + 命令行子串都匹配才杀。

    通用化自原来专门认 ComfyUI PowerShell supervisor 的硬编码——同一个问题
    （外部 supervisor 包了一层，配置的 stop 命令单独杀不干净）以后不用每加
    一个这种项目就在 procman.py 里加一个特例，配置里加一条规则就行。
    """

    name: List[str] = Field(default_factory=list)
    cmdline_contains: str = ""


class ProjectDef(BaseModel):
    id: str
    name: str
    name_zh: str = ""  # 页面展示用的中文名，可选；没配就只显示 name
    host: str
    cwd: str
    start: str
    stop: Optional[str] = None
    port: Optional[int] = None
    tags: List[str] = Field(default_factory=list)
    gpu: bool = False
    autostart: bool = False
    direct_file_logging: bool = False
    data_dir: Optional[str] = None
    log_dir: Optional[str] = None
    runtime_dir: Optional[str] = None

    # expected 刻意跟 autostart 分开：autostart 只管"agent 要不要在启动时自己
    # 拉起来"，expected 管"这个项目理论上应不应该在跑"——没配就按 autostart
    # 推导（true -> up，false -> manual），已注册但长期停着且没打算自动拉起
    # 的项目（比如 baidu-ocr、smart-erase）不会被误判成"意外宕机"。
    expected: str = ""  # up | on-demand | manual
    manage: str = "own"  # own = agent 可以启停；observe = 只读接管，不能启停
    restart: str = "no"  # no | on-failure | always | on-unhealthy
    restart_backoff: List[float] = Field(default_factory=lambda: [5.0, 15.0, 60.0, 300.0])
    restart_max: int = 5
    restart_window: float = 600.0
    health: HealthCfg = Field(default_factory=HealthCfg)
    stop_kill_ancestors: List[KillAncestorRule] = Field(default_factory=list)

    # Stage 9：只是一道启动闸门（等依赖健康或超时就放行），不是 DAG 调度器，
    # 不做递归依赖解析。只能引用同一台 host 上的项目——agent 收到的
    # project_defs 只包含自己 host 的项目（见 hub.push_defs），跨 host 的
    # 依赖在运行时会静默查不到，所以放在 Registry 级校验里在加载期就拦住。
    depends_on: List[str] = Field(default_factory=list)
    depends_timeout: float = 30.0

    def model_post_init(self, __context: object) -> None:
        if not self.expected:
            self.expected = "up" if self.autostart else "manual"
        if self.manage == "observe" and (self.autostart or self.restart != "no"):
            raise ValueError(
                f"项目 {self.id!r}: manage: observe 不能跟 autostart: true 或 restart 策略同时出现"
                "（observe 就是只读接管，Console 绝不该主动启停它）"
            )


class Registry(BaseModel):
    hosts: dict[str, HostDef]
    projects: List[ProjectDef]

    def project(self, project_id: str) -> Optional[ProjectDef]:
        for p in self.projects:
            if p.id == project_id:
                return p
        return None

    def projects_for_host(self, host_id: str) -> List[ProjectDef]:
        return [p for p in self.projects if p.host == host_id]


REGISTRY_PATH = Path(os.environ.get("CONSOLE_PROJECTS", "projects.yaml"))


def _parse_registry() -> Registry:
    with REGISTRY_PATH.open("r", encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}

    hosts_raw: dict = raw.get("hosts", {})
    hosts = {hid: HostDef(id=hid, name=(hdef or {}).get("name", hid)) for hid, hdef in hosts_raw.items()}
    projects = [ProjectDef(**p) for p in raw.get("projects", [])]

    unknown_hosts = {p.host for p in projects} - set(hosts.keys())
    if unknown_hosts:
        raise ValueError(f"projects.yaml 里引用了未定义的 host: {unknown_hosts}")

    by_id = {p.id: p for p in projects}
    for p in projects:
        for dep_id in p.depends_on:
            dep = by_id.get(dep_id)
            if dep is None:
                raise ValueError(f"项目 {p.id!r} 的 depends_on 引用了不存在的项目 {dep_id!r}")
            if dep.host != p.host:
                raise ValueError(
                    f"项目 {p.id!r} 的 depends_on 引用了 {dep_id!r}，但两者不在同一台 host"
                    f"（{p.host} vs {dep.host}）——agent 只能看到同一台机器上的项目定义，"
                    "跨 host 的 depends_on 在运行时会静默失效"
                )

    return Registry(hosts=hosts, projects=projects)


# 模块导入时立刻解析一次：projects.yaml 写坏了就在启动阶段直接炸，而不是等
# 第一个请求进来才发现。main.py 沿用这个假设（导入这个模块本身就是校验）。
_current: Registry = _parse_registry()
_loaded_mtime: float = REGISTRY_PATH.stat().st_mtime
_last_reload_at: float = time.time()
_last_error: Optional[str] = None


def get_registry() -> Registry:
    return _current


def reload_registry() -> Registry:
    """重新解析 projects.yaml。

    只有解析成功才会替换 `_current`——写坏的 YAML 绝不能让正在服务的控制面
    跟着清空，旧 registry 必须继续可用，调用方（/api/registry/reload、5s
    的 mtime 轮询）自己决定失败了要不要重试或报错。
    """
    global _current, _loaded_mtime, _last_reload_at, _last_error
    try:
        new_registry = _parse_registry()
    except Exception as e:
        _last_error = str(e)
        _last_reload_at = time.time()
        raise
    _current = new_registry
    _loaded_mtime = REGISTRY_PATH.stat().st_mtime
    _last_reload_at = time.time()
    _last_error = None
    return _current


def registry_mtime() -> float:
    return REGISTRY_PATH.stat().st_mtime


def registry_status() -> dict:
    return {
        "path": str(REGISTRY_PATH),
        "loaded_mtime": _loaded_mtime,
        "file_mtime": registry_mtime(),
        "last_reload_at": _last_reload_at,
        "last_error": _last_error,
    }
