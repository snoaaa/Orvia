"""Tests for per-page & passage language detection (#230)."""

from __future__ import annotations

import asyncio
import hashlib
import logging
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest

from orvia_rag.core.config import RagSettings
from orvia_rag.eval.corpus import load_sample_corpus
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import (
    DocumentParseResult,
    DocumentParserService,
    ExtractedPage,
    PageLanguageDetector,
    detect_text_language,
)
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
    JobExecutionResult,
    StageExecutionContext,
)
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id

ROOT_DIR = Path(__file__).resolve().parents[2]
CORPUS_DOCS_DIR = ROOT_DIR / "rag" / "eval" / "corpus" / "documents"

_CORPUS_MIME_BY_FORMAT = {
    "native_pdf": "application/pdf",
    "scanned_pdf": "application/pdf",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "heic": "image/heic",
}


def test_detect_text_language_french_english_and_other() -> None:
    fr = detect_text_language(
        "Les étudiants doivent présenter leur carte d'étudiant à l'entrée de la bibliothèque."
    )
    assert fr.language == "fr"
    assert fr.confidence >= 0.70

    # Unaccented OCR text should still clearly classify as French.
    fr_unaccented = detect_text_language(
        "Reglement interieur campus universite scolarite obligatoire pour les etudiants."
    )
    assert fr_unaccented.language == "fr"

    en = detect_text_language(
        "Students must submit their capstone report to the engineering office before Friday."
    )
    assert en.language == "en"
    assert en.confidence >= 0.70

    # Distinct non-FR/EN languages must classify cleanly as 'other'.
    spanish = detect_text_language(
        "Los estudiantes deben presentar la solicitud de beca antes del próximo viernes "
        "en la universidad."
    )
    assert spanish.language == "other"

    german = detect_text_language(
        "Die Studierenden müssen alle Unterlagen für die Prüfungen bis Freitag "
        "beim Sekretariat einreichen."
    )
    assert german.language == "other"

    arabic = detect_text_language("يجب على جميع الطلاب تسليم الوثائق المطلوبة قبل يوم الجمعة.")
    assert arabic.language == "other"

    cjk = detect_text_language("学生必须在周五之前向教务处提交奖学金申请表。")
    assert cjk.language == "other"


def test_detect_text_language_handles_mixed_and_very_short_pages() -> None:
    mixed = detect_text_language(
        "Le programme bilatéral relie les deux campus avec reconnaissance des crédits ECTS.\n"
        "Inter-building electric shuttles depart every 20 minutes from Main Gate East."
    )
    assert mixed.is_mixed is True
    assert mixed.scores["mixed"] == 1.0
    assert mixed.scores["fr"] >= 0.25
    assert mixed.scores["en"] >= 0.25

    # Individual blocks inside a mixed page classify accurately.
    assert (
        detect_text_language(
            "Le programme bilatéral relie les deux campus avec reconnaissance des crédits ECTS.",
            fallback_language=mixed.language,
        ).language
        == "fr"
    )
    assert (
        detect_text_language(
            "Inter-building electric shuttles depart every 20 minutes from Main Gate East.",
            fallback_language=mixed.language,
        ).language
        == "en"
    )

    # Short informative headings detect directly.
    assert detect_text_language("Chapitre 3 : Sécurité").language == "fr"
    assert detect_text_language("Library Borrowing Rules").language == "en"

    # Ambiguous very short page uses multi-page context cleanly or falls back to 'other'.
    detector = PageLanguageDetector()
    multi_page = DocumentParseResult(
        pages=[
            ExtractedPage(
                page_number=1,
                page_or_image_id="p1",
                width=595.0,
                height=842.0,
                text=(
                    "Article 1 : Les étudiants inscrits doivent respecter le calendrier "
                    "des examens publié par le secrétariat pédagogique."
                ),
            ),
            ExtractedPage(
                page_number=2,
                page_or_image_id="p2",
                width=595.0,
                height=842.0,
                text="Section 2 - Ref 402",
            ),
        ],
        page_count=2,
    )
    detector.detect_document_pages(multi_page)
    assert multi_page.pages[0].language == "fr"
    assert multi_page.pages[1].language == "fr"
    assert multi_page.primary_language == "fr"

    # Standalone numeric/symbolic garbage without FR/EN context yields 'other'.
    assert detect_text_language("1234-5678 ### ???").language == "other"


