"""Streaming object-storage & local document loader with SHA-256 verification (#227)."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import stat
import tempfile
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, Protocol

import httpx

from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.loader.models import (
    ChecksumMismatchError,
    FileSizeLimitError,
    LoadedDocument,
    MalwareDetectedError,
    ObjectNotFoundError,
    StorageReadError,
)
from orvia_rag.indexing_pipeline.loader.security import (
    infer_temp_suffix,
    resolve_local_storage_path,
    sanitize_storage_key,
)
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.stores.antivirus import AntivirusUnavailableError, ClamAvScanner
from orvia_rag.stores.object_storage import build_s3_get_object_headers
from orvia_rag.stores.protocols import StoreConfigurationError
from orvia_rag.support.observability import (
    bind_request_id,
    get_logger,
    redact_credentials,
    sanitize_request_id,
)

_logger = get_logger("orvia_rag.worker.loader")


class DocumentLoader(Protocol):
    """Protocol implemented by streaming raw document loaders (#227)."""

    @asynccontextmanager
    def load_verified(self, message: RagIngestQueueMessage) -> AsyncIterator[LoadedDocument]:
        """Stream, checksum-verify, yield LoadedDocument, and always delete temp files."""
        ...

    async def aclose(self) -> None:
        """Release any held HTTP clients."""
        ...


class ObjectStorageDocumentLoader:
    """Streams raw files from MinIO/S3 or local disk into temp files and verifies SHA-256."""

    def __init__(
        self,
        *,
        mode: Literal["local", "s3"],
        local_root: str | None = None,
        endpoint_url: str | None = None,
        bucket: str | None = None,
        access_key: str | None = None,
        secret_key: str | None = None,
        region: str = "us-east-1",
        require_credentials: bool = True,
        chunk_size_bytes: int = 65_536,
        max_file_bytes: int = 209_715_200,
        timeout_seconds: float = 60.0,
        temp_dir: Path | None = None,
        clamav_scanner: ClamAvScanner | None = None,
        http_client: httpx.AsyncClient | None = None,
        s3_retry_attempts: int = 3,
        s3_retry_base_delay_seconds: float = 0.2,
    ) -> None:
        self._mode = mode
        self._local_root = (local_root or "").strip() or None
        self._endpoint_url = (endpoint_url or "").strip() or None
        self._bucket = (bucket or "").strip() or None
        self._access_key = (access_key or "").strip() or None
        self._secret_key = (secret_key or "").strip() or None
        self._region = region.strip() or "us-east-1"
        self._require_credentials = require_credentials
        self._chunk_size = max(4096, chunk_size_bytes)
        self._max_file_bytes = max(1, max_file_bytes)
        self._timeout_seconds = timeout_seconds
        self._temp_dir = temp_dir
        self._scanner = clamav_scanner
        self._external_client = http_client
        self._owned_client: httpx.AsyncClient | None = None
        self._s3_retry_attempts = max(1, s3_retry_attempts)
        self._s3_retry_base_delay_seconds = max(0.0, s3_retry_base_delay_seconds)

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> ObjectStorageDocumentLoader:
        creds = settings.resolved_object_storage_credentials()
        scanner = (
            ClamAvScanner(
                settings.clamav_host,
                settings.clamav_port,
                timeout_seconds=settings.clamav_timeout_seconds,
                chunk_size=settings.loader_chunk_size_bytes,
                fail_open=settings.clamav_fail_open,
            )
            if settings.clamav_enabled
            else None
        )
        return cls(
            mode=settings.object_storage_mode,
            local_root=settings.object_storage_root,
            endpoint_url=settings.object_storage_url,
            bucket=settings.object_storage_bucket,
            access_key=creds[0] if creds is not None else None,
            secret_key=creds[1] if creds is not None else None,
            region=settings.object_storage_region,
            require_credentials=settings.object_storage_require_credentials,
            chunk_size_bytes=settings.loader_chunk_size_bytes,
            max_file_bytes=settings.loader_max_file_bytes,
            timeout_seconds=settings.loader_timeout_seconds,
            temp_dir=settings.loader_temp_dir,
            clamav_scanner=scanner,
            http_client=http_client,
        )

    def _allocate_temp_path(self, suffix: str) -> Path:
        base_dir = self._temp_dir
        if base_dir is not None:
            base_dir.mkdir(parents=True, exist_ok=True)
        fd, raw_path = tempfile.mkstemp(
            prefix="orvia_doc_",
            suffix=suffix,
            dir=str(base_dir) if base_dir is not None else None,
        )
        os.close(fd)
        return Path(raw_path)

    def _stream_local_to_temp(
        self,
        source_path: Path,
        temp_path: Path,
        storage_key: str,
    ) -> tuple[str, int]:
        try:
            st = source_path.stat()
        except FileNotFoundError as exc:
            raise ObjectNotFoundError(storage_key) from exc
        except OSError as exc:
            raise StorageReadError(
                f"Failed inspecting local document '{storage_key}': {redact_credentials(str(exc))}"
            ) from exc

        if not stat.S_ISREG(st.st_mode):
            raise StorageReadError(
                f"Local document '{storage_key}' is not a regular file.",
                error_code="RAG_INVALID_STORAGE_KEY",
            )
        if st.st_size > self._max_file_bytes:
            raise FileSizeLimitError(
                f"Document '{storage_key}' exceeds maximum size ({self._max_file_bytes} bytes)."
            )

        digest = hashlib.sha256()
        total_bytes = 0
        try:
            with source_path.open("rb") as src, temp_path.open("wb") as dst:
                while True:
                    chunk = src.read(self._chunk_size)
                    if not chunk:
                        break
                    total_bytes += len(chunk)
                    if total_bytes > self._max_file_bytes:
                        raise FileSizeLimitError(
                            f"Document '{storage_key}' exceeds maximum size "
                            f"({self._max_file_bytes} bytes)."
                        )
                    digest.update(chunk)
                    dst.write(chunk)
        except FileNotFoundError as exc:
            raise ObjectNotFoundError(storage_key) from exc
        except (ObjectNotFoundError, FileSizeLimitError):
            raise
        except OSError as exc:
            raise StorageReadError(
                f"Failed reading local document '{storage_key}': {redact_credentials(str(exc))}"
            ) from exc

        return digest.hexdigest(), total_bytes

    def _get_s3_client(self) -> httpx.AsyncClient:
        if self._external_client is not None:
            return self._external_client
        if self._owned_client is None or self._owned_client.is_closed:
            self._owned_client = httpx.AsyncClient(
                timeout=self._timeout_seconds,
                follow_redirects=False,
            )
        return self._owned_client

    async def _stream_s3_once(
        self,
        *,
        client: httpx.AsyncClient,
        request_url: str,
        headers: dict[str, str],
        normalized_key: str,
        temp_path: Path,
    ) -> tuple[str, int]:
        digest = hashlib.sha256()
        total_bytes = 0

        try:
            async with client.stream(
                "GET",
                request_url,
                headers=headers,
                follow_redirects=False,
            ) as response:
                if response.status_code == 404:
                    raise ObjectNotFoundError(normalized_key)
                if response.status_code in (401, 403):
                    raise StorageReadError(
                        f"Object storage credentials rejected for '{normalized_key}' "
                        f"(HTTP {response.status_code}).",
                        error_code="RAG_OBJECT_STORAGE_UNAUTHORIZED",
                    )
                if response.status_code in (408, 429) or response.status_code >= 500:
                    raise _RetryableS3StreamError(
                        f"Object storage returned transient HTTP {response.status_code} for "
                        f"'{normalized_key}'."
                    )
                if response.status_code >= 300:
                    raise StorageReadError(
                        f"Object storage returned HTTP {response.status_code} for "
                        f"'{normalized_key}'."
                    )

                raw_length = response.headers.get("content-length")
                if raw_length is not None:
                    try:
                        declared_size = int(raw_length.strip())
                    except ValueError:
                        declared_size = -1
                    if declared_size > self._max_file_bytes:
                        raise FileSizeLimitError(
                            f"Document '{normalized_key}' exceeds maximum size "
                            f"({self._max_file_bytes} bytes)."
                        )

                with temp_path.open("wb") as dst:
                    async for chunk in response.aiter_bytes(chunk_size=self._chunk_size):
                        if not chunk:
                            continue
                        total_bytes += len(chunk)
                        if total_bytes > self._max_file_bytes:
                            raise FileSizeLimitError(
                                f"Document '{normalized_key}' exceeds maximum size "
                                f"({self._max_file_bytes} bytes)."
                            )
                        digest.update(chunk)
                        await asyncio.to_thread(dst.write, chunk)
        except (_RetryableS3StreamError, ObjectNotFoundError, FileSizeLimitError, StorageReadError):
            raise
        except httpx.HTTPError as exc:
            raise _RetryableS3StreamError(
                f"Object storage stream failed for '{normalized_key}': "
                f"{redact_credentials(str(exc) or type(exc).__name__)}"
            ) from exc
        except OSError as exc:
            raise StorageReadError(
                f"Temporary file write failed for '{normalized_key}': "
                f"{redact_credentials(str(exc))}"
            ) from exc

        return digest.hexdigest(), total_bytes

    async def _stream_s3_to_temp(
        self,
        normalized_key: str,
        temp_path: Path,
    ) -> tuple[str, int]:
        if not self._endpoint_url or not self._bucket:
            raise StorageReadError(
                "Object storage URL or bucket is not configured.",
                error_code="RAG_OBJECT_STORAGE_MISCONFIGURED",
            )
        if not self._access_key or not self._secret_key:
            raise StorageReadError(
                "Read-only object storage credentials are not configured.",
                error_code="RAG_OBJECT_STORAGE_UNAUTHORIZED",
            )

        try:
            request_url, headers = build_s3_get_object_headers(
                endpoint_url=self._endpoint_url,
                bucket=self._bucket,
                object_key=normalized_key,
                access_key=self._access_key,
                secret_key=self._secret_key,
                region=self._region,
            )
        except StoreConfigurationError as exc:
            raise StorageReadError(str(exc), error_code="RAG_OBJECT_STORAGE_MISCONFIGURED") from exc

        client = self._get_s3_client()
        for attempt in range(self._s3_retry_attempts):
            try:
                return await self._stream_s3_once(
                    client=client,
                    request_url=request_url,
                    headers=headers,
                    normalized_key=normalized_key,
                    temp_path=temp_path,
                )
            except _RetryableS3StreamError as exc:
                if attempt + 1 >= self._s3_retry_attempts:
                    raise StorageReadError(str(exc)) from exc
                delay = min(2.0, self._s3_retry_base_delay_seconds * (1 << attempt))
                _logger.warning(
                    "Retrying transient object storage stream for '%s' (attempt %s/%s): %s",
                    normalized_key,
                    attempt + 1,
                    self._s3_retry_attempts,
                    redact_credentials(str(exc)),
                    extra={
                        "stage": "document_loader_retry",
                        "attempt": attempt + 1,
                        "result": "warning",
                    },
                )
                if delay > 0.0:
                    await asyncio.sleep(delay)
        raise StorageReadError(f"Object storage stream failed for '{normalized_key}'.")

    @asynccontextmanager
    async def load_verified(self, message: RagIngestQueueMessage) -> AsyncIterator[LoadedDocument]:
        """Stream object by storageKey to temp file, verify SHA-256/AV, and clean up always."""
        req_id = sanitize_request_id(message.request_id)
        normalized_key = sanitize_storage_key(message.storage_key)
        temp_path = self._allocate_temp_path(infer_temp_suffix(normalized_key))

        with bind_request_id(req_id):
            loaded: LoadedDocument
            try:
                if self._mode == "local":
                    if not self._local_root:
                        raise StorageReadError(
                            "Local object storage root is not configured.",
                            error_code="RAG_OBJECT_STORAGE_MISCONFIGURED",
                        )
                    _, source_path = resolve_local_storage_path(self._local_root, normalized_key)
                    actual_sha256, size_bytes = await asyncio.to_thread(
                        self._stream_local_to_temp,
                        source_path,
                        temp_path,
                        normalized_key,
                    )
                else:
                    actual_sha256, size_bytes = await self._stream_s3_to_temp(
                        normalized_key, temp_path
                    )

                if size_bytes == 0:
                    raise FileSizeLimitError(
                        f"Document '{normalized_key}' is empty (0 bytes).",
                        error_code="RAG_EMPTY_DOCUMENT",
                    )

                expected_sha256 = message.checksum.strip().lower()
                if not hmac.compare_digest(actual_sha256.lower(), expected_sha256):
                    raise ChecksumMismatchError(
                        expected=expected_sha256,
                        actual=actual_sha256.lower(),
                        storage_key=normalized_key,
                    )

                if self._scanner is not None:
                    try:
                        verdict = await self._scanner.scan_file(temp_path)
                    except AntivirusUnavailableError as exc:
                        raise StorageReadError(
                            redact_credentials(str(exc)),
                            error_code="RAG_ANTIVIRUS_UNAVAILABLE",
                        ) from exc
                    if verdict.is_infected:
                        raise MalwareDetectedError(verdict.virus_name)

                _logger.info(
                    "Loaded and verified raw document %s (%s bytes, sha256=%s...)",
                    normalized_key,
                    size_bytes,
                    actual_sha256[:12],
                    extra={
                        "request_id": req_id,
                        "stage": "document_loader",
                        "job_id": message.job_id,
                        "document_id": message.document_id,
                        "version_id": message.version_id,
                        "storage_mode": self._mode,
                        "size_bytes": size_bytes,
                        "checksum_verified": True,
                        "result": "ok",
                    },
                )
                loaded = LoadedDocument(
                    temp_path=temp_path,
                    storage_key=normalized_key,
                    storage_mode=self._mode,
                    mime_type=message.mime_type,
                    sha256=actual_sha256.lower(),
                    size_bytes=size_bytes,
                    checksum_verified=True,
                )
            except Exception as exc:
                temp_path.unlink(missing_ok=True)
                _logger.warning(
                    "Document loader rejected '%s' (%s)",
                    normalized_key,
                    redact_credentials(type(exc).__name__),
                    extra={
                        "request_id": req_id,
                        "stage": "document_loader",
                        "job_id": message.job_id,
                        "document_id": message.document_id,
                        "version_id": message.version_id,
                        "storage_mode": self._mode,
                        "error_code": getattr(exc, "error_code", type(exc).__name__),
                        "result": "failed",
                    },
                )
                raise

            try:
                yield loaded
            finally:
                temp_path.unlink(missing_ok=True)

    async def aclose(self) -> None:
        if self._owned_client is not None:
            owned = self._owned_client
            self._owned_client = None
            if not owned.is_closed:
                await owned.aclose()


class _RetryableS3StreamError(RuntimeError):
    """Internal sentinel for transient MinIO/S3 stream failures eligible for bounded retry."""
