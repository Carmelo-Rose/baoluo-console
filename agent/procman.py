"""Windows 进程启停与状态判定。

设计要点（都是踩过坑才定下来的）：
- 停止必须用 `taskkill /PID {pid} /T /F`。/T 不能省——`npm run dev` 这类命令会
  fork 出子进程（node），只杀父进程会留下孤儿继续占端口。
- 状态判定不能只信内存里的 Popen 对象：agent 进程本身可能重启，Popen 对象随之
  消失。真相来源是磁盘上的 state.json（pid + create_time）+ psutil 现场校验，
  用 create_time 防止「pid 被别的进程复用」导致的误判。
- 服务机上有些项目（ComfyUI、SD-WebUI、短信 webhook）本来就在跑，不是本控制台
  启动的。按 projects.yaml 里配置的 port 探测端口占用、反查 pid，标记为
  external，允许控制台接管停止，但不当作「本控制台启动」的进程处理。
- 全程 encoding='utf-8', errors='replace'：服务机上有中文目录，SSH/子进程输出
  容易乱码，不能让乱码导致进程判定或日志写入炸掉。
"""
from __future__ import annotations

import codecs
import json
import logging
import os
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Optional

import psutil

log = logging.getLogger("console.agent.procman")

AGENT_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("CONSOLE_AGENT_DATA_DIR", AGENT_DIR))
DATA_DIR.mkdir(parents=True, exist_ok=True)
STATE_PATH = DATA_DIR / "state.json"
LOG_DIR = DATA_DIR / "logs"
MAX_LOG_BYTES = 5 * 1024 * 1024

# create_time 允许的浮动误差（秒）：不同来源读到的时间戳可能有极小舍入差异
CREATE_TIME_EPS = 1.0

CREATIONFLAGS = subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "CREATE_NO_WINDOW", 0)

_state_lock = threading.Lock()
_state: dict[str, dict] = {}
_processes: dict[str, subprocess.Popen | _AdoptedProcess] = {}

LogCallback = Callable[[str, str], None]
ExitCallback = Callable[[str, Optional[int]], None]


def _load_state() -> None:
    global _state
    if STATE_PATH.exists():
        try:
            _state = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError) as e:
            log.warning("state.json 读取失败，重置为空: %s", e)
            _state = {}
    else:
        _state = {}


