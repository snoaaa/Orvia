"""Tests for document/space chunk deletion and zero-downtime replacement (#236)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr
from qdrant_client import models

from orvia_rag.contracts import AccessRuleSnapshot, CitationZone, RagIngestRequest
from orvia_rag.core.backend_client import BackendCallbackClient
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding import (
    ChunkEmbeddingResult,
    ChunkEmbeddingService,
    EmbeddedChunk,
    SparseVector,
)
from orvia_rag.indexing_pipeline.chunking import compute_deterministic_chunk_id
from orvia_rag.indexing_pipeline.chunking.models import ChunkPageSpan, DocumentChunk
from orvia_rag.indexing_pipeline.index_writer import (
    VectorDeleteResult,
    VectorIndexWriterService,
)
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import DocumentParserService
from orvia_rag.indexing_pipeline.trigger import IndexingTriggerService, InMemoryIngestionQueue
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    IndexingStatusReporter,
    InMemoryWorkerQueue,
)
from orvia_rag.model_providers import (
    ModelRoleChainConfig,
    ModelSuiteConfig,
    ModelTargetConfig,
    build_model_router,
)
from orvia_rag.stores import QdrantVectorStore, VectorStoreWriteError
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.cache import InMemoryCacheStore
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id

ROOT_DIR = Path(__file__).resolve().parents[2]
CORPUS_DOCS_DIR = ROOT_DIR / "rag" / "eval" / "corpus" / "documents"


def _seed_embedding_result(
    *,
    document_id: str,
    version_id: str,
    school_id: str,
    space_id: str,
    document_name: str = "policy.pdf",
    version_number: int = 1,
    count: int = 4,
    dim: int = 8,
    secret_marker: str = "CONFIDENTIAL_REPLACE_MARKER",
) -> ChunkEmbeddingResult:
    items: list[EmbeddedChunk] = []
    zone = CitationZone(x=0.05, y=0.10, width=0.88, height=0.14)
    for i in range(count):
        page_no = (i // 2) + 1
        page_id = f"page-{page_no}"
        txt = f"{secret_marker} section {i + 1} v{version_number}: Orvia academic procedure."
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
            document_name=document_name,
            version_number=version_number,
            text=txt,
            raw_text=txt,
            token_count=16,
            page_number=page_no,
            page_or_image_id=page_id,
            pages=(page_no,),
            page_or_image_ids=(page_id,),
            block_ids=(f"blk-p{page_no}-n{i + 1}",),
            zone=zone,
            page_zones=(
                ChunkPageSpan(
                    page_number=page_no,
                    page_or_image_id=page_id,
                    block_ids=(f"blk-p{page_no}-n{i + 1}",),
                    zone=zone,
                ),
            ),
            language="en",
            section_title=f"Section {i + 1}",
            is_table=False,
        )
        vec = tuple(round((1.0 if j == (i % dim) else 0.05), 6) for j in range(dim))
        items.append(
            EmbeddedChunk(
                chunk=chunk,
                dense_vector=vec,
                sparse_vector=SparseVector(indices=(101 + i, 202 + i), values=(0.7, 0.3)),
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
    storage_key: str | None = None,
    version_no: int = 1,
    collection_id: str = "col-v1",
    checksum: str | None = None,
    request_id: str = "req-236-001",
    access_rules: list[AccessRuleSnapshot] | None = None,
) -> RagIngestQueueMessage:
    doc = (document_id or str(uuid4())).lower()
    ver = (version_id or str(uuid4())).lower()
    school = (school_id or str(uuid4())).lower()
    space = (space_id or str(uuid4())).lower()
    return RagIngestQueueMessage(
        job_id=f"job-{uuid4().hex[:12]}",
        idempotency_key=f"idem-{uuid4().hex[:12]}",
        request_id=request_id,
        action=action,  # type: ignore[arg-type]
        school_id=school,
        space_id=space,
        document_id=doc,
        version_id=ver,
        version_no=version_no,
        collection_id=collection_id,
        storage_key=storage_key or f"schools/{school}/spaces/{space}/{doc}/v{version_no}.pdf",
        mime_type="application/pdf",
        checksum=checksum or hashlib.sha256(f"{doc}:{ver}".encode()).hexdigest(),
        access_rules=(
            [
                AccessRuleSnapshot(type="school", target_id=school),
                AccessRuleSnapshot(
                    type="group",
                    target_id="11111111-1111-4111-8111-111111111111",
                ),
            ]
            if access_rules is None
            else access_rules
        ),
        page_count_hint=2,
        language_hint="en",
        attempt=1,
        max_attempts=3,
        enqueued_at=datetime.now(UTC),
    )


def _setup_repo(
    tmp_path: Path, db_name: str = "rag.db"
) -> tuple[Any, RelationalStoreRepository, str]:
    db_url = f"sqlite:///{(tmp_path / db_name).as_posix()}"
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


def _register_version(repo: RelationalStoreRepository, msg: RagIngestQueueMessage) -> None:
    repo.upsert_registry_entry(
        document_id=msg.document_id,
        version_id=msg.version_id,
        school_id=msg.school_id,
        space_id=msg.space_id,
        collection_id=msg.collection_id,
        checksum=msg.checksum,
    )


def test_delete_chunks_on_document_delete_unpublish_and_idempotency(tmp_path: Path) -> None:
    engine, repo, col_id = _setup_repo(tmp_path)
    store = QdrantVectorStore.in_memory()
    writer = VectorIndexWriterService(store, repository=repo)

    msg = _make_message(action="index", collection_id=col_id, request_id="req-del-doc-1")
    _register_version(repo, msg)
    emb = _seed_embedding_result(
        document_id=msg.document_id,
        version_id=msg.version_id,
        school_id=msg.school_id,
        space_id=msg.space_id,
        count=4,
    )

    async def scenario() -> tuple[int, VectorDeleteResult, VectorDeleteResult]:
        try:
            await writer.write_version_chunks(message=msg, embedding_result=emb, page_count=2)
            live_before = await store.count_points(
                "orvia_chunks_v1",
                document_id=msg.document_id,
                deleted=False,
                is_active=True,
            )

            del_msg = _make_message(
                action="delete",
                document_id=msg.document_id,
                version_id=msg.version_id,
                school_id=msg.school_id,
                space_id=msg.space_id,
                collection_id=col_id,
                storage_key=f"documents/{msg.document_id}/unpublished",
                request_id="req-del-doc-2",
            )
            first_del = await writer.delete_chunks(message=del_msg)

            after_total = await store.count_points("orvia_chunks_v1", document_id=msg.document_id)
            search_res = await store.client.query_points(
                collection_name="orvia_chunks_v1",
                query=list(emb.items[0].dense_vector),
                using="dense",
                query_filter=models.Filter(
                    must=[
                        models.FieldCondition(
                            key="document_id",
                            match=models.MatchValue(value=msg.document_id),
                        ),
                        models.FieldCondition(key="deleted", match=models.MatchValue(value=False)),
                        models.FieldCondition(key="is_active", match=models.MatchValue(value=True)),
                    ]
                ),
                limit=10,
            )
            assert after_total == 0
            assert len(search_res.points) == 0

            # Repeating delete must succeed cleanly and remain idempotent.
            second_del = await writer.delete_chunks(message=del_msg)
            return live_before, first_del, second_del
        finally:
            await store.aclose()

    try:
        live_before, first_del, second_del = asyncio.run(scenario())
        assert live_before == 4
        assert isinstance(first_del, VectorDeleteResult)
        assert first_del.scope == "document"
        assert first_del.points_soft_deleted == 4
        assert first_del.points_remaining == 0
        assert first_del.registry_rows_deleted == 1

        assert second_del.points_soft_deleted == 0
        assert second_del.points_remaining == 0
        reg = repo.get_registry_entry(msg.version_id, msg.collection_id)
        assert reg is not None
        assert reg.deleted is True
        assert reg.is_active is False
        assert reg.index_state == "deleted"
    finally:
        engine.dispose()


def test_space_delete_removes_only_target_space_chunks_and_cancels_space_jobs(
    tmp_path: Path,
) -> None:
    engine, repo, col_id = _setup_repo(tmp_path)
    store = QdrantVectorStore.in_memory()
    writer = VectorIndexWriterService(store, repository=repo)
    ingest_queue = InMemoryIngestionQueue()
    trigger = IndexingTriggerService(
        settings=RagSettings(_env_file=None, app_env="test"),
        repository=repo,
        queue=ingest_queue,
    )

    school_id = str(uuid4()).lower()
    space_a = str(uuid4()).lower()
    space_b = str(uuid4()).lower()

    msg_a1 = _make_message(school_id=school_id, space_id=space_a, collection_id=col_id)
    msg_a2 = _make_message(school_id=school_id, space_id=space_a, collection_id=col_id)
    msg_b1 = _make_message(school_id=school_id, space_id=space_b, collection_id=col_id)
    for m in (msg_a1, msg_a2, msg_b1):
        _register_version(repo, m)

    emb_a1 = _seed_embedding_result(
        document_id=msg_a1.document_id,
        version_id=msg_a1.version_id,
        school_id=school_id,
        space_id=space_a,
        count=3,
    )
    emb_a2 = _seed_embedding_result(
        document_id=msg_a2.document_id,
        version_id=msg_a2.version_id,
        school_id=school_id,
        space_id=space_a,
        count=3,
    )
    emb_b1 = _seed_embedding_result(
        document_id=msg_b1.document_id,
        version_id=msg_b1.version_id,
        school_id=school_id,
        space_id=space_b,
        count=3,
    )

    async def scenario() -> tuple[VectorDeleteResult, int, int, str, str]:
        try:
            await writer.write_version_chunks(message=msg_a1, embedding_result=emb_a1, page_count=2)
            await writer.write_version_chunks(message=msg_a2, embedding_result=emb_a2, page_count=2)
            await writer.write_version_chunks(message=msg_b1, embedding_result=emb_b1, page_count=2)

            # Submit pending indexing jobs for both space_a and space_b before space_a deletion.
            pending_a = await trigger.submit(
                RagIngestRequest(
                    idempotency_key=f"pending-a-{uuid4().hex[:8]}",
                    request_id="req-pending-a",
                    action="index",
                    school_id=school_id,
                    space_id=space_a,
                    document_id=str(uuid4()),
                    version_id=str(uuid4()),
                    version_no=1,
                    storage_key=f"schools/{school_id}/spaces/{space_a}/queued.pdf",
                    mime_type="application/pdf",
                    checksum=hashlib.sha256(b"queued-a").hexdigest(),
                    access_rules=[],
                )
            )
            pending_b = await trigger.submit(
                RagIngestRequest(
                    idempotency_key=f"pending-b-{uuid4().hex[:8]}",
                    request_id="req-pending-b",
                    action="index",
                    school_id=school_id,
                    space_id=space_b,
                    document_id=str(uuid4()),
                    version_id=str(uuid4()),
                    version_no=1,
                    storage_key=f"schools/{school_id}/spaces/{space_b}/queued.pdf",
                    mime_type="application/pdf",
                    checksum=hashlib.sha256(b"queued-b").hexdigest(),
                    access_rules=[],
                )
            )

            # Backend space.deleted fallback event sets document_id=space_id
            # and storage_key=spaces/<id>/deleted.
            space_delete_req = RagIngestRequest(
                idempotency_key=f"space-del-{uuid4().hex[:8]}",
                request_id="req-space-del",
                action="delete",
                school_id=school_id,
                space_id=space_a,
                document_id=space_a,
                version_id=space_a,
                version_no=1,
                storage_key=f"spaces/{space_a}/deleted",
                mime_type="application/x-empty",
                checksum=hashlib.sha256(f"space-deleted:{space_a}".encode()).hexdigest(),
                access_rules=[],
            )
            await trigger.submit(space_delete_req)

            # Verify queued space_a job was canceled while space_b remains queued.
            assert await ingest_queue.is_job_canceled(pending_a.job_id) is True
            assert await ingest_queue.is_job_canceled(pending_b.job_id) is False

            space_del_msg = _make_message(
                action="delete",
                school_id=school_id,
                space_id=space_a,
                document_id=space_a,
                version_id=space_a,
                collection_id=col_id,
                storage_key=f"spaces/{space_a}/deleted",
                request_id="req-space-del",
            )
            del_res = await writer.delete_chunks(message=space_del_msg)

            rem_a = await store.count_points("orvia_chunks_v1", space_id=space_a)
            rem_b = await store.count_points(
                "orvia_chunks_v1", space_id=space_b, deleted=False, is_active=True
            )
            return del_res, rem_a, rem_b, pending_a.job_id, pending_b.job_id
        finally:
            await store.aclose()

    try:
        del_res, rem_a, rem_b, job_a_id, job_b_id = asyncio.run(scenario())
        assert del_res.scope == "space"
        assert del_res.points_soft_deleted == 6
        assert del_res.points_remaining == 0
        assert rem_a == 0
        assert rem_b == 3

        job_a = repo.get_job(job_a_id)
        job_b = repo.get_job(job_b_id)
        assert job_a is not None and job_a.status == "canceled"
        assert job_b is not None and job_b.status == "pending"

        reg_a1 = repo.get_registry_entry(msg_a1.version_id, col_id)
        reg_a2 = repo.get_registry_entry(msg_a2.version_id, col_id)
        reg_b1 = repo.get_registry_entry(msg_b1.version_id, col_id)
        assert reg_a1 is not None and reg_a1.deleted is True and reg_a1.is_active is False
        assert reg_a2 is not None and reg_a2.deleted is True and reg_a2.is_active is False
        assert reg_b1 is not None and reg_b1.deleted is False and reg_b1.is_active is True
    finally:
        engine.dispose()


def test_zero_downtime_version_replacement_preserves_v1_on_failure_then_swaps_cleanly(
    tmp_path: Path,
) -> None:
    engine, repo, col_id = _setup_repo(tmp_path)
    store = QdrantVectorStore.in_memory()
    writer = VectorIndexWriterService(store, repository=repo, upsert_batch_size=2)

    school_id = str(uuid4()).lower()
    space_id = str(uuid4()).lower()
    doc_id = str(uuid4()).lower()
    msg_v1 = _make_message(
        document_id=doc_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=col_id,
        version_no=1,
        request_id="req-v1",
    )
    msg_v2 = _make_message(
        document_id=doc_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=col_id,
        version_no=2,
        request_id="req-v2",
    )
    _register_version(repo, msg_v1)
    _register_version(repo, msg_v2)

    emb_v1 = _seed_embedding_result(
        document_id=doc_id,
        version_id=msg_v1.version_id,
        school_id=school_id,
        space_id=space_id,
        version_number=1,
        count=5,
    )
    emb_v2 = _seed_embedding_result(
        document_id=doc_id,
        version_id=msg_v2.version_id,
        school_id=school_id,
        space_id=space_id,
        version_number=2,
        count=3,
    )

    class FailingSecondBatchStore(QdrantVectorStore):
        def __init__(self, inner: QdrantVectorStore) -> None:
            super().__init__(inner.client)
            self._calls = 0

        async def upsert_points(
            self, collection_name: str, points: list[models.PointStruct] | Any
        ) -> int:
            self._calls += 1
            if self._calls == 2:
                raise VectorStoreWriteError("Simulated Qdrant batch write outage")
            return await super().upsert_points(collection_name, points)

    failing_writer = VectorIndexWriterService(
        FailingSecondBatchStore(store),
        repository=repo,
        upsert_batch_size=2,
    )

    async def scenario() -> tuple[int, int, int, int, int]:
        try:
            # Step 1: Index v1 cleanly.
            v1_res = await writer.write_version_chunks(
                message=msg_v1, embedding_result=emb_v1, page_count=3
            )
            assert v1_res.chunks_written == 5

            # Step 2: Simulate v2 write failing halfway -> v1 MUST remain live in Qdrant & MySQL!
            with pytest.raises(VectorStoreWriteError):
                await failing_writer.write_version_chunks(
                    message=msg_v2, embedding_result=emb_v2, page_count=2
                )
            v1_live_during_outage = await store.count_points(
                "orvia_chunks_v1",
                document_id=doc_id,
                version_id=msg_v1.version_id,
                deleted=False,
                is_active=True,
            )
            v2_active_during_outage = await store.count_points(
                "orvia_chunks_v1",
                document_id=doc_id,
                version_id=msg_v2.version_id,
                deleted=False,
                is_active=True,
            )
            active_reg_mid = repo.get_active_registry_entry(doc_id, col_id)
            assert active_reg_mid is not None and active_reg_mid.version_id == msg_v1.version_id

            # Step 3: Retry v2 cleanly -> v2 activates, then v1 is purged completely.
            v2_res = await writer.write_version_chunks(
                message=msg_v2, embedding_result=emb_v2, page_count=2
            )
            assert v2_res.replaced_old_versions_removed == 5

            v1_after_swap = await store.count_points(
                "orvia_chunks_v1", document_id=doc_id, version_id=msg_v1.version_id
            )
            v2_after_swap = await store.count_points(
                "orvia_chunks_v1",
                document_id=doc_id,
                version_id=msg_v2.version_id,
                deleted=False,
                is_active=True,
            )
            total_doc_after = await store.count_points("orvia_chunks_v1", document_id=doc_id)
            return (
                v1_live_during_outage,
                v2_active_during_outage,
                v1_after_swap,
                v2_after_swap,
                total_doc_after,
            )
        finally:
            await store.aclose()

    try:
        (
            v1_during,
            v2_during,
            v1_after,
            v2_after,
            total_after,
        ) = asyncio.run(scenario())
        assert v1_during == 5
        assert v2_during == 0
        assert v1_after == 0
        assert v2_after == 3
        assert total_after == 3

        reg_v1 = repo.get_registry_entry(msg_v1.version_id, col_id)
        reg_v2 = repo.get_registry_entry(msg_v2.version_id, col_id)
        assert (
            reg_v1 is not None and reg_v1.is_active is False and reg_v1.index_state == "superseded"
        )
        assert reg_v2 is not None and reg_v2.is_active is True and reg_v2.index_state == "indexed"
    finally:
        engine.dispose()


def test_worker_e2e_replace_and_delete_preserves_request_id_without_chunk_leaks(
    tmp_path: Path,
) -> None:
    sample_pdf_1 = CORPUS_DOCS_DIR / "doc_en_academic_handbook.pdf"
    sample_pdf_2 = CORPUS_DOCS_DIR / "doc_fr_reglement_interieur.pdf"
    assert sample_pdf_1.exists() and sample_pdf_2.exists()

    storage_root = tmp_path / "storage"
    doc_id = str(uuid4()).lower()
    v1_id = str(uuid4()).lower()
    v2_id = str(uuid4()).lower()
    school_id = str(uuid4()).lower()
    space_id = str(uuid4()).lower()

    key_v1 = f"schools/{school_id}/spaces/{space_id}/{doc_id}/v1.pdf"
    key_v2 = f"schools/{school_id}/spaces/{space_id}/{doc_id}/v2.pdf"
    (storage_root / key_v1).parent.mkdir(parents=True, exist_ok=True)
    bytes_v1 = sample_pdf_1.read_bytes()
    bytes_v2 = sample_pdf_2.read_bytes()
    (storage_root / key_v1).write_bytes(bytes_v1)
    (storage_root / key_v2).write_bytes(bytes_v2)

    engine, repo, col_id = _setup_repo(tmp_path)
    store = QdrantVectorStore.in_memory()
    worker_queue = InMemoryWorkerQueue()
    sent_callbacks: list[dict[str, object]] = []

    def _callback_handler(request: httpx.Request) -> httpx.Response:
        sent_callbacks.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"accepted": True})

    dsn = f"sqlite:///{(tmp_path / 'rag.db').as_posix()}"
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr("test-inbound-token-236"),
        backend_callback_url="http://api.local/internal/rag/status",
        backend_callback_token=SecretStr("test-callback-token-236"),
        relational_store_url=dsn,
        object_storage_mode="local",
        object_storage_root=str(storage_root),
        default_collection_name="orvia_chunks_v1",
        default_embedding_dimension=8,
        embedding_sparse_enabled=True,
        worker_id="worker-236-test",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
    )
    emb_target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-emb-8",
        extra_params={"dimensions": 8, "supports_sparse": True},
    )
    suite = ModelSuiteConfig(
        generation=ModelRoleChainConfig(
            role="generation",
            primary=ModelTargetConfig(
                provider="fake", deployment_type="self_hosted", model_name="fake-gen"
            ),
        ),
        query_rewriter=ModelRoleChainConfig(
            role="query_rewriter",
            primary=ModelTargetConfig(
                provider="fake", deployment_type="self_hosted", model_name="fake-qr"
            ),
        ),
        embedding=ModelRoleChainConfig(role="embedding", primary=emb_target),
        reranker=ModelRoleChainConfig(
            role="reranker",
            primary=ModelTargetConfig(
                provider="fake", deployment_type="self_hosted", model_name="fake-rerank"
            ),
        ),
    )
    cache_store = InMemoryCacheStore(namespace="emb:v1")
    router = build_model_router(suite, embedding_cache_store=cache_store)
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(storage_root), temp_dir=tmp_path / "tmp_236"
    )
    parser = DocumentParserService.from_settings(settings)
    embedder = ChunkEmbeddingService.from_settings(settings, embedding_client=router.embedding)
    writer = VectorIndexWriterService.from_settings(settings, vector_store=store, repository=repo)
    executor = DefaultIndexingJobExecutor(
        document_loader=loader,
        document_parser=parser,
        chunk_embedder=embedder,
        index_writer=writer,
        repository=repo,
    )

    log_records: list[str] = []

    class _ListHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            log_records.append(self.format(record))

    capture = _ListHandler()
    capture.setFormatter(JsonLogFormatter())
    target_logger = logging.getLogger("orvia_rag")
    target_logger.addHandler(capture)
    target_logger.setLevel(logging.INFO)

    def _submit_to_worker(
        *,
        action: str,
        version_id: str,
        version_no: int,
        storage_key: str,
        checksum: str,
        request_id: str,
    ) -> RagIngestQueueMessage:
        msg = _make_message(
            action=action,
            document_id=doc_id,
            version_id=version_id,
            school_id=school_id,
            space_id=space_id,
            collection_id=col_id,
            storage_key=storage_key,
            version_no=version_no,
            checksum=checksum,
            request_id=request_id,
        )
        job, _ = repo.create_or_reuse_indexing_job(
            idempotency_key=msg.idempotency_key,
            request_id=msg.request_id,
            action=msg.action,
            school_id=msg.school_id,
            space_id=msg.space_id,
            document_id=msg.document_id,
            version_id=msg.version_id,
            collection_id=msg.collection_id,
        )
        msg = msg.model_copy(update={"job_id": job.id})
        if action == "index":
            _register_version(repo, msg)
        return msg

    async def scenario() -> tuple[int, int, int, str]:
        try:
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(_callback_handler)
            ) as cb_http:
                reporter = IndexingStatusReporter(
                    settings=settings,
                    repository=repo,
                    backend_client=BackendCallbackClient(settings, http_client=cb_http),
                )
                processor = IndexingJobProcessor(
                    settings=settings,
                    repository=repo,
                    queue=worker_queue,
                    handler=executor,
                    status_reporter=reporter,
                )

                with bind_request_id("req-e2e-236-v1"):
                    m1 = _submit_to_worker(
                        action="index",
                        version_id=v1_id,
                        version_no=1,
                        storage_key=key_v1,
                        checksum=hashlib.sha256(bytes_v1).hexdigest(),
                        request_id="req-e2e-236-v1",
                    )
                    await worker_queue.enqueue(m1)
                    await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)
                    job_m1 = repo.get_job(m1.job_id)
                    assert job_m1 is not None and job_m1.status == "available", (
                        job_m1.status if job_m1 else None,
                        job_m1.error_code if job_m1 else None,
                        job_m1.error_message if job_m1 else None,
                    )

                count_v1 = await store.count_points(
                    "orvia_chunks_v1", document_id=doc_id, version_id=v1_id, deleted=False
                )
                assert count_v1 > 0

                with bind_request_id("req-e2e-236-v2"):
                    m2 = _submit_to_worker(
                        action="index",
                        version_id=v2_id,
                        version_no=2,
                        storage_key=key_v2,
                        checksum=hashlib.sha256(bytes_v2).hexdigest(),
                        request_id="req-e2e-236-v2",
                    )
                    await worker_queue.enqueue(m2)
                    await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)
                    job_m2 = repo.get_job(m2.job_id)
                    assert job_m2 is not None and job_m2.status == "available"

                count_v1_after_replace = await store.count_points(
                    "orvia_chunks_v1", version_id=v1_id
                )
                count_v2_after_replace = await store.count_points(
                    "orvia_chunks_v1", version_id=v2_id, deleted=False, is_active=True
                )
                assert count_v1_after_replace == 0
                assert count_v2_after_replace > 0

                with bind_request_id("req-e2e-236-delete"):
                    m_del = _submit_to_worker(
                        action="delete",
                        version_id=v2_id,
                        version_no=2,
                        storage_key=key_v2,
                        checksum=hashlib.sha256(b"deleted").hexdigest(),
                        request_id="req-e2e-236-delete",
                    )
                    await worker_queue.enqueue(m_del)
                    await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)
                    job_del = repo.get_job(m_del.job_id)
                    assert job_del is not None and job_del.status == "available"

                final_points = await store.count_points("orvia_chunks_v1", document_id=doc_id)
                return count_v1, count_v2_after_replace, final_points, m_del.job_id
        finally:
            target_logger.removeHandler(capture)
            await router.aclose()
            await store.aclose()

    try:
        count_v1, count_v2, final_points, del_job_id = asyncio.run(scenario())
        assert count_v1 > 0
        assert count_v2 > 0
        assert final_points == 0

        reg_v1 = repo.get_registry_entry(v1_id, col_id)
        reg_v2 = repo.get_registry_entry(v2_id, col_id)
        assert reg_v1 is not None and reg_v1.deleted is True and reg_v1.is_active is False
        assert reg_v2 is not None and reg_v2.deleted is True and reg_v2.is_active is False
        assert repo.list_callbacks_for_job(del_job_id) == []

        # Check structured JSON logs preserve request_id and never emit raw chunk text.
        delete_logs = [json.loads(line) for line in log_records if "req-e2e-236-delete" in line]
        assert any(entry.get("stage") == "delete_index" for entry in delete_logs)
        combined_logs = "\n".join(log_records)
        assert "Reglement" not in combined_logs
        assert "Academic" not in combined_logs
    finally:
        engine.dispose()
