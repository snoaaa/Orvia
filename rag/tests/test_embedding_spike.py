"""Unit tests for #209 multilingual embedding evaluation helpers."""

from __future__ import annotations

import importlib.util
import struct
import sys
import zipfile
from pathlib import Path

from orvia_rag.eval.corpus import load_sample_corpus

_SPIKE_PATH = Path(__file__).resolve().parents[1] / "eval" / "embedding_spike.py"
_SPEC = importlib.util.spec_from_file_location("embedding_spike", _SPIKE_PATH)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules["embedding_spike"] = _MOD
_SPEC.loader.exec_module(_MOD)


def test_build_corpus_eval_chunks_preserves_provenance() -> None:
    bundle = load_sample_corpus()
    pages = _MOD.build_corpus_eval_chunks(bundle, granularity="page")
    chunks = _MOD.build_corpus_eval_chunks(bundle, granularity="chunk")

    assert len(pages) == sum(d.page_count for d in bundle.documents) == 34
    assert len(chunks) > len(pages)
    assert all(c.document_id and c.page_or_image_id and c.text for c in chunks)


def test_sparse_dot_and_rrf_scoring() -> None:
    assert _MOD.sparse_dot({10: 0.5, 20: 1.5}, {20: 2.0, 30: 4.0}) == 3.0
    assert _MOD.sparse_dot({}, {20: 2.0}) == 0.0

    fused = _MOD.reciprocal_rank_fusion(
        [
            [("doc_a", 0.9), ("doc_b", 0.7)],
            [("doc_b", 5.0), ("doc_c", 4.0)],
        ],
        k=60,
    )
    assert fused[0][0] == "doc_b"
    assert fused[0][1] > fused[1][1]


def test_score_retrieval_metrics_and_fr_to_en_slice() -> None:
    bundle = load_sample_corpus()
    docs_lang = {d.document_id: d.language for d in bundle.documents}
    chunks = _MOD.build_corpus_eval_chunks(bundle, granularity="page")

    # Test lexical BM25 sparse retrieval deterministically without downloading weights.
    corpus_sp, query_sp = _MOD.compute_lexical_bm25_sparse(
        [c.text for c in chunks],
        [q.question for q in bundle.questions],
    )
    report = _MOD.score_retrieval_metrics(
        bundle.questions,
        chunks,
        query_dense=None,
        corpus_dense=None,
        query_sparse=query_sp,
        corpus_sparse=corpus_sp,
        mode="sparse",
        docs_language_map=docs_lang,
    )
    assert report["overall"]["count"] == 83
    assert report["fr_to_en_cross_lang"]["count"] == 6
    assert report["overall"]["recall_at_10"] > 0.70
    # Cross-language FR->EN specifically shows lexical limitation vs multilingual dense embeddings.
    assert report["fr_to_en_cross_lang"]["recall_at_10"] < report["english_queries"]["recall_at_10"]


def test_load_bge_m3_sparse_linear_parses_float16_zip(tmp_path: Path) -> None:
    pt_path = tmp_path / "sparse_linear.pt"
    weights = [float(i % 7) * 0.125 for i in range(1024)]
    bias = 0.25
    with zipfile.ZipFile(pt_path, "w") as zf:
        zf.writestr("sparse_linear/data/0", struct.pack("<1024e", *weights))
        zf.writestr("sparse_linear/data/1", struct.pack("<1e", bias))

    loaded_w, loaded_b = _MOD.load_bge_m3_sparse_linear(pt_path)
    assert len(loaded_w) == 1024
    assert abs(loaded_w[3] - 0.375) < 1e-3
    assert abs(loaded_b - 0.25) < 1e-3
