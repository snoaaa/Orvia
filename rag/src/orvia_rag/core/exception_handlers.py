"""FastAPI exception handlers & header guards returning ContractErrorResponse (#215)."""

from collections.abc import Sequence
from typing import Any

from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    SUPPORTED_CONTRACT_VERSIONS,
    ContractError,
    ContractErrorCode,
    ContractErrorDetail,
    ContractErrorResponse,
)
from orvia_rag.core.middleware import REQUEST_ID_HEADER
from orvia_rag.model_providers.contract_errors import map_model_error_to_contract_error
from orvia_rag.model_providers.types import ModelProviderError
from orvia_rag.support.observability import (
    get_logger,
    get_request_id,
    redact_credentials,
    sanitize_request_id,
)

CONTRACT_VERSION_HEADER = "X-Orvia-Contract-Version"

_logger = get_logger("orvia_rag.contracts")
_PREFIX_LOCATIONS = frozenset({"body", "query", "path", "header", "cookie"})


def _resolve_request_id(request: Request) -> str:
    return get_request_id() or sanitize_request_id(request.headers.get(REQUEST_ID_HEADER))


def _format_error_field(loc: Sequence[object]) -> str | None:
    parts = [part for idx, part in enumerate(loc) if not (idx == 0 and part in _PREFIX_LOCATIONS)]
    if not parts and loc:
        parts = list(loc)
    formatted = ""
    for part in parts:
        if isinstance(part, int):
            formatted = f"{formatted}[{part}]" if formatted else f"[{part}]"
        else:
            token = str(part)
            formatted = f"{formatted}.{token}" if formatted else token
    return formatted or None


def _clean_error_message(message: str) -> str:
    cleaned = message
    for prefix in ("Value error, ", "unsupported_contract_version: "):
        if cleaned.startswith(prefix):
            cleaned = cleaned[len(prefix) :]
    return redact_credentials(cleaned)


def _error_response(
    *,
    request_id: str,
    error_code: ContractErrorCode,
    http_status: int,
    message: str,
    retryable: bool,
    details: list[ContractErrorDetail] | None = None,
) -> JSONResponse:
    envelope = ContractErrorResponse(
        contract_version=SUPPORTED_CONTRACT_VERSION,
        error_code=error_code,
        message=redact_credentials(message),
        request_id=request_id,
        retryable=retryable,
        details=details or [],
    )
    return JSONResponse(
        status_code=http_status,
        content=envelope.model_dump(mode="json", by_alias=True),
        headers={REQUEST_ID_HEADER: request_id},
    )


def validate_contract_version_header(request: Request) -> None:
    """Reject requests carrying an unknown X-Orvia-Contract-Version header."""
    raw_version = request.headers.get(CONTRACT_VERSION_HEADER)
    if raw_version is None:
        return
    cleaned = raw_version.strip()
    if cleaned not in SUPPORTED_CONTRACT_VERSIONS:
        supported = ", ".join(sorted(SUPPORTED_CONTRACT_VERSIONS))
        raise ContractError(
            ContractErrorCode.CONTRACT_UNSUPPORTED_VERSION,
            (f"Unsupported {CONTRACT_VERSION_HEADER} header '{cleaned}' (supported: {supported})."),
            details=[
                ContractErrorDetail(
                    field=CONTRACT_VERSION_HEADER,
                    code="unsupported_contract_version",
                    reason=f"Expected contract version {supported}",
                )
            ],
        )


def _classify_validation_errors(
    errors: Sequence[Any],
) -> tuple[ContractErrorCode, str, list[ContractErrorDetail]]:
    details: list[ContractErrorDetail] = []
    has_version_error = False
    only_missing_access_filter = bool(errors)

    for err in errors:
        if not isinstance(err, dict):
            continue
        loc = err.get("loc", ())
        loc_seq = loc if isinstance(loc, (list, tuple)) else ()
        field = _format_error_field(loc_seq)
        err_type = str(err.get("type", "validation_error"))
        raw_msg = str(err.get("msg", "Invalid contract field"))

        leaf = str(loc_seq[-1]) if loc_seq else ""
        if leaf in {"contractVersion", "contract_version"} or (
            "unsupported_contract_version:" in raw_msg
        ):
            has_version_error = True

        if not (
            field == "accessFilter"
            and err_type in {"missing", "model_type", "model_attributes_type"}
        ):
            only_missing_access_filter = False

        details.append(
            ContractErrorDetail(
                field=field,
                code=err_type,
                reason=_clean_error_message(raw_msg),
            )
        )

    if has_version_error:
        supported = ", ".join(sorted(SUPPORTED_CONTRACT_VERSIONS))
        return (
            ContractErrorCode.CONTRACT_UNSUPPORTED_VERSION,
            f"Unsupported contractVersion (supported: {supported}).",
            details,
        )

    if only_missing_access_filter:
        return (
            ContractErrorCode.RAG_ACCESS_FILTER_REQUIRED,
            "accessFilter is required for internal RAG queries.",
            details,
        )

    return (
        ContractErrorCode.CONTRACT_VALIDATION_ERROR,
        "Request payload violates the Orvia internal RAG contract.",
        details,
    )


