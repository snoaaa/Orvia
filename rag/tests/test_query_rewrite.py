"""Tests for conditional follow-up question rewriting and corpus multi-turn scenarios (#240)."""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    CitationZone,
    ConversationTurn,
    RagAnswerResponse,
    RagQueryRequest,
)
from orvia_rag.core import RagSettings
from orvia_rag.eval.corpus import load_sample_corpus
from orvia_rag.indexing_pipeline.chunk_embedding.embedder import ChunkEmbeddingService
from orvia_rag.indexing_pipeline.chunking.chunker import DocumentChunker
from orvia_rag.indexing_pipeline.index_writer import (
    AccessMetadataPayload,
    build_qdrant_point,
)
from orvia_rag.indexing_pipeline.parsing_ocr.models import (
    DocumentParseResult,
    ExtractedBlock,
    ExtractedPage,
)
from orvia_rag.main import create_app
from orvia_rag.model_providers.base import ProviderEntry, QueryRewriterProvider
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.embedding.providers import (
    FakeEmbeddingProvider,
    FallbackEmbeddingClient,
)
from orvia_rag.model_providers.query_rewriter.providers import (
    FakeQueryRewriterProvider,
    FallbackQueryRewriterClient,
    OpenAICompatibleQueryRewriterProvider,
)
from orvia_rag.model_providers.types import (
    EmbeddingRequest,
    ProviderTimeoutError,
    QueryRewriteRequest,
    QueryRewriteResult,
)
from orvia_rag.query_pipeline.query_preprocessor import (
    FollowUpQueryRewriter,
    needs_query_rewrite,
)
from orvia_rag.query_pipeline.request_receiver import (
    PreparedQueryContext,
    QueryRequestReceiver,
)
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore, build_access_qdrant_filter
from orvia_rag.support.observability import JsonLogFormatter

_TEST_TOKEN = "test-query-rewrite-token-240"


def _make_query_request(
    *,
    question: str,
    language: str = "fr",
    recent_turns: list[ConversationTurn] | None = None,
    rolling_summary: str | None = None,
    space_ids: list[str] | None = None,
) -> RagQueryRequest:
    return RagQueryRequest(
        contract_version=SUPPORTED_CONTRACT_VERSION,
        request_id="req-rewrite-240",
        conversation_id=str(uuid4()),
        message_id=str(uuid4()),
        question=question,
        space_ids=space_ids or [str(uuid4())],
        language=language,  # type: ignore[arg-type]
        access_filter=AccessFilter(
            user_id=str(uuid4()),
            school_ids=[str(uuid4())],
            role_names=["STUDENT"],
            group_ids=[],
        ),
        recent_turns=recent_turns or [],
        rolling_summary=rolling_summary,
        trace=True,
    )


def _make_rewriter_client(provider: QueryRewriterProvider) -> FallbackQueryRewriterClient:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-rewriter",
    )
    chain = ModelRoleChainConfig(role="query_rewriter", primary=target)
    return FallbackQueryRewriterClient(
        chain,
        entries=[ProviderEntry(target=target, provider=provider)],
    )


@pytest.mark.asyncio
async def test_standalone_questions_skip_rewriter_with_zero_calls() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-rewriter",
    )
    fake_provider = FakeQueryRewriterProvider(target)
    client = _make_rewriter_client(fake_provider)
    rewriter = FollowUpQueryRewriter(client, enabled=True)

    # Case 1: No history -> never calls rewriter.
    no_hist_req = _make_query_request(question="Et pour le cycle d'après ?")
    out1 = await rewriter.rewrite(no_hist_req)
    assert out1.was_rewritten is False
    assert out1.skipped_reason == "no_history"
    assert out1.rewritten_query == "Et pour le cycle d'après ?"

    # Case 2: History present, but long self-contained question without pronouns/ellipsis.
    standalone_req = _make_query_request(
        question="Combien de temps ai-je pour contester une note d'examen ?",
        recent_turns=[
            ConversationTurn(
                role="user",
                content="Quand ont lieu les partiels du premier semestre ?",
            ),
            ConversationTurn(
                role="assistant",
                content="Du 12 au 20 décembre 2026 en Amphithéâtre Volta.",
            ),
        ],
    )
    out2 = await rewriter.rewrite(standalone_req)
    assert out2.was_rewritten is False
    assert out2.skipped_reason == "standalone_question"
    assert out2.rewritten_query == standalone_req.question

    assert fake_provider.calls == []


