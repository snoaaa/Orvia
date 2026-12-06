"""Request-scoped correlation context using contextvars (#212, #220)."""

import re
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar, Token
from uuid import uuid4

_REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_request_id_ctx: ContextVar[str | None] = ContextVar("orvia_rag_request_id", default=None)


def sanitize_request_id(candidate: str | None) -> str:
    """Validate an incoming correlation ID or mint a new UUIDv4."""
    if candidate is not None:
        cleaned = candidate.strip()
        if _REQUEST_ID_PATTERN.match(cleaned):
            return cleaned
    return str(uuid4())


def get_request_id() -> str | None:
    """Return the active request ID for the current async/worker execution context."""
    return _request_id_ctx.get()


def set_request_id(request_id: str) -> Token[str | None]:
    """Bind a request ID to the current execution context."""
    return _request_id_ctx.set(request_id)


def reset_request_id(token: Token[str | None]) -> None:
    """Restore the previous request ID contextvar value."""
    _request_id_ctx.reset(token)


@contextmanager
def bind_request_id(request_id: str | None = None) -> Iterator[str]:
    """Context manager ensuring a sanitized request_id is active inside workers/jobs."""
    resolved = sanitize_request_id(request_id or get_request_id())
    token = set_request_id(resolved)
    try:
        yield resolved
    finally:
        reset_request_id(token)
