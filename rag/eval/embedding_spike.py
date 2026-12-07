"""Comparative multilingual embedding model spike harness (#209, §2.3, §4.4).

Adapts RAGFlow's multi-representation retrieval architecture (``BAAI/bge-m3`` dense +
learned sparse lexical weights + Reciprocal Rank Fusion) using lightweight pure-ONNX
inference so CPU/RAM/disk footprint, Recall@5/Recall@10, and cross-language (FR->EN)
performance are measured cleanly without heavy framework dependencies.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import struct
import sys
import time
import zipfile
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

if sys.platform != "win32":  # pragma: no cover
    import resource
else:
    resource = None

from orvia_rag.eval.corpus import CorpusQuestion, SampleCorpusBundle, load_sample_corpus

_RRF_K = 60


@dataclass(frozen=True)
class EvalChunk:
    """One indexed retrieval unit preserving #207 document/page provenance."""

    chunk_id: str
    document_id: str
    page_or_image_id: str
    language: str
    title: str
    text: str


class RetrievalEncoder(Protocol):
    """Protocol for dense and optional sparse embedding models evaluated in #209."""

    name: str
    dimensions: int
    supports_sparse: bool

    def encode_corpus(
        self, texts: list[str]
    ) -> tuple[list[list[float]], list[dict[int, float]] | None]: ...

    def encode_queries(
        self, texts: list[str]
    ) -> tuple[list[list[float]], list[dict[int, float]] | None]: ...


def load_bge_m3_sparse_linear(pt_path: Path) -> tuple[list[float], float]:
    """Read BGE-M3 Linear(1024, 1) sparse weights from PyTorch zip storage without torch."""
    with zipfile.ZipFile(pt_path, "r") as zf:
        raw_weight = zf.read("sparse_linear/data/0")
        raw_bias = zf.read("sparse_linear/data/1")
    if len(raw_weight) != 2048:
        raise ValueError(
            f"Expected 2048 bytes (1024 float16) sparse weights, got {len(raw_weight)}"
        )
    weights = list(struct.unpack("<1024e", raw_weight))
    bias_val = float(struct.unpack("<e", raw_bias[:2])[0])
    return (weights, bias_val)


def build_corpus_eval_chunks(
    bundle: SampleCorpusBundle,
    *,
    granularity: str = "chunk",
) -> list[EvalChunk]:
    """Construct retrieval units from #207 corpus documents.

    ``page`` yields 1 chunk per corpus page (34 units).
    ``chunk`` splits multi-line paragraphs and table sections while retaining document/page
    headers (RAGFlow naive-chunk title provenance pattern), creating finer competition
    across pages (~110-135 chunks).
    """
    chunks: list[EvalChunk] = []
    for doc in bundle.documents:
        for page in doc.pages:
            if granularity == "page":
                full = f"{doc.title}\n{page.text}"
                chunks.append(
                    EvalChunk(
                        chunk_id=f"{doc.document_id}:{page.page_or_image_id}:p0",
                        document_id=doc.document_id,
                        page_or_image_id=page.page_or_image_id,
                        language=doc.language,
                        title=doc.title,
                        text=full,
                    )
                )
                continue

            raw_lines = [line.strip() for line in page.text.splitlines() if line.strip()]
            heading = raw_lines[0] if raw_lines else doc.title
            if len(raw_lines) <= 1:
                chunks.append(
                    EvalChunk(
                        chunk_id=f"{doc.document_id}:{page.page_or_image_id}:c0",
                        document_id=doc.document_id,
                        page_or_image_id=page.page_or_image_id,
                        language=doc.language,
                        title=doc.title,
                        text=f"{doc.title} | {heading}",
                    )
                )
                continue

            for idx, line in enumerate(raw_lines[1:]):
                chunks.append(
                    EvalChunk(
                        chunk_id=f"{doc.document_id}:{page.page_or_image_id}:c{idx}",
                        document_id=doc.document_id,
                        page_or_image_id=page.page_or_image_id,
                        language=doc.language,
                        title=doc.title,
                        text=f"{doc.title} — {heading}\n{line}",
                    )
                )
    return chunks


