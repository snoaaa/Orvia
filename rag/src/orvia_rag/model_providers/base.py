"""Role interfaces (Protocols) and uniform fallback orchestrator (#221)."""

from __future__ import annotations

import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Protocol, runtime_checkable

from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.types import (
    AllProvidersFailedError,
    EmbeddingRequest,
    EmbeddingResult,
    GenerationRequest,
    GenerationResult,
    ModelRole,
    ModelUsage,
    ProviderAttemptRecord,
    ProviderAuthError,
    ProviderCallError,
    ProviderResponseMeta,
    QueryRewriteRequest,
    QueryRewriteResult,
    RerankRequest,
    RerankResult,
    VisionOCRRequest,
    VisionOCRResult,
    compute_call_cost_usd,
)
from orvia_rag.support.observability import (
    async_log_stage,
    get_logger,
    get_request_id,
    redact_credentials,
)

_LOGGER = get_logger("orvia_rag.model_providers")


@runtime_checkable
class GenerationProvider(Protocol):
    """Interface for the Generation model role (grounded answer synthesis)."""

    target: ModelTargetConfig

    async def generate(self, request: GenerationRequest) -> GenerationResult: ...


@runtime_checkable
class QueryRewriterProvider(Protocol):
    """Interface for the Query Rewriting model role (follow-up & search expansion)."""

    target: ModelTargetConfig

    async def rewrite(self, request: QueryRewriteRequest) -> QueryRewriteResult: ...


@runtime_checkable
class EmbeddingProvider(Protocol):
    """Interface for the Embedding model role (dense chunk & query embeddings)."""

    target: ModelTargetConfig

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult: ...


@runtime_checkable
class RerankerProvider(Protocol):
    """Interface for the Reranker model role (cross-encoder precision scoring)."""

    target: ModelTargetConfig

    async def rerank(self, request: RerankRequest) -> RerankResult: ...


@runtime_checkable
class VisionProvider(Protocol):
    """Interface for the optional Vision OCR fallback role (#271)."""

    target: ModelTargetConfig

    async def extract_page_text(self, request: VisionOCRRequest) -> VisionOCRResult: ...


def build_usage(
    *,
    target: ModelTargetConfig,
    tokens_in: int,
    tokens_out: int,
    usage_estimated: bool,
) -> ModelUsage:
    """Create ModelUsage with Decimal USD cost derived from target pricing."""
    cost_usd = compute_call_cost_usd(
        tokens_in=tokens_in,
        tokens_out=tokens_out,
        input_price_per_1m_tokens=target.input_price_per_1m_tokens,
        output_price_per_1m_tokens=target.output_price_per_1m_tokens,
        request_price_usd=target.request_price_usd,
    )
    return ModelUsage(
        tokens_in=tokens_in,
        tokens_out=tokens_out,
        total_tokens=tokens_in + tokens_out,
        cost_usd=cost_usd,
        usage_estimated=usage_estimated,
    )


def build_initial_meta(
    role: ModelRole,
    target: ModelTargetConfig,
    usage: ModelUsage | None = None,
) -> ProviderResponseMeta:
    """Build baseline provenance metadata before fallback chain wrapping completes."""
    resolved_usage = usage or build_usage(
        target=target, tokens_in=0, tokens_out=0, usage_estimated=False
    )
    attempt = ProviderAttemptRecord(
        role=role,
        provider=target.provider,
        model=target.model_name,
        deployment_type=target.deployment_type,
        status="ok",
        latency_ms=0.0,
    )
    return ProviderResponseMeta(
        role=role,
        provider_used=target.provider,
        model_used=target.model_name,
        deployment_type=target.deployment_type,
        fallback_used=False,
        attempt_count=1,
        latency_ms=0.0,
        usage=resolved_usage,
        attempts=(attempt,),
    )


@dataclass(frozen=True)
class ProviderEntry[P]:
    """Pairs a role target configuration with its concrete provider instance."""

    target: ModelTargetConfig
    provider: P


