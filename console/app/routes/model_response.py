"""Normalize non-JSON responses from the BC model-management upstream."""
from __future__ import annotations

import json
from typing import Mapping


def normalize_model_response(
    path: str,
    status_code: int,
    content_type: str | None,
    content: bytes,
    headers: Mapping[str, str],
) -> tuple[int, bytes, dict[str, str]]:
    """Keep JSON API errors readable and never pass an upstream HTML page to the UI."""
    model_api = path.split("/", 1)[0] == "models"
    if not model_api or "json" in (content_type or "").lower():
        return status_code, content, dict(headers)

    detail = (
        "Gateway 管理上游返回了非 JSON 响应，请检查 Gateway 管理服务配置。"
        if path in {"models/selection", "models/usage", "models/usage/refresh", "models/credit-rates"}
        else "模型管理上游返回了非 JSON 响应，请检查 BC 当前进程加载的模型控制服务配置。"
    )
    body = json.dumps({"detail": detail}, ensure_ascii=False).encode("utf-8")
    return 502, body, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
    }