def normalize_dense_rows(matrix: Any) -> Any:
    """L2-normalize a 2D numpy float matrix row-wise with zero-norm protection."""
    import numpy as np  # type: ignore[import-not-found,unused-ignore]

    arr = np.asarray(matrix, dtype=np.float32)
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    norms = np.where(norms > 1e-12, norms, 1.0)
    return arr / norms


def sparse_dot(query_weights: dict[int, float], doc_weights: dict[int, float]) -> float:
    """Compute inner product between two token-ID -> weight sparse lexical maps."""
    if not query_weights or not doc_weights:
        return 0.0
    if len(query_weights) > len(doc_weights):
        query_weights, doc_weights = doc_weights, query_weights
    return float(
        sum(w * doc_weights[tid] for tid, w in query_weights.items() if tid in doc_weights)
    )


def reciprocal_rank_fusion(
    ranked_lists: list[list[tuple[str, float]]],
    *,
    k: int = _RRF_K,
) -> list[tuple[str, float]]:
    """Fuse arbitrary ranked (doc_id, score) lists via RRF matching RAGFlow/Qdrant hybrid."""
    fused: dict[str, float] = {}
    for ranked in ranked_lists:
        for rank_idx, (item_id, _score) in enumerate(ranked, start=1):
            fused[item_id] = fused.get(item_id, 0.0) + 1.0 / (k + rank_idx)
    return sorted(fused.items(), key=lambda pair: (-pair[1], pair[0]))


def min_max_normalize_scores(scores: list[tuple[str, float]]) -> dict[str, float]:
    """Scale retrieval scores linearly into [0, 1] for hybrid weighted combination."""
    if not scores:
        return {}
    vals = [s for _, s in scores]
    lo = min(vals)
    hi = max(vals)
    span = hi - lo
    if span <= 1e-12:
        return {item_id: (1.0 if s > 0.0 else 0.0) for item_id, s in scores}
    return {item_id: (s - lo) / span for item_id, s in scores}


def _dedupe_ranked_pages(
    chunk_scores: list[tuple[EvalChunk, float]],
) -> list[tuple[tuple[str, str], float]]:
    """Deduplicate chunk scores to unique (document_id, page_or_image_id) using max score."""
    best: dict[tuple[str, str], float] = {}
    for chunk, score in chunk_scores:
        key = (chunk.document_id, chunk.page_or_image_id)
        if key not in best or score > best[key]:
            best[key] = score
    return sorted(best.items(), key=lambda pair: (-pair[1], pair[0]))


