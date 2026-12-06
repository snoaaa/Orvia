"""Authenticated outbound client for RAG -> NestJS backend callbacks (#216, #234)."""

from collections.abc import Mapping
from uuid import uuid4

import httpx

from orvia_rag.contracts import RagVersionStatusCallback
from orvia_rag.core.config import RagSettings
from orvia_rag.core.exception_handlers import CONTRACT_VERSION_HEADER
from orvia_rag.core.middleware import REQUEST_ID_HEADER
from orvia_rag.core.security import verify_service_token
from orvia_rag.support.observability import get_logger, get_request_id, redact_credentials

_logger = get_logger("orvia_rag.backend_client")


class BackendCallbackConfigError(RuntimeError):
    """Raised when outbound RAG -> Backend credentials or URL are missing or unsafe."""


class BackendCallbackError(RuntimeError):
    """Raised when an authenticated callback to the backend fails."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(redact_credentials(message))
        self.status_code = status_code


class BackendCallbackClient:
    """HTTP client signing RAG -> Backend calls with the dedicated backend callback token."""

    def __init__(
        self,
        settings: RagSettings,
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._settings = settings
        callback_url = settings.backend_callback_url
        callback_token = settings.resolved_backend_callback_token()
        if not callback_url:
            raise BackendCallbackConfigError(
                "RAG_BACKEND_CALLBACK_URL must be configured before sending backend callbacks."
            )
        if not callback_token:
            raise BackendCallbackConfigError(
                "RAG_BACKEND_CALLBACK_TOKEN must be configured before sending backend callbacks."
            )
        if verify_service_token(callback_token, settings.raw_inbound_tokens()):
            raise BackendCallbackConfigError(
                "RAG_BACKEND_CALLBACK_TOKEN must differ from inbound RAG service tokens."
            )

        self._base_url = callback_url.rstrip("/")
        self._callback_token = callback_token
        self._contract_version = settings.contract_version
        self._timeout = settings.backend_callback_timeout_seconds
        self._external_client = http_client

    async def post_status(
        self,
        path: str,
        payload: Mapping[str, object],
        *,
        request_id: str | None = None,
    ) -> httpx.Response:
        """POST a JSON payload to the backend using RAG_BACKEND_CALLBACK_TOKEN."""
        if verify_service_token(self._callback_token, self._settings.raw_inbound_tokens()):
            raise BackendCallbackConfigError(
                "RAG_BACKEND_CALLBACK_TOKEN must differ from active inbound RAG service tokens."
            )

        normalized_path = path if path.startswith("/") else f"/{path}"
        url = f"{self._base_url}{normalized_path}"
        correlation_id = request_id or get_request_id() or f"rag-cb-{uuid4()}"
        headers = {
            "Authorization": f"Bearer {self._callback_token}",
            REQUEST_ID_HEADER: correlation_id,
            CONTRACT_VERSION_HEADER: self._contract_version,
            "Content-Type": "application/json",
        }

        async def _send(client: httpx.AsyncClient) -> httpx.Response:
            return await client.post(url, json=dict(payload), headers=headers)

        try:
            if self._external_client is not None:
                response = await _send(self._external_client)
            else:
                async with httpx.AsyncClient(timeout=self._timeout) as client:
                    response = await _send(client)
        except httpx.HTTPError as exc:
            safe_reason = redact_credentials(str(exc) or type(exc).__name__)
            _logger.warning(
                "Backend callback transport error: %s",
                safe_reason,
                extra={
                    "request_id": correlation_id,
                    "stage": "backend_callback",
                    "method": "POST",
                    "path": normalized_path,
                    "result": "error",
                },
            )
            raise BackendCallbackError(f"Backend callback request failed: {safe_reason}") from exc

        if response.status_code >= 400:
            _logger.warning(
                "Backend callback rejected by upstream",
                extra={
                    "request_id": correlation_id,
                    "stage": "backend_callback",
                    "method": "POST",
                    "path": normalized_path,
                    "status_code": response.status_code,
                    "result": "failed",
                },
            )
            raise BackendCallbackError(
                f"Backend callback failed with HTTP {response.status_code}",
                status_code=response.status_code,
            )

        _logger.info(
            "Backend callback delivered",
            extra={
                "request_id": correlation_id,
                "stage": "backend_callback",
                "method": "POST",
                "path": normalized_path,
                "status_code": response.status_code,
                "result": "ok",
            },
        )
        return response

    async def post_version_status(
        self,
        version_id: str,
        payload: RagVersionStatusCallback | Mapping[str, object],
        *,
        request_id: str | None = None,
    ) -> httpx.Response:
        """Send an authenticated document version status update callback to the backend."""
        cleaned_id = version_id.strip().lstrip("/")
        if not cleaned_id or "/" in cleaned_id:
            raise ValueError("version_id must be a single path identifier")
        body: Mapping[str, object] = (
            payload.model_dump(mode="json", by_alias=True)
            if isinstance(payload, RagVersionStatusCallback)
            else payload
        )
        return await self.post_status(
            f"/internal/v1/documents/versions/{cleaned_id}/status",
            body,
            request_id=request_id,
        )
