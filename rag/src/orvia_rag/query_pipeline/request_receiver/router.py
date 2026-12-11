"""Request Receiver routes under /internal/v1 (liveness, readiness, and query entry)."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

from fastapi import APIRouter, Depends, Request, status
from fastapi.responses import JSONResponse, PlainTextResponse

from orvia_rag.contracts import (
    CacheNamespaceMetricsResponse,
    ContractError,
    ContractErrorCode,
    HealthResponse,
    RagAnswerResponse,
    RagQueryRequest,
    RagSearchRequest,
    RagSearchResponse,
    ReadinessResponse,
    ServiceMetricsResponse,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.core.exception_handlers import validate_contract_version_header
from orvia_rag.query_pipeline.request_receiver.service import QueryRequestReceiver
from orvia_rag.stores import ReadinessRegistry
from orvia_rag.support.cache import CacheRegistry
from orvia_rag.support.observability import get_request_id

if TYPE_CHECKING:
    from orvia_rag.query_pipeline.retrieval.search_service import CorpusSearchService

router = APIRouter(tags=["internal-health"])


def _get_query_receiver(request: Request) -> QueryRequestReceiver:
    receiver = cast(
        QueryRequestReceiver | None,
        getattr(request.app.state, "query_receiver", None),
    )
    if receiver is None:
        raise ContractError(
            ContractErrorCode.RAG_STORE_UNAVAILABLE,
            "Query receiver service is not configured.",
            retryable=True,
        )
    return receiver


def _get_corpus_search(request: Request) -> CorpusSearchService:
    svc = cast(
        "CorpusSearchService | None",
        getattr(request.app.state, "corpus_search", None),
    )
    if svc is None:
        raise ContractError(
            ContractErrorCode.RAG_STORE_UNAVAILABLE,
            "Search retrieval service is not configured.",
            retryable=True,
        )
    return svc


@router.post(
    "/query",
    response_model=RagAnswerResponse,
    response_model_by_alias=True,
    dependencies=[Depends(validate_contract_version_header)],
    tags=["internal-query"],
    summary="Receive an authenticated backend query, enforce ACLs, and resolve collection",
)
async def submit_query(
    payload: RagQueryRequest,
    request: Request,
) -> RagAnswerResponse:
    """Validate RagQueryRequest, enforce non-empty ACL scope, resolve collection, and run query."""
    receiver = _get_query_receiver(request)
    return await receiver.handle_query(payload, request_id=get_request_id())


@router.post(
    "/search",
    response_model=RagSearchResponse,
    response_model_by_alias=True,
    dependencies=[Depends(validate_contract_version_header)],
    tags=["internal-search"],
    summary="Execute ACL-filtered hybrid retrieval and reranking without answer generation",
)
async def submit_search(
    payload: RagSearchRequest,
    request: Request,
) -> RagSearchResponse:
    """Search indexed corpus with mandatory ACLs, fusion, and reranking (#280)."""
    svc = _get_corpus_search(request)
    return await svc.search(payload, request_id=get_request_id())


@router.get("/health", response_model=HealthResponse)
async def health(request: Request) -> HealthResponse:
    """Return service liveness metadata without hitting external stores."""
    settings = cast(RagSettings, request.app.state.settings)
    return HealthResponse(
        service=settings.service_name,
        version=settings.service_version,
        environment=settings.app_env,
        api_prefix=settings.api_prefix,
        contract_version=settings.contract_version,
        request_id=get_request_id(),
    )


@router.get(
    "/ready",
    response_model=ReadinessResponse,
    responses={status.HTTP_503_SERVICE_UNAVAILABLE: {"model": ReadinessResponse}},
)
async def ready(request: Request) -> JSONResponse:
    """Verify every required store and return 503 if any store is unreachable or invalid."""
    settings = cast(RagSettings, request.app.state.settings)
    registry = cast(ReadinessRegistry, request.app.state.readiness_registry)

    is_ready, store_reports = await registry.check_all()
    payload = ReadinessResponse(
        status="ready" if is_ready else "not_ready",
        service=settings.service_name,
        version=settings.service_version,
        request_id=get_request_id(),
        stores=store_reports,
    )
    http_status = status.HTTP_200_OK if is_ready else status.HTTP_503_SERVICE_UNAVAILABLE
    return JSONResponse(status_code=http_status, content=payload.model_dump(mode="json"))


@router.get("/metrics", response_model=ServiceMetricsResponse)
async def service_metrics(request: Request) -> ServiceMetricsResponse:
    """Expose cache hit rates and internal cache counters (#261)."""
    settings = cast(RagSettings, request.app.state.settings)
    cache_registry = cast(CacheRegistry, request.app.state.cache_registry)
    snapshots = cache_registry.snapshots()
    return ServiceMetricsResponse(
        service=settings.service_name,
        version=settings.service_version,
        environment=settings.app_env,
        contract_version=settings.contract_version,
        request_id=get_request_id(),
        cache_enabled=settings.cache_enabled,
        caches={
            ns: CacheNamespaceMetricsResponse(
                namespace=snap.namespace,
                hits=snap.hits,
                misses=snap.misses,
                requests=snap.requests,
                hit_rate=snap.hit_rate,
                writes=snap.writes,
                errors=snap.errors,
                evictions=snap.evictions,
            )
            for ns, snap in snapshots.items()
        },
    )


@router.get("/metrics/prometheus", response_class=PlainTextResponse)
async def prometheus_metrics(request: Request) -> PlainTextResponse:
    """Expose cache counters and hit-rate gauges in Prometheus text format (#261)."""
    cache_registry = cast(CacheRegistry, request.app.state.cache_registry)
    return PlainTextResponse(
        content=cache_registry.render_prometheus(),
        media_type="text/plain; version=0.0.4; charset=utf-8",
    )
