"""Tests for dense retrieval with pre-search ACL enforcement inside Qdrant (#244)."""

from __future__ import annotations

import json
import logging
import math
from uuid import uuid4

import httpx
import pytest
from qdrant_client import models
from qdrant_client.http.exceptions import ResponseHandlingException, UnexpectedResponse

from orvia_rag.contracts import AccessFilter, CitationZone, ContractError, ContractErrorCode
from orvia_rag.query_pipeline.retrieval import DenseRetriever
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _unit_vec(angle: float, dims: int = 8) -> list[float]:
    raw = [math.cos(angle), math.sin(angle)] + [0.0] * (dims - 2)
    norm = math.sqrt(sum(v * v for v in raw))
    return [v / norm for v in raw]


def _make_point(
    *,
    point_id: str,
    vector: list[float],
    school_id: str,
    space_id: str,
    document_id: str,
    school_ids: list[str] | None = None,
    group_ids: list[str] | None = None,
    role_names: list[str] | None = None,
    user_ids: list[str] | None = None,
    deleted: bool = False,
    is_active: bool = True,
    is_published: bool = True,
    language: str = "fr",
    text: str = "Extrait officiel.",
) -> models.PointStruct:
    return models.PointStruct(
        id=point_id,
        vector={"dense": vector},
        payload={
            "chunk_id": point_id,
            "chunk_index": 0,
            "document_id": document_id,
            "version_id": str(uuid4()),
            "document_name": "reglement.pdf",
            "version_number": 2,
            "school_id": school_id,
            "space_id": space_id,
            "school_ids": school_ids if school_ids is not None else [],
            "group_ids": group_ids if group_ids is not None else [],
            "role_ids": [],
            "role_names": role_names if role_names is not None else [],
            "user_ids": user_ids if user_ids is not None else [],
            "is_published": is_published,
            "language": language,
            "page_number": 3,
            "page_or_image_id": "page-3",
            "pages": [3],
            "page_or_image_ids": ["page-3"],
            "block_ids": ["b-3-1"],
            "section_title": "Chapitre 2",
            "is_table": False,
            "zone": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.15},
            "text": text,
            "deleted": deleted,
            "is_active": is_active,
        },
    )


@pytest.mark.asyncio
async def test_adversarial_acl_traps_never_leak_and_never_starve_authorized_hits() -> None:
    store = QdrantVectorStore.in_memory()
    col = "dense_acl_probe_244"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    school_a = str(uuid4())
    school_b = str(uuid4())
    space_a = str(uuid4())
    space_b = str(uuid4())
    group_ok = str(uuid4())
    group_other = str(uuid4())
    user_id = str(uuid4())

    # Query points along angle 0.0 -> traps at angle ~0.01 (cos ~0.9999), authorized at angle 0.5
    # (cos ~0.878). If search fetched top-K before filtering, traps would starve all 3 results.
    query_vec = _unit_vec(0.0)
    authorized_vec = _unit_vec(0.5)
    trap_vec = _unit_vec(0.01)

    auth_doc_ids = {str(uuid4()), str(uuid4()), str(uuid4())}
    points: list[models.PointStruct] = []
    for doc_id in auth_doc_ids:
        points.append(
            _make_point(
                point_id=str(uuid4()),
                vector=authorized_vec,
                school_id=school_a,
                space_id=space_a,
                document_id=doc_id,
                group_ids=[group_ok],
                text="Règle autorisée pour le groupe.",
            )
        )

    # 20 closer unauthorized traps across every violation dimension:
    for idx in range(20):
        kind = idx % 6
        points.append(
            _make_point(
                point_id=str(uuid4()),
                vector=trap_vec,
                school_id=school_b if kind == 0 else school_a,
                space_id=space_b if kind == 1 else space_a,
                document_id=str(uuid4()),
                group_ids=[group_other] if kind == 2 else [],
                role_names=["SCHOOL_ADMIN"] if kind == 3 else [],
                deleted=(kind == 4),
                is_published=(kind != 5),
                text=f"SECRET TRAP {idx}",
            )
        )

    await store.upsert_points(col, points)

    retriever = DenseRetriever(store, default_top_k=3)
    af = AccessFilter(
        user_id=user_id,
        school_ids=[school_a],
        role_names=["STUDENT"],
        group_ids=[group_ok],
        allow_all_schools=False,
    )

    dense_logger = logging.getLogger("orvia_rag.query.retrieval.dense")
    records: list[logging.LogRecord] = []

    class _Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _Capture()
    dense_logger.addHandler(handler)
    try:
        with bind_request_id("req-dense-244"):
            res = await retriever.search(
                collection_names=col,
                query_vector=query_vec,
                access_filter=af,
                space_ids=[space_a],
                top_k=3,
            )
    finally:
        dense_logger.removeHandler(handler)

    assert len(res.candidates) == 3
    assert {c.document_id for c in res.candidates} == auth_doc_ids
    for idx, cand in enumerate(res.candidates):
        assert cand.dense_rank == idx
        assert cand.dense_score is not None
        assert cand.version_number == 2
        assert cand.page_or_image_id == "page-3"
        assert cand.section_title == "Chapitre 2"
        assert cand.block_ids == ("b-3-1",)
        assert isinstance(cand.zone, CitationZone)
        assert "SECRET TRAP" not in cand.text

    formatter = JsonLogFormatter()
    for rec in records:
        line = formatter.format(rec)
        assert "Règle autorisée" not in line
        assert "SECRET TRAP" not in line
        parsed = json.loads(line)
        assert parsed["request_id"] == "req-dense-244"
        assert parsed["access_filter_sha256"]

    await store.aclose()


