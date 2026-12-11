"""Tests for search-only retrieval API (POST /internal/v1/search) without generation (#280)."""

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
    RagSearchHit,
    RagSearchRequest,
    RagSearchResponse,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.trigger import InMemoryIngestionQueue
from orvia_rag.main import create_app
from orvia_rag.model_providers.base import ProviderEntry
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.embedding import FakeEmbeddingProvider, FallbackEmbeddingClient
from orvia_rag.model_providers.reranker import FakeRerankerProvider, FallbackRerankerClient
from orvia_rag.query_pipeline.query_embedding import QueryEmbeddingService
from orvia_rag.query_pipeline.request_receiver.service import CollectionResolver
from orvia_rag.query_pipeline.reranking import CrossEncoderRerankerService
from orvia_rag.query_pipeline.retrieval import BilingualSparseAnalyzer, CorpusSearchService
from orvia_rag.query_pipeline.retrieval.fusion import HybridFusionRetriever
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.observability import JsonLogFormatter


def _unit_vec(angle: float, dims: int = 8) -> list[float]:
    raw = [math.cos(angle), math.sin(angle)] + [0.0] * (dims - 2)
    norm = math.sqrt(sum(v * v for v in raw))
    return [v / norm for v in raw]


def _make_settings(*, school_id: str, collection: str, known_spaces: list[str]) -> RagSettings:
    return RagSettings(
        app_env="test",
        service_token=SecretStr("test-service-token-280"),
        backend_callback_token=SecretStr("test-callback-token-280"),
        school_collection_map={school_id: collection},
        known_space_ids=known_spaces,
        default_collection_name=collection,
        default_embedding_dimension=8,
        embedding_model_version="v1",
        embedding=ModelRoleChainConfig(
            role="embedding",
            primary=ModelTargetConfig(
                provider="fake",
                deployment_type="self_hosted",
                model_name="BAAI/bge-m3",
            ),
        ),
    )


async def _seed_search_corpus(
    store: QdrantVectorStore,
    col: str,
    *,
    school_ok: str,
    school_denied: str,
    space_ok: str,
    space_other: str,
    group_ok: str,
    doc_target: str,
    doc_second: str,
    doc_trap: str,
) -> None:
    analyzer = BilingualSparseAnalyzer()
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    def _pt(
        doc_id: str,
        text: str,
        vec: list[float],
        school_id: str,
        space_id: str,
        lang: str,
        group_ids: list[str],
    ) -> models.PointStruct:
        sv = analyzer.to_sparse_vector(text, language=lang)
        cid = str(uuid4())
        return models.PointStruct(
            id=cid,
            vector={
                "dense": vec,
                "sparse": models.SparseVector(indices=list(sv.indices), values=list(sv.values)),
            },
            payload={
                "chunk_id": cid,
                "chunk_index": 0,
                "document_id": doc_id,
                "version_id": str(uuid4()),
                "document_name": f"{doc_id}.pdf",
                "version_number": 3,
                "school_id": school_id,
                "space_id": space_id,
                "school_ids": [school_id],
                "group_ids": group_ids,
                "role_ids": [],
                "role_names": [],
                "user_ids": [],
                "is_published": True,
                "language": lang,
                "page_number": 4,
                "page_or_image_id": "page-4",
                "pages": [4],
                "page_or_image_ids": ["page-4"],
                "block_ids": ["b-4-2"],
                "section_title": "Procédure Badges",
                "is_table": False,
                "zone": {"x": 0.12, "y": 0.25, "width": 0.65, "height": 0.18},
                "text": text,
                "deleted": False,
                "is_active": True,
            },
        )

    await store.upsert_points(
        col,
        [
            _pt(
                doc_target,
                "Procédure BADGE-404 pour renouvellement étudiant au bureau d'accueil.",
                _unit_vec(0.05),
                school_ok,
                space_ok,
                "fr",
                [group_ok],
            ),
            _pt(
                doc_second,
                "English badge renewal guide at campus desk.",
                _unit_vec(0.15),
                school_ok,
                space_other,
                "en",
                [],
            ),
            _pt(
                doc_trap,
                "Procédure BADGE-404 secrète autre école.",
                _unit_vec(0.0),
                school_denied,
                space_ok,
                "fr",
                [],
            ),
        ],
    )


