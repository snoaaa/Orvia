"""Log privacy guards: credential redaction and SHA-256 text fingerprinting (#220)."""

import hashlib
import re
from collections.abc import Mapping

_URI_CREDS_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@:\s]+):([^/@\s]+)@")
_AUTH_HEADER_RE = re.compile(r"(?i)\b(Bearer\s+)[^\s,;'\"]+")
_SERVICE_HEADER_RE = re.compile(r"(?i)\b(X-(?:Service|Backend|Internal)-Token\s*[:=]\s*)([^\s,;]+)")
_KV_SECRET_RE = re.compile(
    r"(?i)\b((?:RAG_SERVICE_TOKEN(?:_PREVIOUS)?|RAG_BACKEND_CALLBACK_TOKEN|password|passwd|pwd|token|secret|api_key)\s*[=:]\s*)([^\s&;,'\"]+)"
)
_JSON_SECRET_RE = re.compile(
    r'(?i)("?(?:password|passwd|pwd|token|secret|authorization|apiKey|api_key)"?\s*:\s*")([^"]+)(")'
)

SENSITIVE_TEXT_FIELDS: frozenset[str] = frozenset(
    {
        "question",
        "excerpt",
        "content",
        "document_text",
        "documentText",
        "chunk_text",
        "chunkText",
        "raw_text",
        "rawText",
        "prompt",
        "answer",
        "rolling_summary",
        "rollingSummary",
    }
)

SENSITIVE_SECRET_FIELDS: frozenset[str] = frozenset(
    {
        "password",
        "passwd",
        "pwd",
        "token",
        "secret",
        "authorization",
        "api_key",
        "apiKey",
        "service_token",
        "serviceToken",
        "backend_callback_token",
        "backendCallbackToken",
    }
)


def text_fingerprint(text: str) -> tuple[str, int]:
    """Return deterministic (sha256_hex, char_length) without exposing source text."""
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return digest, len(text)


def redact_credentials(text: str) -> str:
    """Mask embedded URL passwords, bearer/service tokens, and inline secrets before logging."""
    redacted = _URI_CREDS_RE.sub(r"\1\2:***@", text)
    redacted = _AUTH_HEADER_RE.sub(r"\1***", redacted)
    redacted = _SERVICE_HEADER_RE.sub(r"\1***", redacted)
    redacted = _JSON_SECRET_RE.sub(r"\1***\3", redacted)
    return _KV_SECRET_RE.sub(r"\1***", redacted)


def sanitize_log_fields(fields: Mapping[str, object]) -> dict[str, object]:
    """Replace sensitive secrets with '***' and replace question/document text with hash+length."""
    sanitized: dict[str, object] = {}
    for key, value in fields.items():
        if value is None:
            continue
        if key in SENSITIVE_SECRET_FIELDS:
            sanitized[key] = "***"
            continue
        if key in SENSITIVE_TEXT_FIELDS:
            raw = value if isinstance(value, str) else str(value)
            digest, length = text_fingerprint(raw)
            sanitized[f"{key}_sha256"] = digest
            sanitized[f"{key}_length"] = length
            continue
        if isinstance(value, str):
            sanitized[key] = redact_credentials(value)
        else:
            sanitized[key] = value
    return sanitized
