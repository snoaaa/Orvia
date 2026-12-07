"""Tests for in-place Qdrant ACL metadata updates without re-embedding (#237)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

from pydantic import SecretStr

from orvia_rag.contracts import (
    AccessFilter,
    AccessRuleSnapshot,
    CitationZone,
    RagIngestRequest,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding import (
    ChunkEmbeddingResult,
    EmbeddedChunk,
    SparseVector,
)
from orvia_rag.indexing_pipeline.chunking import compute_deterministic_chunk_id
from orvia_rag.indexing_pipeline.chunking.models import ChunkPageSpan, DocumentChunk
from orvia_rag.indexing_pipeline.index_writer import (
    AccessMetadataUpdateResult,
    VectorIndexWriterService,
)
from orvia_rag.indexing_pipeline.trigger import IndexingTriggerService, InMemoryIngestionQueue
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
)
from orvia_rag.stores import QdrantVectorStore
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.stores.vector_store import build_access_qdrant_filter
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _seed_embedding_result(
    *,
    document_id: str,
    version_id: str,
    school_id: str,
    space_id: str,
    count: int = 3,
    dim: int = 8,
    secret_text: str = "CONFIDENTIAL_EXAM_TIMETABLE_TEXT",
) -> ChunkEmbeddingResult:
    items: list[EmbeddedChunk] = []
    zone = CitationZone(x=0.05, y=0.10, width=0.88, height=0.14)
    for i in range(count):
        page_no = i + 1
        page_id = f"page-{page_no}"
        txt = f"{secret_text} clause {i + 1}: Schedule and access policy."
        cid = compute_deterministic_chunk_id(
            document_id=document_id,
            version_id=version_id,
            chunk_index=i,
            text=txt,
            pages=(page_no,),
        )
        chunk = DocumentChunk(
            chunk_id=cid,
            chunk_index=i,
            document_id=document_id,
            version_id=version_id,
            school_id=school_id,
            space_id=space_id,
            document_name="access-policy.pdf",
            version_number=1,
            text=txt,
            raw_text=txt,
            token_count=14,
            page_number=page_no,
            page_or_image_id=page_id,
            pages=(page_no,),
            page_or_image_ids=(page_id,),
            block_ids=(f"blk-p{page_no}",),
            zone=zone,
            page_zones=(
                ChunkPageSpan(
                    page_number=page_no,
                    page_or_image_id=page_id,
                    block_ids=(f"blk-p{page_no}",),
                    zone=zone,
                ),
            ),
            language="en",
            section_title=f"Rule {i + 1}",
            is_table=False,
        )
        vec = tuple(1.0 if j == (i % dim) else 0.1 for j in range(dim))
        items.append(
            EmbeddedChunk(
                chunk=chunk,
                dense_vector=vec,
                sparse_vector=SparseVector(indices=(11 + i, 33 + i), values=(0.8, 0.2)),
                embedding_model="bge-m3",
                embedding_model_version="v1.0",
                embedding_dimension=dim,
                provider_used="fake",
            )
        )
    return ChunkEmbeddingResult(
        items=items,
        embedding_model="bge-m3",
        embedding_model_version="v1.0",
        embedding_dimension=dim,
        provider_used="fake",
        sparse_source="model",
        batch_count=1,
    )


def _make_message(
    *,
    action: str = "index",
    document_id: str | None = None,
    version_id: str | None = None,
    school_id: str | None = None,
    space_id: str | None = None,
    collection_id: str = "col-id",
    request_id: str = "req-237-001",
    access_rules: list[AccessRuleSnapshot] | None = None,
    job_id: str | None = None,
) -> RagIngestQueueMessage:
    doc = (document_id or str(uuid4())).lower()
    ver = (version_id or str(uuid4())).lower()
    school = (school_id or str(uuid4())).lower()
    space = (space_id or str(uuid4())).lower()
    return RagIngestQueueMessage(
        job_id=job_id or f"job-{uuid4().hex[:12]}",
        idempotency_key=f"idem-{uuid4().hex[:12]}",
        request_id=request_id,
        action=action,  # type: ignore[arg-type]
        school_id=school,
        space_id=space,
        document_id=doc,
        version_id=ver,
        version_no=1,
        collection_id=collection_id,
        storage_key=f"schools/{school}/spaces/{space}/{doc}/v1.pdf",
        mime_type="application/pdf",
        checksum=hashlib.sha256(f"{doc}:{ver}".encode()).hexdigest(),
        access_rules=access_rules or [],
        page_count_hint=3,
        language_hint="en",
        attempt=1,
        max_attempts=3,
        enqueued_at=datetime.now(UTC),
    )


def _setup_repo(tmp_path: Path) -> tuple[Any, RelationalStoreRepository, str]:
    db_url = f"sqlite:///{(tmp_path / 'rag.db').as_posix()}"
    run_upgrade(db_url)
    engine = create_rag_engine(db_url)
    repo = RelationalStoreRepository(create_session_factory(engine))
    cfg = repo.upsert_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="col-v1",
        embedding_model="bge-m3",
        embedding_dimension=8,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )
    return engine, repo, cfg.id


async def _query_accessible_chunk_ids(
    store: QdrantVectorStore,
    *,
    query_vector: tuple[float, ...],
    access_filter: AccessFilter,
    space_ids: list[str] | None = None,
    role_ids: list[str] | None = None,
) -> list[str]:
    q_filter = build_access_qdrant_filter(
        access_filter=access_filter,
        space_ids=space_ids,
        role_ids=role_ids,
    )
    res = await store.client.query_points(
        collection_name="orvia_chunks_v1",
        query=list(query_vector),
        using="dense",
        query_filter=q_filter,
        limit=20,
    )
    return [str(pt.payload["chunk_id"]) for pt in res.points if pt.payload]


def test_student_loses_and_gains_retrieval_immediately_on_group_rule_change_without_reembed(
    tmp_path: Path,
) -> None:
    engine, repo, col_id = _setup_repo(tmp_path)

    class _NoReupsertStore(QdrantVectorStore):
        def __init__(self) -> None:
            in_mem = QdrantVectorStore.in_memory()
            super().__init__(in_mem.client)
            self.upsert_calls = 0

        async def upsert_points(self, collection_name: str, points: Any) -> int:
            self.upsert_calls += 1
            return await super().upsert_points(collection_name, points)

    store = _NoReupsertStore()
    writer = VectorIndexWriterService(store, repository=repo)

    school_id = str(uuid4()).lower()
    space_id = str(uuid4()).lower()
    group_a = str(uuid4()).lower()
    group_b = str(uuid4()).lower()
    student_a = AccessFilter(
        user_id=str(uuid4()).lower(),
        school_ids=[school_id],
        role_names=["student"],
        group_ids=[group_a],
    )
    student_b = AccessFilter(
        user_id=str(uuid4()).lower(),
        school_ids=[school_id],
        role_names=["student"],
        group_ids=[group_b],
    )

    msg_idx = _make_message(
        action="index",
        school_id=school_id,
        space_id=space_id,
        collection_id=col_id,
        access_rules=[AccessRuleSnapshot(type="group", target_id=group_a)],
    )
    repo.upsert_registry_entry(
        document_id=msg_idx.document_id,
        version_id=msg_idx.version_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=col_id,
        checksum=msg_idx.checksum,
    )
    emb = _seed_embedding_result(
        document_id=msg_idx.document_id,
        version_id=msg_idx.version_id,
        school_id=school_id,
        space_id=space_id,
        count=3,
    )

    async def scenario() -> tuple[int, int, int, AccessMetadataUpdateResult]:
        try:
            write_res = await writer.write_version_chunks(
                message=msg_idx, embedding_result=emb, page_count=3
            )
            upserts_after_index = store.upsert_calls

            q_vec = emb.items[0].dense_vector
            hits_a_before = await _query_accessible_chunk_ids(
                store, query_vector=q_vec, access_filter=student_a, space_ids=[space_id]
            )
            hits_b_before = await _query_accessible_chunk_ids(
                store, query_vector=q_vec, access_filter=student_b, space_ids=[space_id]
            )
            assert len(hits_a_before) == 3
            assert hits_b_before == []

            # Swap group_a -> group_b via update_access (NO upsert / re-embed).
            acl_msg_swap = _make_message(
                action="update_access",
                document_id=msg_idx.document_id,
                version_id=msg_idx.version_id,
                school_id=school_id,
                space_id=space_id,
                collection_id=col_id,
                request_id="req-acl-swap",
                access_rules=[AccessRuleSnapshot(type="group", target_id=group_b)],
            )
            res_swap = await writer.update_access_metadata(message=acl_msg_swap)
            assert store.upsert_calls == upserts_after_index
            assert res_swap.index_version > write_res.index_version

            hits_a_after_swap = await _query_accessible_chunk_ids(
                store, query_vector=q_vec, access_filter=student_a, space_ids=[space_id]
            )
            hits_b_after_swap = await _query_accessible_chunk_ids(
                store, query_vector=q_vec, access_filter=student_b, space_ids=[space_id]
            )
            assert hits_a_after_swap == []
            assert len(hits_b_after_swap) == 3

            # Unpublish all group/role rules -> empty access_rules revokes even student_b.
            acl_msg_clear = _make_message(
                action="update_access",
                document_id=msg_idx.document_id,
                version_id=msg_idx.version_id,
                school_id=school_id,
                space_id=space_id,
                collection_id=col_id,
                request_id="req-acl-clear",
                access_rules=[],
            )
            res_clear = await writer.update_access_metadata(message=acl_msg_clear)
            assert store.upsert_calls == upserts_after_index
            assert res_clear.is_published is False
            assert res_clear.index_version > res_swap.index_version

            hits_b_after_clear = await _query_accessible_chunk_ids(
                store, query_vector=q_vec, access_filter=student_b, space_ids=[space_id]
            )
            assert hits_b_after_clear == []

            # Verify dense vectors and text remain preserved inside Qdrant.
            points = await store.scroll_points("orvia_chunks_v1", document_id=msg_idx.document_id)
            assert len(points) == 3
            assert all(
                pt.payload and pt.payload["index_version"] == res_clear.index_version
                for pt in points
            )
            return (
                write_res.index_version,
                res_swap.index_version,
                res_clear.index_version,
                res_swap,
            )
        finally:
            await store.aclose()

    try:
        v1, v2, v3, swap_res = asyncio.run(scenario())
        assert v1 < v2 < v3
        assert swap_res.points_updated == 3
        assert swap_res.is_published is True
        assert repo.get_current_index_version() == v3
        reg = repo.get_active_registry_entry(msg_idx.document_id, col_id)
        assert reg is not None and reg.index_version == v3
    finally:
        engine.dispose()


def test_role_school_and_user_rules_enforce_school_isolation_and_revocation(
    tmp_path: Path,
) -> None:
    engine, repo, col_id = _setup_repo(tmp_path)
    store = QdrantVectorStore.in_memory()

    role_student_id = str(uuid4()).lower()
    role_staff_id = str(uuid4()).lower()
    role_map = {role_student_id: "student", role_staff_id: "staff"}
    writer = VectorIndexWriterService(
        store,
        repository=repo,
        role_name_resolver=lambda ids: {rid: role_map[rid] for rid in ids if rid in role_map},
    )

    school_a = str(uuid4()).lower()
    school_other = str(uuid4()).lower()
    space_a = str(uuid4()).lower()
    target_user = str(uuid4()).lower()

    msg_idx = _make_message(
        action="index",
        school_id=school_a,
        space_id=space_a,
        collection_id=col_id,
        access_rules=[AccessRuleSnapshot(type="role", target_id=role_student_id)],
    )
    repo.upsert_registry_entry(
        document_id=msg_idx.document_id,
        version_id=msg_idx.version_id,
        school_id=school_a,
        space_id=space_a,
        collection_id=col_id,
        checksum=msg_idx.checksum,
    )
    emb = _seed_embedding_result(
        document_id=msg_idx.document_id,
        version_id=msg_idx.version_id,
        school_id=school_a,
        space_id=space_a,
        count=2,
    )

    student_school_a = AccessFilter(
        user_id=str(uuid4()).lower(),
        school_ids=[school_a],
        role_names=["student"],
        group_ids=[],
    )
    student_wrong_school = AccessFilter(
        user_id=str(uuid4()).lower(),
        school_ids=[school_other],
        role_names=["student"],
        group_ids=[],
    )
    specific_user = AccessFilter(
        user_id=target_user,
        school_ids=[school_a],
        role_names=["parent"],
        group_ids=[],
    )

    async def scenario() -> None:
        try:
            await writer.write_version_chunks(message=msg_idx, embedding_result=emb, page_count=2)
            q_vec = emb.items[0].dense_vector

            assert (
                len(
                    await _query_accessible_chunk_ids(
                        store,
                        query_vector=q_vec,
                        access_filter=AccessFilter(
                            user_id=student_school_a.user_id,
                            school_ids=[school_a],
                            role_names=["student"],
                            role_ids=[role_student_id],
                            group_ids=[],
                        ),
                    )
                )
                == 2
            )
            assert (
                len(
                    await _query_accessible_chunk_ids(
                        store,
                        query_vector=q_vec,
                        access_filter=student_school_a,
                        role_ids=[role_student_id],
                    )
                )
                == 2
            )
            # Same role name in a DIFFERENT school MUST NEVER leak documents from school_a!
            assert (
                await _query_accessible_chunk_ids(
                    store,
                    query_vector=q_vec,
                    access_filter=student_wrong_school,
                    role_ids=[role_student_id],
                )
                == []
            )
            assert (
                await _query_accessible_chunk_ids(
                    store, query_vector=q_vec, access_filter=specific_user
                )
                == []
            )

            # Switch role_student -> specific user grant + verify immediate switch.
            await writer.update_access_metadata(
                message=_make_message(
                    action="update_access",
                    document_id=msg_idx.document_id,
                    version_id=msg_idx.version_id,
                    school_id=school_a,
                    space_id=space_a,
                    collection_id=col_id,
                    access_rules=[AccessRuleSnapshot(type="user", target_id=target_user)],
                )
            )
            assert (
                await _query_accessible_chunk_ids(
                    store,
                    query_vector=q_vec,
                    access_filter=student_school_a,
                    role_ids=[role_student_id],
                )
                == []
            )
            assert (
                len(
                    await _query_accessible_chunk_ids(
                        store, query_vector=q_vec, access_filter=specific_user
                    )
                )
                == 2
            )

            # Grant school-wide access -> student_school_a sees it again; wrong school stays off.
            await writer.update_access_metadata(
                message=_make_message(
                    action="update_access",
                    document_id=msg_idx.document_id,
                    version_id=msg_idx.version_id,
                    school_id=school_a,
                    space_id=space_a,
                    collection_id=col_id,
                    access_rules=[AccessRuleSnapshot(type="school", target_id=school_a)],
                )
            )
            assert (
                len(
                    await _query_accessible_chunk_ids(
                        store, query_vector=q_vec, access_filter=student_school_a
                    )
                )
                == 2
            )
            assert (
                await _query_accessible_chunk_ids(
                    store, query_vector=q_vec, access_filter=student_wrong_school
                )
                == []
            )
        finally:
            await store.aclose()

    try:
        asyncio.run(scenario())
    finally:
        engine.dispose()


def test_worker_e2e_update_access_skips_heavy_stages_and_logs_request_id_without_leaks(
    tmp_path: Path,
) -> None:
    engine, repo, col_id = _setup_repo(tmp_path)
    store = QdrantVectorStore.in_memory()
    worker_queue = InMemoryWorkerQueue()
    dsn = f"sqlite:///{(tmp_path / 'rag.db').as_posix()}"
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr("tok-237"),
        relational_store_url=dsn,
        worker_id="worker-acl-237",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
    )
    ingest_queue = InMemoryIngestionQueue()
    trigger = IndexingTriggerService(settings=settings, repository=repo, queue=ingest_queue)
    writer = VectorIndexWriterService(store, repository=repo)

    class _ExplodingLoader:
        @asynccontextmanager
        async def load_verified(self, message: RagIngestQueueMessage) -> Any:
            raise AssertionError(f"Loader must NOT be called for {message.action}")
            yield

    class _ExplodingParser:
        async def parse(self, *args: Any, **kwargs: Any) -> Any:
            raise AssertionError("Parser must NOT be called for update_access")

    class _ExplodingEmbedder:
        async def embed_chunks(self, *args: Any, **kwargs: Any) -> Any:
            raise AssertionError("Embedder must NOT be called for update_access")

    executor = DefaultIndexingJobExecutor(
        document_loader=_ExplodingLoader(),  # type: ignore[arg-type]
        document_parser=_ExplodingParser(),  # type: ignore[arg-type]
        chunk_embedder=_ExplodingEmbedder(),  # type: ignore[arg-type]
        index_writer=writer,
        repository=repo,
    )

    school_id = str(uuid4()).lower()
    space_id = str(uuid4()).lower()
    doc_id = str(uuid4()).lower()
    ver_id = str(uuid4()).lower()
    group_id = str(uuid4()).lower()
    student = AccessFilter(
        user_id=str(uuid4()).lower(),
        school_ids=[school_id],
        role_names=["student"],
        group_ids=[group_id],
    )

    seed_msg = _make_message(
        action="index",
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=col_id,
        access_rules=[AccessRuleSnapshot(type="group", target_id=group_id)],
    )
    repo.upsert_registry_entry(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=col_id,
        checksum=seed_msg.checksum,
    )
    emb = _seed_embedding_result(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        count=3,
    )

    log_lines: list[str] = []

    class _Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            log_lines.append(self.format(record))

    capture = _Capture()
    capture.setFormatter(JsonLogFormatter())
    target_logger = logging.getLogger("orvia_rag")
    target_logger.addHandler(capture)
    target_logger.setLevel(logging.INFO)

    async def scenario() -> tuple[str, str, int, int]:
        try:
            init_res = await writer.write_version_chunks(
                message=seed_msg, embedding_result=emb, page_count=3
            )
            assert (
                len(
                    await _query_accessible_chunk_ids(
                        store, query_vector=emb.items[0].dense_vector, access_filter=student
                    )
                )
                == 3
            )

            # Submitting two rapid update_access triggers cancels the stale pending one cleanly.
            older_req = RagIngestRequest(
                idempotency_key=f"acl-1-{uuid4().hex[:8]}",
                request_id="req-acl-stale",
                action="update_access",
                school_id=school_id,
                space_id=space_id,
                document_id=doc_id,
                version_id=ver_id,
                version_no=1,
                storage_key=f"schools/{school_id}/spaces/{space_id}/{doc_id}/v1.pdf",
                mime_type="application/pdf",
                checksum=seed_msg.checksum,
                access_rules=[AccessRuleSnapshot(type="group", target_id=group_id)],
            )
            older_accepted = await trigger.submit(older_req)

            newer_req = RagIngestRequest(
                idempotency_key=f"acl-2-{uuid4().hex[:8]}",
                request_id="req-acl-revoke-237",
                action="update_access",
                school_id=school_id,
                space_id=space_id,
                document_id=doc_id,
                version_id=ver_id,
                version_no=1,
                storage_key=f"schools/{school_id}/spaces/{space_id}/{doc_id}/v1.pdf",
                mime_type="application/pdf",
                checksum=seed_msg.checksum,
                access_rules=[],
            )
            newer_accepted = await trigger.submit(newer_req)
            assert await ingest_queue.is_job_canceled(older_accepted.job_id) is True

            queued_msgs = ingest_queue.snapshot_items()
            # Push the queued messages onto WorkerQueue and run worker processor.
            for qm in queued_msgs:
                if not await ingest_queue.is_job_canceled(qm.job_id):
                    await worker_queue.enqueue(qm)

            processor = IndexingJobProcessor(
                settings=settings,
                repository=repo,
                queue=worker_queue,
                handler=executor,
            )
            with bind_request_id("req-acl-revoke-237"):
                await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)

            assert (
                await _query_accessible_chunk_ids(
                    store, query_vector=emb.items[0].dense_vector, access_filter=student
                )
                == []
            )
            return (
                older_accepted.job_id,
                newer_accepted.job_id,
                init_res.index_version,
                repo.get_current_index_version(),
            )
        finally:
            target_logger.removeHandler(capture)
            await store.aclose()

    try:
        older_id, newer_id, initial_iv, bumped_iv = asyncio.run(scenario())
        assert bumped_iv > initial_iv
        older_job = repo.get_job(older_id)
        newer_job = repo.get_job(newer_id)
        assert older_job is not None and older_job.status == "canceled"
        assert newer_job is not None and newer_job.status == "available"
        assert repo.list_callbacks_for_job(newer_id) == []

        acl_logs = [json.loads(line) for line in log_lines if "req-acl-revoke-237" in line]
        assert any(entry.get("stage") == "update_access_metadata" for entry in acl_logs)
        assert "CONFIDENTIAL_EXAM_TIMETABLE_TEXT" not in "\n".join(log_lines)
    finally:
        engine.dispose()
