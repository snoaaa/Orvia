"""Tests for dense-weighted hybrid RRF retrieval fusion (#246)."""

from __future__ import annotations

import asyncio
import logging
import math
import time
from uuid import uuid4

import pytest
from qdrant_client import models

from orvia_rag.contracts import AccessFilter, CitationZone
from orvia_rag.query_pipeline.retrieval import (
    BilingualSparseAnalyzer,
    DenseRetriever,
    HybridFusionRetriever,
    RetrievedChunkCandidate,
    SparseRetriever,
    fuse_dense_and_sparse_rrf,
)
from orvia_rag.stores.vector_store.qdrant_store import QdrantVectorStore
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id


def _unit_vec(angle: float, dims: int = 8) -> list[float]:
    raw = [math.cos(angle), math.sin(angle)] + [0.0] * (dims - 2)
    norm = math.sqrt(sum(v * v for v in raw))
    return [v / norm for v in raw]


def _make_cand(
    chunk_id: str,
    score: float,
    *,
    channel: str = "dense",
    sub_query_indices: tuple[int, ...] = (),
) -> RetrievedChunkCandidate:
    return RetrievedChunkCandidate(
        chunk_id=chunk_id,
        score=score,
        document_id=str(uuid4()),
        version_id=str(uuid4()),
        document_name="doc.pdf",
        version_number=1,
        school_id=str(uuid4()),
        space_id=str(uuid4()),
        language="fr",
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("b-1",),
        section_title="Section",
        is_table=False,
        chunk_index=0,
        zone=CitationZone(x=0.1, y=0.1, width=0.5, height=0.2),
        text=f"Passage {chunk_id}",
        dense_score=score if channel == "dense" else None,
        sparse_score=score if channel == "sparse" else None,
        sub_query_indices=sub_query_indices,
    )


def test_rrf_ranks_dual_hits_first_dedupes_and_preserves_channel_scores() -> None:
    dense = [
        _make_cand("dense-only-top", 0.96, channel="dense", sub_query_indices=(0,)),
        _make_cand("dual-hit", 0.89, channel="dense", sub_query_indices=(0,)),
        _make_cand("dense-third", 0.80, channel="dense"),
    ]
    sparse = [
        _make_cand("sparse-only-top", 6.20, channel="sparse"),
        _make_cand("dual-hit", 5.40, channel="sparse", sub_query_indices=(1,)),
        _make_cand("sparse-only-top", 4.10, channel="sparse"),  # duplicate in same channel
    ]

    fused = fuse_dense_and_sparse_rrf(
        dense_candidates=dense,
        sparse_candidates=sparse,
        rrf_k=60,
        dense_weight=0.70,
        sparse_weight=0.30,
        top_k=10,
    )

    ids = [c.chunk_id for c in fused]
    assert len(ids) == len(set(ids))
    assert ids[0] == "dual-hit"
    assert ids[1] == "dense-only-top"
    assert ids[2] == "dense-third"
    assert ids[3] == "sparse-only-top"

    dual = fused[0]
    expected_dual = round(0.70 / 62 + 0.30 / 62, 8)
    assert dual.fused_score == pytest.approx(expected_dual)
    assert dual.score == pytest.approx(expected_dual)
    assert dual.dense_score == pytest.approx(0.89)
    assert dual.sparse_score == pytest.approx(5.40)
    assert dual.dense_rank == 1
    assert dual.sparse_rank == 1
    assert dual.sub_query_indices == (0, 1)


def test_dense_weighted_fusion_preserves_fr_en_recall_over_equal_rrf() -> None:
    # Simulate FR->EN retrieval: EN semantic target ranks #2 in dense (absent in sparse),
    # while partial FR keyword hits rank top in sparse only. Naive 50/50 RRF promotes sparse-only #1
    # ahead of dense #2; dense-weighted 0.70/0.30 keeps the FR->EN target ahead.
    dense = [
        _make_cand("fr-general-dense-1", 0.91, channel="dense"),
        _make_cand("en-target-crosslingual", 0.89, channel="dense"),
    ]
    sparse = [
        _make_cand("fr-noisy-keyword-hit", 8.5, channel="sparse"),
    ]

    naive_50_50 = fuse_dense_and_sparse_rrf(
        dense_candidates=dense,
        sparse_candidates=sparse,
        rrf_k=60,
        dense_weight=0.50,
        sparse_weight=0.50,
        top_k=2,
    )
    weighted_70_30 = fuse_dense_and_sparse_rrf(
        dense_candidates=dense,
        sparse_candidates=sparse,
        rrf_k=60,
        dense_weight=0.70,
        sparse_weight=0.30,
        top_k=2,
    )

    assert "en-target-crosslingual" not in [c.chunk_id for c in naive_50_50[:2]] or (
        naive_50_50[0].chunk_id == "fr-general-dense-1"
        and naive_50_50[1].chunk_id == "fr-noisy-keyword-hit"
    )
    assert [c.chunk_id for c in weighted_70_30] == [
        "fr-general-dense-1",
        "en-target-crosslingual",
    ]


