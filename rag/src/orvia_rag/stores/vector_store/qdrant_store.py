"""Qdrant hybrid dense+sparse vector store adapter with ACL payload indexes (#210, #233)."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from qdrant_client import AsyncQdrantClient, models
from qdrant_client.http.exceptions import ResponseHandlingException, UnexpectedResponse

from orvia_rag.contracts import AccessFilter, ContractError, ContractErrorCode
from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.worker.models import PermanentJobError, RetryableJobError
from orvia_rag.support.observability import get_logger, redact_credentials

_logger = get_logger("orvia_rag.stores.vector_store")

_QDRANT_TRANSPORT_ERRORS = (
    UnexpectedResponse,
    ResponseHandlingException,
    OSError,
    TimeoutError,
    ValueError,
)

_KEYWORD_PAYLOAD_FIELDS: tuple[str, ...] = (
    "school_id",
    "space_id",
    "document_id",
    "version_id",
    "school_ids",
    "group_ids",
    "role_ids",
    "role_names",
    "user_ids",
    "language",
    "chunk_id",
)
_INTEGER_PAYLOAD_FIELDS: tuple[str, ...] = ("page_number", "index_version")
_BOOL_PAYLOAD_FIELDS: tuple[str, ...] = ("deleted", "is_active", "is_published", "is_table")


class VectorCollectionDimensionError(PermanentJobError):
    """Non-retryable failure raised when existing collection dimension mismatches config."""

    def __init__(self, *, collection_name: str, expected: int, actual: int) -> None:
        super().__init__(
            f"Collection '{collection_name}' vector size mismatch: "
            f"expected {expected}, got {actual}.",
            error_code="RAG_VECTOR_DIMENSION_MISMATCH",
        )


class VectorStoreWriteError(RetryableJobError):
    """Retryable failure raised on transient Qdrant transport/upsert/verification errors."""

    def __init__(self, message: str, *, error_code: str = "RAG_VECTOR_WRITE_FAILED") -> None:
        super().__init__(redact_credentials(message), error_code=error_code)


def build_version_filter(
    *,
    document_id: str | None = None,
    version_id: str | None = None,
    space_id: str | None = None,
    index_version: int | None = None,
    deleted: bool | None = None,
    is_active: bool | None = None,
    exclude_version_id: str | None = None,
) -> models.Filter:
    """Build a Qdrant Filter targeting a document, version, space, or deletion state."""
    must: list[models.Condition] = []
    must_not: list[models.Condition] = []
    if document_id is not None:
        must.append(
            models.FieldCondition(key="document_id", match=models.MatchValue(value=document_id))
        )
    if version_id is not None:
        must.append(
            models.FieldCondition(key="version_id", match=models.MatchValue(value=version_id))
        )
    if space_id is not None:
        must.append(models.FieldCondition(key="space_id", match=models.MatchValue(value=space_id)))
    if index_version is not None:
        must.append(
            models.FieldCondition(key="index_version", match=models.MatchValue(value=index_version))
        )
    if deleted is not None:
        must.append(models.FieldCondition(key="deleted", match=models.MatchValue(value=deleted)))
    if is_active is not None:
        must.append(
            models.FieldCondition(key="is_active", match=models.MatchValue(value=is_active))
        )
    if exclude_version_id is not None:
        must_not.append(
            models.FieldCondition(
                key="version_id", match=models.MatchValue(value=exclude_version_id)
            )
        )
    return models.Filter(must=must or None, must_not=must_not or None)


# Backend role whose members never inherit school-wide publication rules (GUEST_ROLE in the API).
GUEST_ROLE = "PARENT_GUEST"


def build_access_qdrant_filter(
    *,
    access_filter: AccessFilter,
    space_ids: Sequence[str] | None = None,
    role_ids: Sequence[str] | None = None,
    require_published: bool = True,
) -> models.Filter:
    """Build a Qdrant pre-search ACL filter matching Orvia backend visibility rules (§4.7, #237)."""
    must: list[models.Condition] = [
        models.FieldCondition(key="deleted", match=models.MatchValue(value=False)),
        models.FieldCondition(key="is_active", match=models.MatchValue(value=True)),
    ]
    if require_published:
        must.append(models.FieldCondition(key="is_published", match=models.MatchValue(value=True)))

    cleaned_spaces = [s.strip().lower() for s in (space_ids or ()) if s.strip()]
    if cleaned_spaces:
        must.append(
            models.FieldCondition(key="space_id", match=models.MatchAny(any=cleaned_spaces))
        )

    if not access_filter.allow_all_schools:
        caller_schools = [s.strip().lower() for s in access_filter.school_ids if s.strip()]
        if not caller_schools:
            # No active school memberships -> reject all school-scoped chunks safely.
            must.append(
                models.FieldCondition(
                    key="school_id", match=models.MatchValue(value="__no_school_access__")
                )
            )
            return models.Filter(must=must)

        must.append(
            models.FieldCondition(key="school_id", match=models.MatchAny(any=caller_schools))
        )
        caller_roles = [r.strip() for r in access_filter.role_names if r.strip()]
        grants: list[models.Condition] = [
            models.FieldCondition(
                key="user_ids", match=models.MatchValue(value=access_filter.user_id.lower())
            ),
        ]
        # Parents and guests only read what is explicitly shared with them (#278).
        is_guest_only = bool(caller_roles) and all(r.upper() == GUEST_ROLE for r in caller_roles)
        if not is_guest_only:
            grants.append(
                models.FieldCondition(key="school_ids", match=models.MatchAny(any=caller_schools))
            )
        caller_groups = [g.strip().lower() for g in access_filter.group_ids if g.strip()]
        if caller_groups:
            grants.append(
                models.FieldCondition(key="group_ids", match=models.MatchAny(any=caller_groups))
            )
        if caller_roles:
            grants.append(
                models.FieldCondition(key="role_names", match=models.MatchAny(any=caller_roles))
            )
        caller_role_ids = list(
            dict.fromkeys(
                [
                    *(r.strip().lower() for r in access_filter.role_ids if r.strip()),
                    *(r.strip().lower() for r in (role_ids or ()) if r.strip()),
                ]
            )
        )
        if caller_role_ids:
            grants.append(
                models.FieldCondition(key="role_ids", match=models.MatchAny(any=caller_role_ids))
            )
        # Document managers read every published document of their schools (#281).
        managed_schools = [s.strip().lower() for s in access_filter.managed_school_ids if s.strip()]
        if managed_schools:
            grants.append(
                models.FieldCondition(key="school_id", match=models.MatchAny(any=managed_schools))
            )
        must.append(models.Filter(should=grants))

    return models.Filter(must=must)


def build_retrieval_qdrant_filter(
    *,
    access_filter: AccessFilter,
    space_ids: Sequence[str] | None = None,
    document_ids: Sequence[str] | None = None,
    languages: Sequence[str] | None = None,
    require_published: bool = True,
) -> models.Filter:
    """Build a pre-search Qdrant Filter combining mandatory ACLs and optional scope filters."""
    base_filter = build_access_qdrant_filter(
        access_filter=access_filter,
        space_ids=space_ids,
        require_published=require_published,
    )
    must: list[models.Condition] = (
        list(base_filter.must)
        if isinstance(base_filter.must, list)
        else ([base_filter.must] if base_filter.must is not None else [])
    )
    cleaned_docs = list(dict.fromkeys(d.strip().lower() for d in (document_ids or ()) if d.strip()))
    if cleaned_docs:
        must.append(
            models.FieldCondition(key="document_id", match=models.MatchAny(any=cleaned_docs))
        )
    cleaned_langs = list(
        dict.fromkeys(lang.strip().lower() for lang in (languages or ()) if lang.strip())
    )
    if cleaned_langs:
        must.append(models.FieldCondition(key="language", match=models.MatchAny(any=cleaned_langs)))
    return models.Filter(must=must, must_not=base_filter.must_not)


class QdrantVectorStore:
    """Async Qdrant wrapper managing hybrid collections and ACL payload indexes (#233)."""

    def __init__(
        self,
        client: AsyncQdrantClient,
        *,
        quantization_enabled: bool = True,
        quantization_always_ram: bool = True,
        hnsw_m: int = 16,
        hnsw_ef_construct: int = 100,
    ) -> None:
        self._client = client
        self._quantization_enabled = quantization_enabled
        self._quantization_always_ram = quantization_always_ram
        self._hnsw_m = hnsw_m
        self._hnsw_ef_construct = hnsw_ef_construct
        self._ensured_dims: dict[str, int] = {}

    @classmethod
    def from_settings(cls, settings: RagSettings) -> QdrantVectorStore:
        """Create a QdrantVectorStore targeting the configured Qdrant HTTP URL."""
        url = (settings.vector_store_url or "").strip()
        if not url:
            raise ValueError("vector_store_url must be configured for QdrantVectorStore")
        api_key = (
            settings.vector_store_api_key.get_secret_value().strip()
            if settings.vector_store_api_key is not None
            else None
        )
        client = AsyncQdrantClient(
            url=url,
            api_key=api_key or None,
            timeout=max(1, round(settings.vector_write_timeout_seconds)),
        )
        return cls(
            client,
            quantization_enabled=settings.vector_quantization_enabled,
            quantization_always_ram=settings.vector_quantization_always_ram,
            hnsw_m=settings.vector_hnsw_m,
            hnsw_ef_construct=settings.vector_hnsw_ef_construct,
        )

    @classmethod
    def in_memory(
        cls,
        *,
        quantization_enabled: bool = True,
        quantization_always_ram: bool = True,
    ) -> QdrantVectorStore:
        """Create an isolated real Qdrant in-memory store for deterministic fast tests."""
        client = AsyncQdrantClient(location=":memory:")
        return cls(
            client,
            quantization_enabled=quantization_enabled,
            quantization_always_ram=quantization_always_ram,
        )

    @property
    def client(self) -> AsyncQdrantClient:
        return self._client

    async def aclose(self) -> None:
        """Close the underlying Qdrant async client cleanly."""
        await self._client.close()

    async def ensure_collection(
        self,
        collection_name: str,
        *,
        vector_size: int,
        sparse_enabled: bool = True,
        sparse_idf: bool = False,
    ) -> None:
        """Create collection with dense COSINE + INT8 + sparse + ACL payload indexes if needed.

        ``sparse_idf`` applies Qdrant's IDF modifier and is meant for lexical (TF-only) sparse
        vectors. Learned sparse weights (e.g. BGE-M3) already encode term importance, so they
        must keep the default plain dot-product scoring. Only applies when the collection is
        first created.
        """
        if self._ensured_dims.get(collection_name) == vector_size:
            return

        try:
            exists = await self._client.collection_exists(collection_name)
            if exists:
                info = await self._client.get_collection(collection_name)
                vectors_cfg = info.config.params.vectors
                actual_size: int | None = None
                if isinstance(vectors_cfg, dict) and "dense" in vectors_cfg:
                    actual_size = int(vectors_cfg["dense"].size)
                elif isinstance(vectors_cfg, models.VectorParams):
                    actual_size = int(vectors_cfg.size)
                if actual_size is not None and actual_size != vector_size:
                    raise VectorCollectionDimensionError(
                        collection_name=collection_name,
                        expected=vector_size,
                        actual=actual_size,
                    )
                self._ensured_dims[collection_name] = vector_size
                return

            quant_cfg = (
                models.ScalarQuantization(
                    scalar=models.ScalarQuantizationConfig(
                        type=models.ScalarType.INT8,
                        quantile=0.99,
                        always_ram=self._quantization_always_ram,
                    )
                )
                if self._quantization_enabled
                else None
            )
            # Lexical sparse vectors carry only term frequency; IDF lets rare, discriminative
            # terms (codes, names) outweigh words that appear in most chunks.
            sparse_cfg = (
                {
                    "sparse": models.SparseVectorParams(
                        modifier=models.Modifier.IDF if sparse_idf else None
                    )
                }
                if sparse_enabled
                else None
            )

            await self._client.create_collection(
                collection_name=collection_name,
                vectors_config={
                    "dense": models.VectorParams(
                        size=vector_size,
                        distance=models.Distance.COSINE,
                        on_disk=False,
                    )
                },
                sparse_vectors_config=sparse_cfg,
                hnsw_config=models.HnswConfigDiff(
                    m=self._hnsw_m,
                    ef_construct=self._hnsw_ef_construct,
                ),
                quantization_config=quant_cfg,
            )

            # Local ':memory:' ignores payload indexes with UserWarning; server builds them.
            is_local_memory = (
                type(getattr(self._client, "_client", None)).__name__ == "AsyncQdrantLocal"
            )
            if not is_local_memory:
                for field_name in _KEYWORD_PAYLOAD_FIELDS:
                    await self._client.create_payload_index(
                        collection_name=collection_name,
                        field_name=field_name,
                        field_schema=models.PayloadSchemaType.KEYWORD,
                        wait=True,
                    )
                for field_name in _INTEGER_PAYLOAD_FIELDS:
                    await self._client.create_payload_index(
                        collection_name=collection_name,
                        field_name=field_name,
                        field_schema=models.PayloadSchemaType.INTEGER,
                        wait=True,
                    )
                for field_name in _BOOL_PAYLOAD_FIELDS:
                    await self._client.create_payload_index(
                        collection_name=collection_name,
                        field_name=field_name,
                        field_schema=models.PayloadSchemaType.BOOL,
                        wait=True,
                    )

            self._ensured_dims[collection_name] = vector_size
            _logger.info(
                "Ensured Qdrant collection with hybrid vectors & ACL payload indexes",
                extra={
                    "stage": "vector_collection_init",
                    "result": "ok",
                    "collection_name": collection_name,
                    "vector_size": vector_size,
                    "sparse_enabled": sparse_enabled,
                },
            )
        except VectorCollectionDimensionError:
            raise
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to ensure collection '{collection_name}': {type(exc).__name__}"
            ) from exc

    async def upsert_points(
        self,
        collection_name: str,
        points: Sequence[models.PointStruct],
    ) -> int:
        """Upsert a batch of points idempotently with wait=True."""
        if not points:
            return 0
        try:
            await self._client.upsert(
                collection_name=collection_name,
                points=list(points),
                wait=True,
            )
            return len(points)
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to upsert {len(points)} points into '{collection_name}': "
                f"{type(exc).__name__}"
            ) from exc

    async def collection_exists(self, collection_name: str) -> bool:
        """Return True when the target Qdrant collection already exists."""
        try:
            return bool(await self._client.collection_exists(collection_name))
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to check collection '{collection_name}': {type(exc).__name__}"
            ) from exc

    async def count_points(
        self,
        collection_name: str,
        *,
        document_id: str | None = None,
        version_id: str | None = None,
        space_id: str | None = None,
        index_version: int | None = None,
        exclude_version_id: str | None = None,
        deleted: bool | None = None,
        is_active: bool | None = None,
    ) -> int:
        """Return exact point count matching the given metadata filter."""
        filt = build_version_filter(
            document_id=document_id,
            version_id=version_id,
            space_id=space_id,
            index_version=index_version,
            exclude_version_id=exclude_version_id,
            deleted=deleted,
            is_active=is_active,
        )
        try:
            res = await self._client.count(
                collection_name=collection_name,
                count_filter=filt,
                exact=True,
            )
            return int(res.count)
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to count points in '{collection_name}': {type(exc).__name__}"
            ) from exc

    async def set_payload_by_filter(
        self,
        collection_name: str,
        *,
        payload: Mapping[str, Any],
        document_id: str | None = None,
        version_id: str | None = None,
        space_id: str | None = None,
        index_version: int | None = None,
        exclude_version_id: str | None = None,
    ) -> None:
        """Atomically update payload metadata matching filter without re-embedding."""
        filt = build_version_filter(
            document_id=document_id,
            version_id=version_id,
            space_id=space_id,
            index_version=index_version,
            exclude_version_id=exclude_version_id,
        )
        try:
            await self._client.set_payload(
                collection_name=collection_name,
                payload=dict(payload),
                points=filt,
                wait=True,
            )
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to update payload in '{collection_name}': {type(exc).__name__}"
            ) from exc

    async def delete_by_filter(
        self,
        collection_name: str,
        *,
        document_id: str | None = None,
        version_id: str | None = None,
        space_id: str | None = None,
        exclude_version_id: str | None = None,
    ) -> None:
        """Remove vector points matching filter cleanly."""
        filt = build_version_filter(
            document_id=document_id,
            version_id=version_id,
            space_id=space_id,
            exclude_version_id=exclude_version_id,
        )
        try:
            await self._client.delete(
                collection_name=collection_name,
                points_selector=filt,
                wait=True,
            )
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to delete points from '{collection_name}': {type(exc).__name__}"
            ) from exc

    async def scroll_points(
        self,
        collection_name: str,
        *,
        document_id: str | None = None,
        version_id: str | None = None,
        space_id: str | None = None,
        deleted: bool | None = None,
        limit: int = 256,
        with_vectors: bool = False,
    ) -> list[models.Record]:
        """Inspect matching points cleanly for verification and query helpers."""
        filt = build_version_filter(
            document_id=document_id,
            version_id=version_id,
            space_id=space_id,
            deleted=deleted,
        )
        records, _next_offset = await self._client.scroll(
            collection_name=collection_name,
            scroll_filter=filt,
            limit=limit,
            with_payload=True,
            with_vectors=with_vectors,
        )
        return list(records)

    async def delete_points_by_ids(
        self,
        collection_name: str,
        point_ids: Sequence[str | int],
    ) -> int:
        """Hide and physically delete specific stale point IDs after re-chunking (#238)."""
        ids = list(point_ids)
        if not ids:
            return 0
        selector = models.PointIdsList(points=ids)
        try:
            await self._client.set_payload(
                collection_name=collection_name,
                payload={"deleted": True, "is_active": False},
                points=selector,
                wait=True,
            )
            await self._client.delete(
                collection_name=collection_name,
                points_selector=selector,
                wait=True,
            )
            return len(ids)
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to delete specific points in '{collection_name}': {type(exc).__name__}"
            ) from exc

    async def switch_alias(self, alias_name: str, collection_name: str) -> None:
        """Atomically repoint a Qdrant alias to a newly built collection (#238)."""
        cleaned_alias = alias_name.strip()
        cleaned_col = collection_name.strip()
        if not cleaned_alias or not cleaned_col:
            raise ValueError("alias_name and collection_name must be non-empty")
        if cleaned_alias == cleaned_col:
            return None
        try:
            await self._client.update_collection_aliases(
                change_aliases_operations=[
                    models.CreateAliasOperation(
                        create_alias=models.CreateAlias(
                            collection_name=cleaned_col,
                            alias_name=cleaned_alias,
                        )
                    )
                ]
            )
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to switch Qdrant alias '{cleaned_alias}' -> '{cleaned_col}': "
                f"{type(exc).__name__}"
            ) from exc

    async def resolve_collection_or_alias(self, name: str) -> str | None:
        """Return physical collection name for an alias or direct collection, else None."""
        cleaned = name.strip()
        if not cleaned:
            return None
        try:
            aliases_resp = await self._client.get_aliases()
            for desc in getattr(aliases_resp, "aliases", []):
                if desc.alias_name == cleaned:
                    return str(desc.collection_name)
            if await self._client.collection_exists(cleaned):
                return cleaned
            return None
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to resolve collection or alias '{cleaned}': {type(exc).__name__}"
            ) from exc

    async def delete_collection(self, collection_name: str) -> bool:
        """Delete an obsolete physical collection after blue/green cutover (#238)."""
        try:
            if not await self._client.collection_exists(collection_name):
                self._ensured_dims.pop(collection_name, None)
                return False
            await self._client.delete_collection(collection_name=collection_name)
            self._ensured_dims.pop(collection_name, None)
            return True
        except _QDRANT_TRANSPORT_ERRORS as exc:
            raise VectorStoreWriteError(
                f"Failed to delete collection '{collection_name}': {type(exc).__name__}"
            ) from exc

    async def _query_points_with_retry(
        self,
        *,
        collection_name: str,
        mode: str,
        query: list[float] | models.SparseVector,
        using: str,
        query_filter: models.Filter,
        limit: int,
        search_params: models.SearchParams | None = None,
    ) -> list[models.ScoredPoint]:
        """Run dense or sparse query with one keepalive retry and 404 -> empty list."""
        kwargs: dict[str, Any] = {
            "collection_name": collection_name,
            "query": query,
            "using": using,
            "query_filter": query_filter,
            "limit": max(1, int(limit)),
            "with_payload": True,
            "with_vectors": False,
        }
        if search_params is not None:
            kwargs["search_params"] = search_params

        for attempt in range(2):
            try:
                res = await self._client.query_points(**kwargs)
                return list(res.points)
            except UnexpectedResponse as exc:
                if getattr(exc, "status_code", None) == 404:
                    return []
                raise ContractError(
                    ContractErrorCode.RAG_STORE_UNAVAILABLE,
                    f"Vector store {mode} search failed for '{collection_name}': "
                    f"{redact_credentials(type(exc).__name__)}",
                    retryable=True,
                ) from exc
            except (ResponseHandlingException, OSError, TimeoutError) as exc:
                if attempt == 0:
                    continue
                raise ContractError(
                    ContractErrorCode.RAG_STORE_UNAVAILABLE,
                    f"Vector store {mode} search failed for '{collection_name}': "
                    f"{redact_credentials(type(exc).__name__)}",
                    retryable=True,
                ) from exc
            except ValueError as exc:
                if "not found" in str(exc).lower():
                    return []
                raise ContractError(
                    ContractErrorCode.RAG_STORE_UNAVAILABLE,
                    f"Vector store {mode} search failed for '{collection_name}': "
                    f"{redact_credentials(type(exc).__name__)}",
                    retryable=True,
                ) from exc
        return []  # pragma: no cover

    async def query_dense(
        self,
        collection_name: str,
        *,
        query_vector: Sequence[float],
        query_filter: models.Filter,
        limit: int = 30,
        search_params: models.SearchParams | None = None,
    ) -> list[models.ScoredPoint]:
        """Run nearest-neighbor dense search with ACL filter enforced inside Qdrant (#244)."""
        return await self._query_points_with_retry(
            collection_name=collection_name,
            mode="dense",
            query=list(query_vector),
            using="dense",
            query_filter=query_filter,
            limit=limit,
            search_params=search_params,
        )

    async def query_sparse(
        self,
        collection_name: str,
        *,
        indices: Sequence[int],
        values: Sequence[float],
        query_filter: models.Filter,
        limit: int = 30,
    ) -> list[models.ScoredPoint]:
        """Run sparse vector search with ACL filter enforced inside Qdrant (#245)."""
        if not indices or not values:
            return []
        return await self._query_points_with_retry(
            collection_name=collection_name,
            mode="sparse",
            query=models.SparseVector(
                indices=[int(i) for i in indices],
                values=[float(v) for v in values],
            ),
            using="sparse",
            query_filter=query_filter,
            limit=limit,
        )
