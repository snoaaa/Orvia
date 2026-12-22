"""End-to-end Phase E hardening & integration tests (#239-#250, #280)."""

from __future__ import annotations

import logging
import math
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr
from qdrant_client import models

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    ContractErrorCode,
    ConversationTurn,
    RagAnswerResponse,
    RagQueryRequest,
    RagSearchResponse,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.trigger import InMemoryIngestionQueue
from orvia_rag.main import create_app
from orvia_rag.model_providers.base import ProviderEntry
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.embedding import FakeEmbeddingProvider, FallbackEmbeddingClient
from orvia_rag.model_providers.query_rewriter import (
    FakeQueryRewriterProvider,
    FallbackQueryRewriterClient,
)
from orvia_rag.model_providers.reranker import FakeRerankerProvider, FallbackRerankerClient
from orvia_rag.model_providers.types import (
    ProviderRateLimitError,
    ProviderTimeoutError,
    ProviderUnavailableError,
)
from orvia_rag.query_pipeline.context_assembly import ContextAssembler, ContextCompressor
from orvia_rag.query_pipeline.query_embedding import QueryEmbeddingService
from orvia_rag.query_pipeline.query_preprocessor import (
    FollowUpQueryRewriter,
    QueryExpander,
    QuestionDecomposer,
)
from orvia_rag.query_pipeline.request_receiver import CollectionResolver, QueryRequestReceiver
from orvia_rag.query_pipeline.reranking import CrossEncoderRerankerService, EvidenceGateService
from orvia_rag.query_pipeline.retrieval import (
    BilingualSparseAnalyzer,
    CorpusSearchService,
    HybridFusionRetriever,
    RetrievedChunkCandidate,
)
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.cache import InMemoryCacheStore
from orvia_rag.support.observability import JsonLogFormatter


def _unit_vec(angle: float, dims: int = 8) -> list[float]:
    raw = [math.cos(angle), math.sin(angle)] + [0.0] * (dims - 2)
    norm = math.sqrt(sum(v * v for v in raw))
    return [v / norm for v in raw]


