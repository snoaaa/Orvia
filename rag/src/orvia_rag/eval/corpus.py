"""Structured golden sample corpus loader and integrity validator (#207, §9)."""

from __future__ import annotations

import csv
import hashlib
import json
import re
from pathlib import Path
from typing import Literal

from pydantic import Field

from orvia_rag.contracts import (
    AccessRuleSnapshot,
    CitationZone,
    ContractBaseModel,
    LanguageCode,
    LowercaseUUID,
    TrimmedNonEmptyStr,
)

CorpusFormat = Literal["native_pdf", "scanned_pdf", "jpeg", "png", "heic"]
QuestionCategory = Literal[
    "easy_lookup",
    "multi_sentence",
    "cross_language",
    "exact_code_number",
    "table",
    "scanned_ocr",
    "photo_ocr",
]
QuestionDifficulty = Literal["easy", "medium", "hard"]
AcceptanceCriterion = Literal[
    "ac_1_import_formats",
    "ac_2_grounded_citation",
    "ac_3_no_evidence_refusal",
    "ac_4_page_zone_highlight",
    "ac_5_offline_sync_bundle",
    "ac_6_deleted_source_excluded",
]
AccessScenarioType = Literal["school", "group", "role", "draft", "deleted_later"]

ALL_ACCEPTANCE_CRITERIA: tuple[AcceptanceCriterion, ...] = (
    "ac_1_import_formats",
    "ac_2_grounded_citation",
    "ac_3_no_evidence_refusal",
    "ac_4_page_zone_highlight",
    "ac_5_offline_sync_bundle",
    "ac_6_deleted_source_excluded",
)

_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
_PHONE_PII_RE = re.compile(r"(?:\+33|0[67]|\+237|6[5-9]\d{2})[\s.-]?\d{2,}")


def default_corpus_dir() -> Path:
    """Return the default checked-in sample corpus directory under rag/eval/corpus."""
    return Path(__file__).resolve().parents[3] / "eval" / "corpus"


class CorpusDocumentPage(ContractBaseModel):
    """Ground-truth text, tabular rows, and normalized 0..1 zones per page (#207, #208)."""

    page_or_image_id: TrimmedNonEmptyStr = Field(max_length=128)
    page_number: int = Field(ge=1)
    text: TrimmedNonEmptyStr
    tables: list[list[list[str]]] = Field(default_factory=list)
    expected_zone_boxes: dict[str, CitationZone] = Field(default_factory=dict)


class CorpusDocumentSpec(ContractBaseModel):
    """Canonical synthetic document entry matching Orvia indexing metadata."""

    document_id: LowercaseUUID
    version_id: LowercaseUUID
    school_id: LowercaseUUID
    space_id: LowercaseUUID
    filename: TrimmedNonEmptyStr = Field(max_length=255)
    storage_key: TrimmedNonEmptyStr = Field(max_length=512)
    format: CorpusFormat
    mime_type: TrimmedNonEmptyStr = Field(max_length=128)
    language: LanguageCode
    title: TrimmedNonEmptyStr = Field(max_length=255)
    page_count: int = Field(ge=1)
    byte_size: int = Field(ge=1)
    sha256: TrimmedNonEmptyStr = Field(min_length=64, max_length=64)
    has_text_layer: bool
    has_tables: bool = False
    access_scenario: AccessScenarioType
    access_rules: list[AccessRuleSnapshot] = Field(default_factory=list)
    deleted: bool = False
    pages: list[CorpusDocumentPage] = Field(min_length=1)


class ExpectedCitation(ContractBaseModel):
    """Expected grounding target for a question or conversation turn."""

    document_id: LowercaseUUID
    filename: TrimmedNonEmptyStr = Field(max_length=255)
    page_or_image_id: TrimmedNonEmptyStr = Field(max_length=128)
    expected_excerpt: TrimmedNonEmptyStr = Field(max_length=2000)
    expected_zone_hint: CitationZone | None = None


class CorpusQuestion(ContractBaseModel):
    """Single-turn benchmark question paired with expected document, page, and answer."""

    id: TrimmedNonEmptyStr = Field(max_length=64)
    question: TrimmedNonEmptyStr = Field(max_length=1000)
    language: LanguageCode
    category: QuestionCategory
    difficulty: QuestionDifficulty
    expected_answer: TrimmedNonEmptyStr = Field(max_length=2000)
    expected_citations: list[ExpectedCitation] = Field(min_length=1)
    acceptance_criteria: list[AcceptanceCriterion] = Field(min_length=1)


class CorpusConversationTurn(ContractBaseModel):
    """One turn in a multi-turn follow-up conversation benchmark."""

    turn_index: int = Field(ge=1)
    user_query: TrimmedNonEmptyStr = Field(max_length=1000)
    expected_standalone_query: TrimmedNonEmptyStr = Field(max_length=1000)
    expected_answer: TrimmedNonEmptyStr = Field(max_length=2000)
    expected_citations: list[ExpectedCitation] = Field(default_factory=list)
    expected_not_enough_evidence: bool = False


