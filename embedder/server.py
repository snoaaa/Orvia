from __future__ import annotations

import asyncio
import os
import struct
import threading
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, HTTPException
from huggingface_hub import hf_hub_download
from pydantic import BaseModel
from tokenizers import Tokenizer

MODEL_DIR = Path(os.environ.get("MODEL_DIR", "/models"))
MAX_LEN = int(os.environ.get("BGE_M3_MAX_LENGTH", "512"))
RERANK_MODEL_REPO = os.environ.get(
    "RERANK_MODEL_REPO", "jinaai/jina-reranker-v2-base-multilingual"
)
RERANK_MODEL_FILE = os.environ.get("RERANK_MODEL_FILE", "onnx/model_int8.onnx")
RERANK_MAX_LEN = int(os.environ.get("RERANK_MAX_LENGTH", "256"))
RERANK_BATCH_SIZE = max(1, int(os.environ.get("RERANK_BATCH_SIZE", "8")))
ORT_INTRA_THREADS = max(1, int(os.environ.get("ORT_INTRA_THREADS", "3")))

_LOCK = threading.Lock()
_RERANK_LOCK = threading.Lock()
_ORT_EXEC_LOCK = threading.Lock()
_STATE: dict[str, Any] = {}
_RERANK_STATE: dict[str, Any] = {}


def _load_sparse_linear(pt_path: Path) -> tuple[np.ndarray, float]:
    with zipfile.ZipFile(pt_path, "r") as zf:
        raw_weight = zf.read("sparse_linear/data/0")
        raw_bias = zf.read("sparse_linear/data/1")
    if len(raw_weight) != 2048:
        raise ValueError(f"Expected 2048 bytes in sparse_linear/data/0, got {len(raw_weight)}")
    weights = np.asarray(struct.unpack("<1024e", raw_weight), dtype=np.float32)
    bias_val = float(struct.unpack("<e", raw_bias[:2])[0])
    return weights, bias_val


def _ensure_loaded() -> dict[str, Any]:
    if _STATE.get("ready"):
        return _STATE
    with _LOCK:
        if _STATE.get("ready"):
            return _STATE
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        os.environ.setdefault("HF_HOME", str(MODEL_DIR))
        model_path = hf_hub_download(repo_id="Xenova/bge-m3", filename="onnx/model_int8.onnx")
        tok_path = hf_hub_download(repo_id="BAAI/bge-m3", filename="onnx/tokenizer.json")
        sparse_path = hf_hub_download(repo_id="BAAI/bge-m3", filename="sparse_linear.pt")

        tok = Tokenizer.from_file(tok_path)
        tok.enable_truncation(max_length=MAX_LEN)
        pad_id = tok.token_to_id("<pad>") or tok.token_to_id("[PAD]") or 0
        tok.enable_padding(pad_id=pad_id)

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, min(os.cpu_count() or ORT_INTRA_THREADS, ORT_INTRA_THREADS))
        opts.inter_op_num_threads = 1
        opts.enable_cpu_mem_arena = False
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        sess = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
        input_names = {inp.name for inp in sess.get_inputs()}
        special_ids = {
            int(tid)
            for t in ("<s>", "</s>", "<pad>", "<unk>", "[CLS]", "[SEP]", "[PAD]", "[UNK]")
            if (tid := tok.token_to_id(t)) is not None
        }
        sw, sb = _load_sparse_linear(Path(sparse_path))

        _STATE["tokenizer"] = tok
        _STATE["session"] = sess
        _STATE["input_names"] = input_names
        _STATE["special_ids"] = special_ids
        _STATE["sparse_weights"] = (sw, sb)
        _STATE["ready"] = True
        return _STATE


def _ensure_reranker_loaded() -> dict[str, Any]:
    if _RERANK_STATE.get("ready"):
        return _RERANK_STATE
    with _RERANK_LOCK:
        if _RERANK_STATE.get("ready"):
            return _RERANK_STATE
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        os.environ.setdefault("HF_HOME", str(MODEL_DIR))
        model_path = hf_hub_download(repo_id=RERANK_MODEL_REPO, filename=RERANK_MODEL_FILE)
        tok_path = hf_hub_download(repo_id=RERANK_MODEL_REPO, filename="tokenizer.json")

        tok = Tokenizer.from_file(tok_path)
        tok.enable_truncation(max_length=RERANK_MAX_LEN)
        pad_id = tok.token_to_id("<pad>") or tok.token_to_id("[PAD]") or 1
        tok.enable_padding(pad_id=pad_id)

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, min(os.cpu_count() or ORT_INTRA_THREADS, ORT_INTRA_THREADS))
        opts.inter_op_num_threads = 1
        opts.enable_cpu_mem_arena = False
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        sess = ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
        input_names = {inp.name for inp in sess.get_inputs()}

        _RERANK_STATE["tokenizer"] = tok
        _RERANK_STATE["session"] = sess
        _RERANK_STATE["input_names"] = input_names
        _RERANK_STATE["ready"] = True
        return _RERANK_STATE


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await asyncio.to_thread(_ensure_loaded)
    await asyncio.to_thread(_ensure_reranker_loaded)
    yield


app = FastAPI(title="Orvia BGE-M3 & Multilingual Reranker INT8 ONNX Sidecar", lifespan=lifespan)


class EmbedRequest(BaseModel):
    inputs: str | list[str]
    normalize: bool = True


