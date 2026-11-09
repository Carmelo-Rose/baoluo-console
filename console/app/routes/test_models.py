"""Isolated model routing for the tenant-free test Gateway.

The caller must provision DATA_DIR and its ACL. Never fall back to production.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import threading
import time
import urllib.error
import urllib.request
import uuid
from contextlib import contextmanager

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from .. import auth

def _configured_data_dir() -> Path:
    return Path(os.environ.get("BAOLUO_TEST_MODELS_DIR", r"D:\hyk_sort\dsh-lan\test-model-routing"))


DATA_DIR = _configured_data_dir()
ENDPOINT = "https://maas.qianwenaiapi.com/compatible-mode/v1"
SLOTS = ("conversation", "imageToPrompt", "videoToPrompt", "dewuJudge", "complianceVision", "productAngle")
MODEL_CATALOG = [
    {"id": "qwen3.8-max", "capabilities": ["text", "image", "video", "tools"]},
    {"id": "qwen3.8-2.4t-a95b", "capabilities": ["text", "tools"]},
    {"id": "qwen3.8-omni-flash", "capabilities": ["text", "image", "video", "audio", "tools"]},
    {"id": "qwen3.8-max-0902", "capabilities": ["text", "image", "video", "tools"]},
    {"id": "qwen3.8-flash", "capabilities": ["text", "image", "video", "tools"]},
    {"id": "qwen3.8-27b", "capabilities": ["text", "image", "tools"]},
    {"id": "deepseek-v4-pro-0813", "capabilities": ["text", "tools"]},
    {"id": "deepseek-v4-flash-0731", "capabilities": ["text", "tools"]},
    {"id": "deepseek-v4.1-flash", "capabilities": ["text", "image", "tools"]},
    {"id": "kimi-k3", "capabilities": ["text", "tools"]},
]
MODELS = {entry["id"]: entry for entry in MODEL_CATALOG}
_MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,119}")
POLICY_FILE = "model-routing.json"
KEY_FILE = ".qianwen-api-key"
MARKER_FILE = ".model-routing-initialized"
REVISION_FILE = ".test-models-revision"
LOCK_FILE = ".test-models.lock"
_LOCK = threading.Lock()
router = APIRouter(prefix="/api/test-models", dependencies=[Depends(auth.require_session)])


class StorageError(Exception):
    pass


def _regular(info):
    return (stat.S_ISREG(info.st_mode)
            and not (getattr(info, "st_file_attributes", 0) & 0x400)
            and getattr(info, "st_nlink", 1) == 1)


def _directory():
    if not DATA_DIR.is_absolute():
        raise StorageError()
    # Reject junctions/reparse points throughout the fixed absolute path.
    for path in (DATA_DIR, *DATA_DIR.parents):
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise StorageError()


def _read(name, limit):
    path = DATA_DIR / name
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None, None
    if not _regular(info) or info.st_size > limit:
        raise StorageError()
    with path.open("rb") as handle:
        actual = os.fstat(handle.fileno())
        if not _regular(actual) or (info.st_ino, info.st_dev) != (actual.st_ino, actual.st_dev):
            raise StorageError()
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise StorageError()
    return data, actual


@contextmanager
def _locked():
    # Windows also needs a thread lock to serialize requests within one process.
    if not _LOCK.acquire(timeout=5):
        raise StorageError()
    handle = None
    acquired = False
    try:
        _directory()
        path = DATA_DIR / LOCK_FILE
        try:
            info = path.lstat()
            if not _regular(info) or info.st_size > 1:
                raise StorageError()
        except FileNotFoundError:
            pass
        handle = os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT, 0o600), "r+b")
        if not _regular(os.fstat(handle.fileno())):
            raise StorageError()
        if os.fstat(handle.fileno()).st_size == 0:
            handle.write(b"\0")
            handle.flush()
        deadline = time.monotonic() + 5
        while True:
            try:
                handle.seek(0)
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise StorageError() from None
                time.sleep(0.02)
        yield
    finally:
        if handle is not None:
            try:
                if acquired:
                    handle.seek(0)
                    if os.name == "nt":
                        import msvcrt
                        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        import fcntl
                        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            finally:
                handle.close()
        _LOCK.release()


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError()
        result[key] = value
    return result


def _endpoint_ok(value):
    if not isinstance(value, str) or not value or len(value) > 300 or any(char in value for char in "\r\n\0 "):
        return False
    from urllib.parse import urlparse
    parsed = urlparse(value)
    if parsed.username or parsed.password or parsed.query or parsed.fragment or not parsed.hostname:
        return False
    if parsed.scheme == "https":
        return True
    return parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}


def _model_ids(value):
    if (not isinstance(value, list) or not value or len(value) > 80 or len(set(value)) != len(value)
            or any(not isinstance(item, str) or _MODEL_ID.fullmatch(item) is None for item in value)):
        return None
    return value


def _valid_model(slot, model, ids):
    return slot in SLOTS and (model is None or (isinstance(model, str) and model in ids))


def _key_valid(value):
    return (isinstance(value, str) and bool(value.strip()) and len(value) <= 4096
            and "\r" not in value and "\n" not in value and "\0" not in value
            and not any(0xD800 <= ord(char) <= 0xDFFF for char in value))


def _state():
    marker, _ = _read(MARKER_FILE, 2)
    if marker not in (None, b"1", b"1\n"):
        raise StorageError()
    data, _ = _read(POLICY_FILE, 16384)
    if data is None:
        if marker is not None:
            raise StorageError()
        policy = {"version": 1, "routes": dict.fromkeys(SLOTS)}
    else:
        policy = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_object)
    if (not isinstance(policy, dict) or not {"version", "routes"} <= set(policy) <= {"version", "routes", "endpoint", "models"}
            or type(policy["version"]) is not int or policy["version"] != 1):
        raise StorageError()
    endpoint = policy["endpoint"] if "endpoint" in policy else ENDPOINT
    if not _endpoint_ok(endpoint):
        raise StorageError()
    ids = _model_ids(policy["models"]) if "models" in policy else [entry["id"] for entry in MODEL_CATALOG]
    if ids is None:
        raise StorageError()
    routes = policy["routes"]
    if not isinstance(routes, dict) or set(routes) != set(SLOTS):
        raise StorageError()
    for slot, selection in routes.items():
        if selection is None:
            continue
        if (not isinstance(selection, dict) or set(selection) != {"provider", "model"}
                or selection["provider"] != "qianwen" or not isinstance(selection["model"], str)
                or not _valid_model(slot, selection["model"], ids)):
            raise StorageError()
    key, key_info = _read(KEY_FILE, 16384)
    if key is not None and not _key_valid(key.decode("utf-8")):
        raise StorageError()
    revision, _ = _read(REVISION_FILE, 33)
    if revision is not None and re.fullmatch(rb"[0-9a-f]{32}\n?", revision) is None:
        raise StorageError()
    # No credential bytes or credential digest ever enter a public ETag.
    key_identity = None if key_info is None else [key_info.st_ino, key_info.st_mtime_ns, key_info.st_ctime_ns]
    material = json.dumps([policy, (revision or b"").decode("ascii"), key_identity],
                          sort_keys=True, separators=(",", ":")).encode()
    etag = '"test-models-' + hashlib.sha256(material).hexdigest() + '"'
    payload = {"endpoint": endpoint, "models": [
        {"id": model_id, "capabilities": MODELS[model_id]["capabilities"] if model_id in MODELS else []}
        for model_id in ids], "routes": routes, "credentialConfigured": key is not None}
    return policy, payload, etag


def _atomic(name, data):
    path = DATA_DIR / name
    if path.exists() and not _regular(path.lstat()):
        raise StorageError()
    temporary = DATA_DIR / ("." + name + "." + uuid.uuid4().hex + ".tmp")
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def _response(payload, etag):
    return JSONResponse(payload, headers={"ETag": etag, "Cache-Control": "no-store"})


def _operate(if_match=None, change=None):
    try:
        with _locked():
            policy, payload, etag = _state()
            if change is None:
                return _response(payload, etag)
            if if_match is None:
                raise HTTPException(428, "If-Match is required")
            if if_match != etag:
                raise HTTPException(412, "Test model settings changed; reload before saving",
                                    headers={"ETag": etag})
            kind, body = change
            if kind == "route":
                slot, model = body["slot"], body["model"]
                ids = [item["id"] for item in payload["models"]]
                if not _valid_model(slot, model, ids):
                    raise HTTPException(422, "Unknown slot or model")
                if model is not None and not payload["credentialConfigured"]:
                    raise HTTPException(409, "Configure the test Qianwen API key first")
                policy["routes"][slot] = None if model is None else {"provider": "qianwen", "model": model}
            elif kind == "endpoint":
                policy["endpoint"] = body["endpoint"]
            elif kind == "catalog":
                if any(selection is not None and selection["model"] not in body["models"]
                       for selection in policy["routes"].values()):
                    raise HTTPException(409, "模型仍被槽位使用")
                policy["models"] = body["models"]
            # Advance first: even after a partial I/O failure, retries must reload.
            _atomic(REVISION_FILE, (uuid.uuid4().hex + "\n").encode())
            _atomic(POLICY_FILE, (json.dumps(policy, separators=(",", ":")) + "\n").encode())
            _atomic(MARKER_FILE, b"1\n")
            if kind == "credential":
                _atomic(KEY_FILE, body["apiKey"].strip().encode("utf-8"))
            _, payload, etag = _state()
            return _response(payload, etag)
    except (OSError, ValueError, UnicodeError, RecursionError, StorageError):
        raise HTTPException(503, "Test model settings storage is unavailable or invalid") from None


async def _body(request, keys):
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > 20000:
            raise HTTPException(413, "Request body is too large")
    try:
        value = json.loads(data, object_pairs_hook=_unique_object)
    except (ValueError, UnicodeError, RecursionError):
        raise HTTPException(422, "Invalid request body") from None
    if not isinstance(value, dict) or set(value) != set(keys):
        raise HTTPException(422, "Invalid request body")
    return value


@router.get("")
async def get_models():
    return await run_in_threadpool(_operate)


@router.put("/route")
async def set_route(request: Request):
    body = await _body(request, ("slot", "model"))
    if not isinstance(body["slot"], str) or not (body["model"] is None or isinstance(body["model"], str)):
        raise HTTPException(422, "Unknown slot or model")
    return await run_in_threadpool(_operate, request.headers.get("if-match"), ("route", body))


@router.put("/endpoint")
async def set_endpoint(request: Request):
    body = await _body(request, ("endpoint",))
    if not _endpoint_ok(body["endpoint"]):
        raise HTTPException(422, "请输入有效的 API 地址")
    return await run_in_threadpool(_operate, request.headers.get("if-match"), ("endpoint", body))


@router.put("/catalog")
async def set_catalog(request: Request):
    body = await _body(request, ("models",))
    if _model_ids(body["models"]) is None:
        raise HTTPException(422, "请填写有效的模型 ID")
    return await run_in_threadpool(_operate, request.headers.get("if-match"), ("catalog", body))


def _discover(if_match):
    with _locked():
        _policy, payload, etag = _state()
        if if_match is None:
            raise HTTPException(428, "If-Match is required")
        if if_match != etag:
            raise HTTPException(412, "Test model settings changed; reload before saving", headers={"ETag": etag})
        if not payload["credentialConfigured"]:
            raise HTTPException(409, "Configure the test Qianwen API key first")
        key = (DATA_DIR / KEY_FILE).read_text(encoding="utf-8").strip()
        endpoint = payload["endpoint"]
    request = urllib.request.Request(endpoint.rstrip("/") + "/models", headers={"Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            raw = response.read(1_000_001)
    except (OSError, urllib.error.URLError):
        raise HTTPException(502, "无法读取模型列表，请核对地址和密钥") from None
    if len(raw) > 1_000_000:
        raise HTTPException(502, "无法读取模型列表，请核对地址和密钥")
    try:
        data = json.loads(raw).get("data")
    except (ValueError, AttributeError):
        raise HTTPException(502, "无法读取模型列表，请核对地址和密钥") from None
    if not isinstance(data, list):
        raise HTTPException(502, "无法读取模型列表，请核对地址和密钥")
    ids = []
    for item in data:
        model_id = item.get("id") if isinstance(item, dict) else None
        if isinstance(model_id, str) and _MODEL_ID.fullmatch(model_id) and model_id not in ids:
            ids.append(model_id)
        if len(ids) == 80:
            break
    if not ids:
        raise HTTPException(502, "无法读取模型列表，请核对地址和密钥")
    return _response({"models": ids}, etag)


@router.post("/discover")
async def discover_models(request: Request):
    await _body(request, ())
    return await run_in_threadpool(_discover, request.headers.get("if-match"))


@router.put("/credential")
async def set_credential(request: Request):
    body = await _body(request, ("apiKey",))
    if not _key_valid(body["apiKey"]):
        raise HTTPException(422, "Invalid API key")
    return await run_in_threadpool(_operate, request.headers.get("if-match"), ("credential", body))
