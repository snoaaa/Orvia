"""Dense-weighted Reciprocal Rank Fusion across dense & sparse channels (#246)."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Sequence
from dataclasses import dataclass

from orvia_rag.contracts import AccessFilter
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding.models import SparseVector
from orvia_rag.query_pipeline.request_receiver.models import hash_access_filter
from orvia_rag.query_pipeline.retrieval.dense import DenseRetriever, _has_active_acl
from orvia_rag.query_pipeline.retrieval.models import RetrievedChunkCandidate
from orvia_rag.query_pipeline.retrieval.sparse import SparseRetriever
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.retrieval.fusion")


@dataclass(slots=True, frozen=True)
class HybridFusionResult:
    """Output produced by hybrid dense + sparse RRF retrieval (#246)."""

    collection_name: str
    candidates: tuple[RetrievedChunkCandidate, ...]
    dense_count: int
    sparse_count: int
    both_channels_count: int
    elapsed_ms: float
    access_filter_sha256: str
    dense_ms: float = 0.0
    sparse_ms: float = 0.0
    fusion_ms: float = 0.0


def _normalize_weights(dense_weight: float, sparse_weight: float) -> tuple[float, float]:
    d = max(0.0, float(dense_weight))
    s = max(0.0, float(sparse_weight))
    total = d + s
    if total <= 0.0:
        return 0.70, 0.30
    return d / total, s / total


def fuse_dense_and_sparse_rrf(
    *,
    dense_candidates: Sequence[RetrievedChunkCandidate],
    sparse_candidates: Sequence[RetrievedChunkCandidate],
    rrf_k: int = 60,
    dense_weight: float = 0.70,
    sparse_weight: float = 0.30,
    top_k: int = 40,
) -> tuple[RetrievedChunkCandidate, ...]:
    """Fuse dense and sparse rankings via weighted RRF without duplicates (#246).

    Dense weight defaults to 0.70 vs 0.30 sparse so cross-lingual FR->EN semantic
    recall is preserved while dual-channel hits naturally surface first.
    """
    k = max(1, int(rrf_k))
    w_dense, w_sparse = _normalize_weights(dense_weight, sparse_weight)
    limit = max(1, int(top_k))

    merged: dict[str, RetrievedChunkCandidate] = {}
    rrf_scores: dict[str, float] = {}

    for rank, cand in enumerate(dense_candidates):
        existing = merged.get(cand.chunk_id)
        d_score = cand.dense_score if cand.dense_score is not None else cand.score
        d_rank = cand.dense_rank if cand.dense_rank is not None else rank
        if existing is None:
            merged[cand.chunk_id] = cand.with_scores(dense_score=d_score, dense_rank=d_rank)
            rrf_scores[cand.chunk_id] = w_dense / (k + rank + 1)
        elif existing.dense_rank is None or rank < existing.dense_rank:
            # Keep the strongest dense observation and only count dense RRF once per chunk_id.
            if existing.dense_rank is None:
                rrf_scores[cand.chunk_id] = rrf_scores.get(cand.chunk_id, 0.0) + (
                    w_dense / (k + rank + 1)
                )
            else:
                prev_contrib = w_dense / (k + existing.dense_rank + 1)
                new_contrib = w_dense / (k + rank + 1)
                rrf_scores[cand.chunk_id] += max(0.0, new_contrib - prev_contrib)
            merged_sub = tuple(
                sorted(set(existing.sub_query_indices) | set(cand.sub_query_indices))
            )
            merged[cand.chunk_id] = existing.with_scores(
                dense_score=max(d_score, existing.dense_score or float("-inf")),
                dense_rank=min(d_rank, existing.dense_rank)
                if existing.dense_rank is not None
                else d_rank,
                sub_query_indices=merged_sub,
            )

    for rank, cand in enumerate(sparse_candidates):
        existing = merged.get(cand.chunk_id)
        s_score = cand.sparse_score if cand.sparse_score is not None else cand.score
        s_rank = cand.sparse_rank if cand.sparse_rank is not None else rank
        if existing is None:
            merged[cand.chunk_id] = cand.with_scores(sparse_score=s_score, sparse_rank=s_rank)
            rrf_scores[cand.chunk_id] = w_sparse / (k + rank + 1)
        else:
            if existing.sparse_rank is None:
                rrf_scores[cand.chunk_id] = rrf_scores.get(cand.chunk_id, 0.0) + (
                    w_sparse / (k + rank + 1)
                )
                best_s_rank = s_rank
                best_s_score = s_score
            else:
                prev_contrib = w_sparse / (k + existing.sparse_rank + 1)
                new_contrib = w_sparse / (k + rank + 1)
                if new_contrib > prev_contrib:
                    rrf_scores[cand.chunk_id] += new_contrib - prev_contrib
                best_s_rank = min(s_rank, existing.sparse_rank)
                best_s_score = max(s_score, existing.sparse_score or float("-inf"))
            merged_sub = tuple(
                sorted(set(existing.sub_query_indices) | set(cand.sub_query_indices))
            )
            merged[cand.chunk_id] = existing.with_scores(
                sparse_score=best_s_score,
                sparse_rank=best_s_rank,
                sub_query_indices=merged_sub,
            )

    scored: list[RetrievedChunkCandidate] = []
    for chunk_id, cand in merged.items():
        fused = round(rrf_scores[chunk_id], 8)
        scored.append(cand.with_scores(score=fused, fused_score=fused))

    scored.sort(
        key=lambda c: (
            -(c.fused_score or 0.0),
            -(1 if (c.dense_rank is not None and c.sparse_rank is not None) else 0),
            -(c.dense_score if c.dense_score is not None else -1.0),
            -(c.sparse_score if c.sparse_score is not None else -1.0),
            c.chunk_id,
        )
    )
    return tuple(scored[:limit])


class HybridFusionRetriever:
    """Runs dense + sparse Qdrant searches concurrently and fuses them via weighted RRF (#246)."""

    def __init__(
        self,
        *,
        dense_retriever: DenseRetriever,
        sparse_retriever: SparseRetriever,
        rrf_k: int = 60,
        dense_weight: float = 0.70,
        sparse_weight: float = 0.30,
        default_top_k: int = 40,
    ) -> None:
        self._dense = dense_retriever
        self._sparse = sparse_retriever
        self._rrf_k = max(1, int(rrf_k))
        self._dense_weight, self._sparse_weight = _normalize_weights(dense_weight, sparse_weight)
        self._default_top_k = max(1, int(default_top_k))

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        vector_store: QdrantVectorStore,
        dense_retriever: DenseRetriever | None = None,
        sparse_retriever: SparseRetriever | None = None,
    ) -> HybridFusionRetriever:
        """Instantiate HybridFusionRetriever from RagSettings."""
        return cls(
            dense_retriever=dense_retriever
            or DenseRetriever.from_settings(settings, vector_store=vector_store),
            sparse_retriever=sparse_retriever
            or SparseRetriever.from_settings(settings, vector_store=vector_store),
            rrf_k=settings.retrieval_rrf_k,
            dense_weight=settings.retrieval_dense_weight,
            sparse_weight=settings.retrieval_sparse_weight,
            default_top_k=settings.retrieval_hybrid_top_k,
        )

    async def search(
        self,
        *,
        collection_names: Sequence[str] | str,
        access_filter: AccessFilter,
        query_vector: Sequence[float] | None,
        query_text: str | None = None,
        sparse_vector: SparseVector | None = None,
        language: str = "auto",
        space_ids: Sequence[str] | None = None,
        document_ids: Sequence[str] | None = None,
        languages: Sequence[str] | None = None,
        dense_top_k: int | None = None,
        sparse_top_k: int | None = None,
        top_k: int | None = None,
        sub_query_index: int | None = None,
        request_id: str | None = None,
    ) -> HybridFusionResult:
        """Execute ACL-filtered dense + sparse searches in parallel and fuse results."""
        started = time.perf_counter()
        cols = (
            (collection_names,)
            if isinstance(collection_names, str)
            else tuple(dict.fromkeys(c.strip() for c in collection_names if c.strip()))
        )
        primary_col = cols[0] if cols else ""
        resolved_req = request_id or get_request_id()
        filter_hash = hash_access_filter(access_filter, space_ids or ())
        limit = max(1, int(top_k if top_k is not None else self._default_top_k))

        if not _has_active_acl(access_filter) or not cols:
            return HybridFusionResult(
                collection_name=primary_col,
                candidates=(),
                dense_count=0,
                sparse_count=0,
                both_channels_count=0,
                elapsed_ms=0.0,
                access_filter_sha256=filter_hash,
            )

        async def _run_dense() -> tuple[Sequence[RetrievedChunkCandidate], float]:
            if query_vector is None or not query_vector:
                return (), 0.0
            res = await self._dense.search(
                collection_names=cols,
                query_vector=query_vector,
                access_filter=access_filter,
                space_ids=space_ids,
                document_ids=document_ids,
                languages=languages,
                top_k=dense_top_k,
                sub_query_index=sub_query_index,
                request_id=resolved_req,
            )
            return res.candidates, res.elapsed_ms

        async def _run_sparse() -> tuple[Sequence[RetrievedChunkCandidate], float]:
            res = await self._sparse.search(
                collection_names=cols,
                access_filter=access_filter,
                query_text=query_text,
                sparse_vector=sparse_vector,
                language=language,
                space_ids=space_ids,
                document_ids=document_ids,
                languages=languages,
                top_k=sparse_top_k,
                sub_query_index=sub_query_index,
                request_id=resolved_req,
            )
            return res.candidates, res.elapsed_ms

        (dense_cands, dense_ms), (sparse_cands, sparse_ms) = await asyncio.gather(
            _run_dense(), _run_sparse()
        )
        fusion_started = time.perf_counter()
        fused = fuse_dense_and_sparse_rrf(
            dense_candidates=dense_cands,
            sparse_candidates=sparse_cands,
            rrf_k=self._rrf_k,
            dense_weight=self._dense_weight,
            sparse_weight=self._sparse_weight,
            top_k=limit,
        )
        fusion_ms = round((time.perf_counter() - fusion_started) * 1000.0, 2)
        both_count = sum(1 for c in fused if c.dense_rank is not None and c.sparse_rank is not None)
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)

        _logger.info(
            "Completed dense-weighted hybrid RRF fusion",
            extra={
                "request_id": resolved_req,
                "stage": "retrieval_hybrid_fusion",
                "result": "ok",
                "collection": primary_col,
                "collection_count": len(cols),
                "dense_count": len(dense_cands),
                "sparse_count": len(sparse_cands),
                "fused_count": len(fused),
                "both_channels_count": both_count,
                "rrf_k": self._rrf_k,
                "dense_weight": round(self._dense_weight, 4),
                "sparse_weight": round(self._sparse_weight, 4),
                "access_filter_sha256": filter_hash,
                "duration_ms": elapsed_ms,
            },
        )
        return HybridFusionResult(
            collection_name=primary_col,
            candidates=fused,
            dense_count=len(dense_cands),
            sparse_count=len(sparse_cands),
            both_channels_count=both_count,
            elapsed_ms=elapsed_ms,
            access_filter_sha256=filter_hash,
            dense_ms=dense_ms,
            sparse_ms=sparse_ms,
            fusion_ms=fusion_ms,
        )