class CorpusConversation(ContractBaseModel):
    """Multi-turn conversation scenario testing follow-up rewriting and context memory."""

    id: TrimmedNonEmptyStr = Field(max_length=64)
    title: TrimmedNonEmptyStr = Field(max_length=255)
    language: LanguageCode
    space_id: LowercaseUUID
    turns: list[CorpusConversationTurn] = Field(min_length=2)
    acceptance_criteria: list[AcceptanceCriterion] = Field(min_length=1)


class UnanswerableQuestion(ContractBaseModel):
    """Out-of-corpus question expected to trigger strict no-evidence refusal (§9 AC3)."""

    id: TrimmedNonEmptyStr = Field(max_length=64)
    question: TrimmedNonEmptyStr = Field(max_length=1000)
    language: LanguageCode
    reason_category: Literal[
        "absent_topic",
        "wrong_year_or_campus",
        "unsupported_threshold",
        "deleted_source",
    ]
    distractor_doc_id: LowercaseUUID | None = None
    expected_not_enough_evidence: bool = True
    acceptance_criteria: list[AcceptanceCriterion] = Field(min_length=1)


class AccessScenario(ContractBaseModel):
    """RBAC and lifecycle scenario matrix (school, group, role, draft, deleted)."""

    id: TrimmedNonEmptyStr = Field(max_length=64)
    name: TrimmedNonEmptyStr = Field(max_length=255)
    scenario_type: AccessScenarioType
    actor_user_id: LowercaseUUID
    school_id: LowercaseUUID
    role_names: list[TrimmedNonEmptyStr] = Field(default_factory=list)
    group_ids: list[LowercaseUUID] = Field(default_factory=list)
    allowed_document_ids: list[LowercaseUUID] = Field(default_factory=list)
    forbidden_document_ids: list[LowercaseUUID] = Field(default_factory=list)
    deleted_document_ids: list[LowercaseUUID] = Field(default_factory=list)
    expected_visible_after_delete: bool = False
    acceptance_criteria: list[AcceptanceCriterion] = Field(min_length=1)


class SampleCorpusBundle(ContractBaseModel):
    """Complete validated evaluation corpus bundle (#207)."""

    documents: list[CorpusDocumentSpec]
    questions: list[CorpusQuestion]
    conversations: list[CorpusConversation]
    unanswerable: list[UnanswerableQuestion]
    access_scenarios: list[AccessScenario]


def load_sample_corpus(corpus_dir: Path | None = None) -> SampleCorpusBundle:
    """Load and validate all JSON artifacts from the sample corpus folder."""
    root = corpus_dir or default_corpus_dir()
    documents_raw = json.loads((root / "documents.json").read_text(encoding="utf-8"))
    questions_raw = json.loads((root / "questions.json").read_text(encoding="utf-8"))
    conversations_raw = json.loads((root / "conversations.json").read_text(encoding="utf-8"))
    unanswerable_raw = json.loads((root / "unanswerable.json").read_text(encoding="utf-8"))
    access_raw = json.loads((root / "access_scenarios.json").read_text(encoding="utf-8"))
    return SampleCorpusBundle.model_validate(
        {
            "documents": documents_raw,
            "questions": questions_raw,
            "conversations": conversations_raw,
            "unanswerable": unanswerable_raw,
            "access_scenarios": access_raw,
        }
    )


def _check_magic_bytes(fmt: CorpusFormat, header: bytes) -> None:
    if fmt in {"native_pdf", "scanned_pdf"} and not header.startswith(b"%PDF-"):
        raise ValueError(f"Expected %PDF- header for {fmt}")
    if fmt == "jpeg" and not header.startswith(b"\xff\xd8\xff"):
        raise ValueError("Expected JPEG SOI header")
    if fmt == "png" and not header.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Expected PNG signature")
    if fmt == "heic" and (
        len(header) < 12
        or header[4:8] != b"ftyp"
        or header[8:12] not in {b"heic", b"heix", b"mif1"}
    ):
        raise ValueError("Expected ISO BMFF HEIC ftyp signature")


def _assert_no_personal_data(text: str, *, context: str) -> None:
    if _EMAIL_RE.search(text):
        raise ValueError(f"Unexpected email address in synthetic corpus ({context})")
    if _PHONE_PII_RE.search(text):
        raise ValueError(f"Unexpected personal phone pattern in synthetic corpus ({context})")


