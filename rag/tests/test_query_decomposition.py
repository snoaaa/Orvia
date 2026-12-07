"""Tests for multi-part question decomposition and parallel candidate merging (#242)."""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    CitationZone,
    RagAnswerResponse,
)
from orvia_rag.core import RagSettings
from orvia_rag.eval.corpus import load_sample_corpus
from orvia_rag.indexing_pipeline.chunk_embedding.embedder import ChunkEmbeddingService
from orvia_rag.indexing_pipeline.chunking.chunker import DocumentChunker
from orvia_rag.indexing_pipeline.index_writer import AccessMetadataPayload, build_qdrant_point
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    DocumentParseResult,
    ExtractedBlock,
    ExtractedPage,
)
from orvia_rag.main import create_app
from orvia_rag.model_providers.base import ProviderEntry
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.embedding.providers import (
    FakeEmbeddingProvider,
    FallbackEmbeddingClient,
)
from orvia_rag.model_providers.query_rewriter.providers import (
    FakeQueryRewriterProvider,
    FallbackQueryRewriterClient,
)
from orvia_rag.model_providers.types import EmbeddingRequest, ProviderTimeoutError
from orvia_rag.query_pipeline.query_preprocessor import (
    QuestionDecomposer,
    needs_decomposition,
    retrieve_and_merge_subqueries,
)
from orvia_rag.query_pipeline.request_receiver import PreparedQueryContext, QueryRequestReceiver
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore, build_access_qdrant_filter
from orvia_rag.support.observability import JsonLogFormatter

_TEST_TOKEN = "test-query-decompose-token-242"


@pytest.mark.asyncio
async def test_simple_questions_are_never_decomposed() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-decomp",
    )
    fake = FakeQueryRewriterProvider(target)
    client = FallbackQueryRewriterClient(
        ModelRoleChainConfig(role="query_rewriter", primary=target),
        entries=[ProviderEntry(target=target, provider=fake)],
    )
    decomposer = QuestionDecomposer(enabled=True, use_model=True, rewriter_client=client)

    simple_questions = [
        "Quel est le tarif annuel du Cycle Préparatoire A ?",
        "When is it paid out?",
        "What is the maximum monthly stipend for mobility fellowship MOB-EU-88?",
        "Quelles sont les règles sur la bibliothèque et les archives ?",
        "Explain the safety rules for the robotics workshop.",
    ]
    for q in simple_questions:
        should, _ = needs_decomposition(q)
        assert should is False, f"Simple question unexpectedly flagged: {q}"
        out = await decomposer.decompose(q)
        assert out.was_decomposed is False
        assert out.sub_questions == (q,)
        assert out.method == "none"

    assert fake.calls == []


@pytest.mark.asyncio
async def test_multipart_corpus_questions_decompose_within_cap() -> None:
    bundle = load_sample_corpus()
    multipart = {q.id: q for q in bundle.questions if q.category == "multi_sentence"}
    assert "q-017" in multipart
    assert "q-020" in multipart
    assert "q-026" in multipart

    decomposer = QuestionDecomposer(enabled=True, max_sub_questions=2)
    # q-017 has 3 items ("inscription, retrait du badge, remise du certificat") -> capped at 2.
    out_017 = await decomposer.decompose(multipart["q-017"].question, language="fr")
    assert out_017.was_decomposed is True
    assert len(out_017.sub_questions) == 2

    decomposer_3 = QuestionDecomposer(enabled=True, max_sub_questions=3)
    out_017_full = await decomposer_3.decompose(multipart["q-017"].question, language="fr")
    assert out_017_full.was_decomposed is True
    assert len(out_017_full.sub_questions) == 3

    out_020 = await decomposer_3.decompose(multipart["q-020"].question, language="fr")
    assert out_020.was_decomposed is True
    assert len(out_020.sub_questions) == 2

    out_026 = await decomposer_3.decompose(multipart["q-026"].question, language="en")
    assert out_026.was_decomposed is True
    assert len(out_026.sub_questions) == 2


