"""Embedding model role providers: OpenAI-compatible (OpenAI/Jina/vLLM), Ollama, TEI, Fake."""

from __future__ import annotations

import hashlib
import math
from collections.abc import Iterator, Sequence
from typing import Any

import httpx

from orvia_rag.model_providers.base import (
    EmbeddingProvider,
    ProviderEntry,
    build_initial_meta,
    build_usage,
    execute_with_fallback,
)
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.http_helpers import build_auth_headers, post_json, post_json_any
from orvia_rag.model_providers.types import (
    EmbeddingRequest,
    EmbeddingResult,
    ProviderConfigurationError,
    ProviderUnavailableError,
    estimate_tokens,
)


def _iter_batches[T](items: Sequence[T], batch_size: int) -> Iterator[Sequence[T]]:
    for start in range(0, len(items), batch_size):
        yield items[start : start + batch_size]


def _normalize_vector(
    raw: Sequence[float],
    *,
    normalize: bool,
    target: ModelTargetConfig,
) -> tuple[float, ...]:
    floats = [float(v) for v in raw]
    if not floats or any(not math.isfinite(v) for v in floats):
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} returned empty or non-finite vector",
            role="embedding",
            provider=target.provider,
            model=target.model_name,
            error_code="INVALID_EMBEDDING_VECTOR",
        )
    if not normalize:
        return tuple(floats)
    norm = math.sqrt(sum(v * v for v in floats))
    if norm == 0.0:
        return tuple(floats)
    return tuple(v / norm for v in floats)


def _validate_consistent_dimensions(
    vectors: list[tuple[float, ...]],
    *,
    target: ModelTargetConfig,
) -> int:
    dims = {len(vec) for vec in vectors}
    if len(dims) != 1:
        raise ProviderUnavailableError(
            f"{target.provider}/{target.model_name} inconsistent vector dims: {sorted(dims)}",
            role="embedding",
            provider=target.provider,
            model=target.model_name,
            error_code="INCONSISTENT_DIMENSIONS",
        )
    return next(iter(dims))


class OpenAICompatibleEmbeddingProvider:
    """Remote OpenAI/Jina/OpenRouter or self-hosted vLLM/Infinity /embeddings adapter."""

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

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        headers = build_auth_headers(self.target, role="embedding", require_api_key=True)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/embeddings"))
        url = f"{self.target.base_url}{endpoint_path}"

        vectors: list[tuple[float, ...]] = []
        total_tokens_in = 0
        estimated = False

        for batch in _iter_batches(request.texts, self.target.batch_size):
            payload: dict[str, Any] = {
                **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
                "model": self.target.model_name,
                "input": list(batch),
            }
            data = await post_json(
                self._client,
                url=url,
                payload=payload,
                target=self.target,
                role="embedding",
                headers=headers,
                fallback_on_auth_error=self._fallback_on_auth_error,
            )
            items = data.get("data")
            if not isinstance(items, list) or len(items) != len(batch):
                raise ProviderUnavailableError(
                    f"{self.target.provider}/{self.target.model_name} embedding count mismatch",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="EMBEDDING_COUNT_MISMATCH",
                )
            dict_items = [item for item in items if isinstance(item, dict)]
            if len(dict_items) != len(batch) or any(
                not isinstance(item.get("index"), int) or isinstance(item.get("index"), bool)
                for item in dict_items
            ):
                raise ProviderUnavailableError(
                    f"{self.target.provider}/{self.target.model_name} malformed embedding items",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="INVALID_EMBEDDING_SHAPE",
                )
            ordered = sorted(dict_items, key=lambda item: int(item["index"]))
            if [int(item["index"]) for item in ordered] != list(range(len(batch))):
                raise ProviderUnavailableError(
                    f"{self.target.provider}/{self.target.model_name} duplicate/missing indices",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="INVALID_EMBEDDING_SHAPE",
                )
            for item in ordered:
                raw_vec = item.get("embedding")
                if not isinstance(raw_vec, list):
                    raise ProviderUnavailableError(
                        f"{self.target.provider}/{self.target.model_name} missing embedding array",
                        role="embedding",
                        provider=self.target.provider,
                        model=self.target.model_name,
                        error_code="INVALID_EMBEDDING_SHAPE",
                    )
                vectors.append(
                    _normalize_vector(raw_vec, normalize=request.normalize, target=self.target)
                )

            raw_usage = data.get("usage")
            if isinstance(raw_usage, dict) and isinstance(raw_usage.get("prompt_tokens"), int):
                total_tokens_in += max(0, int(raw_usage["prompt_tokens"]))
            else:
                estimated = True
                total_tokens_in += sum(estimate_tokens(txt) for txt in batch)

        dimensions = _validate_consistent_dimensions(vectors, target=self.target)
        usage = build_usage(
            target=self.target,
            tokens_in=total_tokens_in,
            tokens_out=0,
            usage_estimated=estimated,
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=dimensions,
        )


