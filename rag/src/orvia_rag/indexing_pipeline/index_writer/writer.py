"""Atomic count-verified Qdrant vector index writer (#233, §4.7, §5.2)."""

from __future__ import annotations

import time
from collections.abc import Callable, Mapping, Sequence
from typing import Any

from qdrant_client import models

from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding.models import ChunkEmbeddingResult, EmbeddedChunk
from orvia_rag.indexing_pipeline.index_writer.models import (
    AccessMetadataPayload,
    VectorWriteResult,
    extract_access_metadata,
)
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.stores.relational_store.repository import RelationalStoreRepository
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore, VectorStoreWriteError
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.indexing.index_writer")


def build_chunk_payload(
    embedded: EmbeddedChunk,
    *,
    access: AccessMetadataPayload,
    deleted: bool,
    is_active: bool,
    index_version: int,
) -> dict[str, Any]:
    """Build complete Qdrant JSON payload containing ACL, citation provenance & lifecycle flags."""
    chunk = embedded.chunk
    return {
        "chunk_id": chunk.chunk_id,
        "chunk_index": chunk.chunk_index,
        "document_id": chunk.document_id.lower(),
        "version_id": chunk.version_id.lower(),
        "document_name": chunk.document_name,
        "version_number": chunk.version_number,
        "school_id": chunk.school_id.lower(),
        "space_id": chunk.space_id.lower(),
        # Published ACL rules (#233, #237, §4.7).
        "school_ids": list(access.school_ids),
        "group_ids": list(access.group_ids),
        "role_ids": list(access.role_ids),
        "role_names": list(access.role_names),
        "user_ids": list(access.user_ids),
        "is_published": access.is_published,
        # Language, page & normalized 0..1 citation coordinates (#230, #231).
        "language": chunk.language,
        "page_number": chunk.page_number,
        "page_or_image_id": chunk.page_or_image_id,
        "pages": list(chunk.pages),
        "page_or_image_ids": list(chunk.page_or_image_ids),
        "block_ids": list(chunk.block_ids),
        "section_title": chunk.section_title,
        "is_table": chunk.is_table,
        "zone": chunk.zone.model_dump(),
        "page_zones": [
            {
                "page_number": span.page_number,
                "page_or_image_id": span.page_or_image_id,
                "block_ids": list(span.block_ids),
                "zone": span.zone.model_dump(),
            }
            for span in chunk.page_zones
        ],
        "text": chunk.text,
        # Model & lifecycle metadata (#232, #233, #236).
        "embedding_model": embedded.embedding_model,
        "embedding_model_version": embedded.embedding_model_version,
        "deleted": deleted,
        "is_active": is_active,
        "index_version": index_version,
    }


def build_qdrant_point(
    embedded: EmbeddedChunk,
    *,
    access: AccessMetadataPayload,
    deleted: bool,
    is_active: bool,
    index_version: int,
    sparse_enabled: bool = True,
) -> models.PointStruct:
    """Convert an EmbeddedChunk into a deterministic-ID Qdrant hybrid PointStruct."""
    vectors: dict[str, Any] = {"dense": list(embedded.dense_vector)}
    if sparse_enabled and embedded.sparse_vector is not None and embedded.sparse_vector.indices:
        vectors["sparse"] = models.SparseVector(
            indices=list(embedded.sparse_vector.indices),
            values=list(embedded.sparse_vector.values),
        )
    payload = build_chunk_payload(
        embedded,
        access=access,
        deleted=deleted,
        is_active=is_active,
        index_version=index_version,
    )
    return models.PointStruct(
        id=embedded.chunk.chunk_id,
        vector=vectors,
        payload=payload,
    )