@pytest.mark.asyncio
async def test_corpus_pages_language_detection_accuracy_at_least_95_percent() -> None:
    bundle = load_sample_corpus()
    settings = RagSettings(_env_file=None, app_env="test")
    parser = DocumentParserService.from_settings(settings)
    detector = PageLanguageDetector()

    total_pages = 0
    correct_pages = 0
    mismatches: list[tuple[str, int, str, str | None]] = []

    for doc in bundle.documents:
        file_path = CORPUS_DOCS_DIR / doc.filename
        mime = _CORPUS_MIME_BY_FORMAT[doc.format]
        parsed = await parser.parse_file(file_path, mime_type=mime)
        detector.detect_document_pages(parsed)

        assert len(parsed.pages) == doc.page_count
        for page in parsed.pages:
            total_pages += 1
            # Bilingual doc_bi_exchange_guide page 2 is pure English; page 1 starts in French.
            if doc.filename == "doc_bi_exchange_guide.pdf" and page.page_number == 2:
                expected = "en"
            else:
                expected = doc.language

            if page.language == expected:
                correct_pages += 1
            else:
                mismatches.append((doc.filename, page.page_number, expected, page.language))

        if doc.filename == "doc_bi_exchange_guide.pdf":
            assert parsed.pages[0].language_scores["mixed"] == 1.0
            assert parsed.pages[1].language == "en"

    accuracy = correct_pages / max(1, total_pages)
    assert accuracy >= 0.95, f"Expected >= 95% accuracy, got {accuracy:.2%}: {mismatches}"


@pytest.mark.asyncio
async def test_worker_executor_language_detection_stage_with_request_id(tmp_path: Path) -> None:
    src_pdf = CORPUS_DOCS_DIR / "doc_bi_exchange_guide.pdf"
    raw_bytes = await asyncio.to_thread(src_pdf.read_bytes)
    checksum = hashlib.sha256(raw_bytes).hexdigest()

    storage_root = tmp_path / "storage"
    rel_key = "spaces/space-bi/docs/doc-bi/v1.pdf"
    target = storage_root / rel_key
    target.parent.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(target.write_bytes, raw_bytes)

    db_path = tmp_path / "worker_lang.db"
    dsn = f"sqlite:///{db_path.as_posix()}"
    run_upgrade(dsn)
    engine = create_rag_engine(dsn)
    repo = RelationalStoreRepository(create_session_factory(engine))
    queue = InMemoryWorkerQueue()

    cfg = repo.ensure_active_collection_config(
        collection_name="orvia_chunks_v1",
        config_version="v1",
        embedding_model="BAAI/bge-m3",
        embedding_dimension=1024,
        chunk_size_tokens=512,
        chunk_overlap_tokens=64,
        prompt_version="prompt-v1",
    )
    doc_id = str(uuid4())
    ver_id = str(uuid4())
    school_id = str(uuid4())
    space_id = str(uuid4())
    idem = f"ingest:{doc_id}:{ver_id}:1"
    job, _ = repo.create_or_reuse_indexing_job(
        idempotency_key=idem,
        action="index",
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        request_id="req-lang-230",
        max_attempts=2,
    )
    repo.upsert_registry_entry(
        document_id=doc_id,
        version_id=ver_id,
        school_id=school_id,
        space_id=space_id,
        collection_id=cfg.id,
        checksum=checksum,
        index_state="pending",
    )
    await queue.enqueue(
        RagIngestQueueMessage(
            job_id=job.id,
            idempotency_key=idem,
            request_id="req-lang-230",
            action="index",
            school_id=school_id,
            space_id=space_id,
            document_id=doc_id,
            version_id=ver_id,
            version_no=1,
            collection_id=cfg.id,
            storage_key=rel_key,
            mime_type="application/pdf",
            checksum=checksum,
            enqueued_at=datetime.now(tz=UTC),
        )
    )

    settings = RagSettings(
        _env_file=None,
        app_env="test",
        relational_store_url=dsn,
        worker_id="worker-lang-test",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
    )
    temp_dir = tmp_path / "tmp_lang"
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(storage_root), temp_dir=temp_dir
    )
    parser = DocumentParserService.from_settings(settings)

    captured_langs: list[str | None] = []
    captured_counts: dict[str, int] = {}

    class CapturingExecutor(DefaultIndexingJobExecutor):
        async def execute(
            self, message: RagIngestQueueMessage, ctx: StageExecutionContext
        ) -> JobExecutionResult:
            async def _capture(
                _msg: RagIngestQueueMessage, inner_ctx: StageExecutionContext
            ) -> None:
                nonlocal captured_langs, captured_counts
                assert inner_ctx.parse_result is not None
                captured_langs = [p.language for p in (inner_ctx.parsed_pages or [])]
                captured_counts = dict(inner_ctx.parse_result.language_counts)

            self._hooks["chunking"] = _capture
            return await super().execute(message, ctx)

    logger = logging.getLogger("orvia_rag.parsing.language")
    formatter = JsonLogFormatter()
    formatted_lines: list[str] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            formatted_lines.append(formatter.format(record))

    capture = _CaptureHandler()
    logger.addHandler(capture)
    logger.setLevel(logging.INFO)
    try:
        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=CapturingExecutor(document_loader=loader, document_parser=parser),
        )
        with bind_request_id("req-lang-230"):
            await processor.run_until_stopped(asyncio.Event(), max_empty_polls=3)
    finally:
        logger.removeHandler(capture)
        engine.dispose()

    assert captured_langs == ["fr", "en"]
    assert captured_counts == {"fr": 1, "en": 1}
    assert list(temp_dir.iterdir()) == []

    formatted = "\n".join(formatted_lines)
    assert "req-lang-230" in formatted
    assert "language_detection" in formatted
    assert "Campus Nord Lyon" not in formatted
    assert "Grade Equivalence Scale" not in formatted
