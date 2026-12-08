"""Sparse lexical & learned retrieval with FR/EN analysis and pre-search ACLs (#245)."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Sequence

from orvia_rag.contracts import AccessFilter, ContractError, ContractErrorCode
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding.models import SparseVector
from orvia_rag.model_providers.embedding.providers import (
    analyze_bilingual_sparse_terms,
    compute_lexical_sparse_weights,
)
from orvia_rag.query_pipeline.request_receiver.models import hash_access_filter
from orvia_rag.query_pipeline.retrieval.dense import _has_active_acl
from orvia_rag.query_pipeline.retrieval.models import (
    RetrievalChannelResult,
    RetrievedChunkCandidate,
)
from orvia_rag.stores.vector_store.qdrant_store import (
    QdrantVectorStore,
    build_retrieval_qdrant_filter,
)
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.retrieval.sparse")


class BilingualSparseAnalyzer:
    """FR/EN lexical analyzer with accent folding, stemming, and exact-code boosting (#245)."""

    def __init__(self, *, max_terms: int = 128) -> None:
        self._max_terms = max(8, int(max_terms))

    def analyze_terms(self, text: str, *, language: str = "auto") -> dict[str, float]:
        """Return normalized FR/EN terms mapped to sublinear TF / exact-code weights."""
        return analyze_bilingual_sparse_terms(text, language=language)

    def to_sparse_vector(self, text: str, *, language: str = "auto") -> SparseVector:
        """Convert text to a sorted Qdrant-compatible SparseVector."""
        weights = compute_lexical_sparse_weights(
            text,
            max_terms=self._max_terms,
            language=language,
        )
        return SparseVector.from_weights(weights)


class SparseRetriever:
    """Executes ACL-filtered sparse retrieval in Qdrant with FR/EN analysis (#245)."""

    def __init__(
        self,
        vector_store: QdrantVectorStore,
        *,
        analyzer: BilingualSparseAnalyzer | None = None,
        default_top_k: int = 30,
        timeout_seconds: float = 5.0,
    ) -> None:
        self._store = vector_store
        self._analyzer = analyzer or BilingualSparseAnalyzer()
        self._default_top_k = max(1, int(default_top_k))
        self._timeout_seconds = max(0.1, float(timeout_seconds))

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        vector_store: QdrantVectorStore,
    ) -> SparseRetriever:
        """Instantiate SparseRetriever from RagSettings."""
        return cls(
            vector_store,
            default_top_k=settings.retrieval_sparse_top_k,
            timeout_seconds=settings.retrieval_timeout_seconds,
        )

    async def search(
        self,
        *,
        collection_names: Sequence[str] | str,
        access_filter: AccessFilter,
        query_text: str | None = None,
        sparse_vector: SparseVector | None = None,
        language: str = "auto",
        space_ids: Sequence[str] | None = None,
        document_ids: Sequence[str] | None = None,
        languages: Sequence[str] | None = None,
        top_k: int | None = None,
        sub_query_index: int | None = None,
        request_id: str | None = None,
    ) -> RetrievalChannelResult:
        """Search Qdrant sparse vectors using model sparse vector or FR/EN lexical analysis."""
        started = time.perf_counter()
        cols = (
            (collection_names,)
            if isinstance(collection_names, str)
            else tuple(dict.fromkeys(c.strip() for c in collection_names if c.strip()))
        )
        primary_col = cols[0] if cols else ""
        resolved_req = request_id or get_request_id()
        filter_hash = hash_access_filter(access_filter, space_ids or ())
        k = max(1, int(top_k if top_k is not None else self._default_top_k))

        if not _has_active_acl(access_filter) or not cols:
            return RetrievalChannelResult(
                collection_name=primary_col,
                channel="sparse",
                candidates=(),
                elapsed_ms=0.0,
                access_filter_sha256=filter_hash,
            )

        effective_sparse = sparse_vector
        if effective_sparse is None:
            if not query_text or not query_text.strip():
                return RetrievalChannelResult(
                    collection_name=primary_col,
                    channel="sparse",
                    candidates=(),
                    elapsed_ms=0.0,
                    access_filter_sha256=filter_hash,
                )
            effective_sparse = self._analyzer.to_sparse_vector(query_text, language=language)

        if not effective_sparse.indices or not effective_sparse.values:
            return RetrievalChannelResult(
                collection_name=primary_col,
                channel="sparse",
                candidates=(),
                elapsed_ms=0.0,
                access_filter_sha256=filter_hash,
            )

        qdrant_filter = build_retrieval_qdrant_filter(
            access_filter=access_filter,
            space_ids=space_ids,
            document_ids=document_ids,
            languages=languages,
            require_published=True,
        )

        async def _query_one(col_name: str) -> list[RetrievedChunkCandidate]:
            assert effective_sparse is not None
            points = await self._store.query_sparse(
                col_name,
                indices=effective_sparse.indices,
                values=effective_sparse.values,
                query_filter=qdrant_filter,
                limit=k,
            )
            return [
                RetrievedChunkCandidate.from_qdrant_point(
                    pt,
                    channel="sparse",
                    rank=idx,
                    sub_query_index=sub_query_index,
                )
                for idx, pt in enumerate(points)
            ]

        try:
            per_col = await asyncio.wait_for(
                asyncio.gather(*(_query_one(col) for col in cols)),
                timeout=self._timeout_seconds,
            )
        except TimeoutError as exc:
            raise ContractError(
                ContractErrorCode.RAG_TIMEOUT,
                f"Sparse retrieval timed out after {self._timeout_seconds}s.",
                retryable=True,
            ) from exc

        deduped: dict[str, RetrievedChunkCandidate] = {}
        for batch in per_col:
            for cand in batch:
                existing = deduped.get(cand.chunk_id)
                if existing is None or cand.score > existing.score:
                    deduped[cand.chunk_id] = cand

        ordered = sorted(deduped.values(), key=lambda c: (-c.score, c.chunk_id))[:k]
        re_ranked = tuple(cand.with_scores(sparse_rank=idx) for idx, cand in enumerate(ordered))
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)

        _logger.info(
            "Completed ACL-filtered sparse retrieval",
            extra={
                "request_id": resolved_req,
                "stage": "retrieval_sparse",
                "result": "ok",
                "collection": primary_col,
                "collection_count": len(cols),
                "language": language,
                "term_count": len(effective_sparse.indices),
                "top_k": k,
                "hit_count": len(re_ranked),
                "access_filter_sha256": filter_hash,
                "duration_ms": elapsed_ms,
            },
        )
        return RetrievalChannelResult(
            collection_name=primary_col,
            channel="sparse",
            candidates=re_ranked,
            elapsed_ms=elapsed_ms,
            access_filter_sha256=filter_hash,
        )
