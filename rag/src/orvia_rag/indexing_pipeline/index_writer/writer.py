"""Atomic count-verified Qdrant vector index writer (#233, §4.7, §5.2)."""

from __future__ import annotations

import time
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal

from qdrant_client import models

from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.chunk_embedding.models import ChunkEmbeddingResult, EmbeddedChunk
from orvia_rag.indexing_pipeline.index_writer.models import (
    AccessMetadataPayload,
    AccessMetadataUpdateResult,
    VectorDeleteResult,
    VectorWriteResult,
    extract_access_metadata,
)
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.stores.relational_store.models import RagCollectionConfig
from orvia_rag.stores.relational_store.repository import RelationalStoreRepository
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore, VectorStoreWriteError
from orvia_rag.support.cache import AnswerCacheInvalidator
from orvia_rag.support.observability import get_logger, get_request_id

_logger = get_logger("orvia_rag.indexing.index_writer")


def is_space_wide_delete(message: RagIngestQueueMessage) -> bool:
    """Return True when a delete message represents deletion of an entire space (#236)."""
    return message.document_id.lower() == message.space_id.lower() or (
        message.storage_key.rstrip("/").endswith("/deleted")
    )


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
        collection_alias: str | None = None,
        upsert_batch_size: int = 64,
        sparse_enabled: bool = True,
        role_name_resolver: Callable[[Sequence[str]], Mapping[str, str]] | None = None,
        answer_cache: AnswerCacheInvalidator | None = None,
    ) -> None:
        if upsert_batch_size < 1:
            raise ValueError("upsert_batch_size must be >= 1")
        self._store = vector_store
        self._repository = repository
        self._default_collection_name = default_collection_name
        cleaned_alias = (collection_alias or "").strip()
        self._collection_alias = cleaned_alias or None
        self._upsert_batch_size = upsert_batch_size
        self._sparse_enabled = sparse_enabled
        self._role_name_resolver = role_name_resolver
        self._answer_cache = answer_cache

    @classmethod
    def from_settings(
        cls,
        settings: RagSettings,
        *,
        vector_store: QdrantVectorStore,
        repository: RelationalStoreRepository | None = None,
        answer_cache: AnswerCacheInvalidator | None = None,
    ) -> VectorIndexWriterService:
        """Instantiate VectorIndexWriterService from RagSettings."""
        return cls(
            vector_store,
            repository=repository,
            default_collection_name=settings.default_collection_name,
            collection_alias=settings.vector_collection_alias,
            upsert_batch_size=settings.vector_upsert_batch_size,
            sparse_enabled=settings.embedding_sparse_enabled,
            answer_cache=answer_cache,
        )

    def _resolve_collection_config(
        self, collection_id: str | None = None
    ) -> RagCollectionConfig | None:
        if self._repository is None:
            return None
        if collection_id:
            cfg = self._repository.get_collection_config(collection_id)
            if cfg is not None:
                return cfg
        return self._repository.get_active_collection_config()

    def _resolve_collection_name(self, collection_id: str | None = None) -> str:
        cfg = self._resolve_collection_config(collection_id)
        if cfg is not None:
            return cfg.collection_name
        return self._default_collection_name

    def _candidate_collection_names(self, preferred: str | None = None) -> tuple[str, ...]:
        ordered: list[str] = []
        seen: set[str] = set()
        candidates: list[str] = []
        if preferred:
            candidates.append(preferred)
        candidates.append(self._resolve_collection_name())
        candidates.append(self._default_collection_name)
        if self._repository is not None:
            candidates.extend(self._repository.list_collection_names())
        for name in candidates:
            cleaned = name.strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                ordered.append(cleaned)
        return tuple(ordered)

    async def _purge_points_safely(
        self,
        collection_name: str,
        *,
        document_id: str | None = None,
        version_id: str | None = None,
        space_id: str | None = None,
        exclude_version_id: str | None = None,
    ) -> int:
        """Two-step Qdrant purge: mark deleted/inactive immediately, then physically delete."""
        present = await self._store.count_points(
            collection_name,
            document_id=document_id,
            version_id=version_id,
            space_id=space_id,
            exclude_version_id=exclude_version_id,
        )
        if present <= 0:
            return 0
        await self._store.set_payload_by_filter(
            collection_name,
            document_id=document_id,
            version_id=version_id,
            space_id=space_id,
            exclude_version_id=exclude_version_id,
            payload={"deleted": True, "is_active": False},
        )
        await self._store.delete_by_filter(
            collection_name,
            document_id=document_id,
            version_id=version_id,
            space_id=space_id,
            exclude_version_id=exclude_version_id,
        )
        remaining = await self._store.count_points(
            collection_name,
            document_id=document_id,
            version_id=version_id,
            space_id=space_id,
            exclude_version_id=exclude_version_id,
        )
        if remaining > 0:
            raise VectorStoreWriteError(
                f"Vector delete verification failed in '{collection_name}': "
                f"{remaining} matching points still remain",
                error_code="RAG_VECTOR_DELETE_INCOMPLETE",
            )
        return present

    def _resolve_access_metadata(self, access_rules: Sequence[Any]) -> AccessMetadataPayload:
        role_ids_raw = [
            rule.target_id.strip().lower()
            for rule in access_rules
            if rule.type == "role" and rule.target_id.strip()
        ]
        role_map = self._role_name_resolver(role_ids_raw) if self._role_name_resolver else None
        return extract_access_metadata(access_rules, role_name_by_id=role_map)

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
        target_cfg = self._resolve_collection_config(message.collection_id)
        collection_name = (
            target_cfg.collection_name
            if target_cfg is not None
            else self._resolve_collection_name(message.collection_id)
        )
        is_shadow_collection = target_cfg is not None and not target_cfg.is_active
        sparse_active = self._sparse_enabled and embedding_result.sparse_source != "none"

        access = self._resolve_access_metadata(message.access_rules)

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
            sparse_idf=embedding_result.sparse_source == "lexical_fallback",
        )
        if (
            not is_shadow_collection
            and self._collection_alias
            and self._collection_alias != collection_name
            and await self._store.resolve_collection_or_alias(self._collection_alias) is None
        ):
            await self._store.switch_alias(self._collection_alias, collection_name)

        # Phase 1: Allocate index_version & stage points with deleted=True, is_active=False
        # so partial writes stay invisible and re-chunked same-version updates count cleanly.
        target_index_version = (
            self._repository.next_index_version() if self._repository is not None else 1
        )
        staged_points = [
            build_qdrant_point(
                embedded,
                access=access,
                deleted=True,
                is_active=False,
                index_version=target_index_version,
                sparse_enabled=sparse_active,
            )
            for embedded in chunks
        ]
        batches = 0
        for start in range(0, len(staged_points), self._upsert_batch_size):
            batch = staged_points[start : start + self._upsert_batch_size]
            batches += 1
            await self._store.upsert_points(collection_name, batch)

        doc_id = message.document_id.lower()
        ver_id = message.version_id.lower()

        # Phase 2: Verify exact staged chunk count for this index_version before promoting.
        staged_count = await self._store.count_points(
            collection_name,
            version_id=ver_id,
            index_version=target_index_version,
        )
        if staged_count != len(staged_points):
            raise VectorStoreWriteError(
                f"Vector write verification failed for version '{ver_id}': "
                f"expected {len(staged_points)} points, counted {staged_count}",
                error_code="RAG_VECTOR_COUNT_MISMATCH",
            )

        # Phase 3: Atomically promote this write's points in Qdrant, then MySQL registry.
        await self._store.set_payload_by_filter(
            collection_name,
            version_id=ver_id,
            index_version=target_index_version,
            payload={
                "deleted": False,
                "is_active": True,
                "index_version": target_index_version,
            },
        )
        active_count = await self._store.count_points(
            collection_name,
            version_id=ver_id,
            index_version=target_index_version,
            deleted=False,
            is_active=True,
        )
        if active_count != len(staged_points):
            await self._store.set_payload_by_filter(
                collection_name,
                version_id=ver_id,
                index_version=target_index_version,
                payload={"deleted": True, "is_active": False},
            )
            raise VectorStoreWriteError(
                f"Vector activation verification failed for version '{ver_id}': "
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
                    document_id=doc_id,
                    version_id=ver_id,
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
                    version_id=ver_id,
                    index_version=target_index_version,
                    payload={"deleted": True, "is_active": False},
                )
                raise

        # Phase 4 (#236, #238): New version is verified live — retire & physically purge prior
        # versions (plus stale chunk IDs of the same version when re-chunked during reindex).
        # Shadow/inactive collections during a blue/green rebuild must NOT touch other collections.
        removed_old = 0
        target_collections = (
            (collection_name,)
            if is_shadow_collection
            else self._candidate_collection_names(collection_name)
        )
        for candidate_col in target_collections:
            if await self._store.collection_exists(candidate_col):
                removed_old += await self._purge_points_safely(
                    candidate_col,
                    document_id=doc_id,
                    exclude_version_id=ver_id,
                )

        new_point_ids = {embedded.chunk.chunk_id for embedded in chunks}
        existing_same_ver = await self._store.scroll_points(
            collection_name,
            version_id=ver_id,
            limit=max(256, len(new_point_ids) + 512),
        )
        stale_same_ver_ids = [pt.id for pt in existing_same_ver if str(pt.id) not in new_point_ids]
        if stale_same_ver_ids:
            removed_old += await self._store.delete_points_by_ids(
                collection_name, stale_same_ver_ids
            )

        if self._answer_cache is not None and not is_shadow_collection:
            await self._answer_cache.invalidate_on_change(purge=False)

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        _logger.info(
            "Indexed and verified version chunks in Qdrant",
            extra={
                "request_id": get_request_id() or message.request_id,
                "stage": "index_writer",
                "result": "ok",
                "collection_name": collection_name,
                "document_id": doc_id,
                "version_id": ver_id,
                "chunks_written": len(staged_points),
                "batches": batches,
                "index_version": target_index_version,
                "is_published": access.is_published,
                "replaced_old_versions_removed": removed_old,
                "duration_ms": elapsed_ms,
            },
        )
        return VectorWriteResult(
            collection_name=collection_name,
            document_id=doc_id,
            version_id=ver_id,
            chunks_written=len(staged_points),
            batches=batches,
            index_version=target_index_version,
            is_published=access.is_published,
            elapsed_ms=elapsed_ms,
            replaced_old_versions_removed=removed_old,
        )

    async def delete_chunks(
        self,
        *,
        message: RagIngestQueueMessage,
    ) -> VectorDeleteResult:
        """Idempotently hide, physically purge, and tomb-stone document or space chunks (#236)."""
        started = time.perf_counter()
        doc_id = message.document_id.lower()
        ver_id = message.version_id.lower()
        space_id = message.space_id.lower()
        space_wide = is_space_wide_delete(message)
        scope: Literal["document", "space"] = "space" if space_wide else "document"

        checked_collections: list[str] = []
        total_purged = 0
        for col_name in self._candidate_collection_names():
            if not await self._store.collection_exists(col_name):
                continue
            checked_collections.append(col_name)
            total_purged += await self._purge_points_safely(
                col_name,
                space_id=space_id if space_wide else None,
                document_id=None if space_wide else doc_id,
            )

        registry_rows = 0
        if self._repository is not None:
            registry_rows = (
                self._repository.mark_deleted(space_id=space_id)
                if space_wide
                else self._repository.mark_deleted(document_id=doc_id)
            )

        if self._answer_cache is not None:
            await self._answer_cache.invalidate_on_change(purge=True)

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        _logger.info(
            "Deleted vector chunks and marked index registry deleted",
            extra={
                "request_id": get_request_id() or message.request_id,
                "stage": "delete_index",
                "result": "ok",
                "scope": scope,
                "collection_names": checked_collections,
                "document_id": doc_id,
                "version_id": ver_id,
                "space_id": space_id,
                "points_soft_deleted": total_purged,
                "points_remaining": 0,
                "registry_rows_deleted": registry_rows,
                "duration_ms": elapsed_ms,
            },
        )
        return VectorDeleteResult(
            collection_names=tuple(checked_collections),
            scope=scope,
            document_id=doc_id,
            version_id=ver_id,
            space_id=space_id,
            points_soft_deleted=total_purged,
            points_remaining=0,
            registry_rows_deleted=registry_rows,
            elapsed_ms=elapsed_ms,
        )

    async def update_access_metadata(
        self,
        *,
        message: RagIngestQueueMessage,
    ) -> AccessMetadataUpdateResult:
        """Update ACL payload fields + index_version in place without re-embedding (#237)."""
        started = time.perf_counter()
        doc_id = message.document_id.lower()
        ver_id = message.version_id.lower()
        access = self._resolve_access_metadata(message.access_rules)

        if self._repository is not None:
            target_index_version = self._repository.bump_access_metadata_version(document_id=doc_id)
        else:
            target_index_version = 1

        acl_payload: dict[str, Any] = {
            "school_ids": list(access.school_ids),
            "group_ids": list(access.group_ids),
            "role_ids": list(access.role_ids),
            "role_names": list(access.role_names),
            "user_ids": list(access.user_ids),
            "is_published": access.is_published,
            "index_version": target_index_version,
        }

        updated_collections: list[str] = []
        total_updated = 0
        for col_name in self._candidate_collection_names():
            if not await self._store.collection_exists(col_name):
                continue
            updated_collections.append(col_name)
            present = await self._store.count_points(
                col_name,
                document_id=doc_id,
                deleted=False,
            )
            if present > 0:
                await self._store.set_payload_by_filter(
                    col_name,
                    document_id=doc_id,
                    payload=acl_payload,
                )
                total_updated += present

        if self._answer_cache is not None:
            await self._answer_cache.invalidate_on_change(purge=False)

        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        _logger.info(
            "Updated document ACL metadata in Qdrant without re-embedding",
            extra={
                "request_id": get_request_id() or message.request_id,
                "stage": "update_access_metadata",
                "result": "ok",
                "collection_names": updated_collections,
                "document_id": doc_id,
                "version_id": ver_id,
                "points_updated": total_updated,
                "index_version": target_index_version,
                "is_published": access.is_published,
                "rule_count": len(message.access_rules),
                "duration_ms": elapsed_ms,
            },
        )
        return AccessMetadataUpdateResult(
            collection_names=tuple(updated_collections),
            document_id=doc_id,
            version_id=ver_id,
            points_updated=total_updated,
            index_version=target_index_version,
            is_published=access.is_published,
            school_ids=access.school_ids,
            group_ids=access.group_ids,
            role_ids=access.role_ids,
            role_names=access.role_names,
            user_ids=access.user_ids,
            elapsed_ms=elapsed_ms,
        )
