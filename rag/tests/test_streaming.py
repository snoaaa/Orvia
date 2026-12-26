"""Streaming delivery, citation reconciliation, and cancellation tests for #257."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    CitationZone,
    RagAnswerResponse,
    RagQueryRequest,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.main import create_app
from orvia_rag.model_providers import (
    FakeGenerationProvider,
    FallbackGenerationClient,
    ModelRoleChainConfig,
    ModelRouter,
    ModelTargetConfig,
    OpenAICompatibleGenerationProvider,
    ProviderEntry,
    build_model_router,
)
from orvia_rag.query_pipeline.context_assembly import ContextAssembler
from orvia_rag.query_pipeline.generation import AnswerStreamEvent, AnswerStreamService
from orvia_rag.query_pipeline.post_processor import GroundednessCheckerService
from orvia_rag.query_pipeline.prompt_builder import PromptBuilder
from orvia_rag.query_pipeline.request_receiver import PreparedQueryContext, QueryTimer
from orvia_rag.query_pipeline.retrieval import RetrievedChunkCandidate
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _build_query_context(
    responder_text: str,
    *,
    stream_delay_seconds: float = 0.0,
    stream_chunk_size: int = 8,
    request_stream: bool = True,
) -> tuple[
    AnswerStreamService,
    ModelRouter,
    RagQueryRequest,
    ContextAssembler,
    list[RetrievedChunkCandidate],
]:
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    cand = RetrievedChunkCandidate(
        chunk_id="chunk-stream-1",
        score=0.93,
        document_id=doc_id,
        version_id=ver_id,
        document_name="library.pdf",
        version_number=2,
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        language="fr",
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("b-1",),
        section_title="Horaires",
        is_table=False,
        chunk_index=0,
        zone=CitationZone(x=0.1, y=0.2, width=0.7, height=0.15),
        text="La bibliothèque est ouverte jusqu'à 19h30 du lundi au vendredi.",
        rerank_score=0.93,
    )
    target = ModelTargetConfig(
        provider="deepseek",
        deployment_type="remote",
        model_name="deepseek-chat",
        input_price_per_1m_tokens=0.28,
        output_price_per_1m_tokens=0.42,
    )
    provider = FakeGenerationProvider(
        target=target,
        responder=lambda _req: responder_text,
        stream_chunk_size=stream_chunk_size,
        stream_delay_seconds=stream_delay_seconds,
    )
    chain = ModelRoleChainConfig(role="generation", primary=target)
    client = FallbackGenerationClient(
        chain_config=chain,
        entries=[ProviderEntry(target=target, provider=provider)],
    )
    settings = RagSettings(_env_file=None)
    router = build_model_router(settings.build_model_suite_config())
    router.generation = client

    req = RagQueryRequest(
        request_id="req-stream-257",
        conversation_id=str(uuid4()),
        message_id=str(uuid4()),
        question="Jusqu'à quelle heure ouvre la bibliothèque ?",
        space_ids=[cand.space_id],
        language="fr",
        access_filter=AccessFilter(
            user_id=str(uuid4()),
            school_ids=[cand.school_id],
            role_names=["STUDENT"],
            group_ids=[],
        ),
        stream=request_stream,
    )
    svc = AnswerStreamService.from_settings(settings, router)
    return svc, router, req, ContextAssembler(), [cand]


@pytest.mark.asyncio
async def test_stream_delivers_first_tokens_early_and_replaces_text_on_bad_citation() -> None:
    svc, router, req, assembler, cands = _build_query_context(
        "La bibliothèque ferme à 19h30 [1, 99].",
        stream_delay_seconds=0.04,
        stream_chunk_size=10,
    )
    ctx = assembler.assemble(cands)
    prompt = PromptBuilder().build(question=req.question, context=ctx, language="fr")
    timer = QueryTimer()

    events: list[AnswerStreamEvent] = []
    t_start = time.perf_counter()
    first_delta_elapsed: float | None = None
    try:
        async for ev in svc.stream_answer(
            prompt=prompt,
            context=ctx,
            query_request=req,
            source_candidates=cands,
            timer=timer,
            chunks_retrieved=1,
        ):
            if ev.type == "delta" and first_delta_elapsed is None:
                first_delta_elapsed = time.perf_counter() - t_start
            events.append(ev)
    finally:
        await router.aclose()

    total_elapsed = time.perf_counter() - t_start
    deltas = [ev for ev in events if ev.type == "delta"]
    finals = [ev for ev in events if ev.type == "final"]
    assert len(deltas) >= 3
    assert len(finals) == 1
    assert first_delta_elapsed is not None
    assert first_delta_elapsed < total_elapsed * 0.6

    final_ev = finals[0]
    assert final_ev.replaced_text is True
    assert final_ev.answer is not None
    assert final_ev.answer.content == "La bibliothèque ferme à 19h30 [1]."
    assert [c.marker for c in final_ev.answer.citations] == [1]
    assert final_ev.answer.metrics is not None
    assert final_ev.answer.metrics.citations_valid == 1
    assert final_ev.answer.metrics.citations_invalid == 1


@pytest.mark.asyncio
async def test_stream_handles_cancellation_and_logs_without_leaking_text() -> None:
    svc, router, req, assembler, cands = _build_query_context(
        "La bibliothèque ferme à 19h30 [1]. Texte additionnel très long.",
        stream_delay_seconds=0.03,
        stream_chunk_size=8,
    )
    ctx = assembler.assemble(cands)
    prompt = PromptBuilder().build(question=req.question, context=ctx, language="fr")

    stream_logger = logging.getLogger("orvia_rag.query.streaming")
    stream_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    stream_logger.addHandler(handler)

    seen_deltas = 0

    async def _cancel_after_two() -> bool:
        return seen_deltas >= 2

    try:
        with bind_request_id("req-cancel-257"):
            stream = svc.stream_answer(
                prompt=prompt,
                context=ctx,
                query_request=req,
                source_candidates=cands,
                request_id="req-cancel-257",
                cancel_check=_cancel_after_two,
            )
            with pytest.raises(asyncio.CancelledError):
                async for ev in stream:
                    if ev.type == "delta":
                        seen_deltas += 1
    finally:
        stream_logger.removeHandler(handler)
        await router.aclose()

    assert seen_deltas == 2
    serialized = "\n".join(JsonLogFormatter().format(rec) for rec in records)
    assert "req-cancel-257" in serialized
    assert "bibliothèque" not in serialized


@pytest.mark.asyncio
async def test_openai_compatible_sse_provider_streams_chunks_and_usage() -> None:
    sse_body = (
        'data: {"choices":[{"delta":{"content":"Open at "}}]}\n\n'
        'data: {"choices":[{"delta":{"content":"08:00 [1]."},"finish_reason":"stop"}],'
        '"usage":{"prompt_tokens":20,"completion_tokens":8}}\n\n'
        "data: [DONE]\n\n"
    )
    transport = httpx.MockTransport(
        lambda _req: httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse_body.encode("utf-8"),
        )
    )
    async with httpx.AsyncClient(transport=transport) as client:
        provider = OpenAICompatibleGenerationProvider(
            ModelTargetConfig(
                provider="deepseek",
                deployment_type="remote",
                model_name="deepseek-chat",
                base_url="https://api.example.invalid/v1",
                api_key=SecretStr("sk-test"),
                input_price_per_1m_tokens=0.28,
                output_price_per_1m_tokens=0.42,
            ),
            client,
        )
        req_prompt = _build_query_context("x")[3]
        _ = req_prompt
        from orvia_rag.model_providers.types import GenerationMessage, GenerationRequest

        chunks = [
            c
            async for c in provider.generate_stream(
                GenerationRequest(messages=[GenerationMessage(role="user", content="Hi")])
            )
        ]

    assert "".join(c.delta for c in chunks) == "Open at 08:00 [1]."
    assert chunks[-1].is_final is True
    assert chunks[-1].usage is not None
    assert chunks[-1].usage.tokens_in == 20
    assert chunks[-1].usage.tokens_out == 8


def test_http_query_supports_both_streaming_sse_and_non_streaming_json() -> None:
    svc, router, req, assembler, cands = _build_query_context(
        "La bibliothèque ferme à 19h30 [1].",
        stream_chunk_size=12,
    )

    class _StreamAndSyncRunner:
        async def execute(self, context: PreparedQueryContext) -> RagAnswerResponse:
            assembled = assembler.assemble(cands)
            prompt = PromptBuilder().build(
                question=context.effective_query,
                context=assembled,
                language=context.request.language,
            )
            final_ev: AnswerStreamEvent | None = None
            async for ev in svc.stream_answer(
                prompt=prompt,
                context=assembled,
                query_request=context.request,
                source_candidates=cands,
                timer=context.timer,
                chunks_retrieved=1,
            ):
                if ev.type == "final":
                    final_ev = ev
            assert final_ev is not None and final_ev.answer is not None
            return final_ev.answer

        def execute_stream(self, context: PreparedQueryContext) -> AsyncIterator[AnswerStreamEvent]:
            assembled = assembler.assemble(cands)
            prompt = PromptBuilder().build(
                question=context.effective_query,
                context=assembled,
                language=context.request.language,
            )
            return svc.stream_answer(
                prompt=prompt,
                context=assembled,
                query_request=context.request,
                source_candidates=cands,
                timer=context.timer,
                chunks_retrieved=1,
            )

    settings = RagSettings(
        _env_file=None,
        service_token=SecretStr("dev-rag-service-token"),
        relational_store_url=None,
        vector_store_url=None,
        redis_url=None,
        known_space_ids=[cands[0].space_id],
    )
    app = create_app(settings=settings)
    headers = {
        "Authorization": "Bearer dev-rag-service-token",
        "X-Orvia-Contract-Version": SUPPORTED_CONTRACT_VERSION,
        "X-Request-Id": "req-http-stream-257",
    }

    try:
        with TestClient(app) as test_client:
            app.state.query_receiver._pipeline_runner = _StreamAndSyncRunner()

            # Non-streaming path keeps working unchanged
            sync_payload = req.model_copy(update={"stream": False}).model_dump(
                mode="json", by_alias=True
            )
            sync_resp = test_client.post("/internal/v1/query", json=sync_payload, headers=headers)
            assert sync_resp.status_code == 200
            assert sync_resp.json()["content"] == "La bibliothèque ferme à 19h30 [1]."

            # Streaming path via /internal/v1/query (stream=True) returns SSE frames
            sse_payload = req.model_copy(update={"stream": True}).model_dump(
                mode="json", by_alias=True
            )
            with test_client.stream(
                "POST", "/internal/v1/query", json=sse_payload, headers=headers
            ) as resp:
                assert resp.status_code == 200
                assert "text/event-stream" in resp.headers["content-type"]
                raw_sse = "".join(resp.iter_text())

            data_lines = [
                json.loads(line[5:].strip())
                for line in raw_sse.splitlines()
                if line.startswith("data:")
            ]
            assert any(item["type"] == "delta" for item in data_lines)
            assert data_lines[-1]["type"] == "final"
            assert data_lines[-1]["answer"]["citations"][0]["marker"] == 1

            # Unknown space returns canonical 404 JSON BEFORE starting SSE HTTP 200 stream.
            missing_payload = req.model_copy(
                update={"space_ids": [str(uuid4())], "stream": True}
            ).model_dump(mode="json", by_alias=True)
            err_resp = test_client.post(
                "/internal/v1/query/stream",
                json=missing_payload,
                headers=headers,
            )
            assert err_resp.status_code == 404
            assert err_resp.json()["errorCode"] == "RAG_SPACE_NOT_FOUND"

            # Errors raised mid-stream emit an SSE error frame instead of silently closing empty.
            class _FailingStreamRunner(_StreamAndSyncRunner):
                async def execute_stream(
                    self, context: PreparedQueryContext
                ) -> AsyncIterator[AnswerStreamEvent]:
                    if False:
                        yield AnswerStreamEvent(
                            type="delta",
                            request_id=context.request_id,
                            index=0,
                        )
                    from orvia_rag.contracts import ContractError, ContractErrorCode

                    raise ContractError(
                        ContractErrorCode.RAG_MODEL_UNAVAILABLE,
                        "Upstream provider unavailable mid-stream",
                        retryable=True,
                    )

            app.state.query_receiver._pipeline_runner = _FailingStreamRunner()
            app.state.query_receiver._stream_runner = _FailingStreamRunner()
            with test_client.stream(
                "POST", "/internal/v1/query/stream", json=sse_payload, headers=headers
            ) as fail_stream:
                assert fail_stream.status_code == 200
                fail_raw = "".join(fail_stream.iter_text())
            fail_events = [
                json.loads(line[5:].strip())
                for line in fail_raw.splitlines()
                if line.startswith("data:")
            ]
            assert len(fail_events) == 1
            assert fail_events[0]["type"] == "error"
            assert fail_events[0]["error"]["errorCode"] == "RAG_MODEL_UNAVAILABLE"
    finally:
        asyncio.run(router.aclose())


@pytest.mark.asyncio
async def test_stream_applies_groundedness_checker_and_sets_replaced_text() -> None:
    _, router, req, assembler, cands = _build_query_context(
        "La bibliothèque ferme à 19h30 [1]. La cafétéria coûte exactement 99 euros par repas [1].",
        stream_chunk_size=16,
    )
    checker = GroundednessCheckerService(
        enabled=True,
        mode="heuristic",
        min_supported_ratio=0.99,
        on_failure="soften",
    )
    svc = AnswerStreamService(model_router=router, groundedness_checker=checker)
    ctx = assembler.assemble(cands)
    prompt = PromptBuilder().build(question=req.question, context=ctx, language="fr")

    events: list[AnswerStreamEvent] = []
    try:
        async for ev in svc.stream_answer(
            prompt=prompt,
            context=ctx,
            query_request=req,
            source_candidates=cands,
            chunks_retrieved=1,
        ):
            events.append(ev)
    finally:
        await router.aclose()

    finals = [ev for ev in events if ev.type == "final"]
    assert len(finals) == 1
    final_ev = finals[0]
    assert final_ev.replaced_text is True
    assert final_ev.answer is not None
    assert "19h30" in final_ev.answer.content
    assert "99 euros" not in final_ev.answer.content
    assert final_ev.answer.parameters is not None
    assert final_ev.answer.parameters["groundednessChecked"] is True
    assert final_ev.answer.parameters["groundednessAction"] == "softened"
