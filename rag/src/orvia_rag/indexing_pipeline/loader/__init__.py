"""Indexing Loader box: load raw documents from storage and verify checksums (#227)."""

from orvia_rag.indexing_pipeline.loader.loader import DocumentLoader, ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.loader.models import (
    ChecksumMismatchError,
    FileSizeLimitError,
    InvalidStorageKeyError,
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

__all__ = [
    "ChecksumMismatchError",
    "DocumentLoader",
    "FileSizeLimitError",
    "InvalidStorageKeyError",
    "LoadedDocument",
    "MalwareDetectedError",
    "ObjectNotFoundError",
    "ObjectStorageDocumentLoader",
    "StorageReadError",
    "infer_temp_suffix",
    "resolve_local_storage_path",
    "sanitize_storage_key",
]
