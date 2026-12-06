"""DeepSeek V4 Flash generation adapter with fast non-reasoning defaults (#222)."""

from __future__ import annotations

import re
from typing import Any

import httpx

from orvia_rag.model_providers.config import ModelTargetConfig
from orvia_rag.model_providers.generation.providers import OpenAICompatibleGenerationProvider
from orvia_rag.model_providers.types import GenerationRequest

_THINK_BLOCK_RE = re.compile(r"<think>[\s\S]*?</think>", re.IGNORECASE)


class DeepSeekGenerationProvider(OpenAICompatibleGenerationProvider):
    """DeepSeek V4 Flash adapter enforcing fast non-reasoning mode by default (8s SLA)."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        super().__init__(
            target,
            http_client,
            fallback_on_auth_error=fallback_on_auth_error,
        )
        self.fast_mode: bool = bool(target.extra_params.get("fast_mode", True))

    def _build_payload(self, request: GenerationRequest) -> tuple[str, dict[str, Any]]:
        url, payload = super()._build_payload(request)
        payload.pop("fast_mode", None)
        if self.fast_mode:
            # Enforce non-reasoning fast mode to keep latency within the 8-second SLA target.
            payload.setdefault("thinking", {"type": "disabled"})
        return url, payload

    def _clean_content(self, raw_content: str) -> str:
        if not self.fast_mode:
            return raw_content.strip()
        return _THINK_BLOCK_RE.sub("", raw_content).strip()
