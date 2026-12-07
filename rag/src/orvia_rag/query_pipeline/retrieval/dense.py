"""Dense nearest-neighbor retrieval with mandatory in-engine Qdrant ACL filtering (#244)."""

from __future__ import annotations

import asyncio
import time
from collections.abc import Sequence

from orvia_rag.contracts import AccessFilter, ContractError, ContractErrorCode
from orvia_rag.core.config import RagSettings
from orvia_rag.query_pipeline.request_receiver.models import hash_access_filter
from orvia_rag.query_pipeline.retrieval.models import (
    RetrievalChannelResult,
    RetrievedChunkCandidate,
)
from orvia_rag.stores.vector_store.qdrant_store import (
    QdrantVectorStore,
    build_retrieval_qdrant_filter,
)
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.query.retrieval.dense")


def _has_active_acl(access_filter: AccessFilter) -> bool:
    if not access_filter.has_any_scope():
        return False
    return access_filter.allow_all_schools or bool(access_filter.school_ids)


class DenseRetriever:
    """Executes dense cosine retrieval with pre-search ACL filters inside Qdrant (#244)."""

    def __init__(
        self,
        vector_store: QdrantVectorStore,
        *,
        default_top_k: int = 30,
        timeout_seconds: float = 5.0,
    ) -> None:
        self._store = vector_store
        self._default_top_k = max(1, int(default_top_k))
        self._timeout_seconds = max(0.1, float(timeout_seconds))

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        vector_store: QdrantVectorStore,
    ) -> DenseRetriever:
        """Instantiate DenseRetriever from RagSettings."""
        return cls(
            vector_store,
            default_top_k=settings.retrieval_dense_top_k,
            timeout_seconds=settings.retrieval_timeout_seconds,
        )

    async def search(
        self,
        *,
        collection_names: Sequence[str] | str,
        query_vector: Sequence[float],
        access_filter: AccessFilter,
        space_ids: Sequence[str] | None = None,
        document_ids: Sequence[str] | None = None,
        languages: Sequence[str] | None = None,
        top_k: int | None = None,
        sub_query_index: int | None = None,
        request_id: str | None = None,
    ) -> RetrievalChannelResult:
        """Search dense vectors in Qdrant with pre-search ACL filter strictly applied."""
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
                channel="dense",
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
            points = await self._store.query_dense(
                col_name,
                query_vector=query_vector,
                query_filter=qdrant_filter,
                limit=k,
            )
            return [
                RetrievedChunkCandidate.from_qdrant_point(
                    pt,
                    channel="dense",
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
                f"Dense retrieval timed out after {self._timeout_seconds}s.",
                retryable=True,
            ) from exc

        deduped: dict[str, RetrievedChunkCandidate] = {}
        for batch in per_col:
            for cand in batch:
                existing = deduped.get(cand.chunk_id)
                if existing is None or cand.score > existing.score:
                    deduped[cand.chunk_id] = cand

        ordered = sorted(deduped.values(), key=lambda c: (-c.score, c.chunk_id))[:k]
        re_ranked = tuple(cand.with_scores(dense_rank=idx) for idx, cand in enumerate(ordered))
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)

        _logger.info(
            "Completed ACL-filtered dense retrieval",
            extra={
                "request_id": resolved_req,
                "stage": "retrieval_dense",
                "result": "ok",
                "collection": primary_col,
                "collection_count": len(cols),
                "top_k": k,
                "hit_count": len(re_ranked),
                "access_filter_sha256": filter_hash,
                "duration_ms": elapsed_ms,
            },
        )
        return RetrievalChannelResult(
            collection_name=primary_col,
            channel="dense",
            candidates=re_ranked,
            elapsed_ms=elapsed_ms,
            access_filter_sha256=filter_hash,
        )