@pytest.mark.asyncio
async def test_phase_e_full_pipeline_acl_isolation_rerank_gate_and_compression() -> None:
    school_ok = str(uuid4())
    school_other = str(uuid4())
    space_ok = str(uuid4())
    group_ok = str(uuid4())
    doc_fr = str(uuid4())
    doc_en = str(uuid4())
    doc_trap = str(uuid4())
    ver_fr = str(uuid4())
    ver_en = str(uuid4())
    col = "phase_e_e2e"

    store = QdrantVectorStore.in_memory()
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)
    analyzer = BilingualSparseAnalyzer()

    def _pt(
        *,
        doc_id: str,
        ver_id: str,
        school_id: str,
        group_ids: list[str],
        lang: str,
        page: int,
        chunk_idx: int,
        text: str,
        angle: float,
    ) -> models.PointStruct:
        sv = analyzer.to_sparse_vector(text, language=lang)
        cid = str(uuid4())
        return models.PointStruct(
            id=cid,
            vector={
                "dense": _unit_vec(angle),
                "sparse": models.SparseVector(indices=list(sv.indices), values=list(sv.values)),
            },
            payload={
                "chunk_id": cid,
                "chunk_index": chunk_idx,
                "document_id": doc_id,
                "version_id": ver_id,
                "document_name": f"{doc_id[:8]}.pdf",
                "version_number": 2,
                "school_id": school_id,
                "space_id": space_ok,
                "school_ids": [school_id],
                "group_ids": group_ids,
                "role_ids": [],
                "role_names": [],
                "user_ids": [],
                "is_published": True,
                "language": lang,
                "page_number": page,
                "page_or_image_id": f"page-{page}",
                "pages": [page],
                "page_or_image_ids": [f"page-{page}"],
                "block_ids": [f"b-{page}-{chunk_idx}"],
                "section_title": "Règlement & Bourses",
                "is_table": False,
                "zone": {"x": 0.1, "y": 0.15, "width": 0.7, "height": 0.12},
                "text": text,
                "deleted": False,
                "is_active": True,
            },
        )

    await store.upsert_points(
        col,
        [
            _pt(
                doc_id=doc_fr,
                ver_id=ver_fr,
                school_id=school_ok,
                group_ids=[group_ok],
                lang="fr",
                page=2,
                chunk_idx=0,
                text=(
                    "Contexte général sur la vie du campus et le calendrier administratif annuel. "
                    "Le code SEC-2026-01 autorise l'accès à la salle serveur après 20h00."
                ),
                angle=0.05,
            ),
            _pt(
                doc_id=doc_en,
                ver_id=ver_en,
                school_id=school_ok,
                group_ids=[group_ok],
                lang="en",
                page=3,
                chunk_idx=0,
                text=(
                    "General campus overview for visiting students and partner faculty. "
                    "The mobility scholarship deadline is 15 October each academic year."
                ),
                angle=0.08,
            ),
            # High-similarity unauthorized trap in another school
            _pt(
                doc_id=doc_trap,
                ver_id=str(uuid4()),
                school_id=school_other,
                group_ids=[],
                lang="fr",
                page=1,
                chunk_idx=0,
                text="Le code SEC-2026-01 secret pour l'autre école.",
                angle=0.0,
            ),
        ],
    )

    settings = RagSettings(
        app_env="test",
        service_token=SecretStr("test-phase-e-token"),
        backend_callback_token=SecretStr("test-phase-e-cb"),
        school_collection_map={school_ok: col},
        known_space_ids=[space_ok],
        default_collection_name=col,
        default_embedding_dimension=8,
        query_expansion_enabled=True,
        context_token_budget=160,
        embedding=ModelRoleChainConfig(
            role="embedding",
            primary=ModelTargetConfig(
                provider="fake",
                deployment_type="self_hosted",
                model_name="BAAI/bge-m3",
            ),
        ),
    )

    # 1. Request Receiver (#239) + Preprocessors (#240, #241, #242)
    rw_target = ModelTargetConfig(
        provider="fake",
        deployment_type="remote",
        model_name="deepseek-chat",
    )
    fake_rw = FakeQueryRewriterProvider(
        rw_target,
        rewriter=lambda req: (
            "Quel est le code SEC-2026-01 pour la salle serveur "
            "et quelle est la date limite de bourse ?",
            ("code SEC-2026-01 salle serveur", "date limite bourse"),
        ),
    )
    rw_client = FallbackQueryRewriterClient(
        ModelRoleChainConfig(role="query_rewriter", primary=rw_target),
        [ProviderEntry(target=rw_target, provider=fake_rw)],
    )
    receiver = QueryRequestReceiver(
        settings,
        query_rewriter=FollowUpQueryRewriter.from_settings(settings, rewriter_client=rw_client),
        query_expander=QueryExpander.from_settings(settings, rewriter_client=rw_client),
        question_decomposer=QuestionDecomposer.from_settings(settings, rewriter_client=rw_client),
    )

    af = AccessFilter(user_id=str(uuid4()), school_ids=[school_ok], group_ids=[group_ok])
    query_req = RagQueryRequest(
        request_id="req-phase-e-001",
        conversation_id=str(uuid4()),
        message_id=str(uuid4()),
        question="Et pour elle ?",
        space_ids=[space_ok],
        language="fr",
        access_filter=af,
        recent_turns=[
            ConversationTurn(
                role="user",
                content="Parle-moi de l'accès salle serveur SEC-2026-01 et des bourses.",
            )
        ],
    )
    ctx = receiver.prepare_request(query_req, request_id="req-phase-e-001")
    assert ctx.has_access is True
    assert ctx.collection is not None
    rw_out = await FollowUpQueryRewriter.from_settings(settings, rewriter_client=rw_client).rewrite(
        ctx.request
    )
    ctx = ctx.with_rewrite(rw_out)
    exp_out = await QueryExpander.from_settings(settings).expand(
        ctx.effective_query, request=ctx.request
    )
    ctx = ctx.with_expansion(exp_out)
    dec_out = await QuestionDecomposer.from_settings(settings).decompose(
        ctx.effective_query, request=ctx.request
    )
    ctx = ctx.with_decomposition(dec_out)
    assert len(ctx.effective_sub_questions) == 2
    assert ctx.collection is not None

    # 2. Query Embedding (#243) + Cache (#261) + Hybrid Retrieval (#244-#246)
    emb_target = settings.embedding.primary
    fake_emb = FakeEmbeddingProvider(emb_target, dimensions=8)
    cache = InMemoryCacheStore()
    emb_client = FallbackEmbeddingClient(
        settings.embedding,
        [ProviderEntry(target=emb_target, provider=fake_emb)],
    )
    query_embedder = QueryEmbeddingService.from_settings(
        settings, embedding_client=emb_client, cache_store=cache
    )
    emb_batch = await query_embedder.embed_queries(
        ctx.effective_sub_questions,
        collection=ctx.collection,
        expansion=exp_out,
        request_id=ctx.request_id,
    )
    assert len(emb_batch.items) == 2

    hybrid = HybridFusionRetriever.from_settings(settings, vector_store=store)
    fused_all: list[RetrievedChunkCandidate] = []
    for item in emb_batch.items:
        h_res = await hybrid.search(
            collection_names=ctx.collection.collection_names,
            access_filter=ctx.request.access_filter,
            query_vector=item.dense_vector,
            query_text=item.query_text,
            sparse_vector=item.sparse_vector,
            language=ctx.request.language,
            space_ids=ctx.request.space_ids,
            request_id=ctx.request_id,
        )
        fused_all.extend(h_res.candidates)

    # Zero unauthorized school_other trap leaks
    assert all(c.document_id != doc_trap for c in fused_all)
    assert {c.document_id for c in fused_all} == {doc_fr, doc_en}

    # 3. Reranker with primary failure -> fallback reranker succeeds (#247) + Evidence Gate (#248)
    rerank_primary = ModelTargetConfig(
        provider="fake", deployment_type="self_hosted", model_name="primary-rerank"
    )
    rerank_fb = ModelTargetConfig(
        provider="fake", deployment_type="self_hosted", model_name="fallback-rerank"
    )
    failing_reranker = FakeRerankerProvider(
        rerank_primary,
        error_to_raise=ProviderUnavailableError(
            "down", role="reranker", provider="tei", model="primary", error_code="HTTP_503"
        ),
    )
    working_reranker = FakeRerankerProvider(
        rerank_fb,
        scorer=lambda q, d: 3.0 if ("SEC-2026-01" in d or "October" in d) else -1.5,
    )
    rerank_client = FallbackRerankerClient(
        ModelRoleChainConfig(role="reranker", primary=rerank_primary, fallbacks=(rerank_fb,)),
        [
            ProviderEntry(target=rerank_primary, provider=failing_reranker),
            ProviderEntry(target=rerank_fb, provider=working_reranker),
        ],
    )
    reranker_svc = CrossEncoderRerankerService.from_settings(
        settings, reranker_client=rerank_client
    )
    rerank_res = await reranker_svc.rerank(
        query=ctx.effective_query,
        candidates=fused_all,
        request_id=ctx.request_id,
    )
    assert rerank_res.fallback_used is True
    assert rerank_res.fallback_reason == "provider_fallback"

    gate = EvidenceGateService.from_settings(settings)
    decision = gate.evaluate(
        rerank_res.candidates,
        rerank_result=rerank_res,
        request_id=ctx.request_id,
    )
    # Fallback reranker scores MUST be honored in "rerank" mode (not dropped to dense_fallback!)
    assert decision.score_mode == "rerank"
    assert decision.has_sufficient_evidence is True

    # 4. Context Assembly + Compression (#249, #250) within tight token budget
    assembler = ContextAssembler.from_settings(settings)
    compressor = ContextCompressor.from_settings(settings)
    comp_outcome = await compressor.compress_if_needed(
        query=ctx.effective_query,
        candidates=decision.qualifying_passages,
        assembler=assembler,
        token_budget=130,
        language=ctx.request.language,
        request_id=ctx.request_id,
    )
    assert comp_outcome.compressed_tokens <= 130
    assert len(comp_outcome.context.passages) >= 1
    for num, passage in comp_outcome.context.passage_map.items():
        cit = passage.to_citation()
        assert cit.marker == num
        assert cit.zone is not None