@pytest.mark.asyncio
async def test_two_part_question_parallel_retrieval_returns_both_parts_and_dedupes() -> None:
    bundle = load_sample_corpus()
    docs_by_id = {d.document_id: d for d in bundle.documents}
    doc_tuition = docs_by_id["5b521477-c202-5caf-940a-9192f75a7f34"]
    doc_transport = docs_by_id["995a92a2-6ce5-5ee2-86b6-0567ddc48cec"]

    emb_target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-bge-m3",
        extra_params={"dimensions": 32, "supports_sparse": True},
    )
    emb_client = FallbackEmbeddingClient(
        ModelRoleChainConfig(role="embedding", primary=emb_target),
        entries=[ProviderEntry(target=emb_target, provider=FakeEmbeddingProvider(emb_target))],
    )
    chunker = DocumentChunker(chunk_size_tokens=256, chunk_overlap_tokens=32)
    chunk_embedder = ChunkEmbeddingService(
        emb_client, batch_size=16, expected_dimension=32, sparse_enabled=True
    )
    store = QdrantVectorStore.in_memory()
    await store.ensure_collection("corpus_decomp_242", vector_size=32, sparse_enabled=True)

    school_id = str(uuid4())
    space_id = str(uuid4())
    access = AccessMetadataPayload(
        school_ids=(school_id,),
        group_ids=(),
        role_ids=(),
        role_names=("STUDENT",),
        user_ids=(),
        is_published=True,
    )
    for spec in (doc_tuition, doc_transport):
        parsed = DocumentParseResult(
            pages=[
                ExtractedPage(
                    page_number=p.page_number,
                    page_or_image_id=p.page_or_image_id,
                    width=595.0,
                    height=842.0,
                    language=spec.language,
                    text=p.text,
                    blocks=[
                        ExtractedBlock(
                            text=p.text,
                            zone=CitationZone(x=0.08, y=0.1, width=0.8, height=0.2),
                            block_type="text",
                            block_id=f"{spec.document_id}-{p.page_number}",
                        )
                    ],
                )
                for p in spec.pages
            ],
            page_count=len(spec.pages),
            primary_language=spec.language,
        )
        chunks = chunker.chunk_document(
            parsed,
            document_id=spec.document_id,
            version_id=spec.version_id,
            school_id=school_id,
            space_id=space_id,
            document_name=spec.filename,
        ).chunks
        embedded = await chunk_embedder.embed_chunks(chunks, expected_dimension=32)
        points = [
            build_qdrant_point(item, access=access, deleted=False, is_active=True, index_version=1)
            for item in embedded.items
        ]
        await store.upsert_points("corpus_decomp_242", points)

    two_part = (
        "Quel est le tarif annuel du Cycle Préparatoire A "
        "et à quelle heure démarre la navette N1 Express ?"
    )
    decomposer = QuestionDecomposer(enabled=True, max_sub_questions=3)
    outcome = await decomposer.decompose(two_part, language="fr")
    assert outcome.was_decomposed is True
    assert len(outcome.sub_questions) == 2

    af = AccessFilter(
        user_id=str(uuid4()),
        school_ids=[school_id],
        role_names=["STUDENT"],
        group_ids=[],
    )
    acl = build_access_qdrant_filter(access_filter=af, space_ids=[space_id])

    in_flight = 0
    max_concurrent = 0

    async def _retrieve_part(sub_q: str) -> list[dict[str, object]]:
        nonlocal in_flight, max_concurrent
        in_flight += 1
        max_concurrent = max(max_concurrent, in_flight)
        await asyncio.sleep(0.02)
        try:
            q_emb = await emb_client.embed(EmbeddingRequest(texts=(sub_q,), input_type="query"))
            q_sparse = q_emb.sparse_vectors[0] if q_emb.sparse_vectors else {}
            res = await store.client.query_points(
                collection_name="corpus_decomp_242",
                query=list(q_sparse.values()),
                using="sparse",
                query_filter=acl,
                limit=5,
            )
            # Note: query_points for sparse uses SparseVector when dict is non-empty;
            # let's pass models.SparseVector cleanly below.
            del res
            return []
        finally:
            in_flight -= 1

    from qdrant_client import models

    async def _retrieve_part_qdrant(sub_q: str) -> list[dict[str, object]]:
        nonlocal in_flight, max_concurrent
        in_flight += 1
        max_concurrent = max(max_concurrent, in_flight)
        await asyncio.sleep(0.02)
        try:
            q_emb = await emb_client.embed(EmbeddingRequest(texts=(sub_q,), input_type="query"))
            q_sparse = q_emb.sparse_vectors[0] if q_emb.sparse_vectors else {}
            res = await store.client.query_points(
                collection_name="corpus_decomp_242",
                query=models.SparseVector(
                    indices=list(q_sparse.keys()),
                    values=list(q_sparse.values()),
                ),
                using="sparse",
                query_filter=acl,
                limit=3,
            )
            return [
                {
                    "chunk_id": str(pt.id),
                    "score": float(pt.score),
                    "document_id": (pt.payload or {}).get("document_id"),
                }
                for pt in res.points
            ]
        finally:
            in_flight -= 1

    del _retrieve_part
    merged = await retrieve_and_merge_subqueries(
        outcome.sub_questions,
        _retrieve_part_qdrant,
        limit=10,
    )
    assert max_concurrent == 2
    chunk_ids = [h.chunk_id for h in merged]
    assert len(chunk_ids) == len(set(chunk_ids))
    retrieved_docs = {h.payload.get("document_id") for h in merged}
    assert doc_tuition.document_id in retrieved_docs
    assert doc_transport.document_id in retrieved_docs

    await store.aclose()


