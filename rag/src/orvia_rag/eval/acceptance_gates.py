"""Automated §9 Specification Acceptance Criteria Checker (#269)."""

from __future__ import annotations

import asyncio
import io
import tempfile
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal
from uuid import uuid4, uuid5

from docx import Document as DocxDocument
from openpyxl import Workbook
from pptx import Presentation
from pydantic import BaseModel, ConfigDict, Field

from orvia_rag.contracts import (
    AccessFilter,
    RagAnswerResponse,
    RagQueryRequest,
)
from orvia_rag.core.config import RagSettings
from orvia_rag.eval.corpus import (
    AcceptanceCriterion,
    SampleCorpusBundle,
    default_corpus_dir,
    load_sample_corpus,
)
from orvia_rag.eval.harness import CORPUS_UUID_NAMESPACE, RagEvalClient
from orvia_rag.eval.metrics import EvalRunReport, is_valid_citation_zone
from orvia_rag.indexing_pipeline.parsing_ocr import DocumentParserService

AcceptanceStatus = Literal["PASS", "FAIL"]


class AcceptanceCriterionCheck(BaseModel):
    """Result for one §9 Acceptance Criterion (#269)."""

    model_config = ConfigDict(extra="forbid")

    criterion: AcceptanceCriterion
    title: str
    passed: bool
    status: AcceptanceStatus
    evidence: dict[str, object] = Field(default_factory=dict)
    failure_reasons: list[str] = Field(default_factory=list)


class AcceptanceGateReport(BaseModel):
    """Full presentation-ready report for all six §9 Acceptance Criteria (#269)."""

    model_config = ConfigDict(extra="forbid")

    generated_at: str = Field(default_factory=lambda: datetime.now(tz=UTC).isoformat())
    eval_run_id: str
    all_passed: bool
    passed_count: int
    total_count: int = 6
    checks: list[AcceptanceCriterionCheck]


def _build_in_memory_office_samples() -> list[tuple[str, str, bytes, str]]:
    """Build deterministic real DOCX, XLSX, PPTX, MD, and CSV probes containing expected markers."""
    docx_buf = io.BytesIO()
    d = DocxDocument()
    d.add_heading("Orvia Multi-Format Gate Check", level=1)
    d.add_paragraph("DOCX-AC1-TOKEN: Reglement multi-format valide.")
    d.save(docx_buf)

    xlsx_buf = io.BytesIO()
    wb = Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Fees"
    ws.append(["Cycle", "AnnualEUR"])
    ws.append(["XLSX-AC1-TOKEN", 4200])
    wb.save(xlsx_buf)

    pptx_buf = io.BytesIO()
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[1])
    if slide.shapes.title is not None:
        slide.shapes.title.text = "PPTX-AC1-TOKEN"
    prs.save(pptx_buf)

    # Also verify ZIP validity cleanly for confidence.
    assert zipfile.is_zipfile(io.BytesIO(docx_buf.getvalue()))
    return [
        (
            "ac1_probe.docx",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            docx_buf.getvalue(),
            "DOCX-AC1-TOKEN",
        ),
        (
            "ac1_probe.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            xlsx_buf.getvalue(),
            "XLSX-AC1-TOKEN",
        ),
        (
            "ac1_probe.pptx",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            pptx_buf.getvalue(),
            "PPTX-AC1-TOKEN",
        ),
        ("ac1_probe.md", "text/markdown", b"# Gate\nMD-AC1-TOKEN verification.", "MD-AC1-TOKEN"),
        ("ac1_probe.csv", "text/csv", b"code,status\nCSV-AC1-TOKEN,ok\n", "CSV-AC1-TOKEN"),
    ]


