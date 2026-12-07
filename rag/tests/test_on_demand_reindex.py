"""Tests for admin-only version/space/collection on-demand & blue/green reindexing (#238)."""

from __future__ import annotations

import asyncio
import hashlib
import logging
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    AccessRuleSnapshot,
    RagIngestRequest,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding import ChunkEmbeddingService
from orvia_rag.indexing_pipeline.chunking import DocumentChunker
from orvia_rag.indexing_pipeline.index_writer import VectorIndexWriterService
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import DocumentParserService
from orvia_rag.indexing_pipeline.reindex import CollectionReindexService
from orvia_rag.indexing_pipeline.trigger import IndexingTriggerService
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
)
from orvia_rag.main import create_app
from orvia_rag.model_providers import (
    ModelRoleChainConfig,
    ModelSuiteConfig,
    ModelTargetConfig,
    build_model_router,
)
from orvia_rag.stores import QdrantVectorStore
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.stores.vector_store import build_access_qdrant_filter
from orvia_rag.support.cache import InMemoryCacheStore
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id

ROOT_DIR = Path(__file__).resolve().parents[2]
CORPUS_DOCS_DIR = ROOT_DIR / "rag" / "eval" / "corpus" / "documents"

_SERVICE_TOKEN = "test-reindex-token-238"
_AUTH_HEADERS = {
    "Authorization": f"Bearer {_SERVICE_TOKEN}",
    "X-Orvia-Contract-Version": SUPPORTED_CONTRACT_VERSION,
}


def _make_settings(
    tmp_path: Path,
    *,
    dsn: str,
    storage_root: Path,
    emb_dim: int = 8,
) -> RagSettings:
    return RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr(_SERVICE_TOKEN),
        relational_store_url=dsn,
        object_storage_mode="local",
        object_storage_root=str(storage_root),
        default_collection_name="orvia_chunks_v1",
        vector_collection_alias="orvia_chunks_live",
        default_embedding_dimension=emb_dim,
        default_chunk_size_tokens=512,
        default_chunk_overlap_tokens=64,
        embedding_sparse_enabled=True,
        worker_id="worker-reindex-238",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
        ingest_job_max_attempts=1,
    )


def _setup_repo_and_app(
    tmp_path: Path,
    *,
    storage_root: Path,
    vector_store: QdrantVectorStore | None = None,
    emb_dim: int = 8,
) -> tuple[Any, RelationalStoreRepository, InMemoryWorkerQueue, RagSettings, Any]:
    dsn = f"sqlite:///{(tmp_path / 'rag.db').as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    repo.upsert_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="fake-emb-v1",
        embedding_dimension=emb_dim,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
        activate=True,
    )
    queue = InMemoryWorkerQueue()
    settings = _make_settings(tmp_path, dsn=dsn, storage_root=storage_root, emb_dim=emb_dim)
    app = create_app(
        settings=settings,
        probes=[],
        ingestion_repository=repo,
        ingestion_queue=queue,
        reindex_vector_store=vector_store,
    )
    return engine, repo, queue, settings, app