@pytest.mark.asyncio
async def test_guest_never_retrieves_school_wide_chunks() -> None:
    """Parents and guests only read what is explicitly shared with them (#278)."""
    store = QdrantVectorStore.in_memory()
    col = "dense_guest_278"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    school_id, space_id, guest_id = str(uuid4()), str(uuid4()), str(uuid4())
    school_doc, shared_doc = str(uuid4()), str(uuid4())
    vec = _unit_vec(0.1)

    def point(document_id: str, **grants: list[str]) -> models.PointStruct:
        return _make_point(
            point_id=str(uuid4()),
            vector=vec,
            school_id=school_id,
            space_id=space_id,
            document_id=document_id,
            **grants,  # type: ignore[arg-type]
        )

    await store.upsert_points(
        col, [point(school_doc, school_ids=[school_id]), point(shared_doc, user_ids=[guest_id])]
    )

    async def documents_for(*role_names: str) -> set[str]:
        res = await DenseRetriever(store).search(
            collection_names=col,
            query_vector=vec,
            access_filter=AccessFilter(
                user_id=guest_id, school_ids=[school_id], role_names=list(role_names)
            ),
            space_ids=[space_id],
            top_k=10,
        )
        return {c.document_id for c in res.candidates}

    assert await documents_for("PARENT_GUEST") == {shared_doc}
    # Someone who also works at the school reads the school-wide documents.
    assert await documents_for("PARENT_GUEST", "STAFF") == {school_doc, shared_doc}
    await store.aclose()


@pytest.mark.asyncio
async def test_manager_retrieves_every_published_chunk_of_managed_schools_only() -> None:
    """Document managers read what is shared with others in their schools, never drafts (#281)."""
    store = QdrantVectorStore.in_memory()
    col = "dense_manager_281"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    managed, other, user_id = str(uuid4()), str(uuid4()), str(uuid4())
    group_doc, draft_doc, other_group_doc = str(uuid4()), str(uuid4()), str(uuid4())
    vec = _unit_vec(0.1)

    def point(document_id: str, school_id: str, published: bool = True) -> models.PointStruct:
        made = _make_point(
            point_id=str(uuid4()),
            vector=vec,
            school_id=school_id,
            space_id=str(uuid4()),
            document_id=document_id,
            group_ids=[str(uuid4())],
        )
        assert made.payload is not None
        made.payload["is_published"] = published
        return made

    await store.upsert_points(
        col,
        [
            point(group_doc, managed),
            point(draft_doc, managed, False),
            point(other_group_doc, other),
        ],
    )

    async def documents_for(managed_school_ids: list[str]) -> set[str]:
        res = await DenseRetriever(store).search(
            collection_names=col,
            query_vector=vec,
            access_filter=AccessFilter(
                user_id=user_id,
                school_ids=[managed, other],
                role_names=["STAFF"],
                managed_school_ids=managed_school_ids,
            ),
            top_k=10,
        )
        return {c.document_id for c in res.candidates}

    assert await documents_for([]) == set()
    assert await documents_for([managed]) == {group_doc}
    await store.aclose()


