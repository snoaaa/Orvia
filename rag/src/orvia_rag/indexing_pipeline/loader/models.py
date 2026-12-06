"""Models and typed failure classifications for the raw document loader (#227)."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from orvia_rag.indexing_pipeline.worker.models import PermanentJobError, RetryableJobError


class InvalidStorageKeyError(PermanentJobError):
    """Raised when a storage key fails sanitization or escapes storage root."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason, error_code="RAG_INVALID_STORAGE_KEY")


class ObjectNotFoundError(PermanentJobError):
    """Raised when the requested object version does not exist in object storage."""

    def __init__(self, storage_key: str) -> None:
        super().__init__(
            f"Raw document object '{storage_key}' was not found in storage.",
            error_code="RAG_OBJECT_NOT_FOUND",
        )


class ChecksumMismatchError(PermanentJobError):
    """Raised when the streamed file SHA-256 differs from the backend checksum."""

    def __init__(self, *, expected: str, actual: str, storage_key: str) -> None:
        super().__init__(
            f"SHA-256 checksum mismatch for '{storage_key}' "
            f"(expected={expected[:12]}..., actual={actual[:12]}...).",
            error_code="RAG_CHECKSUM_MISMATCH",
        )
        self.expected = expected
        self.actual = actual


class FileSizeLimitError(PermanentJobError):
    """Raised when a document stream exceeds the configured maximum size or is empty."""

    def __init__(self, reason: str, *, error_code: str = "RAG_DOCUMENT_SIZE_INVALID") -> None:
        super().__init__(reason, error_code=error_code)


class MalwareDetectedError(PermanentJobError):
    """Raised when ClamAV detects malware inside a downloaded document."""

    def __init__(self, virus_name: str | None = None) -> None:
        detail = f" ({virus_name})" if virus_name else ""
        super().__init__(
            f"Document rejected by antivirus scan{detail}.",
            error_code="RAG_MALWARE_DETECTED",
        )


class StorageReadError(RetryableJobError):
    """Transient failure while reading or streaming from object storage or ClamAV."""

    def __init__(
        self,
        message: str,
        *,
        error_code: str = "RAG_OBJECT_STORAGE_UNAVAILABLE",
    ) -> None:
        super().__init__(message, error_code=error_code)


@dataclass(frozen=True, slots=True)
class LoadedDocument:
    """Verified temporary file handle opened exclusively for one worker job attempt."""

    temp_path: Path
    storage_key: str
    storage_mode: Literal["local", "s3"]
    mime_type: str
    sha256: str
    size_bytes: int
    checksum_verified: bool = True
