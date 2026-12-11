"""Search-only corpus retrieval service without LLM answer generation (#280)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING, Literal

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    ContractError,
    ContractErrorCode,
    RagSearchHit,
    RagSearchRequest,
    RagSearchResponse,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.query_pipeline.query_embedding.models import QueryEmbeddingMismatchError
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer, hash_access_filter
from orvia_rag.query_pipeline.request_receiver.service import (
    CollectionResolver,
    has_effective_acl_scope,
)
from orvia_rag.query_pipeline.retrieval.fusion import HybridFusionRetriever
from orvia_rag.support.observability import get_logger, get_request_id, sanitize_request_id

if TYPE_CHECKING:
    from orvia_rag.query_pipeline.query_embedding import QueryEmbeddingService
    from orvia_rag.query_pipeline.query_preprocessor.expander import QueryExpander
    from orvia_rag.query_pipeline.query_preprocessor.models import QueryExpansionOutcome
    from orvia_rag.query_pipeline.reranking.reranker import CrossEncoderRerankerService
    from orvia_rag.stores.relational_store.repository import RelationalStoreRepository
    from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore

_logger = get_logger("orvia_rag.query.search_service")


class CorpusSearchService:
    """Executes retrieval + fusion + optional reranking with no LLM generation (#280)."""

    def __init__(
        self,
        settings: RagSettings,
        *,
        collection_resolver: CollectionResolver,
        query_embedder: QueryEmbeddingService,
        hybrid_retriever: HybridFusionRetriever,
        reranker: CrossEncoderRerankerService | None = None,
        query_expander: QueryExpander | None = None,
    ) -> None:
        self._settings = settings
        self._resolver = collection_resolver
        self._embedder = query_embedder
        self._hybrid = hybrid_retriever
        self._reranker = reranker
        self._expander = query_expander

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        vector_store: QdrantVectorStore,
        query_embedder: QueryEmbeddingService,
        reranker: CrossEncoderRerankerService | None = None,
        query_expander: QueryExpander | None = None,
        repository: RelationalStoreRepository | None = None,
    ) -> CorpusSearchService:
        """Build CorpusSearchService from RagSettings and live stores."""
        return cls(
            settings,
            collection_resolver=CollectionResolver(settings, repository=repository),
            query_embedder=query_embedder,
            hybrid_retriever=HybridFusionRetriever.from_settings(
                settings,
                vector_store=vector_store,
            ),
            reranker=reranker,
            query_expander=query_expander,
        )

    async def search(
        self,
        request: RagSearchRequest,
        *,
        request_id: str | None = None,
    ) -> RagSearchResponse:
        """Run ACL-filtered hybrid search (+ optional cross-encoder rerank) returning passages."""
        timer = QueryTimer()
        resolved_req = sanitize_request_id(request.request_id or request_id or get_request_id())
        filter_hash = hash_access_filter(request.access_filter, request.space_ids)

        has_access, access_reason = has_effective_acl_scope(request.access_filter)
        if not has_access:
            _logger.info(
                "Corpus search skipped due to empty caller ACL scope",
                extra={
                    "request_id": resolved_req,
                    "stage": "corpus_search",
                    "result": "empty_access",
                    "reason": access_reason,
                    "access_filter_sha256": filter_hash,
                    "duration_ms": timer.total_ms(),
                },
            )
            return RagSearchResponse(
                contract_version=SUPPORTED_CONTRACT_VERSION,
                request_id=resolved_req,
                hits=[],
                total_hits=0,
                reranked=False,
                rerank_fallback_used=False,
                empty_access=True,
                collection=None,
                latency_ms=timer.total_ms(),
                stage_timings_ms=dict(timer.stage_timings_ms),
                created_at=datetime.now(tz=UTC),
            )

        with timer.measure("collection_resolution"):
            collection = self._resolver.resolve(request)

        expansion: QueryExpansionOutcome | None = None
        if self._expander is not None:
            with timer.measure("query_expansion"):
                expansion = await self._expander.expand(
                    request.query,
                    language=request.language,
                    enabled_override=request.expand_query,
                )

        with timer.measure("query_embedding"):
            try:
                emb_batch = await self._embedder.embed_queries(
                    [request.query],
                    collection=collection,
                    expansion=expansion,
                    request_id=resolved_req,
                )
            except QueryEmbeddingMismatchError as exc:
                raise ContractError(
                    ContractErrorCode.RAG_STORE_UNAVAILABLE,
                    str(exc),
                    details=exc.details,
                    retryable=False,
                ) from exc

        emb_vec = emb_batch.items[0]
        candidate_pool_limit = (
            max(request.top_k, self._settings.rerank_candidate_limit)
            if request.rerank
            else request.top_k
        )

        with timer.measure("hybrid_retrieval"):
            hybrid_result = await self._hybrid.search(
                collection_names=collection.collection_names,
                access_filter=request.access_filter,
                query_vector=emb_vec.dense_vector,
                query_text=request.query,
                sparse_vector=emb_vec.sparse_vector,
                language=request.language,
                space_ids=request.space_ids or None,
                document_ids=request.document_ids or None,
                languages=request.languages or None,
                top_k=candidate_pool_limit,
                request_id=resolved_req,
            )

        selected_candidates = hybrid_result.candidates[: request.top_k]
        reranked = False
        rerank_fallback_used = False

        if request.rerank and self._reranker is not None and hybrid_result.candidates:
            with timer.measure("reranking"):
                rerank_res = await self._reranker.rerank(
                    query=request.query,
                    candidates=hybrid_result.candidates,
                    candidate_limit=candidate_pool_limit,
                    top_n=request.top_k,
                    request_id=resolved_req,
                )
            selected_candidates = rerank_res.candidates
            rerank_fallback_used = rerank_res.fallback_used
            reranked = any(c.rerank_score is not None for c in selected_candidates)

        hits: list[RagSearchHit] = []
        for cand in selected_candidates:
            lang: Literal["fr", "en", "other"] = (
                "fr" if cand.language == "fr" else ("en" if cand.language == "en" else "other")
            )
            hits.append(
                RagSearchHit(
                    chunk_id=cand.chunk_id,
                    document_id=cand.document_id,
                    version_id=cand.version_id,
                    document_name=cand.document_name,
                    version_number=cand.version_number,
                    school_id=cand.school_id,
                    space_id=cand.space_id,
                    language=lang,
                    page_number=cand.page_number,
                    page_or_image_id=cand.page_or_image_id,
                    pages=list(cand.pages),
                    page_or_image_ids=list(cand.page_or_image_ids),
                    block_ids=list(cand.block_ids),
                    section_title=cand.section_title,
                    is_table=cand.is_table,
                    zone=cand.zone,
                    excerpt=cand.text.strip()[:8000]
                    if cand.text.strip()
                    else cand.page_or_image_id,
                    score=max(0.0, float(cand.score)),
                    dense_score=cand.dense_score,
                    sparse_score=cand.sparse_score,
                    fused_score=cand.fused_score,
                    rerank_score=cand.rerank_score,
                )
            )

        total_ms = timer.total_ms()
        _logger.info(
            "Completed search-only corpus retrieval",
            extra={
                "request_id": resolved_req,
                "stage": "corpus_search",
                "result": "ok",
                "collection": collection.collection_name,
                "space_count": len(request.space_ids),
                "document_filter_count": len(request.document_ids),
                "language_filter_count": len(request.languages),
                "hit_count": len(hits),
                "reranked": reranked,
                "rerank_fallback_used": rerank_fallback_used,
                "access_filter_sha256": filter_hash,
                "duration_ms": total_ms,
            },
        )
        return RagSearchResponse(
            contract_version=SUPPORTED_CONTRACT_VERSION,
            request_id=resolved_req,
            hits=hits,
            total_hits=len(hits),
            reranked=reranked,
            rerank_fallback_used=rerank_fallback_used,
            empty_access=False,
            collection=collection.collection_name,
            latency_ms=total_ms,
            stage_timings_ms=dict(timer.stage_timings_ms),
            created_at=datetime.now(tz=UTC),
        )
