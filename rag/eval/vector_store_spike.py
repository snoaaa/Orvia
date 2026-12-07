"""Comparative vector store spike harness for 100,000 chunks (#210, §4.4, §4.7).

Benchmarks Dockerized candidate engines (Qdrant v1.13.6 FP32 & INT8 Scalar Quantization,
PostgreSQL 16 + pgvector + GIN tsvector, and Meilisearch v1.13.3) against:
1. Dense (1024-dim BGE-M3) + sparse/lexical storage and hybrid fusion in one engine.
2. In-search pre-filtering on ``school_id``, ``group_ids``, ``role_names``, ``version_id``,
   and ``deleted=False`` proven via an adversarial 0.9999-cosine trap test.
3. Metadata updates (ACL & deletion flags) without re-embedding 1024-dim vectors.
4. Snapshot/dump backup and restore verification.
5. P50/P95/P99 latency (unfiltered vs broad vs narrow ACL) and container RAM at 100,000 chunks.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import random
import statistics
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

_SCHOOLS = [f"school-{i:02d}" for i in range(10)]
_SPACES = [f"space-{i:03d}" for i in range(40)]
_ROLES = ["STUDENT", "STAFF", "TEACHER", "SCHOOL_ADMIN"]
_GROUPS = [f"group-{i:03d}" for i in range(200)]


@dataclass(frozen=True)
class AccessQuerySpec:
    """Simulated Orvia §4.7 pre-retrieval ACL filter."""

    school_id: str
    role_name: str
    group_id: str
    active_version_only: bool = True
    excluded_version_id: str | None = None


@dataclass(frozen=True)
class SyntheticChunkRecord:
    """One synthetic chunk payload paired with deterministic dense/sparse IDs."""

    point_idx: int
    chunk_id: str
    school_id: str
    space_id: str
    document_id: str
    version_id: str
    version_no: int
    role_names: list[str]
    group_ids: list[str]
    deleted: bool
    language: str
    text: str


def build_unit_vector(seed: int, dim: int = 1024) -> list[float]:
    """Generate a deterministic normalized vector cleanly without heavy dependencies."""
    rng = random.Random(seed)
    raw = [rng.gauss(0.0, 1.0) for _ in range(dim)]
    norm = math.sqrt(sum(v * v for v in raw)) or 1.0
    return [v / norm for v in raw]


def generate_dense_matrix_numpy(count: int, dim: int = 1024, *, seed: int = 202604) -> Any:
    """Fast vectorized 100,000 x 1024 float32 L2-normalized matrix via NumPy."""
    import numpy as np  # type: ignore[import-not-found,unused-ignore]

    rng = np.random.default_rng(seed)
    mat = rng.standard_normal((count, dim), dtype=np.float32)
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    norms = np.where(norms > 1e-12, norms, 1.0)
    return mat / norms


def build_sparse_vector(
    seed: int, *, nnz: int = 18, vocab_size: int = 250000
) -> tuple[list[int], list[float]]:
    """Generate deterministic BGE-M3-like non-zero lexical weights."""
    rng = random.Random(seed)
    indices = sorted(rng.sample(range(10, vocab_size), nnz))
    values = [round(rng.uniform(0.15, 2.4), 4) for _ in indices]
    return (indices, values)


def build_synthetic_metadata(idx: int) -> SyntheticChunkRecord:
    """Build realistic Orvia multi-tenant metadata & ACL distribution for chunk ``idx``."""
    doc_idx = idx // 20
    school_idx = doc_idx % len(_SCHOOLS)
    space_idx = doc_idx % len(_SPACES)
    group_primary = _GROUPS[doc_idx % len(_GROUPS)]
    group_secondary = _GROUPS[(doc_idx + 7) % len(_GROUPS)]
    role_subset = (
        ["STUDENT", "STAFF"]
        if doc_idx % 2 == 0
        else ["TEACHER", "STAFF"]
        if doc_idx % 3 != 0
        else ["SCHOOL_ADMIN"]
    )
    deleted = (idx % 20) == 19  # 5% logically deleted chunks
    lang = "fr" if doc_idx % 3 != 0 else "en"
    code = f"CODE-REG-{doc_idx:04d}"
    text = (
        f"Règlement académique Orvia {code} ({_SCHOOLS[school_idx]} / {group_primary}) : "
        f"procédure d'assiduité, sécurité et modalités d'évaluation paragraphe {idx % 20}."
        if lang == "fr"
        else f"Orvia Academic Handbook {code} ({_SCHOOLS[school_idx]} / {group_primary}): "
        f"laboratory safety threshold and assessment deadline section {idx % 20}."
    )
    ver_hex = hashlib.sha256(f"ver:{doc_idx}:1".encode()).hexdigest()[:32]
    version_id = f"{ver_hex[:8]}-{ver_hex[8:12]}-{ver_hex[12:16]}-{ver_hex[16:20]}-{ver_hex[20:32]}"
    return SyntheticChunkRecord(
        point_idx=idx,
        chunk_id=f"chunk-{idx:06d}",
        school_id=_SCHOOLS[school_idx],
        space_id=_SPACES[space_idx],
        document_id=f"doc-{doc_idx:05d}",
        version_id=version_id,
        version_no=1,
        role_names=role_subset,
        group_ids=[group_primary, group_secondary],
        deleted=deleted,
        language=lang,
        text=text,
    )


def build_qdrant_acl_filter(spec: AccessQuerySpec) -> Any:
    """Translate Orvia §4.7 AccessQuerySpec into Qdrant in-search Filter conditions."""
    from qdrant_client import models  # type: ignore[import-not-found]

    must: list[Any] = [
        models.FieldCondition(key="school_id", match=models.MatchValue(value=spec.school_id)),
        models.FieldCondition(key="role_names", match=models.MatchAny(any=[spec.role_name])),
        models.FieldCondition(key="group_ids", match=models.MatchAny(any=[spec.group_id])),
        models.FieldCondition(key="deleted", match=models.MatchValue(value=False)),
    ]
    must_not: list[Any] = []
    if spec.excluded_version_id is not None:
        must_not.append(
            models.FieldCondition(
                key="version_id", match=models.MatchValue(value=spec.excluded_version_id)
            )
        )
    return models.Filter(must=must, must_not=must_not or None)


def build_pgvector_where_clause(spec: AccessQuerySpec) -> tuple[str, list[Any]]:
    """Build parameterized SQL WHERE predicate for PostgreSQL + pgvector."""
    clauses = [
        "school_id = %s",
        "%s = ANY(role_names)",
        "%s = ANY(group_ids)",
        "deleted = FALSE",
    ]
    params: list[Any] = [spec.school_id, spec.role_name, spec.group_id]
    if spec.excluded_version_id is not None:
        clauses.append("version_id <> %s")
        params.append(spec.excluded_version_id)
    return (" AND ".join(clauses), params)


def build_meilisearch_filter(spec: AccessQuerySpec) -> str:
    """Build Meilisearch filter expression enforcing Orvia ACL constraints."""
    parts = [
        f'school_id = "{spec.school_id}"',
        f'role_names = "{spec.role_name}"',
        f'group_ids = "{spec.group_id}"',
        "deleted = false",
    ]
    if spec.excluded_version_id is not None:
        parts.append(f'version_id != "{spec.excluded_version_id}"')
    return " AND ".join(parts)


def compute_latency_summary(latencies_ms: list[float]) -> dict[str, float]:
    """Compute min/mean/p50/p95/p99 latency statistics in milliseconds."""
    ordered = sorted(latencies_ms)
    if not ordered:
        return {"count": 0.0, "p50_ms": 0.0, "p95_ms": 0.0, "p99_ms": 0.0, "mean_ms": 0.0}

    def _pct(p: float) -> float:
        idx = min(len(ordered) - 1, max(0, math.ceil((p / 100.0) * len(ordered)) - 1))
        return round(ordered[idx], 3)

    return {
        "count": float(len(ordered)),
        "min_ms": round(ordered[0], 3),
        "p50_ms": _pct(50.0),
        "p95_ms": _pct(95.0),
        "p99_ms": _pct(99.0),
        "max_ms": round(ordered[-1], 3),
        "mean_ms": round(statistics.fmean(ordered), 3),
    }


def _docker_container_ram_mb(container_name: str) -> float:
    """Read live container memory usage from ``docker stats --no-stream``."""
    proc = subprocess.run(
        ["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", container_name],
        capture_output=True,
        text=True,
        check=False,
    )
    raw = proc.stdout.strip().split("/")[0].strip()
    if not raw:
        return 0.0
    if raw.endswith("GiB"):
        return round(float(raw[:-3]) * 1024.0, 2)
    if raw.endswith("MiB"):
        return round(float(raw[:-3]), 2)
    if raw.endswith("GB"):
        return round(float(raw[:-2]) * 953.67, 2)
    if raw.endswith("MB"):
        return round(float(raw[:-2]) * 0.95367, 2)
    return 0.0


def _build_adversarial_vectors(dim: int = 1024) -> tuple[list[float], list[float], list[float]]:
    """Return (probe_query_vec, authorized_target_vec, unauthorized_trap_vec)."""
    base = build_unit_vector(999_001, dim)
    noise_auth = build_unit_vector(999_002, dim)
    noise_trap = build_unit_vector(999_003, dim)

    def _blend(a: list[float], b: list[float], weight_b: float) -> list[float]:
        vec = [x + weight_b * y for x, y in zip(a, b, strict=True)]
        norm = math.sqrt(sum(v * v for v in vec)) or 1.0
        return [v / norm for v in vec]

    # Trap vectors sit closer (cos ~ 0.9999) than authorized targets (cos ~ 0.92).
    return (base, _blend(base, noise_auth, 0.40), _blend(base, noise_trap, 0.01))


def _adversarial_records(
    base_offset: int,
) -> list[tuple[SyntheticChunkRecord, str]]:
    """Build 5 authorized target records + 50 closer unauthorized trap records."""
    rows: list[tuple[SyntheticChunkRecord, str]] = []
    for i in range(5):
        rec = SyntheticChunkRecord(
            point_idx=base_offset + i,
            chunk_id=f"auth-target-{i}",
            school_id="school-sec-probe",
            space_id="space-sec-probe",
            document_id=f"doc-sec-auth-{i}",
            version_id="11111111-1111-4111-8111-111111111111",
            version_no=2,
            role_names=["STUDENT"],
            group_ids=["group-sec-001"],
            deleted=False,
            language="fr",
            text=f"Cible autorisée PROBE-TOKEN-{i} règlement secret groupe 1.",
        )
        rows.append((rec, "auth"))

    for i in range(50):
        kind = i % 4
        rec = SyntheticChunkRecord(
            point_idx=base_offset + 5 + i,
            chunk_id=f"trap-{i}",
            school_id="school-other" if kind == 0 else "school-sec-probe",
            space_id="space-sec-probe",
            document_id=f"doc-sec-trap-{i}",
            version_id=(
                "99999999-9999-4999-8999-999999999999"
                if kind == 3
                else "11111111-1111-4111-8111-111111111111"
            ),
            version_no=1 if kind == 3 else 2,
            role_names=["SCHOOL_ADMIN"] if kind == 1 else ["STUDENT"],
            group_ids=["group-other"] if kind == 2 else ["group-sec-001"],
            deleted=(kind == 3),
            language="fr",
            text=f"Piège interdit PROBE-TOKEN-{i} données confidentielles.",
        )
        rows.append((rec, "trap"))
    return rows


# ---------------------------------------------------------------------------
# Engine 1: Qdrant (v1.13.6) - FP32 & INT8 Scalar Quantization
# ---------------------------------------------------------------------------


def benchmark_qdrant(
    *,
    url: str,
    container_name: str,
    num_chunks: int = 100_000,
    dim: int = 1024,
    quantized: bool = False,
    num_queries: int = 30,
) -> dict[str, Any]:
    """Benchmark Qdrant dense + sparse + RRF hybrid, in-search ACL, update, and backup."""
    from qdrant_client import (  # type: ignore[import-not-found,unused-ignore]
        QdrantClient,
        models,
    )

    client = QdrantClient(url=url, timeout=120.0)
    collection = "orvia_spike_int8" if quantized else "orvia_spike_fp32"
    if client.collection_exists(collection):
        client.delete_collection(collection)

    quant_cfg = (
        models.ScalarQuantization(
            scalar=models.ScalarQuantizationConfig(
                type=models.ScalarType.INT8,
                quantile=0.99,
                always_ram=True,
            )
        )
        if quantized
        else None
    )

    t_setup0 = time.perf_counter()
    client.create_collection(
        collection_name=collection,
        vectors_config={
            "dense": models.VectorParams(
                size=dim,
                distance=models.Distance.COSINE,
                quantization_config=quant_cfg,
            )
        },
        sparse_vectors_config={
            "sparse": models.SparseVectorParams(index=models.SparseIndexParams(on_disk=False))
        },
        hnsw_config=models.HnswConfigDiff(m=16, ef_construct=100),
    )
    for field_name in ("school_id", "role_names", "group_ids", "version_id", "space_id"):
        client.create_payload_index(
            collection_name=collection,
            field_name=field_name,
            field_schema=models.PayloadSchemaType.KEYWORD,
        )
    client.create_payload_index(
        collection_name=collection,
        field_name="deleted",
        field_schema=models.PayloadSchemaType.BOOL,
    )

    mat = generate_dense_matrix_numpy(num_chunks, dim)
    probe_q, auth_v, trap_v = _build_adversarial_vectors(dim)
    sec_rows = _adversarial_records(num_chunks)

    t_ingest0 = time.perf_counter()
    batch_size = 500
    for start in range(0, num_chunks, batch_size):
        end = min(num_chunks, start + batch_size)
        points = []
        for idx in range(start, end):
            meta = build_synthetic_metadata(idx)
            sp_idx, sp_val = build_sparse_vector(idx)
            points.append(
                models.PointStruct(
                    id=idx,
                    vector={
                        "dense": mat[idx].tolist(),
                        "sparse": models.SparseVector(indices=sp_idx, values=sp_val),
                    },
                    payload={
                        "chunk_id": meta.chunk_id,
                        "school_id": meta.school_id,
                        "space_id": meta.space_id,
                        "document_id": meta.document_id,
                        "version_id": meta.version_id,
                        "version_no": meta.version_no,
                        "role_names": meta.role_names,
                        "group_ids": meta.group_ids,
                        "deleted": meta.deleted,
                        "language": meta.language,
                    },
                )
            )
        client.upsert(collection_name=collection, points=points, wait=True)

    sec_points = []
    for rec, kind in sec_rows:
        sp_idx, sp_val = build_sparse_vector(rec.point_idx)
        sec_points.append(
            models.PointStruct(
                id=rec.point_idx,
                vector={
                    "dense": auth_v if kind == "auth" else trap_v,
                    "sparse": models.SparseVector(indices=sp_idx, values=sp_val),
                },
                payload={
                    "chunk_id": rec.chunk_id,
                    "school_id": rec.school_id,
                    "space_id": rec.space_id,
                    "document_id": rec.document_id,
                    "version_id": rec.version_id,
                    "version_no": rec.version_no,
                    "role_names": rec.role_names,
                    "group_ids": rec.group_ids,
                    "deleted": rec.deleted,
                    "language": rec.language,
                },
            )
        )
    client.upsert(collection_name=collection, points=sec_points, wait=True)
    ingest_s = time.perf_counter() - t_ingest0

    # Wait briefly for optimizer stabilization if background segments exist.
    deadline = time.perf_counter() + 20.0
    while time.perf_counter() < deadline:
        info = client.get_collection(collection)
        if (
            str(info.status) == "CollectionStatus.GREEN"
            or info.status == models.CollectionStatus.GREEN
        ):
            break
        time.sleep(0.2)
    index_ready_s = time.perf_counter() - t_setup0
    ram_mb = _docker_container_ram_mb(container_name)

    # 1. Adversarial in-search filter verification (top_k=10 amid 50 closer traps).
    sec_filter = build_qdrant_acl_filter(
        AccessQuerySpec(
            school_id="school-sec-probe",
            role_name="STUDENT",
            group_id="group-sec-001",
            excluded_version_id="99999999-9999-4999-8999-999999999999",
        )
    )
    probe_sp_idx, probe_sp_val = build_sparse_vector(num_chunks)
    sec_hits = client.query_points(
        collection_name=collection,
        prefetch=[
            models.Prefetch(query=probe_q, using="dense", filter=sec_filter, limit=20),
            models.Prefetch(
                query=models.SparseVector(indices=probe_sp_idx, values=probe_sp_val),
                using="sparse",
                filter=sec_filter,
                limit=20,
            ),
        ],
        query=models.FusionQuery(fusion=models.Fusion.RRF),
        limit=10,
        with_payload=True,
    )
    hit_ids = [str((pt.payload or {}).get("chunk_id", "")) for pt in sec_hits.points]
    auth_hits = sum(1 for cid in hit_ids if cid.startswith("auth-target-"))
    trap_leaks = sum(1 for cid in hit_ids if cid.startswith("trap-"))

    # 2. Metadata update without re-embedding: mark auth-target-0 deleted=True and verify removal.
    t_upd0 = time.perf_counter()
    client.set_payload(
        collection_name=collection,
        payload={"deleted": True, "role_names": ["SCHOOL_ADMIN"]},
        points=[num_chunks],
        wait=True,
    )
    metadata_update_ms = round((time.perf_counter() - t_upd0) * 1000.0, 3)
    after_upd = client.query_points(
        collection_name=collection,
        query=probe_q,
        using="dense",
        query_filter=sec_filter,
        limit=10,
        with_payload=True,
    )
    upd_ids = [str((pt.payload or {}).get("chunk_id", "")) for pt in after_upd.points]
    updated_excluded = "auth-target-0" not in upd_ids and len(upd_ids) == 4

    # Restore deleted=False so count matches cleanly for backup test.
    client.set_payload(
        collection_name=collection,
        payload={"deleted": False, "role_names": ["STUDENT"]},
        points=[num_chunks],
        wait=True,
    )

    # 3. Latency suite: Unfiltered vs Broad (~10%) vs Narrow (~0.5%) ACL filters.
    broad_filter = models.Filter(
        must=[
            models.FieldCondition(key="school_id", match=models.MatchValue(value="school-00")),
            models.FieldCondition(key="deleted", match=models.MatchValue(value=False)),
        ]
    )
    narrow_filter = build_qdrant_acl_filter(
        AccessQuerySpec(school_id="school-00", role_name="STUDENT", group_id="group-010")
    )

    # Warmup
    for f in (None, broad_filter, narrow_filter):
        client.query_points(
            collection_name=collection,
            prefetch=[
                models.Prefetch(query=probe_q, using="dense", filter=f, limit=25),
                models.Prefetch(
                    query=models.SparseVector(indices=probe_sp_idx, values=probe_sp_val),
                    using="sparse",
                    filter=f,
                    limit=25,
                ),
            ],
            query=models.FusionQuery(fusion=models.Fusion.RRF),
            limit=10,
        )

    def _bench_filter(flt: Any) -> dict[str, float]:
        times: list[float] = []
        for q_i in range(num_queries):
            q_vec = build_unit_vector(50_000 + q_i, dim)
            sp_i, sp_v = build_sparse_vector(50_000 + q_i)
            t0 = time.perf_counter()
            client.query_points(
                collection_name=collection,
                prefetch=[
                    models.Prefetch(query=q_vec, using="dense", filter=flt, limit=25),
                    models.Prefetch(
                        query=models.SparseVector(indices=sp_i, values=sp_v),
                        using="sparse",
                        filter=flt,
                        limit=25,
                    ),
                ],
                query=models.FusionQuery(fusion=models.Fusion.RRF),
                limit=10,
            )
            times.append((time.perf_counter() - t0) * 1000.0)
        return compute_latency_summary(times)

    lat_unfiltered = _bench_filter(None)
    lat_broad = _bench_filter(broad_filter)
    lat_narrow = _bench_filter(narrow_filter)

    # 4. Snapshot backup & recovery test.
    t_snap0 = time.perf_counter()
    snap = client.create_snapshot(collection_name=collection, wait=True)
    snap_create_s = round(time.perf_counter() - t_snap0, 3)
    restore_coll = f"{collection}_restored"
    if client.collection_exists(restore_coll):
        client.delete_collection(restore_coll)
    t_rec0 = time.perf_counter()
    assert snap is not None
    client.recover_snapshot(
        collection_name=restore_coll,
        location=f"file:///qdrant/snapshots/{collection}/{snap.name}",
        wait=True,
    )
    snap_restore_s = round(time.perf_counter() - t_rec0, 3)
    restored_count = client.count(collection_name=restore_coll, exact=True).count
    client.delete_collection(restore_coll)

    return {
        "engine": f"qdrant_v1.13.6_{'int8' if quantized else 'fp32'}",
        "num_chunks": num_chunks,
        "dim": dim,
        "quantized": quantized,
        "ingest_seconds": round(ingest_s, 2),
        "index_ready_seconds": round(index_ready_s, 2),
        "container_ram_mb": ram_mb,
        "in_search_filter": {
            "authorized_hits": auth_hits,
            "expected_authorized": 5,
            "trap_leaks": trap_leaks,
            "passed": auth_hits == 5 and trap_leaks == 0,
        },
        "metadata_update_no_reembed_ms": metadata_update_ms,
        "metadata_update_filter_enforced": updated_excluded,
        "latency_hybrid_unfiltered": lat_unfiltered,
        "latency_hybrid_broad_school": lat_broad,
        "latency_hybrid_narrow_acl": lat_narrow,
        "backup_restore": {
            "snapshot_size_mb": round((snap.size or 0) / (1024 * 1024), 2),
            "snapshot_create_seconds": snap_create_s,
            "snapshot_restore_seconds": snap_restore_s,
            "restored_point_count": restored_count,
        },
    }


# ---------------------------------------------------------------------------
# Engine 2: PostgreSQL 16 + pgvector + GIN tsvector
# ---------------------------------------------------------------------------


def benchmark_pgvector(
    *,
    dsn: str,
    container_name: str,
    num_chunks: int = 100_000,
    dim: int = 1024,
    num_queries: int = 30,
) -> dict[str, Any]:
    """Benchmark PostgreSQL 16 + pgvector HNSW (post vs iterative scan) + GIN tsvector RRF."""
    import psycopg  # type: ignore[import-not-found]
    from pgvector.psycopg import register_vector  # type: ignore[import-not-found]

    with psycopg.connect(dsn, autocommit=True) as conn:
        conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
        register_vector(conn)
        conn.execute("DROP TABLE IF EXISTS rag_spike_chunks")
        conn.execute("DROP TABLE IF EXISTS rag_spike_chunks_restore_check")
        # halfvec(1024) supports HNSW up to 4000 dims cleanly and halves index RAM vs fp32.
        conn.execute(
            f"""
            CREATE TABLE rag_spike_chunks (
                id BIGINT PRIMARY KEY,
                chunk_id TEXT NOT NULL,
                school_id TEXT NOT NULL,
                space_id TEXT NOT NULL,
                document_id TEXT NOT NULL,
                version_id TEXT NOT NULL,
                version_no INT NOT NULL,
                role_names TEXT[] NOT NULL,
                group_ids TEXT[] NOT NULL,
                deleted BOOLEAN NOT NULL,
                language TEXT NOT NULL,
                text TEXT NOT NULL,
                tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED,
                embedding halfvec({dim}) NOT NULL
            )
            """
        )

        mat = generate_dense_matrix_numpy(num_chunks, dim)
        probe_q, auth_v, trap_v = _build_adversarial_vectors(dim)
        sec_rows = _adversarial_records(num_chunks)

        t_ingest0 = time.perf_counter()
        insert_sql = (
            "INSERT INTO rag_spike_chunks "
            "(id, chunk_id, school_id, space_id, document_id, version_id, version_no, "
            "role_names, group_ids, deleted, language, text, embedding) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)"
        )
        with conn.cursor() as cur:
            batch_rows = []
            for idx in range(num_chunks):
                meta = build_synthetic_metadata(idx)
                batch_rows.append(
                    (
                        idx,
                        meta.chunk_id,
                        meta.school_id,
                        meta.space_id,
                        meta.document_id,
                        meta.version_id,
                        meta.version_no,
                        meta.role_names,
                        meta.group_ids,
                        meta.deleted,
                        meta.language,
                        meta.text,
                        mat[idx].tolist(),
                    )
                )
                if len(batch_rows) == 1000:
                    cur.executemany(insert_sql, batch_rows)
                    batch_rows.clear()
            if batch_rows:
                cur.executemany(insert_sql, batch_rows)

            sec_batch = [
                (
                    rec.point_idx,
                    rec.chunk_id,
                    rec.school_id,
                    rec.space_id,
                    rec.document_id,
                    rec.version_id,
                    rec.version_no,
                    rec.role_names,
                    rec.group_ids,
                    rec.deleted,
                    rec.language,
                    rec.text,
                    auth_v if kind == "auth" else trap_v,
                )
                for rec, kind in sec_rows
            ]
            cur.executemany(insert_sql, sec_batch)
        ingest_s = time.perf_counter() - t_ingest0

        t_idx0 = time.perf_counter()
        conn.execute(
            "CREATE INDEX idx_rag_spike_hnsw ON rag_spike_chunks "
            "USING hnsw (embedding halfvec_cosine_ops) WITH (m = 16, ef_construction = 64)"
        )
        conn.execute("CREATE INDEX idx_rag_spike_tsv ON rag_spike_chunks USING gin (tsv)")
        conn.execute("CREATE INDEX idx_rag_spike_school ON rag_spike_chunks (school_id, deleted)")
        conn.execute("CREATE INDEX idx_rag_spike_roles ON rag_spike_chunks USING gin (role_names)")
        conn.execute("CREATE INDEX idx_rag_spike_groups ON rag_spike_chunks USING gin (group_ids)")
        conn.execute("ANALYZE rag_spike_chunks")
        index_build_s = time.perf_counter() - t_idx0
        ram_mb = _docker_container_ram_mb(container_name)

        where_sec, params_sec = build_pgvector_where_clause(
            AccessQuerySpec(
                school_id="school-sec-probe",
                role_name="STUDENT",
                group_id="group-sec-001",
                excluded_version_id="99999999-9999-4999-8999-999999999999",
            )
        )

        # Compare default post-filter (`off`) vs pgvector 0.8 `iterative_scan=strict_order`.
        sec_select_sql = (
            f"SELECT chunk_id FROM rag_spike_chunks WHERE {where_sec} "
            f"ORDER BY embedding <=> %s::halfvec({dim}) LIMIT 10"
        )
        conn.execute("SET hnsw.iterative_scan = off")
        off_rows = conn.execute(sec_select_sql, [*params_sec, probe_q]).fetchall()
        off_hits = sum(1 for (cid,) in off_rows if str(cid).startswith("auth-target-"))
        off_leaks = sum(1 for (cid,) in off_rows if str(cid).startswith("trap-"))

        conn.execute("SET hnsw.iterative_scan = strict_order")
        conn.execute("SET hnsw.max_scan_tuples = 20000")
        on_rows = conn.execute(sec_select_sql, [*params_sec, probe_q]).fetchall()
        on_hits = sum(1 for (cid,) in on_rows if str(cid).startswith("auth-target-"))
        on_leaks = sum(1 for (cid,) in on_rows if str(cid).startswith("trap-"))

        # Metadata update without re-embedding.
        t_upd0 = time.perf_counter()
        conn.execute(
            "UPDATE rag_spike_chunks SET deleted = TRUE, role_names = ARRAY['SCHOOL_ADMIN'] "
            "WHERE id = %s",
            [num_chunks],
        )
        metadata_update_ms = round((time.perf_counter() - t_upd0) * 1000.0, 3)
        after_upd = conn.execute(sec_select_sql, [*params_sec, probe_q]).fetchall()
        updated_excluded = (
            all(str(cid) != "auth-target-0" for (cid,) in after_upd) and len(after_upd) == 4
        )
        conn.execute(
            "UPDATE rag_spike_chunks SET deleted = FALSE, role_names = ARRAY['STUDENT'] "
            "WHERE id = %s",
            [num_chunks],
        )

        # Hybrid RRF SQL CTE benchmark (unfiltered, broad school, narrow ACL).
        def _run_hybrid_sql(
            where_sql: str | None, where_params: list[Any], q_vec: list[float], term: str
        ) -> list[Any]:
            filter_prefix = f"WHERE {where_sql}" if where_sql else ""
            lex_prefix = (
                f"WHERE ({where_sql}) AND tsv @@ plainto_tsquery('simple', %s)"
                if where_sql
                else "WHERE tsv @@ plainto_tsquery('simple', %s)"
            )
            sql = f"""
                WITH dense AS (
                    SELECT id, ROW_NUMBER() OVER (ORDER BY embedding <=> %s::halfvec({dim})) AS r
                    FROM rag_spike_chunks
                    {filter_prefix}
                    ORDER BY embedding <=> %s::halfvec({dim})
                    LIMIT 25
                ),
                lexical AS (
                    SELECT id,
                           ROW_NUMBER() OVER (
                               ORDER BY ts_rank_cd(tsv, plainto_tsquery('simple', %s)) DESC
                           ) AS r
                    FROM rag_spike_chunks
                    {lex_prefix}
                    ORDER BY ts_rank_cd(tsv, plainto_tsquery('simple', %s)) DESC
                    LIMIT 25
                )
                SELECT COALESCE(dense.id, lexical.id) AS id,
                       COALESCE(1.0 / (60 + dense.r), 0.0)
                       + COALESCE(1.0 / (60 + lexical.r), 0.0) AS score
                FROM dense FULL OUTER JOIN lexical ON dense.id = lexical.id
                ORDER BY score DESC
                LIMIT 10
            """
            full_params = [q_vec, *where_params, q_vec, term, *where_params, term, term]
            return list(conn.execute(sql, full_params).fetchall())

        where_broad, params_broad = "school_id = %s AND deleted = FALSE", ["school-00"]
        where_narrow, params_narrow = build_pgvector_where_clause(
            AccessQuerySpec(school_id="school-00", role_name="STUDENT", group_id="group-010")
        )

        for w_s, w_p in ((None, []), (where_broad, params_broad), (where_narrow, params_narrow)):
            _run_hybrid_sql(w_s, w_p, probe_q, "assiduité")

        def _bench_sql(w_s: str | None, w_p: list[Any]) -> dict[str, float]:
            times: list[float] = []
            for q_i in range(num_queries):
                qv = build_unit_vector(50_000 + q_i, dim)
                t0 = time.perf_counter()
                _run_hybrid_sql(w_s, w_p, qv, f"CODE-REG-{(q_i * 10):04d}")
                times.append((time.perf_counter() - t0) * 1000.0)
            return compute_latency_summary(times)

        lat_unfiltered = _bench_sql(None, [])
        lat_broad = _bench_sql(where_broad, params_broad)
        lat_narrow = _bench_sql(where_narrow, params_narrow)

    # Backup/restore via pg_dump size check (streamed inside container without leaving trash files).
    t_dump0 = time.perf_counter()
    dump_proc = subprocess.run(
        [
            "docker",
            "exec",
            container_name,
            "sh",
            "-c",
            "pg_dump -U postgres -Fc -t rag_spike_chunks | wc -c",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    dump_s = round(time.perf_counter() - t_dump0, 3)
    dump_bytes = int(dump_proc.stdout.strip() or "0")

    return {
        "engine": "postgres16_pgvector_halfvec_tsvector",
        "num_chunks": num_chunks,
        "dim": dim,
        "ingest_seconds": round(ingest_s, 2),
        "index_build_seconds": round(index_build_s, 2),
        "container_ram_mb": ram_mb,
        "in_search_filter_iterative_off": {
            "authorized_hits": off_hits,
            "trap_leaks": off_leaks,
            "starvation_detected": off_hits < 5,
        },
        "in_search_filter_iterative_strict": {
            "authorized_hits": on_hits,
            "expected_authorized": 5,
            "trap_leaks": on_leaks,
            "passed": on_hits == 5 and on_leaks == 0,
        },
        "metadata_update_no_reembed_ms": metadata_update_ms,
        "metadata_update_filter_enforced": updated_excluded,
        "latency_hybrid_unfiltered": lat_unfiltered,
        "latency_hybrid_broad_school": lat_broad,
        "latency_hybrid_narrow_acl": lat_narrow,
        "backup_restore": {
            "pg_dump_size_mb": round(dump_bytes / (1024 * 1024), 2),
            "pg_dump_seconds": dump_s,
        },
    }


# ---------------------------------------------------------------------------
# Engine 3: Meilisearch (v1.13.3) - Rust BM25 + Embedded HNSW Hybrid
# ---------------------------------------------------------------------------


def benchmark_meilisearch(
    *,
    url: str,
    api_key: str,
    container_name: str,
    num_chunks: int = 100_000,
    dim: int = 1024,
    num_queries: int = 30,
) -> dict[str, Any]:
    """Benchmark Meilisearch Rust BM25 + vector HNSW hybrid with ACL filterable attributes."""
    import meilisearch  # type: ignore[import-not-found]

    client = meilisearch.Client(url, api_key, timeout=120)
    index_uid = "orvia_spike"
    try:
        task = client.delete_index(index_uid)
        client.wait_for_task(task.task_uid, timeout_in_ms=60_000, interval_in_ms=200)
    except Exception:
        pass

    t_setup0 = time.perf_counter()
    task = client.create_index(index_uid, {"primaryKey": "id"})
    client.wait_for_task(task.task_uid, timeout_in_ms=60_000, interval_in_ms=100)
    idx_obj = client.index(index_uid)

    settings_task = idx_obj.update_settings(
        {
            "filterableAttributes": [
                "school_id",
                "role_names",
                "group_ids",
                "version_id",
                "deleted",
            ],
            "searchableAttributes": ["text"],
            "embedders": {
                "orvia": {
                    "source": "userProvided",
                    "dimensions": dim,
                }
            },
        }
    )
    client.wait_for_task(settings_task.task_uid, timeout_in_ms=60_000, interval_in_ms=100)

    mat = generate_dense_matrix_numpy(num_chunks, dim)
    probe_q, auth_v, trap_v = _build_adversarial_vectors(dim)
    sec_rows = _adversarial_records(num_chunks)

    t_ingest0 = time.perf_counter()
    last_task_uid: int | None = None
    batch_size = 2000
    for start in range(0, num_chunks, batch_size):
        end = min(num_chunks, start + batch_size)
        docs = []
        for i in range(start, end):
            meta = build_synthetic_metadata(i)
            docs.append(
                {
                    "id": i,
                    "chunk_id": meta.chunk_id,
                    "school_id": meta.school_id,
                    "space_id": meta.space_id,
                    "document_id": meta.document_id,
                    "version_id": meta.version_id,
                    "version_no": meta.version_no,
                    "role_names": meta.role_names,
                    "group_ids": meta.group_ids,
                    "deleted": meta.deleted,
                    "language": meta.language,
                    "text": meta.text,
                    "_vectors": {"orvia": mat[i].tolist()},
                }
            )
        t_resp = idx_obj.add_documents(docs)
        last_task_uid = t_resp.task_uid

    sec_docs = [
        {
            "id": rec.point_idx,
            "chunk_id": rec.chunk_id,
            "school_id": rec.school_id,
            "space_id": rec.space_id,
            "document_id": rec.document_id,
            "version_id": rec.version_id,
            "version_no": rec.version_no,
            "role_names": rec.role_names,
            "group_ids": rec.group_ids,
            "deleted": rec.deleted,
            "language": rec.language,
            "text": rec.text,
            "_vectors": {"orvia": auth_v if kind == "auth" else trap_v},
        }
        for rec, kind in sec_rows
    ]
    sec_resp = idx_obj.add_documents(sec_docs)
    last_task_uid = sec_resp.task_uid
    assert last_task_uid is not None
    client.wait_for_task(last_task_uid, timeout_in_ms=600_000, interval_in_ms=500)
    ingest_and_index_s = time.perf_counter() - t_ingest0
    ram_mb = _docker_container_ram_mb(container_name)

    sec_filter = build_meilisearch_filter(
        AccessQuerySpec(
            school_id="school-sec-probe",
            role_name="STUDENT",
            group_id="group-sec-001",
            excluded_version_id="99999999-9999-4999-8999-999999999999",
        )
    )
    sec_res = idx_obj.search(
        "PROBE-TOKEN",
        {
            "vector": probe_q,
            "hybrid": {"semanticRatio": 0.65, "embedder": "orvia"},
            "filter": sec_filter,
            "limit": 10,
        },
    )
    sec_ids = [str(hit.get("chunk_id", "")) for hit in sec_res.get("hits", [])]
    auth_hits = sum(1 for cid in sec_ids if cid.startswith("auth-target-"))
    trap_leaks = sum(1 for cid in sec_ids if cid.startswith("trap-"))

    # Partial document update without re-sending _vectors.
    t_upd0 = time.perf_counter()
    upd_task = idx_obj.update_documents(
        [{"id": num_chunks, "deleted": True, "role_names": ["SCHOOL_ADMIN"]}]
    )
    client.wait_for_task(upd_task.task_uid, timeout_in_ms=60_000, interval_in_ms=50)
    metadata_update_ms = round((time.perf_counter() - t_upd0) * 1000.0, 3)
    after_upd = idx_obj.search(
        "PROBE-TOKEN",
        {
            "vector": probe_q,
            "hybrid": {"semanticRatio": 0.65, "embedder": "orvia"},
            "filter": sec_filter,
            "limit": 10,
        },
    )
    after_ids = [str(hit.get("chunk_id", "")) for hit in after_upd.get("hits", [])]
    updated_excluded = "auth-target-0" not in after_ids and len(after_ids) == 4
    restore_upd = idx_obj.update_documents(
        [{"id": num_chunks, "deleted": False, "role_names": ["STUDENT"]}]
    )
    client.wait_for_task(restore_upd.task_uid, timeout_in_ms=60_000, interval_in_ms=50)

    broad_filter = 'school_id = "school-00" AND deleted = false'
    narrow_filter = build_meilisearch_filter(
        AccessQuerySpec(school_id="school-00", role_name="STUDENT", group_id="group-010")
    )

    for flt in (None, broad_filter, narrow_filter):
        params: dict[str, Any] = {
            "vector": probe_q,
            "hybrid": {"semanticRatio": 0.65, "embedder": "orvia"},
            "limit": 10,
        }
        if flt:
            params["filter"] = flt
        idx_obj.search("assiduité", params)

    def _bench_meili(flt: str | None) -> dict[str, float]:
        times: list[float] = []
        for q_i in range(num_queries):
            qv = build_unit_vector(50_000 + q_i, dim)
            params: dict[str, Any] = {
                "vector": qv,
                "hybrid": {"semanticRatio": 0.65, "embedder": "orvia"},
                "limit": 10,
            }
            if flt:
                params["filter"] = flt
            t0 = time.perf_counter()
            idx_obj.search(f"CODE-REG-{(q_i * 10):04d}", params)
            times.append((time.perf_counter() - t0) * 1000.0)
        return compute_latency_summary(times)

    t_dump0 = time.perf_counter()
    dump_task = client.create_dump()
    client.wait_for_task(dump_task.task_uid, timeout_in_ms=300_000, interval_in_ms=500)
    dump_s = round(time.perf_counter() - t_dump0, 3)

    return {
        "engine": "meilisearch_v1.13.3_bm25_hnsw",
        "num_chunks": num_chunks,
        "dim": dim,
        "ingest_and_index_seconds": round(ingest_and_index_s, 2),
        "setup_total_seconds": round(time.perf_counter() - t_setup0, 2),
        "container_ram_mb": ram_mb,
        "in_search_filter": {
            "authorized_hits": auth_hits,
            "expected_authorized": 5,
            "trap_leaks": trap_leaks,
            "passed": auth_hits == 5 and trap_leaks == 0,
        },
        "metadata_update_no_reembed_ms": metadata_update_ms,
        "metadata_update_filter_enforced": updated_excluded,
        "latency_hybrid_unfiltered": _bench_meili(None),
        "latency_hybrid_broad_school": _bench_meili(broad_filter),
        "latency_hybrid_narrow_acl": _bench_meili(narrow_filter),
        "backup_restore": {
            "dump_create_seconds": dump_s,
            "dump_uid": dump_task.task_uid,
        },
    }


def _main() -> int:
    parser = argparse.ArgumentParser(description="Run #210 vector store 100k chunk spike.")
    parser.add_argument(
        "--engine",
        required=True,
        choices=["qdrant_fp32", "qdrant_int8", "pgvector", "meilisearch"],
    )
    parser.add_argument("--url", default="http://127.0.0.1:6333")
    parser.add_argument("--api-key", default="orvia-meili-spike-key")
    parser.add_argument("--container-name", required=True)
    parser.add_argument("--num-chunks", type=int, default=100_000)
    parser.add_argument("--dim", type=int, default=1024)
    parser.add_argument("--num-queries", type=int, default=30)
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()

    if args.engine in {"qdrant_fp32", "qdrant_int8"}:
        payload = benchmark_qdrant(
            url=args.url,
            container_name=args.container_name,
            num_chunks=args.num_chunks,
            dim=args.dim,
            quantized=(args.engine == "qdrant_int8"),
            num_queries=args.num_queries,
        )
    elif args.engine == "pgvector":
        payload = benchmark_pgvector(
            dsn=args.url,
            container_name=args.container_name,
            num_chunks=args.num_chunks,
            dim=args.dim,
            num_queries=args.num_queries,
        )
    else:
        payload = benchmark_meilisearch(
            url=args.url,
            api_key=args.api_key,
            container_name=args.container_name,
            num_chunks=args.num_chunks,
            dim=args.dim,
            num_queries=args.num_queries,
        )

    rendered = json.dumps(payload, indent=2, ensure_ascii=False)
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered + "\n", encoding="utf-8")
    else:
        print(rendered)
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(_main())
