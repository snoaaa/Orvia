"""Security, ACL-isolation, TTL expiry, and invalidation tests for #262 answer cache."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest

from orvia_rag.contracts import (
    AccessFilter,
    AccessRuleSnapshot,
    CitationZone,
    MessageCitation,
    RagAnswerResponse,
    RagQueryRequest,
    RagRequestMetricsPayload,
)
from orvia_rag.core import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding.models import (
    ChunkEmbeddingResult,
    EmbeddedChunk,
)
from orvia_rag.indexing_pipeline.chunking.models import ChunkPageSpan, DocumentChunk
from orvia_rag.indexing_pipeline.index_writer import VectorIndexWriterService
from orvia_rag.indexing_pipeline.reindex import CollectionReindexService
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import DefaultIndexingJobExecutor
from orvia_rag.query_pipeline.request_receiver import hash_access_filter
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.cache import AnswerCacheService, InMemoryCacheStore
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id
from orvia_rag.workers.runner import WorkerRuntime


def _make_request(
    *,
    user_id: str,
    school_ids: list[str],
    group_ids: list[str] | None = None,
    space_ids: list[str] | None = None,
) -> RagQueryRequest:
    return RagQueryRequest(
        conversation_id=str(uuid4()),
        message_id=str(uuid4()),
        question="What are the campus opening hours?",
        space_ids=space_ids or [],
        language="en",
        access_filter=AccessFilter(
            user_id=user_id,
            school_ids=school_ids,
            role_names=["STUDENT"],
            group_ids=group_ids or [],
        ),
    )


def _make_answer(req: RagQueryRequest, *, not_enough_evidence: bool = False) -> RagAnswerResponse:
    now = datetime.now(tz=UTC)
    citations = (
        []
        if not_enough_evidence
        else [
            MessageCitation(
                id=str(uuid4()),
                marker=1,
                document_id=str(uuid4()),
                version_id=str(uuid4()),
                document_name="campus-guide.pdf",
                version_number=1,
                page_or_image_id="page-1",
                excerpt="The campus opens at 08:00.",
                zone=CitationZone(x=0.1, y=0.2, width=0.6, height=0.1),
            )
        ]
    )
    content = (
        "I do not have enough verified evidence in the provided documents to answer this question."
        if not_enough_evidence
        else "The campus opens at 08:00 [1]."
    )
    return RagAnswerResponse(
        request_id="req-orig-cache",
        id=req.message_id,
        conversation_id=req.conversation_id,
        content=content,
        model_used="deepseek-chat",
        parameters={"promptVersion": "prompt-v1"},
        status="done",
        not_enough_evidence=not_enough_evidence,
        citations=citations,
        metrics=RagRequestMetricsPayload(
            model_used="deepseek-chat",
            latency_total_ms=145.0,
            generation_ms=110.0,
            tokens_in=300,
            tokens_out=20,
            cost=0.00012,
            citations_valid=0 if not_enough_evidence else 1,
            insufficient_evidence=not_enough_evidence,
        ),
        created_at=now,
        updated_at=now,
    )


@pytest.mark.asyncio
async def test_answer_cache_never_serves_across_different_access_scopes_or_logs_pii() -> None:
    clock_now = [1000.0]
    store = InMemoryCacheStore(
        namespace="ans:v1",
        default_ttl_seconds=300,
        clock_fn=lambda: clock_now[0],
    )
    cache = AnswerCacheService(store, ttl_seconds=300)

    school_1 = str(uuid4())
    user_a = str(uuid4())
    user_b = str(uuid4())
    grp_a = str(uuid4())
    grp_b = str(uuid4())
    req_a = _make_request(user_id=user_a, school_ids=[school_1], group_ids=[grp_a])
    req_b = _make_request(user_id=user_b, school_ids=[school_1], group_ids=[grp_b])
    req_a2 = _make_request(user_id=user_a, school_ids=[school_1], group_ids=[grp_a])

    acl_a = hash_access_filter(req_a.access_filter, req_a.space_ids)
    acl_b = hash_access_filter(req_b.access_filter, req_b.space_ids)
    acl_a2 = hash_access_filter(req_a2.access_filter, req_a2.space_ids)
    assert acl_a == acl_a2
    assert acl_a != acl_b

    ans_a = _make_answer(req_a, not_enough_evidence=False)
    await cache.store_answer(
        standalone_query=req_a.question,
        access_filter_sha256=acl_a,
        prompt_version="prompt-v1",
        model_name="deepseek-chat",
        language="en",
        response=ans_a,
    )

    # Zero plaintext question or user_id in Redis/cache key
    assert len(store.live_keys()) == 1
    stored_key = store.live_keys()[0]
    assert "opening hours" not in stored_key
    assert user_a not in stored_key

    # User B with a different access filter MUST miss
    miss_b = await cache.get_cached_answer(
        standalone_query=req_b.question,
        access_filter_sha256=acl_b,
        prompt_version="prompt-v1",
        model_name="deepseek-chat",
        language="en",
        target_request=req_b,
    )
    assert miss_b is None

    # User A2 with identical access filter hits and zeros out runtime generation cost
    ac_logger = logging.getLogger("orvia_rag.cache.answer")
    ac_logger.setLevel(logging.INFO)
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _CaptureHandler()
    ac_logger.addHandler(handler)
    try:
        with bind_request_id("req-cache-hit-262"):
            hit_a2 = await cache.get_cached_answer(
                standalone_query=req_a2.question,
                access_filter_sha256=acl_a2,
                prompt_version="prompt-v1",
                model_name="deepseek-chat",
                language="en",
                target_request=req_a2,
                elapsed_ms=2.5,
            )
    finally:
        ac_logger.removeHandler(handler)

    assert hit_a2 is not None
    assert hit_a2.id == req_a2.message_id
    assert hit_a2.parameters is not None and hit_a2.parameters["cacheHit"] is True
    assert hit_a2.metrics is not None and hit_a2.metrics.cost == 0.0

    # Short TTL expiration removes entry cleanly
    clock_now[0] += 301.0
    expired_hit = await cache.get_cached_answer(
        standalone_query=req_a2.question,
        access_filter_sha256=acl_a2,
        prompt_version="prompt-v1",
        model_name="deepseek-chat",
        language="en",
        target_request=req_a2,
    )
    assert expired_hit is None

    serialized = "\n".join(JsonLogFormatter().format(rec) for rec in records)
    assert "req-cache-hit-262" in serialized
    assert "campus opens" not in serialized
    assert "opening hours" not in serialized


@pytest.mark.asyncio
async def test_answer_cache_caches_insufficient_evidence_and_invalidates_on_acl_and_delete(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "rag_cache_262.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    qdrant_store = QdrantVectorStore.in_memory()
    mem_store = InMemoryCacheStore(namespace="ans:v1", default_ttl_seconds=300)
    cache = AnswerCacheService(mem_store, repository=repo, ttl_seconds=300)
    writer = VectorIndexWriterService(qdrant_store, repository=repo, answer_cache=cache)

    school_id = str(uuid4())
    space_id = str(uuid4())
    doc_id = str(uuid4())
    ver_id = str(uuid4())

    req = _make_request(user_id=str(uuid4()), school_ids=[school_id], space_ids=[space_id])
    acl_hash = hash_access_filter(req.access_filter, req.space_ids)
    neg_ans = _make_answer(req, not_enough_evidence=True)

    await cache.store_answer(
        standalone_query=req.question,
        access_filter_sha256=acl_hash,
        prompt_version="prompt-v1",
        model_name="deepseek-chat",
        language="en",
        response=neg_ans,
    )
    hit_neg = await cache.get_cached_answer(
        standalone_query=req.question,
        access_filter_sha256=acl_hash,
        prompt_version="prompt-v1",
        model_name="deepseek-chat",
        language="en",
        target_request=req,
    )
    assert hit_neg is not None
    assert hit_neg.not_enough_evidence is True

    # Indexing a new document bumps index_version -> old cached answer becomes unreachable at once
    zone = CitationZone(x=0.1, y=0.1, width=0.5, height=0.1)
    chunk = DocumentChunk(
        chunk_id=str(uuid4()),
        chunk_index=0,
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        document_name="guide.pdf",
        version_number=1,
        text="Campus opens at 08:00.",
        raw_text="Campus opens at 08:00.",
        token_count=6,
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("b-1",),
        zone=zone,
        page_zones=(
            ChunkPageSpan(
                page_number=1,
                page_or_image_id="page-1",
                block_ids=("b-1",),
                zone=zone,
            ),
        ),
        language="en",
        section_title="Hours",
        is_table=False,
    )
    emb = EmbeddedChunk(
        chunk=chunk,
        dense_vector=tuple([0.1] * 8),
        sparse_vector=None,
        embedding_model="fake-emb",
        embedding_model_version="v1",
        embedding_dimension=8,
        provider_used="fake",
    )
    emb_result = ChunkEmbeddingResult(
        items=[emb],
        embedding_model="fake-emb",
        embedding_model_version="v1",
        embedding_dimension=8,
        provider_used="fake",
        sparse_source="none",
    )
    col_cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="fake-emb",
        embedding_dimension=8,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )
    repo.upsert_registry_entry(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=col_cfg.id,
        checksum="a" * 64,
        index_state="pending",
    )
    ingest_msg = RagIngestQueueMessage(
        job_id=str(uuid4()),
        idempotency_key=f"ingest:{doc_id}:{ver_id}:1",
        request_id="req-idx-262",
        action="index",
        school_id=school_id,
        space_id=space_id,
        document_id=doc_id,
        version_id=ver_id,
        version_no=1,
        collection_id=col_cfg.id,
        storage_key=f"{space_id}/{ver_id}/guide.pdf",
        mime_type="application/pdf",
        checksum="a" * 64,
        access_rules=[AccessRuleSnapshot(type="school", target_id=school_id)],
        enqueued_at=datetime.now(tz=UTC),
    )
    await writer.write_version_chunks(message=ingest_msg, embedding_result=emb_result, page_count=1)

    assert (
        await cache.get_cached_answer(
            standalone_query=req.question,
            access_filter_sha256=acl_hash,
            prompt_version="prompt-v1",
            model_name="deepseek-chat",
            language="en",
            target_request=req,
        )
        is None
    )

    # Re-cache under new index_version, then verify update_access_metadata invalidates it at once
    await cache.store_answer(
        standalone_query=req.question,
        access_filter_sha256=acl_hash,
        prompt_version="prompt-v1",
        model_name="deepseek-chat",
        language="en",
        response=_make_answer(req),
    )
    await writer.update_access_metadata(
        message=ingest_msg.model_copy(update={"action": "update_access"})
    )
    assert (
        await cache.get_cached_answer(
            standalone_query=req.question,
            access_filter_sha256=acl_hash,
            prompt_version="prompt-v1",
            model_name="deepseek-chat",
            language="en",
            target_request=req,
        )
        is None
    )

    # Re-cache, then verify delete_chunks both bumps index_version AND purges stored entries
    await cache.store_answer(
        standalone_query=req.question,
        access_filter_sha256=acl_hash,
        prompt_version="prompt-v1",
        model_name="deepseek-chat",
        language="en",
        response=_make_answer(req),
    )
    assert len(mem_store.live_keys()) == 3
    await writer.delete_chunks(message=ingest_msg.model_copy(update={"action": "delete"}))
    assert mem_store.live_keys() == []
    await qdrant_store.aclose()
    engine.dispose()


async def test_worker_runtime_and_reindex_wire_answer_cache_invalidation(
    tmp_path: Path,
) -> None:
    db_url = f"sqlite+pysqlite:///{tmp_path / 'worker_cache_wire.db'}"
    run_upgrade(db_url)
    engine = create_rag_engine(db_url)
    repo = RelationalStoreRepository(create_session_factory(engine))

    qdrant_store = QdrantVectorStore.in_memory()
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        relational_store_url=db_url,
        vector_store_url="http://127.0.0.1:6333",
        redis_url="redis://127.0.0.1:6379/0",
        cache_enabled=True,
        cache_answer_enabled=True,
        worker_heartbeat_path=tmp_path / "hb.json",
    )

    mem_store = InMemoryCacheStore(namespace="ans:v1")
    answer_cache = AnswerCacheService(mem_store, repository=repo, enabled=True, ttl_seconds=300)

    writer = VectorIndexWriterService.from_settings(
        settings,
        vector_store=qdrant_store,
        repository=repo,
        answer_cache=answer_cache,
    )
    assert writer._answer_cache is answer_cache

    source_cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="fake-emb",
        embedding_dimension=8,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )
    target_cfg = repo.upsert_collection_config(
        collection_name="orvia_chunks_v2",
        config_version="v2",
        embedding_model="fake-emb",
        embedding_dimension=8,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
        activate=False,
    )
    run, _ = repo.create_or_reuse_reindex_run(
        scope="collection",
        build_mode="blue_green",
        source_collection_id=source_cfg.id,
        target_collection_id=target_cfg.id,
        alias_name=None,
        school_id=None,
        space_id=None,
        job_ids=[],
        expected_total_jobs=0,
        auto_cutover=False,
        delete_old_collection=False,
        status="ready_to_cutover",
        idempotency_key="cutover-cache-purge",
        request_id="req-cutover-cache",
        requested_by_user_id="admin-1",
        requested_by_role="PLATFORM_ADMIN",
    )
    await mem_store.set("stale-key", "cached-json")
    reindex = CollectionReindexService(
        settings=settings,
        repository=repo,
        vector_store=qdrant_store,
    )
    reindex.set_answer_cache(answer_cache)
    await reindex.cutover(run.id, request_id="req-cutover-cache")
    assert mem_store.live_keys() == []

    runtime = WorkerRuntime(settings, job_repository=repo, enable_job_processing=True)
    processor, _, owned_queue, owned_loader = runtime._create_processor_resources(http_client=None)
    assert processor is not None
    assert isinstance(processor._handler, DefaultIndexingJobExecutor)
    assert processor._handler._index_writer is not None
    assert isinstance(processor._handler._index_writer._answer_cache, AnswerCacheService)
    if owned_loader is not None:
        await owned_loader.aclose()
    if runtime._owned_answer_cache is not None:
        await runtime._owned_answer_cache.aclose()
    if runtime._owned_vector_store is not None:
        await runtime._owned_vector_store.aclose()
    if owned_queue is not None:
        await owned_queue.aclose()
    await qdrant_store.aclose()
    engine.dispose()
