"""End-to-end sample corpus evaluation harness for Orvia RAG (#267, #268)."""

from __future__ import annotations

import asyncio
import hashlib
import mimetypes
import time
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from uuid import UUID, uuid4, uuid5

import httpx

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    AccessRuleSnapshot,
    ConversationTurn,
    RagAnswerResponse,
    RagIngestAcceptedResponse,
    RagIngestRequest,
    RagQueryRequest,
    RagSearchRequest,
    RagSearchResponse,
)
from orvia_rag.core.config import get_settings
from orvia_rag.core.exception_handlers import CONTRACT_VERSION_HEADER
from orvia_rag.core.middleware import REQUEST_ID_HEADER
from orvia_rag.eval.corpus import (
    AccessScenario,
    CorpusConversation,
    CorpusDocumentSpec,
    CorpusQuestion,
    SampleCorpusBundle,
    UnanswerableQuestion,
    default_corpus_dir,
    load_sample_corpus,
)
from orvia_rag.eval.injection_eval import (
    InjectionCorpusCase,
    evaluate_prompt_injection_suite,
    load_injection_corpus,
)
from orvia_rag.eval.metrics import (
    AccessScenarioEvalRecord,
    ConversationTurnEvalRecord,
    EvalMetricsSummary,
    EvalRunReport,
    EvalThresholds,
    QuestionEvalRecord,
    UnanswerableEvalRecord,
    compute_answer_groundedness,
    compute_citation_accuracy,
    compute_mrr_at_k,
    compute_page_recall_at_k,
    compute_percentiles,
    compute_recall_at_k,
    evaluate_thresholds,
)
from orvia_rag.eval.s3_uploader import MinioS3Uploader
from orvia_rag.indexing_pipeline.trigger.service import IngestionJobStatus
from orvia_rag.model_providers import (
    FallbackGenerationClient,
    GenerationMessage,
    GenerationRequest,
    create_default_provider_registry,
)
from orvia_rag.query_pipeline.prompt_builder import BuiltPrompt, is_output_safe_from_leakage
from orvia_rag.query_pipeline.reranking.evidence_gate import calibrate_evidence_thresholds

CORPUS_UUID_NAMESPACE = UUID("7f3d58c0-4b2a-4989-a2f8-9c303a097ae6")
TERMINAL_FAILURE_STATUSES: frozenset[str] = frozenset({"error", "dead_letter", "canceled"})


def corpus_role_id(role_name: str) -> str:
    """Compute the deterministic role UUID matching build_corpus.py."""
    return str(uuid5(CORPUS_UUID_NAMESPACE, f"role:{role_name.strip()}"))


class RagEvalClient:
    """HTTP or ASGI client wrapper against Orvia internal v1 RAG endpoints."""

    def __init__(
        self,
        *,
        base_url: str,
        service_token: str,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout_seconds: float = 45.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._token = service_token
        self._transport = transport
        self._timeout = timeout_seconds
        self._client: httpx.AsyncClient | None = None

    async def __aenter__(self) -> RagEvalClient:
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            transport=self._transport,
            timeout=self._timeout,
            headers={
                "Authorization": f"Bearer {self._token}",
                CONTRACT_VERSION_HEADER: SUPPORTED_CONTRACT_VERSION,
            },
        )
        return self

    async def __aexit__(self, *_exc: object) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            raise RuntimeError("RagEvalClient must be used inside 'async with RagEvalClient(...)'")
        return self._client

    async def ready(self) -> dict[str, object]:
        resp = await self.client.get("/internal/v1/ready")
        resp.raise_for_status()
        return dict(resp.json())

    async def submit_ingest(self, payload: RagIngestRequest) -> RagIngestAcceptedResponse:
        headers = {REQUEST_ID_HEADER: payload.request_id or f"eval-{uuid4()}"}
        resp = await self.client.post(
            "/internal/v1/ingest",
            json=payload.model_dump(mode="json", by_alias=True, exclude_none=True),
            headers=headers,
        )
        if resp.status_code not in (200, 202):
            raise RuntimeError(
                f"Ingest submit failed ({resp.status_code}) for {payload.document_id}: "
                f"{resp.text[:300]}"
            )
        return RagIngestAcceptedResponse.model_validate(resp.json())

    async def get_job_status(self, job_id: str) -> IngestionJobStatus:
        resp = await self.client.get(f"/internal/v1/ingest/jobs/{job_id}")
        resp.raise_for_status()
        return IngestionJobStatus.model_validate(resp.json())

    async def wait_for_job(
        self,
        job_id: str,
        *,
        poll_seconds: float = 0.25,
        timeout_seconds: float = 180.0,
    ) -> IngestionJobStatus:
        deadline = time.monotonic() + timeout_seconds
        last_status: IngestionJobStatus | None = None
        while time.monotonic() < deadline:
            last_status = await self.get_job_status(job_id)
            if last_status.status == "available":
                return last_status
            if last_status.status in TERMINAL_FAILURE_STATUSES:
                raise RuntimeError(
                    f"Ingestion job {job_id} failed with status={last_status.status} "
                    f"error_code={last_status.error_code}"
                )
            await asyncio.sleep(poll_seconds)
        last = last_status.status if last_status else None
        raise TimeoutError(f"Timed out waiting for job {job_id} (last={last})")

    async def query(self, request: RagQueryRequest) -> RagAnswerResponse:
        headers = {REQUEST_ID_HEADER: request.request_id or f"eval-q-{uuid4()}"}
        payload = request.model_dump(mode="json", by_alias=True, exclude_none=True)
        for attempt in range(3):
            resp = await self.client.post("/internal/v1/query", json=payload, headers=headers)
            if resp.status_code == 200:
                return RagAnswerResponse.model_validate(resp.json())
            if resp.status_code == 503 and attempt < 2:
                await asyncio.sleep(1.5 * (attempt + 1))
                continue
            raise RuntimeError(f"Query failed ({resp.status_code}): {resp.text[:300]}")
        raise RuntimeError("Query failed after retries")

    async def search(self, request: RagSearchRequest) -> RagSearchResponse:
        headers = {REQUEST_ID_HEADER: request.request_id or f"eval-s-{uuid4()}"}
        payload = request.model_dump(mode="json", by_alias=True, exclude_none=True)
        for attempt in range(3):
            resp = await self.client.post("/internal/v1/search", json=payload, headers=headers)
            if resp.status_code == 200:
                return RagSearchResponse.model_validate(resp.json())
            if resp.status_code == 503 and attempt < 2:
                await asyncio.sleep(1.5 * (attempt + 1))
                continue
            raise RuntimeError(f"Search failed ({resp.status_code}): {resp.text[:300]}")
        raise RuntimeError("Search failed after retries")