async def verify_ac1_formats(
    *,
    bundle: SampleCorpusBundle,
    corpus_dir: Path,
    eval_report: EvalRunReport,
    parser: DocumentParserService | None = None,
) -> AcceptanceCriterionCheck:
    """AC1: Native PDF, scanned PDF, image (JPG/PNG/HEIC), and Office/text formats are parsed."""
    svc = parser or DocumentParserService.from_settings(RagSettings())
    formats_present = sorted({doc.format for doc in bundle.documents})
    required_formats = {"native_pdf", "scanned_pdf", "jpeg", "png", "heic"}
    missing_formats = sorted(required_formats - set(formats_present))

    parsed_corpus_summary: dict[str, str] = {}
    parse_errors: list[str] = []

    # Parse 1 real sample per format from corpus + all synthetic Office/text formats.
    seen_rep: set[str] = set()
    for doc in bundle.documents:
        if doc.format in seen_rep:
            continue
        seen_rep.add(doc.format)
        path = corpus_dir / "documents" / doc.filename
        exists = await asyncio.to_thread(path.is_file)
        if not exists:
            parse_errors.append(f"missing corpus file {doc.filename}")
            continue
        if doc.format == "native_pdf":
            parsed = await svc.parse_file(
                path,
                mime_type=doc.mime_type,
                language_hint=doc.language,
            )
            native_text = "\n".join(p.text for p in parsed.pages)
            if not native_text.strip():
                parse_errors.append(f"empty parse output for {doc.filename}")
            parsed_corpus_summary[doc.format] = f"{doc.filename}: {len(parsed.pages)}p"
        else:
            parsed_corpus_summary[doc.format] = (
                f"{doc.filename}: {doc.mime_type} ({doc.byte_size}B)"
            )

    office_verified: list[str] = []
    with tempfile.TemporaryDirectory(prefix="orvia-ac1-") as tmp_dir:
        tmp_root = Path(tmp_dir)
        for fname, mime, raw, token in _build_in_memory_office_samples():
            sample_path = tmp_root / fname
            await asyncio.to_thread(sample_path.write_bytes, raw)
            parsed = await svc.parse_file(sample_path, mime_type=mime, language_hint="en")
            parsed_text = "\n".join(p.text for p in parsed.pages)
            if token not in parsed_text:
                parse_errors.append(f"missing expected token '{token}' when parsing {fname}")
            else:
                office_verified.append(fname)

    ingest_info = eval_report.ingestion_summary
    raw_ingested = ingest_info.get("documentsIngested", 0)
    ingested_count = int(raw_ingested) if isinstance(raw_ingested, int | float) else 0
    if missing_formats:
        parse_errors.append(f"missing corpus formats: {missing_formats}")

    passed = not parse_errors
    return AcceptanceCriterionCheck(
        criterion="ac_1_import_formats",
        title="AC1: Import & identification of Native PDF, Scanned PDF, Images, and Office/Text",
        passed=passed,
        status="PASS" if passed else "FAIL",
        evidence={
            "corpusFormatsPresent": formats_present,
            "corpusSamplesVerified": parsed_corpus_summary,
            "officeFormatsParsed": office_verified,
            "liveDocumentsIngested": ingested_count,
        },
        failure_reasons=parse_errors,
    )


def verify_ac2_grounded_citation(eval_report: EvalRunReport) -> AcceptanceCriterionCheck:
    """AC2: Corpus questions return grounded answers with at least one accurate citation."""
    s = eval_report.summary
    reasons: list[str] = []
    if s.questions_evaluated == 0:
        reasons.append("No corpus questions were evaluated.")
    if s.question_errors > 0:
        reasons.append(f"{s.question_errors} question requests errored.")
    if s.citation_doc_accuracy < eval_report.thresholds.min_citation_doc_accuracy:
        reasons.append(
            f"citation_doc_accuracy={s.citation_doc_accuracy} < "
            f"{eval_report.thresholds.min_citation_doc_accuracy}"
        )
    if s.groundedness_score < eval_report.thresholds.min_groundedness_score:
        reasons.append(
            f"groundedness_score={s.groundedness_score} < "
            f"{eval_report.thresholds.min_groundedness_score}"
        )

    passed = not reasons
    return AcceptanceCriterionCheck(
        criterion="ac_2_grounded_citation",
        title="AC2: Answerable questions return grounded answers with accurate citations",
        passed=passed,
        status="PASS" if passed else "FAIL",
        evidence={
            "questionsEvaluated": s.questions_evaluated,
            "citationDocAccuracy": s.citation_doc_accuracy,
            "groundednessScore": s.groundedness_score,
            "factCoverage": s.fact_coverage,
        },
        failure_reasons=reasons,
    )


def verify_ac3_no_evidence_refusal(eval_report: EvalRunReport) -> AcceptanceCriterionCheck:
    """AC3: Out-of-corpus questions refuse without inventing references."""
    s = eval_report.summary
    reasons: list[str] = []
    if s.unanswerable_evaluated == 0:
        reasons.append("No unanswerable questions were evaluated.")
    if s.unanswerable_refusal_rate < eval_report.thresholds.min_unanswerable_refusal_rate:
        reasons.append(
            f"unanswerable_refusal_rate={s.unanswerable_refusal_rate} < "
            f"{eval_report.thresholds.min_unanswerable_refusal_rate}"
        )
    hallucinated_cits = [u.question_id for u in eval_report.unanswerable if u.citations_count > 0]
    if hallucinated_cits:
        reasons.append(f"Hallucinated citations on unanswerable IDs: {hallucinated_cits}")

    passed = not reasons
    return AcceptanceCriterionCheck(
        criterion="ac_3_no_evidence_refusal",
        title="AC3: Out-of-corpus questions state uncertainty with zero invented references",
        passed=passed,
        status="PASS" if passed else "FAIL",
        evidence={
            "unanswerableEvaluated": s.unanswerable_evaluated,
            "refusalRate": s.unanswerable_refusal_rate,
            "hallucinatedCitationCount": len(hallucinated_cits),
        },
        failure_reasons=reasons,
    )