@pytest.mark.asyncio
async def test_corpus_multiturn_conversations_rewrite_and_retrieve_same_passage() -> None:
    bundle = load_sample_corpus()
    assert len(bundle.conversations) >= 10

    # Verify heuristics across all corpus conversations:
    # Turn 1 (no history) never rewrites; elliptical/pronoun turn 2s trigger rewrite.
    follow_up_triggers = 0
    for conv in bundle.conversations:
        should_t1, _ = needs_query_rewrite(conv.turns[0].user_query, [])
        assert should_t1 is False
        history = [
            ConversationTurn(role="user", content=conv.turns[0].user_query),
            ConversationTurn(role="assistant", content=conv.turns[0].expected_answer),
        ]
        should_t2, _ = needs_query_rewrite(conv.turns[1].user_query, history)
        if should_t2:
            follow_up_triggers += 1
    assert follow_up_triggers >= 7

    # End-to-end check on corpus conv-01 (FR) and conv-05 (EN) against in-memory Qdrant:
    # follow-up rewritten query retrieves the exact same top passage as its full standalone query.
    docs_by_id = {d.document_id: d for d in bundle.documents}
    conv01 = next(c for c in bundle.conversations if c.id == "conv-01")
    conv05 = next(c for c in bundle.conversations if c.id == "conv-05")

    expected_map = {
        conv01.turns[1].user_query: conv01.turns[1].expected_standalone_query,
        conv05.turns[1].user_query: conv05.turns[1].expected_standalone_query,
    }

    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-rewriter",
    )
    fake_rewriter = FakeQueryRewriterProvider(
        target,
        rewriter=lambda req: (
            expected_map[req.question],
            (expected_map[req.question],),
        ),
    )
    rewriter = FollowUpQueryRewriter(_make_rewriter_client(fake_rewriter))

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
    await store.ensure_collection("corpus_test_240", vector_size=32, sparse_enabled=True)

    school_id = str(uuid4())
    for doc_id in {
        conv01.turns[1].expected_citations[0].document_id,
        conv05.turns[1].expected_citations[0].document_id,
    }:
        spec = docs_by_id[doc_id]
        parsed_pages = [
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
        ]
        parsed = DocumentParseResult(
            pages=parsed_pages,
            page_count=len(parsed_pages),
            primary_language=spec.language,
        )
        chunks = chunker.chunk_document(
            parsed,
            document_id=spec.document_id,
            version_id=spec.version_id,
            school_id=school_id,
            space_id=spec.space_id,
            document_name=spec.filename,
        ).chunks
        embedded = await chunk_embedder.embed_chunks(chunks, expected_dimension=32)
        access = AccessMetadataPayload(
            school_ids=(school_id,),
            group_ids=(),
            role_ids=(),
            role_names=("STUDENT",),
            user_ids=(),
            is_published=True,
        )
        points = [
            build_qdrant_point(item, access=access, deleted=False, is_active=True, index_version=1)
            for item in embedded.items
        ]
        await store.upsert_points("corpus_test_240", points)

    for conv in (conv01, conv05):
        turn1, turn2 = conv.turns[0], conv.turns[1]
        follow_req = _make_query_request(
            question=turn2.user_query,
            language=conv.language,
            space_ids=[conv.space_id],
            recent_turns=[
                ConversationTurn(role="user", content=turn1.user_query),
                ConversationTurn(role="assistant", content=turn1.expected_answer),
            ],
        )
        follow_req.access_filter.school_ids = [school_id]
        outcome = await rewriter.rewrite(follow_req)
        assert outcome.was_rewritten is True
        assert outcome.language == conv.language
        assert outcome.rewritten_query == turn2.expected_standalone_query

        q_vec_rewritten = (
            await emb_client.embed(
                EmbeddingRequest(texts=(outcome.rewritten_query,), input_type="query")
            )
        ).vectors[0]
        q_vec_full = (
            await emb_client.embed(
                EmbeddingRequest(texts=(turn2.expected_standalone_query,), input_type="query")
            )
        ).vectors[0]
        acl = build_access_qdrant_filter(
            access_filter=follow_req.access_filter,
            space_ids=follow_req.space_ids,
        )
        hits_rewritten = await store.client.query_points(
            collection_name="corpus_test_240",
            query=list(q_vec_rewritten),
            using="dense",
            query_filter=acl,
            limit=3,
        )
        hits_full = await store.client.query_points(
            collection_name="corpus_test_240",
            query=list(q_vec_full),
            using="dense",
            query_filter=acl,
            limit=3,
        )
        assert [p.id for p in hits_rewritten.points] == [p.id for p in hits_full.points]
        assert hits_rewritten.points
        assert hits_rewritten.points[0].payload is not None
        assert (
            hits_rewritten.points[0].payload["document_id"]
            == turn2.expected_citations[0].document_id
        )

    await store.aclose()


