"""Core types, errors, token metering, and cost calculation for model providers (#221)."""

from __future__ import annotations

import math
from decimal import ROUND_HALF_UP, Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

ModelRole = Literal["generation", "query_rewriter", "embedding", "reranker", "vision"]
DeploymentType = Literal["remote", "self_hosted"]
AttemptStatus = Literal["ok", "failed"]
LanguageCode = Literal["fr", "en"]

_ONE_MILLION = Decimal("1000000")
_USD_QUANTUM = Decimal("0.00000001")


def estimate_tokens(text: str) -> int:
    """Deterministic fallback token estimator (~4 chars/token) when a provider omits usage."""
    stripped = text.strip()
    if not stripped:
        return 0
    return max(1, math.ceil(len(stripped) / 4))


def estimate_messages_tokens(messages: list[GenerationMessage]) -> int:
    """Estimate total input tokens across chat messages including minimal role framing."""
    if not messages:
        return 0
    return sum(estimate_tokens(msg.content) + 4 for msg in messages)


def compute_call_cost_usd(
    *,
    tokens_in: int,
    tokens_out: int,
    input_price_per_1m_tokens: float,
    output_price_per_1m_tokens: float,
    request_price_usd: float = 0.0,
) -> float:
    """Compute USD cost accurately using Decimal arithmetic without binary float noise."""
    in_cost = (Decimal(tokens_in) * Decimal(str(input_price_per_1m_tokens))) / _ONE_MILLION
    out_cost = (Decimal(tokens_out) * Decimal(str(output_price_per_1m_tokens))) / _ONE_MILLION
    total = (in_cost + out_cost + Decimal(str(request_price_usd))).quantize(
        _USD_QUANTUM, rounding=ROUND_HALF_UP
    )
    return float(total)


class ModelProviderError(RuntimeError):
    """Base error for model provider failures."""


class ProviderConfigurationError(ModelProviderError):
    """Raised when model role or provider configuration is invalid."""


class ProviderCallError(ModelProviderError):
    """Raised by a single provider attempt during execution."""

    def __init__(
        self,
        message: str,
        *,
        role: ModelRole,
        provider: str,
        model: str,
        error_code: str,
        status_code: int | None = None,
        retryable_fallback: bool = True,
    ) -> None:
        super().__init__(message)
        self.role = role
        self.provider = provider
        self.model = model
        self.error_code = error_code
        self.status_code = status_code
        self.retryable_fallback = retryable_fallback


class ProviderCreditExhaustedError(ProviderCallError):
    """Raised when an upstream provider reports exhausted quota/credit/billing balance."""


class ProviderRateLimitError(ProviderCallError):
    """Raised on HTTP 429 or explicit upstream throttling."""


class ProviderTimeoutError(ProviderCallError):
    """Raised when a model provider exceeds its configured role timeout."""


class ProviderUnavailableError(ProviderCallError):
    """Raised on 5xx upstream errors, connection failures, or malformed responses."""


class ProviderAuthError(ProviderCallError):
    """Raised on 401/403 authentication or authorization failures."""


class AllProvidersFailedError(ModelProviderError):
    """Raised when every configured provider in a role fallback chain fails."""

    def __init__(self, role: ModelRole, attempts: tuple[ProviderAttemptRecord, ...]) -> None:
        summary = ", ".join(f"{a.provider}/{a.model}:{a.error_code or 'failed'}" for a in attempts)
        super().__init__(f"All configured providers failed for role '{role}': {summary}")
        self.role = role
        self.attempts = attempts


class ModelUsage(BaseModel):
    """Token and USD cost accounting returned from every model provider call."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    tokens_in: int = Field(default=0, ge=0)
    tokens_out: int = Field(default=0, ge=0)
    total_tokens: int = Field(default=0, ge=0)
    cost_usd: float = Field(default=0.0, ge=0.0)
    usage_estimated: bool = False


class ProviderAttemptRecord(BaseModel):
    """Sanitized telemetry for a single provider attempt in a fallback chain."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    role: ModelRole
    provider: str
    model: str
    deployment_type: DeploymentType
    status: AttemptStatus
    latency_ms: float = Field(ge=0.0)
    error_code: str | None = None
    error_detail: str | None = None


class ProviderResponseMeta(BaseModel):
    """Execution provenance attached to every model call result."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    role: ModelRole
    provider_used: str
    model_used: str
    deployment_type: DeploymentType
    fallback_used: bool
    attempt_count: int = Field(ge=1)
    latency_ms: float = Field(ge=0.0)
    usage: ModelUsage
    attempts: tuple[ProviderAttemptRecord, ...]

    def to_metrics_status(self) -> Literal["success", "fallback"]:
        """Map outcome to RagRequestMetricsPayload.status."""
        return "fallback" if self.fallback_used else "success"

    def apply_to[R: "ProviderResponseMeta"](self, result: R) -> R:
        """Apply provenance metadata to a typed result without dictifying nested models."""
        return result.model_copy(
            update={
                "role": self.role,
                "provider_used": self.provider_used,
                "model_used": self.model_used,
                "deployment_type": self.deployment_type,
                "fallback_used": self.fallback_used,
                "attempt_count": self.attempt_count,
                "latency_ms": self.latency_ms,
                "usage": self.usage,
                "attempts": self.attempts,
            }
        )


class GenerationMessage(BaseModel):
    """Single prompt/conversation message passed to a generation model."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    role: Literal["system", "user", "assistant"]
    content: str = Field(min_length=1)


