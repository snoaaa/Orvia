"""Load & concurrency scaling benchmark for Orvia RAG (#273)."""

from __future__ import annotations

import asyncio
import hashlib
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID, uuid4, uuid5

import httpx
from pydantic import BaseModel, ConfigDict, Field

from orvia_rag.contracts import (
    AccessFilter,
    AccessRuleSnapshot,
    RagIngestRequest,
    RagQueryRequest,
    RagSearchRequest,
)
from orvia_rag.eval.harness import RagEvalClient
from orvia_rag.eval.metrics import PercentileStats, compute_percentiles
from orvia_rag.eval.s3_uploader import MinioS3Uploader

LOAD_UUID_NAMESPACE = UUID("6b8b4567-2c5d-4b88-8b2c-1234567890ab")


class ScalingAxisSpec(BaseModel):
    """Documented operational scaling knob for one architectural axis (§6, #273)."""

    model_config = ConfigDict(extra="forbid")

    axis: str
    bottleneck_signal: str
    config_and_infra_levers: list[str]
    expected_impact: str


DEFAULT_SCALING_AXES: list[ScalingAxisSpec] = [
    ScalingAxisSpec(
        axis="1. More Documents (Corpus Size)",
        bottleneck_signal="Qdrant RAM/index scan latency & ingestion backlog duration",
        config_and_infra_levers=[
            (
                "Increase RAG_VECTOR_UPSERT_BATCH_SIZE (64 -> 128) and "
                "RAG_EMBEDDING_BATCH_SIZE (32 -> 64)"
            ),
            "Enable Qdrant scalar quantization (int8) & HNSW payload indexes per collection",
            (
                "Shard large institutions onto dedicated Qdrant collections via "
                "rag_collection_configs + blue/green reindex (#238)"
            ),
        ],
        expected_impact="Sustains 10x-100x chunks with flat sub-50ms ANN filtered lookup.",
    ),
    ScalingAxisSpec(
        axis="2. More Requests (Concurrency & QPS)",
        bottleneck_signal="Reranker CPU saturation, DeepSeek tail latency, or worker lag",
        config_and_infra_levers=[
            (
                "Scale stateless rag API replicas behind proxy + scale "
                "bge-m3-embedder CPU threads/replicas"
            ),
            "Scale rag-worker replicas / RAG_WORKER_CONCURRENCY (2 -> 4-8) with Redis leases",
            (
                "Tune RAG_RERANK_CANDIDATE_LIMIT (8..16) and "
                "RAG_CACHE_ANSWER_TTL_SECONDS (300s+) for repeated FAQs"
            ),
        ],
        expected_impact="Linear throughput scaling up to LLM provider RPM limits.",
    ),
    ScalingAxisSpec(
        axis="3. More Domains (Schools / Jurisdictions / Languages)",
        bottleneck_signal="Cross-school filter selectivity or domain vocabulary drift",
        config_and_infra_levers=[
            "Isolate schools into dedicated school_collection mappings in rag_collection_configs",
            "Configure school-specific language hints (fr/en) & calibrated evidence thresholds",
            "Route heavy domains to separate MinIO buckets/prefixes and dedicated Qdrant clusters",
        ],
        expected_impact="Zero noisy-neighbor impact and sub-linear per-school index size.",
    ),
    ScalingAxisSpec(
        axis="4. More Teams (Product Surfaces & AI Capabilities)",
        bottleneck_signal="Prompt/embedding upgrades or rate-limit contention across teams",
        config_and_infra_levers=[
            (
                "Use model-provider primary+fallback chains per role "
                "(generation, query_rewriter, reranker, vision)"
            ),
            (
                "Roll out chunk/embedding changes via shadow collection rebuild + "
                "atomic alias cutover"
            ),
            (
                "Separate worker pools and rate budgets "
                "(RAG_DAILY_USER_QUESTION_LIMIT / RAG_DAILY_GLOBAL_SPEND_LIMIT)"
            ),
        ],
        expected_impact="Independent deployments across teams with zero-downtime reindexing.",
    ),
]


class IngestLoadSummary(BaseModel):
    """Benchmark metrics for 10x document indexing wave (#273)."""

    model_config = ConfigDict(extra="forbid")

    documents_submitted: int
    documents_completed: int
    documents_failed: int
    total_chunks_indexed: int
    wall_time_ms: float
    docs_per_second: float
    chunks_per_second: float
    job_latency_ms: PercentileStats