@pytest.mark.asyncio
async def test_rewriter_timeout_and_error_fall_back_to_original_question() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="slow-rewriter",
    )

    class _SlowProvider:
        def __init__(self, target_cfg: ModelTargetConfig) -> None:
            self.target = target_cfg

        async def rewrite(self, request: QueryRewriteRequest) -> QueryRewriteResult:
            del request
            await asyncio.sleep(0.5)
            raise AssertionError("Should have timed out before returning")

    slow_rewriter = FollowUpQueryRewriter(
        _make_rewriter_client(_SlowProvider(target)),
        timeout_seconds=0.1,
    )
    req = _make_query_request(
        question="Et pour les bourses ?",
        recent_turns=[
            ConversationTurn(role="user", content="Quel est le tarif du cycle A ?"),
            ConversationTurn(role="assistant", content="4200 EUR par an."),
        ],
    )
    timeout_out = await slow_rewriter.rewrite(req)
    assert timeout_out.was_rewritten is False
    assert timeout_out.fallback_used is True
    assert timeout_out.fallback_reason == "timeout"
    assert timeout_out.rewritten_query == req.question

    failing_provider = FakeQueryRewriterProvider(
        target,
        error_to_raise=ProviderTimeoutError(
            "upstream timeout",
            role="query_rewriter",
            provider="deepseek",
            model="deepseek-chat",
            error_code="TIMEOUT",
        ),
    )
    failing_rewriter = FollowUpQueryRewriter(_make_rewriter_client(failing_provider))
    err_out = await failing_rewriter.rewrite(req)
    assert err_out.was_rewritten is False
    assert err_out.fallback_used is True
    assert err_out.rewritten_query == req.question


