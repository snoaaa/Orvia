"""Tests for batched chunk embedding, caching, sparse weights & model drift (#232)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from orvia_rag.contracts import CitationZone
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding import (
    ChunkEmbeddingService,
    EmbeddingDimensionMismatchError,
    SparseVector,
)
from orvia_rag.indexing_pipeline.chunking.models import ChunkPageSpan, DocumentChunk
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import DocumentParserService
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
    JobExecutionResult,
    StageExecutionContext,
)
from orvia_rag.model_providers import (
    ModelRoleChainConfig,
    ModelSuiteConfig,
    ModelTargetConfig,
    ProviderEntry,
    build_model_router,
)
from orvia_rag.model_providers.embedding import (
    FakeEmbeddingProvider,
    FallbackEmbeddingClient,
    TeiEmbeddingProvider,
    compute_lexical_sparse_weights,
    resolve_onnx_execution_providers,
)
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.cache import CachedEmbeddingProvider, CacheRegistry, InMemoryCacheStore
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id

ROOT_DIR = Path(__file__).resolve().parents[2]
CORPUS_DOCS_DIR = ROOT_DIR / "rag" / "eval" / "corpus" / "documents"


def _make_chunks(count: int, *, prefix: str = "Article") -> list[DocumentChunk]:
    chunks: list[DocumentChunk] = []
    zone = CitationZone(x=0.08, y=0.10, width=0.84, height=0.12)
    for i in range(count):
        page_no = (i // 4) + 1
        page_id = f"page-{page_no}"
        txt = (
            f"{prefix} {i + 1} : Les étudiants doivent respecter la réglementation du campus "
            f"Orvia numéro {1000 + i}."
        )
        chunks.append(
            DocumentChunk(
                chunk_id=str(uuid4()),
                chunk_index=i,
                document_id="doc-100",
                version_id="ver-100",
                school_id="sch-1",
                space_id="spc-1",
                document_name="reglement_100.pdf",
                version_number=1,
                text=txt,
                raw_text=txt,
                token_count=20,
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
                section_title=f"Section {(i // 5) + 1}",
            )
        )
    return chunks


@pytest.mark.asyncio
async def test_100_chunk_batching_cache_reuse_and_vector_size() -> None:
    chunks = _make_chunks(100)
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="BAAI/bge-m3",
        batch_size=32,
        input_price_per_1m_tokens=0.05,
    )
    raw_provider = FakeEmbeddingProvider(target, dimensions=1024, supports_sparse=True)
    cache_reg = CacheRegistry()
    cache = InMemoryCacheStore(namespace="emb:v1", registry=cache_reg)
    cached_provider = CachedEmbeddingProvider(raw_provider, cache=cache)
    client = FallbackEmbeddingClient(
        ModelRoleChainConfig(role="embedding", primary=target),
        [ProviderEntry(target=target, provider=cached_provider)],
    )
    service = ChunkEmbeddingService(
        client,
        batch_size=32,
        device="cpu",
        model_version="v2026-12",
        sparse_enabled=True,
        expected_dimension=1024,
    )

    # First run: 100 chunks across ceil(100/32) = 4 batches, all cache misses.
    first = await service.embed_chunks(chunks)
    assert len(first.items) == 100
    assert first.batch_count == 4
    assert first.embedding_model == "BAAI/bge-m3"
    assert first.embedding_model_version == "v2026-12"
    assert first.embedding_dimension == 1024
    assert first.sparse_source == "model"
    assert first.elapsed_ms >= 0.0
    assert first.cache_misses == 100
    assert first.cache_hits == 0
    assert len(raw_provider.calls) == 4
    assert [len(c.texts) for c in raw_provider.calls] == [32, 32, 32, 4]
    assert all(len(item.dense_vector) == 1024 for item in first.items)
    assert all(
        item.sparse_vector is not None and len(item.sparse_vector.indices) > 0
        for item in first.items
    )

    # Second run: 100% cache hit -> ZERO upstream calls, identical dense + sparse vectors, $0 cost.
    second = await service.embed_chunks(chunks)
    assert len(raw_provider.calls) == 4
    assert second.cache_hits == 100
    assert second.cache_misses == 0
    assert second.cost_usd == 0.0
    assert [i.dense_vector for i in second.items] == [i.dense_vector for i in first.items]
    assert [i.sparse_vector for i in second.items] == [i.sparse_vector for i in first.items]


@pytest.mark.asyncio
async def test_tei_sparse_endpoint_and_lexical_fallback_and_dimension_guard() -> None:
    target = ModelTargetConfig(
        provider="tei",
        deployment_type="self_hosted",
        model_name="BAAI/bge-m3",
        base_url="http://127.0.0.1:8081",
        extra_params={"sparse_endpoint_path": "/embed_sparse"},
    )

    def _tei_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        n = len(body["inputs"])
        if str(request.url).endswith("/embed_sparse"):
            return httpx.Response(
                200,
                json=[[{"index": 101 + idx, "value": 0.75}] for idx in range(n)],
            )
        return httpx.Response(200, json=[[0.5, 0.5, 0.5, 0.5] for _ in range(n)])

    chunks = _make_chunks(3)
    async with httpx.AsyncClient(transport=httpx.MockTransport(_tei_handler)) as http_client:
        tei = TeiEmbeddingProvider(target, http_client)
        client = FallbackEmbeddingClient(
            ModelRoleChainConfig(role="embedding", primary=target),
            [ProviderEntry(target=target, provider=tei)],
        )
        svc = ChunkEmbeddingService(client, batch_size=2, sparse_enabled=True, expected_dimension=4)
        res = await svc.embed_chunks(chunks)
        assert res.sparse_source == "model"
        assert res.items[0].sparse_vector == SparseVector(indices=(101,), values=(0.75,))

        # Dimension mismatch must fail loudly rather than corrupting vector index.
        with pytest.raises(
            EmbeddingDimensionMismatchError, match="expected 1024, got 4"
        ) as exc_info:
            await ChunkEmbeddingService(client, expected_dimension=1024).embed_chunks(chunks)
        assert exc_info.value.error_code == "RAG_EMBEDDING_DIMENSION_MISMATCH"

    # Without model sparse vectors, lexical FR/EN sparse fallback still populates sparse indices.
    no_sparse_target = ModelTargetConfig(
        provider="fake", deployment_type="self_hosted", model_name="e5-small"
    )
    lex_client = FallbackEmbeddingClient(
        ModelRoleChainConfig(role="embedding", primary=no_sparse_target),
        [
            ProviderEntry(
                target=no_sparse_target,
                provider=FakeEmbeddingProvider(
                    no_sparse_target, dimensions=8, supports_sparse=False
                ),
            )
        ],
    )
    lex_res = await ChunkEmbeddingService(
        lex_client, sparse_enabled=True, expected_dimension=8
    ).embed_chunks(chunks)
    assert lex_res.sparse_source == "lexical_fallback"
    assert lex_res.items[0].sparse_vector is not None
    assert compute_lexical_sparse_weights("Bibliothèque Orvia horaires")


def test_device_selection_and_registry_model_drift_detection(tmp_path: Path) -> None:
    assert resolve_onnx_execution_providers("cpu") == ["CPUExecutionProvider"]
    auto_providers = resolve_onnx_execution_providers("auto")
    assert "CPUExecutionProvider" in auto_providers
    with pytest.raises(ValueError, match="Unsupported embedding device"):
        resolve_onnx_execution_providers("tpu")

    db_path = tmp_path / "drift.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    try:
        repo = RelationalStoreRepository(create_session_factory(engine))
        cfg = repo.upsert_collection_config(
            collection_name="orvia_chunks_v1",
            config_version="v1",
            embedding_model="BAAI/bge-m3",
            embedding_dimension=1024,
            chunk_size_tokens=512,
            chunk_overlap_tokens=64,
            prompt_version="prompt-v1",
            extra_params={"embedding_model_version": "v1"},
            activate=True,
        )
        repo.upsert_registry_entry(
            document_id="doc-1",
            version_id="ver-1",
            school_id="sch-1",
            space_id="spc-1",
            collection_id=cfg.id,
            checksum="a" * 64,
            index_state="pending",
        )
        repo.activate_indexed_version(
            document_id="doc-1",
            version_id="ver-1",
            collection_id=cfg.id,
            page_count=2,
            chunk_count=6,
            embedding_model="BAAI/bge-m3",
            embedding_model_version="v1",
            embedding_dimension=1024,
        )

        clean = repo.detect_embedding_model_change(
            collection_id=cfg.id,
            embedding_model="BAAI/bge-m3",
            embedding_model_version="v1",
            embedding_dimension=1024,
        )
        assert clean["requires_reindex"] is False
        assert clean["stale_version_ids"] == []

        shifted = repo.detect_embedding_model_change(
            collection_id=cfg.id,
            embedding_model="BAAI/bge-m3",
            embedding_model_version="v2",
            embedding_dimension=1024,
        )
        assert shifted["requires_reindex"] is True
        assert shifted["stale_version_ids"] == ["ver-1"]
    finally:
        engine.dispose()


@pytest.mark.asyncio
async def test_worker_e2e_chunk_embedding_records_model_metadata_and_uses_cache(
    tmp_path: Path,
) -> None:
    src_pdf = CORPUS_DOCS_DIR / "doc_fr_reglement_interieur.pdf"
    raw_bytes = await asyncio.to_thread(src_pdf.read_bytes)
    checksum = hashlib.sha256(raw_bytes).hexdigest()

    storage_root = tmp_path / "storage"
    rel_key = "spaces/space-fr/docs/doc-reg/v1.pdf"
    target = storage_root / rel_key
    target.parent.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(target.write_bytes, raw_bytes)

    db_path = tmp_path / "worker_embed.db"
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
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    school_id = str(uuid4())
    space_id = str(uuid4())
    idem = f"ingest:{doc_id}:{ver_id}:1"
    job, _ = repo.create_or_reuse_indexing_job(
        idempotency_key=idem,
        action="index",
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        request_id="req-embed-232",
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
            request_id="req-embed-232",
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
        embedding_batch_size=2,
        embedding_model_version="v1",
        worker_id="worker-emb-test",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
    )
    cache_store = InMemoryCacheStore(namespace="emb:v1")
    router = build_model_router(suite, embedding_cache_store=cache_store)
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(storage_root), temp_dir=tmp_path / "tmp_emb"
    )
    parser = DocumentParserService.from_settings(settings)
    embedder = ChunkEmbeddingService.from_settings(settings, embedding_client=router.embedding)

    captured_vecs: list[tuple[float, ...]] = []

    class CapturingExecutor(DefaultIndexingJobExecutor):
        async def execute(
            self, message: RagIngestQueueMessage, ctx: StageExecutionContext
        ) -> JobExecutionResult:
            async def _capture(
                _msg: RagIngestQueueMessage, inner_ctx: StageExecutionContext
            ) -> None:
                captured_vecs.extend(item.dense_vector for item in inner_ctx.embedded_chunks)
                assert all(item.sparse_vector is not None for item in inner_ctx.embedded_chunks)

            self._hooks["index_writer"] = _capture
            return await super().execute(message, ctx)

    logger = logging.getLogger("orvia_rag.indexing.chunk_embedding")
    formatter = JsonLogFormatter()
    formatted_lines: list[str] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            formatted_lines.append(formatter.format(record))

    capture = _CaptureHandler()
    logger.addHandler(capture)
    logger.setLevel(logging.INFO)
    try:
        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=CapturingExecutor(
                document_loader=loader,
                document_parser=parser,
                chunk_embedder=embedder,
                repository=repo,
            ),
        )
        with bind_request_id("req-embed-232"):
            await processor.run_until_stopped(asyncio.Event(), max_empty_polls=3)
    finally:
        logger.removeHandler(capture)
        await router.aclose()

    entry = repo.get_registry_entry(ver_id, cfg.id)
    assert entry is not None
    assert entry.embedding_model == "BAAI/bge-m3"
    assert entry.embedding_model_version == "v1"
    assert entry.embedding_dimension == 1024
    assert len(captured_vecs) >= 2
    assert all(len(v) == 1024 for v in captured_vecs)
    assert cache_store.metrics.snapshot().writes == len(captured_vecs)
    engine.dispose()

    formatted = "\n".join(formatted_lines)
    assert "req-embed-232" in formatted
    assert "chunk_embedding" in formatted
    assert "Assiduité" not in formatted