def _build_pipeline_components(
    *,
    settings: RagSettings,
    repo: RelationalStoreRepository,
    store: QdrantVectorStore,
    storage_root: Path,
    tmp_path: Path,
    model_dims: dict[str, int] | None = None,
) -> tuple[DefaultIndexingJobExecutor, Any]:
    loader = ObjectStorageDocumentLoader(
        mode="local",
        local_root=str(storage_root),
        temp_dir=tmp_path / f"tmp_{uuid4().hex[:6]}",
    )
    parser = DocumentParserService.from_settings(settings)
    chunker = DocumentChunker.from_settings(settings)
    writer = VectorIndexWriterService.from_settings(settings, vector_store=store, repository=repo)

    dims_map = model_dims or {"fake-emb-v1": settings.default_embedding_dimension}
    routers: list[Any] = []
    embedders_by_dim: dict[int, ChunkEmbeddingService] = {}
    for model_name, dim in dims_map.items():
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
            embedding=ModelRoleChainConfig(
                role="embedding",
                primary=ModelTargetConfig(
                    provider="fake",
                    deployment_type="self_hosted",
                    model_name=model_name,
                    extra_params={"dimensions": dim, "supports_sparse": True},
                ),
            ),
            reranker=ModelRoleChainConfig(
                role="reranker",
                primary=ModelTargetConfig(
                    provider="fake", deployment_type="self_hosted", model_name="fake-rerank"
                ),
            ),
        )
        router = build_model_router(suite, embedding_cache_store=InMemoryCacheStore())
        routers.append(router)
        embedders_by_dim[dim] = ChunkEmbeddingService(
            embedding_client=router.embedding,
            batch_size=settings.embedding_batch_size,
            model_version="v1",
            sparse_enabled=True,
        )

    default_embedder = next(iter(embedders_by_dim.values()))
    executor = DefaultIndexingJobExecutor(
        document_loader=loader,
        document_parser=parser,
        chunker=chunker,
        chunk_embedder=default_embedder,
        index_writer=writer,
        repository=repo,
    )

    # Support dynamic embedding dimensions when switching models across blue/green rebuilds.
    async def _dynamic_embed(message: RagIngestQueueMessage, ctx: Any) -> None:
        cfg = repo.get_collection_config(message.collection_id)
        dim = cfg.embedding_dimension if cfg is not None else settings.default_embedding_dimension
        selected = embedders_by_dim.get(dim, default_embedder)
        if not ctx.chunks:
            return None
        emb_result = await selected.embed_chunks(ctx.chunks)
        ctx.set_chunk_embedding_result(emb_result)
        repo.record_registry_embedding_metadata(
            version_id=message.version_id,
            collection_id=message.collection_id,
            embedding_model=emb_result.embedding_model,
            embedding_model_version=emb_result.embedding_model_version,
            embedding_dimension=emb_result.embedding_dimension,
        )
        return None

    executor._hooks["chunk_embedding"] = _dynamic_embed

    async def _close_routers() -> None:
        for r in routers:
            await r.aclose()

    return executor, _close_routers


