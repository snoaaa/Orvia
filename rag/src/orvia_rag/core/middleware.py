"""HTTP correlation middleware attaching X-Request-Id and emitting JSON access logs."""

import time

from fastapi import Request, Response
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint

from orvia_rag.support.observability import (
    get_logger,
    reset_request_id,
    sanitize_request_id,
    set_request_id,
)

REQUEST_ID_HEADER = "X-Request-Id"
_logger = get_logger("orvia_rag.http")


class RequestIdMiddleware(BaseHTTPMiddleware):
    """Attach a sanitized X-Request-Id to contextvars, logs, and HTTP responses."""

    async def dispatch(
        self,
        request: Request,
        call_next: RequestResponseEndpoint,
    ) -> Response:
        request_id = sanitize_request_id(request.headers.get(REQUEST_ID_HEADER))
        token = set_request_id(request_id)
        started_at = time.perf_counter()
        try:
            try:
                response = await call_next(request)
            except Exception:
                duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
                _logger.exception(
                    "Unhandled request error",
                    extra={
                        "stage": "http_request",
                        "method": request.method,
                        "path": request.url.path,
                        "duration_ms": duration_ms,
                        "result": "error",
                    },
                )
                raise

            duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
            response.headers[REQUEST_ID_HEADER] = request_id
            _logger.info(
                "Request completed",
                extra={
                    "stage": "http_request",
                    "method": request.method,
                    "path": request.url.path,
                    "status_code": response.status_code,
                    "duration_ms": duration_ms,
                    "result": "ok" if response.status_code < 400 else "failed",
                },
            )
            return response
        finally:
            reset_request_id(token)
