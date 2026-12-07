"""Vision OCR fallback model providers: OpenAI-compatible multimodal, Ollama, Fake (#271)."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Sequence
from typing import Any, Literal

import httpx

from orvia_rag.model_providers.base import (
    ProviderEntry,
    VisionProvider,
    build_initial_meta,
    build_usage,
    execute_with_fallback,
)
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.http_helpers import build_auth_headers, post_json
from orvia_rag.model_providers.types import (
    ProviderConfigurationError,
    ProviderUnavailableError,
    VisionOCRBlock,
    VisionOCRRequest,
    VisionOCRResult,
    estimate_tokens,
)

_JSON_FENCE_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)


def _build_vision_prompt(language_hint: str | None) -> str:
    lang_note = (
        f" Expected primary language: {language_hint} (preserve French accents exactly)."
        if language_hint
        else " Preserve French accents (é, è, ê, à, ç, œ) and English terminology verbatim."
    )
    return (
        "Transcribe all legible text on this document page in top-to-bottom reading order."
        f"{lang_note} Format tables as pipe-separated rows (`col1 | col2`). "
        "Return strict JSON matching "
        '{"blocks":[{"text":"...","block_type":"heading|text|table|caption",'
        '"x":0.05,"y":0.10,"width":0.90,"height":0.08}],"confidence":0.85} '
        "with coordinates normalized 0..1 from top-left."
    )


def _clamp_box(x: float, y: float, w: float, h: float) -> tuple[float, float, float, float]:
    cx = min(0.99, max(0.0, float(x)))
    cy = min(0.99, max(0.0, float(y)))
    cw = min(1.0 - cx, max(0.01, float(w)))
    ch = min(1.0 - cy, max(0.01, float(h)))
    return round(cx, 6), round(cy, 6), round(cw, 6), round(ch, 6)


def parse_vision_response_blocks(raw_content: str) -> tuple[tuple[VisionOCRBlock, ...], str, float]:
    """Parse structured JSON vision blocks or fall back to proportional 0..1 line bands."""
    trimmed = raw_content.strip()
    fence_match = _JSON_FENCE_RE.search(trimmed)
    candidate_json = fence_match.group(1).strip() if fence_match else trimmed

    parsed_blocks: list[VisionOCRBlock] = []
    parsed_conf = 0.85

    if candidate_json.startswith("{") or candidate_json.startswith("["):
        try:
            loaded = json.loads(candidate_json)
            raw_list = loaded.get("blocks") if isinstance(loaded, dict) else loaded
            if isinstance(loaded, dict) and isinstance(loaded.get("confidence"), (int, float)):
                parsed_conf = max(0.0, min(1.0, float(loaded["confidence"])))
            if isinstance(raw_list, list):
                n_items = max(1, len(raw_list))
                for idx, item in enumerate(raw_list):
                    if not isinstance(item, dict):
                        continue
                    txt = str(item.get("text", "")).strip()
                    if not txt:
                        continue
                    b_type_raw = str(item.get("block_type", "text")).strip().lower()
                    b_type: Literal["heading", "text", "table", "caption"] = (
                        b_type_raw
                        if b_type_raw in {"heading", "text", "table", "caption"}
                        else "text"  # type: ignore[assignment]
                    )
                    default_y = round(min(0.94, 0.04 + (idx / n_items) * 0.90), 6)
                    default_h = round(max(0.02, min(0.25, 0.86 / n_items)), 6)
                    raw_x = item.get("x")
                    raw_y = item.get("y")
                    raw_w = item.get("width")
                    raw_h = item.get("height")
                    x, y, w, h = _clamp_box(
                        float(0.05 if raw_x is None else raw_x),
                        float(default_y if raw_y is None else raw_y),
                        float(0.90 if raw_w is None else raw_w),
                        float(default_h if raw_h is None else raw_h),
                    )
                    parsed_blocks.append(
                        VisionOCRBlock(
                            text=txt,
                            x=x,
                            y=y,
                            width=w,
                            height=h,
                            block_type=b_type,
                        )
                    )
        except (ValueError, TypeError):
            parsed_blocks.clear()

    if not parsed_blocks:
        paragraphs = [p.strip() for p in re.split(r"\n{2,}", trimmed) if p.strip()]
        if not paragraphs:
            paragraphs = [ln.strip() for ln in trimmed.splitlines() if ln.strip()]
        total = max(1, len(paragraphs))
        band_height = round(max(0.03, min(0.25, 0.88 / total)), 6)
        for idx, para in enumerate(paragraphs):
            y_pos = round(min(0.95, 0.05 + (idx / total) * 0.88), 6)
            x, y, w, h = _clamp_box(0.05, y_pos, 0.90, band_height)
            parsed_blocks.append(
                VisionOCRBlock(
                    text=para,
                    x=x,
                    y=y,
                    width=w,
                    height=h,
                    block_type="text",
                )
            )

    joined_text = "\n".join(b.text for b in parsed_blocks).strip()
    return tuple(parsed_blocks), joined_text, parsed_conf


class OpenAICompatibleVisionProvider:
    """OpenAI-compatible multimodal /chat/completions vision adapter (GPT-4o-mini/Qwen-VL/vLLM)."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        if not target.base_url:
            raise ProviderConfigurationError(
                f"{target.provider}/{target.model_name} requires base_url"
            )
        self.target = target
        self._client = http_client
        self._fallback_on_auth_error = fallback_on_auth_error

    async def extract_page_text(self, request: VisionOCRRequest) -> VisionOCRResult:
        require_key = self.target.deployment_type == "remote"
        headers = build_auth_headers(self.target, role="vision", require_api_key=require_key)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/chat/completions"))
        url = f"{self.target.base_url}{endpoint_path}"

        prompt = _build_vision_prompt(request.language_hint)
        extra = {k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"}
        payload: dict[str, Any] = {
            **extra,
            "model": self.target.model_name,
            "temperature": 0.0,
            "max_tokens": request.max_tokens,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": f"data:{request.mime_type};base64,{request.image_base64}"
                            },
                        },
                    ],
                }
            ],
        }
        data = await post_json(
            self._client,
            url=url,
            payload=payload,
            target=self.target,
            role="vision",
            headers=headers,
            fallback_on_auth_error=self._fallback_on_auth_error,
        )

        choices = data.get("choices")
        if not isinstance(choices, list) or not choices:
            raise ProviderUnavailableError(
                f"{self.target.provider}/{self.target.model_name} returned empty choices",
                role="vision",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_CHOICES",
            )
        msg = choices[0].get("message") if isinstance(choices[0], dict) else None
        raw_content = msg.get("content") if isinstance(msg, dict) else None
        if not isinstance(raw_content, str) or not raw_content.strip():
            raise ProviderUnavailableError(
                f"{self.target.provider}/{self.target.model_name} returned empty vision response",
                role="vision",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_COMPLETION",
            )

        blocks, joined_text, conf = parse_vision_response_blocks(raw_content)
        raw_usage = data.get("usage")
        if isinstance(raw_usage, dict) and isinstance(raw_usage.get("prompt_tokens"), int):
            tokens_in = max(0, int(raw_usage["prompt_tokens"]))
            raw_out = raw_usage.get("completion_tokens")
            tokens_out = (
                max(0, int(raw_out)) if isinstance(raw_out, int) else estimate_tokens(raw_content)
            )
            estimated = False
        else:
            # Image patch prompt estimation (~500 tokens base) when gateway omits usage.
            tokens_in = estimate_tokens(prompt) + 500
            tokens_out = estimate_tokens(raw_content)
            estimated = True

        usage = build_usage(
            target=self.target,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            usage_estimated=estimated,
        )
        base_meta = build_initial_meta("vision", self.target, usage)
        return VisionOCRResult(
            **base_meta.model_dump(),
            blocks=blocks,
            raw_text=joined_text,
            confidence=conf,
        )