def test_internal_reindex_endpoints_enforce_admin_rbac_and_school_isolation(
    tmp_path: Path,
) -> None:
    storage_root = tmp_path / "storage"
    storage_root.mkdir(parents=True, exist_ok=True)
    store = QdrantVectorStore.in_memory()
    engine, _repo, _queue, _settings, app = _setup_repo_and_app(
        tmp_path, storage_root=storage_root, vector_store=store
    )
    school_a = str(uuid4()).lower()
    school_b = str(uuid4()).lower()
    space_a = str(uuid4()).lower()
    admin_id = str(uuid4()).lower()

    item_a = {
        "documentId": str(uuid4()).lower(),
        "versionId": str(uuid4()).lower(),
        "versionNo": 1,
        "schoolId": school_a,
        "spaceId": space_a,
        "storageKey": f"schools/{school_a}/spaces/{space_a}/a.pdf",
        "mimeType": "application/pdf",
        "checksum": "a" * 64,
        "accessRules": [{"type": "school", "targetId": school_a}],
    }
    item_b = {
        **item_a,
        "documentId": str(uuid4()).lower(),
        "versionId": str(uuid4()).lower(),
        "schoolId": school_b,
        "storageKey": f"schools/{school_b}/spaces/{space_a}/b.pdf",
    }

    try:
        with TestClient(app) as client:
            # 1. Missing token -> 401 RAG_UNAUTHORIZED
            unauth = client.post(
                "/internal/v1/reindex/collection",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "idempotencyKey": "unauth-1",
                    "requestedByUserId": admin_id,
                    "requestedByRole": "PLATFORM_ADMIN",
                    "items": [item_a],
                },
                headers={"X-Orvia-Contract-Version": SUPPORTED_CONTRACT_VERSION},
            )
            assert unauth.status_code == 401

            # 2. Staff & Students -> 403 RAG_FORBIDDEN across version/space/collection
            for forbidden_role in ("STUDENT", "STAFF", "GUEST"):
                for route, scope, extra in (
                    ("/internal/v1/reindex/version", "version", {"items": [item_a]}),
                    (
                        "/internal/v1/reindex/space",
                        "space",
                        {"spaceId": space_a, "schoolId": school_a, "items": [item_a]},
                    ),
                    (
                        "/internal/v1/reindex/collection",
                        "collection",
                        {"schoolId": school_a, "items": [item_a]},
                    ),
                ):
                    resp = client.post(
                        route,
                        json={
                            "contractVersion": SUPPORTED_CONTRACT_VERSION,
                            "idempotencyKey": f"{forbidden_role}-{scope}",
                            "requestedByUserId": admin_id,
                            "requestedByRole": forbidden_role,
                            **extra,
                        },
                        headers={**_AUTH_HEADERS, "X-Request-Id": "req-rbac-forbid"},
                    )
                    assert resp.status_code == 403
                    assert resp.json()["errorCode"] == "RAG_FORBIDDEN"

            # 3. SCHOOL_ADMIN without schoolId, cross-school, or blue_green -> 403 RAG_FORBIDDEN
            sa_global = client.post(
                "/internal/v1/reindex/collection",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "idempotencyKey": "sa-global",
                    "requestedByUserId": admin_id,
                    "requestedByRole": "SCHOOL_ADMIN",
                    "items": [item_a],
                },
                headers=_AUTH_HEADERS,
            )
            assert sa_global.status_code == 403

            sa_cross = client.post(
                "/internal/v1/reindex/collection",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "idempotencyKey": "sa-cross",
                    "schoolId": school_a,
                    "requestedByUserId": admin_id,
                    "requestedByRole": "SCHOOL_ADMIN",
                    "items": [item_a, item_b],
                },
                headers=_AUTH_HEADERS,
            )
            assert sa_cross.status_code == 403

            sa_bg = client.post(
                "/internal/v1/reindex/collection",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "idempotencyKey": "sa-bg",
                    "schoolId": school_a,
                    "buildMode": "blue_green",
                    "requestedByUserId": admin_id,
                    "requestedByRole": "SCHOOL_ADMIN",
                    "items": [item_a],
                },
                headers=_AUTH_HEADERS,
            )
            assert sa_bg.status_code == 403

            # 4. SCHOOL_ADMIN scoped to own school -> 202 Accepted (in_place)
            sa_ok = client.post(
                "/internal/v1/reindex/collection",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "idempotencyKey": "sa-ok-school-a",
                    "schoolId": school_a,
                    "requestedByUserId": admin_id,
                    "requestedByRole": "SCHOOL_ADMIN",
                    "items": [item_a],
                },
                headers={**_AUTH_HEADERS, "X-Request-Id": "req-sa-school-a"},
            )
            assert sa_ok.status_code == 202
            body_sa = sa_ok.json()
            assert body_sa["buildMode"] == "in_place"
            assert body_sa["totalJobs"] == 1
            assert body_sa["requestId"] == "req-sa-school-a"

            # 5. PLATFORM_ADMIN across multiple schools -> 202 Accepted (blue_green)
            pa_ok = client.post(
                "/internal/v1/reindex/collection",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "idempotencyKey": "pa-global-1",
                    "requestedByUserId": admin_id,
                    "requestedByRole": "PLATFORM_ADMIN",
                    "items": [item_a, item_b],
                },
                headers={**_AUTH_HEADERS, "X-Request-Id": "req-pa-global"},
            )
            assert pa_ok.status_code == 202
            body_pa = pa_ok.json()
            assert body_pa["buildMode"] == "blue_green"
            assert body_pa["totalJobs"] == 2
            assert body_pa["targetCollectionName"] != body_pa["sourceCollectionName"]
    finally:
        asyncio.run(store.aclose())
        engine.dispose()