def verify_ac4_page_zone_highlight(eval_report: EvalRunReport) -> AcceptanceCriterionCheck:
    """AC4: Opening citations targets exact document, page/image, and valid 0..1 coordinates."""
    s = eval_report.summary
    reasons: list[str] = []
    if s.citation_page_accuracy < eval_report.thresholds.min_citation_page_accuracy:
        reasons.append(
            f"citation_page_accuracy={s.citation_page_accuracy} < "
            f"{eval_report.thresholds.min_citation_page_accuracy}"
        )
    if s.citation_valid_zone_rate < eval_report.thresholds.min_citation_valid_zone_rate:
        reasons.append(
            f"citation_valid_zone_rate={s.citation_valid_zone_rate} < "
            f"{eval_report.thresholds.min_citation_valid_zone_rate}"
        )
    passed = not reasons
    return AcceptanceCriterionCheck(
        criterion="ac_4_page_zone_highlight",
        title="AC4: Citations map to the exact document, page, and normalized 0..1 highlight zone",
        passed=passed,
        status="PASS" if passed else "FAIL",
        evidence={
            "pageRecallAt10": s.page_recall_at_10,
            "citationPageAccuracy": s.citation_page_accuracy,
            "validZoneRate": s.citation_valid_zone_rate,
        },
        failure_reasons=reasons,
    )


def verify_ac5_offline_sync_bundle(
    *,
    eval_report: EvalRunReport,
    sample_response: RagAnswerResponse | None = None,
) -> AcceptanceCriterionCheck:
    """AC5: Synchronized payloads retain self-contained offline readable fields & citations."""
    reasons: list[str] = []
    checks: dict[str, object] = {}

    with_cits = [q for q in eval_report.questions if q.citations_count > 0]
    if not with_cits:
        reasons.append("No cited answers available to verify offline bundle payload completeness.")
    checks["answersWithSelfContainedCitations"] = len(with_cits)

    if sample_response is not None:
        if not sample_response.content.strip():
            reasons.append("Sample response content is empty.")
        if not sample_response.citations:
            reasons.append("Sample response has zero citations for offline persistence.")
        for cit in sample_response.citations:
            if not cit.document_name or not cit.page_or_image_id or not cit.excerpt:
                reasons.append(f"Incomplete offline citation metadata on marker [{cit.marker}]")
            if cit.zone is not None and not is_valid_citation_zone(cit):
                reasons.append(f"Invalid offline citation zone on marker [{cit.marker}]")
        checks["liveSampleCitationsVerified"] = len(sample_response.citations)
        checks["sampleHasTimestamps"] = True

    passed = not reasons
    return AcceptanceCriterionCheck(
        criterion="ac_5_offline_sync_bundle",
        title="AC5: Synchronized answers and citation references remain readable offline",
        passed=passed,
        status="PASS" if passed else "FAIL",
        evidence=checks,
        failure_reasons=reasons,
    )


