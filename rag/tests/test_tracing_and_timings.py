"""Tests for #263 tracing, canonical stage timings, slow-query warnings & OTLP export."""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from orvia_rag.contracts import (
    AccessFilter,
    RagAnswerResponse,
    RagQueryRequest,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.query_pipeline.request_receiver import (
    PreparedQueryContext,
    QueryRequestReceiver,
)
from orvia_rag.support.observability import (
    CANONICAL_QUERY_STAGES,
    InMemoryTraceExporter,
    JsonLogFormatter,
    bind_request_id,
    normalize_stage_timings,
)


def test_normalize_stage_timings_populates_all_canonical_stages() -> None:
    timings = normalize_stage_timings(
        {
            "request_receive": 1.2,
            "collection_resolve": 0.8,
            "query_rewrite": 12.0,
            "query_embedding": 9.5,
            "retrieval_dense": 11.2,
            "retrieval_sparse": 8.4,
            "fusion": 2.1,
            "rerank": 45.0,
            "context_assembly": 1.5,
            "generation": 180.0,
            "citation_verify": 0.9,
        }
    )
    for stage in CANONICAL_QUERY_STAGES:
        assert stage in timings
    assert timings["receive"] == 2.0
    assert timings["rewrite"] == 12.0
    assert timings["embed"] == 9.5
    assert timings["dense"] == 11.2
    assert timings["sparse"] == 8.4
    assert timings["fusion"] == 2.1
    assert timings["rerank"] == 45.0
    assert timings["assemble"] == 1.5
    assert timings["generate"] == 180.0
    assert timings["verify"] == 0.9


@pytest.mark.asyncio
async def test_query_receiver_returns_stage_timings_exports_otlp_and_logs_slow_queries() -> None:
    exporter = InMemoryTraceExporter()
    settings = RagSettings(
        _env_file=None,
        relational_store_url=None,
        vector_store_url=None,
        redis_url=None,
        known_space_ids=["22222222-2222-4222-8222-222222222222"],
        slow_query_threshold_ms=5.0,
    )

    class _TimedRunner:
        async def execute(self, context: PreparedQueryContext) -> RagAnswerResponse:
            await asyncio.sleep(0.012)
            context.timer.record_stage("query_embedding", 11.0)
            context.timer.record_stage("retrieval_dense", 14.0)
            context.timer.record_stage("retrieval_sparse", 9.0)
            context.timer.record_stage("fusion", 2.0)
            context.timer.record_stage("rerank", 50.0)
            context.timer.record_stage("context_assembly", 3.0)
            context.timer.record_stage("generation", 240.0)
            context.timer.record_stage("citation_verify", 1.5)
            now = datetime.now(tz=UTC)
            return RagAnswerResponse(
                request_id=context.request_id,
                id=context.request.message_id,
                conversation_id=context.request.conversation_id,
                content="I do not have enough verified evidence.",
                model_used="deepseek-chat",
                status="done",
                not_enough_evidence=True,
                citations=[],
                created_at=now,
                updated_at=now,
            )

    receiver = QueryRequestReceiver(
        settings,
        pipeline_runner=_TimedRunner(),
        trace_exporter=exporter,
    )

    trace_logger = logging.getLogger("orvia_rag.observability.tracing")
    trace_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    trace_logger.addHandler(handler)
    try:
        req = RagQueryRequest(
            request_id="req-trace-263",
            conversation_id=str(uuid4()),
            message_id=str(uuid4()),
            question="Confidentiel : quel est l'horaire ?",
            space_ids=["22222222-2222-4222-8222-222222222222"],
            language="fr",
            access_filter=AccessFilter(
                user_id=str(uuid4()),
                school_ids=[str(uuid4())],
                role_names=["STUDENT"],
                group_ids=[],
            ),
            trace=True,
        )
        with bind_request_id("req-trace-263"):
            ans = await receiver.handle_query(req, request_id="req-trace-263")
    finally:
        trace_logger.removeHandler(handler)

    # Every answer carries canonical per-stage timings & traceId
    assert ans.parameters is not None
    assert isinstance(ans.parameters["traceId"], str) and len(ans.parameters["traceId"]) == 32
    stage_map = ans.parameters["stageTimingsMs"]
    assert isinstance(stage_map, dict)
    for stage in CANONICAL_QUERY_STAGES:
        assert stage in stage_map
    assert stage_map["generate"] == 240.0
    assert ans.trace is not None
    assert ans.trace.stage_timings_ms["rerank"] == 50.0

    # OTLP-compatible span export verified
    assert len(exporter.spans) >= 8
    otlp_root = exporter.spans[-1].to_otlp_dict()
    assert otlp_root["name"] == "rag.query"
    assert len(otlp_root["traceId"]) == 32
    assert len(otlp_root["spanId"]) == 16

    # Slow query warning emitted cleanly with request_id and zero raw query leakage
    serialized = "\n".join(JsonLogFormatter().format(rec) for rec in records)
    assert "req-trace-263" in serialized
    assert "slow_query" in serialized
    assert "generate" in serialized
    assert "Confidentiel" not in serialized