@pytest.mark.parametrize(
    ("exc", "expected_status", "expected_code"),
    [
        (
            ProviderRateLimitError(
                "rate limit",
                role="embedding",
                provider="tei",
                model="BAAI/bge-m3",
                error_code="RATE_LIMITED",
                status_code=429,
            ),
            429,
            ContractErrorCode.RAG_BUDGET_EXCEEDED.value,
        ),
        (
            ProviderUnavailableError(
                "down",
                role="embedding",
                provider="tei",
                model="BAAI/bge-m3",
                error_code="HTTP_503",
                status_code=503,
            ),
            503,
            ContractErrorCode.RAG_MODEL_UNAVAILABLE.value,
        ),
        (
            ProviderTimeoutError(
                "timeout",
                role="embedding",
                provider="tei",
                model="BAAI/bge-m3",
                error_code="TIMEOUT",
            ),
            504,
            ContractErrorCode.RAG_TIMEOUT.value,
        ),
    ],
)
def test_search_endpoint_maps_provider_errors_to_canonical_http_codes(
    exc: Exception,
    expected_status: int,
    expected_code: str,
) -> None:
    school_id = str(uuid4())
    space_id = str(uuid4())
    settings = RagSettings(
        app_env="test",
        service_token=SecretStr("test-phase-e-err"),
        backend_callback_token=SecretStr("test-phase-e-err-cb"),
        school_collection_map={school_id: "col_err"},
        known_space_ids=[space_id],
        default_embedding_dimension=8,
        embedding=ModelRoleChainConfig(
            role="embedding",
            primary=ModelTargetConfig(
                provider="fake",
                deployment_type="self_hosted",
                model_name="BAAI/bge-m3",
            ),
        ),
    )
    fake_emb = FakeEmbeddingProvider(settings.embedding.primary, dimensions=8, error_to_raise=exc)
    emb_client = FallbackEmbeddingClient(
        settings.embedding,
        [ProviderEntry(target=settings.embedding.primary, provider=fake_emb)],
    )
    store = QdrantVectorStore.in_memory()
    search_svc = CorpusSearchService(
        settings,
        collection_resolver=CollectionResolver(settings),
        query_embedder=QueryEmbeddingService.from_settings(settings, embedding_client=emb_client),
        hybrid_retriever=HybridFusionRetriever.from_settings(settings, vector_store=store),
    )
    app = create_app(
        settings=settings,
        probes=[],
        ingestion_queue=InMemoryIngestionQueue(),
        search_service=search_svc,
    )
    with TestClient(app) as client:
        resp = client.post(
            "/internal/v1/search",
            headers={
                "Authorization": "Bearer test-phase-e-err",
                "X-Orvia-Contract-Version": SUPPORTED_CONTRACT_VERSION,
                "X-Request-Id": "req-err-map",
            },
            json={
                "query": "test error mapping",
                "accessFilter": {"userId": str(uuid4()), "schoolIds": [school_id]},
                "spaceIds": [space_id],
            },
        )
    assert resp.status_code == expected_status
    body = resp.json()
    assert body["errorCode"] == expected_code
    assert body["requestId"] == "req-err-map"

    assert RagSearchResponse.model_fields["reranked"].default is False
    assert RagAnswerResponse.model_fields["not_enough_evidence"].default is False


def test_json_log_formatter_redacts_new_phase_e_query_variant_fields() -> None:
    formatter = JsonLogFormatter()
    rec = logging.LogRecord(
        name="orvia_rag.test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="Testing query variant redaction",
        args=(),
        exc_info=None,
    )
    rec.originalQuestion = "Secret original question"
    rec.standaloneQuery = "Secret standalone query"
    rec.subQuestions = ["Secret sub 1", "Secret sub 2"]
    rec.expandedTerms = ["Secret term"]

    serialized = formatter.format(rec)
    assert "Secret original" not in serialized
    assert "Secret standalone" not in serialized
    assert "Secret sub" not in serialized
    assert "Secret term" not in serialized
    assert "originalQuestion_sha256" in serialized
    assert "standaloneQuery_sha256" in serialized
    assert "subQuestions_sha256" in serialized
    assert "expandedTerms_sha256" in serialized
