"""计划任务的展示配置：只管"哪些不显示、显示成什么名字"，不是数据源。

跟 registry.py/projects.yaml 不是一回事——那边是唯一数据源（agent 不自带
配置副本，一切以 projects.yaml 为准），这边纯粹是对 agent 实时上报的
Get-ScheduledTaskInfo 快照做展示层过滤。只做黑名单（隐藏系统/厂商噪音
任务），不做白名单：新任务默认显示，需要屏蔽才手动加进 hidden。

没有 hot-reload、没有 mtime 轮询：每次调用直接读文件，本来就不在热路径上
（agent 每 60s 才上报一次，读一个几十行的 yaml 可以忽略不计），改了
tasks.yaml 最多等下一次上报（60s 内）自然生效，不需要额外机制。
"""
from __future__ import annotations

import fnmatch
import os
from pathlib import Path

import yaml

TASKS_CONFIG_PATH = Path(os.environ.get("CONSOLE_TASKS_CONFIG", "tasks.yaml"))


def _load() -> dict:
    if not TASKS_CONFIG_PATH.exists():
        return {"hidden": [], "overrides": {}}
    with TASKS_CONFIG_PATH.open("r", encoding="utf-8") as f:
        raw = yaml.safe_load(f) or {}
    return {"hidden": raw.get("hidden") or [], "overrides": raw.get("overrides") or {}}


def apply(tasks: list[dict]) -> list[dict]:
    """过滤掉命中 hidden 名单（支持 fnmatch 通配符）的任务，给命中 overrides
    的任务加上 display_name/tags。原始字段（Name/Path/State/...）保留不动，
    前端拿不到 override 时天然回退到 Name。
    """
    cfg = _load()
    hidden_patterns = cfg["hidden"]
    overrides = cfg["overrides"]

    out = []
    for t in tasks:
        name = t.get("Name", "")
        if any(fnmatch.fnmatch(name, pat) for pat in hidden_patterns):
            continue
        ov = overrides.get(name) or {}
        merged = dict(t)
        merged["display_name"] = ov.get("name", name)
        merged["tags"] = ov.get("tags", [])
        out.append(merged)
    return out
