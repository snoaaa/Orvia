"""Internal HTTP routes for receiving and inspecting document indexing jobs (#225)."""

from __future__ import annotations

from typing import cast

from fastapi import APIRouter, Depends, Request, status

from orvia_rag.contracts import (
    ContractError,
    ContractErrorCode,
    RagIngestAcceptedResponse,
    RagIngestRequest,
)
from orvia_rag.core.exception_handlers import validate_contract_version_header
from orvia_rag.indexing_pipeline.trigger.service import (
    IndexingTriggerService,
    IngestionJobStatus,
)
from orvia_rag.support.observability import get_request_id

router = APIRouter(
    prefix="/ingest",
    tags=["internal-ingestion"],
    dependencies=[Depends(validate_contract_version_header)],
)


def _get_trigger_service(request: Request) -> IndexingTriggerService:
    service = cast(
        IndexingTriggerService | None,
        getattr(request.app.state, "ingestion_trigger", None),
    )
    if service is None:
        raise ContractError(
            ContractErrorCode.RAG_STORE_UNAVAILABLE,
            "Ingestion relational store is not configured.",
            retryable=True,
        )
    return service


@router.post(
    "",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RagIngestAcceptedResponse,
    response_model_by_alias=True,
    summary="Receive an internal document indexing request and create an idempotent job",
)
async def submit_indexing_request(
    payload: RagIngestRequest,
    request: Request,
) -> RagIngestAcceptedResponse:
    """Validate RagIngestRequest, create/reuse DB job, enqueue once, and return 202 Accepted."""
    trigger = _get_trigger_service(request)
    return await trigger.submit(payload, request_id=get_request_id())


@router.get(
    "/jobs/{job_id}",
    response_model=IngestionJobStatus,
    response_model_by_alias=True,
    summary="Inspect derived indexing job status by jobId",
)
async def get_indexing_job_status(
    job_id: str,
    request: Request,
) -> IngestionJobStatus:
    """Fetch persisted job metadata for an accepted indexing request."""
    trigger = _get_trigger_service(request)
    return await trigger.get_job_status(job_id, request_id=get_request_id())
