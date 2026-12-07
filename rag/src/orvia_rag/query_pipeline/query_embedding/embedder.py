"""Cached, index-verified query embedding service producing dense + sparse vectors (#243)."""

from __future__ import annotations

import time
from collections.abc import Sequence

from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding.models import SparseSource, SparseVector
from orvia_rag.model_providers.base import EmbeddingProvider, ProviderEntry
from orvia_rag.model_providers.embedding.providers import (
    FallbackEmbeddingClient,
    compute_lexical_sparse_weights,
)
from orvia_rag.model_providers.types import EmbeddingRequest
from orvia_rag.query_pipeline.query_embedding.models import (
    QueryEmbeddingBatchResult,
    QueryEmbeddingMismatchError,
    QueryEmbeddingVector,
)
from orvia_rag.query_pipeline.query_preprocessor.expander import (
    blend_weighted_dense_vectors,
    blend_weighted_sparse_vectors,
)
from orvia_rag.query_pipeline.query_preprocessor.models import QueryExpansionOutcome
from orvia_rag.query_pipeline.request_receiver.models import ResolvedCollection
from orvia_rag.support.cache.embedding_cache import CachedEmbeddingProvider
from orvia_rag.support.cache.store import CacheStore
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.embedding")


def _snapshot_cache_totals(client: FallbackEmbeddingClient) -> tuple[int, int] | None:
    hits = 0
    misses = 0
    found = False
    for entry in client.entries:
        if isinstance(entry.provider, CachedEmbeddingProvider):
            snap = entry.provider.metrics_snapshot()
            hits += snap.hits
            misses += snap.misses
            found = True
    return (hits, misses) if found else None


def _wrap_client_with_cache(
    client: FallbackEmbeddingClient,
    cache_store: CacheStore | None,
    ttl_seconds: int | None,
) -> FallbackEmbeddingClient:
    if cache_store is None:
        return client
    wrapped_entries: list[ProviderEntry[EmbeddingProvider]] = []
    for entry in client.entries:
        if isinstance(entry.provider, CachedEmbeddingProvider):
            wrapped_entries.append(entry)
        else:
            wrapped_entries.append(
                ProviderEntry(
                    target=entry.target,
                    provider=CachedEmbeddingProvider(
                        entry.provider,
                        cache=cache_store,
                        ttl_seconds=ttl_seconds,
                    ),
                )
            )
    return FallbackEmbeddingClient(client.chain_config, wrapped_entries)


