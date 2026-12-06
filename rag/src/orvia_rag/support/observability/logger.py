"""Structured JSON logging with request_id propagation and credential redaction."""

import json
import logging
import re
from datetime import UTC, datetime

from orvia_rag.support.observability.request_context import get_request_id

_URI_CREDS_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@:\s]+):([^/@\s]+)@")
_AUTH_HEADER_RE = re.compile(r"(?i)\b(Bearer\s+)[A-Za-z0-9._~+/=-]+")


def redact_credentials(text: str) -> str:
    """Mask embedded URL passwords and bearer tokens before logging or returning errors."""
    redacted = _URI_CREDS_RE.sub(r"\1\2:***@", text)
    return _AUTH_HEADER_RE.sub(r"\1***", redacted)


class JsonLogFormatter(logging.Formatter):
    """Format log records as single-line JSON carrying request_id context."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, object] = {
            "timestamp": datetime.fromtimestamp(record.created, tz=UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": redact_credentials(record.getMessage()),
            "request_id": getattr(record, "request_id", None) or get_request_id(),
        }
        for field in (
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
        ):
            value = getattr(record, field, None)
            if value is not None:
                payload[field] = value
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


def get_logger(name: str) -> logging.Logger:
    """Return a module logger emitting JSON records."""
    return logging.getLogger(name)
