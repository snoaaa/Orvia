"""Batched, cached, CPU/GPU-configurable chunk embedding service (#232, #261)."""

from __future__ import annotations

import time
from collections.abc import Sequence

from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding.models import (
    ChunkEmbeddingResult,
    EmbeddedChunk,
    SparseSource,
    SparseVector,
)
from orvia_rag.indexing_pipeline.chunking.models import DocumentChunk
from orvia_rag.indexing_pipeline.worker.models import PermanentJobError
from orvia_rag.model_providers.embedding.providers import (
    DOCUMENT_SPARSE_MAX_TERMS,
    FallbackEmbeddingClient,
    compute_lexical_sparse_weights,
    resolve_onnx_execution_providers,
)
from orvia_rag.model_providers.types import EmbeddingRequest
from orvia_rag.support.cache.embedding_cache import CachedEmbeddingProvider
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.indexing.chunk_embedding")


class EmbeddingDimensionMismatchError(PermanentJobError):
    """Non-retryable failure raised when live vector dimensions drift from collection schema."""

    def __init__(self, *, expected: int, actual: int, model_name: str) -> None:
        super().__init__(
            f"Embedding dimension mismatch for '{model_name}': expected {expected}, got {actual}.",
            error_code="RAG_EMBEDDING_DIMENSION_MISMATCH",
        )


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


class ChunkEmbeddingService:
    """Embeds chunks in configured batches with cache reuse and model-change provenance (#232)."""

    def __init__(
        self,
        embedding_client: FallbackEmbeddingClient,
        *,
        batch_size: int = 32,
        device: str = "cpu",
        model_version: str = "v1",
        sparse_enabled: bool = True,
        expected_dimension: int | None = None,
    ) -> None:
        if batch_size < 1:
            raise ValueError("batch_size must be >= 1")
        self._client = embedding_client
        self.batch_size = batch_size
        self.device = device
        self.model_version = model_version.strip() or "v1"
        self.sparse_enabled = sparse_enabled
        self.expected_dimension = expected_dimension
        self.execution_providers = tuple(resolve_onnx_execution_providers(device))

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        embedding_client: FallbackEmbeddingClient,
    ) -> ChunkEmbeddingService:
        """Build a ChunkEmbeddingService from RagSettings runtime flags."""
        return cls(
            embedding_client,
            batch_size=settings.embedding_batch_size,
            device=settings.embedding_device,
            model_version=settings.embedding_model_version,
            sparse_enabled=settings.embedding_sparse_enabled,
            expected_dimension=settings.default_embedding_dimension,
        )

    async def embed_chunks(
        self,
        chunks: Sequence[DocumentChunk],
        *,
        expected_dimension: int | None = None,
    ) -> ChunkEmbeddingResult:
        """Compute dense (and optional sparse) vectors for chunks in configured batches."""
        started = time.perf_counter()
        target_cfg = self._client.chain_config.primary
        required_dim = (
            expected_dimension if expected_dimension is not None else self.expected_dimension
        )

        if not chunks:
            return ChunkEmbeddingResult(
                items=[],
                embedding_model=target_cfg.model_name,
                embedding_model_version=self.model_version,
                embedding_dimension=required_dim or 0,
                provider_used=target_cfg.provider,
                sparse_source="none" if not self.sparse_enabled else "model",
                device_requested=self.device,
                execution_providers=self.execution_providers,
                batch_count=0,
            )

        before_cache = _snapshot_cache_totals(self._client)
        items: list[EmbeddedChunk] = []
        batch_count = 0
        total_tokens = 0
        total_cost = 0.0
        actual_dim = 0
        model_used = target_cfg.model_name
        provider_used = target_cfg.provider
        seen_model_sparse = True
        any_fallback_sparse = False

        for start in range(0, len(chunks), self.batch_size):
            batch_chunks = chunks[start : start + self.batch_size]
            batch_count += 1
            texts = tuple(chunk.text for chunk in batch_chunks)
            res = await self._client.embed(
                EmbeddingRequest(texts=texts, input_type="passage", normalize=True)
            )
            if actual_dim == 0:
                actual_dim = res.dimensions
                if required_dim is not None and actual_dim != required_dim:
                    raise EmbeddingDimensionMismatchError(
                        expected=required_dim,
                        actual=actual_dim,
                        model_name=res.model_used,
                    )
            elif res.dimensions != actual_dim:
                raise EmbeddingDimensionMismatchError(
                    expected=actual_dim,
                    actual=res.dimensions,
                    model_name=res.model_used,
                )

            model_used = res.model_used
            provider_used = res.provider_used
            total_tokens += res.usage.tokens_in
            total_cost = round(total_cost + res.usage.cost_usd, 8)

            model_sparse = res.sparse_vectors
            if model_sparse is None or len(model_sparse) != len(batch_chunks):
                seen_model_sparse = False

            for idx, (chunk, dense_vec) in enumerate(zip(batch_chunks, res.vectors, strict=True)):
                sparse_vec: SparseVector | None = None
                if self.sparse_enabled:
                    if model_sparse is not None and len(model_sparse) == len(batch_chunks):
                        sparse_vec = SparseVector.from_weights(model_sparse[idx])
                    else:
                        any_fallback_sparse = True
                        sparse_vec = SparseVector.from_weights(
                            compute_lexical_sparse_weights(
                                chunk.text, max_terms=DOCUMENT_SPARSE_MAX_TERMS
                            )
                        )
                items.append(
                    EmbeddedChunk(
                        chunk=chunk,
                        dense_vector=dense_vec,
                        sparse_vector=sparse_vec,
                        embedding_model=model_used,
                        embedding_model_version=self.model_version,
                        embedding_dimension=actual_dim,
                        provider_used=provider_used,
                    )
                )

        after_cache = _snapshot_cache_totals(self._client)
        if before_cache is not None and after_cache is not None:
            cache_hits = max(0, after_cache[0] - before_cache[0])
            cache_misses = max(0, after_cache[1] - before_cache[1])
        else:
            cache_hits = 0
            cache_misses = len(chunks) if total_tokens > 0 else 0

        sparse_source: SparseSource
        if not self.sparse_enabled:
            sparse_source = "none"
        elif seen_model_sparse and not any_fallback_sparse:
            sparse_source = "model"
        else:
            sparse_source = "lexical_fallback"

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        _logger.info(
            "Embedded document chunks in batches",
            extra={
                "request_id": get_request_id(),
                "stage": "chunk_embedding",
                "result": "ok",
                "chunk_count": len(items),
                "batch_count": batch_count,
                "batch_size": self.batch_size,
                "embedding_model": model_used,
                "embedding_model_version": self.model_version,
                "embedding_dimension": actual_dim,
                "provider_used": provider_used,
                "sparse_source": sparse_source,
                "device_requested": self.device,
                "cache_hits": cache_hits,
                "cache_misses": cache_misses,
                "tokens_in": total_tokens,
                "cost_usd": total_cost,
                "duration_ms": elapsed_ms,
            },
        )
        return ChunkEmbeddingResult(
            items=items,
            embedding_model=model_used,
            embedding_model_version=self.model_version,
            embedding_dimension=actual_dim,
            provider_used=provider_used,
            sparse_source=sparse_source,
            device_requested=self.device,
            execution_providers=self.execution_providers,
            batch_count=batch_count,
            cache_hits=cache_hits,
            cache_misses=cache_misses,
            tokens_in=total_tokens,
            cost_usd=total_cost,
            elapsed_ms=elapsed_ms,
        )