class OllamaEmbeddingProvider:
    """Self-hosted Ollama /api/embed batch embedding adapter."""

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

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        headers = build_auth_headers(self.target, role="embedding", require_api_key=False)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/api/embed"))
        url = f"{self.target.base_url}{endpoint_path}"
        vectors: list[tuple[float, ...]] = []
        total_tokens_in = 0
        estimated = False

        for batch in _iter_batches(request.texts, self.target.batch_size):
            payload: dict[str, Any] = {
                **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
                "model": self.target.model_name,
                "input": list(batch),
            }
            data = await post_json(
                self._client,
                url=url,
                payload=payload,
                target=self.target,
                role="embedding",
                headers=headers,
                fallback_on_auth_error=self._fallback_on_auth_error,
            )
            raw_vectors = data.get("embeddings")
            if not isinstance(raw_vectors, list) or len(raw_vectors) != len(batch):
                raise ProviderUnavailableError(
                    f"ollama/{self.target.model_name} returned mismatched embedding count",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="EMBEDDING_COUNT_MISMATCH",
                )
            for raw_vec in raw_vectors:
                if not isinstance(raw_vec, list):
                    raise ProviderUnavailableError(
                        f"ollama/{self.target.model_name} returned non-list vector",
                        role="embedding",
                        provider=self.target.provider,
                        model=self.target.model_name,
                        error_code="INVALID_EMBEDDING_SHAPE",
                    )
                vectors.append(
                    _normalize_vector(raw_vec, normalize=request.normalize, target=self.target)
                )

            raw_count = data.get("prompt_eval_count")
            if isinstance(raw_count, int):
                total_tokens_in += max(0, raw_count)
            else:
                estimated = True
                total_tokens_in += sum(estimate_tokens(txt) for txt in batch)

        dimensions = _validate_consistent_dimensions(vectors, target=self.target)
        usage = build_usage(
            target=self.target,
            tokens_in=total_tokens_in,
            tokens_out=0,
            usage_estimated=estimated,
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=dimensions,
        )


class TeiEmbeddingProvider:
    """Self-hosted HuggingFace Text Embeddings Inference (TEI) /embed adapter."""

    def __init__(
        self,
        target: ModelTargetConfig,
        http_client: httpx.AsyncClient,
        *,
        fallback_on_auth_error: bool = True,
    ) -> None:
        if not target.base_url:
            raise ProviderConfigurationError(f"tei/{target.model_name} requires base_url")
        self.target = target
        self._client = http_client
        self._fallback_on_auth_error = fallback_on_auth_error

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        headers = build_auth_headers(self.target, role="embedding", require_api_key=False)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/embed"))
        url = f"{self.target.base_url}{endpoint_path}"
        vectors: list[tuple[float, ...]] = []
        total_tokens_in = 0

        for batch in _iter_batches(request.texts, self.target.batch_size):
            payload: dict[str, Any] = {
                **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
                "inputs": list(batch),
                "normalize": request.normalize,
            }
            data = await post_json_any(
                self._client,
                url=url,
                payload=payload,
                target=self.target,
                role="embedding",
                headers=headers,
                fallback_on_auth_error=self._fallback_on_auth_error,
            )
            if not isinstance(data, list) or len(data) != len(batch):
                raise ProviderUnavailableError(
                    f"tei/{self.target.model_name} returned unexpected /embed payload",
                    role="embedding",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="EMBEDDING_COUNT_MISMATCH",
                )
            for raw_vec in data:
                if not isinstance(raw_vec, list):
                    raise ProviderUnavailableError(
                        f"tei/{self.target.model_name} returned non-list vector",
                        role="embedding",
                        provider=self.target.provider,
                        model=self.target.model_name,
                        error_code="INVALID_EMBEDDING_SHAPE",
                    )
                vectors.append(
                    _normalize_vector(raw_vec, normalize=request.normalize, target=self.target)
                )
            total_tokens_in += sum(estimate_tokens(txt) for txt in batch)

        dimensions = _validate_consistent_dimensions(vectors, target=self.target)
        usage = build_usage(
            target=self.target,
            tokens_in=total_tokens_in,
            tokens_out=0,
            usage_estimated=True,
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=dimensions,
        )


class FakeEmbeddingProvider:
    """Deterministic fake embedding provider hashing text into fixed-dimension vectors."""

    def __init__(
        self,
        target: ModelTargetConfig,
        *,
        dimensions: int = 8,
        error_to_raise: Exception | None = None,
    ) -> None:
        self.target = target
        self._dimensions = dimensions
        self._error_to_raise = error_to_raise
        self.calls: list[EmbeddingRequest] = []

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        self.calls.append(request)
        if self._error_to_raise is not None:
            raise self._error_to_raise

        vectors: list[tuple[float, ...]] = []
        for text in request.texts:
            digest = hashlib.sha256(f"{self.target.model_name}:{text}".encode()).digest()
            raw = [
                (int.from_bytes(digest[(i * 2) % 32 : ((i * 2) % 32) + 2], "big") / 65535.0) - 0.5
                for i in range(self._dimensions)
            ]
            vectors.append(_normalize_vector(raw, normalize=request.normalize, target=self.target))

        tokens_in = sum(estimate_tokens(txt) for txt in request.texts)
        usage = build_usage(
            target=self.target, tokens_in=tokens_in, tokens_out=0, usage_estimated=False
        )
        base_meta = build_initial_meta("embedding", self.target, usage)
        return EmbeddingResult(
            **base_meta.model_dump(),
            vectors=tuple(vectors),
            dimensions=self._dimensions,
        )


class FallbackEmbeddingClient:
    """Executes embedding calls across a configured primary + fallback chain."""

    def __init__(
        self,
        chain_config: ModelRoleChainConfig,
        entries: Sequence[ProviderEntry[EmbeddingProvider]],
    ) -> None:
        self.chain_config = chain_config
        self._entries = tuple(entries)

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        """Compute embeddings with automatic fallback, provenance, and token/cost accounting."""
        return await execute_with_fallback(
            role="embedding",
            chain_config=self.chain_config,
            entries=self._entries,
            invoke=lambda provider: provider.embed(request),
        )