def test_version_and_space_in_place_reindex_removes_stale_rechunked_points(
    tmp_path: Path,
) -> None:
    src_pdf = CORPUS_DOCS_DIR / "doc_en_academic_handbook.pdf"
    assert src_pdf.exists()
    raw_bytes = src_pdf.read_bytes()
    checksum = hashlib.sha256(raw_bytes).hexdigest()

    school_id = str(uuid4()).lower()
    space_id = str(uuid4()).lower()
    doc_id = str(uuid4()).lower()
    ver_id = str(uuid4()).lower()
    rel_key = f"schools/{school_id}/spaces/{space_id}/{doc_id}/v1.pdf"
    storage_root = tmp_path / "storage"
    (storage_root / rel_key).parent.mkdir(parents=True, exist_ok=True)
    (storage_root / rel_key).write_bytes(raw_bytes)

    store = QdrantVectorStore.in_memory()
    engine, repo, queue, settings, app = _setup_repo_and_app(
        tmp_path, storage_root=storage_root, vector_store=store
    )
    executor, close_routers = _build_pipeline_components(
        settings=settings,
        repo=repo,
        store=store,
        storage_root=storage_root,
        tmp_path=tmp_path,
    )
    processor = IndexingJobProcessor(
        settings=settings,
        repository=repo,
        queue=queue,
        handler=executor,
    )

    async def scenario() -> tuple[int, int, str]:
        try:
            # 1. Initial index with 512-token chunks.
            trigger = IndexingTriggerService(settings=settings, repository=repo, queue=queue)
            await trigger.submit(
                RagIngestRequest(
                    idempotency_key=f"init-{ver_id}",
                    action="index",
                    school_id=school_id,
                    space_id=space_id,
                    document_id=doc_id,
                    version_id=ver_id,
                    version_no=1,
                    storage_key=rel_key,
                    mime_type="application/pdf",
                    checksum=checksum,
                    language_hint="en",
                    access_rules=[AccessRuleSnapshot(type="school", target_id=school_id)],
                )
            )
            await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)
            initial_points = await store.scroll_points("orvia_chunks_v1", version_id=ver_id)
            assert len(initial_points) >= 1

            # Update active collection chunk_size_tokens to 80 (smaller chunks -> more points).
            repo.upsert_collection_config(
                collection_name="orvia_chunks_v1",
                config_version="v1-rechunk-80",
                embedding_model="fake-emb-v1",
                embedding_dimension=8,
                chunk_size_tokens=80,
                chunk_overlap_tokens=16,
                prompt_version="prompt-v1",
                activate=True,
            )

            # 2. Trigger space reindex via HTTP route & run worker.
            with TestClient(app) as client:
                res = client.post(
                    "/internal/v1/reindex/space",
                    json={
                        "contractVersion": SUPPORTED_CONTRACT_VERSION,
                        "idempotencyKey": "space-rechunk-1",
                        "schoolId": school_id,
                        "spaceId": space_id,
                        "requestedByUserId": str(uuid4()),
                        "requestedByRole": "SCHOOL_ADMIN",
                        "items": [
                            {
                                "documentId": doc_id,
                                "versionId": ver_id,
                                "versionNo": 1,
                                "schoolId": school_id,
                                "spaceId": space_id,
                                "storageKey": rel_key,
                                "mimeType": "application/pdf",
                                "checksum": checksum,
                                "languageHint": "en",
                                "accessRules": [{"type": "school", "targetId": school_id}],
                            }
                        ],
                    },
                    headers={**_AUTH_HEADERS, "X-Request-Id": "req-space-rechunk"},
                )
                assert res.status_code == 202
                reindex_id = res.json()["reindexId"]

                await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)

                status_res = client.get(
                    f"/internal/v1/reindex/{reindex_id}",
                    headers=_AUTH_HEADERS,
                )
                assert status_res.status_code == 200
                status_body = status_res.json()
                assert status_body["status"] == "completed"
                assert status_body["progressPercent"] == 100.0
                assert status_body["completedJobs"] == 1

            reindexed_points = await store.scroll_points("orvia_chunks_v1", version_id=ver_id)
            # Smaller chunk size creates strictly more chunks and purges stale chunk IDs.
            assert len(reindexed_points) > len(initial_points)
            return len(initial_points), len(reindexed_points), reindex_id
        finally:
            await close_routers()
            await store.aclose()

    try:
        c1, c2, _ = asyncio.run(scenario())
        assert c2 > c1
    finally:
        engine.dispose()