@pytest.mark.asyncio
async def test_dense_retrieval_document_language_filters_empty_acl_and_missing_col() -> None:
    store = QdrantVectorStore.in_memory()
    col = "dense_filters_244"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    school_id = str(uuid4())
    space_id = str(uuid4())
    doc_fr = str(uuid4())
    doc_en = str(uuid4())
    vec = _unit_vec(0.1)

    await store.upsert_points(
        col,
        [
            _make_point(
                point_id=str(uuid4()),
                vector=vec,
                school_id=school_id,
                space_id=space_id,
                document_id=doc_fr,
                school_ids=[school_id],
                language="fr",
            ),
            _make_point(
                point_id=str(uuid4()),
                vector=vec,
                school_id=school_id,
                space_id=space_id,
                document_id=doc_en,
                school_ids=[school_id],
                language="en",
            ),
        ],
    )

    retriever = DenseRetriever(store)
    af = AccessFilter(
        user_id=str(uuid4()),
        school_ids=[school_id],
        role_names=["STUDENT"],
        group_ids=[],
    )

    lang_res = await retriever.search(
        collection_names=col,
        query_vector=vec,
        access_filter=af,
        languages=["en"],
    )
    assert [c.document_id for c in lang_res.candidates] == [doc_en]

    doc_res = await retriever.search(
        collection_names=col,
        query_vector=vec,
        access_filter=af,
        document_ids=[doc_fr],
    )
    assert [c.document_id for c in doc_res.candidates] == [doc_fr]

    # Empty access filter -> never searches, returns 0 hits.
    empty_af = AccessFilter(
        user_id=str(uuid4()),
        school_ids=[],
        role_names=[],
        group_ids=[],
        allow_all_schools=False,
    )
    empty_res = await retriever.search(
        collection_names=col,
        query_vector=vec,
        access_filter=empty_af,
    )
    assert empty_res.candidates == ()

    # Missing collection -> safe empty result instead of crash.
    missing_res = await retriever.search(
        collection_names="nonexistent_col",
        query_vector=vec,
        access_filter=af,
    )
    assert missing_res.candidates == ()

    # Timeout -> canonical RAG_TIMEOUT ContractError.
    class _SlowStore(QdrantVectorStore):
        async def query_dense(self, *args: object, **kwargs: object) -> list[models.ScoredPoint]:
            del args, kwargs
            import asyncio

            await asyncio.sleep(0.5)
            return []

    slow_retriever = DenseRetriever(_SlowStore(store.client), timeout_seconds=0.1)
    with pytest.raises(ContractError) as exc_to:
        await slow_retriever.search(
            collection_names=col,
            query_vector=vec,
            access_filter=af,
        )
    assert exc_to.value.error_code == ContractErrorCode.RAG_TIMEOUT

    await store.aclose()


@pytest.mark.asyncio
async def test_qdrant_query_retries_keepalive_handles_404_and_maps_unavailable() -> None:
    """Transient HTTP disconnects retry once; repeated failures return RAG_STORE_UNAVAILABLE."""

    class _FakeClient:
        def __init__(self, outcomes: list[object]) -> None:
            self._outcomes = list(outcomes)
            self.calls = 0

        async def query_points(self, **kwargs: object) -> object:
            del kwargs
            self.calls += 1
            outcome = self._outcomes.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

    from orvia_rag.stores.vector_store.qdrant_store import build_access_qdrant_filter

    af = AccessFilter(user_id=str(uuid4()), school_ids=[str(uuid4())])
    acl_filter = build_access_qdrant_filter(access_filter=af)
    hit = models.ScoredPoint(id=str(uuid4()), version=1, score=0.9, payload={"chunk_id": "c1"})
    ok_res = type("_Res", (), {"points": [hit]})()

    # 1. Single ResponseHandlingException succeeds on retry without raising.
    retry_client = _FakeClient([ResponseHandlingException(RuntimeError("disconnect")), ok_res])
    retry_store = QdrantVectorStore(retry_client)  # type: ignore[arg-type]
    pts = await retry_store.query_dense("col", query_vector=[1.0, 0.0], query_filter=acl_filter)
    assert len(pts) == 1
    assert retry_client.calls == 2

    # 2. HTTP 404 returns empty list cleanly (no redundant collection_exists call).
    missing_client = _FakeClient(
        [
            UnexpectedResponse(
                status_code=404,
                reason_phrase="Not Found",
                content=b"not found",
                headers=httpx.Headers({}),
            )
        ]
    )
    missing_store = QdrantVectorStore(missing_client)  # type: ignore[arg-type]
    missing_pts = await missing_store.query_sparse(
        "col", indices=[1], values=[0.5], query_filter=acl_filter
    )
    assert missing_pts == []
    assert missing_client.calls == 1

    # 3. Persistent ResponseHandlingException maps to canonical retryable RAG_STORE_UNAVAILABLE.
    failing_client = _FakeClient(
        [
            ResponseHandlingException(RuntimeError("disconnect-1")),
            ResponseHandlingException(RuntimeError("disconnect-2")),
        ]
    )
    failing_store = QdrantVectorStore(failing_client)  # type: ignore[arg-type]
    with pytest.raises(ContractError) as exc_unavail:
        await failing_store.query_dense("col", query_vector=[1.0, 0.0], query_filter=acl_filter)
    assert exc_unavail.value.error_code == ContractErrorCode.RAG_STORE_UNAVAILABLE
    assert exc_unavail.value.retryable is True
    assert failing_client.calls == 2
