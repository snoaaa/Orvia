"""Internal HTTP routes for admin-triggered version, space & collection reindexing (#238)."""

from __future__ import annotations

from typing import cast

from fastapi import APIRouter, Depends, Request, status

from orvia_rag.contracts import (
    ContractError,
    ContractErrorCode,
    RagReindexAcceptedResponse,
    RagReindexRequest,
    RagReindexStatusResponse,
)
from orvia_rag.core.exception_handlers import validate_contract_version_header
from orvia_rag.indexing_pipeline.reindex.service import CollectionReindexService
from orvia_rag.support.observability import get_request_id

router = APIRouter(
    prefix="/reindex",
    tags=["internal-reindex"],
    dependencies=[Depends(validate_contract_version_header)],
)


def _get_reindex_service(request: Request) -> CollectionReindexService:
    service = cast(
        CollectionReindexService | None,
        getattr(request.app.state, "reindex_service", None),
    )
    if service is None:
        raise ContractError(
            ContractErrorCode.RAG_STORE_UNAVAILABLE,
            "Reindex orchestration service is not configured.",
            retryable=True,
        )
    return service


@router.post(
    "/version",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RagReindexAcceptedResponse,
    response_model_by_alias=True,
    summary="Reindex a single document version on demand (admin only)",
)
async def reindex_version(
    payload: RagReindexRequest,
    request: Request,
) -> RagReindexAcceptedResponse:
    """Validate admin authority and queue in-place zero-downtime replacement of one version."""
    scoped = payload.model_copy(update={"scope": "version"})
    return await _get_reindex_service(request).start_reindex(scoped, request_id=get_request_id())


@router.post(
    "/space",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RagReindexAcceptedResponse,
    response_model_by_alias=True,
    summary="Reindex all active documents in a space on demand (admin only)",
)
async def reindex_space(
    payload: RagReindexRequest,
    request: Request,
) -> RagReindexAcceptedResponse:
    """Validate admin authority and queue reindex jobs for a target document space."""
    scoped = payload.model_copy(update={"scope": "space"})
    return await _get_reindex_service(request).start_reindex(scoped, request_id=get_request_id())


@router.post(
    "/collection",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RagReindexAcceptedResponse,
    response_model_by_alias=True,
    summary="Reindex a school or rebuild the full Qdrant collection in background (admin only)",
)
async def reindex_collection(
    payload: RagReindexRequest,
    request: Request,
) -> RagReindexAcceptedResponse:
    """Trigger school-scoped reindex (SCHOOL_ADMIN) or full blue/green rebuild (PLATFORM_ADMIN)."""
    scoped = payload.model_copy(update={"scope": "collection"})
    return await _get_reindex_service(request).start_reindex(scoped, request_id=get_request_id())


@router.get(
    "/{reindex_id}",
    response_model=RagReindexStatusResponse,
    response_model_by_alias=True,
    summary="Inspect progress and cutover state of an admin reindex run",
)
async def get_reindex_status(
    reindex_id: str,
    request: Request,
) -> RagReindexStatusResponse:
    """Return live progress counts and cutover metadata, finalizing completed runs automatically."""
    return await _get_reindex_service(request).get_status(reindex_id, request_id=get_request_id())


@router.post(
    "/{reindex_id}/cutover",
    response_model=RagReindexStatusResponse,
    response_model_by_alias=True,
    summary="Atomically cut over live retrieval to a finished shadow collection build",
)
async def cutover_reindex(
    reindex_id: str,
    request: Request,
) -> RagReindexStatusResponse:
    """Switch Qdrant alias + active config and remove the old physical collection safely."""
    return await _get_reindex_service(request).cutover(reindex_id, request_id=get_request_id())


@router.post(
    "/{reindex_id}/cancel",
    response_model=RagReindexStatusResponse,
    response_model_by_alias=True,
    summary="Cancel an active reindex run and drop any incomplete shadow collection",
)
async def cancel_reindex(
    reindex_id: str,
    request: Request,
) -> RagReindexStatusResponse:
    """Abort an in-progress reindex batch without disrupting live search queries."""
    return await _get_reindex_service(request).cancel(reindex_id, request_id=get_request_id())