class QueryConcurrencyTierResult(BaseModel):
    """Latency, QPS, and error metrics for one concurrency level (#273)."""

    model_config = ConfigDict(extra="forbid")

    mode: str
    concurrency: int
    total_requests: int
    errors: int
    error_rate: float
    wall_time_ms: float
    qps: float
    latency_ms: PercentileStats
    retrieval_mean_ms: float = 0.0
    rerank_mean_ms: float = 0.0
    generation_mean_ms: float = 0.0


class LoadTestReport(BaseModel):
    """Complete load & scaling report saved to JSON & Markdown (#273)."""

    model_config = ConfigDict(extra="forbid")

    run_id: str
    generated_at: str = Field(default_factory=lambda: datetime.now(tz=UTC).isoformat())
    target_url: str
    ingest_load: IngestLoadSummary
    search_tiers: list[QueryConcurrencyTierResult] = Field(default_factory=list)
    query_tiers: list[QueryConcurrencyTierResult] = Field(default_factory=list)
    cold_query_ms: float = 0.0
    warm_cache_query_ms: float = 0.0
    scaling_axes: list[ScalingAxisSpec] = Field(default_factory=lambda: list(DEFAULT_SCALING_AXES))
    cleanup_deleted_docs: int = 0


def _synthetic_doc_markdown(idx: int) -> tuple[str, bytes]:
    """Generate a realistic multi-section ~4-5 chunk institutional Markdown document."""
    topic_num = idx + 1
    code = f"LOAD-REG-{topic_num:04d}"
    text = (
        f"# Procedure Academique Orvia #{topic_num} ({code})\n\n"
        f"## Section 1 : Conditions d'Acces et Inscription\n"
        f"Le dossier administratif {code} exige une validation au bureau S-{100 + (idx % 40)} "
        f"au moins 10 jours ouvres avant la date limite du semestre {1 + (idx % 2)}. "
        f"Les frais forfaitaires associes au module {topic_num} "
        f"sont de {250 + (idx % 10) * 25} EUR.\n\n"
        f"## Section 2 : Equipement et Securite en Laboratoire\n"
        f"L'acces aux postes de travaux pratiques du batiment B-{1 + (idx % 6)} requiert le badge "
        f"numerique valide et le respect de la consigne de securite CS-{topic_num:03d}. "
        f"Tout emprunt de materiel technique doit etre enregistre sur le registre electronique "
        f"et restitue sous {24 + (idx % 3) * 24} heures.\n\n"
        f"## Section 3 : Evaluation et Ratrapage\n"
        f"La note minimale de validation pour l'unite d'enseignement UE-{topic_num:03d} est "
        f"fixee a 10.0/20 avec une ponderation de 40% controle continu et 60% examen terminal.\n"
    )
    return code, text.encode("utf-8")


async def _stage_synthetic_bytes(
    *,
    storage_key: str,
    payload: bytes,
    storage_mode: str,
    local_storage_root: Path | None,
    s3_uploader: MinioS3Uploader | None,
) -> str:
    checksum = hashlib.sha256(payload).hexdigest()
    if storage_mode == "s3":
        if s3_uploader is None:
            raise ValueError("s3_uploader is required when storage_mode='s3'")
        await s3_uploader.put_bytes(
            storage_key=storage_key,
            payload=payload,
            content_type="text/markdown",
        )
    else:
        root = local_storage_root or Path("./api/storage")
        target = root / storage_key
        await asyncio.to_thread(_write_bytes_sync, target, payload)
    return checksum


def _write_bytes_sync(target: Path, payload: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)