def score_retrieval_metrics(
    questions: list[CorpusQuestion],
    chunks: list[EvalChunk],
    query_dense: list[list[float]] | None,
    corpus_dense: list[list[float]] | None,
    query_sparse: list[dict[int, float]] | None = None,
    corpus_sparse: list[dict[int, float]] | None = None,
    *,
    mode: str = "dense",
    docs_language_map: Mapping[str, str] | None = None,
    dense_weight: float = 0.65,
) -> dict[str, Any]:
    """Compute Recall@1, Recall@5, Recall@10, and MRR@10 across #207 corpus splits."""
    chunk_ids = [c.chunk_id for c in chunks]
    chunk_by_id = {c.chunk_id: c for c in chunks}

    dense_mat: Any = None
    doc_mat: Any = None
    if query_dense is not None and corpus_dense is not None:
        dense_mat = normalize_dense_rows(query_dense)
        doc_mat = normalize_dense_rows(corpus_dense)

    per_question: list[dict[str, Any]] = []
    for q_idx, q in enumerate(questions):
        expected_pages = {(cit.document_id, cit.page_or_image_id) for cit in q.expected_citations}

        dense_ranked: list[tuple[str, float]] = []
        if dense_mat is not None and doc_mat is not None:
            sims = (doc_mat @ dense_mat[q_idx]).tolist()
            dense_ranked = sorted(
                zip(chunk_ids, sims, strict=True),
                key=lambda pair: (-pair[1], pair[0]),
            )

        sparse_ranked: list[tuple[str, float]] = []
        if query_sparse is not None and corpus_sparse is not None:
            qw = query_sparse[q_idx]
            sp_scores = [sparse_dot(qw, dw) for dw in corpus_sparse]
            sparse_ranked = sorted(
                zip(chunk_ids, sp_scores, strict=True),
                key=lambda pair: (-pair[1], pair[0]),
            )

        if mode == "dense":
            fused_chunks = dense_ranked
        elif mode == "sparse":
            fused_chunks = sparse_ranked
        elif mode == "hybrid_rrf":
            fused_chunks = reciprocal_rank_fusion([dense_ranked, sparse_ranked])
        elif mode == "hybrid_weighted":
            d_norm = min_max_normalize_scores(dense_ranked)
            s_norm = min_max_normalize_scores(sparse_ranked)
            combined = [
                (
                    cid,
                    dense_weight * d_norm.get(cid, 0.0)
                    + (1.0 - dense_weight) * s_norm.get(cid, 0.0),
                )
                for cid in chunk_ids
            ]
            fused_chunks = sorted(combined, key=lambda pair: (-pair[1], pair[0]))
        else:
            raise ValueError(f"Unknown retrieval mode: {mode}")

        # Page-level evaluation (deduped cleanly to unique document pages).
        ranked_pages = _dedupe_ranked_pages(
            [(chunk_by_id[cid], score) for cid, score in fused_chunks]
        )
        page_keys = [k for k, _ in ranked_pages]

        top1 = int(any(k in expected_pages for k in page_keys[:1]))
        top5_hits = sum(1 for k in expected_pages if k in page_keys[:5])
        top10_hits = sum(1 for k in expected_pages if k in page_keys[:10])
        recall_at_5 = top5_hits / len(expected_pages)
        recall_at_10 = top10_hits / len(expected_pages)

        rr = 0.0
        for rank_idx, pk in enumerate(page_keys[:10], start=1):
            if pk in expected_pages:
                rr = 1.0 / rank_idx
                break

        # Strict chunk-level Recall@5/@10 (competes across all fragments before page dedup).
        raw_chunk_pages_top5 = {
            (chunk_by_id[cid].document_id, chunk_by_id[cid].page_or_image_id)
            for cid, _ in fused_chunks[:5]
        }
        raw_chunk_pages_top10 = {
            (chunk_by_id[cid].document_id, chunk_by_id[cid].page_or_image_id)
            for cid, _ in fused_chunks[:10]
        }
        chunk_r5 = len(expected_pages & raw_chunk_pages_top5) / len(expected_pages)
        chunk_r10 = len(expected_pages & raw_chunk_pages_top10) / len(expected_pages)

        is_fr_to_en = False
        if docs_language_map is not None:
            is_fr_to_en = q.language == "fr" and any(
                docs_language_map.get(c.document_id) == "en" for c in q.expected_citations
            )

        per_question.append(
            {
                "id": q.id,
                "language": q.language,
                "category": q.category,
                "fr_to_en": is_fr_to_en,
                "r1": float(top1),
                "r5": recall_at_5,
                "r10": recall_at_10,
                "mrr10": rr,
                "chunk_r5": chunk_r5,
                "chunk_r10": chunk_r10,
            }
        )

    def _agg(rows: list[dict[str, Any]]) -> dict[str, Any]:
        if not rows:
            return {"count": 0}
        n = len(rows)
        return {
            "count": n,
            "recall_at_1": round(sum(r["r1"] for r in rows) / n, 4),
            "recall_at_5": round(sum(r["r5"] for r in rows) / n, 4),
            "recall_at_10": round(sum(r["r10"] for r in rows) / n, 4),
            "mrr_at_10": round(sum(r["mrr10"] for r in rows) / n, 4),
            "chunk_recall_at_5": round(sum(r["chunk_r5"] for r in rows) / n, 4),
            "chunk_recall_at_10": round(sum(r["chunk_r10"] for r in rows) / n, 4),
        }

    cats = sorted({r["category"] for r in per_question})
    return {
        "mode": mode,
        "overall": _agg(per_question),
        "fr_to_en_cross_lang": _agg([r for r in per_question if r["fr_to_en"]]),
        "french_queries": _agg([r for r in per_question if r["language"] == "fr"]),
        "english_queries": _agg([r for r in per_question if r["language"] == "en"]),
        "by_category": {
            cat: _agg([r for r in per_question if r["category"] == cat]) for cat in cats
        },
    }