class VectorIndexWriterService:
    """Writes embedded chunks in batches and promotes versions ONLY after full count check."""

    def __init__(
        self,
        vector_store: QdrantVectorStore,
        *,
        repository: RelationalStoreRepository | None = None,
        default_collection_name: str = "orvia_chunks_v1",
        upsert_batch_size: int = 64,
        sparse_enabled: bool = True,
        role_name_resolver: Callable[[Sequence[str]], Mapping[str, str]] | None = None,
    ) -> None:
        if upsert_batch_size < 1:
            raise ValueError("upsert_batch_size must be >= 1")
        self._store = vector_store
        self._repository = repository
        self._default_collection_name = default_collection_name
        self._upsert_batch_size = upsert_batch_size
        self._sparse_enabled = sparse_enabled
        self._role_name_resolver = role_name_resolver

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        vector_store: QdrantVectorStore,
        repository: RelationalStoreRepository | None = None,
    ) -> VectorIndexWriterService:
        """Instantiate VectorIndexWriterService from RagSettings."""
        return cls(
            vector_store,
            repository=repository,
            default_collection_name=settings.default_collection_name,
            upsert_batch_size=settings.vector_upsert_batch_size,
            sparse_enabled=settings.embedding_sparse_enabled,
        )

    def _resolve_collection_name(self) -> str:
        if self._repository is not None:
            active_cfg = self._repository.get_active_collection_config()
            if active_cfg is not None:
                return active_cfg.collection_name
        return self._default_collection_name

    async def write_version_chunks(
        self,
        *,
        message: RagIngestQueueMessage,
        embedding_result: ChunkEmbeddingResult,
        page_count: int | None = None,
    ) -> VectorWriteResult:
        """Stage points (deleted=True, is_active=False), verify exact count, then activate."""
        started = time.perf_counter()
        chunks = embedding_result.items
        collection_name = self._resolve_collection_name()
        sparse_active = self._sparse_enabled and embedding_result.sparse_source != "none"

        role_ids_raw = [
            rule.target_id.strip().lower()
            for rule in message.access_rules
            if rule.type == "role" and rule.target_id.strip()
        ]
        role_map = self._role_name_resolver(role_ids_raw) if self._role_name_resolver else None
        access = extract_access_metadata(message.access_rules, role_name_by_id=role_map)

        if not chunks:
            return VectorWriteResult(
                collection_name=collection_name,
                document_id=message.document_id,
                version_id=message.version_id,
                chunks_written=0,
                batches=0,
                index_version=0,
                is_published=access.is_published,
                elapsed_ms=0.0,
            )

        await self._store.ensure_collection(
            collection_name,
            vector_size=embedding_result.embedding_dimension,
            sparse_enabled=sparse_active,
        )

        # Phase 1: Stage points with deleted=True, is_active=False so partial writes stay invisible.
        staged_points = [
            build_qdrant_point(
                embedded,
                access=access,
                deleted=True,
                is_active=False,
                index_version=0,
                sparse_enabled=sparse_active,
            )
            for embedded in chunks
        ]
        batches = 0
        for start in range(0, len(staged_points), self._upsert_batch_size):
            batch = staged_points[start : start + self._upsert_batch_size]
            batches += 1
            await self._store.upsert_points(collection_name, batch)

        # Phase 2: Verify exact staged chunk count inside Qdrant before promoting.
        staged_count = await self._store.count_points(
            collection_name,
            version_id=message.version_id,
        )
        if staged_count != len(staged_points):
            raise VectorStoreWriteError(
                f"Vector write verification failed for version '{message.version_id}': "
                f"expected {len(staged_points)} points, counted {staged_count}",
                error_code="RAG_VECTOR_COUNT_MISMATCH",
            )

        # Phase 3: Allocate index_version & atomically promote in Qdrant, then MySQL registry.
        target_index_version = (
            self._repository.next_index_version() if self._repository is not None else 1
        )
        await self._store.set_payload_by_filter(
            collection_name,
            version_id=message.version_id,
            payload={
                "deleted": False,
                "is_active": True,
                "index_version": target_index_version,
            },
        )
        active_count = await self._store.count_points(
            collection_name,
            version_id=message.version_id,
            deleted=False,
            is_active=True,
        )
        if active_count != len(staged_points):
            await self._store.set_payload_by_filter(
                collection_name,
                version_id=message.version_id,
                payload={"deleted": True, "is_active": False},
            )
            raise VectorStoreWriteError(
                f"Vector activation verification failed for version '{message.version_id}': "
                f"expected {len(staged_points)} active points, counted {active_count}",
                error_code="RAG_VECTOR_ACTIVATION_MISMATCH",
            )

        resolved_pages = (
            page_count
            if page_count is not None and page_count > 0
            else max(p for c in chunks for p in c.chunk.pages)
        )
        if self._repository is not None:
            try:
                self._repository.activate_indexed_version(
                    document_id=message.document_id,
                    version_id=message.version_id,
                    collection_id=message.collection_id,
                    page_count=resolved_pages,
                    chunk_count=len(staged_points),
                    embedding_model=embedding_result.embedding_model,
                    embedding_model_version=embedding_result.embedding_model_version,
                    embedding_dimension=embedding_result.embedding_dimension,
                    index_version_override=target_index_version,
                )
            except Exception:
                # Never leave Qdrant active if the relational activation commit fails.
                await self._store.set_payload_by_filter(
                    collection_name,
                    version_id=message.version_id,
                    payload={"deleted": True, "is_active": False},
                )
                raise

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        _logger.info(
            "Indexed and verified version chunks in Qdrant",
            extra={
                "request_id": get_request_id() or message.request_id,
                "stage": "index_writer",
                "result": "ok",
                "collection_name": collection_name,
                "document_id": message.document_id,
                "version_id": message.version_id,
                "chunks_written": len(staged_points),
                "batches": batches,
                "index_version": target_index_version,
                "is_published": access.is_published,
                "duration_ms": elapsed_ms,
            },
        )
        return VectorWriteResult(
            collection_name=collection_name,
            document_id=message.document_id,
            version_id=message.version_id,
            chunks_written=len(staged_points),
            batches=batches,
            index_version=target_index_version,
            is_published=access.is_published,
            elapsed_ms=elapsed_ms,
        )