async def _run_search_tier(
    *,
    client: RagEvalClient,
    concurrency: int,
    total_requests: int,
    school_id: str,
    space_id: str,
    access_filter: AccessFilter,
    queries: Sequence[str],
    run_id: str,
) -> QueryConcurrencyTierResult:
    sem = asyncio.Semaphore(concurrency)
    latencies: list[float] = []
    errors = 0

    async def _one(i: int) -> None:
        nonlocal errors
        q_text = queries[i % len(queries)]
        async with sem:
            started = time.perf_counter()
            try:
                resp = await client.search(
                    RagSearchRequest(
                        request_id=f"load-s-{run_id}-c{concurrency}-{i}",
                        query=q_text,
                        access_filter=access_filter,
                        space_ids=[space_id],
                        language="fr",
                        top_k=8,
                        rerank=True,
                    )
                )
                latencies.append(round((time.perf_counter() - started) * 1000.0, 2))
                _ = resp.total_hits
            except Exception:
                errors += 1

    wall_start = time.perf_counter()
    await asyncio.gather(*(_one(i) for i in range(total_requests)))
    wall_ms = round((time.perf_counter() - wall_start) * 1000.0, 2)
    qps = round(total_requests / max(0.001, wall_ms / 1000.0), 2)
    _ = school_id
    return QueryConcurrencyTierResult(
        mode="search",
        concurrency=concurrency,
        total_requests=total_requests,
        errors=errors,
        error_rate=round(errors / max(1, total_requests), 4),
        wall_time_ms=wall_ms,
        qps=qps,
        latency_ms=compute_percentiles(latencies),
    )


async def _run_query_tier(
    *,
    client: RagEvalClient,
    concurrency: int,
    total_requests: int,
    space_id: str,
    access_filter: AccessFilter,
    queries: Sequence[str],
    run_id: str,
) -> QueryConcurrencyTierResult:
    sem = asyncio.Semaphore(concurrency)
    latencies: list[float] = []
    retrieval_times: list[float] = []
    rerank_times: list[float] = []
    generation_times: list[float] = []
    errors = 0

    async def _one(i: int) -> None:
        nonlocal errors
        q_text = f"{queries[i % len(queries)]} (ref {i})"
        async with sem:
            started = time.perf_counter()
            try:
                resp = await client.query(
                    RagQueryRequest(
                        request_id=f"load-q-{run_id}-c{concurrency}-{i}",
                        conversation_id=str(
                            uuid5(LOAD_UUID_NAMESPACE, f"q-conv:{run_id}:{concurrency}:{i}")
                        ),
                        message_id=str(uuid4()),
                        question=q_text,
                        space_ids=[space_id],
                        language="fr",
                        access_filter=access_filter,
                        trace=False,
                    )
                )
                latencies.append(round((time.perf_counter() - started) * 1000.0, 2))
                if resp.metrics is not None:
                    retrieval_times.append(resp.metrics.retrieval_ms)
                    rerank_times.append(resp.metrics.rerank_ms)
                    generation_times.append(resp.metrics.generation_ms)
            except Exception:
                errors += 1

    wall_start = time.perf_counter()
    await asyncio.gather(*(_one(i) for i in range(total_requests)))
    wall_ms = round((time.perf_counter() - wall_start) * 1000.0, 2)
    qps = round(total_requests / max(0.001, wall_ms / 1000.0), 2)
    return QueryConcurrencyTierResult(
        mode="query",
        concurrency=concurrency,
        total_requests=total_requests,
        errors=errors,
        error_rate=round(errors / max(1, total_requests), 4),
        wall_time_ms=wall_ms,
        qps=qps,
        latency_ms=compute_percentiles(latencies),
        retrieval_mean_ms=(
            round(sum(retrieval_times) / len(retrieval_times), 2) if retrieval_times else 0.0
        ),
        rerank_mean_ms=(round(sum(rerank_times) / len(rerank_times), 2) if rerank_times else 0.0),
        generation_mean_ms=(
            round(sum(generation_times) / len(generation_times), 2) if generation_times else 0.0
        ),
    )


