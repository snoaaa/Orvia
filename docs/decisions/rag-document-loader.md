# ADR: Streaming Raw Document Loader & Checksum Verification (`#227`)

- **Status**: Accepted (`#227`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§5.2)
- **Packages**:
  - `rag/src/orvia_rag/indexing_pipeline/loader/` (`loader.py`, `models.py`, `security.py`)
  - `rag/src/orvia_rag/stores/object_storage/s3_signing.py`
  - `rag/src/orvia_rag/stores/antivirus/scanner.py`

## Context

Workers must fetch raw document binaries strictly by backend `storageKey` using read-only object storage access (MinIO/S3 read-only credentials in `s3` mode, or `./api/storage` `:ro` mount in `local` mode), verify file integrity against the backend's SHA-256 digest before parsing/OCR, keep memory bounded inside 512 MiB worker containers, and never leak temporary files across retries or failures.

## Design Decisions

1. **Streaming Download with Shared Pure-Python AWS SigV4 Signing**
   - `stores/object_storage/s3_signing.py` unifies pure-Python AWS SigV4 request signing for both readiness `ListObjectsV2` (`ObjectStorageProbe`) and streaming `GetObject` (`ObjectStorageDocumentLoader`).
   - `ObjectStorageDocumentLoader` streams both S3 (`httpx.AsyncClient.stream`) and local `:ro` files in configurable chunks (`RAG_LOADER_CHUNK_SIZE_BYTES`, default `64 KiB`) directly to an isolated temp file while computing incremental SHA-256 and enforcing `RAG_LOADER_MAX_FILE_BYTES`.

2. **Strict Path Containment, Constant-Time Checksum & Error Classification**
   - `sanitize_storage_key` and `resolve_local_storage_path` enforce relative forward-slash keys and resolve paths safely beneath `RAG_OBJECT_STORAGE_ROOT`, rejecting `..`, backslashes, drive prefixes, control characters, and escaping symlinks.
   - SHA-256 verification uses `hmac.compare_digest` against the job's expected `checksum`.
   - Permanent integrity/input failures (`ChecksumMismatchError`, `ObjectNotFoundError`, `InvalidStorageKeyError`, `FileSizeLimitError`, `MalwareDetectedError`) inherit `PermanentJobError` so `IndexingJobProcessor` routes modified or invalid files straight to the Dead-Letter Queue (`status="dead_letter"`) without retrying.
   - Transient transport/auth/daemon outages (`StorageReadError`, HTTP `401/403/429/5xx`, ClamAV unavailable) inherit `RetryableJobError` for exponential backoff retry.

3. **Guaranteed Zero-Leak Temp File Lifecycle via `AsyncExitStack`**
   - `load_verified` yields `LoadedDocument` inside an `@asynccontextmanager` that immediately unlinks any partial file on loader errors and guarantees `temp_path.unlink(missing_ok=True)` in `finally:` after downstream stages finish or fail.
   - `DefaultIndexingJobExecutor` enters `load_verified` via `AsyncExitStack` during `load_document`, keeping `ctx.loaded_document` available through `parse_ocr`..`index_writer` while deleting temporary files deterministically before returning.