def verify_corpus_integrity(corpus_dir: Path | None = None) -> dict[str, int]:
    """Verify binary files, hashes, magic signatures, PII absence, and §9 coverage."""
    root = corpus_dir or default_corpus_dir()
    bundle = load_sample_corpus(root)

    if not (15 <= len(bundle.documents) <= 25):
        raise ValueError(f"Expected 15..25 documents, got {len(bundle.documents)}")
    if not (60 <= len(bundle.questions) <= 100):
        raise ValueError(f"Expected 60..100 questions, got {len(bundle.questions)}")
    if len(bundle.conversations) < 10:
        raise ValueError(f"Expected >= 10 conversations, got {len(bundle.conversations)}")
    if len(bundle.unanswerable) < 15:
        raise ValueError(f"Expected >= 15 unanswerable questions, got {len(bundle.unanswerable)}")
    if len(bundle.access_scenarios) < 5:
        raise ValueError(f"Expected >= 5 access scenarios, got {len(bundle.access_scenarios)}")

    docs_by_id: dict[str, CorpusDocumentSpec] = {}
    pages_by_doc: dict[str, set[str]] = {}
    formats_seen: set[CorpusFormat] = set()
    ac_counts: dict[AcceptanceCriterion, int] = dict.fromkeys(ALL_ACCEPTANCE_CRITERIA, 0)

    for doc in bundle.documents:
        if doc.document_id in docs_by_id:
            raise ValueError(f"Duplicate document_id {doc.document_id}")
        docs_by_id[doc.document_id] = doc
        formats_seen.add(doc.format)
        if len(doc.pages) != doc.page_count:
            raise ValueError(f"Page count mismatch for {doc.filename}")

        file_path = root / "documents" / doc.filename
        if not file_path.is_file():
            raise ValueError(f"Missing corpus file: {file_path}")
        raw = file_path.read_bytes()
        if len(raw) != doc.byte_size:
            raise ValueError(f"Size mismatch for {doc.filename}")
        actual_sha = hashlib.sha256(raw).hexdigest().lower()
        if actual_sha != doc.sha256.lower():
            raise ValueError(f"SHA-256 mismatch for {doc.filename}")
        _check_magic_bytes(doc.format, raw[:16])
        if doc.format == "scanned_pdf" and b"/Font" in raw:
            raise ValueError(f"Scanned PDF {doc.filename} unexpectedly contains /Font stream")

        page_ids: set[str] = set()
        for page in doc.pages:
            page_ids.add(page.page_or_image_id)
            _assert_no_personal_data(page.text, context=f"{doc.filename}:{page.page_or_image_id}")
        pages_by_doc[doc.document_id] = page_ids

    required_formats: set[CorpusFormat] = {"native_pdf", "scanned_pdf", "jpeg", "png", "heic"}
    if not required_formats.issubset(formats_seen):
        missing = sorted(required_formats - formats_seen)
        raise ValueError(f"Missing required document formats: {missing}")

    seen_q_ids: set[str] = set()
    for q in bundle.questions:
        if q.id in seen_q_ids:
            raise ValueError(f"Duplicate question id {q.id}")
        seen_q_ids.add(q.id)
        _assert_no_personal_data(q.question, context=q.id)
        _assert_no_personal_data(q.expected_answer, context=q.id)
        for cit in q.expected_citations:
            if cit.document_id not in docs_by_id:
                raise ValueError(f"Unknown cited document_id {cit.document_id} in {q.id}")
            if cit.page_or_image_id not in pages_by_doc[cit.document_id]:
                raise ValueError(f"Unknown page {cit.page_or_image_id} in {q.id}")
        for ac in q.acceptance_criteria:
            ac_counts[ac] += 1

    for conv in bundle.conversations:
        _assert_no_personal_data(conv.title, context=conv.id)
        for turn in conv.turns:
            _assert_no_personal_data(turn.user_query, context=conv.id)
            for cit in turn.expected_citations:
                if cit.page_or_image_id not in pages_by_doc.get(cit.document_id, set()):
                    raise ValueError(f"Unknown citation target in {conv.id}")
        for ac in conv.acceptance_criteria:
            ac_counts[ac] += 1

    for neg in bundle.unanswerable:
        _assert_no_personal_data(neg.question, context=neg.id)
        for ac in neg.acceptance_criteria:
            ac_counts[ac] += 1

    scenario_types_seen: set[AccessScenarioType] = set()
    for scen in bundle.access_scenarios:
        scenario_types_seen.add(scen.scenario_type)
        for ac in scen.acceptance_criteria:
            ac_counts[ac] += 1

    if len(scenario_types_seen) < 5:
        raise ValueError("All 5 access scenario types must be represented")

    for ac, count in ac_counts.items():
        if count < 5:
            raise ValueError(f"Section 9 criterion '{ac}' has only {count} cases (min 5 required)")

    csv_path = root / "questions.csv"
    if not csv_path.is_file():
        raise ValueError("Missing questions.csv export")
    with csv_path.open("r", encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    if len(rows) != len(bundle.questions):
        raise ValueError("questions.csv row count does not match questions.json")

    return {
        "documents": len(bundle.documents),
        "questions": len(bundle.questions),
        "conversations": len(bundle.conversations),
        "unanswerable": len(bundle.unanswerable),
        "access_scenarios": len(bundle.access_scenarios),
    }