class OllamaVisionProvider:
    """Self-hosted Ollama /api/chat multimodal vision adapter (e.g. qwen2.5vl, minicpm-v)."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        if not target.base_url:
            raise ProviderConfigurationError(f"ollama/{target.model_name} requires base_url")
        self.target = target
        self._client = http_client
        self._fallback_on_auth_error = fallback_on_auth_error

    async def extract_page_text(self, request: VisionOCRRequest) -> VisionOCRResult:
        headers = build_auth_headers(self.target, role="vision", require_api_key=False)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/api/chat"))
        url = f"{self.target.base_url}{endpoint_path}"
        prompt = _build_vision_prompt(request.language_hint)
        payload: dict[str, Any] = {
            **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
            "model": self.target.model_name,
            "stream": False,
            "options": {"temperature": 0.0, "num_predict": request.max_tokens},
            "messages": [
                {
                    "role": "user",
                    "content": prompt,
                    "images": [request.image_base64],
                }
            ],
        }
        data = await post_json(
            self._client,
            url=url,
            payload=payload,
            target=self.target,
            role="vision",
            headers=headers,
            fallback_on_auth_error=self._fallback_on_auth_error,
        )
        msg = data.get("message")
        raw_content = msg.get("content") if isinstance(msg, dict) else None
        if not isinstance(raw_content, str) or not raw_content.strip():
            raise ProviderUnavailableError(
                f"ollama/{self.target.model_name} returned empty vision response",
                role="vision",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_COMPLETION",
            )
        blocks, joined_text, conf = parse_vision_response_blocks(raw_content)
        raw_in = data.get("prompt_eval_count")
        raw_out = data.get("eval_count")
        if isinstance(raw_in, int) and isinstance(raw_out, int):
            tokens_in = max(0, raw_in)
            tokens_out = max(0, raw_out)
            estimated = False
        else:
            tokens_in = estimate_tokens(prompt) + 500
            tokens_out = estimate_tokens(raw_content)
            estimated = True

        usage = build_usage(
            target=self.target,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            usage_estimated=estimated,
        )
        base_meta = build_initial_meta("vision", self.target, usage)
        return VisionOCRResult(
            **base_meta.model_dump(),
            blocks=blocks,
            raw_text=joined_text,
            confidence=conf,
        )


class FakeVisionProvider:
    """Deterministic offline vision provider for unit and fallback chain tests (#271)."""

    def __init__(
        self,
        target: ModelTargetConfig,
        *,
        responder: Callable[[VisionOCRRequest], str | tuple[VisionOCRBlock, ...]] | None = None,
        error_to_raise: Exception | None = None,
        tokens_in: int = 450,
        tokens_out: int = 90,
        confidence: float = 0.88,
    ) -> None:
        self.target = target
        self._responder = responder
        self._error_to_raise = error_to_raise
        self._tokens_in = tokens_in
        self._tokens_out = tokens_out
        self._confidence = confidence
        self.calls: list[VisionOCRRequest] = []

    async def extract_page_text(self, request: VisionOCRRequest) -> VisionOCRResult:
        self.calls.append(request)
        if self._error_to_raise is not None:
            raise self._error_to_raise

        if self._responder is not None:
            out = self._responder(request)
            if isinstance(out, str):
                blocks, raw_text, conf = parse_vision_response_blocks(out)
            else:
                blocks = out
                raw_text = "\n".join(b.text for b in blocks).strip()
                conf = self._confidence
        else:
            blocks = (
                VisionOCRBlock(
                    text=f"Vision recovered text for page {request.page_number}",
                    x=0.06,
                    y=0.10,
                    width=0.88,
                    height=0.08,
                    block_type="text",
                ),
            )
            raw_text = blocks[0].text
            conf = self._confidence

        usage = build_usage(
            target=self.target,
            tokens_in=self._tokens_in,
            tokens_out=self._tokens_out,
            usage_estimated=False,
        )
        base_meta = build_initial_meta("vision", self.target, usage)
        return VisionOCRResult(
            **base_meta.model_dump(),
            blocks=blocks,
            raw_text=raw_text,
            confidence=conf,
        )


class FallbackVisionClient:
    """Executes optional vision fallback calls across a configured primary + fallback chain."""

    def __init__(
        self,
        chain_config: ModelRoleChainConfig,
        entries: Sequence[ProviderEntry[VisionProvider]],
    ) -> None:
        self.chain_config = chain_config
        self._entries = tuple(entries)

    async def extract_page_text(self, request: VisionOCRRequest) -> VisionOCRResult:
        """Read an unreadable page image with automatic fallback and USD cost metering."""
        return await execute_with_fallback(
            role="vision",
            chain_config=self.chain_config,
            entries=self._entries,
            invoke=lambda provider: provider.extract_page_text(request),
        )