@pytest.mark.asyncio
async def test_search_endpoint_runs_hybrid_rerank_enforces_filters_and_meets_latency_target() -> (
    None
):
    school_ok = str(uuid4())
    school_denied = str(uuid4())
    space_ok = str(uuid4())
    space_other = str(uuid4())
    group_ok = str(uuid4())
    doc_target = str(uuid4())
    doc_second = str(uuid4())
    doc_trap = str(uuid4())
    col = "search_api_280"

    store = QdrantVectorStore.in_memory()
    await _seed_search_corpus(
        store,
        col,
        school_ok=school_ok,
        school_denied=school_denied,
        space_ok=space_ok,
        space_other=space_other,
        group_ok=group_ok,
        doc_target=doc_target,
        doc_second=doc_second,
        doc_trap=doc_trap,
    )

    settings = _make_settings(
        school_id=school_ok,
        collection=col,
        known_spaces=[space_ok, space_other],
    )
    emb_target = settings.embedding.primary
    fake_emb = FakeEmbeddingProvider(emb_target, dimensions=8)
    emb_client = FallbackEmbeddingClient(
        settings.embedding,
        [ProviderEntry(target=emb_target, provider=fake_emb)],
    )
    query_embedder = QueryEmbeddingService.from_settings(settings, embedding_client=emb_client)

    rerank_target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="BAAI/bge-reranker-v2-m3",
    )
    fake_rerank = FakeRerankerProvider(rerank_target)
    rerank_client = FallbackRerankerClient(
        ModelRoleChainConfig(role="reranker", primary=rerank_target),
        [ProviderEntry(target=rerank_target, provider=fake_rerank)],
    )
    reranker = CrossEncoderRerankerService.from_settings(settings, reranker_client=rerank_client)

    search_svc = CorpusSearchService(
        settings,
        collection_resolver=CollectionResolver(settings),
        query_embedder=query_embedder,
        hybrid_retriever=HybridFusionRetriever.from_settings(settings, vector_store=store),
        reranker=reranker,
    )

    app = create_app(
        settings=settings,
        probes=[],
        ingestion_queue=InMemoryIngestionQueue(),
        reindex_vector_store=store,
        search_service=search_svc,
    )

    headers = {
        "Authorization": "Bearer test-service-token-280",
        "X-Orvia-Contract-Version": SUPPORTED_CONTRACT_VERSION,
        "X-Request-Id": "req-search-280",
    }

    search_logger = logging.getLogger("orvia_rag.query.search_service")
    captured_records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            captured_records.append(record)

    capture_handler = _CaptureHandler()
    search_logger.addHandler(capture_handler)
    try:
        with TestClient(app) as client:
            resp = client.post(
                "/internal/v1/search",
                headers=headers,
                json={
                    "query": "renouvellement BADGE-404 secret",
                    "accessFilter": {
                        "userId": str(uuid4()),
                        "schoolIds": [school_ok],
                        "groupIds": [group_ok],
                    },
                    "spaceIds": [space_ok],
                    "documentIds": [doc_target],
                    "languages": ["fr"],
                    "topK": 5,
                },
            )
            assert resp.status_code == 200
            parsed = RagSearchResponse.model_validate(resp.json())
            assert parsed.request_id == "req-search-280"
            assert parsed.empty_access is False
            assert parsed.reranked is True
            assert parsed.latency_ms < 2000.0
            assert parsed.total_hits == 1
            hit: RagSearchHit = parsed.hits[0]
            assert hit.document_id == doc_target
            assert hit.space_id == space_ok
            assert hit.language == "fr"
            assert hit.page_number == 4
            assert hit.zone is not None
            assert hit.rerank_score is not None

            # Unfiltered by space/doc/lang still enforces AccessFilter and blocks school_denied trap
            acl_only_resp = client.post(
                "/internal/v1/search",
                headers=headers,
                json={
                    "query": "badge renewal BADGE-404",
                    "accessFilter": {
                        "userId": str(uuid4()),
                        "schoolIds": [school_ok],
                        "groupIds": [group_ok],
                    },
                    "topK": 5,
                },
            )
            assert acl_only_resp.status_code == 200
            acl_parsed = RagSearchResponse.model_validate(acl_only_resp.json())
            returned_doc_ids = {h.document_id for h in acl_parsed.hits}
            assert doc_trap not in returned_doc_ids
            assert doc_target in returned_doc_ids
            assert doc_second in returned_doc_ids

            # Unknown space triggers RAG_SPACE_NOT_FOUND (404)
            unknown_resp = client.post(
                "/internal/v1/search",
                headers=headers,
                json={
                    "query": "badge",
                    "accessFilter": {
                        "userId": str(uuid4()),
                        "schoolIds": [school_ok],
                    },
                    "spaceIds": [str(uuid4())],
                },
            )
            assert unknown_resp.status_code == 404
            assert unknown_resp.json()["errorCode"] == ContractErrorCode.RAG_SPACE_NOT_FOUND.value

            # Empty AccessFilter returns emptyAccess=True, 0 hits without touching Qdrant
            empty_resp = client.post(
                "/internal/v1/search",
                headers=headers,
                json={
                    "query": "BADGE-404",
                    "accessFilter": {"userId": str(uuid4())},
                },
            )
            assert empty_resp.status_code == 200
            empty_parsed = RagSearchResponse.model_validate(empty_resp.json())
            assert empty_parsed.request_id == "req-search-280"
            assert empty_parsed.empty_access is True
            assert empty_parsed.hits == []
    finally:
        search_logger.removeHandler(capture_handler)

    # Verify logs redact search query & passage text while carrying request_id
    formatter = JsonLogFormatter()
    serialized = "\n".join(formatter.format(rec) for rec in captured_records)
    assert captured_records
    assert "BADGE-404" not in serialized
    assert "bureau d'accueil" not in serialized
    assert "req-search-280" in serialized


def test_search_contract_models_and_unconfigured_service_error() -> None:
    req = RagSearchRequest(
        query="test search",
        access_filter=AccessFilter(user_id=str(uuid4()), school_ids=[str(uuid4())]),
        space_ids=[str(uuid4())],
    )
    assert req.top_k == 8

    settings = RagSettings(
        app_env="test",
        service_token=SecretStr("test-service-token-280"),
        backend_callback_token=SecretStr("test-callback-token-280"),
    )
    app = create_app(settings=settings, probes=[], ingestion_queue=InMemoryIngestionQueue())
    with TestClient(app) as client:
        resp = client.post(
            "/internal/v1/search",
            headers={
                "Authorization": "Bearer test-service-token-280",
                "X-Orvia-Contract-Version": SUPPORTED_CONTRACT_VERSION,
            },
            json=req.model_dump(by_alias=True, mode="json"),
        )
        assert resp.status_code == 503
        assert resp.json()["errorCode"] == ContractErrorCode.RAG_STORE_UNAVAILABLE.value