def register_exception_handlers(app: FastAPI) -> None:
    """Register canonical ContractErrorResponse handlers for FastAPI/Starlette errors."""

    @app.exception_handler(ContractError)
    async def handle_contract_error(request: Request, exc: ContractError) -> JSONResponse:
        request_id = _resolve_request_id(request)
        _logger.warning(
            "Contract request rejected",
            extra={
                "request_id": request_id,
                "stage": "contract_validation",
                "method": request.method,
                "path": request.url.path,
                "status_code": exc.http_status,
                "error_code": exc.error_code.value,
                "contract_version": SUPPORTED_CONTRACT_VERSION,
                "error_count": len(exc.details),
                "result": "rejected",
            },
        )
        return _error_response(
            request_id=request_id,
            error_code=exc.error_code,
            http_status=exc.http_status,
            message=exc.message,
            retryable=exc.retryable,
            details=exc.details,
        )

    @app.exception_handler(RequestValidationError)
    async def handle_request_validation_error(
        request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        request_id = _resolve_request_id(request)
        error_code, summary, details = _classify_validation_errors(exc.errors())
        _logger.warning(
            "Contract payload validation failed",
            extra={
                "request_id": request_id,
                "stage": "contract_validation",
                "method": request.method,
                "path": request.url.path,
                "status_code": status.HTTP_400_BAD_REQUEST,
                "error_code": error_code.value,
                "contract_version": SUPPORTED_CONTRACT_VERSION,
                "error_count": len(details),
                "result": "rejected",
            },
        )
        return _error_response(
            request_id=request_id,
            error_code=error_code,
            http_status=status.HTTP_400_BAD_REQUEST,
            message=summary,
            retryable=False,
            details=details,
        )

    @app.exception_handler(StarletteHTTPException)
    async def handle_http_exception(
        request: Request,
        exc: StarletteHTTPException,
    ) -> JSONResponse:
        request_id = _resolve_request_id(request)
        if exc.status_code == status.HTTP_401_UNAUTHORIZED:
            code = ContractErrorCode.RAG_UNAUTHORIZED
        elif exc.status_code == status.HTTP_403_FORBIDDEN:
            code = ContractErrorCode.RAG_FORBIDDEN
        elif exc.status_code >= status.HTTP_500_INTERNAL_SERVER_ERROR:
            code = ContractErrorCode.RAG_INTERNAL_ERROR
        else:
            code = ContractErrorCode.CONTRACT_VALIDATION_ERROR

        detail_text = str(exc.detail) if exc.detail else f"HTTP {exc.status_code}"
        _logger.warning(
            "Internal HTTP error",
            extra={
                "request_id": request_id,
                "stage": "http_request",
                "method": request.method,
                "path": request.url.path,
                "status_code": exc.status_code,
                "error_code": code.value,
                "contract_version": SUPPORTED_CONTRACT_VERSION,
                "result": "failed",
            },
        )
        return _error_response(
            request_id=request_id,
            error_code=code,
            http_status=exc.status_code,
            message=detail_text,
            retryable=exc.status_code >= status.HTTP_500_INTERNAL_SERVER_ERROR,
        )

    @app.exception_handler(ModelProviderError)
    async def handle_model_provider_error(
        request: Request,
        exc: ModelProviderError,
    ) -> JSONResponse:
        request_id = _resolve_request_id(request)
        mapped = map_model_error_to_contract_error(exc)
        _logger.warning(
            "Model provider error mapped to contract error: %s",
            mapped.error_code.value,
            extra={
                "request_id": request_id,
                "stage": "model_provider",
                "method": request.method,
                "path": request.url.path,
                "status_code": mapped.http_status,
                "error_code": mapped.error_code.value,
                "contract_version": SUPPORTED_CONTRACT_VERSION,
                "error_count": len(mapped.details),
                "result": "failed",
            },
        )
        return _error_response(
            request_id=request_id,
            error_code=mapped.error_code,
            http_status=mapped.http_status,
            message=mapped.message,
            retryable=mapped.retryable,
            details=mapped.details,
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_exception(request: Request, exc: Exception) -> JSONResponse:
        request_id = _resolve_request_id(request)
        _logger.error(
            "Unhandled internal exception: %s",
            redact_credentials(type(exc).__name__),
            extra={
                "request_id": request_id,
                "stage": "http_request",
                "method": request.method,
                "path": request.url.path,
                "status_code": status.HTTP_500_INTERNAL_SERVER_ERROR,
                "error_code": ContractErrorCode.RAG_INTERNAL_ERROR.value,
                "contract_version": SUPPORTED_CONTRACT_VERSION,
                "result": "error",
            },
        )
        return _error_response(
            request_id=request_id,
            error_code=ContractErrorCode.RAG_INTERNAL_ERROR,
            http_status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            message="Unexpected internal RAG service error.",
            retryable=True,
        )