class QueryEmbeddingService:
    """Embeds queries with model-index parity verification and Redis cache reuse (#243, #261)."""

    def __init__(
        self,
        embedding_client: FallbackEmbeddingClient,
        *,
        model_version: str = "v1",
        sparse_enabled: bool = True,
        expected_dimension: int | None = None,
        cache_store: CacheStore | None = None,
        cache_ttl_seconds: int | None = None,
    ) -> None:
        self._client = _wrap_client_with_cache(embedding_client, cache_store, cache_ttl_seconds)
        self.model_version = model_version.strip() or "v1"
        self.sparse_enabled = sparse_enabled
        self.expected_dimension = expected_dimension

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        embedding_client: FallbackEmbeddingClient,
        cache_store: CacheStore | None = None,
    ) -> QueryEmbeddingService:
        """Build QueryEmbeddingService from RagSettings."""
        return cls(
            embedding_client,
            model_version=settings.embedding_model_version,
            sparse_enabled=settings.embedding_sparse_enabled,
            expected_dimension=settings.default_embedding_dimension,
            cache_store=cache_store,
            cache_ttl_seconds=settings.cache_embedding_ttl_seconds,
        )

    def _validate_pre_embed_compatibility(
        self,
        collection: ResolvedCollection | None,
    ) -> tuple[str | None, int | None]:
        primary_model = self._client.chain_config.primary.model_name.strip()
        if collection is None:
            return None, self.expected_dimension

        index_model = collection.embedding_model.strip()
        if primary_model != index_model:
            raise QueryEmbeddingMismatchError(
                f"Query embedding model '{primary_model}' does not match index collection "
                f"'{collection.collection_name}' model '{index_model}'.",
                code="embedding_model_mismatch",
            )
        index_ver = collection.embedding_model_version.strip()
        if index_ver and self.model_version != index_ver:
            raise QueryEmbeddingMismatchError(
                f"Query embedding model version '{self.model_version}' does not match index "
                f"collection '{collection.collection_name}' version '{index_ver}'.",
                code="embedding_model_version_mismatch",
            )
        return index_model, collection.embedding_dimension

    async def embed_queries(
        self,
        queries: Sequence[str],
        *,
        collection: ResolvedCollection | None = None,
        expansion: QueryExpansionOutcome | None = None,
        request_id: str | None = None,
    ) -> QueryEmbeddingBatchResult:
        """Produce dense and sparse query vectors matching the target index model (#243)."""
        started = time.perf_counter()
        cleaned = [q.strip() for q in queries if q.strip()]
        if not cleaned:
            raise ValueError("queries must contain at least one non-empty query string")

        expected_model, expected_dim = self._validate_pre_embed_compatibility(collection)
        expansion_text = (
            " ".join(expansion.expanded_terms).strip()
            if (expansion is not None and expansion.was_expanded and expansion.expanded_terms)
            else None
        )

        request_texts = list(cleaned)
        if expansion_text and expansion_text not in request_texts:
            request_texts.append(expansion_text)

        before_cache = _snapshot_cache_totals(self._client)
        res = await self._client.embed(
            EmbeddingRequest(
                texts=tuple(request_texts),
                input_type="query",
                normalize=True,
            )
        )
        after_cache = _snapshot_cache_totals(self._client)

        if expected_model is not None and res.model_used.strip() != expected_model:
            col_name = collection.collection_name if collection else ""
            raise QueryEmbeddingMismatchError(
                f"Runtime embedding model '{res.model_used}' differs from index model "
                f"'{expected_model}' for collection '{col_name}'.",
                code="embedding_model_mismatch",
            )
        if expected_dim is not None and expected_dim > 0 and res.dimensions != expected_dim:
            raise QueryEmbeddingMismatchError(
                f"Query embedding dimension {res.dimensions} does not match index dimension "
                f"{expected_dim}.",
                code="embedding_dimension_mismatch",
            )

        if before_cache is not None and after_cache is not None:
            cache_hits = max(0, after_cache[0] - before_cache[0])
            cache_misses = max(0, after_cache[1] - before_cache[1])
        else:
            cache_hits = 0
            cache_misses = len(request_texts) if res.usage.tokens_in > 0 else 0

        exp_dense: tuple[float, ...] | None = None
        exp_sparse: dict[int, float] | None = None
        if expansion_text:
            exp_idx = request_texts.index(expansion_text)
            exp_dense = res.vectors[exp_idx]
            if res.sparse_vectors is not None and len(res.sparse_vectors) == len(request_texts):
                exp_sparse = res.sparse_vectors[exp_idx]
            else:
                exp_sparse = compute_lexical_sparse_weights(expansion_text)

        has_model_sparse = res.sparse_vectors is not None and len(res.sparse_vectors) == len(
            request_texts
        )
        items: list[QueryEmbeddingVector] = []
        all_cached = cache_misses == 0 and cache_hits > 0
        for idx, q_text in enumerate(cleaned):
            dense_vec = res.vectors[idx]
            if exp_dense is not None and expansion is not None:
                dense_vec = blend_weighted_dense_vectors(
                    dense_vec,
                    exp_dense,
                    original_weight=expansion.original_weight,
                    expansion_weight=expansion.term_weight,
                )

            sparse_vec: SparseVector | None = None
            if self.sparse_enabled:
                if has_model_sparse and res.sparse_vectors is not None:
                    raw_sparse = dict(res.sparse_vectors[idx])
                else:
                    raw_sparse = compute_lexical_sparse_weights(q_text)
                if exp_sparse is not None and expansion is not None:
                    raw_sparse = blend_weighted_sparse_vectors(
                        raw_sparse,
                        exp_sparse,
                        original_weight=expansion.original_weight,
                        expansion_weight=expansion.term_weight,
                    )
                sparse_vec = SparseVector.from_weights(raw_sparse)

            sparse_source: SparseSource = (
                "none"
                if not self.sparse_enabled
                else ("model" if has_model_sparse else "lexical_fallback")
            )
            items.append(
                QueryEmbeddingVector(
                    query_text=q_text,
                    dense_vector=dense_vec,
                    sparse_vector=sparse_vec,
                    embedding_model=res.model_used,
                    embedding_model_version=self.model_version,
                    embedding_dimension=res.dimensions,
                    provider_used=res.provider_used,
                    sparse_source=sparse_source,
                    cache_hit=all_cached,
                )
            )

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        final_sparse_source: SparseSource = (
            "none"
            if not self.sparse_enabled
            else ("model" if has_model_sparse else "lexical_fallback")
        )
        _logger.info(
            "Embedded query batch",
            extra={
                "request_id": request_id or get_request_id(),
                "stage": "query_embedding",
                "result": "ok",
                "query_count": len(items),
                "collection": collection.collection_name if collection else None,
                "embedding_model": res.model_used,
                "embedding_model_version": self.model_version,
                "embedding_dimension": res.dimensions,
                "provider_used": res.provider_used,
                "sparse_source": final_sparse_source,
                "cache_hits": cache_hits,
                "cache_misses": cache_misses,
                "tokens_in": res.usage.tokens_in,
                "cost_usd": res.usage.cost_usd,
                "duration_ms": elapsed_ms,
            },
        )
        return QueryEmbeddingBatchResult(
            items=tuple(items),
            embedding_model=res.model_used,
            embedding_model_version=self.model_version,
            embedding_dimension=res.dimensions,
            provider_used=res.provider_used,
            sparse_source=final_sparse_source,
            cache_hits=cache_hits,
            cache_misses=cache_misses,
            tokens_in=res.usage.tokens_in,
            cost_usd=res.usage.cost_usd,
            elapsed_ms=elapsed_ms,
        )

    async def embed_query(
        self,
        query: str,
        *,
        collection: ResolvedCollection | None = None,
        expansion: QueryExpansionOutcome | None = None,
        request_id: str | None = None,
    ) -> QueryEmbeddingVector:
        """Convenience wrapper embedding a single query string."""
        batch = await self.embed_queries(
            [query],
            collection=collection,
            expansion=expansion,
            request_id=request_id,
        )
        return batch.items[0]