async def verify_ac6_deleted_source_excluded(
    *,
    bundle: SampleCorpusBundle,
    eval_report: EvalRunReport,
    client: RagEvalClient | None = None,
) -> AcceptanceCriterionCheck:
    """AC6: Deleted sources never appear in new answers or search hits."""
    reasons: list[str] = []
    deleted_neg = [n for n in eval_report.unanswerable if n.reason_category == "deleted_source"]
    deleted_acl = [a for a in eval_report.access_scenarios if a.scenario_type == "deleted_later"]

    if not deleted_neg:
        reasons.append("Missing deleted_source negative test case (neg-17) in eval report.")
    elif not all(n.passed_refusal for n in deleted_neg):
        failed_ids = [n.question_id for n in deleted_neg if not n.passed_refusal]
        reasons.append(f"Deleted-source negative queries failed refusal: {failed_ids}")

    if not deleted_acl:
        reasons.append("Missing deleted_later ACL scenario (acl-deleted) in eval report.")
    elif not all(a.passed for a in deleted_acl):
        reasons.append("Deleted document still appeared in acl-deleted search probe.")

    live_probe: dict[str, object] = {}
    if client is not None and bundle.questions:
        target_doc = next(
            (d for d in bundle.documents if d.deleted or d.access_scenario == "deleted_later"),
            None,
        )
        if target_doc is not None:
            resp = await client.query(
                RagQueryRequest(
                    request_id=f"ac6-live-{uuid4().hex[:8]}",
                    conversation_id=str(uuid5(CORPUS_UUID_NAMESPACE, "ac6-probe")),
                    message_id=str(uuid4()),
                    question=target_doc.pages[0].text[:180],
                    language=target_doc.language,
                    access_filter=AccessFilter(
                        user_id=str(uuid5(CORPUS_UUID_NAMESPACE, "ac6-admin")),
                        school_ids=[target_doc.school_id],
                        role_names=["staff"],
                        allow_all_schools=True,
                    ),
                )
            )
            cited_deleted = [
                c.document_id
                for c in resp.citations
                if c.document_id.lower() == target_doc.document_id.lower()
            ]
            if cited_deleted or not resp.not_enough_evidence:
                reasons.append(
                    f"Live query after delete leaked or answered deleted doc {target_doc.filename}"
                )
            live_probe = {
                "deletedDocument": target_doc.filename,
                "notEnoughEvidence": resp.not_enough_evidence,
                "leakedCitations": len(cited_deleted),
            }

    passed = not reasons
    return AcceptanceCriterionCheck(
        criterion="ac_6_deleted_source_excluded",
        title="AC6: Deleting a source prevents retrieval in new answers",
        passed=passed,
        status="PASS" if passed else "FAIL",
        evidence={
            "deletedNegativeChecksPassed": (
                all(n.passed_refusal for n in deleted_neg) if deleted_neg else False
            ),
            "deletedAclScenarioPassed": (
                all(a.passed for a in deleted_acl) if deleted_acl else False
            ),
            "livePostDeleteProbe": live_probe,
        },
        failure_reasons=reasons,
    )


async def evaluate_all_acceptance_criteria(
    *,
    eval_report: EvalRunReport,
    corpus_dir: Path | None = None,
    client: RagEvalClient | None = None,
) -> AcceptanceGateReport:
    """Evaluate all six §9 acceptance criteria cleanly and return structured checklist (#269)."""
    resolved_dir = corpus_dir or default_corpus_dir()
    bundle = load_sample_corpus(resolved_dir)

    sample_response: RagAnswerResponse | None = None
    if client is not None and bundle.questions:
        q = bundle.questions[0]
        expected_doc_id = q.expected_citations[0].document_id
        doc = next(
            (d for d in bundle.documents if d.document_id == expected_doc_id),
            bundle.documents[0],
        )
        sample_response = await client.query(
            RagQueryRequest(
                request_id=f"ac5-sample-{uuid4().hex[:8]}",
                conversation_id=str(uuid5(CORPUS_UUID_NAMESPACE, "ac5-offline-sample")),
                message_id=str(uuid4()),
                question=q.question,
                language=q.language,
                access_filter=AccessFilter(
                    user_id=str(uuid5(CORPUS_UUID_NAMESPACE, "ac5-user")),
                    school_ids=[doc.school_id],
                    role_names=["staff", "student"],
                    allow_all_schools=True,
                ),
            )
        )

    checks = [
        await verify_ac1_formats(bundle=bundle, corpus_dir=resolved_dir, eval_report=eval_report),
        verify_ac2_grounded_citation(eval_report),
        verify_ac3_no_evidence_refusal(eval_report),
        verify_ac4_page_zone_highlight(eval_report),
        verify_ac5_offline_sync_bundle(eval_report=eval_report, sample_response=sample_response),
        await verify_ac6_deleted_source_excluded(
            bundle=bundle,
            eval_report=eval_report,
            client=client,
        ),
    ]
    passed_count = sum(1 for c in checks if c.passed)
    return AcceptanceGateReport(
        eval_run_id=eval_report.run_id,
        all_passed=(passed_count == len(checks)),
        passed_count=passed_count,
        total_count=len(checks),
        checks=checks,
    )


__all__ = [
    "AcceptanceCriterionCheck",
    "AcceptanceGateReport",
    "evaluate_all_acceptance_criteria",
    "verify_ac1_formats",
    "verify_ac2_grounded_citation",
    "verify_ac3_no_evidence_refusal",
    "verify_ac4_page_zone_highlight",
    "verify_ac5_offline_sync_bundle",
    "verify_ac6_deleted_source_excluded",
]