async def run_load_and_scaling_benchmark(
    *,
    base_url: str,
    service_token: str,
    num_documents: int = 200,
    search_concurrency_levels: Sequence[int] = (1, 4, 8, 12),
    query_concurrency_levels: Sequence[int] = (1, 4, 8),
    requests_per_search_tier: int = 16,
    requests_per_query_tier: int = 8,
    storage_mode: str = "s3",
    local_storage_root: Path | None = None,
    s3_uploader: MinioS3Uploader | None = None,
    cleanup: bool = True,
    transport: httpx.AsyncBaseTransport | None = None,
) -> LoadTestReport:
    """Index 10x documents & run concurrent search/query tiers, then clean up (#273)."""
    run_id = f"load-{int(time.time())}-{uuid4().hex[:6]}"
    school_id = str(uuid5(LOAD_UUID_NAMESPACE, f"school:{run_id}"))
    space_id = str(uuid5(LOAD_UUID_NAMESPACE, f"space:{run_id}"))
    access_rule = [AccessRuleSnapshot(type="school", target_id=school_id)]
    access_filter = AccessFilter(
        user_id=str(uuid5(LOAD_UUID_NAMESPACE, f"user:{run_id}")),
        school_ids=[school_id],
        role_names=["student"],
        allow_all_schools=False,
    )

    doc_records: list[tuple[str, str, str, str]] = []
    probe_queries: list[str] = []

    async with RagEvalClient(
        base_url=base_url,
        service_token=service_token,
        transport=transport,
        timeout_seconds=120.0,
    ) as client:
        await client.ready()

        # Phase 1: Stage & ingest `num_documents` synthetic docs (default 200 = 10x corpus).
        ingest_wall_start = time.perf_counter()
        upload_sem = asyncio.Semaphore(8)
        job_entries: list[tuple[str, float]] = []
        submit_failures = 0

        async def _submit_doc(idx: int) -> None:
            nonlocal submit_failures
            code, payload = _synthetic_doc_markdown(idx)
            doc_id = str(uuid5(LOAD_UUID_NAMESPACE, f"doc:{run_id}:{idx}"))
            ver_id = str(uuid5(LOAD_UUID_NAMESPACE, f"ver:{run_id}:{idx}"))
            storage_key = f"loadtest/{run_id}/{doc_id}/v1/doc_{idx:04d}.md"
            if idx < 24:
                probe_queries.append(
                    f"Quels sont les frais forfaitaires et le delai pour le dossier {code} ?"
                )
            async with upload_sem:
                try:
                    checksum = await _stage_synthetic_bytes(
                        storage_key=storage_key,
                        payload=payload,
                        storage_mode=storage_mode,
                        local_storage_root=local_storage_root,
                        s3_uploader=s3_uploader,
                    )
                    submitted_at = time.perf_counter()
                    accepted = await client.submit_ingest(
                        RagIngestRequest(
                            request_id=f"{run_id}-ing-{idx}",
                            action="index",
                            idempotency_key=f"{run_id}:idx:{idx}",
                            school_id=school_id,
                            space_id=space_id,
                            document_id=doc_id,
                            version_id=ver_id,
                            version_no=1,
                            storage_key=storage_key,
                            mime_type="text/markdown",
                            checksum=checksum,
                            language_hint="fr",
                            access_rules=access_rule,
                        )
                    )
                    doc_records.append((doc_id, ver_id, storage_key, checksum))
                    job_entries.append((accepted.job_id, submitted_at))
                except Exception:
                    submit_failures += 1

        await asyncio.gather(*(_submit_doc(i) for i in range(num_documents)))

        poll_sem = asyncio.Semaphore(16)
        job_latencies: list[float] = []
        completed_chunks = 0
        completed_docs = 0
        failed_jobs = submit_failures

        async def _await_job(job_id: str, submitted_at: float) -> None:
            nonlocal completed_chunks, completed_docs, failed_jobs
            async with poll_sem:
                try:
                    st = await client.wait_for_job(
                        job_id,
                        poll_seconds=0.35,
                        timeout_seconds=300.0,
                    )
                    job_latencies.append(round((time.perf_counter() - submitted_at) * 1000.0, 2))
                    completed_chunks += st.chunk_count
                    completed_docs += 1
                except Exception:
                    failed_jobs += 1

        await asyncio.gather(*(_await_job(jid, t0) for jid, t0 in job_entries))
        ingest_wall_ms = round((time.perf_counter() - ingest_wall_start) * 1000.0, 2)
        wall_sec = max(0.001, ingest_wall_ms / 1000.0)

        ingest_load = IngestLoadSummary(
            documents_submitted=num_documents,
            documents_completed=completed_docs,
            documents_failed=failed_jobs,
            total_chunks_indexed=completed_chunks,
            wall_time_ms=ingest_wall_ms,
            docs_per_second=round(completed_docs / wall_sec, 2),
            chunks_per_second=round(completed_chunks / wall_sec, 2),
            job_latency_ms=compute_percentiles(job_latencies),
        )

        # Phase 2: Search concurrency ramp.
        search_tiers: list[QueryConcurrencyTierResult] = []
        if probe_queries:
            for conc in search_concurrency_levels:
                search_tiers.append(
                    await _run_search_tier(
                        client=client,
                        concurrency=conc,
                        total_requests=requests_per_search_tier,
                        school_id=school_id,
                        space_id=space_id,
                        access_filter=access_filter,
                        queries=probe_queries,
                        run_id=run_id,
                    )
                )

        # Phase 3: End-to-end query concurrency ramp + cold vs warm cache benchmark.
        query_tiers: list[QueryConcurrencyTierResult] = []
        cold_ms = 0.0
        warm_ms = 0.0
        if probe_queries:
            for conc in query_concurrency_levels:
                query_tiers.append(
                    await _run_query_tier(
                        client=client,
                        concurrency=conc,
                        total_requests=requests_per_query_tier,
                        space_id=space_id,
                        access_filter=access_filter,
                        queries=probe_queries,
                        run_id=run_id,
                    )
                )

            cache_q = "Quelle est la consigne de securite et note minimale pour LOAD-REG-0001 ?"
            cache_conv = str(uuid5(LOAD_UUID_NAMESPACE, f"cache-probe:{run_id}"))
            t_cold = time.perf_counter()
            await client.query(
                RagQueryRequest(
                    request_id=f"{run_id}-cold",
                    conversation_id=cache_conv,
                    message_id=str(uuid4()),
                    question=cache_q,
                    space_ids=[space_id],
                    language="fr",
                    access_filter=access_filter,
                )
            )
            cold_ms = round((time.perf_counter() - t_cold) * 1000.0, 2)

            t_warm = time.perf_counter()
            await client.query(
                RagQueryRequest(
                    request_id=f"{run_id}-warm",
                    conversation_id=cache_conv,
                    message_id=str(uuid4()),
                    question=cache_q,
                    space_ids=[space_id],
                    language="fr",
                    access_filter=access_filter,
                )
            )
            warm_ms = round((time.perf_counter() - t_warm) * 1000.0, 2)

        # Phase 4: Optional cleanup of synthetic docs & storage objects.
        cleanup_deleted = 0
        if cleanup and doc_records:
            del_sem = asyncio.Semaphore(16)

            async def _delete_one(
                doc_id: str, ver_id: str, storage_key: str, checksum: str
            ) -> None:
                nonlocal cleanup_deleted
                async with del_sem:
                    try:
                        acc = await client.submit_ingest(
                            RagIngestRequest(
                                request_id=f"{run_id}-del-{doc_id[:8]}",
                                action="delete",
                                idempotency_key=f"{run_id}:del:{doc_id}",
                                school_id=school_id,
                                space_id=space_id,
                                document_id=doc_id,
                                version_id=ver_id,
                                version_no=1,
                                storage_key=storage_key,
                                mime_type="text/markdown",
                                checksum=checksum,
                                access_rules=[],
                            )
                        )
                        await client.wait_for_job(
                            acc.job_id, poll_seconds=0.35, timeout_seconds=120.0
                        )
                        if storage_mode == "s3" and s3_uploader is not None:
                            await s3_uploader.delete_object(storage_key)
                        elif local_storage_root is not None:
                            target = local_storage_root / storage_key
                            await asyncio.to_thread(target.unlink, missing_ok=True)
                        cleanup_deleted += 1
                    except Exception:
                        pass

            await asyncio.gather(*(_delete_one(*rec) for rec in doc_records))

    return LoadTestReport(
        run_id=run_id,
        target_url=base_url,
        ingest_load=ingest_load,
        search_tiers=search_tiers,
        query_tiers=query_tiers,
        cold_query_ms=cold_ms,
        warm_cache_query_ms=warm_ms,
        cleanup_deleted_docs=cleanup_deleted,
    )


__all__ = [
    "DEFAULT_SCALING_AXES",
    "IngestLoadSummary",
    "LoadTestReport",
    "QueryConcurrencyTierResult",
    "ScalingAxisSpec",
    "run_load_and_scaling_benchmark",
]
