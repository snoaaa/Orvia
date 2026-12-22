"""FastAPI application factory for the internal Orvia RAG service."""

from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Any

import httpx
from fastapi import FastAPI
from fastapi.openapi.utils import get_openapi

from orvia_rag.core import (
    RagSettings,
    RequestIdMiddleware,
    ServiceAuthMiddleware,
    get_settings,
    register_exception_handlers,
)
from orvia_rag.indexing_pipeline.reindex import (
    CollectionReindexService,
)
from orvia_rag.indexing_pipeline.reindex import (
    router as reindex_router,
)
from orvia_rag.indexing_pipeline.trigger import (
    IndexingTriggerService,
    IngestionQueue,
    RedisIngestionQueue,
)
from orvia_rag.indexing_pipeline.trigger import router as ingestion_trigger_router
from orvia_rag.model_providers import build_model_router
from orvia_rag.query_pipeline.query_embedding import QueryEmbeddingService
from orvia_rag.query_pipeline.query_preprocessor import (
    FollowUpQueryRewriter,
    QueryExpander,
    QuestionDecomposer,
)
from orvia_rag.query_pipeline.request_receiver import (
    QueryPipelineRunner,
    QueryRequestReceiver,
    contracts_router,
)
from orvia_rag.query_pipeline.request_receiver import (
    router as request_receiver_router,
)
from orvia_rag.query_pipeline.reranking import CrossEncoderRerankerService
from orvia_rag.query_pipeline.retrieval import CorpusSearchService
from orvia_rag.query_pipeline.runner import RagQueryPipelineRunner
from orvia_rag.stores import (
    ClamAvProbe,
    ObjectStorageProbe,
    ReadinessRegistry,
    RelationalStoreProbe,
    RelationalStoreRepository,
    StoreProbe,
    VectorStoreProbe,
)

if TYPE_CHECKING:
    from orvia_rag.stores import QdrantVectorStore
from orvia_rag.stores.relational_store import create_rag_engine, create_session_factory
from orvia_rag.support.cache import (
    AnswerCacheService,
    CacheRegistry,
    CacheStore,
    RedisCacheProbe,
    create_answer_cache_store,
    create_embedding_cache_store,
)
from orvia_rag.support.observability import configure_logging, get_logger

_logger = get_logger("orvia_rag.main")


def build_default_probes(
    settings: RagSettings,
    *,
    http_client: httpx.AsyncClient | None = None,
) -> list[StoreProbe]:
    """Build store readiness probes matching the configured backing stores."""
    storage_creds = settings.resolved_object_storage_credentials()
    probes: list[StoreProbe] = [
        RelationalStoreProbe(
            settings.relational_store_url,
            verify_schema=settings.relational_store_verify_schema,
        ),
        VectorStoreProbe(
            settings.vector_store_url,
            settings.vector_store_health_path,
            http_client=http_client,
        ),
        RedisCacheProbe(settings.redis_url),
        ObjectStorageProbe(
            settings.object_storage_mode,
            endpoint_url=settings.object_storage_url,
            health_path=settings.object_storage_health_path,
            local_root=settings.object_storage_root,
            bucket=settings.object_storage_bucket,
            access_key=storage_creds[0] if storage_creds is not None else None,
            secret_key=storage_creds[1] if storage_creds is not None else None,
            region=settings.object_storage_region,
            require_credentials=settings.object_storage_require_credentials,
            http_client=http_client,
        ),
    ]
    if settings.clamav_enabled:
        probes.append(ClamAvProbe(settings.clamav_host, settings.clamav_port))
    return probes


