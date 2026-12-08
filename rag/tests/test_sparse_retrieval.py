"""Tests for bilingual FR/EN sparse retrieval and pre-search ACL enforcement (#245)."""

from __future__ import annotations

import asyncio
import json
import logging
from uuid import uuid4

import pytest
from qdrant_client import models

from orvia_rag.contracts import AccessFilter, ContractError, ContractErrorCode
from orvia_rag.indexing_pipeline.chunk_embedding.models import SparseVector
from orvia_rag.query_pipeline.retrieval import BilingualSparseAnalyzer, SparseRetriever
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _make_sparse_point(
    *,
    point_id: str,
    text: str,
    analyzer: BilingualSparseAnalyzer,
    school_id: str,
    space_id: str,
    document_id: str,
    language: str = "fr",
    school_ids: list[str] | None = None,
    group_ids: list[str] | None = None,
    role_names: list[str] | None = None,
    user_ids: list[str] | None = None,
    deleted: bool = False,
    is_active: bool = True,
    is_published: bool = True,
) -> models.PointStruct:
    sparse_vec = analyzer.to_sparse_vector(text, language=language)
    return models.PointStruct(
        id=point_id,
        vector={
            "dense": [0.1, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            "sparse": models.SparseVector(
                indices=list(sparse_vec.indices),
                values=list(sparse_vec.values),
            ),
        },
        payload={
            "chunk_id": point_id,
            "chunk_index": 0,
            "document_id": document_id,
            "version_id": str(uuid4()),
            "document_name": f"{document_id}.pdf",
            "version_number": 1,
            "school_id": school_id,
            "space_id": space_id,
            "school_ids": school_ids if school_ids is not None else [],
            "group_ids": group_ids if group_ids is not None else [],
            "role_ids": [],
            "role_names": role_names if role_names is not None else [],
            "user_ids": user_ids if user_ids is not None else [],
            "is_published": is_published,
            "language": language,
            "page_number": 1,
            "page_or_image_id": "page-1",
            "pages": [1],
            "page_or_image_ids": ["page-1"],
            "block_ids": ["b-1-1"],
            "section_title": "Section",
            "is_table": False,
            "zone": {"x": 0.1, "y": 0.2, "width": 0.7, "height": 0.2},
            "text": text,
            "deleted": deleted,
            "is_active": is_active,
        },
    )


@pytest.mark.asyncio
async def test_french_accent_folding_and_stemming_yield_identical_results() -> None:
    store = QdrantVectorStore.in_memory()
    analyzer = BilingualSparseAnalyzer()
    col = "sparse_fr_accents_245"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    school_id = str(uuid4())
    space_id = str(uuid4())
    doc_target = str(uuid4())
    doc_other = str(uuid4())
    acl = AccessFilter(user_id=str(uuid4()), school_ids=[school_id])

    await store.upsert_points(
        col,
        [
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Chaque élève inscrit reçoit un badge nominatif.",
                analyzer=analyzer,
                school_id=school_id,
                space_id=space_id,
                document_id=doc_target,
                school_ids=[school_id],
                language="fr",
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Les horaires d'ouverture du gymnase sont le samedi.",
                analyzer=analyzer,
                school_id=school_id,
                space_id=space_id,
                document_id=doc_other,
                school_ids=[school_id],
                language="fr",
            ),
        ],
    )

    retriever = SparseRetriever(store, analyzer=analyzer)
    res_accented = await retriever.search(
        collection_names=col,
        access_filter=acl,
        query_text="élève",
        language="fr",
    )
    res_plain = await retriever.search(
        collection_names=col,
        access_filter=acl,
        query_text="eleve",
        language="fr",
    )
    res_plural = await retriever.search(
        collection_names=col,
        access_filter=acl,
        query_text="élèves",
        language="fr",
    )

    assert len(res_accented.candidates) == 1
    assert res_accented.candidates[0].document_id == doc_target
    assert [c.chunk_id for c in res_accented.candidates] == [
        c.chunk_id for c in res_plain.candidates
    ]
    assert [c.chunk_id for c in res_accented.candidates] == [
        c.chunk_id for c in res_plural.candidates
    ]
    assert res_accented.candidates[0].score == pytest.approx(res_plain.candidates[0].score)
    assert res_accented.candidates[0].score == pytest.approx(res_plural.candidates[0].score)


