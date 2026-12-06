"""Contract error codes and typed HTTP error response envelope."""

from enum import StrEnum

from fastapi import status
from pydantic import Field

from orvia_rag.contracts.base import (
    SUPPORTED_CONTRACT_VERSION,
    ContractBaseModel,
    ContractVersionStr,
    TrimmedNonEmptyStr,
)


class ContractErrorCode(StrEnum):
    """Canonical error codes shared across the NestJS backend and the RAG service."""

    CONTRACT_UNSUPPORTED_VERSION = "CONTRACT_UNSUPPORTED_VERSION"
    CONTRACT_VALIDATION_ERROR = "CONTRACT_VALIDATION_ERROR"
    RAG_ACCESS_FILTER_REQUIRED = "RAG_ACCESS_FILTER_REQUIRED"
    RAG_UNAUTHORIZED = "RAG_UNAUTHORIZED"
    RAG_FORBIDDEN = "RAG_FORBIDDEN"
    RAG_SPACE_NOT_FOUND = "RAG_SPACE_NOT_FOUND"
    RAG_DOCUMENT_NOT_FOUND = "RAG_DOCUMENT_NOT_FOUND"
    RAG_BUDGET_EXCEEDED = "RAG_BUDGET_EXCEEDED"
    RAG_MODEL_UNAVAILABLE = "RAG_MODEL_UNAVAILABLE"
    RAG_TIMEOUT = "RAG_TIMEOUT"
    RAG_STORE_UNAVAILABLE = "RAG_STORE_UNAVAILABLE"
    RAG_INTERNAL_ERROR = "RAG_INTERNAL_ERROR"


ERROR_HTTP_STATUS: dict[ContractErrorCode, int] = {
    ContractErrorCode.CONTRACT_UNSUPPORTED_VERSION: status.HTTP_400_BAD_REQUEST,
    ContractErrorCode.CONTRACT_VALIDATION_ERROR: status.HTTP_400_BAD_REQUEST,
    ContractErrorCode.RAG_ACCESS_FILTER_REQUIRED: status.HTTP_400_BAD_REQUEST,
    ContractErrorCode.RAG_UNAUTHORIZED: status.HTTP_401_UNAUTHORIZED,
    ContractErrorCode.RAG_FORBIDDEN: status.HTTP_403_FORBIDDEN,
    ContractErrorCode.RAG_SPACE_NOT_FOUND: status.HTTP_404_NOT_FOUND,
    ContractErrorCode.RAG_DOCUMENT_NOT_FOUND: status.HTTP_404_NOT_FOUND,
    ContractErrorCode.RAG_BUDGET_EXCEEDED: status.HTTP_429_TOO_MANY_REQUESTS,
    ContractErrorCode.RAG_MODEL_UNAVAILABLE: status.HTTP_503_SERVICE_UNAVAILABLE,
    ContractErrorCode.RAG_TIMEOUT: status.HTTP_504_GATEWAY_TIMEOUT,
    ContractErrorCode.RAG_STORE_UNAVAILABLE: status.HTTP_503_SERVICE_UNAVAILABLE,
    ContractErrorCode.RAG_INTERNAL_ERROR: status.HTTP_500_INTERNAL_SERVER_ERROR,
}

RETRYABLE_ERROR_CODES: frozenset[ContractErrorCode] = frozenset(
    {
        ContractErrorCode.RAG_BUDGET_EXCEEDED,
        ContractErrorCode.RAG_MODEL_UNAVAILABLE,
        ContractErrorCode.RAG_TIMEOUT,
        ContractErrorCode.RAG_STORE_UNAVAILABLE,
        ContractErrorCode.RAG_INTERNAL_ERROR,
    }
)


class ContractErrorDetail(ContractBaseModel):
    """Per-field or per-constraint diagnostic item in a contract error response."""

    field: str | None = None
    code: str
    reason: str


class ContractErrorResponse(ContractBaseModel):
    """Typed error envelope returned on contract rejection or internal RAG failures."""

    contract_version: ContractVersionStr = Field(default=SUPPORTED_CONTRACT_VERSION)
    error_code: ContractErrorCode
    message: TrimmedNonEmptyStr
    request_id: TrimmedNonEmptyStr | None = Field(default=None, max_length=128)
    retryable: bool = False
    details: list[ContractErrorDetail] = Field(default_factory=list)


class ContractError(Exception):
    """Domain exception serialized into a ContractErrorResponse by FastAPI handlers."""

    def __init__(
        self,
        error_code: ContractErrorCode,
        message: str,
        *,
        details: list[ContractErrorDetail] | None = None,
        http_status: int | None = None,
        retryable: bool | None = None,
    ) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message
        self.details = details or []
        self.http_status = (
            http_status
            if http_status is not None
            else ERROR_HTTP_STATUS.get(error_code, status.HTTP_500_INTERNAL_SERVER_ERROR)
        )
        self.retryable = (
            retryable if retryable is not None else (error_code in RETRYABLE_ERROR_CODES)
        )
