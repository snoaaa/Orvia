"""Reranker model role providers: OpenAI-compatible/Jina/Cohere, self-hosted TEI, Fake."""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from typing import Any

import httpx

from orvia_rag.model_providers.base import (
    ProviderEntry,
    RerankerProvider,
    build_initial_meta,
    build_usage,
    execute_with_fallback,
)
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.http_helpers import build_auth_headers, post_json, post_json_any
from orvia_rag.model_providers.types import (
    ProviderConfigurationError,
    ProviderUnavailableError,
    RerankRequest,
    RerankResult,
    RerankScoreItem,
    estimate_tokens,
)


def _normalize_rerank_score(raw_score: float) -> float:
    if not math.isfinite(raw_score):
        raise ValueError("Rerank score must be finite")
    if 0.0 <= raw_score <= 1.0:
        return raw_score
    # Convert unbounded cross-encoder logits (e.g., BGE/TEI logits) smoothly into [0, 1].
    if raw_score >= 0:
        return 1.0 / (1.0 + math.exp(-raw_score))
    exp_x = math.exp(raw_score)
    return exp_x / (1.0 + exp_x)


def _finalize_rerank_items(
    raw_items: Sequence[tuple[int, float]],
    *,
    doc_count: int,
    top_n: int | None,
    target: ModelTargetConfig,
) -> tuple[RerankScoreItem, ...]:
    items: list[RerankScoreItem] = []
    seen: set[int] = set()
    for idx, score in raw_items:
        if idx < 0 or idx >= doc_count or idx in seen:
            raise ProviderUnavailableError(
                f"{target.provider}/{target.model_name} returned invalid rerank index {idx}",
                role="reranker",
                provider=target.provider,
                model=target.model_name,
                error_code="INVALID_RERANK_INDEX",
            )
        seen.add(idx)
        try:
            normalized = _normalize_rerank_score(score)
        except ValueError as exc:
            raise ProviderUnavailableError(
                f"{target.provider}/{target.model_name} returned non-finite rerank score",
                role="reranker",
                provider=target.provider,
                model=target.model_name,
                error_code="INVALID_RERANK_SCORE",
            ) from exc
        items.append(RerankScoreItem(index=idx, score=normalized))

    items.sort(key=lambda item: (-item.score, item.index))
    limit = top_n if top_n is not None else len(items)
    return tuple(items[:limit])


def _estimate_rerank_tokens(request: RerankRequest) -> int:
    return estimate_tokens(request.query) + sum(estimate_tokens(doc) for doc in request.documents)


class OpenAICompatibleRerankerProvider:
    """Remote Jina/Cohere/SiliconFlow or self-hosted vLLM/Infinity /rerank adapter."""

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

    async def rerank(self, request: RerankRequest) -> RerankResult:
        headers = build_auth_headers(self.target, role="reranker", require_api_key=True)
        default_path = "/v2/rerank" if self.target.provider == "cohere" else "/rerank"
        endpoint_path = str(self.target.extra_params.get("endpoint_path", default_path))
        url = f"{self.target.base_url}{endpoint_path}"

        payload: dict[str, Any] = {
            **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
            "model": self.target.model_name,
            "query": request.query,
            "documents": list(request.documents),
        }
        if request.top_n is not None:
            payload["top_n"] = min(request.top_n, len(request.documents))

        data = await post_json(
            self._client,
            url=url,
            payload=payload,
            target=self.target,
            role="reranker",
            headers=headers,
            fallback_on_auth_error=self._fallback_on_auth_error,
        )
        raw_results = data.get("results")
        if not isinstance(raw_results, list) or not raw_results:
            raise ProviderUnavailableError(
                f"{self.target.provider}/{self.target.model_name} returned empty rerank results",
                role="reranker",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_RERANK_RESULTS",
            )

        pairs: list[tuple[int, float]] = []
        for entry in raw_results:
            if not isinstance(entry, dict):
                raise ProviderUnavailableError(
                    f"{self.target.provider}/{self.target.model_name} invalid rerank item shape",
                    role="reranker",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="INVALID_RERANK_SHAPE",
                )
            idx = entry.get("index")
            score = entry.get("relevance_score", entry.get("score"))
            if not isinstance(idx, int) or not isinstance(score, (int, float)):
                raise ProviderUnavailableError(
                    f"{self.target.provider}/{self.target.model_name} missing score/index",
                    role="reranker",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="INVALID_RERANK_SHAPE",
                )
            pairs.append((idx, float(score)))

        finalized = _finalize_rerank_items(
            pairs,
            doc_count=len(request.documents),
            top_n=request.top_n,
            target=self.target,
        )

        raw_usage = data.get("usage")
        if isinstance(raw_usage, dict) and isinstance(raw_usage.get("total_tokens"), int):
            tokens_in = max(0, int(raw_usage["total_tokens"]))
            estimated = False
        else:
            tokens_in = _estimate_rerank_tokens(request)
            estimated = True

        usage = build_usage(
            target=self.target, tokens_in=tokens_in, tokens_out=0, usage_estimated=estimated
        )
        base_meta = build_initial_meta("reranker", self.target, usage)
        return RerankResult(**base_meta.model_dump(), results=finalized)