async def execute_with_fallback[P, R: ProviderResponseMeta](
    *,
    role: ModelRole,
    chain_config: ModelRoleChainConfig,
    entries: Sequence[ProviderEntry[P]],
    invoke: Callable[[P], Awaitable[R]],
    finalize: Callable[[R, ProviderResponseMeta], R] | None = None,
) -> R:
    """Run an ordered (primary + fallbacks) chain with structured telemetry and logging."""
    attempts: list[ProviderAttemptRecord] = []
    overall_started = time.perf_counter()

    async with async_log_stage(
        _LOGGER,
        "model_provider_call",
        extra={"role": role, "primary_model": chain_config.primary.model_name},
    ):
        for idx, entry in enumerate(entries):
            target = entry.target
            attempt_started = time.perf_counter()
            try:
                raw_result = await invoke(entry.provider)
                attempt_ms = round((time.perf_counter() - attempt_started) * 1000, 2)
                attempts.append(
                    ProviderAttemptRecord(
                        role=role,
                        provider=target.provider,
                        model=target.model_name,
                        deployment_type=target.deployment_type,
                        status="ok",
                        latency_ms=attempt_ms,
                    )
                )
                total_ms = round((time.perf_counter() - overall_started) * 1000, 2)
                meta = ProviderResponseMeta(
                    role=role,
                    provider_used=target.provider,
                    model_used=target.model_name,
                    deployment_type=target.deployment_type,
                    fallback_used=idx > 0,
                    attempt_count=idx + 1,
                    latency_ms=total_ms,
                    usage=raw_result.usage,
                    attempts=tuple(attempts),
                )
                _LOGGER.info(
                    "Model provider call succeeded",
                    extra={
                        "request_id": get_request_id(),
                        "stage": "model_provider_outcome",
                        "role": role,
                        "provider_used": meta.provider_used,
                        "model_used": meta.model_used,
                        "deployment_type": meta.deployment_type,
                        "fallback_used": meta.fallback_used,
                        "attempt_count": meta.attempt_count,
                        "tokens_in": meta.usage.tokens_in,
                        "tokens_out": meta.usage.tokens_out,
                        "cost_usd": meta.usage.cost_usd,
                        "duration_ms": meta.latency_ms,
                        "result": "fallback" if meta.fallback_used else "ok",
                    },
                )
                return (
                    finalize(raw_result, meta)
                    if finalize is not None
                    else meta.apply_to(raw_result)
                )
            except ProviderCallError as exc:
                attempt_ms = round((time.perf_counter() - attempt_started) * 1000, 2)
                safe_detail = redact_credentials(str(exc))[:300]
                attempts.append(
                    ProviderAttemptRecord(
                        role=role,
                        provider=target.provider,
                        model=target.model_name,
                        deployment_type=target.deployment_type,
                        status="failed",
                        latency_ms=attempt_ms,
                        error_code=exc.error_code,
                        error_detail=safe_detail,
                    )
                )
                _LOGGER.warning(
                    "Model provider attempt failed (%s/%s: %s)",
                    target.provider,
                    target.model_name,
                    exc.error_code,
                    extra={
                        "request_id": get_request_id(),
                        "stage": "model_provider_attempt",
                        "role": role,
                        "provider": target.provider,
                        "model": target.model_name,
                        "error_code": exc.error_code,
                        "duration_ms": attempt_ms,
                        "result": "error",
                    },
                )
                allow_fallback = exc.retryable_fallback
                if isinstance(exc, ProviderAuthError):
                    allow_fallback = chain_config.fallback_on_auth_error
                if not allow_fallback or idx == len(entries) - 1:
                    raise AllProvidersFailedError(role, tuple(attempts)) from exc
            except Exception as exc:
                attempt_ms = round((time.perf_counter() - attempt_started) * 1000, 2)
                safe_detail = redact_credentials(str(exc))[:300]
                attempts.append(
                    ProviderAttemptRecord(
                        role=role,
                        provider=target.provider,
                        model=target.model_name,
                        deployment_type=target.deployment_type,
                        status="failed",
                        latency_ms=attempt_ms,
                        error_code=type(exc).__name__,
                        error_detail=safe_detail,
                    )
                )
                _LOGGER.warning(
                    "Unexpected model provider failure (%s/%s)",
                    target.provider,
                    target.model_name,
                    extra={
                        "request_id": get_request_id(),
                        "stage": "model_provider_attempt",
                        "role": role,
                        "provider": target.provider,
                        "model": target.model_name,
                        "error_code": type(exc).__name__,
                        "duration_ms": attempt_ms,
                        "result": "error",
                    },
                )
                if idx == len(entries) - 1:
                    raise AllProvidersFailedError(role, tuple(attempts)) from exc

    raise AllProvidersFailedError(role, tuple(attempts))
