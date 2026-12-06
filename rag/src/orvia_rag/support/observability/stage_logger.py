"""Stage-scoped timing and structured JSON logging helpers (#220)."""

import logging
import time
from collections.abc import AsyncIterator, Iterator, Mapping
from contextlib import asynccontextmanager, contextmanager

from orvia_rag.support.observability.privacy import redact_credentials, sanitize_log_fields
from orvia_rag.support.observability.request_context import get_request_id


def _elapsed_ms(started_at: float) -> float:
    return round((time.perf_counter() - started_at) * 1000, 2)


def _log_stage_ok(
    logger: logging.Logger,
    stage: str,
    started_at: float,
    request_id: str | None,
    safe_extra: dict[str, object],
    message: str | None,
) -> None:
    logger.info(
        message or f"Completed stage '{stage}'",
        extra={
            **safe_extra,
            "request_id": request_id,
            "stage": stage,
            "duration_ms": _elapsed_ms(started_at),
            "result": "ok",
        },
    )


def _log_stage_error(
    logger: logging.Logger,
    stage: str,
    started_at: float,
    request_id: str | None,
    safe_extra: dict[str, object],
    exc: Exception,
) -> None:
    logger.warning(
        "Stage '%s' failed (%s)",
        stage,
        redact_credentials(type(exc).__name__),
        extra={
            **safe_extra,
            "request_id": request_id,
            "stage": stage,
            "duration_ms": _elapsed_ms(started_at),
            "result": "error",
        },
    )


@contextmanager
def log_stage(
    logger: logging.Logger,
    stage: str,
    *,
    extra: Mapping[str, object] | None = None,
    message: str | None = None,
) -> Iterator[None]:
    """Log completion/failure of a pipeline or worker stage with duration_ms and request_id."""
    started_at = time.perf_counter()
    safe_extra = sanitize_log_fields(extra or {})
    request_id = get_request_id()
    try:
        yield
    except Exception as exc:
        _log_stage_error(logger, stage, started_at, request_id, safe_extra, exc)
        raise
    else:
        _log_stage_ok(logger, stage, started_at, request_id, safe_extra, message)


@asynccontextmanager
async def async_log_stage(
    logger: logging.Logger,
    stage: str,
    *,
    extra: Mapping[str, object] | None = None,
    message: str | None = None,
) -> AsyncIterator[None]:
    """Async counterpart of log_stage capturing stage duration and request_id."""
    started_at = time.perf_counter()
    safe_extra = sanitize_log_fields(extra or {})
    request_id = get_request_id()
    try:
        yield
    except Exception as exc:
        _log_stage_error(logger, stage, started_at, request_id, safe_extra, exc)
        raise
    else:
        _log_stage_ok(logger, stage, started_at, request_id, safe_extra, message)
