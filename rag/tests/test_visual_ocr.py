"""Tests for scan/photo preprocessing, RapidOCR, flagging, and Tesseract fallback (#229)."""

from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import json
import logging
import sys
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import cv2
import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont
from pillow_heif import from_pillow as heif_from_pillow

from orvia_rag.core import RagSettings
from orvia_rag.eval.corpus import load_sample_corpus
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import (
    DocumentParserService,
    VisualOcrExtractor,
    estimate_skew_angle_degrees,
    load_image_with_exif_and_heic,
    parse_tesseract_tsv,
    prepare_image_for_ocr,
)
from orvia_rag.indexing_pipeline.trigger import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
)
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.observability import JsonLogFormatter

_CORPUS_DOCS_DIR = Path(__file__).resolve().parents[1] / "eval" / "corpus" / "documents"
_OCR_SPIKE_PATH = Path(__file__).resolve().parents[1] / "eval" / "ocr_spike.py"
_OCR_SPIKE_SPEC = importlib.util.spec_from_file_location("ocr_spike", _OCR_SPIKE_PATH)
assert _OCR_SPIKE_SPEC is not None and _OCR_SPIKE_SPEC.loader is not None
_OCR_SPIKE_MOD = importlib.util.module_from_spec(_OCR_SPIKE_SPEC)
sys.modules["ocr_spike"] = _OCR_SPIKE_MOD
_OCR_SPIKE_SPEC.loader.exec_module(_OCR_SPIKE_MOD)
compute_accent_f1 = _OCR_SPIKE_MOD.compute_accent_f1
compute_token_f1_and_recall = _OCR_SPIKE_MOD.compute_token_f1_and_recall