# ---------------------------------------------------------------------------
# Local ONNX & FastEmbed model runners (BGE-M3, Arctic-m-v2, E5-small, MiniLM)
# ---------------------------------------------------------------------------


def _hub_download(repo_id: str, filename: str) -> Path:
    from huggingface_hub import hf_hub_download  # type: ignore[import-not-found]

    return Path(hf_hub_download(repo_id=repo_id, filename=filename))


def _dir_size_mb(paths: list[Path]) -> float:
    seen: set[Path] = set()
    total_bytes = 0
    for path in paths:
        resolved = path.resolve()
        if resolved not in seen and resolved.is_file():
            seen.add(resolved)
            total_bytes += resolved.stat().st_size
    return round(total_bytes / (1024 * 1024), 2)


class OnnxTransformerEmbedder:
    """Runs transformer ONNX embeddings via onnxruntime + HuggingFace tokenizers."""

    def __init__(
        self,
        *,
        name: str,
        model_repo: str,
        onnx_file: str,
        tokenizer_repo: str,
        tokenizer_file: str = "tokenizer.json",
        pooling: str = "cls",
        dimensions: int = 1024,
        max_length: int = 512,
        query_prefix: str = "",
        passage_prefix: str = "",
        sparse_linear_repo: str | None = None,
        extra_data_file: str | None = None,
    ) -> None:
        import onnxruntime as ort  # type: ignore[import-not-found]
        from tokenizers import Tokenizer  # type: ignore[import-not-found]

        self.name = name
        self.dimensions = dimensions
        self._pooling = pooling
        self._max_length = max_length
        self._query_prefix = query_prefix
        self._passage_prefix = passage_prefix

        if extra_data_file is not None:
            extra_path = _hub_download(model_repo, extra_data_file)
            model_path = _hub_download(model_repo, onnx_file)
            downloaded = [model_path, extra_path]
        else:
            model_path = _hub_download(model_repo, onnx_file)
            downloaded = [model_path]

        tok_path = _hub_download(tokenizer_repo, tokenizer_file)
        downloaded.append(tok_path)

        self._tokenizer = Tokenizer.from_file(str(tok_path))
        self._tokenizer.enable_truncation(max_length=max_length)
        pad_id = self._tokenizer.token_to_id("<pad>")
        if pad_id is None:
            pad_id = self._tokenizer.token_to_id("[PAD]") or 0
        self._tokenizer.enable_padding(pad_id=pad_id)

        self._special_ids = set()
        for tok in ("<s>", "</s>", "<pad>", "<unk>", "[CLS]", "[SEP]", "[PAD]", "[UNK]"):
            tid = self._tokenizer.token_to_id(tok)
            if tid is not None:
                self._special_ids.add(int(tid))

        opts = ort.SessionOptions()
        cpu_threads = os.cpu_count() or 2
        opts.intra_op_num_threads = max(1, min(cpu_threads, 4))
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self._session = ort.InferenceSession(
            str(model_path), sess_options=opts, providers=["CPUExecutionProvider"]
        )
        self._input_names = {inp.name for inp in self._session.get_inputs()}

        self._sparse_weights: tuple[Any, float] | None = None
        if sparse_linear_repo is not None:
            import numpy as np  # type: ignore[import-not-found,unused-ignore]

            pt_path = _hub_download(sparse_linear_repo, "sparse_linear.pt")
            downloaded.append(pt_path)
            w_list, b_val = load_bge_m3_sparse_linear(pt_path)
            self._sparse_weights = (np.asarray(w_list, dtype=np.float32), b_val)

        self.supports_sparse = self._sparse_weights is not None
        self.disk_mb = _dir_size_mb(downloaded)

    def _encode_batch_list(
        self,
        texts: list[str],
        *,
        prefix: str,
        batch_size: int = 16,
    ) -> tuple[list[list[float]], list[dict[int, float]] | None]:
        import numpy as np  # type: ignore[import-not-found,unused-ignore]

        prefixed = [f"{prefix}{t}" if prefix else t for t in texts]
        dense_rows: list[list[float]] = []
        sparse_rows: list[dict[int, float]] = []

        for start in range(0, len(prefixed), batch_size):
            batch = prefixed[start : start + batch_size]
            encodings = self._tokenizer.encode_batch(batch)
            input_ids = np.asarray([e.ids for e in encodings], dtype=np.int64)
            attention_mask = np.asarray([e.attention_mask for e in encodings], dtype=np.int64)

            feeds: dict[str, Any] = {
                "input_ids": input_ids,
                "attention_mask": attention_mask,
            }
            if "token_type_ids" in self._input_names:
                feeds["token_type_ids"] = np.zeros_like(input_ids, dtype=np.int64)

            outputs = self._session.run(None, feeds)
            last_hidden = np.asarray(outputs[0], dtype=np.float32)

            if self._pooling == "mean":
                mask_f = attention_mask[:, :, None].astype(np.float32)
                summed = np.sum(last_hidden * mask_f, axis=1)
                denom = np.clip(np.sum(mask_f, axis=1), 1e-9, None)
                pooled = summed / denom
            else:
                pooled = last_hidden[:, 0, :]

            pooled_norm = normalize_dense_rows(pooled)
            dense_rows.extend(pooled_norm.tolist())

            if self._sparse_weights is not None:
                sw, sb = self._sparse_weights
                # BGE-M3 FlagEmbedding formula: ReLU(h_t @ W_sparse + b_sparse) per token
                scores = np.maximum(0.0, last_hidden @ sw + sb)
                for row_i in range(len(batch)):
                    token_map: dict[int, float] = {}
                    row_ids = encodings[row_i].ids
                    row_mask = encodings[row_i].attention_mask
                    row_scores = scores[row_i]
                    for t_idx, (tid, mask_val) in enumerate(zip(row_ids, row_mask, strict=True)):
                        if mask_val == 0 or tid in self._special_ids:
                            continue
                        val = float(row_scores[t_idx])
                        if val > 0.0 and (tid not in token_map or val > token_map[tid]):
                            token_map[int(tid)] = val
                    sparse_rows.append(token_map)

        return (dense_rows, sparse_rows if self._sparse_weights is not None else None)

    def encode_corpus(
        self, texts: list[str]
    ) -> tuple[list[list[float]], list[dict[int, float]] | None]:
        return self._encode_batch_list(texts, prefix=self._passage_prefix)

    def encode_queries(
        self, texts: list[str]
    ) -> tuple[list[list[float]], list[dict[int, float]] | None]:
        return self._encode_batch_list(texts, prefix=self._query_prefix)