def test_blue_green_collection_rebuild_never_interrupts_live_queries_and_cuts_over(
    tmp_path: Path,
) -> None:
    pdf_en = CORPUS_DOCS_DIR / "doc_en_academic_handbook.pdf"
    pdf_fr = CORPUS_DOCS_DIR / "doc_fr_reglement_interieur.pdf"
    assert pdf_en.exists() and pdf_fr.exists()

    school_1 = str(uuid4()).lower()
    school_2 = str(uuid4()).lower()
    space_1 = str(uuid4()).lower()
    space_2 = str(uuid4()).lower()
    doc_1, ver_1 = str(uuid4()).lower(), str(uuid4()).lower()
    doc_2, ver_2 = str(uuid4()).lower(), str(uuid4()).lower()
    storage_root = tmp_path / "storage"

    key_1 = f"schools/{school_1}/spaces/{space_1}/{doc_1}/v1.pdf"
    key_2 = f"schools/{school_2}/spaces/{space_2}/{doc_2}/v1.pdf"
    for key, path in ((key_1, pdf_en), (key_2, pdf_fr)):
        dest = storage_root / key
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(path.read_bytes())

    checksum_1 = hashlib.sha256(pdf_en.read_bytes()).hexdigest()
    checksum_2 = hashlib.sha256(pdf_fr.read_bytes()).hexdigest()

    store = QdrantVectorStore.in_memory()
    engine, repo, queue, settings, app = _setup_repo_and_app(
        tmp_path, storage_root=storage_root, vector_store=store, emb_dim=8
    )
    executor, close_routers = _build_pipeline_components(
        settings=settings,
        repo=repo,
        store=store,
        storage_root=storage_root,
        tmp_path=tmp_path,
        model_dims={"fake-emb-v1": 8, "fake-emb-v2": 16},
    )
    reindex_service = CollectionReindexService(
        settings=settings,
        repository=repo,
        queue=queue,
        vector_store=store,
    )

    async def _on_terminal(msg: RagIngestQueueMessage) -> None:
        if msg.action == "reindex":
            await reindex_service.advance_active_blue_green_runs(request_id=msg.request_id)

    processor = IndexingJobProcessor(
        settings=settings,
        repository=repo,
        queue=queue,
        handler=executor,
        on_job_terminal=_on_terminal,
    )

    log_lines: list[str] = []

    class _Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            log_lines.append(self.format(record))

    capture = _Capture()
    capture.setFormatter(JsonLogFormatter())
    target_logger = logging.getLogger("orvia_rag.indexing.reindex")
    target_logger.addHandler(capture)
    target_logger.setLevel(logging.INFO)

    async def _live_query_via_alias(dim: int, school: str) -> int:
        res = await store.client.query_points(
            collection_name="orvia_chunks_live",
            query=[0.5] * dim,
            using="dense",
            query_filter=build_access_qdrant_filter(
                access_filter=AccessFilter(
                    user_id=str(uuid4()).lower(),
                    school_ids=[school],
                    role_names=["student"],
                )
            ),
            limit=20,
        )
        return len(res.points)

    async def scenario() -> None:
        try:
            # 1. Seed initial 8-d live index into orvia_chunks_v1 and bind alias.
            trigger = IndexingTriggerService(settings=settings, repository=repo, queue=queue)
            for doc, ver, sch, spc, key, csum, lang in (
                (doc_1, ver_1, school_1, space_1, key_1, checksum_1, "en"),
                (doc_2, ver_2, school_2, space_2, key_2, checksum_2, "fr"),
            ):
                await trigger.submit(
                    RagIngestRequest(
                        idempotency_key=f"seed-{ver}",
                        action="index",
                        school_id=sch,
                        space_id=spc,
                        document_id=doc,
                        version_id=ver,
                        version_no=1,
                        storage_key=key,
                        mime_type="application/pdf",
                        checksum=csum,
                        language_hint=lang,  # type: ignore[arg-type]
                        access_rules=[AccessRuleSnapshot(type="school", target_id=sch)],
                    )
                )
            await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)
            await store.switch_alias("orvia_chunks_live", "orvia_chunks_v1")

            live_before = await _live_query_via_alias(8, school_1)
            assert live_before > 0

            # 2. Start full blue/green rebuild with new 16-d model + smaller 128-token chunks!
            with TestClient(app) as client:
                with bind_request_id("req-bg-238"):
                    res = client.post(
                        "/internal/v1/reindex/collection",
                        json={
                            "contractVersion": SUPPORTED_CONTRACT_VERSION,
                            "idempotencyKey": "bg-rebuild-16d",
                            "requestedByUserId": str(uuid4()),
                            "requestedByRole": "PLATFORM_ADMIN",
                            "embeddingModel": "fake-emb-v2",
                            "embeddingDimension": 16,
                            "chunkSizeTokens": 128,
                            "chunkOverlapTokens": 24,
                            "autoCutover": True,
                            "deleteOldCollection": True,
                            "items": [
                                {
                                    "documentId": doc_1,
                                    "versionId": ver_1,
                                    "versionNo": 1,
                                    "schoolId": school_1,
                                    "spaceId": space_1,
                                    "storageKey": key_1,
                                    "mimeType": "application/pdf",
                                    "checksum": checksum_1,
                                    "languageHint": "en",
                                    "accessRules": [{"type": "school", "targetId": school_1}],
                                },
                                {
                                    "documentId": doc_2,
                                    "versionId": ver_2,
                                    "versionNo": 1,
                                    "schoolId": school_2,
                                    "spaceId": space_2,
                                    "storageKey": key_2,
                                    "mimeType": "application/pdf",
                                    "checksum": checksum_2,
                                    "languageHint": "fr",
                                    "accessRules": [{"type": "school", "targetId": school_2}],
                                },
                            ],
                        },
                        headers={**_AUTH_HEADERS, "X-Request-Id": "req-bg-238"},
                    )
                assert res.status_code == 202
                accepted = res.json()
                reindex_id = accepted["reindexId"]
                target_col = accepted["targetCollectionName"]
                assert target_col != "orvia_chunks_v1"

                # Process ONLY 1st job in the background -> rebuild is 50% complete!
                assert await processor.process_one_cycle() == 1
                await processor.drain_active_jobs()

                mid_status = client.get(
                    f"/internal/v1/reindex/{reindex_id}",
                    headers=_AUTH_HEADERS,
                ).json()
                assert mid_status["status"] == "running"
                assert mid_status["progressPercent"] == 50.0
                assert mid_status["cutoverCompleted"] is False
                assert mid_status["activeCollectionName"] == "orvia_chunks_v1"

                # Live queries via 'orvia_chunks_live' MUST still hit old 8-d collection seamlessly!
                assert await store.resolve_collection_or_alias("orvia_chunks_live") == (
                    "orvia_chunks_v1"
                )
                assert await _live_query_via_alias(8, school_1) == live_before
                assert await _live_query_via_alias(8, school_2) > 0

                # Finish 2nd job -> worker auto-triggers cutover & drops obsolete collection!
                await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)

                final_status = client.get(
                    f"/internal/v1/reindex/{reindex_id}",
                    headers=_AUTH_HEADERS,
                ).json()
                assert final_status["status"] == "completed"
                assert final_status["progressPercent"] == 100.0
                assert final_status["cutoverCompleted"] is True
                assert final_status["oldCollectionDeleted"] is True
                assert final_status["activeCollectionName"] == target_col

            # Verify live alias now resolves to new 16-d shadow collection & old collection gone!
            assert await store.resolve_collection_or_alias("orvia_chunks_live") == target_col
            assert await store.collection_exists("orvia_chunks_v1") is False
            assert await _live_query_via_alias(16, school_1) > 0
            assert await _live_query_via_alias(16, school_2) > 0
        finally:
            target_logger.removeHandler(capture)
            await close_routers()
            await store.aclose()

    try:
        asyncio.run(scenario())
        assert "req-bg-238" in "\n".join(log_lines)
        assert "reindex_cutover" in "\n".join(log_lines)
    finally:
        engine.dispose()


