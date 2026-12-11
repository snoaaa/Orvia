"""Observability box: structured JSON logs, request_id context, and traces (#220, #263)."""

from orvia_rag.support.observability.logger import (
    JsonLogFormatter,
    configure_logging,
    get_logger,
)
from orvia_rag.support.observability.privacy import (
    redact_credentials,
    sanitize_log_fields,
    sanitize_status_error_reason,
    text_fingerprint,
)
from orvia_rag.support.observability.request_context import (
    bind_request_id,
    get_request_id,
    reset_request_id,
    sanitize_request_id,
    set_request_id,
)
from orvia_rag.support.observability.stage_logger import async_log_stage, log_stage
from orvia_rag.support.observability.tracing import (
    CANONICAL_QUERY_STAGES,
    InMemoryTraceExporter,
    OtlpJsonLogTraceExporter,
    QueryTraceRecorder,
    TraceExporter,
    TraceSpan,
    normalize_stage_timings,
)

__all__ = [
    "CANONICAL_QUERY_STAGES",
    "InMemoryTraceExporter",
    "JsonLogFormatter",
    "OtlpJsonLogTraceExporter",
    "QueryTraceRecorder",
    "TraceExporter",
    "TraceSpan",
    "async_log_stage",
    "bind_request_id",
    "configure_logging",
    "get_logger",
    "get_request_id",
    "log_stage",
    "normalize_stage_timings",
    "redact_credentials",
    "reset_request_id",
    "sanitize_log_fields",
    "sanitize_request_id",
    "sanitize_status_error_reason",
    "set_request_id",
    "text_fingerprint",
]
