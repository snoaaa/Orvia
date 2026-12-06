"""Internal contract discovery, schema export, and strict validation endpoints (#215)."""

from typing import Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    SUPPORTED_CONTRACT_VERSIONS,
    ContractBaseModel,
    ContractErrorCode,
    RagAnswerResponse,
    RagIngestRequest,
    RagQueryRequest,
    RagVersionStatusCallback,
    TrimmedNonEmptyStr,
)
from orvia_rag.contracts.schema_export import CONTRACT_MODELS, build_contract_json_schema_bundle
from orvia_rag.core import validate_contract_version_header
from orvia_rag.support.observability import get_logger, get_request_id, log_stage

_logger = get_logger("orvia_rag.contracts")

router = APIRouter(
    prefix="/contracts",
    tags=["internal-contracts"],
    dependencies=[Depends(validate_contract_version_header)],
)


class ContractMetadataResponse(ContractBaseModel):
    """Discovery payload listing supported contract versions, error codes, and models."""

    contract_version: str = SUPPORTED_CONTRACT_VERSION
    supported_versions: list[str]
    request_id: TrimmedNonEmptyStr | None = None
    error_codes: list[str]
    models: list[str]


@router.get(
    "",
    response_model=ContractMetadataResponse,
    response_model_by_alias=True,
    summary="List supported internal contract versions and schemas",
)
async def get_contract_metadata(request: Request) -> ContractMetadataResponse:
    del request
    return ContractMetadataResponse(
        contract_version=SUPPORTED_CONTRACT_VERSION,
        supported_versions=sorted(SUPPORTED_CONTRACT_VERSIONS),
        request_id=get_request_id(),
        error_codes=[code.value for code in ContractErrorCode],
        models=[model.__name__ for model in CONTRACT_MODELS],
    )


@router.get(
    "/schema",
    summary="Serve Draft 2020-12 JSON Schema bundle for internal RAG contracts",
)
async def get_contract_json_schema() -> JSONResponse:
    bundle: dict[str, Any] = build_contract_json_schema_bundle()
    return JSONResponse(content=bundle)


@router.post(
    "/validate/query",
    response_model=RagQueryRequest,
    response_model_by_alias=True,
    summary="Validate and normalize an internal RagQueryRequest payload",
)
async def validate_query_contract(payload: RagQueryRequest) -> RagQueryRequest:
    with log_stage(
        _logger,
        "contract_validate_query",
        extra={
            "conversation_id": payload.conversation_id,
            "message_id": payload.message_id,
            "question": payload.question,
            "space_count": len(payload.space_ids),
            "contract_version": payload.contract_version,
        },
    ):
        return payload


@router.post(
    "/validate/answer",
    response_model=RagAnswerResponse,
    response_model_by_alias=True,
    summary="Validate and normalize an internal RagAnswerResponse payload",
)
async def validate_answer_contract(payload: RagAnswerResponse) -> RagAnswerResponse:
    with log_stage(
        _logger,
        "contract_validate_answer",
        extra={
            "conversation_id": payload.conversation_id,
            "message_id": payload.id,
            "content": payload.content,
            "citation_count": len(payload.citations),
            "contract_version": payload.contract_version,
        },
    ):
        return payload


@router.post(
    "/validate/ingest",
    response_model=RagIngestRequest,
    response_model_by_alias=True,
    summary="Validate and normalize an internal RagIngestRequest payload",
)
async def validate_ingest_contract(payload: RagIngestRequest) -> RagIngestRequest:
    with log_stage(
        _logger,
        "contract_validate_ingest",
        extra={
            "document_id": payload.document_id,
            "version_id": payload.version_id,
            "contract_version": payload.contract_version,
        },
    ):
        return payload


@router.post(
    "/validate/version-status",
    response_model=RagVersionStatusCallback,
    response_model_by_alias=True,
    summary="Validate and normalize a RagVersionStatusCallback payload",
)
async def validate_version_status_contract(
    payload: RagVersionStatusCallback,
) -> RagVersionStatusCallback:
    with log_stage(
        _logger,
        "contract_validate_status",
        extra={
            "job_id": payload.job_id,
            "document_id": payload.document_id,
            "version_id": payload.version_id,
            "contract_version": payload.contract_version,
        },
    ):
        return payload