@pytest.mark.asyncio
async def test_model_decomposition_fallback_and_http_wiring() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-decomp",
    )
    failing = FakeQueryRewriterProvider(
        target,
        error_to_raise=ProviderTimeoutError(
            "timeout",
            role="query_rewriter",
            provider="fake",
            model="fake-decomp",
            error_code="TIMEOUT",
        ),
    )
    client = FallbackQueryRewriterClient(
        ModelRoleChainConfig(role="query_rewriter", primary=target),
        entries=[ProviderEntry(target=target, provider=failing)],
    )
    decomposer = QuestionDecomposer(
        enabled=True,
        max_sub_questions=3,
        use_model=True,
        rewriter_client=client,
    )
    q = "Comment sont versées les bourses et quel est le plafond mensuel ?"
    out = await decomposer.decompose(q, language="fr")
    assert out.fallback_used is True
    assert out.was_decomposed is True
    assert out.method == "heuristic"
    assert len(out.sub_questions) == 2

    settings = RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr(_TEST_TOKEN),
        relational_store_url=None,
        vector_store_url=None,
        redis_url=None,
    )

    class _EchoRunner:
        async def execute(self, context: PreparedQueryContext) -> RagAnswerResponse:
            now = datetime.now(tz=UTC)
            return RagAnswerResponse(
                contract_version=SUPPORTED_CONTRACT_VERSION,
                request_id=context.request_id,
                id=context.request.message_id,
                conversation_id=context.request.conversation_id,
                role="assistant",
                content="Réponse combinée.",
                model_used="test-echo",
                parameters={"effectiveSubQuestions": list(context.effective_sub_questions)},
                status="done",
                not_enough_evidence=True,
                citations=[],
                retrieved_passages=[],
                created_at=now,
                updated_at=now,
            )

    receiver = QueryRequestReceiver(
        settings,
        pipeline_runner=_EchoRunner(),
        question_decomposer=QuestionDecomposer.from_settings(settings),
    )
    app = create_app(settings=settings, probes=[], query_receiver=receiver)

    decomp_logger = logging.getLogger("orvia_rag.query.preprocessor.decompose")
    records: list[logging.LogRecord] = []

    class _Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _Capture()
    decomp_logger.addHandler(handler)
    try:
        with TestClient(app) as test_client:
            res = test_client.post(
                "/internal/v1/query",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "conversationId": str(uuid4()),
                    "messageId": str(uuid4()),
                    "question": q,
                    "spaceIds": [str(uuid4())],
                    "language": "fr",
                    "accessFilter": {
                        "userId": str(uuid4()),
                        "schoolIds": [str(uuid4())],
                        "roleNames": ["STUDENT"],
                        "groupIds": [],
                    },
                    "trace": True,
                },
                headers={
                    "Authorization": f"Bearer {_TEST_TOKEN}",
                    "X-Request-Id": "req-decomp-242",
                },
            )
    finally:
        decomp_logger.removeHandler(handler)

    assert res.status_code == 200
    body = res.json()
    assert body["parameters"]["queryDecomposed"] is True
    assert len(body["parameters"]["subQuestions"]) == 2
    assert len(body["parameters"]["effectiveSubQuestions"]) == 2
    assert "query_decompose" in body["trace"]["stageTimingsMs"]

    formatter = JsonLogFormatter()
    for rec in records:
        line = formatter.format(rec)
        assert "plafond mensuel" not in line
        parsed = json.loads(line)
        assert parsed["request_id"] == "req-decomp-242"
        assert "question_sha256" in parsed