class FastEmbedAdapter:
    """Adapter around FastEmbed ONNX dense + optional Qdrant/bm25 sparse baselines."""

    def __init__(
        self,
        *,
        name: str,
        dense_model: str,
        dimensions: int,
        bm25_sparse: bool = False,
    ) -> None:
        from fastembed import SparseTextEmbedding, TextEmbedding  # type: ignore[import-not-found]

        self.name = name
        self.dimensions = dimensions
        self._dense = TextEmbedding(model_name=dense_model)
        self._sparse = SparseTextEmbedding(model_name="Qdrant/bm25") if bm25_sparse else None
        self.supports_sparse = self._sparse is not None
        self.disk_mb = self._estimate_fastembed_cache_mb()

    def _estimate_fastembed_cache_mb(self) -> float:
        cache_dir = Path(
            os.environ.get("FASTEMBED_CACHE_PATH", Path.home() / ".cache" / "fastembed")
        )
        if not cache_dir.is_dir():
            return 0.0
        total = sum(p.stat().st_size for p in cache_dir.rglob("*") if p.is_file())
        return round(total / (1024 * 1024), 2)

    def _run(self, texts: list[str]) -> tuple[list[list[float]], list[dict[int, float]] | None]:
        dense_vecs = [vec.tolist() for vec in self._dense.embed(texts, batch_size=16)]
        if self._sparse is None:
            return (dense_vecs, None)
        sp_vecs: list[dict[int, float]] = []
        for sp in self._sparse.embed(texts, batch_size=16):
            sp_vecs.append(
                {int(idx): float(val) for idx, val in zip(sp.indices, sp.values, strict=True)}
            )
        return (dense_vecs, sp_vecs)

    def encode_corpus(
        self, texts: list[str]
    ) -> tuple[list[list[float]], list[dict[int, float]] | None]:
        return self._run(texts)

    def encode_queries(
        self, texts: list[str]
    ) -> tuple[list[list[float]], list[dict[int, float]] | None]:
        return self._run(texts)