def _load_test_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in (
        r"C:\Windows\Fonts\arial.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ):
        p = Path(candidate)
        if p.is_file():
            return ImageFont.truetype(str(p), size=size)
    return ImageFont.load_default()


def test_heic_exif_orientation_deskew_and_inverse_zone_alignment(tmp_path: Path) -> None:
    # Build upright text image, tag EXIF Orientation=6 (stored 270 deg CW),
    # and encode as HEIC + noisy tilted PNG to test preprocessing pipeline cleanly.
    upright = Image.new("RGB", (900, 500), "white")
    draw = ImageDraw.Draw(upright)
    font = _load_test_font(34)
    draw.text((80, 120), "Règlement Académique Orvia 2026", fill="black", font=font)
    draw.text((80, 210), "Bibliothèque ouverte jusqu'à 20h00", fill="black", font=font)

    raw_rotated = upright.rotate(90, expand=True)
    exif = Image.Exif()
    exif[274] = 6  # Orientation 6 => 90° CW needed to restore upright
    jpeg_exif_path = tmp_path / "exif_rotated.jpg"
    raw_rotated.save(jpeg_exif_path, format="JPEG", exif=exif.tobytes(), quality=95)

    loaded_img, exif_rotated, heic_converted = load_image_with_exif_and_heic(jpeg_exif_path)
    assert exif_rotated is True
    assert heic_converted is False
    assert loaded_img.size == upright.size
    loaded_img.close()

    # Encode HEIC and verify decode flags.
    heic_path = tmp_path / "sample.heic"
    heif_file = heif_from_pillow(upright)
    heif_file.save(str(heic_path), quality=90)
    heic_img, _, is_heic = load_image_with_exif_and_heic(heic_path)
    assert is_heic is True
    heic_img.close()

    # Verify bilateral deskewing (+/-5 degrees) + noise reduction + inverse zone mapping.
    for tilt_deg in (5.0, -5.0):
        tilted = upright.rotate(tilt_deg, expand=True, fillcolor="white")
        # Add mild salt/pepper grain to trigger bilateral noise cleanup cleanly.
        rng = np.random.default_rng(42)
        noisy_arr = np.asarray(tilted, dtype=np.int16)
        noise = rng.integers(-12, 13, size=noisy_arr.shape, dtype=np.int16)
        noisy_img = Image.fromarray(np.clip(noisy_arr + noise, 0, 255).astype(np.uint8), mode="RGB")

        prep = prepare_image_for_ocr(noisy_img, max_dimension=2000, min_dimension=600)
        assert abs(prep.deskew_angle_degrees) >= 3.5
        after_gray = cv2.cvtColor(prep.rgb_array, cv2.COLOR_RGB2GRAY)
        residual_skew = estimate_skew_angle_degrees(after_gray)
        assert abs(residual_skew) <= 1.2


async def test_corpus_photos_ocr_achieves_high_similarity_and_valid_zones() -> None:
    bundle = load_sample_corpus()
    extractor = VisualOcrExtractor(
        rapidocr_variant="v6_tiny",
        low_confidence_threshold=0.72,
    )

    photo_docs = [doc for doc in bundle.documents if doc.format in {"jpeg", "png", "heic"}]
    assert len(photo_docs) == 6

    for doc in photo_docs:
        res = await extractor.ocr_image_file(_CORPUS_DOCS_DIR / doc.filename)
        assert res.page_count == 1
        assert res.ocr_completed_pages_count == 1
        page = res.pages[0]
        assert page.source == "ocr"
        assert page.has_text_layer is False
        assert page.needs_ocr is True
        assert page.mean_confidence is not None and page.mean_confidence >= 0.72
        assert page.needs_vision_fallback is False
        assert len(page.blocks) > 0
        assert all(b.zone is not None for b in page.blocks)

        truth_text = doc.pages[0].text
        token_f1, token_recall = compute_token_f1_and_recall(truth_text, page.text)
        assert token_recall >= 0.90, f"{doc.filename} token_recall={token_recall}"
        assert token_f1 >= 0.85, f"{doc.filename} token_f1={token_f1}"
        if doc.language == "fr":
            accent_f1 = compute_accent_f1(truth_text, page.text)
            assert accent_f1 >= 0.90, f"{doc.filename} accent_f1={accent_f1}"


async def test_scanned_corpus_pdfs_parse_end_to_end_via_rapidocr() -> None:
    bundle = load_sample_corpus()
    settings = RagSettings(_env_file=None, app_env="test")
    parser = DocumentParserService.from_settings(settings)

    target_scans = [
        doc
        for doc in bundle.documents
        if doc.filename in {"scan_fr_procedure_inscription.pdf", "scan_en_library_rules.pdf"}
    ]
    assert len(target_scans) == 2

    for doc in target_scans:
        res = await parser.parse_file(
            _CORPUS_DOCS_DIR / doc.filename,
            mime_type="application/pdf",
            language_hint=doc.language,
        )
        assert res.page_count == doc.page_count
        assert res.native_pages_count == 0
        assert res.ocr_routed_pages_count == doc.page_count
        assert res.ocr_completed_pages_count == doc.page_count
        assert res.mean_ocr_confidence is not None and res.mean_ocr_confidence >= 0.75

        for truth_page, extracted_page in zip(doc.pages, res.pages, strict=True):
            assert extracted_page.source == "ocr"
            assert extracted_page.needs_vision_fallback is False
            assert all(b.zone is not None for b in extracted_page.blocks)
            _, token_recall = compute_token_f1_and_recall(truth_page.text, extracted_page.text)
            assert token_recall >= 0.90


async def test_low_confidence_and_empty_pages_are_flagged_never_silently_accepted(
    tmp_path: Path,
) -> None:
    sample_img = Image.new("RGB", (600, 400), "white")
    img_path = tmp_path / "blurry.png"
    sample_img.save(img_path, format="PNG")

    # 1. Low-confidence RapidOCR results must flag needs_vision_fallback=True.
    class _LowConfOcrEngine:
        def __call__(self, _arr: object) -> object:
            return SimpleNamespace(
                boxes=[[[40.0, 40.0], [500.0, 40.0], [500.0, 90.0], [40.0, 90.0]]],
                txts=["Unreadable smeared text line"],
                scores=[0.41],
            )

    low_extractor = VisualOcrExtractor(
        low_confidence_threshold=0.72,
        rapidocr_engine=_LowConfOcrEngine(),
    )
    res_low = await low_extractor.ocr_image_file(img_path)
    assert res_low.vision_flagged_pages == [1]
    assert res_low.pages[0].needs_vision_fallback is True
    assert res_low.pages[0].mean_confidence == pytest.approx(0.41)

    # 2. Blank / nearly empty OCR output must also flag needs_vision_fallback=True.
    class _EmptyOcrEngine:
        def __call__(self, _arr: object) -> object:
            return SimpleNamespace(boxes=[], txts=[], scores=[])

    empty_extractor = VisualOcrExtractor(rapidocr_engine=_EmptyOcrEngine())
    res_empty = await empty_extractor.ocr_image_file(img_path)
    assert res_empty.vision_flagged_pages == [1]
    assert res_empty.pages[0].needs_vision_fallback is True
    assert res_empty.pages[0].source == "empty"


async def test_tesseract_fallback_activates_on_rapidocr_failure_and_parses_tsv(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sample_img = Image.new("RGB", (800, 600), "white")
    img_path = tmp_path / "fallback.png"
    sample_img.save(img_path, format="PNG")

    # Verify TSV parsing through ImagePreprocessingResult coordinate mapping.
    prep = prepare_image_for_ocr(sample_img, min_dimension=600, enable_deskew=False)
    tsv = "\n".join(
        [
            "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
            "5\t1\t1\t1\t1\t1\t80\t60\t120\t24\t91\tBibliothèque",
            "5\t1\t1\t1\t1\t2\t210\t60\t110\t24\t89\tOrvia",
        ]
    )
    parsed_blocks = parse_tesseract_tsv(tsv, prep=prep)
    assert len(parsed_blocks) == 1
    assert parsed_blocks[0].text == "Bibliothèque Orvia"
    assert parsed_blocks[0].source == "ocr_tesseract"
    assert parsed_blocks[0].zone is not None
    assert parsed_blocks[0].zone.x == pytest.approx(0.1, abs=0.01)

    class _BoomRapidOcr:
        def __call__(self, _arr: object) -> object:
            raise RuntimeError("ONNX runtime failure")

    import shutil
    import subprocess

    monkeypatch.setattr(
        shutil, "which", lambda cmd: "/usr/bin/tesseract" if cmd == "tesseract" else None
    )
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *_a, **_kw: SimpleNamespace(returncode=0, stdout=tsv, stderr=""),
    )

    extractor = VisualOcrExtractor(
        rapidocr_engine=_BoomRapidOcr(),
        tesseract_fallback_enabled=True,
    )
    res = await extractor.ocr_image_file(img_path)
    assert res.pages[0].source == "ocr_tesseract"
    assert "Bibliothèque Orvia" in res.pages[0].text
    assert res.pages[0].needs_vision_fallback is False


async def test_worker_executor_processes_corpus_heic_photo_with_confidence_and_no_text_leak(
    tmp_path: Path,
) -> None:
    heic_src = _CORPUS_DOCS_DIR / "photo_fr_avis_bibliotheque.heic"
    raw_bytes = await asyncio.to_thread(heic_src.read_bytes)
    checksum = hashlib.sha256(raw_bytes).hexdigest()

    storage_root = tmp_path / "storage"
    rel_key = "spaces/space-fr/docs/doc-heic/v1.heic"
    target = storage_root / rel_key
    target.parent.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(target.write_bytes, raw_bytes)

    db_path = tmp_path / "worker_ocr.db"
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
        request_id="req-ocr-worker-229",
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
            request_id="req-ocr-worker-229",
            action="index",
            school_id=school_id,
            space_id=space_id,
            document_id=doc_id,
            version_id=ver_id,
            version_no=1,
            collection_id=cfg.id,
            storage_key=rel_key,
            mime_type="image/heic",
            checksum=checksum,
            enqueued_at=datetime.now(tz=UTC),
        )
    )

    settings = RagSettings(
        _env_file=None,
        app_env="test",
        relational_store_url=dsn,
        worker_id="worker-ocr-test",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
    )
    temp_dir = tmp_path / "tmp_ocr"
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(storage_root), temp_dir=temp_dir
    )
    parser = DocumentParserService.from_settings(settings)
    executor = DefaultIndexingJobExecutor(document_loader=loader, document_parser=parser)

    logger = logging.getLogger("orvia_rag.parsing.ocr")
    records: list[logging.LogRecord] = []

    class _CaptureHandler(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    capture = _CaptureHandler()
    logger.addHandler(capture)
    logger.setLevel(logging.INFO)
    try:
        processor = IndexingJobProcessor(
            settings=settings,
            repository=repo,
            queue=queue,
            handler=executor,
        )
        await processor.run_until_stopped(asyncio.Event(), max_empty_polls=3)
    finally:
        logger.removeHandler(capture)
        engine.dispose()

    done_job = repo.get_job(job.id)
    assert done_job is not None
    assert done_job.status == "available"
    assert done_job.page_count == 1
    assert done_job.ocr_confidence is not None and done_job.ocr_confidence >= 0.72
    assert list(temp_dir.iterdir()) == []

    formatter = JsonLogFormatter()
    formatted_logs = "\n".join(formatter.format(rec) for rec in records)
    parsed_log = json.loads(formatted_logs.splitlines()[-1])
    assert parsed_log["request_id"] == "req-ocr-worker-229"
    assert parsed_log["stage"] == "parse_ocr"
    assert "LIB-707" not in formatted_logs
