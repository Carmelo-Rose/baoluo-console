"""Server-side bridge to the loopback Gateway management API."""
import hashlib
import hmac
import json
import secrets
import time
from pathlib import Path
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from .. import auth, authdb
from ..config import get_config
from ..hub import hub
from ..registry import get_registry
from .model_response import normalize_model_response

router = APIRouter(prefix="/api/baoluo")

_GATEWAY_ADMIN_PATH = "/internal/admin/v1"


def _signed_headers(key: str, method: str, uri: str, actor: str, body: bytes, revision: str = "") -> dict[str, str]:
    """Headers the Gateway management API requires: service credential plus a signature over the request."""
    timestamp = str(int(time.time() * 1000))
    nonce = secrets.token_hex(16)
    signed = "\n".join((method, uri, actor, timestamp, nonce, hashlib.sha256(body).hexdigest(), revision))
    return {"authorization": "Bearer " + key, "x-baoluo-actor": actor,
            "x-baoluo-timestamp": timestamp, "x-baoluo-nonce": nonce,
            "x-baoluo-signature": hmac.new(key.encode(), signed.encode(), hashlib.sha256).hexdigest(),
            "content-type": "application/json", "if-match": revision}


async def announce_gateway_restart(actor: str) -> int:
    """Best effort: have the Gateway close every open browser socket with 1012 "Service Restart".

    Called just before the Console stops or restarts the Gateway process, so each browser shows
    "system updating" and reconnects instead of reading the drop as a fault. A failure here must never
    block the restart the operator asked for.
    :returns: how many browser sockets were told; 0 when nothing was announced.
    """
    cfg = get_config().baoluo
    parsed = urlparse(cfg.admin_url)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.path != _GATEWAY_ADMIN_PATH:
        return 0
    try:
        key = Path(cfg.credential_file).read_text(encoding="utf-8").strip()
        if len(key) < 32:
            return 0
        uri = _GATEWAY_ADMIN_PATH + "/announce-restart"
        headers = _signed_headers(key, "POST", uri, actor, b"")
        async with httpx.AsyncClient(timeout=httpx.Timeout(3.0), trust_env=False) as client:
            response = await client.post(f"http://127.0.0.1:{parsed.port or 80}" + uri, content=b"", headers=headers)
        if response.status_code != 200:
            return 0
        announced = response.json().get("announced")
        return announced if isinstance(announced, int) and announced > 0 else 0
    except (OSError, ValueError, httpx.HTTPError):
        return 0


@router.get("/connection")
async def connection(actor: str = Depends(auth.require_session)):
    cfg = get_config().baoluo
    project = get_registry().project(cfg.gateway_project_id)
    state = hub.project_state.get(cfg.gateway_project_id, {})
    return {"project_id": cfg.gateway_project_id, "configured": project is not None,
            "host_online": bool(project and hub.is_online(project.host)), "service": state}


@router.api_route("/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
async def bridge(path: str, request: Request, actor: str = Depends(auth.require_session)):
    cfg = get_config().baoluo
    # Per-tenant picker permissions belong to the Gateway state file, not the
    # optional standalone model-draft service.
    gateway_owned_model_paths = {"models/selection", "models/usage", "models/usage/refresh", "models/credit-rates"}
    upstream_url = cfg.model_admin_url if path.split("/")[0] == "models" and path not in gateway_owned_model_paths and cfg.model_admin_url else cfg.admin_url
    parsed = urlparse(upstream_url)
    if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or parsed.path != "/internal/admin/v1":
        raise HTTPException(503, "Gateway 管理接口配置错误")
    recovery_route = (path in {"luopan/holds", "luopan/stops"} and request.method == "GET") or (path in {"luopan/holds/recover", "luopan/stops/recover"} and request.method == "POST")
    storage_route = {"storage": "GET", "storage/actions": "POST"}.get(path) == request.method
    if storage_route and request.url.query:
        raise HTTPException(404, "未知存储操作")
    if any(part in (".", "..", "") for part in path.split("/")) or (not storage_route and not recovery_route and path.split("/")[0] not in {
        "roles", "users", "settings", "status", "audit", "logs", "restart", "login-links", "product-template-usage", "feedback", "product-template-names", "models"}):
        raise HTTPException(404, "未知管理操作")
    if path.split("/")[0] == "feedback":
        feedback_routes = {"feedback": "GET", "feedback/item": "GET", "feedback/export": "GET", "feedback/triage": "PUT"}
        if feedback_routes.get(path) != request.method:
            raise HTTPException(404, "未知反馈操作")
    chunks = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > 256 * 1024:
            raise HTTPException(413, "请求过大")
        chunks.append(chunk)
    body = b"".join(chunks)
    if storage_route and request.method == "POST":
        try:
            action = json.loads(body)
            if not isinstance(action, dict):
                raise ValueError
            action["actor"] = actor
            body = json.dumps(action, separators=(",", ":"), allow_nan=False).encode("utf-8")
        except (ValueError, RecursionError):
            raise HTTPException(400, "存储操作需要 JSON 对象")
        if len(body) > 256 * 1024:
            raise HTTPException(413, "请求过大")
    try:
        key = Path(cfg.credential_file).read_text(encoding="utf-8").strip()
        if len(key) < 32:
            raise ValueError("invalid credential")
    except (OSError, ValueError):
        raise HTTPException(503, "Gateway 管理凭据未配置")
    # Browser headers cannot supply the actor, credential, signature, or upstream URL.
    uri = parsed.path + "/" + httpx.URL(path).raw_path.decode("ascii")
    if request.url.query:
        uri += "?" + request.url.query
    headers = _signed_headers(key, request.method, uri, actor, body, request.headers.get("if-match", ""))
    client = httpx.AsyncClient(timeout=httpx.Timeout(cfg.timeout_seconds, read=None if path.startswith("logs/") else cfg.timeout_seconds), trust_env=False)
    try:
        upstream = await client.send(client.build_request(request.method, f"http://127.0.0.1:{parsed.port or 80}" + uri, content=body, headers=headers), stream=True)
    except httpx.HTTPError:
        await client.aclose()
        raise HTTPException(503, "Baoluo 网关不可用，请在项目页查看日志或启动服务")
    if upstream.status_code == 401:
        await upstream.aclose()
        await client.aclose()
        raise HTTPException(502, "Gateway 管理凭据或签名校验失败")
    outgoing = {key: value for key, value in upstream.headers.items() if key in ("content-type", "etag", "cache-control")}
    if path.startswith("logs/") and upstream.status_code == 200:
        sid = request.cookies.get(auth.SESSION_COOKIE_NAME, "")
        async def stream():
            try:
                async for data in upstream.aiter_bytes():
                    if authdb.get_session_username(sid) != actor:
                        break
                    yield data
            except httpx.HTTPError:
                yield b"event: error\ndata: Gateway log connection interrupted\n\n"
            finally:
                await upstream.aclose()
                await client.aclose()
        return StreamingResponse(stream(), status_code=200, headers=outgoing)
    content_type = upstream.headers.get("content-type") or ""
    try:
        content = await upstream.aread()
    finally:
        await upstream.aclose()
        await client.aclose()
    status, content, response_headers = normalize_model_response(path, upstream.status_code, content_type, content, outgoing)
    return Response(content, status_code=status, headers=response_headers)
