"""Index Writer box: upsert/delete vectors, sync ACL metadata, callback backend (#233-#237)."""

from orvia_rag.indexing_pipeline.index_writer.models import (
    AccessMetadataPayload,
    AccessMetadataUpdateResult,
    VectorDeleteResult,
    VectorWriteResult,
    extract_access_metadata,
)
from orvia_rag.indexing_pipeline.index_writer.writer import (
    VectorIndexWriterService,
    build_chunk_payload,
    build_qdrant_point,
    is_space_wide_delete,
)

__all__ = [
    "AccessMetadataPayload",
    "AccessMetadataUpdateResult",
    "VectorDeleteResult",
    "VectorIndexWriterService",
    "VectorWriteResult",
    "build_chunk_payload",
    "build_qdrant_point",
    "extract_access_metadata",
    "is_space_wide_delete",
]
