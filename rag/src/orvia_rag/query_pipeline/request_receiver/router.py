"""Request Receiver routes under /internal/v1 (liveness and store readiness)."""

from typing import cast

from fastapi import APIRouter, Request, status
from fastapi.responses import JSONResponse

from orvia_rag.contracts import HealthResponse, ReadinessResponse
from orvia_rag.core.config import RagSettings
from orvia_rag.stores import ReadinessRegistry
from orvia_rag.support.observability import get_request_id

router = APIRouter(tags=["internal-health"])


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