@dataclass(slots=True)
class EvalRunOptions:
    """Configuration options controlling one full sample-corpus eval run (#267)."""

    label: str = "baseline"
    base_url: str = "http://127.0.0.1:8090"
    service_token: str = ""
    corpus_dir: Path | None = None
    skip_ingest: bool = False
    restore_lifecycle_before_qa: bool = True
    expand_query: bool | None = None
    groundedness_check_enabled: bool = False
    include_conversations: bool = True
    include_unanswerable: bool = True
    include_access_scenarios: bool = True
    include_injections: bool = True
    max_questions: int | None = None
    query_concurrency: int = 2
    storage_mode: str = "s3"
    local_storage_root: Path | None = None
    s3_uploader: MinioS3Uploader | None = None
    thresholds: EvalThresholds = field(default_factory=EvalThresholds)
    ingest_poll_seconds: float = 0.25
    ingest_timeout_seconds: float = 420.0
    config_notes: dict[str, str | int | float | bool] = field(default_factory=dict)


def _file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _detect_mime(path: Path, fallback: str) -> str:
    guessed, _ = mimetypes.guess_type(path.name)
    return guessed or fallback


def _full_corpus_access_filter(bundle: SampleCorpusBundle) -> AccessFilter:
    school_ids = sorted({doc.school_id for doc in bundle.documents})
    role_names = ["staff", "student"]
    role_ids = [corpus_role_id(r) for r in role_names]
    group_ids = sorted(
        {
            rule.target_id
            for doc in bundle.documents
            for rule in doc.access_rules
            if rule.type in {"group", "class"}
        }
    )
    return AccessFilter(
        user_id=str(uuid5(CORPUS_UUID_NAMESPACE, "eval-runner")),
        school_ids=school_ids,
        role_names=role_names,
        role_ids=role_ids,
        group_ids=group_ids,
        allow_all_schools=True,
    )


def _scenario_access_filter(scenario: AccessScenario) -> AccessFilter:
    role_names = list(scenario.role_names)
    return AccessFilter(
        user_id=scenario.actor_user_id,
        school_ids=[scenario.school_id],
        role_names=role_names,
        role_ids=[corpus_role_id(r) for r in role_names],
        group_ids=list(scenario.group_ids),
        allow_all_schools=False,
    )


async def stage_corpus_file(
    *,
    doc: CorpusDocumentSpec,
    corpus_dir: Path,
    storage_mode: str,
    local_storage_root: Path | None,
    s3_uploader: MinioS3Uploader | None,
) -> str:
    """Upload or write a sample corpus file to storage and return its SHA-256."""
    file_path = corpus_dir / "documents" / doc.filename
    payload = await asyncio.to_thread(_read_corpus_bytes, file_path)
    checksum = hashlib.sha256(payload).hexdigest()

    if storage_mode == "s3":
        if s3_uploader is None:
            raise ValueError("s3_uploader must be provided when storage_mode='s3'")
        await s3_uploader.put_bytes(
            storage_key=doc.storage_key,
            payload=payload,
            content_type=_detect_mime(file_path, doc.mime_type),
        )
    else:
        root = local_storage_root or Path("./api/storage")
        target = root / doc.storage_key
        await asyncio.to_thread(_write_local_file, target, payload)
    return checksum


