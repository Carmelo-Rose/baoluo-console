"""grsai 模型静态目录：分类、计费方式与参考单价。

来源 https://grsai.ai/zh/models（2026-11 抓取）。单价是站点显示的人民币参考价
按官方汇率 ¥1 = 20,000 积分折算的积分值，仅供展示参考；实际消费额始终以采集到的
consumedCredits 为准。视频按秒计费存的是基础分辨率档（wan-3.0/minimax-h3 为 480p，
agnes-video-2.5 为 2k）。文本模型按 token 计费，单价随输入/输出浮动，这里不存。
新模型出现时在此补充；未知 id 由 model_info 回落到「其他」，不影响统计正确性。
"""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ModelInfo:
    name: str
    category: str  # image | video | text | other
    billing: str = ""  # per-request | per-second | by-token
    unit_credits: float | None = None  # 参考价：按次/按秒基础档的积分单价
    maintenance: bool = False


CATEGORY_LABELS = {"image": "图片", "video": "视频", "text": "文本", "other": "其他"}
BILLING_LABELS = {"per-request": "按次", "per-second": "按秒", "by-token": "按Token"}

# id → (category, billing, 参考积分单价, 维护中)
_RAW: dict[str, tuple[str, str, float | None, bool]] = {
    # 视频（按秒，基础档）
    "wan-3.0": ("video", "per-second", 3300, False),
    "minimax-h3": ("video", "per-second", 1000, False),
    "agnes-video-2.5": ("video", "per-second", 4600, False),
    # 图片（按次）
    "gpt-image-2.6": ("image", "per-request", 600, False),
    "gpt-image-2.6-sunburst": ("image", "per-request", 2400, False),
    "gpt-image-2.6-flare": ("image", "per-request", 2000, False),
    "gpt-image-2.5": ("image", "per-request", 600, False),
    "gpt-image-2.5-sunburst": ("image", "per-request", 2400, False),
    "gpt-image-2.5-flare": ("image", "per-request", 2000, False),
    "gpt-image-2-vip": ("image", "per-request", 2000, False),
    "gpt-image-2": ("image", "per-request", 600, False),
    "nano-banana-3": ("image", "per-request", 1400, False),
    "nano-banana-2.1": ("image", "per-request", 1200, False),
    "nano-banana-2": ("image", "per-request", None, False),
    "nano-banana-pro": ("image", "per-request", None, False),
    "nano-banana-pro-vip": ("image", "per-request", None, False),
    "nano-banana-2-cl": ("image", "per-request", None, False),
    "nano-banana-pro-cl": ("image", "per-request", None, False),
    "nano-banana-2-2k-cl": ("image", "per-request", None, False),
    "nano-banana-2-4k-cl": ("image", "per-request", None, False),
    "nano-banana-pro-4k-vip": ("image", "per-request", None, False),
    "nano-banana-2-lite": ("image", "per-request", None, True),
    "nano-banana-fast": ("image", "per-request", None, True),
    # 文本（按 token）
    "gpt-6.1-terra": ("text", "by-token", None, False),
    "gpt-6.1-sol": ("text", "by-token", None, False),
    "gpt-5.6-sol": ("text", "by-token", None, False),
    "gpt-5.6-terra": ("text", "by-token", None, False),
    "gpt-6-astra": ("text", "by-token", None, False),
    "gemini-3.8-flash": ("text", "by-token", None, False),
    "gemini-3.7-flash": ("text", "by-token", None, True),
    "gemini-3.5-flash": ("text", "by-token", None, True),
    "gemini-3.5-flash-lite": ("text", "by-token", None, True),
    "gemini-3.1-pro": ("text", "by-token", None, True),
    "gemini-3.1-flash-lite": ("text", "by-token", None, True),
    "gemini-3-pro": ("text", "by-token", None, True),
    "gemini-3-flash": ("text", "by-token", None, True),
    "gemini-2.5-pro": ("text", "by-token", None, True),
    "gemini-2.5-flash": ("text", "by-token", None, True),
}

MODELS: dict[str, ModelInfo] = {
    model_id: ModelInfo(name=model_id, category=cat, billing=billing, unit_credits=price, maintenance=maint)
    for model_id, (cat, billing, price, maint) in _RAW.items()
}

_CASEFOLDED = {model_id.casefold(): info for model_id, info in MODELS.items()}


def model_info(model_id: str) -> ModelInfo:
    """精确匹配 → 忽略大小写/首尾空白 → 回落到「其他」（保留原始 id 作显示名）。"""
    if model_id in MODELS:
        return MODELS[model_id]
    key = (model_id or "").strip().casefold()
    if key in _CASEFOLDED:
        return _CASEFOLDED[key]
    return ModelInfo(name=model_id or "未知模型", category="other")