@pytest.mark.asyncio
async def test_bilingual_stemming_and_exact_codes_rank_first() -> None:
    store = QdrantVectorStore.in_memory()
    analyzer = BilingualSparseAnalyzer()
    col = "sparse_codes_245"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    school_id = str(uuid4())
    space_id = str(uuid4())
    acl = AccessFilter(user_id=str(uuid4()), school_ids=[school_id])

    code_doc = str(uuid4())
    prose_doc = str(uuid4())
    borrow_doc = str(uuid4())

    await store.upsert_points(
        col,
        [
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Maintenance procedure for code PUMP-402 requires pressure inspection.",
                analyzer=analyzer,
                school_id=school_id,
                space_id=space_id,
                document_id=code_doc,
                school_ids=[school_id],
                language="en",
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="General maintenance guide for campus equipment, pumps, and boilers.",
                analyzer=analyzer,
                school_id=school_id,
                space_id=space_id,
                document_id=prose_doc,
                school_ids=[school_id],
                language="en",
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Pour emprunter un manuel à la bibliothèque, présentez la carte.",
                analyzer=analyzer,
                school_id=school_id,
                space_id=space_id,
                document_id=borrow_doc,
                school_ids=[school_id],
                language="fr",
            ),
        ],
    )

    retriever = SparseRetriever(store, analyzer=analyzer)
    code_res = await retriever.search(
        collection_names=col,
        access_filter=acl,
        query_text="maintenance PUMP-402",
        language="en",
    )
    assert code_res.candidates
    assert code_res.candidates[0].document_id == code_doc
    assert code_res.candidates[0].sparse_rank == 0

    stem_res = await retriever.search(
        collection_names=col,
        access_filter=acl,
        query_text="emprunt bibliotheque",
        language="fr",
    )
    assert len(stem_res.candidates) == 1
    assert stem_res.candidates[0].document_id == borrow_doc

    stopword_only = await retriever.search(
        collection_names=col,
        access_filter=acl,
        query_text="le la les de des the and of",
    )
    assert stopword_only.candidates == ()


@pytest.mark.asyncio
async def test_sparse_retrieval_enforces_pre_search_acls_and_filters() -> None:
    store = QdrantVectorStore.in_memory()
    analyzer = BilingualSparseAnalyzer()
    col = "sparse_acl_245"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    school_a = str(uuid4())
    school_b = str(uuid4())
    space_a = str(uuid4())
    space_b = str(uuid4())
    group_ok = str(uuid4())
    group_denied = str(uuid4())
    user_id = str(uuid4())

    doc_allowed = str(uuid4())
    doc_traps = {
        "wrong_school": str(uuid4()),
        "wrong_group": str(uuid4()),
        "deleted": str(uuid4()),
        "inactive": str(uuid4()),
        "unpublished": str(uuid4()),
        "space_b": str(uuid4()),
    }

    await store.upsert_points(
        col,
        [
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Procédure SEC-2026-01 valide et autorisée.",
                analyzer=analyzer,
                school_id=school_a,
                space_id=space_a,
                document_id=doc_allowed,
                group_ids=[group_ok],
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Procédure SEC-2026-01 confidentielle autre école SEC-2026-01.",
                analyzer=analyzer,
                school_id=school_b,
                space_id=space_a,
                document_id=doc_traps["wrong_school"],
                school_ids=[school_b],
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Procédure SEC-2026-01 autre groupe SEC-2026-01.",
                analyzer=analyzer,
                school_id=school_a,
                space_id=space_a,
                document_id=doc_traps["wrong_group"],
                group_ids=[group_denied],
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Procédure SEC-2026-01 supprimée SEC-2026-01.",
                analyzer=analyzer,
                school_id=school_a,
                space_id=space_a,
                document_id=doc_traps["deleted"],
                school_ids=[school_a],
                deleted=True,
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Procédure SEC-2026-01 inactive SEC-2026-01.",
                analyzer=analyzer,
                school_id=school_a,
                space_id=space_a,
                document_id=doc_traps["inactive"],
                school_ids=[school_a],
                is_active=False,
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Procédure SEC-2026-01 brouillon SEC-2026-01.",
                analyzer=analyzer,
                school_id=school_a,
                space_id=space_a,
                document_id=doc_traps["unpublished"],
                school_ids=[school_a],
                is_published=False,
            ),
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Procédure SEC-2026-01 espace B.",
                analyzer=analyzer,
                school_id=school_a,
                space_id=space_b,
                document_id=doc_traps["space_b"],
                school_ids=[school_a],
                language="en",
            ),
        ],
    )

    acl = AccessFilter(user_id=user_id, school_ids=[school_a], group_ids=[group_ok])
    retriever = SparseRetriever(store, analyzer=analyzer)
    result = await retriever.search(
        collection_names=col,
        access_filter=acl,
        query_text="SEC-2026-01",
        space_ids=[space_a],
        languages=["fr"],
        top_k=5,
    )

    assert [c.document_id for c in result.candidates] == [doc_allowed]


