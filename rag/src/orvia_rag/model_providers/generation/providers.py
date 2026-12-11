"""Generation model role providers: OpenAI-compatible (DeepSeek/OpenAI/vLLM), Ollama, Fake."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable, Sequence
from typing import Any

import httpx

from orvia_rag.model_providers.base import (
    GenerationProvider,
    ProviderEntry,
    build_initial_meta,
    build_usage,
    execute_with_fallback,
)
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.http_helpers import (
    build_auth_headers,
    classify_http_error,
    post_json,
)
from orvia_rag.model_providers.types import (
    AllProvidersFailedError,
    GenerationRequest,
    GenerationResult,
    GenerationStreamChunk,
    ModelUsage,
    ProviderAttemptRecord,
    ProviderCallError,
    ProviderConfigurationError,
    ProviderTimeoutError,
    ProviderUnavailableError,
    estimate_messages_tokens,
    estimate_tokens,
)


class OpenAICompatibleGenerationProvider:
    """Remote API or self-hosted (vLLM/SGLang/Ollama /v1) chat completions adapter."""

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

    def _build_payload(self, request: GenerationRequest) -> tuple[str, dict[str, Any]]:
        """Assemble endpoint URL and JSON request payload for subclasses/overrides."""
        extra = {k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"}
        payload: dict[str, Any] = {
            **extra,
            "model": self.target.model_name,
            "messages": [{"role": m.role, "content": m.content} for m in request.messages],
            "temperature": request.temperature,
            "max_tokens": request.max_tokens,
        }
        if request.stop:
            payload["stop"] = list(request.stop)
        if request.json_mode:
            payload.setdefault("response_format", {"type": "json_object"})
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/chat/completions"))
        return f"{self.target.base_url}{endpoint_path}", payload

    def _clean_content(self, raw_content: str) -> str:
        return raw_content

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        headers = build_auth_headers(self.target, role="generation", require_api_key=True)
        url, payload = self._build_payload(request)

        data = await post_json(
            self._client,
            url=url,
            payload=payload,
            target=self.target,
            role="generation",
            headers=headers,
            fallback_on_auth_error=self._fallback_on_auth_error,
        )

        choices = data.get("choices")
        if not isinstance(choices, list) or not choices:
            raise ProviderUnavailableError(
                f"{self.target.provider}/{self.target.model_name} returned empty choices",
                role="generation",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_CHOICES",
            )
        first = choices[0]
        message = first.get("message") if isinstance(first, dict) else None
        raw_content = message.get("content") if isinstance(message, dict) else None
        content = self._clean_content(raw_content) if isinstance(raw_content, str) else ""
        if not isinstance(raw_content, str) or not content.strip():
            raise ProviderUnavailableError(
                f"{self.target.provider}/{self.target.model_name} returned empty completion text",
                role="generation",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_COMPLETION",
            )

        finish_reason = first.get("finish_reason") if isinstance(first, dict) else None
        raw_usage = data.get("usage")
        if isinstance(raw_usage, dict) and isinstance(raw_usage.get("prompt_tokens"), int):
            tokens_in = max(0, int(raw_usage["prompt_tokens"]))
            raw_out = raw_usage.get("completion_tokens")
            tokens_out = (
                max(0, int(raw_out)) if isinstance(raw_out, int) else estimate_tokens(content)
            )
            estimated = False
        else:
            tokens_in = estimate_messages_tokens(request.messages)
            tokens_out = estimate_tokens(content)
            estimated = True

        usage = build_usage(
            target=self.target,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            usage_estimated=estimated,
        )
        base_meta = build_initial_meta("generation", self.target, usage)
        return GenerationResult(
            role=base_meta.role,
            provider_used=base_meta.provider_used,
            model_used=base_meta.model_used,
            deployment_type=base_meta.deployment_type,
            fallback_used=base_meta.fallback_used,
            attempt_count=base_meta.attempt_count,
            latency_ms=base_meta.latency_ms,
            usage=base_meta.usage,
            attempts=base_meta.attempts,
            content=content,
            finish_reason=finish_reason if isinstance(finish_reason, str) else None,
        )

    async def generate_stream(
        self, request: GenerationRequest
    ) -> AsyncIterator[GenerationStreamChunk]:
        """Stream SSE token deltas from OpenAI-compatible/DeepSeek chat completions (#257)."""
        headers = build_auth_headers(self.target, role="generation", require_api_key=True)
        url, base_payload = self._build_payload(request)
        payload: dict[str, Any] = {
            **base_payload,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        accumulated: list[str] = []
        finish_reason: str | None = None
        stream_usage: ModelUsage | None = None

        try:
            async with self._client.stream(
                "POST",
                url,
                json=payload,
                headers=headers,
                timeout=self.target.timeout_seconds,
            ) as response:
                if response.status_code >= 400:
                    body = (await response.aread()).decode("utf-8", errors="replace")
                    raise classify_http_error(
                        status_code=response.status_code,
                        response_text=body,
                        role="generation",
                        provider=self.target.provider,
                        model=self.target.model_name,
                        fallback_on_auth_error=self._fallback_on_auth_error,
                    )

                async for raw_line in response.aiter_lines():
                    line = raw_line.strip()
                    if not line or not line.startswith("data:"):
                        continue
                    raw_data = line[5:].strip()
                    if raw_data == "[DONE]":
                        break
                    try:
                        event = json.loads(raw_data)
                    except ValueError:
                        continue
                    if not isinstance(event, dict):
                        continue
                    raw_usage = event.get("usage")
                    if isinstance(raw_usage, dict) and isinstance(
                        raw_usage.get("prompt_tokens"), int
                    ):
                        tokens_in = max(0, int(raw_usage["prompt_tokens"]))
                        raw_out = raw_usage.get("completion_tokens")
                        tokens_out = (
                            max(0, int(raw_out))
                            if isinstance(raw_out, int)
                            else estimate_tokens("".join(accumulated))
                        )
                        stream_usage = build_usage(
                            target=self.target,
                            tokens_in=tokens_in,
                            tokens_out=tokens_out,
                            usage_estimated=False,
                        )
                    choices = event.get("choices")
                    if not isinstance(choices, list) or not choices:
                        continue
                    choice = choices[0] if isinstance(choices[0], dict) else {}
                    if isinstance(choice.get("finish_reason"), str):
                        finish_reason = choice["finish_reason"]
                    delta_obj = choice.get("delta")
                    delta_text = delta_obj.get("content") if isinstance(delta_obj, dict) else None
                    if isinstance(delta_text, str) and delta_text:
                        accumulated.append(delta_text)
                        yield GenerationStreamChunk(
                            delta=delta_text,
                            provider_used=self.target.provider,
                            model_used=self.target.model_name,
                        )
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError(
                f"{self.target.provider}/{self.target.model_name} stream timed out",
                role="generation",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="TIMEOUT",
            ) from exc
        except httpx.HTTPError as exc:
            raise ProviderUnavailableError(
                f"{self.target.provider}/{self.target.model_name} stream error: {exc}",
                role="generation",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="TRANSPORT_ERROR",
            ) from exc

        full_text = self._clean_content("".join(accumulated))
        if not full_text.strip():
            raise ProviderUnavailableError(
                f"{self.target.provider}/{self.target.model_name} stream returned empty content",
                role="generation",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_COMPLETION",
            )
        final_usage = stream_usage or build_usage(
            target=self.target,
            tokens_in=estimate_messages_tokens(request.messages),
            tokens_out=estimate_tokens(full_text),
            usage_estimated=True,
        )
        yield GenerationStreamChunk(
            delta="",
            finish_reason=finish_reason or "stop",
            provider_used=self.target.provider,
            model_used=self.target.model_name,
            usage=final_usage,
            is_final=True,
        )


class OllamaGenerationProvider:
    """Self-hosted Ollama native /api/chat generation adapter."""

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

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        headers = build_auth_headers(self.target, role="generation", require_api_key=False)
        options: dict[str, Any] = {
            "temperature": request.temperature,
            "num_predict": request.max_tokens,
        }
        if request.stop:
            options["stop"] = list(request.stop)
        payload: dict[str, Any] = {
            **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
            "model": self.target.model_name,
            "messages": [{"role": m.role, "content": m.content} for m in request.messages],
            "stream": False,
            "options": options,
        }
        if request.json_mode:
            payload["format"] = "json"

        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/api/chat"))
        url = f"{self.target.base_url}{endpoint_path}"
        data = await post_json(
            self._client,
            url=url,
            payload=payload,
            target=self.target,
            role="generation",
            headers=headers,
            fallback_on_auth_error=self._fallback_on_auth_error,
        )

        message = data.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, str) or not content.strip():
            raise ProviderUnavailableError(
                f"ollama/{self.target.model_name} returned empty completion text",
                role="generation",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_COMPLETION",
            )

        raw_in = data.get("prompt_eval_count")
        raw_out = data.get("eval_count")
        if isinstance(raw_in, int) and isinstance(raw_out, int):
            tokens_in = max(0, raw_in)
            tokens_out = max(0, raw_out)
            estimated = False
        else:
            tokens_in = estimate_messages_tokens(request.messages)
            tokens_out = estimate_tokens(content)
            estimated = True

        usage = build_usage(
            target=self.target,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            usage_estimated=estimated,
        )
        base_meta = build_initial_meta("generation", self.target, usage)
        done_reason = data.get("done_reason")
        return GenerationResult(
            role=base_meta.role,
            provider_used=base_meta.provider_used,
            model_used=base_meta.model_used,
            deployment_type=base_meta.deployment_type,
            fallback_used=base_meta.fallback_used,
            attempt_count=base_meta.attempt_count,
            latency_ms=base_meta.latency_ms,
            usage=base_meta.usage,
            attempts=base_meta.attempts,
            content=content,
            finish_reason=done_reason if isinstance(done_reason, str) else "stop",
        )


class FakeGenerationProvider:
    """Deterministic fake generation provider for offline testing and fallback simulation."""

    def __init__(
        self,
        target: ModelTargetConfig,
        *,
        responder: Callable[[GenerationRequest], str] | None = None,
        error_to_raise: Exception | None = None,
        tokens_in: int | None = None,
        tokens_out: int | None = None,
        stream_chunk_size: int = 12,
        stream_delay_seconds: float = 0.0,
    ) -> None:
        self.target = target
        self._responder = responder
        self._error_to_raise = error_to_raise
        self._fixed_tokens_in = tokens_in
        self._fixed_tokens_out = tokens_out
        self._stream_chunk_size = max(1, int(stream_chunk_size))
        self._stream_delay_seconds = max(0.0, float(stream_delay_seconds))
        self.calls: list[GenerationRequest] = []

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        self.calls.append(request)
        if self._error_to_raise is not None:
            raise self._error_to_raise

        text = (
            self._responder(request)
            if self._responder is not None
            else f"[{self.target.model_name}] {request.messages[-1].content}"
        )
        t_in = (
            self._fixed_tokens_in
            if self._fixed_tokens_in is not None
            else estimate_messages_tokens(request.messages)
        )
        t_out = (
            self._fixed_tokens_out if self._fixed_tokens_out is not None else estimate_tokens(text)
        )
        usage = build_usage(
            target=self.target,
            tokens_in=t_in,
            tokens_out=t_out,
            usage_estimated=False,
        )
        base_meta = build_initial_meta("generation", self.target, usage)
        return GenerationResult(
            role=base_meta.role,
            provider_used=base_meta.provider_used,
            model_used=base_meta.model_used,
            deployment_type=base_meta.deployment_type,
            fallback_used=base_meta.fallback_used,
            attempt_count=base_meta.attempt_count,
            latency_ms=base_meta.latency_ms,
            usage=base_meta.usage,
            attempts=base_meta.attempts,
            content=text,
            finish_reason="stop",
        )

    async def generate_stream(
        self, request: GenerationRequest
    ) -> AsyncIterator[GenerationStreamChunk]:
        """Yield incremental fake token deltas followed by a final usage chunk (#257)."""
        self.calls.append(request)
        if self._error_to_raise is not None:
            raise self._error_to_raise

        text = (
            self._responder(request)
            if self._responder is not None
            else f"[{self.target.model_name}] {request.messages[-1].content}"
        )
        t_in = (
            self._fixed_tokens_in
            if self._fixed_tokens_in is not None
            else estimate_messages_tokens(request.messages)
        )
        t_out = (
            self._fixed_tokens_out if self._fixed_tokens_out is not None else estimate_tokens(text)
        )
        usage = build_usage(
            target=self.target,
            tokens_in=t_in,
            tokens_out=t_out,
            usage_estimated=False,
        )
        step = self._stream_chunk_size
        for idx in range(0, len(text), step):
            if self._stream_delay_seconds > 0.0:
                await asyncio.sleep(self._stream_delay_seconds)
            yield GenerationStreamChunk(
                delta=text[idx : idx + step],
                provider_used=self.target.provider,
                model_used=self.target.model_name,
            )
        yield GenerationStreamChunk(
            delta="",
            finish_reason="stop",
            provider_used=self.target.provider,
            model_used=self.target.model_name,
            usage=usage,
            is_final=True,
        )


class FallbackGenerationClient:
    """Executes generation calls across a configured primary + fallback chain."""

    def __init__(
        self,
        chain_config: ModelRoleChainConfig,
        entries: Sequence[ProviderEntry[GenerationProvider]],
    ) -> None:
        self.chain_config = chain_config
        self._entries = tuple(entries)

    async def generate(self, request: GenerationRequest) -> GenerationResult:
        """Generate text with automatic fallback, provenance, and cost/token accounting."""
        return await execute_with_fallback(
            role="generation",
            chain_config=self.chain_config,
            entries=self._entries,
            invoke=lambda provider: provider.generate(request),
        )

    async def generate_stream(
        self, request: GenerationRequest
    ) -> AsyncIterator[GenerationStreamChunk]:
        """Stream deltas across configured entries, failing over before first chunk (#257)."""
        attempts: list[ProviderAttemptRecord] = []
        for idx, entry in enumerate(self._entries):
            fallback_used = idx > 0
            attempt_count = idx + 1
            emitted_any = False
            stream_fn = getattr(entry.provider, "generate_stream", None)
            try:
                if callable(stream_fn):
                    async for raw_chunk in stream_fn(request):
                        chunk = raw_chunk
                        if chunk.delta:
                            emitted_any = True
                        yield chunk.model_copy(
                            update={
                                "provider_used": chunk.provider_used or entry.target.provider,
                                "model_used": chunk.model_used or entry.target.model_name,
                                "fallback_used": fallback_used,
                                "attempt_count": attempt_count,
                            }
                        )
                else:
                    result = await entry.provider.generate(request)
                    emitted_any = True
                    yield GenerationStreamChunk(
                        delta=result.content,
                        provider_used=result.provider_used,
                        model_used=result.model_used,
                        fallback_used=fallback_used,
                        attempt_count=attempt_count,
                    )
                    yield GenerationStreamChunk(
                        delta="",
                        finish_reason=result.finish_reason or "stop",
                        provider_used=result.provider_used,
                        model_used=result.model_used,
                        fallback_used=fallback_used,
                        attempt_count=attempt_count,
                        usage=result.usage,
                        is_final=True,
                    )
                return
            except ProviderCallError as exc:
                attempts.append(
                    ProviderAttemptRecord(
                        role="generation",
                        provider=entry.target.provider,
                        model=entry.target.model_name,
                        deployment_type=entry.target.deployment_type,
                        status="failed",
                        latency_ms=0.0,
                        error_code=exc.error_code,
                        error_detail=str(exc)[:300],
                    )
                )
                if emitted_any:
                    raise
                if not exc.retryable_fallback:
                    raise
        raise AllProvidersFailedError("generation", tuple(attempts))
