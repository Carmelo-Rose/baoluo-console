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
import uuid
from contextlib import contextmanager

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from .. import auth

def _configured_data_dir() -> Path:
    return Path(os.environ.get("BAOLUO_TEST_MODELS_DIR", r"D:\hyk_sort\dsh-lan\test-model-routing"))


DATA_DIR = _configured_data_dir()
SLOTS = ("conversation", "imageToPrompt", "videoToPrompt", "dewuJudge", "complianceVision", "productAngle")
# Removed platform. Kept so a route saved against it can still be read.
LEGACY_PLATFORM_CATALOG = [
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
LEGACY_MODELS = {entry["id"]: entry for entry in LEGACY_PLATFORM_CATALOG}
# Token Plan personal text models. Keep this list identical to PLAN_MODEL_CATALOG in the gateway.
PLAN_ENDPOINT = "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1"
OPENAI_ENDPOINT = "https://api.openai.com/v1"
OPENAI_MODEL_CATALOG = [
    {"id": "gpt-6-luna", "capabilities": ["text", "tools"]},
    {"id": "gpt-6.1-terra", "capabilities": ["text", "tools"]},
    {"id": "gpt-6.3-astra", "capabilities": ["text", "tools"]},
]
PLAN_MODEL_CATALOG = [
    {"id": "qwen4-max", "capabilities": ["text", "image", "tools"]},
    {"id": "qwen3.8-max", "capabilities": ["text", "image", "video", "tools"]},
    {"id": "qwen3.8-flash", "capabilities": ["text", "image", "video", "tools"]},
    {"id": "qwen3.7-plus", "capabilities": ["text", "image", "video", "tools"]},
    {"id": "qwen3.6-flash", "capabilities": ["text", "image", "video", "tools"]},
    {"id": "qwen3.7-max", "capabilities": ["text", "tools"]},
    {"id": "deepseek-v4.1-flash", "capabilities": ["text", "image", "tools"]},
    {"id": "deepseek-v4.1-flash-1017", "capabilities": ["text", "image", "tools"]},
    {"id": "deepseek-v4.1-flash-1214", "capabilities": ["text", "image", "tools"]},
    {"id": "deepseek-v4-pro", "capabilities": ["text", "tools"]},
    {"id": "deepseek-v4-pro-0813", "capabilities": ["text", "tools"]},
    {"id": "deepseek-v4-flash-0731", "capabilities": ["text", "tools"]},
    {"id": "glm-5.4", "capabilities": ["text", "image", "tools"]},
    {"id": "glm-5.3", "capabilities": ["text", "tools"]},
    {"id": "glm-5.2", "capabilities": ["text", "tools"]},
]
DEFAULT_PROVIDER = "qianwen-plan"
PROVIDERS = {
    "qianwen-plan": {"label": "千问 Plan", "endpoint": PLAN_ENDPOINT, "catalog": PLAN_MODEL_CATALOG,
                     "models": {entry["id"]: entry for entry in PLAN_MODEL_CATALOG},
                     "key_file": ".qianwen-plan-api-key"},
    "openai": {"label": "OpenAI 托管池", "endpoint": OPENAI_ENDPOINT, "catalog": OPENAI_MODEL_CATALOG,
               "models": {entry["id"]: entry for entry in OPENAI_MODEL_CATALOG},
               "key_file": ".openai-managed-api-key"},
}
POLICY_FILE = "model-routing.json"
KEY_FILE = PROVIDERS[DEFAULT_PROVIDER]["key_file"]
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


def _models_of(provider):
    if provider in PROVIDERS:
        return PROVIDERS[provider]["models"]
    # Historical platform routes stay readable. New writes reject this provider.
    if provider == "qianwen":
        return LEGACY_MODELS
    return None


def _valid_model(slot, model, provider=DEFAULT_PROVIDER):
    models = _models_of(provider)
    if models is None:
        return False
    if slot not in SLOTS or (model is not None and (not isinstance(model, str) or model not in models)):
        return False
    required = "video" if slot == "videoToPrompt" else "tools" if slot == "conversation" else "image"
    return model is None or required in models[model]["capabilities"]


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
    if (not isinstance(policy, dict) or set(policy) != {"version", "routes"}
            or type(policy["version"]) is not int or policy["version"] != 1):
        raise StorageError()
    routes = policy["routes"]
    if not isinstance(routes, dict) or set(routes) != set(SLOTS):
        raise StorageError()
    for slot, selection in routes.items():
        if selection is None:
            continue
        if (not isinstance(selection, dict) or set(selection) != {"provider", "model"}
                or not isinstance(selection["provider"], str) or not isinstance(selection["model"], str)
                or not _valid_model(slot, selection["model"], selection["provider"])):
            raise StorageError()
    keys = {}
    identities = []
    for provider_id, provider in PROVIDERS.items():
        key, key_info = _read(provider["key_file"], 16384)
        if key is not None and not _key_valid(key.decode("utf-8")):
            raise StorageError()
        keys[provider_id] = key is not None
        identities.append(None if key_info is None else [key_info.st_ino, key_info.st_mtime_ns, key_info.st_ctime_ns])
    revision, _ = _read(REVISION_FILE, 33)
    if revision is not None and re.fullmatch(rb"[0-9a-f]{32}\n?", revision) is None:
        raise StorageError()
    # No credential bytes or credential digest ever enter a public ETag.
    key_identity = identities[0] if all(item is None for item in identities[1:]) else identities
    material = json.dumps([policy, (revision or b"").decode("ascii"), key_identity],
                          sort_keys=True, separators=(",", ":")).encode()
    etag = '"test-models-' + hashlib.sha256(material).hexdigest() + '"'
    # Top-level endpoint/models/credentialConfigured keep older Plan clients working.
    payload = {"endpoint": PLAN_ENDPOINT, "models": PLAN_MODEL_CATALOG, "routes": routes,
               "credentialConfigured": keys[DEFAULT_PROVIDER],
               "providers": [{"id": provider_id, "label": provider["label"], "endpoint": provider["endpoint"],
                              "models": provider["catalog"], "credentialConfigured": keys[provider_id]}
                             for provider_id, provider in PROVIDERS.items()]}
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
                slot, model, provider = body["slot"], body["model"], body.get("provider", DEFAULT_PROVIDER)
                configured = {entry["id"]: entry["credentialConfigured"] for entry in payload["providers"]}
                if model is not None and not configured[provider]:
                    raise HTTPException(409, f"Configure the test {PROVIDERS[provider]['label']} API key first")
                policy["routes"][slot] = None if model is None else {"provider": provider, "model": model}
            # Advance first: even after a partial I/O failure, retries must reload.
            _atomic(REVISION_FILE, (uuid.uuid4().hex + "\n").encode())
            _atomic(POLICY_FILE, (json.dumps(policy, separators=(",", ":")) + "\n").encode())
            _atomic(MARKER_FILE, b"1\n")
            if kind == "credential":
                _atomic(PROVIDERS[body.get("provider", DEFAULT_PROVIDER)]["key_file"], body["apiKey"].strip().encode("utf-8"))
            _, payload, etag = _state()
            return _response(payload, etag)
    except (OSError, ValueError, UnicodeError, RecursionError, StorageError):
        raise HTTPException(503, "Test model settings storage is unavailable or invalid") from None


async def _body(request, keys, optional=()):
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > 20000:
            raise HTTPException(413, "Request body is too large")
    try:
        value = json.loads(data, object_pairs_hook=_unique_object)
    except (ValueError, UnicodeError, RecursionError):
        raise HTTPException(422, "Invalid request body") from None
    if (not isinstance(value, dict) or not set(keys) <= set(value)
            or not set(value) <= set(keys) | set(optional)):
        raise HTTPException(422, "Invalid request body")
    return value


def _provider_of(body):
    provider = body.setdefault("provider", DEFAULT_PROVIDER)
    if not isinstance(provider, str) or provider not in PROVIDERS:
        raise HTTPException(422, "Unknown model provider")
    return provider


@router.get("")
async def get_models():
    return await run_in_threadpool(_operate)


@router.put("/route")
async def set_route(request: Request):
    body = await _body(request, ("slot", "model"), ("provider",))
    provider = _provider_of(body)
    if not isinstance(body["slot"], str) or not _valid_model(body["slot"], body["model"], provider):
        raise HTTPException(422, "Unknown slot, model, or unsupported model capability")
    return await run_in_threadpool(_operate, request.headers.get("if-match"), ("route", body))


@router.put("/credential")
async def set_credential(request: Request):
    body = await _body(request, ("apiKey",), ("provider",))
    _provider_of(body)
    if not _key_valid(body["apiKey"]):
        raise HTTPException(422, "Invalid API key")
    return await run_in_threadpool(_operate, request.headers.get("if-match"), ("credential", body))