@pytest.mark.asyncio
async def test_sparse_retrieval_handles_empty_acl_model_vector_timeout_and_privacy(
    caplog: pytest.LogCaptureFixture,
) -> None:
    store = QdrantVectorStore.in_memory()
    retriever = SparseRetriever(store, timeout_seconds=0.1)

    called = False
    original = store.query_sparse

    async def _tracked_query_sparse(*args: object, **kwargs: object) -> list[models.ScoredPoint]:
        nonlocal called
        called = True
        return await original(*args, **kwargs)  # type: ignore[arg-type]

    store.query_sparse = _tracked_query_sparse  # type: ignore[method-assign]

    empty_res = await retriever.search(
        collection_names="col",
        access_filter=AccessFilter(user_id=str(uuid4())),
        query_text="PUMP-402",
    )
    assert called is False
    assert empty_res.candidates == ()

    col = "sparse_timeout_245"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)
    acl = AccessFilter(user_id=str(uuid4()), school_ids=[str(uuid4())])
    analyzer = BilingualSparseAnalyzer()
    await store.upsert_points(
        col,
        [
            _make_sparse_point(
                point_id=str(uuid4()),
                text="Secret excerpt LIB-707 internal notes.",
                analyzer=analyzer,
                school_id=acl.school_ids[0],
                space_id=str(uuid4()),
                document_id=str(uuid4()),
                school_ids=list(acl.school_ids),
            )
        ],
    )

    # Restore original and verify precomputed sparse_vector + privacy redaction in logs
    store.query_sparse = original  # type: ignore[method-assign]
    model_vec: SparseVector = analyzer.to_sparse_vector("LIB-707")
    caplog.set_level(logging.INFO, logger="orvia_rag.query.retrieval.sparse")
    with bind_request_id("req-sparse-privacy-245"):
        ok_res = await retriever.search(
            collection_names=col,
            access_filter=acl,
            sparse_vector=model_vec,
        )
    assert len(ok_res.candidates) == 1

    formatter = JsonLogFormatter()
    serialized = "\n".join(
        formatter.format(rec) for rec in caplog.records if rec.name.startswith("orvia_rag")
    )
    parsed = [json.loads(line) for line in serialized.splitlines() if line.strip()]
    assert parsed
    assert "Secret excerpt" not in serialized
    assert "LIB-707" not in serialized
    assert parsed[-1]["request_id"] == "req-sparse-privacy-245"
    assert parsed[-1]["access_filter_sha256"]

    async def _slow_query(*args: object, **kwargs: object) -> list[models.ScoredPoint]:
        await asyncio.sleep(0.5)
        return []

    store.query_sparse = _slow_query  # type: ignore[method-assign]
    with pytest.raises(ContractError) as exc_info:
        await retriever.search(
            collection_names=col,
            access_filter=acl,
            query_text="LIB-707",
        )
    assert exc_info.value.error_code is ContractErrorCode.RAG_TIMEOUT
