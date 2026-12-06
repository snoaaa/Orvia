"""Service-to-service Bearer/header authentication & constant-time rotation guard (#216)."""

import hashlib
import hmac
import posixpath
import re
from collections.abc import Mapping, Sequence
from typing import cast

from fastapi import Request, Response, status
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    ContractErrorCode,
    ContractErrorResponse,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.support.observability import get_logger, get_request_id

SERVICE_TOKEN_HEADER = "X-Service-Token"
API_VERSION_HEADER = "X-Orvia-Api-Version"

_AUTH_ERROR_MESSAGE = "Invalid or missing service authentication token."
_DUMMY_SHA256 = hashlib.sha256(b"orvia-rag-constant-time-dummy-token").digest()
_logger = get_logger("orvia_rag.security")


def _sha256_digest(secret: str) -> bytes:
    return hashlib.sha256(secret.encode("utf-8")).digest()


def verify_service_token(presented: str | None, valid_tokens: Sequence[str]) -> bool:
    """Verify a presented service token against active rotated keys in constant time."""
    if not presented or not valid_tokens:
        hmac.compare_digest(_DUMMY_SHA256, _sha256_digest(presented or ""))
        return False

    presented_digest = _sha256_digest(presented)
    matched = 0
    for expected in valid_tokens:
        if hmac.compare_digest(presented_digest, _sha256_digest(expected)):
            matched |= 1
    return matched == 1


def extract_service_token(headers: Mapping[str, str] | Headers) -> str | None:
    """Extract a single non-empty service token from Authorization Bearer or X-Service-Token."""
    if isinstance(headers, Headers):
        if len(headers.getlist("authorization")) > 1:
            return None
        if len(headers.getlist(SERVICE_TOKEN_HEADER)) > 1:
            return None
        raw_auth = headers.get("authorization")
        raw_custom = headers.get(SERVICE_TOKEN_HEADER)
    else:
        lowered = {k.lower(): v for k, v in headers.items()}
        raw_auth = lowered.get("authorization")
        raw_custom = lowered.get(SERVICE_TOKEN_HEADER.lower())

    auth_token: str | None = None
    if raw_auth is not None:
        parts = raw_auth.strip().split(None, 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            return None
        candidate = parts[1].strip()
        if not candidate or any(ch.isspace() for ch in candidate):
            return None
        auth_token = candidate

    custom_token: str | None = None
    if raw_custom is not None:
        candidate = raw_custom.strip()
        if not candidate or any(ch.isspace() for ch in candidate):
            return None
        custom_token = candidate

    if auth_token is not None and custom_token is not None:
        if not hmac.compare_digest(_sha256_digest(auth_token), _sha256_digest(custom_token)):
            return None
        return auth_token

    return auth_token or custom_token


def is_protected_internal_path(raw_path: str, api_prefix: str) -> bool:
    """Return True when raw or normalized path targets /internal/* or the configured api_prefix."""
    normalized_prefix = api_prefix.rstrip("/") or "/internal/v1"
    collapsed = re.sub(r"/+", "/", raw_path)
    cleaned_path = posixpath.normpath(collapsed)
    for candidate in (collapsed, cleaned_path):
        if candidate == "/internal" or candidate.startswith("/internal/"):
            return True
        if candidate == normalized_prefix or candidate.startswith(f"{normalized_prefix}/"):
            return True
    return False


class ServiceAuthMiddleware(BaseHTTPMiddleware):
    """Enforce constant-time service token auth across every internal API route."""

    async def dispatch(
        self,
        request: Request,
        call_next: RequestResponseEndpoint,
    ) -> Response:
        settings = cast(RagSettings, request.app.state.settings)
        api_version = settings.contract_version

        if not is_protected_internal_path(request.url.path, settings.api_prefix):
            return await call_next(request)

        presented = extract_service_token(request.headers)
        valid_tokens = settings.accepted_service_tokens()

        if not verify_service_token(presented, valid_tokens):
            request_id = get_request_id()
            client_ip = request.client.host if request.client else None
            _logger.warning(
                "Rejected unauthenticated internal API call",
                extra={
                    "request_id": request_id,
                    "stage": "service_auth",
                    "method": request.method,
                    "path": request.url.path,
                    "status_code": status.HTTP_401_UNAUTHORIZED,
                    "error_code": ContractErrorCode.RAG_UNAUTHORIZED.value,
                    "contract_version": api_version,
                    "client_ip": client_ip,
                    "result": "denied",
                },
            )
            envelope = ContractErrorResponse(
                contract_version=SUPPORTED_CONTRACT_VERSION,
                error_code=ContractErrorCode.RAG_UNAUTHORIZED,
                message=_AUTH_ERROR_MESSAGE,
                request_id=request_id,
                retryable=False,
                details=[],
            )
            return JSONResponse(
                status_code=status.HTTP_401_UNAUTHORIZED,
                content=envelope.model_dump(mode="json", by_alias=True),
                headers={
                    "WWW-Authenticate": "Bearer",
                    API_VERSION_HEADER: api_version,
                },
            )

        response = await call_next(request)
        response.headers[API_VERSION_HEADER] = api_version
        return response
