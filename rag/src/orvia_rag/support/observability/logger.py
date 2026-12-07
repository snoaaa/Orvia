"""Structured JSON logging with request_id tracking, redaction, and text fingerprinting."""

import json
import logging
from datetime import UTC, datetime

from orvia_rag.support.observability.privacy import redact_credentials, sanitize_log_fields
from orvia_rag.support.observability.request_context import get_request_id

_STANDARD_RECORD_FIELDS: tuple[str, ...] = (
    "stage",
    "duration_ms",
    "result",
    "method",
    "path",
    "status_code",
    "store",
    "error_code",
    "contract_version",
    "error_count",
    "client_ip",
    "job_id",
    "worker_id",
    "document_id",
    "version_id",
    "conversation_id",
    "message_id",
    "space_count",
    "chunk_count",
    "citation_count",
)

# Standard LogRecord built-in keys that should not be treated as user extra fields.
_BUILTIN_LOG_ATTRS: frozenset[str] = frozenset(
    {
        "args",
        "asctime",
        "created",
        "exc_info",
        "exc_text",
        "filename",
        "funcName",
        "levelname",
        "levelno",
        "lineno",
        "module",
        "msecs",
        "message",
        "msg",
        "name",
        "pathname",
        "process",
        "processName",
        "relativeCreated",
        "stack_info",
        "taskName",
        "thread",
        "threadName",
        "request_id",
    }
)


class JsonLogFormatter(logging.Formatter):
    """Format log records as single-line JSON carrying request_id context and safe metadata."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, object] = {
            "timestamp": datetime.fromtimestamp(record.created, tz=UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": redact_credentials(record.getMessage()),
            "request_id": getattr(record, "request_id", None) or get_request_id(),
        }

        raw_extras: dict[str, object] = {}
        for field in _STANDARD_RECORD_FIELDS:
            value = getattr(record, field, None)
            if value is not None:
                raw_extras[field] = value

        # Also capture dynamic *_sha256 / *_length or custom safe keys, while sanitizing leaks.
        for key, value in record.__dict__.items():
            if key in _BUILTIN_LOG_ATTRS or key in raw_extras or key.startswith("_"):
                continue
            if value is not None:
                raw_extras[key] = value

        payload.update(sanitize_log_fields(raw_extras))

        if record.exc_info:
            payload["exception"] = redact_credentials(self.formatException(record.exc_info))
        return json.dumps(payload, ensure_ascii=False)


def configure_logging(level: str = "INFO") -> None:
    """Configure root JSON logger cleanly without duplicating handlers."""
    numeric_level = getattr(logging, level.upper(), logging.INFO)
    handler = logging.StreamHandler()
    handler.setFormatter(JsonLogFormatter())

    root_logger = logging.getLogger()
    root_logger.handlers.clear()
    root_logger.addHandler(handler)
    root_logger.setLevel(numeric_level)

    # Suppress verbose httpx/httpcore INFO transport chatter from periodic probes unless DEBUG.
    transport_level = logging.DEBUG if numeric_level <= logging.DEBUG else logging.WARNING
    logging.getLogger("httpx").setLevel(transport_level)
    logging.getLogger("httpcore").setLevel(transport_level)


def get_logger(name: str) -> logging.Logger:
    """Return a module logger emitting JSON records."""
    return logging.getLogger(name)