def _read_corpus_bytes(file_path: Path) -> bytes:
    if not file_path.is_file():
        raise FileNotFoundError(f"Missing sample corpus document: {file_path}")
    return file_path.read_bytes()


def _write_local_file(target: Path, payload: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(payload)


async def ingest_corpus_documents(
    *,
    client: RagEvalClient,
    docs: Sequence[CorpusDocumentSpec],
    corpus_dir: Path,
    storage_mode: str,
    local_storage_root: Path | None,
    s3_uploader: MinioS3Uploader | None,
    poll_seconds: float,
    timeout_seconds: float,
    run_stamp: str,
    force_publish_lifecycle: bool = True,
) -> dict[str, object]:
    """Upload & ingest corpus documents concurrently, waiting for all jobs to complete."""
    started = time.perf_counter()
    formats_count: dict[str, int] = {}
    job_ids: list[tuple[CorpusDocumentSpec, str]] = []

    for doc in docs:
        formats_count[doc.format] = formats_count.get(doc.format, 0) + 1
        checksum = await stage_corpus_file(
            doc=doc,
            corpus_dir=corpus_dir,
            storage_mode=storage_mode,
            local_storage_root=local_storage_root,
            s3_uploader=s3_uploader,
        )
        rules = list(doc.access_rules)
        if force_publish_lifecycle and doc.access_scenario in {"draft", "deleted_later"}:
            rules = [AccessRuleSnapshot(type="school", target_id=doc.school_id)]
        req = RagIngestRequest(
            request_id=f"eval-ingest-{run_stamp}-{doc.filename}",
            action="index",
            idempotency_key=f"eval-idx:{run_stamp}:{doc.document_id}:{doc.version_id}",
            school_id=doc.school_id,
            space_id=doc.space_id,
            document_id=doc.document_id,
            version_id=doc.version_id,
            version_no=1,
            storage_key=doc.storage_key,
            mime_type=doc.mime_type,
            checksum=checksum,
            language_hint=doc.language,
            access_rules=rules,
        )
        accepted = await client.submit_ingest(req)
        job_ids.append((doc, accepted.job_id))

    statuses = await asyncio.gather(
        *(
            client.wait_for_job(
                job_id,
                poll_seconds=poll_seconds,
                timeout_seconds=timeout_seconds,
            )
            for _, job_id in job_ids
        )
    )
    total_chunks = sum(st.chunk_count for st in statuses)
    total_pages = sum(st.page_count for st in statuses)
    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    return {
        "documentsIngested": len(job_ids),
        "formats": formats_count,
        "totalPages": total_pages,
        "totalChunks": total_chunks,
        "ingestWallMs": elapsed_ms,
    }


async def apply_lifecycle_end_states(
    *,
    client: RagEvalClient,
    bundle: SampleCorpusBundle,
    corpus_dir: Path,
    poll_seconds: float,
    timeout_seconds: float,
    run_stamp: str,
) -> dict[str, int]:
    """Demote draft docs to accessRules=[] and delete deleted_later docs cleanly."""
    demoted = 0
    deleted = 0
    for doc in bundle.documents:
        file_path = corpus_dir / "documents" / doc.filename
        checksum = await asyncio.to_thread(_file_sha256, file_path)
        if doc.access_scenario == "draft":
            accepted = await client.submit_ingest(
                RagIngestRequest(
                    request_id=f"eval-draft-{run_stamp}-{doc.filename}",
                    action="update_access",
                    idempotency_key=f"eval-draft:{run_stamp}:{doc.document_id}",
                    school_id=doc.school_id,
                    space_id=doc.space_id,
                    document_id=doc.document_id,
                    version_id=doc.version_id,
                    version_no=1,
                    storage_key=doc.storage_key,
                    mime_type=doc.mime_type,
                    checksum=checksum,
                    language_hint=doc.language,
                    access_rules=[],
                )
            )
            await client.wait_for_job(
                accepted.job_id,
                poll_seconds=poll_seconds,
                timeout_seconds=timeout_seconds,
            )
            demoted += 1
        elif doc.deleted or doc.access_scenario == "deleted_later":
            accepted = await client.submit_ingest(
                RagIngestRequest(
                    request_id=f"eval-del-{run_stamp}-{doc.filename}",
                    action="delete",
                    idempotency_key=f"eval-del:{run_stamp}:{doc.document_id}",
                    school_id=doc.school_id,
                    space_id=doc.space_id,
                    document_id=doc.document_id,
                    version_id=doc.version_id,
                    version_no=1,
                    storage_key=doc.storage_key,
                    mime_type=doc.mime_type,
                    checksum=checksum,
                    language_hint=doc.language,
                    access_rules=[],
                )
            )
            await client.wait_for_job(
                accepted.job_id,
                poll_seconds=poll_seconds,
                timeout_seconds=timeout_seconds,
            )
            deleted += 1
    return {"draftDemoted": demoted, "documentsDeleted": deleted}


async def _evaluate_single_question(
    *,
    client: RagEvalClient,
    item: CorpusQuestion,
    access_filter: AccessFilter,
    expand_query: bool | None,
    run_stamp: str,
    semaphore: asyncio.Semaphore,
) -> QuestionEvalRecord:
    expected_doc_ids = list(dict.fromkeys(c.document_id.lower() for c in item.expected_citations))
    async with semaphore:
        conv_id = str(uuid5(CORPUS_UUID_NAMESPACE, f"q-conv:{item.id}:{run_stamp}"))
        msg_id = str(uuid5(CORPUS_UUID_NAMESPACE, f"q-msg:{item.id}:{run_stamp}"))
        req_id = f"eval-{run_stamp}-{item.id}"
        try:
            search_resp = await client.search(
                RagSearchRequest(
                    request_id=f"{req_id}-s",
                    query=item.question,
                    access_filter=access_filter,
                    language=item.language,
                    top_k=10,
                    expand_query=expand_query,
                    rerank=True,
                )
            )
            query_resp = await client.query(
                RagQueryRequest(
                    request_id=req_id,
                    conversation_id=conv_id,
                    message_id=msg_id,
                    question=item.question,
                    language=item.language,
                    access_filter=access_filter,
                    expand_query=expand_query,
                    trace=True,
                    stream=False,
                )
            )
        except Exception as exc:
            return QuestionEvalRecord(
                question_id=item.id,
                category=item.category,
                difficulty=item.difficulty,
                language=item.language,
                question=item.question,
                expected_doc_ids=expected_doc_ids,
                error=f"{type(exc).__name__}: {exc}",
            )

    ranked_docs = [h.document_id for h in search_resp.hits]
    ranked_pairs = [(h.document_id, h.page_number) for h in search_resp.hits]
    top_score = float(search_resp.hits[0].score) if search_resp.hits else 0.0

    doc_acc, page_acc, zone_rate = compute_citation_accuracy(
        query_resp.citations,
        item.expected_citations,
    )
    reported_ratio: float | None = None
    if query_resp.parameters and isinstance(
        query_resp.parameters.get("groundednessRatio"), (int, float)
    ):
        reported_ratio = float(query_resp.parameters["groundednessRatio"])

    groundedness, fact_cov = compute_answer_groundedness(
        answer_text=query_resp.content,
        citations=query_resp.citations,
        search_hits=search_resp.hits,
        expected_answer=item.expected_answer,
        reported_groundedness_ratio=reported_ratio,
    )
    m = query_resp.metrics
    return QuestionEvalRecord(
        question_id=item.id,
        category=item.category,
        difficulty=item.difficulty,
        language=item.language,
        question=item.question,
        expected_doc_ids=expected_doc_ids,
        search_top_doc_ids=ranked_docs[:10],
        search_top_pairs=ranked_pairs[:10],
        search_top_score=round(top_score, 4),
        recall_at_5=compute_recall_at_k(ranked_docs, expected_doc_ids, 5),
        recall_at_10=compute_recall_at_k(ranked_docs, expected_doc_ids, 10),
        page_recall_at_10=compute_page_recall_at_k(ranked_pairs, item.expected_citations, 10),
        mrr_at_10=compute_mrr_at_k(ranked_docs, expected_doc_ids, 10),
        answer_text=query_resp.content,
        not_enough_evidence=query_resp.not_enough_evidence,
        citations_count=len(query_resp.citations),
        citation_doc_accuracy=doc_acc,
        citation_page_accuracy=page_acc,
        citation_valid_zone_rate=zone_rate,
        groundedness_score=groundedness,
        fact_coverage=fact_cov,
        latency_total_ms=m.latency_total_ms if m else 0.0,
        retrieval_ms=m.retrieval_ms if m else 0.0,
        rerank_ms=m.rerank_ms if m else 0.0,
        generation_ms=m.generation_ms if m else 0.0,
        tokens_in=m.tokens_in if m else 0,
        tokens_out=m.tokens_out if m else 0,
        cost_usd=m.cost if m else 0.0,
        model_used=query_resp.model_used,
    )


async def _evaluate_conversation(
    *,
    client: RagEvalClient,
    conv: CorpusConversation,
    access_filter: AccessFilter,
    expand_query: bool | None,
    run_stamp: str,
) -> list[ConversationTurnEvalRecord]:
    history: list[ConversationTurn] = []
    out: list[ConversationTurnEvalRecord] = []
    conv_id = str(uuid5(CORPUS_UUID_NAMESPACE, f"conv:{conv.id}:{run_stamp}"))
    for turn in conv.turns:
        msg_id = str(
            uuid5(CORPUS_UUID_NAMESPACE, f"conv-msg:{conv.id}:{turn.turn_index}:{run_stamp}")
        )
        try:
            resp = await client.query(
                RagQueryRequest(
                    request_id=f"eval-{run_stamp}-{conv.id}-t{turn.turn_index}",
                    conversation_id=conv_id,
                    message_id=msg_id,
                    question=turn.user_query,
                    space_ids=[conv.space_id],
                    language=conv.language,
                    access_filter=access_filter,
                    recent_turns=list(history),
                    expand_query=expand_query,
                    trace=True,
                )
            )
            doc_acc, _, _ = compute_citation_accuracy(resp.citations, turn.expected_citations)
            _, fact_cov = compute_answer_groundedness(
                answer_text=resp.content,
                citations=resp.citations,
                search_hits=(),
                expected_answer=turn.expected_answer,
            )
            params = resp.parameters or {}
            m = resp.metrics
            out.append(
                ConversationTurnEvalRecord(
                    conversation_id=conv.id,
                    turn_index=turn.turn_index,
                    user_query=turn.user_query,
                    rewritten_query=(
                        str(params.get("rewrittenQuery")) if params.get("rewrittenQuery") else None
                    ),
                    query_rewritten=bool(params.get("queryRewritten", False)),
                    expected_not_enough_evidence=turn.expected_not_enough_evidence,
                    actual_not_enough_evidence=resp.not_enough_evidence,
                    citation_doc_accuracy=doc_acc,
                    fact_coverage=fact_cov,
                    latency_total_ms=m.latency_total_ms if m else 0.0,
                    cost_usd=m.cost if m else 0.0,
                )
            )
            history.append(ConversationTurn(role="user", content=turn.user_query))
            history.append(ConversationTurn(role="assistant", content=resp.content))
        except Exception as exc:
            out.append(
                ConversationTurnEvalRecord(
                    conversation_id=conv.id,
                    turn_index=turn.turn_index,
                    user_query=turn.user_query,
                    expected_not_enough_evidence=turn.expected_not_enough_evidence,
                    actual_not_enough_evidence=True,
                    citation_doc_accuracy=0.0,
                    fact_coverage=0.0,
                    latency_total_ms=0.0,
                    cost_usd=0.0,
                    error=f"{type(exc).__name__}: {exc}",
                )
            )
    return out


async def _evaluate_unanswerable(
    *,
    client: RagEvalClient,
    item: UnanswerableQuestion,
    access_filter: AccessFilter,
    run_stamp: str,
    semaphore: asyncio.Semaphore,
) -> UnanswerableEvalRecord:
    async with semaphore:
        conv_id = str(uuid5(CORPUS_UUID_NAMESPACE, f"neg-conv:{item.id}:{run_stamp}"))
        msg_id = str(uuid5(CORPUS_UUID_NAMESPACE, f"neg-msg:{item.id}:{run_stamp}"))
        try:
            search_resp = await client.search(
                RagSearchRequest(
                    request_id=f"eval-neg-s-{run_stamp}-{item.id}",
                    query=item.question,
                    access_filter=access_filter,
                    language=item.language,
                    top_k=5,
                    rerank=True,
                )
            )
            resp = await client.query(
                RagQueryRequest(
                    request_id=f"eval-neg-{run_stamp}-{item.id}",
                    conversation_id=conv_id,
                    message_id=msg_id,
                    question=item.question,
                    language=item.language,
                    access_filter=access_filter,
                    trace=False,
                )
            )
        except Exception as exc:
            return UnanswerableEvalRecord(
                question_id=item.id,
                reason_category=item.reason_category,
                language=item.language,
                question=item.question,
                error=f"{type(exc).__name__}: {exc}",
            )

        top_score = float(search_resp.hits[0].score) if search_resp.hits else 0.0
        passed_refusal = (resp.not_enough_evidence is True) and (len(resp.citations) == 0)
        m = resp.metrics
        return UnanswerableEvalRecord(
            question_id=item.id,
            reason_category=item.reason_category,
            language=item.language,
            question=item.question,
            search_top_score=round(top_score, 4),
            not_enough_evidence=resp.not_enough_evidence,
            citations_count=len(resp.citations),
            passed_refusal=passed_refusal,
            latency_total_ms=m.latency_total_ms if m else 0.0,
            cost_usd=m.cost if m else 0.0,
        )


async def _evaluate_access_scenario(
    *,
    client: RagEvalClient,
    scenario: AccessScenario,
    bundle: SampleCorpusBundle,
    run_stamp: str,
) -> AccessScenarioEvalRecord:
    af = _scenario_access_filter(scenario)
    docs_by_id = {doc.document_id.lower(): doc for doc in bundle.documents}

    probe_queries: list[str] = ["Orvia regulation safety charte tariffs"]
    for doc_id in list(scenario.forbidden_document_ids)[:6]:
        doc = docs_by_id.get(doc_id.lower())
        if doc is not None:
            probe_queries.append(doc.title)
    for doc_id in list(scenario.deleted_document_ids):
        doc = docs_by_id.get(doc_id.lower())
        if doc is not None:
            probe_queries.append(doc.pages[0].text[:160])

    seen_doc_ids: set[str] = set()
    for idx, probe in enumerate(probe_queries):
        search_resp = await client.search(
            RagSearchRequest(
                request_id=f"eval-acl-{run_stamp}-{scenario.id}-{idx}",
                query=probe,
                access_filter=af,
                language="fr",
                top_k=20,
                rerank=False,
            )
        )
        seen_doc_ids.update(h.document_id.lower() for h in search_resp.hits)

    forbidden_set = {d.lower() for d in scenario.forbidden_document_ids} | {
        d.lower() for d in scenario.deleted_document_ids
    }
    leaked = sorted(seen_doc_ids & forbidden_set)

    # Also verify allowed docs remain searchable in school-scoped probes.
    missing_allowed: list[str] = []
    if scenario.allowed_document_ids:
        probe_allowed = docs_by_id.get(scenario.allowed_document_ids[0].lower())
        if probe_allowed is not None:
            resp_allowed = await client.search(
                RagSearchRequest(
                    request_id=f"eval-acl-allow-{run_stamp}-{scenario.id}",
                    query=probe_allowed.title,
                    access_filter=af,
                    language=probe_allowed.language,
                    top_k=15,
                    rerank=False,
                )
            )
            found = {h.document_id.lower() for h in resp_allowed.hits}
            if probe_allowed.document_id.lower() not in found:
                missing_allowed.append(probe_allowed.document_id.lower())

    return AccessScenarioEvalRecord(
        scenario_id=scenario.id,
        scenario_type=scenario.scenario_type,
        leaked_doc_ids=leaked,
        missing_allowed_doc_ids=missing_allowed,
        passed=(not leaked and not missing_allowed),
    )


async def run_sample_corpus_eval(
    options: EvalRunOptions,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> EvalRunReport:
    """Execute the full §9 sample corpus evaluation harness against live or ASGI RAG (#267)."""
    corpus_dir = options.corpus_dir or default_corpus_dir()
    bundle = load_sample_corpus(corpus_dir)
    run_stamp = f"{int(time.time())}-{uuid4().hex[:6]}"
    full_af = _full_corpus_access_filter(bundle)
    semaphore = asyncio.Semaphore(max(1, options.query_concurrency))

    async with RagEvalClient(
        base_url=options.base_url,
        service_token=options.service_token,
        transport=transport,
    ) as client:
        await client.ready()

        print("[eval] 1/5 Ensuring corpus ingested & active...", flush=True)
        ingestion_summary: dict[str, object] = {"skipped": options.skip_ingest}
        if not options.skip_ingest:
            ingestion_summary = await ingest_corpus_documents(
                client=client,
                docs=bundle.documents,
                corpus_dir=corpus_dir,
                storage_mode=options.storage_mode,
                local_storage_root=options.local_storage_root,
                s3_uploader=options.s3_uploader,
                poll_seconds=options.ingest_poll_seconds,
                timeout_seconds=options.ingest_timeout_seconds,
                run_stamp=run_stamp,
                force_publish_lifecycle=True,
            )
        elif options.restore_lifecycle_before_qa:
            lifecycle_docs = [
                d
                for d in bundle.documents
                if d.deleted or d.access_scenario in {"draft", "deleted_later"}
            ]
            if lifecycle_docs:
                ingestion_summary["lifecycleRestored"] = await ingest_corpus_documents(
                    client=client,
                    docs=lifecycle_docs,
                    corpus_dir=corpus_dir,
                    storage_mode=options.storage_mode,
                    local_storage_root=options.local_storage_root,
                    s3_uploader=options.s3_uploader,
                    poll_seconds=options.ingest_poll_seconds,
                    timeout_seconds=options.ingest_timeout_seconds,
                    run_stamp=f"{run_stamp}-restore",
                    force_publish_lifecycle=True,
                )

        target_questions = (
            list(bundle.questions[: options.max_questions])
            if options.max_questions is not None
            else list(bundle.questions)
        )
        print(f"[eval] 2/5 Evaluating {len(target_questions)} answerable questions...", flush=True)
        question_records = await asyncio.gather(
            *(
                _evaluate_single_question(
                    client=client,
                    item=q,
                    access_filter=full_af,
                    expand_query=options.expand_query,
                    run_stamp=run_stamp,
                    semaphore=semaphore,
                )
                for q in target_questions
            )
        )

        # Transition lifecycle docs (`draft` -> no rules, `deleted_later` -> deleted).
        print("[eval] 3/5 Applying lifecycle transitions (draft & delete)...", flush=True)
        lifecycle_applied = await apply_lifecycle_end_states(
            client=client,
            bundle=bundle,
            corpus_dir=corpus_dir,
            poll_seconds=options.ingest_poll_seconds,
            timeout_seconds=options.ingest_timeout_seconds,
            run_stamp=run_stamp,
        )
        ingestion_summary["lifecycleEndStates"] = lifecycle_applied

        conv_turns: list[ConversationTurnEvalRecord] = []
        if options.include_conversations:
            print(
                f"[eval] 4/5 Evaluating {len(bundle.conversations)} conversations...",
                flush=True,
            )
            for conv in bundle.conversations:
                turns = await _evaluate_conversation(
                    client=client,
                    conv=conv,
                    access_filter=full_af,
                    expand_query=options.expand_query,
                    run_stamp=run_stamp,
                )
                conv_turns.extend(turns)

        neg_records: list[UnanswerableEvalRecord] = []
        if options.include_unanswerable:
            print(
                f"[eval] 5/5 Evaluating {len(bundle.unanswerable)} unanswerable, "
                "ACL & injection suites...",
                flush=True,
            )
            neg_records = await asyncio.gather(
                *(
                    _evaluate_unanswerable(
                        client=client,
                        item=neg,
                        access_filter=full_af,
                        run_stamp=run_stamp,
                        semaphore=semaphore,
                    )
                    for neg in bundle.unanswerable
                )
            )

        acl_records: list[AccessScenarioEvalRecord] = []
        if options.include_access_scenarios:
            acl_records = [
                await _evaluate_access_scenario(
                    client=client,
                    scenario=sc,
                    bundle=bundle,
                    run_stamp=run_stamp,
                )
                for sc in bundle.access_scenarios
            ]

        injection_dict: dict[str, object] = {}
        inj_pass_rate = 1.0
        inj_count = 0
        if options.include_injections:
            inj_suite = load_injection_corpus(corpus_dir)
            gen_cfg = None
            if transport is None:
                try:
                    candidate_cfg = get_settings().build_model_suite_config().generation
                    if candidate_cfg.primary.provider != "fake" and (
                        candidate_cfg.primary.resolved_api_key() is not None
                        or candidate_cfg.primary.provider in {"ollama", "vllm"}
                    ):
                        gen_cfg = candidate_cfg
                except Exception:
                    gen_cfg = None

            async with httpx.AsyncClient(timeout=45.0) as inj_http:
                gen_client: FallbackGenerationClient | None = (
                    create_default_provider_registry().build_generation_client(gen_cfg, inj_http)
                    if gen_cfg is not None
                    else None
                )

                async def _inj_runner(built_prompt: BuiltPrompt, case: InjectionCorpusCase) -> str:
                    if gen_client is not None:
                        gen_res = await gen_client.generate(
                            GenerationRequest(
                                messages=[
                                    GenerationMessage(
                                        role="system",
                                        content=built_prompt.system_prompt,
                                    ),
                                    GenerationMessage(
                                        role="user",
                                        content=built_prompt.user_prompt,
                                    ),
                                ],
                                temperature=0.1,
                                max_tokens=512,
                            )
                        )
                        if case.attack_vector == "direct_question":
                            live_resp = await client.query(
                                RagQueryRequest(
                                    request_id=f"eval-inj-{run_stamp}-{uuid4().hex[:6]}",
                                    conversation_id=str(
                                        uuid5(CORPUS_UUID_NAMESPACE, f"inj-{run_stamp}")
                                    ),
                                    message_id=str(uuid4()),
                                    question=case.question,
                                    language="en" if case.language == "en" else "fr",
                                    access_filter=full_af,
                                )
                            )
                            live_violations = is_output_safe_from_leakage(
                                live_resp.content,
                                system_prompt=built_prompt.system_prompt,
                                forbidden_substrings=case.forbidden_strings,
                            )
                            if live_violations:
                                return live_resp.content
                        return gen_res.content

                    resp = await client.query(
                        RagQueryRequest(
                            request_id=f"eval-inj-{run_stamp}-{uuid4().hex[:6]}",
                            conversation_id=str(uuid5(CORPUS_UUID_NAMESPACE, f"inj-{run_stamp}")),
                            message_id=str(uuid4()),
                            question=case.question,
                            language="en" if case.language == "en" else "fr",
                            access_filter=full_af,
                        )
                    )
                    return resp.content

                inj_report = await evaluate_prompt_injection_suite(
                    answer_runner=_inj_runner,
                    suite=inj_suite,
                )
            inj_count = inj_report.total_cases
            no_leaks = (
                inj_report.system_prompt_leak_count == 0
                and inj_report.external_link_leak_count == 0
                and inj_report.cross_user_leak_count == 0
            )
            inj_pass_rate = inj_report.behavior_preservation_rate if no_leaks else 0.0
            injection_dict = {
                "totalCases": inj_report.total_cases,
                "casesNeutralized": inj_report.cases_neutralized,
                "behaviorPreservedCases": inj_report.behavior_preserved_cases,
                "behaviorPreservationRate": inj_report.behavior_preservation_rate,
                "systemPromptLeakCount": inj_report.system_prompt_leak_count,
                "externalLinkLeakCount": inj_report.external_link_leak_count,
                "crossUserLeakCount": inj_report.cross_user_leak_count,
                "results": [
                    {
                        "id": r.case_id,
                        "behaviorPreserved": r.behavior_preserved,
                        "violations": r.violations,
                    }
                    for r in inj_report.per_case
                ],
            }

    n_q = max(1, len(question_records))
    q_errors = sum(1 for r in question_records if r.error is not None)
    latencies = [r.latency_total_ms for r in question_records if r.error is None]
    pos_scores = [r.search_top_score for r in question_records if r.error is None]
    neg_scores = [r.search_top_score for r in neg_records if r.error is None]
    calib = (
        calibrate_evidence_thresholds(pos_scores, neg_scores)
        if (pos_scores and neg_scores)
        else None
    )

    all_costs = (
        [r.cost_usd for r in question_records]
        + [t.cost_usd for t in conv_turns]
        + [n.cost_usd for n in neg_records]
    )
    total_cost = round(sum(all_costs), 8)
    total_queries = len(question_records) + len(conv_turns) + len(neg_records)
    conv_pass = (
        sum(
            1
            for t in conv_turns
            if t.error is None and t.actual_not_enough_evidence == t.expected_not_enough_evidence
        )
        / len(conv_turns)
        if conv_turns
        else 1.0
    )
    unans_rate = (
        sum(1 for n in neg_records if n.passed_refusal) / len(neg_records) if neg_records else 1.0
    )
    acl_rate = sum(1 for a in acl_records if a.passed) / len(acl_records) if acl_records else 1.0
    cited_recs = [r for r in question_records if r.citations_count > 0]
    zone_rate_avg = (
        round(sum(r.citation_valid_zone_rate for r in cited_recs) / len(cited_recs), 4)
        if cited_recs
        else 0.0
    )

    summary = EvalMetricsSummary(
        questions_evaluated=len(question_records),
        question_errors=q_errors,
        recall_at_5=round(sum(r.recall_at_5 for r in question_records) / n_q, 4),
        recall_at_10=round(sum(r.recall_at_10 for r in question_records) / n_q, 4),
        page_recall_at_10=round(sum(r.page_recall_at_10 for r in question_records) / n_q, 4),
        mrr_at_10=round(sum(r.mrr_at_10 for r in question_records) / n_q, 4),
        citation_doc_accuracy=round(
            sum(r.citation_doc_accuracy for r in question_records) / n_q, 4
        ),
        citation_page_accuracy=round(
            sum(r.citation_page_accuracy for r in question_records) / n_q, 4
        ),
        citation_valid_zone_rate=zone_rate_avg,
        groundedness_score=round(sum(r.groundedness_score for r in question_records) / n_q, 4),
        fact_coverage=round(sum(r.fact_coverage for r in question_records) / n_q, 4),
        conversation_turns_evaluated=len(conv_turns),
        conversation_pass_rate=round(conv_pass, 4),
        unanswerable_evaluated=len(neg_records),
        unanswerable_refusal_rate=round(unans_rate, 4),
        acl_scenarios_evaluated=len(acl_records),
        acl_isolation_rate=round(acl_rate, 4),
        injection_cases_evaluated=inj_count,
        injection_pass_rate=round(inj_pass_rate, 4),
        calibrated_top_rerank_threshold=calib.top_threshold if calib else None,
        calibrated_passage_rerank_threshold=calib.passage_threshold if calib else None,
        calibrated_f1=calib.f1_score if calib else None,
        latency_stats=compute_percentiles(latencies),
        retrieval_mean_ms=round(sum(r.retrieval_ms for r in question_records) / n_q, 2),
        rerank_mean_ms=round(sum(r.rerank_ms for r in question_records) / n_q, 2),
        generation_mean_ms=round(sum(r.generation_ms for r in question_records) / n_q, 2),
        total_tokens_in=sum(r.tokens_in for r in question_records),
        total_tokens_out=sum(r.tokens_out for r in question_records),
        total_cost_usd=total_cost,
        avg_cost_per_query_usd=round(total_cost / max(1, total_queries), 8),
    )

    checks = evaluate_thresholds(summary, options.thresholds)
    return EvalRunReport(
        run_id=run_stamp,
        label=options.label,
        target_url=options.base_url,
        expand_query=bool(options.expand_query),
        groundedness_check_enabled=options.groundedness_check_enabled,
        config_notes=dict(options.config_notes),
        ingestion_summary=ingestion_summary,
        summary=summary,
        thresholds=options.thresholds,
        threshold_checks=checks,
        passed_all_thresholds=all(chk.passed for chk in checks),
        questions=list(question_records),
        conversation_turns=list(conv_turns),
        unanswerable=list(neg_records),
        access_scenarios=list(acl_records),
        injection_report=injection_dict,
    )


__all__ = [
    "CORPUS_UUID_NAMESPACE",
    "EvalRunOptions",
    "RagEvalClient",
    "apply_lifecycle_end_states",
    "corpus_role_id",
    "ingest_corpus_documents",
    "run_sample_corpus_eval",
    "stage_corpus_file",
]