class GenerationRequest(BaseModel):
    """Input payload for the generation model role."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    messages: list[GenerationMessage] = Field(min_length=1)
    temperature: float = Field(default=0.1, ge=0.0, le=2.0)
    max_tokens: int = Field(default=1024, ge=1, le=32768)
    stop: tuple[str, ...] = ()
    json_mode: bool = False


class GenerationResult(ProviderResponseMeta):
    """Generated text response with provenance and cost/token accounting."""

    content: str
    finish_reason: str | None = None


class GenerationStreamChunk(BaseModel):
    """Incremental delta or terminal metadata chunk emitted during streaming generation (#257)."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    delta: str = ""
    finish_reason: str | None = None
    provider_used: str | None = None
    model_used: str | None = None
    fallback_used: bool = False
    attempt_count: int = Field(default=1, ge=1)
    usage: ModelUsage | None = None
    is_final: bool = False


class QueryRewriteRequest(BaseModel):
    """Input payload for conversational query rewriting & search expansion."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    question: str = Field(min_length=1, max_length=4000)
    history: tuple[GenerationMessage, ...] = ()
    preferred_language: LanguageCode | None = None
    max_expanded_queries: int = Field(default=3, ge=1, le=5)


class QueryRewriteResult(ProviderResponseMeta):
    """Normalized standalone retrieval query and multi-query expansions."""

    standalone_query: str = Field(min_length=1)
    search_queries: tuple[str, ...] = Field(min_length=1)
    detected_language: LanguageCode = "fr"
    is_follow_up: bool = False


class EmbeddingRequest(BaseModel):
    """Batch text embedding request."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    texts: tuple[str, ...] = Field(min_length=1)
    input_type: Literal["query", "passage"] = "passage"
    normalize: bool = True

    @field_validator("texts")
    @classmethod
    def _validate_non_empty_texts(cls, values: tuple[str, ...]) -> tuple[str, ...]:
        cleaned = tuple(item.strip() for item in values)
        if any(not item for item in cleaned):
            raise ValueError("EmbeddingRequest.texts cannot contain empty strings")
        return cleaned


class EmbeddingResult(ProviderResponseMeta):
    """Dense (and optional sparse lexical) embedding vectors with dimension & cost accounting."""

    vectors: tuple[tuple[float, ...], ...]
    dimensions: int = Field(ge=1)
    sparse_vectors: tuple[dict[int, float], ...] | None = None


class RerankRequest(BaseModel):
    """Cross-encoder reranking request for retrieved candidate chunks."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    query: str = Field(min_length=1, max_length=4000)
    documents: tuple[str, ...] = Field(min_length=1)
    top_n: int | None = Field(default=None, ge=1)


class RerankScoreItem(BaseModel):
    """Scored candidate document mapped back to its original input index."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    index: int = Field(ge=0)
    score: float = Field(ge=0.0, le=1.0)


class RerankResult(ProviderResponseMeta):
    """Ordered rerank scores (descending) with provenance and token/cost accounting."""

    results: tuple[RerankScoreItem, ...]


class VisionOCRBlock(BaseModel):
    """Single region transcribed by a vision-capable model with approximate 0..1 geometry."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    text: str = Field(min_length=1)
    x: float = Field(default=0.05, ge=0.0, le=1.0)
    y: float = Field(default=0.05, ge=0.0, le=1.0)
    width: float = Field(default=0.90, gt=0.0, le=1.0)
    height: float = Field(default=0.08, gt=0.0, le=1.0)
    block_type: Literal["heading", "text", "table", "caption"] = "text"


class VisionOCRRequest(BaseModel):
    """Base64-encoded page image OCR transcription request for low-confidence fallback (#271)."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    image_base64: str = Field(min_length=8)
    mime_type: Literal["image/jpeg", "image/png"] = "image/jpeg"
    language_hint: LanguageCode | None = None
    page_number: int = Field(default=1, ge=1)
    max_tokens: int = Field(default=1500, ge=64, le=8192)


class VisionOCRResult(ProviderResponseMeta):
    """Vision-transcribed text blocks with provenance and token/USD cost accounting."""

    blocks: tuple[VisionOCRBlock, ...]
    raw_text: str
    confidence: float = Field(default=0.85, ge=0.0, le=1.0)