def create_app(
    settings: RagSettings | None = None,
    *,
    probes: Sequence[StoreProbe] | None = None,
    ingestion_repository: RelationalStoreRepository | None = None,
    ingestion_queue: IngestionQueue | None = None,
    reindex_vector_store: QdrantVectorStore | None = None,
    cache_registry: CacheRegistry | None = None,
    embedding_cache_store: CacheStore | None = None,
    query_receiver: QueryRequestReceiver | None = None,
    query_runner: QueryPipelineRunner | None = None,
    search_service: CorpusSearchService | None = None,
) -> FastAPI:
    """Create and configure a FastAPI instance for the internal RAG service."""
    effective_settings = settings or get_settings()
    configure_logging(effective_settings.log_level)

    owned_engine = None
    effective_repo = ingestion_repository
    if effective_repo is None and (effective_settings.relational_store_url or "").strip():
        try:
            owned_engine = create_rag_engine(effective_settings.relational_store_url)
            effective_repo = RelationalStoreRepository(create_session_factory(owned_engine))
        except ValueError:
            owned_engine = None
            effective_repo = None

    owned_queue: RedisIngestionQueue | None = None
    effective_queue: IngestionQueue
    if ingestion_queue is not None:
        effective_queue = ingestion_queue
    else:
        owned_queue = RedisIngestionQueue(
            effective_settings.redis_url,
            queue_key=effective_settings.ingest_queue_key,
            dedup_prefix=effective_settings.ingest_dedup_prefix,
            cancel_prefix=effective_settings.ingest_cancel_prefix,
            dedup_ttl_seconds=effective_settings.ingest_dedup_ttl_seconds,
            timeout_seconds=effective_settings.readiness_timeout_seconds,
        )
        effective_queue = owned_queue

    effective_cache_registry = cache_registry or CacheRegistry()
    effective_cache_registry.metrics_for(effective_settings.cache_embedding_namespace)
    effective_cache_registry.metrics_for(effective_settings.cache_answer_namespace)
    owned_embedding_cache: CacheStore | None = None
    active_embedding_cache = embedding_cache_store
    owned_answer_cache: CacheStore | None = None
    owned_vector_store: QdrantVectorStore | None = None
    effective_vector_store = reindex_vector_store
    if effective_vector_store is None and (effective_settings.vector_store_url or "").strip():
        try:
            from orvia_rag.stores import QdrantVectorStore as _QdrantVectorStore

            owned_vector_store = _QdrantVectorStore.from_settings(effective_settings)
            effective_vector_store = owned_vector_store
        except ValueError:
            owned_vector_store = None
            effective_vector_store = None

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        nonlocal owned_embedding_cache, active_embedding_cache, owned_answer_cache
        http_client = httpx.AsyncClient(timeout=effective_settings.readiness_timeout_seconds)
        if active_embedding_cache is None:
            owned_embedding_cache = create_embedding_cache_store(
                effective_settings,
                cache_registry=effective_cache_registry,
            )
            active_embedding_cache = owned_embedding_cache
        owned_answer_cache = create_answer_cache_store(
            effective_settings,
            cache_registry=effective_cache_registry,
        )
        answer_cache_svc = (
            AnswerCacheService.from_settings(
                effective_settings,
                owned_answer_cache,
                repository=effective_repo,
            )
            if owned_answer_cache is not None
            else None
        )
        app.state.embedding_cache_store = active_embedding_cache
        app.state.answer_cache = answer_cache_svc
        if app.state.reindex_service is not None:
            app.state.reindex_service.set_answer_cache(answer_cache_svc)
        app.state.model_router = build_model_router(
            effective_settings.build_model_suite_config(),
            http_client=http_client,
            default_temperature=effective_settings.generation_temperature,
            default_max_tokens=effective_settings.generation_max_tokens,
            embedding_cache_store=active_embedding_cache,
            embedding_cache_ttl_seconds=effective_settings.cache_embedding_ttl_seconds,
        )
        app.state.query_embedder = QueryEmbeddingService.from_settings(
            effective_settings,
            embedding_client=app.state.model_router.embedding,
        )
        app.state.reranker_service = CrossEncoderRerankerService.from_settings(
            effective_settings,
            reranker_client=app.state.model_router.reranker,
        )
        if search_service is None and effective_vector_store is not None:
            app.state.corpus_search = CorpusSearchService.from_settings(
                effective_settings,
                vector_store=effective_vector_store,
                query_embedder=app.state.query_embedder,
                reranker=app.state.reranker_service,
                query_expander=QueryExpander.from_settings(
                    effective_settings,
                    rewriter_client=app.state.model_router.query_rewriter,
                ),
                repository=effective_repo,
            )
        if query_receiver is None:
            app.state.query_receiver.set_query_rewriter(
                FollowUpQueryRewriter.from_settings(
                    effective_settings,
                    rewriter_client=app.state.model_router.query_rewriter,
                )
            )
            app.state.query_receiver.set_query_expander(
                QueryExpander.from_settings(
                    effective_settings,
                    rewriter_client=app.state.model_router.query_rewriter,
                )
            )
            app.state.query_receiver.set_question_decomposer(
                QuestionDecomposer.from_settings(
                    effective_settings,
                    rewriter_client=app.state.model_router.query_rewriter,
                )
            )
            if query_runner is None and effective_vector_store is not None:
                runner = RagQueryPipelineRunner.from_settings(
                    effective_settings,
                    vector_store=effective_vector_store,
                    model_router=app.state.model_router,
                    query_embedder=app.state.query_embedder,
                    reranker=app.state.reranker_service,
                    answer_cache=answer_cache_svc,
                )
                app.state.query_receiver.set_pipeline_runner(runner)
                app.state.query_receiver.set_stream_runner(runner)
        if probes is None:
            app.state.readiness_registry = ReadinessRegistry(
                build_default_probes(effective_settings, http_client=http_client),
                timeout_seconds=effective_settings.readiness_timeout_seconds,
            )
        _logger.info(
            "RAG service started",
            extra={
                "stage": "startup",
                "result": "ok",
            },
        )
        try:
            yield
        finally:
            await http_client.aclose()
            if owned_answer_cache is not None:
                await owned_answer_cache.aclose()
            if owned_embedding_cache is not None:
                await owned_embedding_cache.aclose()
            if owned_queue is not None:
                await owned_queue.aclose()
            if owned_vector_store is not None:
                await owned_vector_store.aclose()
            if owned_engine is not None:
                owned_engine.dispose()
            _logger.info(
                "RAG service stopped",
                extra={
                    "stage": "shutdown",
                    "result": "ok",
                },
            )

    openapi_url = (
        None
        if effective_settings.app_env == "production"
        else f"{effective_settings.api_prefix}/openapi.json"
    )
    docs_url = (
        None
        if effective_settings.app_env == "production"
        else f"{effective_settings.api_prefix}/docs"
    )

    app = FastAPI(
        title="Orvia Internal RAG Service",
        version=effective_settings.service_version,
        lifespan=lifespan,
        openapi_url=openapi_url,
        docs_url=docs_url,
        redoc_url=None,
    )

    app.state.settings = effective_settings
    app.state.cache_registry = effective_cache_registry
    app.state.embedding_cache_store = active_embedding_cache
    app.state.ingestion_repository = effective_repo
    app.state.ingestion_queue = effective_queue
    app.state.ingestion_trigger = (
        IndexingTriggerService(
            settings=effective_settings,
            repository=effective_repo,
            queue=effective_queue,
        )
        if effective_repo is not None
        else None
    )
    app.state.reindex_vector_store = effective_vector_store
    app.state.query_receiver = query_receiver or QueryRequestReceiver(
        effective_settings,
        repository=effective_repo,
        pipeline_runner=query_runner,
    )
    app.state.corpus_search = search_service
    app.state.reindex_service = (
        CollectionReindexService(
            settings=effective_settings,
            repository=effective_repo,
            queue=effective_queue,
            trigger_service=app.state.ingestion_trigger,
            vector_store=effective_vector_store,
        )
        if effective_repo is not None
        else None
    )
    initial_probes = (
        list(probes) if probes is not None else build_default_probes(effective_settings)
    )
    app.state.readiness_registry = ReadinessRegistry(
        initial_probes,
        timeout_seconds=effective_settings.readiness_timeout_seconds,
    )

    if openapi_url is not None:

        def _custom_openapi() -> dict[str, Any]:
            if app.openapi_schema:
                return app.openapi_schema
            schema = get_openapi(
                title=app.title,
                version=app.version,
                routes=app.routes,
            )
            components = schema.setdefault("components", {})
            security_schemes = components.setdefault("securitySchemes", {})
            security_schemes["ServiceBearerAuth"] = {
                "type": "http",
                "scheme": "bearer",
                "bearerFormat": "Service Token",
                "description": (
                    "Internal backend service token sent via Authorization: Bearer <token> "
                    "or X-Service-Token."
                ),
            }
            schema["security"] = [{"ServiceBearerAuth": []}]
            app.openapi_schema = schema
            return app.openapi_schema

        app.openapi = _custom_openapi  # type: ignore[method-assign]

    register_exception_handlers(app)
    # RequestIdMiddleware must sit outermost so 401 auth refusals always carry X-Request-Id.
    app.add_middleware(ServiceAuthMiddleware)
    app.add_middleware(RequestIdMiddleware)
    app.include_router(request_receiver_router, prefix=effective_settings.api_prefix)
    app.include_router(contracts_router, prefix=effective_settings.api_prefix)
    app.include_router(ingestion_trigger_router, prefix=effective_settings.api_prefix)
    app.include_router(reindex_router, prefix=effective_settings.api_prefix)
    return app


app = create_app()