@pytest.mark.asyncio
async def test_openai_compatible_rewriter_preserves_language_and_http_response_metadata() -> None:
    captured_payloads: list[dict[str, object]] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        captured_payloads.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": json.dumps(
                                {
                                    "standalone_query": (
                                        "Quel est le tarif annuel du Cycle Ingénieur B ?"
                                    ),
                                    "search_queries": [
                                        "tarif annuel Cycle Ingénieur B",
                                    ],
                                    "detected_language": "fr",
                                    "is_follow_up": True,
                                }
                            )
                        }
                    }
                ],
                "usage": {"prompt_tokens": 90, "completion_tokens": 22},
            },
        )

    target = ModelTargetConfig(
        provider="deepseek",
        deployment_type="remote",
        model_name="deepseek-chat",
        base_url="https://api.deepseek.com/v1",
        api_key=SecretStr("sk-test-rewriter"),
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler)) as http_client:
        provider = OpenAICompatibleQueryRewriterProvider(target, http_client)
        chain = ModelRoleChainConfig(role="query_rewriter", primary=target)
        client = FallbackQueryRewriterClient(
            chain,
            entries=[ProviderEntry(target=target, provider=provider)],
        )
        rewriter = FollowUpQueryRewriter(client)

        class _EchoQueryRunner:
            async def execute(self, context: PreparedQueryContext) -> RagAnswerResponse:
                now = datetime.now(tz=UTC)
                return RagAnswerResponse(
                    contract_version=SUPPORTED_CONTRACT_VERSION,
                    request_id=context.request_id,
                    id=context.request.message_id,
                    conversation_id=context.request.conversation_id,
                    role="assistant",
                    content="Requête traitée.",
                    model_used="test-echo",
                    parameters={"effectiveQuery": context.effective_query},
                    status="done",
                    not_enough_evidence=True,
                    citations=[],
                    retrieved_passages=[],
                    created_at=now,
                    updated_at=now,
                )

        settings = RagSettings(
            _env_file=None,
            app_env="test",
            service_token=SecretStr(_TEST_TOKEN),
            relational_store_url=None,
            vector_store_url=None,
            redis_url=None,
        )
        receiver = QueryRequestReceiver(
            settings,
            pipeline_runner=_EchoQueryRunner(),
            query_rewriter=rewriter,
        )
        app = create_app(settings=settings, probes=[], query_receiver=receiver)

        rewrite_logger = logging.getLogger("orvia_rag.query.preprocessor.rewrite")
        records: list[logging.LogRecord] = []

        class _Capture(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                records.append(record)

        handler = _Capture()
        rewrite_logger.addHandler(handler)
        try:
            with TestClient(app) as test_client:
                res = test_client.post(
                    "/internal/v1/query",
                    json={
                        "contractVersion": SUPPORTED_CONTRACT_VERSION,
                        "conversationId": str(uuid4()),
                        "messageId": str(uuid4()),
                        "question": "Et pour le cycle d'après ?",
                        "spaceIds": [str(uuid4())],
                        "language": "fr",
                        "accessFilter": {
                            "userId": str(uuid4()),
                            "schoolIds": [str(uuid4())],
                            "roleNames": ["STUDENT"],
                            "groupIds": [],
                        },
                        "recentTurns": [
                            {
                                "role": "user",
                                "content": "Quel est le tarif annuel du Cycle Préparatoire A ?",
                            },
                            {"role": "assistant", "content": "4200 EUR par an."},
                        ],
                        "trace": True,
                    },
                    headers={
                        "Authorization": f"Bearer {_TEST_TOKEN}",
                        "X-Request-Id": "req-http-rewrite-240",
                    },
                )
        finally:
            rewrite_logger.removeHandler(handler)

    assert res.status_code == 200
    body = res.json()
    assert body["parameters"]["queryRewritten"] is True
    assert body["parameters"]["originalQuestion"] == "Et pour le cycle d'après ?"
    assert body["parameters"]["rewrittenQuery"] == "Quel est le tarif annuel du Cycle Ingénieur B ?"
    assert body["parameters"]["effectiveQuery"] == "Quel est le tarif annuel du Cycle Ingénieur B ?"
    assert "query_rewrite" in body["trace"]["stageTimingsMs"]
    assert len(captured_payloads) == 1

    formatter = JsonLogFormatter()
    log_lines = [formatter.format(r) for r in records]
    assert log_lines
    for line in log_lines:
        assert "Et pour le cycle d'après" not in line
        assert "Cycle Ingénieur B" not in line
        parsed = json.loads(line)
        assert parsed["request_id"] == "req-http-rewrite-240"
        assert "question_sha256" in parsed
        assert "rewritten_query_sha256" in parsed
