"""Log privacy guards: credential redaction and SHA-256 text fingerprinting (#220)."""

import hashlib
import re
from collections.abc import Mapping

_URI_CREDS_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)([^/@:\s]*):([^/@\s]+)@")
_AUTH_HEADER_RE = re.compile(r"(?i)\b(Bearer\s+)[^\s,;'\"]+")
_SERVICE_HEADER_RE = re.compile(
    r"(?i)\b((?:X-(?:Service|Backend|Internal|Api)-Token|X-Api-Key)\s*[:=]\s*)([^\s,;]+)"
)
_SK_TOKEN_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b")
_KV_SECRET_RE = re.compile(
    r"(?i)\b((?:RAG_SERVICE_TOKEN(?:_PREVIOUS)?|RAG_BACKEND_CALLBACK_TOKEN|RAG_OBJECT_STORAGE_SECRET_KEY|RAG_DEEPSEEK_API_KEY|DEEPSEEK_API_KEY|MINIO_ROOT_PASSWORD|MYSQL_RAG_PASSWORD|MYSQL_RAG_ROOT_PASSWORD|REDIS_PASSWORD|JWT_ACCESS_SECRET|password|passwd|pwd|token|secret|api[-_]?key|secret[-_]?key)\s*[=:]\s*)([^\s&;,'\"]+)"
)
_JSON_SECRET_RE = re.compile(
    r'(?i)("?(?:password|passwd|pwd|token|secret|authorization|apiKey|api_key)"?\s*:\s*")([^"]+)(")'
)

_MAX_SANITIZE_DEPTH = 4

SENSITIVE_TEXT_FIELDS: frozenset[str] = frozenset(
    {
        "question",
        "query",
        "rewritten_query",
        "rewrittenQuery",
        "excerpt",
        "content",
        "document_text",
        "documentText",
        "chunk_text",
        "chunkText",
        "raw_text",
        "rawText",
        "extracted_text",
        "extractedText",
        "ocr_text",
        "ocrText",
        "page_text",
        "pageText",
        "prompt",
        "answer",
        "rolling_summary",
        "rollingSummary",
        "original_question",
        "originalQuestion",
        "standalone_query",
        "standaloneQuery",
        "sub_questions",
        "subQuestions",
        "expanded_terms",
        "expandedTerms",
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
        "secret_key",
        "secretKey",
        "object_storage_secret_key",
        "objectStorageSecretKey",
        "aws_secret_access_key",
        "minio_root_password",
        "mysql_password",
        "mysql_root_password",
        "redis_password",
    }
)


def text_fingerprint(text: str) -> tuple[str, int]:
    """Return deterministic (sha256_hex, char_length) without exposing source text."""
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return digest, len(text)


def redact_credentials(text: str) -> str:
    """Mask embedded URL passwords, bearer/service/API tokens, and inline secrets before logging."""
    redacted = _URI_CREDS_RE.sub(r"\1\2:***@", text)
    redacted = _AUTH_HEADER_RE.sub(r"\1***", redacted)
    redacted = _SERVICE_HEADER_RE.sub(r"\1***", redacted)
    redacted = _JSON_SECRET_RE.sub(r"\1***\3", redacted)
    redacted = _KV_SECRET_RE.sub(r"\1***", redacted)
    return _SK_TOKEN_RE.sub("sk-***", redacted)


_ABS_FS_PATH_RE = re.compile(r"(?:[A-Za-z]:\\|/(?:home|Users|app|var|tmp|opt|etc)/)[^\s,;\"']+")
_WHITESPACE_RUN_RE = re.compile(r"\s+")


def sanitize_status_error_reason(
    raw_reason: str | None,
    *,
    error_code: str | None = None,
    max_length: int = 240,
) -> str:
    """Build a short, credential- and path-safe failure reason for backend status callbacks."""
    safe_limit = max(32, max_length)
    cleaned_code = (error_code or "").strip()[:64]
    text = redact_credentials(raw_reason or "")
    text = _ABS_FS_PATH_RE.sub("[path]", text)
    text = _WHITESPACE_RUN_RE.sub(" ", text).strip()

    if not text:
        text = "Document indexing failed"

    candidate = f"[{cleaned_code}] {text}" if cleaned_code and cleaned_code not in text else text

    if len(candidate) <= safe_limit:
        return candidate
    return f"{candidate[: safe_limit - 3].rstrip()}..."


def _sanitize_value(value: object, *, depth: int) -> object:
    if isinstance(value, str):
        return redact_credentials(value)
    if depth >= _MAX_SANITIZE_DEPTH:
        return value
    if isinstance(value, Mapping):
        return sanitize_log_fields(value, _depth=depth + 1)
    if isinstance(value, (list, tuple)):
        return [_sanitize_value(item, depth=depth + 1) for item in value]
    return value


def sanitize_log_fields(
    fields: Mapping[str, object],
    *,
    _depth: int = 0,
) -> dict[str, object]:
    """Mask secrets with '***' and replace question/document text with hash+length recursively."""
    sanitized: dict[str, object] = {}
    for raw_key, value in fields.items():
        key = str(raw_key)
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
        sanitized[key] = _sanitize_value(value, depth=_depth)
    return sanitized