class TeiRerankerProvider:
    """Self-hosted HuggingFace Text Embeddings Inference (TEI) /rerank adapter."""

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

    async def rerank(self, request: RerankRequest) -> RerankResult:
        headers = build_auth_headers(self.target, role="reranker", require_api_key=False)
        endpoint_path = str(self.target.extra_params.get("endpoint_path", "/rerank"))
        url = f"{self.target.base_url}{endpoint_path}"
        payload: dict[str, Any] = {
            **{k: v for k, v in self.target.extra_params.items() if k != "endpoint_path"},
            "query": request.query,
            "texts": list(request.documents),
            "return_text": False,
        }
        data = await post_json_any(
            self._client,
            url=url,
            payload=payload,
            target=self.target,
            role="reranker",
            headers=headers,
            fallback_on_auth_error=self._fallback_on_auth_error,
        )
        if not isinstance(data, list) or not data:
            raise ProviderUnavailableError(
                f"tei/{self.target.model_name} returned empty or non-list rerank payload",
                role="reranker",
                provider=self.target.provider,
                model=self.target.model_name,
                error_code="EMPTY_RERANK_RESULTS",
            )

        pairs: list[tuple[int, float]] = []
        for entry in data:
            if not isinstance(entry, dict):
                raise ProviderUnavailableError(
                    f"tei/{self.target.model_name} invalid rerank item shape",
                    role="reranker",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="INVALID_RERANK_SHAPE",
                )
            idx = entry.get("index")
            score = entry.get("score")
            if not isinstance(idx, int) or not isinstance(score, (int, float)):
                raise ProviderUnavailableError(
                    f"tei/{self.target.model_name} missing score/index",
                    role="reranker",
                    provider=self.target.provider,
                    model=self.target.model_name,
                    error_code="INVALID_RERANK_SHAPE",
                )
            pairs.append((idx, float(score)))

        finalized = _finalize_rerank_items(
            pairs,
            doc_count=len(request.documents),
            top_n=request.top_n,
            target=self.target,
        )
        tokens_in = _estimate_rerank_tokens(request)
        usage = build_usage(
            target=self.target, tokens_in=tokens_in, tokens_out=0, usage_estimated=True
        )
        base_meta = build_initial_meta("reranker", self.target, usage)
        return RerankResult(**base_meta.model_dump(), results=finalized)


class FakeRerankerProvider:
    """Deterministic fake reranker computing lexical overlap scores or invoking custom scorer."""

    def __init__(
        self,
        target: ModelTargetConfig,
        *,
        scorer: Callable[[str, str], float] | None = None,
        error_to_raise: Exception | None = None,
    ) -> None:
        self.target = target
        self._scorer = scorer
        self._error_to_raise = error_to_raise
        self.calls: list[RerankRequest] = []

    async def rerank(self, request: RerankRequest) -> RerankResult:
        self.calls.append(request)
        if self._error_to_raise is not None:
            raise self._error_to_raise

        query_terms = {w.lower() for w in request.query.split() if w.strip()}
        pairs: list[tuple[int, float]] = []
        for idx, doc in enumerate(request.documents):
            if self._scorer is not None:
                score = float(self._scorer(request.query, doc))
            else:
                doc_terms = {w.lower() for w in doc.split() if w.strip()}
                overlap = len(query_terms & doc_terms)
                score = overlap / max(1, len(query_terms))
            pairs.append((idx, score))

        finalized = _finalize_rerank_items(
            pairs,
            doc_count=len(request.documents),
            top_n=request.top_n,
            target=self.target,
        )
        tokens_in = _estimate_rerank_tokens(request)
        usage = build_usage(
            target=self.target, tokens_in=tokens_in, tokens_out=0, usage_estimated=False
        )
        base_meta = build_initial_meta("reranker", self.target, usage)
        return RerankResult(**base_meta.model_dump(), results=finalized)


class FallbackRerankerClient:
    """Executes reranking across a configured primary + fallback chain."""

    def __init__(
        self,
        chain_config: ModelRoleChainConfig,
        entries: Sequence[ProviderEntry[RerankerProvider]],
    ) -> None:
        self.chain_config = chain_config
        self._entries = tuple(entries)

    async def rerank(self, request: RerankRequest) -> RerankResult:
        """Score documents with automatic fallback, provenance, and token/cost accounting."""
        return await execute_with_fallback(
            role="reranker",
            chain_config=self.chain_config,
            entries=self._entries,
            invoke=lambda provider: provider.rerank(request),
        )