def _save_state() -> None:
    try:
        STATE_PATH.write_text(
            json.dumps(_state, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    except OSError as e:
        log.warning("state.json 写入失败: %s", e)


_load_state()


def _pid_alive(pid: int, create_time: Optional[float]) -> bool:
    try:
        p = psutil.Process(pid)
    except psutil.NoSuchProcess:
        return False
    try:
        if not p.is_running() or p.status() == psutil.STATUS_ZOMBIE:
            return False
    except psutil.NoSuchProcess:
        return False
    if create_time is not None:
        try:
            if abs(p.create_time() - create_time) > CREATE_TIME_EPS:
                return False  # pid 已被系统复用给别的进程
        except psutil.NoSuchProcess:
            return False
    return True


def _find_port_owner(port: int) -> Optional[int]:
    try:
        conns = psutil.net_connections(kind="inet")
    except (psutil.AccessDenied, PermissionError):
        log.warning("psutil.net_connections 权限不足，无法探测端口 %s", port)
        return None
    for c in conns:
        if c.laddr and c.laddr.port == port and c.status == psutil.CONN_LISTEN and c.pid:
            return c.pid
    return None


def _find_matching_ancestors(pid: Optional[int], rules: list) -> list[psutil.Process]:
    """从 pid 往上找祖先进程，名字 + 命令行子串都匹配 rules 里某一条就收进结果。

    通用化自原来专门认 ComfyUI PowerShell supervisor 的硬编码，由 projects.yaml
    里每个项目自己的 stop_kill_ancestors 驱动，不再是写死在代码里的特例。
    """
    if not pid or not rules:
        return []
    try:
        ancestors = psutil.Process(pid).parents()
    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
        return []

    matched = []
    for ancestor in ancestors:
        try:
            name = (ancestor.name() or "").lower()
            cmdline = " ".join(ancestor.cmdline()).lower()
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue
        for rule in rules:
            rule_names = [n.lower() for n in (rule.get("name") or [])]
            contains = (rule.get("cmdline_contains") or "").lower()
            if name in rule_names and (not contains or contains in cmdline):
                matched.append(ancestor)
                break
    return matched


def _kill_matching_ancestors(pid: Optional[int], rules: list) -> None:
    for proc in _find_matching_ancestors(pid, rules):
        try:
            proc.kill()
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass


def _is_ancestor(ancestor_pid: int, candidate_pid: int) -> bool:
    """candidate_pid 是不是 ancestor_pid 的（间接）子进程。

    Windows 的批处理/shell 脚本没有 Unix exec() 那种进程镜像替换——`.bat`
    最后一行起 python/node，cmd.exe 会一直作为父进程"抱着"它，procman.start()
    通过 shell=True 记录下来的 pid 永远是 cmd.exe 自己的，不是真正监听端口
    的那个。这是一直存在、完全正常的父子关系，check_status() 拿它跟端口
    owner 做对比时必须放过，否则每一个用 .bat 包了一层的项目都会被误判成
    conflict（2026-09-20 实测：一次部署直接把 5 个正常运行的项目报成冲突）。
    """
    if ancestor_pid == candidate_pid:
        return True
    try:
        candidate = psutil.Process(candidate_pid)
        return any(p.pid == ancestor_pid for p in candidate.parents())
    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
        return False


def probe_health(proj) -> bool:
    """探测 proj.health 配置的健康端点。没配（type=none）就直接算健康，不拦启动/重启判断。

    只探 127.0.0.1——这类探测天然只对本机可达的地址有意义，也正好覆盖了从
    机器外面根本探不到的场景（比如只监听回环地址的租户后端）。
    """
    health = getattr(proj, "health", None) or {}
    htype = health.get("type", "none")
    if htype == "none":
        return True

    timeout = float(health.get("timeout", 5.0))
    if htype == "tcp":
        port = health.get("port") or getattr(proj, "port", None)
        if not port:
            return True
        try:
            with socket.create_connection(("127.0.0.1", int(port)), timeout=timeout):
                return True
        except OSError:
            return False

    if htype == "http":
        url = health.get("url")
        if not url:
            return True
        try:
            with urllib.request.urlopen(url, timeout=timeout) as resp:
                return 200 <= resp.status < 300
        except (urllib.error.URLError, OSError, ValueError):
            return False

    log.warning("未知 health.type=%s，当作没配探针处理", htype)
    return True


def check_status(proj) -> dict:
    """返回 {"status": "running"|"stopped"|"conflict", "pid": int|None, "external": bool}。

    先信 state.json 里记录的 pid（经 create_time 校验），过期则清掉；
    再按 projects.yaml 配的 port 探测是否有外部进程占着，有则接管标记为 external。
    state.json 记的 pid 还活着，但配置的端口实际被另一个 pid 占用时，报
    conflict——这就是之前 8100 端口出现过双监听、接管逻辑随便挑一个然后
    显示绿色的那种情况，不能再当成单纯的 running。
    external 记录例外：它只是上次探测到的端口归属快照，端口换主说明服务被
    控制台之外重启了，跟着认新主即可；否则旧的常驻系统进程（如 svchost）
    会让项目永久卡在 conflict。
    """
    with _state_lock:
        entry = _state.get(proj.id)
    if entry:
        pid = entry.get("pid")
        ctime = entry.get("create_time")
        if pid and _pid_alive(pid, ctime):
            port = getattr(proj, "port", None)
            if port:
                owner = _find_port_owner(port)
                if owner and owner != pid and not _is_ancestor(pid, owner):
                    if entry.get("external"):
                        try:
                            new_ctime = psutil.Process(owner).create_time()
                        except psutil.Error:
                            new_ctime = None
                        with _state_lock:
                            _state[proj.id] = {"pid": owner, "create_time": new_ctime, "external": True}
                        _save_state()
                        log.info(
                            "external project=%s 端口 %s 换主 pid %s -> %s，重新接管",
                            proj.id, port, pid, owner,
                        )
                        return {"status": "running", "pid": owner, "external": True, "message": None}
                    return {
                        "status": "conflict",
                        "pid": pid,
                        "external": entry.get("external", False),
                        "message": f"state.json 记录 pid={pid}，但端口 {port} 实际被 pid={owner} 占用",
                    }
            return {"status": "running", "pid": pid, "external": entry.get("external", False), "message": None}
        with _state_lock:
            _state.pop(proj.id, None)
        _save_state()
        _processes.pop(proj.id, None)

    if getattr(proj, "port", None):
        pid = _find_port_owner(proj.port)
        if pid:
            try:
                ctime = psutil.Process(pid).create_time()
            except psutil.Error:
                ctime = None
            with _state_lock:
                _state[proj.id] = {"pid": pid, "create_time": ctime, "external": True}
            _save_state()
            return {"status": "running", "pid": pid, "external": True, "message": None}

    return {"status": "stopped", "pid": None, "external": False, "message": None}


def _rotate_if_needed(path: Path) -> None:
    try:
        if path.exists() and path.stat().st_size > MAX_LOG_BYTES:
            backup = path.with_suffix(path.suffix + ".1")
            if backup.exists():
                backup.unlink()
            path.rename(backup)
    except OSError as e:
        log.warning("日志滚动失败 %s: %s", path, e)


def _start_pipe_log_pump(
    project_id: str,
    proc: subprocess.Popen,
    log_path: Path,
    on_log: Optional[LogCallback],
    on_exit: Optional[ExitCallback],
) -> None:
    def _pump() -> None:
        _rotate_if_needed(log_path)
        try:
            with log_path.open("a", encoding="utf-8", errors="replace") as f:
                assert proc.stdout is not None
                for line in proc.stdout:
                    line = line.rstrip("\n")
                    f.write(line + "\n")
                    f.flush()
                    if on_log:
                        try:
                            on_log(project_id, line)
                        except Exception:
                            log.exception("on_log 回调异常 project=%s", project_id)
        except Exception:
            log.exception("日志读取线程异常 project=%s", project_id)
        finally:
            rc = proc.poll()
            with _state_lock:
                _state.pop(project_id, None)
            _save_state()
            _processes.pop(project_id, None)
            if on_exit:
                try:
                    on_exit(project_id, rc)
                except Exception:
                    log.exception("on_exit 回调异常 project=%s", project_id)

    threading.Thread(target=_pump, name=f"logpump-{project_id}", daemon=True).start()


class _AdoptedProcess:
    """Watch an agent-owned process after the managing agent restarts."""

    def __init__(self, pid: int, created: Optional[float]) -> None:
        self.pid = pid
        self.created = created
        self.process = psutil.Process(pid)

    def poll(self) -> Optional[int]:
        return None if _pid_alive(self.pid, self.created) else 0

    def wait(self) -> Optional[int]:
        try:
            return self.process.wait()
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            return None


def watch_direct_file(proj, on_log: Optional[LogCallback], on_exit: Optional[ExitCallback]) -> bool:
    """Resume observing a previously owned foreground process and its log."""
    if not getattr(proj, "direct_file_logging", False):
        return False
    log_path = LOG_DIR / f"{proj.id}.log"
    try:
        offset = log_path.stat().st_size
        with _state_lock:
            entry = _state.get(proj.id)
            if not entry or entry.get("external") or proj.id in _processes:
                return False
            pid = entry.get("pid")
            created = entry.get("create_time")
            if not pid or not _pid_alive(pid, created):
                return False
            process = _AdoptedProcess(pid, created)
            _processes[proj.id] = process
    except (OSError, psutil.Error):
        log.exception("failed to resume project log project=%s", proj.id)
        return False
    _start_file_log_pump(proj.id, process, log_path, offset, on_log, on_exit)
    return True


def _start_file_log_pump(
    project_id: str,
    proc: subprocess.Popen | _AdoptedProcess,
    log_path: Path,
    offset: int,
    on_log: Optional[LogCallback],
    on_exit: Optional[ExitCallback],
) -> None:
    def _pump() -> None:
        pending = ""
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")

        def publish(text: str, final: bool = False) -> None:
            nonlocal pending
            pending += text
            lines = pending.split("\n")
            pending = lines.pop()
            if final and pending:
                lines.append(pending)
                pending = ""
            for line in lines:
                if on_log:
                    try:
                        on_log(project_id, line.rstrip("\r"))
                    except Exception:
                        log.exception("on_log callback failed project=%s", project_id)

        try:
            with log_path.open("rb") as reader:
                reader.seek(offset)
                while True:
                    data = reader.read(65536)
                    if data:
                        publish(decoder.decode(data))
                        continue
                    if proc.poll() is not None:
                        publish(decoder.decode(b"", final=True), final=True)
                        break
                    time.sleep(0.1)
        except OSError:
            log.exception("log reader failed project=%s", project_id)
        # The log reader is a consumer only: failure to read must not imply that
        # the service has stopped, and the service never writes to a pipe.
        rc = proc.wait()
        with _state_lock:
            entry = _state.get(project_id)
            if entry and entry.get("pid") == proc.pid:
                _state.pop(project_id, None)
        _save_state()
        if _processes.get(project_id) is proc:
            _processes.pop(project_id, None)
        if on_exit:
            try:
                on_exit(project_id, rc)
            except Exception:
                log.exception("on_exit callback failed project=%s", project_id)

    threading.Thread(target=_pump, name=f"logpump-{project_id}", daemon=True).start()


def start(
    proj,
    on_log: Optional[LogCallback] = None,
    on_exit: Optional[ExitCallback] = None,
) -> dict:
    status = check_status(proj)
    if status["status"] == "running":
        # 已经在跑（本控制台启动的，或探测到的外部进程）：幂等返回，不重复拉起。
        return status

    log_path = LOG_DIR / f"{proj.id}.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)

    direct_file_logging = getattr(proj, "direct_file_logging", False)
    try:
        child_env = os.environ.copy()
        child_env.pop("PYTHONPATH", None)
        if direct_file_logging:
            _rotate_if_needed(log_path)
            with log_path.open("ab", buffering=0) as output:
                offset = output.tell()
                proc = subprocess.Popen(
                    proj.start, cwd=proj.cwd, shell=True, stdin=subprocess.DEVNULL,
                    stdout=output, stderr=subprocess.STDOUT, env=child_env,
                    creationflags=CREATIONFLAGS,
                )
        else:
            proc = subprocess.Popen(
                proj.start, cwd=proj.cwd, shell=True, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                encoding="utf-8", errors="replace", env=child_env,
                creationflags=CREATIONFLAGS,
            )
    except OSError as e:
        log.error("启动失败 project=%s: %s", proj.id, e)
        return {"status": "stopped", "pid": None, "external": False, "message": str(e)}

    try:
        create_time = psutil.Process(proc.pid).create_time()
    except psutil.Error:
        create_time = time.time()

    with _state_lock:
        _state[proj.id] = {"pid": proc.pid, "create_time": create_time, "external": False}
    _save_state()
    _processes[proj.id] = proc
    if direct_file_logging:
        _start_file_log_pump(proj.id, proc, log_path, offset, on_log, on_exit)
    else:
        _start_pipe_log_pump(proj.id, proc, log_path, on_log, on_exit)

    log.info("started project=%s pid=%s", proj.id, proc.pid)
    return {"status": "running", "pid": proc.pid, "external": False, "message": None}


def stop(proj) -> dict:
    status = check_status(proj)
    pid = status.get("pid")
    if not pid:
        return {"status": "stopped", "pid": None, "external": False, "message": None}

    stop_command = getattr(proj, "stop", None)
    kill_ancestor_rules = getattr(proj, "stop_kill_ancestors", None) or []
    log.info("stop project=%s pid=%s external=%s configured=%s", proj.id, pid, status.get("external"), bool(stop_command))
    if stop_command:
        # 配置的停止命令负责子进程本身；stop_kill_ancestors 配了规则的话，
        # 额外清理它上面那层 supervisor（比如 session-0 里的 PowerShell 循环，
        # 配置的停止脚本单独杀往往杀不干净它）。
        _kill_matching_ancestors(pid, kill_ancestor_rules)
        try:
            result = subprocess.run(
                stop_command,
                cwd=proj.cwd,
                shell=True,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
            )
        except Exception as e:
            log.error("configured stop command failed project=%s: %s", proj.id, e)
            return {
                "status": status["status"],
                "pid": pid,
                "external": status["external"],
                "message": str(e),
            }

        if result.returncode != 0:
            message = result.stdout.strip() or result.stderr.strip() or f"停止命令退出码 {result.returncode}"
            log.warning("configured stop command failed project=%s rc=%s: %s", proj.id, result.returncode, message)
            return {
                "status": status["status"],
                "pid": pid,
                "external": status["external"],
                "message": message,
            }

        # 给 Windows 端口释放和显存回收留一点时间，再确认按钮返回的确实是 stopped。
        for _ in range(10):
            time.sleep(0.5)
            _kill_matching_ancestors(pid, kill_ancestor_rules)
            after = check_status(proj)
            if after["status"] not in ("running", "conflict") and not _find_matching_ancestors(
                after.get("pid"), kill_ancestor_rules
            ):
                with _state_lock:
                    _state.pop(proj.id, None)
                _save_state()
                _processes.pop(proj.id, None)
                log.info("stopped project=%s via configured command", proj.id)
                return {"status": "stopped", "pid": None, "external": status["external"], "message": None}

        return {
            "status": "running",
            "pid": after.get("pid", pid),
            "external": after.get("external", status["external"]),
            "message": "停止命令已执行，但端口仍被占用",
        }

    try:
        result = subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
    except Exception as e:
        log.error("taskkill 执行失败 project=%s pid=%s: %s", proj.id, pid, e)
        return {
            "status": status["status"],
            "pid": pid,
            "external": status["external"],
            "message": str(e),
        }

    # 0 = 成功；128 = 目标进程本来就不存在（已经死了，视为达成目的）
    ok = result.returncode in (0, 128)
    if ok:
        with _state_lock:
            _state.pop(proj.id, None)
        _save_state()
        _processes.pop(proj.id, None)
        log.info("stopped project=%s pid=%s", proj.id, pid)
        return {"status": "stopped", "pid": None, "external": status["external"], "message": None}

    log.warning(
        "taskkill 未成功 project=%s pid=%s rc=%s stderr=%s",
        proj.id, pid, result.returncode, result.stderr,
    )
    return {
        "status": status["status"],
        "pid": pid,
        "external": status["external"],
        "message": (result.stdout.strip() or result.stderr.strip() or f"taskkill 退出码 {result.returncode}"),
    }


def tail_log(proj, n: int = 200) -> list[str]:
    log_path = LOG_DIR / f"{proj.id}.log"
    if not log_path.exists():
        return []
    try:
        with log_path.open("r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError as e:
        log.warning("日志读取失败 project=%s: %s", proj.id, e)
        return []
    return [l.rstrip("\n") for l in lines[-n:]]


LIST_TASKS_SCRIPT = AGENT_DIR / "list-tasks.ps1"


def list_scheduled_tasks() -> list[dict]:
    """跑 list-tasks.ps1，把 Windows 计划任务列表解析成 dict 列表。

    脚本本身已经处理了编码（[Console]::OutputEncoding=UTF8）和 JSON 形状
    （单元素/空数组不会被 ConvertTo-Json 坍缩掉），这里只管调用失败/超时/
    JSON 解析失败时不让整个 agent 炸掉——只读展示功能，缺一次数据不影响
    项目启停这条主线。
    """
    if not LIST_TASKS_SCRIPT.exists():
        return []
    try:
        result = subprocess.run(
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(LIST_TASKS_SCRIPT)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            creationflags=CREATIONFLAGS,
        )
    except (subprocess.TimeoutExpired, OSError) as e:
        log.warning("list-tasks.ps1 执行失败: %s", e)
        return []
    if result.returncode != 0:
        log.warning("list-tasks.ps1 退出码 %s: %s", result.returncode, result.stderr.strip())
        return []
    if result.stderr.strip():
        # 非零退出码之外，脚本自己也会把"单个任务查询失败但整体继续"的情况写
        # 到 stderr（见 list-tasks.ps1 的 catch 分支）——这里也要记下来，不然
        # 这类任务会无声无息从列表里消失，排查起来无从下手。
        log.warning("list-tasks.ps1 部分任务采集失败: %s", result.stderr.strip())
    try:
        parsed = json.loads(result.stdout)
    except ValueError:
        log.warning("list-tasks.ps1 输出不是合法 JSON: %s", result.stdout[:200])
        return []
    return parsed if isinstance(parsed, list) else []
