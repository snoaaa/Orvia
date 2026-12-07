"""Tests for count-verified atomic Qdrant vector index writer and ACL metadata (#233)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
from pydantic import SecretStr
from qdrant_client import models

from orvia_rag.contracts import AccessRuleSnapshot, CitationZone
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
    VectorIndexWriterService,
    extract_access_metadata,
)
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import DocumentParserService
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
from orvia_rag.stores import (
    QdrantVectorStore,
    VectorCollectionDimensionError,
    VectorStoreWriteError,
)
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
    count: int = 5,
    dim: int = 8,
) -> ChunkEmbeddingResult:
    items: list[EmbeddedChunk] = []
    zone = CitationZone(x=0.06, y=0.12, width=0.86, height=0.14)
    for i in range(count):
        page_no = (i // 2) + 1
        page_id = f"page-{page_no}"
        txt = f"Section {i + 1} : Procédure officielle numéro {i + 1} sur le campus."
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
            document_name="reglement.pdf",
            version_number=1,
            text=txt,
            raw_text=txt,
            token_count=12,
            page_number=page_no,
            page_or_image_id=page_id,
            pages=(page_no,),
            page_or_image_ids=(page_id,),
            block_ids=(f"p{page_no}-b{i}",),
            zone=zone,
            page_zones=(
                ChunkPageSpan(
                    page_number=page_no,
                    page_or_image_id=page_id,
                    block_ids=(f"p{page_no}-b{i}",),
                    zone=zone,
                ),
            ),
            language="fr",
            section_title=f"Section {i + 1}",
            is_table=(i == count - 1),
        )
        vec = tuple((1.0 if j == (i % dim) else 0.0) for j in range(dim))
        items.append(
            EmbeddedChunk(
                chunk=chunk,
                dense_vector=vec,
                sparse_vector=SparseVector(indices=(100 + i, 200), values=(1.0, 0.5)),
                embedding_model="BAAI/bge-m3",
                embedding_model_version="v1",
                embedding_dimension=dim,
                provider_used="fake",
            )
        )
    return ChunkEmbeddingResult(
        items=items,
        embedding_model="BAAI/bge-m3",
        embedding_model_version="v1",
        embedding_dimension=dim,
        provider_used="fake",
        sparse_source="model",
        batch_count=1,
    )


def _seed_ingest_message(
    *,
    doc_id: str,
    ver_id: str,
    school_id: str,
    space_id: str,
    collection_id: str,
    access_rules: list[AccessRuleSnapshot],
) -> RagIngestQueueMessage:
    return RagIngestQueueMessage(
        job_id=str(uuid4()),
        idempotency_key=f"ingest:{doc_id}:{ver_id}:1",
        request_id="req-writer-233",
        action="index",
        school_id=school_id,
        space_id=space_id,
        document_id=doc_id,
        version_id=ver_id,
        version_no=1,
        collection_id=collection_id,
        storage_key="spaces/s1/docs/reglement.pdf",
        mime_type="application/pdf",
        checksum="a" * 64,
        access_rules=access_rules,
        enqueued_at=datetime.now(tz=UTC),
    )


def test_extract_access_metadata_dedupes_and_splits_targets() -> None:
    school_target = str(uuid4())
    role_target = str(uuid4())
    class_target = str(uuid4())
    group_target = str(uuid4())
    user_target = str(uuid4())
    rules = [
        AccessRuleSnapshot(type="school", target_id=school_target),
        AccessRuleSnapshot(type="role", target_id=role_target),
        AccessRuleSnapshot(type="class", target_id=class_target),
        AccessRuleSnapshot(type="group", target_id=group_target),
        AccessRuleSnapshot(type="group", target_id=group_target),
        AccessRuleSnapshot(type="user", target_id=user_target),
    ]
    extracted = extract_access_metadata(rules, role_name_by_id={role_target: "student"})
    assert extracted.school_ids == (school_target,)
    assert extracted.role_ids == (role_target,)
    assert extracted.role_names == ("student",)
    assert set(extracted.group_ids) == {class_target, group_target}
    assert extracted.user_ids == (user_target,)
    assert extracted.is_published is True


@pytest.mark.asyncio
async def test_writer_counts_match_metadata_complete_and_idempotent_rerun(tmp_path: Path) -> None:
    db_path = tmp_path / "writer_ok.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="BAAI/bge-m3",
        embedding_dimension=8,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )

    doc_id, ver_id, school_id, space_id = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
    role_id, group_id = str(uuid4()), str(uuid4())
    repo.upsert_registry_entry(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        checksum="a" * 64,
        index_state="pending",
    )

    msg = _seed_ingest_message(
        doc_id=doc_id,
        ver_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        access_rules=[
            AccessRuleSnapshot(type="school", target_id=school_id),
            AccessRuleSnapshot(type="role", target_id=role_id),
            AccessRuleSnapshot(type="group", target_id=group_id),
        ],
    )
    emb = _seed_embedding_result(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        count=5,
        dim=8,
    )

    store = QdrantVectorStore.in_memory()
    writer = VectorIndexWriterService(
        store,
        repository=repo,
        upsert_batch_size=2,
        role_name_resolver=lambda ids: {rid: "student" for rid in ids},
    )
    try:
        res1 = await writer.write_version_chunks(message=msg, embedding_result=emb, page_count=3)
        assert res1.chunks_written == 5
        assert res1.batches == 3
        assert res1.index_version == 1
        assert await store.count_points("orvia_chunks_v1", version_id=ver_id, deleted=False) == 5

        # Inspect every stored point for complete ACL & provenance metadata.
        points = await store.scroll_points("orvia_chunks_v1", version_id=ver_id, with_vectors=True)
        assert len(points) == 5
        for pt in points:
            payload = pt.payload or {}
            assert payload["document_id"] == doc_id
            assert payload["version_id"] == ver_id
            assert payload["space_id"] == space_id
            assert payload["school_id"] == school_id
            assert payload["school_ids"] == [school_id]
            assert payload["group_ids"] == [group_id]
            assert payload["role_ids"] == [role_id]
            assert payload["role_names"] == ["student"]
            assert payload["language"] == "fr"
            assert payload["deleted"] is False
            assert payload["is_active"] is True
            assert payload["is_published"] is True
            assert payload["index_version"] == 1
            assert payload["zone"]["width"] == pytest.approx(0.86)
            assert len(payload["page_zones"]) == 1
            assert payload["block_ids"]
            assert isinstance(pt.vector, dict) and "dense" in pt.vector and "sparse" in pt.vector

        # Verify ACL + deleted=False search works cleanly in Qdrant.
        search_hits = await store.client.query_points(
            collection_name="orvia_chunks_v1",
            query=[1.0] + [0.0] * 7,
            using="dense",
            query_filter=models.Filter(
                must=[
                    models.FieldCondition(key="deleted", match=models.MatchValue(value=False)),
                    models.FieldCondition(key="space_id", match=models.MatchValue(value=space_id)),
                    models.FieldCondition(key="group_ids", match=models.MatchAny(any=[group_id])),
                ]
            ),
            limit=5,
        )
        assert len(search_hits.points) == 5

        # Re-running the exact same version is idempotent (same 5 points, zero duplicates).
        res2 = await writer.write_version_chunks(message=msg, embedding_result=emb, page_count=3)
        assert res2.chunks_written == 5
        assert await store.count_points("orvia_chunks_v1") == 5
        reg = repo.get_active_registry_entry(doc_id, cfg.id)
        assert reg is not None and reg.chunk_count == 5 and reg.is_active is True

        # Dimension mismatch against existing collection must fail loudly.
        bad_emb = _seed_embedding_result(
            document_id=doc_id,
            version_id=str(uuid4()),
            school_id=school_id,
            space_id=space_id,
            count=1,
            dim=16,
        )
        with pytest.raises(VectorCollectionDimensionError):
            await writer.write_version_chunks(message=msg, embedding_result=bad_emb, page_count=1)
    finally:
        await store.aclose()
        engine.dispose()


@pytest.mark.asyncio
async def test_partial_write_failure_never_exposes_version_as_available(tmp_path: Path) -> None:
    db_path = tmp_path / "writer_partial.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="BAAI/bge-m3",
        embedding_dimension=8,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )

    doc_id, ver_id, school_id, space_id = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
    repo.upsert_registry_entry(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        checksum="b" * 64,
        index_state="pending",
    )
    msg = _seed_ingest_message(
        doc_id=doc_id,
        ver_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        access_rules=[AccessRuleSnapshot(type="school", target_id=school_id)],
    )
    emb = _seed_embedding_result(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        count=4,
        dim=8,
    )

    class _FailSecondBatchStore(QdrantVectorStore):
        def __init__(self, inner: QdrantVectorStore) -> None:
            super().__init__(inner.client)
            self._calls = 0

        async def upsert_points(
            self, collection_name: str, points: Sequence[models.PointStruct]
        ) -> int:
            self._calls += 1
            if self._calls == 2:
                raise VectorStoreWriteError("Qdrant connection reset during batch 2")
            return await super().upsert_points(collection_name, points)

    raw_store = QdrantVectorStore.in_memory()
    flaky_store = _FailSecondBatchStore(raw_store)
    writer = VectorIndexWriterService(flaky_store, repository=repo, upsert_batch_size=2)
    try:
        with pytest.raises(VectorStoreWriteError, match="Qdrant connection reset"):
            await writer.write_version_chunks(message=msg, embedding_result=emb, page_count=2)

        # Batch 1 staged points exist in Qdrant, yet ZERO active/non-deleted points are queryable!
        assert await raw_store.count_points("orvia_chunks_v1", version_id=ver_id) == 2
        assert (
            await raw_store.count_points(
                "orvia_chunks_v1", version_id=ver_id, deleted=False, is_active=True
            )
            == 0
        )
        entry = repo.get_registry_entry(ver_id, cfg.id)
        assert entry is not None and entry.is_active is False and entry.index_state == "pending"

        # Verify rollback guard if DB registry fails after Qdrant set_payload.
        class _FailCountStore(QdrantVectorStore):
            async def count_points(
                self,
                collection_name: str,
                *,
                document_id: str | None = None,
                version_id: str | None = None,
                space_id: str | None = None,
                index_version: int | None = None,
                exclude_version_id: str | None = None,
                deleted: bool | None = None,
                is_active: bool | None = None,
            ) -> int:
                actual = await super().count_points(
                    collection_name,
                    document_id=document_id,
                    version_id=version_id,
                    space_id=space_id,
                    index_version=index_version,
                    exclude_version_id=exclude_version_id,
                    deleted=deleted,
                    is_active=is_active,
                )
                return max(0, actual - 1) if deleted is None else actual

        bad_count_writer = VectorIndexWriterService(
            _FailCountStore(raw_store.client), repository=repo, upsert_batch_size=4
        )
        with pytest.raises(VectorStoreWriteError, match="verification failed"):
            await bad_count_writer.write_version_chunks(
                message=msg, embedding_result=emb, page_count=2
            )
        assert (
            await raw_store.count_points(
                "orvia_chunks_v1", version_id=ver_id, deleted=False, is_active=True
            )
            == 0
        )
    finally:
        await raw_store.aclose()
        engine.dispose()


@pytest.mark.asyncio
async def test_full_phase_d_worker_e2e_to_qdrant_and_ordered_callbacks(tmp_path: Path) -> None:
    src_pdf = CORPUS_DOCS_DIR / "doc_fr_tarifs_scolarite.pdf"
    raw_bytes = await asyncio.to_thread(src_pdf.read_bytes)
    checksum = hashlib.sha256(raw_bytes).hexdigest()

    storage_root = tmp_path / "storage"
    rel_key = "spaces/space-fr/docs/tarifs/v1.pdf"
    target = storage_root / rel_key
    target.parent.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(target.write_bytes, raw_bytes)

    db_path = tmp_path / "worker_writer.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    queue = InMemoryWorkerQueue()

    cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="BAAI/bge-m3",
        embedding_dimension=1024,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )
    doc_id, ver_id, school_id, space_id = str(uuid4()), str(uuid4()), str(uuid4()), str(uuid4())
    group_id, role_id = str(uuid4()), str(uuid4())
    idem = f"ingest:{doc_id}:{ver_id}:1"
    job, _ = repo.create_or_reuse_indexing_job(
        idempotency_key=idem,
        action="index",
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        request_id="req-writer-e2e-233",
        max_attempts=2,
    )
    repo.upsert_registry_entry(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        checksum=checksum,
        index_state="pending",
    )
    await queue.enqueue(
        RagIngestQueueMessage(
            job_id=job.id,
            idempotency_key=idem,
            request_id="req-writer-e2e-233",
            action="index",
            school_id=school_id,
            space_id=space_id,
            document_id=doc_id,
            version_id=ver_id,
            version_no=1,
            collection_id=cfg.id,
            storage_key=rel_key,
            mime_type="application/pdf",
            checksum=checksum,
            access_rules=[
                AccessRuleSnapshot(type="group", target_id=group_id),
                AccessRuleSnapshot(type="role", target_id=role_id),
            ],
            enqueued_at=datetime.now(tz=UTC),
        )
    )

    emb_target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="BAAI/bge-m3",
        extra_params={"dimensions": 1024, "supports_sparse": True},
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
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        relational_store_url=dsn,
        backend_callback_url="http://backend.local/internal/v1/ingest/status",
        backend_callback_token=SecretStr("cb-tok-233"),
        embedding_batch_size=2,
        vector_upsert_batch_size=2,
        worker_id="worker-writer-test",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
    )
    cache_store = InMemoryCacheStore(namespace="emb:v1")
    router = build_model_router(suite, embedding_cache_store=cache_store)
    store = QdrantVectorStore.in_memory()
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(storage_root), temp_dir=tmp_path / "tmp_writer"
    )
    parser = DocumentParserService.from_settings(settings)
    embedder = ChunkEmbeddingService.from_settings(settings, embedding_client=router.embedding)
    writer = VectorIndexWriterService.from_settings(settings, vector_store=store, repository=repo)

    sent_callbacks: list[dict[str, Any]] = []

    def _cb_handler(request: httpx.Request) -> httpx.Response:
        sent_callbacks.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, json={"accepted": True})

    logger = logging.getLogger("orvia_rag.indexing.index_writer")
    formatter = JsonLogFormatter()
    formatted_lines: list[str] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            formatted_lines.append(formatter.format(record))

    capture = _CaptureHandler()
    logger.addHandler(capture)
    logger.setLevel(logging.INFO)
    try:
        async with httpx.AsyncClient(transport=httpx.MockTransport(_cb_handler)) as cb_http:
            reporter = IndexingStatusReporter(
                settings=settings,
                repository=repo,
                backend_client=BackendCallbackClient(settings, http_client=cb_http),
            )
            processor = IndexingJobProcessor(
                settings=settings,
                repository=repo,
                queue=queue,
                handler=DefaultIndexingJobExecutor(
                    document_loader=loader,
                    document_parser=parser,
                    chunk_embedder=embedder,
                    index_writer=writer,
                    repository=repo,
                ),
                status_reporter=reporter,
            )
            with bind_request_id("req-writer-e2e-233"):
                await processor.run_until_stopped(asyncio.Event(), max_empty_polls=3)
    finally:
        logger.removeHandler(capture)
        await router.aclose()

    reg = repo.get_active_registry_entry(doc_id, cfg.id)
    assert reg is not None
    assert reg.index_state == "indexed"
    assert reg.is_active is True
    assert reg.deleted is False
    assert reg.chunk_count >= 2
    assert (
        await store.count_points("orvia_chunks_v1", version_id=ver_id, deleted=False)
        == reg.chunk_count
    )
    assert [cb["status"] for cb in sent_callbacks] == [
        "ocr",
        "segmentation",
        "indexing",
        "available",
    ]
    assert sent_callbacks[-1]["chunkCount"] == reg.chunk_count

    await store.aclose()
    engine.dispose()

    formatted = "\n".join(formatted_lines)
    assert "req-writer-e2e-233" in formatted
    assert "index_writer" in formatted
    assert "Barème" not in formatted