@pytest.mark.asyncio
async def test_hybrid_retriever_runs_parallel_enforces_acls_and_redacts_logs(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = QdrantVectorStore.in_memory()
    analyzer = BilingualSparseAnalyzer()
    col = "hybrid_acl_246"
    await store.ensure_collection(col, vector_size=8, sparse_enabled=True)

    school_ok = str(uuid4())
    school_denied = str(uuid4())
    space_ok = str(uuid4())
    doc_both = str(uuid4())
    doc_dense_only = str(uuid4())
    doc_trap = str(uuid4())

    def _point(doc_id: str, text: str, vec: list[float], school_id: str) -> models.PointStruct:
        sv = analyzer.to_sparse_vector(text)
        cid = str(uuid4())
        return models.PointStruct(
            id=cid,
            vector={
                "dense": vec,
                "sparse": models.SparseVector(indices=list(sv.indices), values=list(sv.values)),
            },
            payload={
                "chunk_id": cid,
                "chunk_index": 0,
                "document_id": doc_id,
                "version_id": str(uuid4()),
                "document_name": "handbook.pdf",
                "version_number": 1,
                "school_id": school_id,
                "space_id": space_ok,
                "school_ids": [school_id],
                "group_ids": [],
                "role_ids": [],
                "role_names": [],
                "user_ids": [],
                "is_published": True,
                "language": "fr",
                "page_number": 1,
                "page_or_image_id": "page-1",
                "pages": [1],
                "page_or_image_ids": ["page-1"],
                "block_ids": ["b-1"],
                "section_title": "Sec",
                "is_table": False,
                "zone": {"x": 0.1, "y": 0.1, "width": 0.8, "height": 0.2},
                "text": text,
                "deleted": False,
                "is_active": True,
            },
        )

    await store.upsert_points(
        col,
        [
            _point(doc_both, "Règlement CODE-999 badges étudiants.", _unit_vec(0.1), school_ok),
            _point(doc_dense_only, "Accès général au campus.", _unit_vec(0.05), school_ok),
            _point(
                doc_trap,
                "Règlement CODE-999 secret autre école.",
                _unit_vec(0.0),
                school_denied,
            ),
        ],
    )

    dense_ret = DenseRetriever(store)
    sparse_ret = SparseRetriever(store, analyzer=analyzer)

    orig_dense = dense_ret.search
    orig_sparse = sparse_ret.search

    async def _delayed_dense(**kwargs: object) -> object:
        await asyncio.sleep(0.08)
        return await orig_dense(**kwargs)  # type: ignore[arg-type]

    async def _delayed_sparse(**kwargs: object) -> object:
        await asyncio.sleep(0.08)
        return await orig_sparse(**kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(dense_ret, "search", _delayed_dense)
    monkeypatch.setattr(sparse_ret, "search", _delayed_sparse)

    hybrid = HybridFusionRetriever(dense_retriever=dense_ret, sparse_retriever=sparse_ret)
    acl = AccessFilter(user_id=str(uuid4()), school_ids=[school_ok])

    caplog.set_level(logging.INFO, logger="orvia_rag.query.retrieval.fusion")
    started = time.perf_counter()
    with bind_request_id("req-hybrid-246"):
        result = await hybrid.search(
            collection_names=col,
            access_filter=acl,
            query_vector=_unit_vec(0.08),
            query_text="Secret query CODE-999",
            space_ids=[space_ok],
            top_k=5,
        )
    wall_s = time.perf_counter() - started

    assert wall_s < 0.14  # ran concurrently (~0.08s), not sequentially (~0.16s)
    returned_docs = [c.document_id for c in result.candidates]
    assert doc_trap not in returned_docs
    assert returned_docs[0] == doc_both
    assert result.both_channels_count == 1
    assert len(returned_docs) == len(set(returned_docs))

    formatter = JsonLogFormatter()
    serialized = "\n".join(
        formatter.format(rec) for rec in caplog.records if rec.name.startswith("orvia_rag")
    )
    assert "Secret query" not in serialized
    assert "CODE-999" not in serialized
    assert "req-hybrid-246" in serialized

    empty = await hybrid.search(
        collection_names=col,
        access_filter=AccessFilter(user_id=str(uuid4())),
        query_vector=_unit_vec(0.0),
        query_text="CODE-999",
    )
    assert empty.candidates == ()