def _hash_token(token: str) -> int:
    digest = hashlib.blake2b(token.encode("utf-8"), digest_size=4).digest()
    return int.from_bytes(digest, "little") & 0x7FFFFFFF


def compute_lexical_bm25_sparse(
    corpus_texts: list[str],
    query_texts: list[str],
) -> tuple[list[dict[int, float]], list[dict[int, float]]]:
    """Deterministic TF-IDF/BM25 sparse baseline for dense-only models (#209)."""
    import math
    import re
    from collections import Counter

    tok_re = re.compile(r"[0-9A-Za-zÀ-ÖØ-öø-ÿŒœ]{2,}")
    doc_tokens = [[m.group(0).lower() for m in tok_re.finditer(t)] for t in corpus_texts]
    n_docs = max(1, len(doc_tokens))
    df: Counter[str] = Counter()
    for toks in doc_tokens:
        df.update(set(toks))
    avgdl = sum(len(toks) for toks in doc_tokens) / n_docs
    k1, b = 1.2, 0.75

    corpus_sp: list[dict[int, float]] = []
    for toks in doc_tokens:
        tf = Counter(toks)
        dl = max(1, len(toks))
        weights: dict[int, float] = {}
        for tok, freq in tf.items():
            idf = math.log(1.0 + (n_docs - df[tok] + 0.5) / (df[tok] + 0.5))
            bm25 = idf * (freq * (k1 + 1.0)) / (freq + k1 * (1.0 - b + b * dl / avgdl))
            weights[_hash_token(tok)] = bm25
        corpus_sp.append(weights)

    query_sp: list[dict[int, float]] = []
    for qt in query_texts:
        qtoks = [m.group(0).lower() for m in tok_re.finditer(qt)]
        qtf = Counter(qtoks)
        query_sp.append({_hash_token(tok): float(cnt) for tok, cnt in qtf.items()})
    return (corpus_sp, query_sp)