def test_failed_blue_green_rebuild_keeps_old_collection_live_and_supports_cancel(
    tmp_path: Path,
) -> None:
    pdf_en = CORPUS_DOCS_DIR / "doc_en_academic_handbook.pdf"
    assert pdf_en.exists()

    school_id = str(uuid4()).lower()
    space_id = str(uuid4()).lower()
    doc_id, ver_id = str(uuid4()).lower(), str(uuid4()).lower()
    rel_key = f"schools/{school_id}/spaces/{space_id}/{doc_id}/v1.pdf"
    storage_root = tmp_path / "storage"
    (storage_root / rel_key).parent.mkdir(parents=True, exist_ok=True)
    (storage_root / rel_key).write_bytes(pdf_en.read_bytes())
    checksum = hashlib.sha256(pdf_en.read_bytes()).hexdigest()

    store = QdrantVectorStore.in_memory()
    engine, repo, queue, settings, app = _setup_repo_and_app(
        tmp_path, storage_root=storage_root, vector_store=store, emb_dim=8
    )
    executor, close_routers = _build_pipeline_components(
        settings=settings,
        repo=repo,
        store=store,
        storage_root=storage_root,
        tmp_path=tmp_path,
        model_dims={"fake-emb-v1": 8},
    )
    processor = IndexingJobProcessor(
        settings=settings,
        repository=repo,
        queue=queue,
        handler=executor,
    )

    async def scenario() -> None:
        try:
            # Seed live collection 'orvia_chunks_v1'
            trigger = IndexingTriggerService(settings=settings, repository=repo, queue=queue)
            await trigger.submit(
                RagIngestRequest(
                    idempotency_key=f"seed-fail-guard-{ver_id}",
                    action="index",
                    school_id=school_id,
                    space_id=space_id,
                    document_id=doc_id,
                    version_id=ver_id,
                    version_no=1,
                    storage_key=rel_key,
                    mime_type="application/pdf",
                    checksum=checksum,
                    access_rules=[AccessRuleSnapshot(type="school", target_id=school_id)],
                )
            )
            await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)
            await store.switch_alias("orvia_chunks_live", "orvia_chunks_v1")

            with TestClient(app) as client:
                # Start rebuild referencing a missing storageKey so the job fails permanently (DLQ).
                res = client.post(
                    "/internal/v1/reindex/collection",
                    json={
                        "contractVersion": SUPPORTED_CONTRACT_VERSION,
                        "idempotencyKey": "bg-will-fail",
                        "requestedByUserId": str(uuid4()),
                        "requestedByRole": "PLATFORM_ADMIN",
                        "autoCutover": True,
                        "deleteOldCollection": True,
                        "items": [
                            {
                                "documentId": doc_id,
                                "versionId": ver_id,
                                "versionNo": 1,
                                "schoolId": school_id,
                                "spaceId": space_id,
                                "storageKey": "missing/file.pdf",
                                "mimeType": "application/pdf",
                                "checksum": checksum,
                                "accessRules": [{"type": "school", "targetId": school_id}],
                            }
                        ],
                    },
                    headers=_AUTH_HEADERS,
                )
                assert res.status_code == 202
                reindex_id = res.json()["reindexId"]
                target_col = res.json()["targetCollectionName"]

                await processor.run_until_stopped(asyncio.Event(), max_empty_polls=2)

                status_body = client.get(
                    f"/internal/v1/reindex/{reindex_id}",
                    headers=_AUTH_HEADERS,
                ).json()
                assert status_body["status"] == "failed"
                assert status_body["cutoverCompleted"] is False
                assert status_body["oldCollectionDeleted"] is False
                assert status_body["activeCollectionName"] == "orvia_chunks_v1"
                assert await store.resolve_collection_or_alias("orvia_chunks_live") == (
                    "orvia_chunks_v1"
                )
                assert await store.count_points("orvia_chunks_v1", document_id=doc_id) > 0

                # Cutover on failed run must be refused with 409.
                cut_resp = client.post(
                    f"/internal/v1/reindex/{reindex_id}/cutover",
                    headers=_AUTH_HEADERS,
                )
                assert cut_resp.status_code == 409

                # Also verify explicit cancel of an unstarted blue/green run cleans up shadow col.
                res2 = client.post(
                    "/internal/v1/reindex/collection",
                    json={
                        "contractVersion": SUPPORTED_CONTRACT_VERSION,
                        "idempotencyKey": "bg-will-cancel",
                        "requestedByUserId": str(uuid4()),
                        "requestedByRole": "PLATFORM_ADMIN",
                        "items": [
                            {
                                "documentId": doc_id,
                                "versionId": ver_id,
                                "versionNo": 1,
                                "schoolId": school_id,
                                "spaceId": space_id,
                                "storageKey": rel_key,
                                "mimeType": "application/pdf",
                                "checksum": checksum,
                                "accessRules": [{"type": "school", "targetId": school_id}],
                            }
                        ],
                    },
                    headers=_AUTH_HEADERS,
                )
                assert res2.status_code == 202
                cancel_id = res2.json()["reindexId"]
                cancel_shadow = res2.json()["targetCollectionName"]
                assert await store.collection_exists(cancel_shadow) is True

                cancel_resp = client.post(
                    f"/internal/v1/reindex/{cancel_id}/cancel",
                    headers=_AUTH_HEADERS,
                )
                assert cancel_resp.status_code == 200
                assert cancel_resp.json()["status"] == "canceled"
                assert await store.collection_exists(cancel_shadow) is False
                # Original collection still active & intact!
                assert await store.collection_exists(target_col) is True
                assert await store.collection_exists("orvia_chunks_v1") is True
        finally:
            await close_routers()
            await store.aclose()

    try:
        asyncio.run(scenario())
    finally:
        engine.dispose()
