"""控制面入口：挂路由、挂静态前端。"""
from __future__ import annotations

import asyncio
import atexit
import logging
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .config import get_config
from .release_identity import console_digest
from .hub import hub
from . import proxy_health
from .registry import get_registry, registry_mtime, reload_registry
from .routes.api import router as api_router
from .routes.auth_routes import router as auth_router
from .routes.announcement_routes import router as announcement_router
from .routes.baoluo_routes import router as baoluo_router
from .routes.test_models import router as test_models_router
from .routes.admin_routes import router as admin_router
from .routes.usage_routes import router as usage_router
from .routes.experience_routes import router as experience_router
from .usage import scanner as usage_scanner
from .usage_analytics import service as usage_analytics_service
from .routes.grsai_routes import router as grsai_router
from .grsai import service as grsai_service
from .routes.ws import router as ws_router

cfg = get_config()
if not logging.getLogger().handlers:
    file_handler = logging.FileHandler(cfg.logging.file, encoding="utf-8")
    logging.basicConfig(
        level=getattr(logging, cfg.logging.level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        handlers=[logging.StreamHandler(), file_handler],
    )
    # Close before temporary configuration directories are removed at exit on Windows.
    atexit.register(file_handler.close)
log = logging.getLogger("console.main")

# registry.py 导入时已经 eager-parse 过一次（解析失败这里就不会执行到），
# 这行只是把结果记进日志。
_reg = get_registry()
log.info("加载 projects.yaml：%d 个 host，%d 个项目", len(_reg.hosts), len(_reg.projects))

REGISTRY_WATCH_INTERVAL = 5.0


async def _watch_registry_mtime() -> None:
    """轮询 projects.yaml 的 mtime，变了就热重载并给所有在线 agent 重推定义。

    只看这一个文件：config.yaml 一年改一次，重启一次无所谓；projects.yaml
    一周改一次，值得不重启就生效。
    """
    last_seen = registry_mtime()
    while True:
        await asyncio.sleep(REGISTRY_WATCH_INTERVAL)
        try:
            mtime = registry_mtime()
        except OSError as e:
            log.warning("读取 projects.yaml mtime 失败: %s", e)
            continue
        if mtime == last_seen:
            continue
        last_seen = mtime
        try:
            reg = reload_registry()
        except Exception as e:
            log.error("projects.yaml 自动热重载失败，继续使用旧配置: %s", e)
            continue
        log.info("projects.yaml 自动热重载成功：%d 个 host，%d 个项目", len(reg.hosts), len(reg.projects))
        for host_id in list(hub.agents.keys()):
            await hub.push_defs(host_id)


@asynccontextmanager
async def lifespan(app: FastAPI):
    reap_task = asyncio.create_task(hub.reap_stale_agents())
    watch_task = asyncio.create_task(_watch_registry_mtime())
    usage_task = asyncio.create_task(usage_scanner.loop())
    analytics_task = asyncio.create_task(usage_analytics_service.loop())
    grsai_task = asyncio.create_task(grsai_service.loop())
    checks_task = asyncio.create_task(proxy_health.run_checks_loop())
    egress_task = asyncio.create_task(proxy_health.run_egress_loop())
    try:
        yield
    finally:
        for task in (reap_task, watch_task, usage_task, analytics_task, grsai_task, checks_task, egress_task):
            task.cancel()
        for task in (reap_task, watch_task, usage_task, analytics_task, grsai_task, checks_task, egress_task):
            try:
                await task
            except asyncio.CancelledError:
                pass


app = FastAPI(title="Baoluo 管理台", lifespan=lifespan)
app.include_router(auth_router)
app.include_router(announcement_router)
app.include_router(api_router)
app.include_router(baoluo_router)
app.include_router(test_models_router)
app.include_router(admin_router)
app.include_router(usage_router)
app.include_router(experience_router)
app.include_router(grsai_router)
app.include_router(ws_router)


@app.middleware("http")
async def require_write_origin(request, call_next):
    if request.url.path.startswith("/api/") and request.method not in ("GET", "HEAD", "OPTIONS"):
        expected = cfg.auth.public_origin or str(request.base_url).rstrip("/")
        if request.headers.get("origin") != expected or request.headers.get("sec-fetch-site") == "cross-site":
            from fastapi.responses import JSONResponse
            return JSONResponse({"detail": "跨站或缺少来源的写请求已拒绝"}, status_code=403)
    return await call_next(request)

WEB_DIR = Path(__file__).resolve().parent.parent / "web"
# Freeze at import. A checkout change alone cannot refresh a running Python process.
CONSOLE_BUILD = console_digest(Path(__file__).resolve().parent)


class NoCacheStaticFiles(StaticFiles):
    """web/ 没有构建步骤、文件名不带 hash，浏览器缓存旧版 .js 会让 git pull
    之后的改动不生效。no-cache（不是 no-store）配合 Starlette 内置的
    ETag/If-None-Match 校验：浏览器每次都会带着 If-None-Match 问一句"还是这
    个版本吗"，没变就 304 用本地缓存，变了才重新下载——不用额外的 boot-stamp
    查询参数或者模板化 index.html。
    """

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


@app.get("/")
def index() -> FileResponse:
    return FileResponse(WEB_DIR / "index.html", headers={
        "Cache-Control": "no-cache", "X-Console-Build": CONSOLE_BUILD,
    })


@app.get("/vue")
def vue_fallback() -> FileResponse:
    """旧版 Vue 管理台替补入口。默认首页仍是 React。"""
    return FileResponse(WEB_DIR / "arco" / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/health")
def health() -> dict:
    return {"ok": True}


app.mount("/static", NoCacheStaticFiles(directory=str(WEB_DIR)), name="static")