def _peak_rss_mb() -> float:
    try:
        import psutil  # type: ignore[import-untyped]

        mem_info = psutil.Process().memory_info()
        peak = getattr(mem_info, "peak_wset", None) or mem_info.rss
        return round(float(peak) / (1024 * 1024), 2)
    except ImportError:
        if resource is not None:
            rss = float(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
            if platform.system() == "Darwin":
                return round(rss / (1024 * 1024), 2)
            return round(rss / 1024.0, 2)
        return 0.0


def build_embedder(model_key: str) -> Any:
    """Instantiate one configured #209 candidate embedding model."""
    if model_key == "bge_m3_int8":
        return OnnxTransformerEmbedder(
            name="BAAI/bge-m3 (ONNX INT8)",
            model_repo="Xenova/bge-m3",
            onnx_file="onnx/model_int8.onnx",
            tokenizer_repo="BAAI/bge-m3",
            tokenizer_file="onnx/tokenizer.json",
            pooling="cls",
            dimensions=1024,
            max_length=512,
            sparse_linear_repo="BAAI/bge-m3",
        )
    if model_key == "arctic_embed_m_v2_int8":
        return OnnxTransformerEmbedder(
            name="Snowflake/snowflake-arctic-embed-m-v2.0 (ONNX INT8)",
            model_repo="Snowflake/snowflake-arctic-embed-m-v2.0",
            onnx_file="onnx/model_int8.onnx",
            tokenizer_repo="Snowflake/snowflake-arctic-embed-m-v2.0",
            tokenizer_file="tokenizer.json",
            pooling="cls",
            dimensions=768,
            max_length=512,
            query_prefix="query: ",
            passage_prefix="",
        )
    if model_key == "multilingual_e5_small":
        return OnnxTransformerEmbedder(
            name="intfloat/multilingual-e5-small (ONNX FP32/O4)",
            model_repo="intfloat/multilingual-e5-small",
            onnx_file="onnx/model.onnx",
            tokenizer_repo="intfloat/multilingual-e5-small",
            tokenizer_file="onnx/tokenizer.json",
            pooling="mean",
            dimensions=384,
            max_length=512,
            query_prefix="query: ",
            passage_prefix="passage: ",
        )
    if model_key == "minilm_l12_v2":
        return FastEmbedAdapter(
            name="sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
            dense_model="sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
            dimensions=384,
            bm25_sparse=True,
        )
    raise ValueError(f"Unsupported embedding model key: {model_key}")


def benchmark_embedding_model(model_key: str, corpus_dir: Path | None = None) -> dict[str, Any]:
    """Run full #209 retrieval quality + 100-chunk speed + RAM/disk benchmark."""
    bundle = load_sample_corpus(corpus_dir)
    docs_lang = {doc.document_id: doc.language for doc in bundle.documents}
    chunks = build_corpus_eval_chunks(bundle, granularity="chunk")
    page_chunks = build_corpus_eval_chunks(bundle, granularity="page")

    t_init0 = time.perf_counter()
    embedder = build_embedder(model_key)
    init_seconds = time.perf_counter() - t_init0

    chunk_texts = [c.text for c in chunks]
    query_texts = [q.question for q in bundle.questions]

    # Warm-up 4 chunks so lazy ONNX kernel initialization doesn't pollute 100-chunk throughput.
    embedder.encode_corpus(chunk_texts[:4])

    # Build an exact 100-chunk sample by slicing/cycling corpus chunks cleanly.
    hundred_chunks = [chunk_texts[i % len(chunk_texts)] for i in range(100)]
    t_100_0 = time.perf_counter()
    embedder.encode_corpus(hundred_chunks)
    sec_per_100_chunks = time.perf_counter() - t_100_0

    t_corp0 = time.perf_counter()
    corpus_dense, corpus_sparse = embedder.encode_corpus(chunk_texts)
    corpus_embed_s = time.perf_counter() - t_corp0

    t_q0 = time.perf_counter()
    query_dense, query_sparse = embedder.encode_queries(query_texts)
    queries_embed_s = time.perf_counter() - t_q0

    # Compute chunk-level dense metrics
    results_by_mode: dict[str, Any] = {
        "dense_chunk": score_retrieval_metrics(
            bundle.questions,
            chunks,
            query_dense,
            corpus_dense,
            mode="dense",
            docs_language_map=docs_lang,
        )
    }

    if corpus_sparse is not None and query_sparse is not None:
        results_by_mode["sparse_chunk"] = score_retrieval_metrics(
            bundle.questions,
            chunks,
            query_dense,
            corpus_dense,
            query_sparse=query_sparse,
            corpus_sparse=corpus_sparse,
            mode="sparse",
            docs_language_map=docs_lang,
        )
        results_by_mode["hybrid_rrf_chunk"] = score_retrieval_metrics(
            bundle.questions,
            chunks,
            query_dense,
            corpus_dense,
            query_sparse=query_sparse,
            corpus_sparse=corpus_sparse,
            mode="hybrid_rrf",
            docs_language_map=docs_lang,
        )
        results_by_mode["hybrid_weighted_chunk"] = score_retrieval_metrics(
            bundle.questions,
            chunks,
            query_dense,
            corpus_dense,
            query_sparse=query_sparse,
            corpus_sparse=corpus_sparse,
            mode="hybrid_weighted",
            docs_language_map=docs_lang,
        )
    else:
        # Pair dense-only models with external BM25 lexical baseline to evaluate hybrid gain.
        bm25_doc_sp, bm25_q_sp = compute_lexical_bm25_sparse(chunk_texts, query_texts)
        results_by_mode["hybrid_bm25_rrf_chunk"] = score_retrieval_metrics(
            bundle.questions,
            chunks,
            query_dense,
            corpus_dense,
            query_sparse=bm25_q_sp,
            corpus_sparse=bm25_doc_sp,
            mode="hybrid_rrf",
            docs_language_map=docs_lang,
        )

    # Also measure full-page granularity (34 pages) for completeness.
    p_corp_dense, p_corp_sparse = embedder.encode_corpus([p.text for p in page_chunks])
    results_by_mode["dense_page"] = score_retrieval_metrics(
        bundle.questions,
        page_chunks,
        query_dense,
        p_corp_dense,
        mode="dense",
        docs_language_map=docs_lang,
    )
    if p_corp_sparse is not None and query_sparse is not None:
        results_by_mode["hybrid_rrf_page"] = score_retrieval_metrics(
            bundle.questions,
            page_chunks,
            query_dense,
            p_corp_dense,
            query_sparse=query_sparse,
            corpus_sparse=p_corp_sparse,
            mode="hybrid_rrf",
            docs_language_map=docs_lang,
        )

    return {
        "model_key": model_key,
        "model_name": embedder.name,
        "dimensions": embedder.dimensions,
        "native_sparse_vectors": embedder.supports_sparse,
        "platform": platform.platform(),
        "cpu_count": os.cpu_count(),
        "corpus_chunks": len(chunks),
        "corpus_pages": len(page_chunks),
        "questions_count": len(bundle.questions),
        "init_seconds": round(init_seconds, 3),
        "seconds_per_100_chunks": round(sec_per_100_chunks, 3),
        "corpus_embed_seconds": round(corpus_embed_s, 3),
        "query_ms_avg": round((queries_embed_s / len(query_texts)) * 1000.0, 2),
        "disk_mb": getattr(embedder, "disk_mb", 0.0),
        "peak_rss_mb": _peak_rss_mb(),
        "evaluations": results_by_mode,
    }


def _main() -> int:
    parser = argparse.ArgumentParser(description="Run #209 multilingual embedding model spike.")
    parser.add_argument("--model", required=True)
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()

    payload = benchmark_embedding_model(args.model)
    rendered = json.dumps(payload, indent=2, ensure_ascii=False)
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered + "\n", encoding="utf-8")
    else:
        print(rendered)
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(_main())