class SparseRequest(BaseModel):
    inputs: str | list[str]


class SparseItem(BaseModel):
    index: int
    value: float


class RerankRequest(BaseModel):
    query: str
    texts: list[str]
    truncate: bool = True
    return_text: bool = False


class RerankItem(BaseModel):
    index: int
    score: float
    text: str | None = None


def _encode(
    texts: list[str], *, normalize: bool, include_sparse: bool
) -> tuple[list[list[float]], list[list[SparseItem]]]:
    st = _ensure_loaded()
    tok: Tokenizer = st["tokenizer"]
    sess: ort.InferenceSession = st["session"]
    input_names: set[str] = st["input_names"]
    special_ids: set[int] = st["special_ids"]
    sw, sb = st["sparse_weights"]

    encodings = tok.encode_batch(texts)
    input_ids = np.asarray([e.ids for e in encodings], dtype=np.int64)
    attention_mask = np.asarray([e.attention_mask for e in encodings], dtype=np.int64)
    feeds: dict[str, Any] = {
        "input_ids": input_ids,
        "attention_mask": attention_mask,
    }
    if "token_type_ids" in input_names:
        feeds["token_type_ids"] = np.zeros_like(input_ids, dtype=np.int64)

    with _ORT_EXEC_LOCK:
        outputs = sess.run(None, feeds)
    last_hidden = np.asarray(outputs[0], dtype=np.float32)

    pooled = last_hidden[:, 0, :]
    if normalize:
        norms = np.linalg.norm(pooled, axis=1, keepdims=True)
        norms = np.clip(norms, 1e-12, None)
        pooled = pooled / norms
    dense_rows = pooled.tolist()

    sparse_rows: list[list[SparseItem]] = []
    if include_sparse:
        scores = np.maximum(0.0, last_hidden @ sw + sb)
        for row_i in range(len(texts)):
            tok_map: dict[int, float] = {}
            for tid, m_val, s_val in zip(
                encodings[row_i].ids,
                encodings[row_i].attention_mask,
                scores[row_i].tolist(),
                strict=True,
            ):
                if m_val and s_val > 0.0 and tid not in special_ids:
                    tid_i = int(tid)
                    val_f = round(float(s_val), 6)
                    if val_f > tok_map.get(tid_i, 0.0):
                        tok_map[tid_i] = val_f
            sparse_rows.append(
                [SparseItem(index=idx, value=val) for idx, val in sorted(tok_map.items())]
            )

    return dense_rows, sparse_rows


def _score_rerank(query: str, texts: list[str], *, return_text: bool) -> list[RerankItem]:
    st = _ensure_reranker_loaded()
    tok: Tokenizer = st["tokenizer"]
    sess: ort.InferenceSession = st["session"]
    input_names: set[str] = st["input_names"]

    if not texts:
        return []
    indexed_pairs = sorted(
        enumerate(texts),
        key=lambda item: len(item[1]),
    )
    scores_by_idx: list[float] = [0.0] * len(texts)
    for start in range(0, len(indexed_pairs), RERANK_BATCH_SIZE):
        chunk = indexed_pairs[start : start + RERANK_BATCH_SIZE]
        pairs = [(query, doc) for _, doc in chunk]
        encodings = tok.encode_batch(pairs)
        input_ids = np.asarray([e.ids for e in encodings], dtype=np.int64)
        attention_mask = np.asarray([e.attention_mask for e in encodings], dtype=np.int64)
        feeds: dict[str, Any] = {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
        }
        if "token_type_ids" in input_names:
            feeds["token_type_ids"] = np.zeros_like(input_ids, dtype=np.int64)

        with _ORT_EXEC_LOCK:
            logits = np.asarray(sess.run(None, feeds)[0], dtype=np.float32).reshape(-1)
        clipped = np.clip(logits, -50.0, 50.0)
        probs = (1.0 / (1.0 + np.exp(-clipped))).tolist()
        for (orig_idx, _), score in zip(chunk, probs, strict=True):
            scores_by_idx[orig_idx] = float(score)

    items = [
        RerankItem(
            index=idx,
            score=round(float(score), 6),
            text=texts[idx] if return_text else None,
        )
        for idx, score in enumerate(scores_by_idx)
    ]
    items.sort(key=lambda item: (-item.score, item.index))
    return items


@app.get("/health")
def health() -> dict[str, str]:
    if not (_STATE.get("ready") and _RERANK_STATE.get("ready")):
        raise HTTPException(status_code=503, detail="Models loading")
    return {"status": "ok"}


@app.post("/embed")
async def embed(req: EmbedRequest) -> list[list[float]]:
    texts = [req.inputs] if isinstance(req.inputs, str) else list(req.inputs)
    if not texts:
        return []
    dense, _ = await asyncio.to_thread(_encode, texts, normalize=req.normalize, include_sparse=False)
    return dense


@app.post("/embed_sparse")
async def embed_sparse(req: SparseRequest) -> list[list[SparseItem]]:
    texts = [req.inputs] if isinstance(req.inputs, str) else list(req.inputs)
    if not texts:
        return []
    _, sparse = await asyncio.to_thread(_encode, texts, normalize=True, include_sparse=True)
    return sparse


@app.post("/rerank")
async def rerank(req: RerankRequest) -> list[RerankItem]:
    if not req.texts:
        return []
    return await asyncio.to_thread(_score_rerank, req.query, list(req.texts), return_text=req.return_text)
