"""Tests for optional budget-guarded vision fallback on unreadable pages (#271)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
from PIL import Image, ImageDraw
from pydantic import SecretStr

from orvia_rag.core.config import RagSettings
from orvia_rag.indexing_pipeline.loader import ObjectStorageDocumentLoader
from orvia_rag.indexing_pipeline.parsing_ocr import (
    DocumentParserService,
    NativePdfExtractor,
    VisionPageFallbackService,
    VisualOcrExtractor,
)
from orvia_rag.indexing_pipeline.trigger.queue import RagIngestQueueMessage
from orvia_rag.indexing_pipeline.worker import (
    DefaultIndexingJobExecutor,
    IndexingJobProcessor,
    InMemoryWorkerQueue,
    JobExecutionResult,
    StageExecutionContext,
)
from orvia_rag.model_providers import (
    ModelRoleChainConfig,
    ModelTargetConfig,
    ProviderEntry,
    ProviderUnavailableError,
    build_model_router,
)
from orvia_rag.model_providers.types import VisionOCRBlock, VisionOCRRequest
from orvia_rag.model_providers.vision import (
    FakeVisionProvider,
    FallbackVisionClient,
    OllamaVisionProvider,
    OpenAICompatibleVisionProvider,
    parse_vision_response_blocks,
)
from orvia_rag.stores.relational_store import (
    RelationalStoreRepository,
    create_rag_engine,
    create_session_factory,
    run_upgrade,
)
from orvia_rag.support.observability import JsonLogFormatter, bind_request_id

ROOT_DIR = Path(__file__).resolve().parents[2]
CORPUS_DIR = ROOT_DIR / "rag" / "eval" / "corpus"


def _make_unreadable_photo(path: Path) -> None:
    """Create a dark, faint JPEG image that triggers OCR low-confidence fallback."""
    img = Image.new("RGB", (900, 640), color=(28, 30, 32))
    draw = ImageDraw.Draw(img)
    draw.text((80, 120), "Règlement examens L3", fill=(33, 35, 37))
    draw.rectangle([40, 80, 860, 560], outline=(35, 37, 39), width=2)
    img.save(path, format="JPEG", quality=45)


def _make_scanned_pdf(path: Path, page_specs: list[tuple[bool, str]]) -> None:
    """Create a PDF with selectable native text or unreadable faint scanned pages."""
    from pypdf import PdfReader, PdfWriter

    native_pdf_path = CORPUS_DIR / "documents" / "doc_fr_reglement_interieur.pdf"
    if any(is_native for is_native, _ in page_specs):
        assert native_pdf_path.is_file(), f"Missing corpus PDF: {native_pdf_path}"
    native_reader = (
        PdfReader(str(native_pdf_path)) if any(is_native for is_native, _ in page_specs) else None
    )

    writer = PdfWriter()
    temp_dir = path.parent / "_tmp_pages"
    temp_dir.mkdir(parents=True, exist_ok=True)
    try:
        for idx, (is_native, label) in enumerate(page_specs):
            if is_native and native_reader is not None:
                writer.add_page(native_reader.pages[0])
            else:
                img_path = temp_dir / f"bad_{idx}.pdf"
                img = Image.new("RGB", (800, 1000), color=(25, 25, 28))
                draw = ImageDraw.Draw(img)
                draw.text((70, 90), label, fill=(30, 30, 34))
                img.save(img_path, format="PDF", resolution=100.0)
                bad_reader = PdfReader(str(img_path))
                writer.add_page(bad_reader.pages[0])
        with path.open("wb") as handle:
            writer.write(handle)
    finally:
        for leftover in temp_dir.glob("*.pdf"):
            leftover.unlink(missing_ok=True)
        temp_dir.rmdir()


def _make_vision_chain(
    provider: FakeVisionProvider,
    *,
    secondary: FakeVisionProvider | None = None,
) -> FallbackVisionClient:
    entries: list[ProviderEntry[Any]] = [ProviderEntry(target=provider.target, provider=provider)]
    fallbacks: tuple[ModelTargetConfig, ...] = ()
    if secondary is not None:
        entries.append(ProviderEntry(target=secondary.target, provider=secondary))
        fallbacks = (secondary.target,)
    return FallbackVisionClient(
        ModelRoleChainConfig(role="vision", primary=provider.target, fallbacks=fallbacks),
        entries,
    )


def test_parse_vision_response_blocks_handles_json_and_zero_origin() -> None:
    raw = """```json
    {
      "blocks": [
        {
          "text": "Procès-verbal d'examen",
          "block_type": "heading",
          "x": 0.0,
          "y": 0.0,
          "width": 0.85,
          "height": 0.07
        },
        {
          "text": "Note minimale | 10/20\\nSession | Juin",
          "block_type": "table",
          "x": 0.05,
          "y": 0.2,
          "width": 0.90,
          "height": 0.15
        }
      ],
      "confidence": 0.91
    }
    ```"""
    blocks, joined, conf = parse_vision_response_blocks(raw)
    assert len(blocks) == 2
    assert blocks[0].block_type == "heading"
    assert blocks[0].x == 0.0
    assert blocks[0].y == 0.0
    assert blocks[1].block_type == "table"
    assert "Procès-verbal d'examen" in joined
    assert conf == pytest.approx(0.91)

    plain_blocks, plain_text, plain_conf = parse_vision_response_blocks(
        "Première ligne manuscrite\n\nDeuxième paragraphe"
    )
    assert len(plain_blocks) == 2
    assert all(0.0 <= b.x <= 1.0 and 0.0 <= b.y <= 1.0 for b in plain_blocks)
    assert "Première ligne manuscrite" in plain_text
    assert plain_conf == pytest.approx(0.85)


@pytest.mark.asyncio
async def test_vision_fallback_disabled_by_default_and_skips_good_pages(tmp_path: Path) -> None:
    bad_jpg = tmp_path / "faint_photo.jpg"
    _make_unreadable_photo(bad_jpg)

    settings = RagSettings(_env_file=None, app_env="test")
    assert settings.vision_fallback_enabled is False

    fake_provider = FakeVisionProvider(
        ModelTargetConfig(provider="fake", deployment_type="self_hosted", model_name="fake-vlm")
    )
    vision_client = _make_vision_chain(fake_provider)

    # Even if a client is attached, enabled=False guarantees zero calls.
    parser_off = DocumentParserService.from_settings(settings, vision_client=vision_client)
    res_off = await parser_off.parse_file(bad_jpg, mime_type="image/jpeg", language_hint="fr")
    assert res_off.vision_flagged_pages == [1]
    assert res_off.vision_completed_pages == []
    assert res_off.pages[0].vision_fallback_used is False
    assert len(fake_provider.calls) == 0

    # When enabled, good crisp native PDF & crisp scan must NEVER be sent to vision.
    settings_on = RagSettings(_env_file=None, app_env="test", vision_fallback_enabled=True)
    parser_on = DocumentParserService.from_settings(settings_on, vision_client=vision_client)
    native_pdf = CORPUS_DIR / "documents" / "doc_fr_reglement_interieur.pdf"
    assert native_pdf.is_file()
    native_res = await parser_on.parse_file(native_pdf, mime_type="application/pdf")
    assert native_res.vision_flagged_pages == []
    assert len(fake_provider.calls) == 0

    photo_clear = CORPUS_DIR / "documents" / "photo_fr_affiche_cantina.jpg"
    assert photo_clear.is_file()
    clear_res = await parser_on.parse_file(photo_clear, mime_type="image/jpeg", language_hint="fr")
    assert clear_res.pages[0].needs_vision_fallback is False
    assert len(fake_provider.calls) == 0


@pytest.mark.asyncio
async def test_vision_fallback_recovers_unreadable_photo_and_only_flagged_pdf_pages(
    tmp_path: Path,
) -> None:
    bad_photo = tmp_path / "bad_photo.jpg"
    _make_unreadable_photo(bad_photo)

    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-vl-7b",
        input_price_per_1m_tokens=1.0,
        output_price_per_1m_tokens=2.0,
    )
    fake_provider = FakeVisionProvider(
        target,
        responder=lambda req: (
            VisionOCRBlock(
                text=f"Avis Scolarité — Page {req.page_number}",
                x=0.04,
                y=0.06,
                width=0.88,
                height=0.07,
                block_type="heading",
            ),
            VisionOCRBlock(
                text="Les examens auront lieu en amphithéâtre Curie à 08h30.",
                x=0.05,
                y=0.18,
                width=0.90,
                height=0.12,
                block_type="text",
            ),
            VisionOCRBlock(
                text="Matière | Coefficient\nMathématiques | 4",
                x=0.05,
                y=0.35,
                width=0.90,
                height=0.18,
                block_type="table",
            ),
        ),
        tokens_in=600,
        tokens_out=120,
        confidence=0.92,
    )
    settings = RagSettings(_env_file=None, app_env="test", vision_fallback_enabled=True)
    parser = DocumentParserService.from_settings(
        settings, vision_client=_make_vision_chain(fake_provider)
    )

    photo_result = await parser.parse_file(bad_photo, mime_type="image/jpeg", language_hint="fr")
    assert photo_result.vision_completed_pages == [1]
    page = photo_result.pages[0]
    assert page.source == "vision_model"
    assert page.vision_fallback_used is True
    assert page.needs_vision_fallback is False
    assert page.mean_confidence == pytest.approx(0.92)
    assert "amphithéâtre Curie" in page.text
    assert len(page.tables) == 1
    assert page.tables[0][1] == ["Mathématiques", "4"]
    assert all(b.source == "vision_model" for b in page.blocks)
    assert all(b.zone is not None and 0.0 <= b.zone.x <= 1.0 for b in page.blocks)
    assert photo_result.vision_tokens_in == 600
    assert photo_result.vision_tokens_out == 120
    assert photo_result.vision_cost_usd > 0.0

    # Mixed 2-page PDF: page 1 native (never sent), page 2 faint scan (sent).
    fake_provider.calls.clear()
    mixed_pdf = tmp_path / "mixed.pdf"
    _make_scanned_pdf(mixed_pdf, [(True, ""), (False, "Invisible scan")])
    mixed_res = await parser.parse_file(mixed_pdf, mime_type="application/pdf", language_hint="fr")
    assert len(fake_provider.calls) == 1
    assert fake_provider.calls[0].page_number == 2
    assert mixed_res.pages[0].source == "native_pdf"
    assert mixed_res.pages[0].vision_fallback_used is False
    assert mixed_res.pages[1].source == "vision_model"
    assert mixed_res.pages[1].vision_fallback_used is True
    assert mixed_res.vision_completed_pages == [2]


@pytest.mark.asyncio
async def test_vision_fallback_enforces_page_and_cost_budgets(tmp_path: Path) -> None:
    multi_bad_pdf = tmp_path / "multi_bad.pdf"
    _make_scanned_pdf(
        multi_bad_pdf,
        [(False, "p1"), (False, "p2"), (False, "p3"), (False, "p4")],
    )
    settings = RagSettings(_env_file=None, app_env="test")

    # 1) Page cap: 4 flagged pages, max_pages_per_doc=2 -> only 2 sent.
    free_target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="qwen2.5vl:7b",
        input_price_per_1m_tokens=0.0,
        output_price_per_1m_tokens=0.0,
    )
    free_provider = FakeVisionProvider(free_target, tokens_in=500, tokens_out=100)
    parser_page_cap = DocumentParserService(
        pdf_extractor=NativePdfExtractor.from_settings(settings),
        ocr_handler=VisualOcrExtractor.from_settings(settings),
        vision_fallback=VisionPageFallbackService(
            _make_vision_chain(free_provider),
            enabled=True,
            max_pages_per_doc=2,
            max_cost_usd_per_doc=0.0,
        ),
    )
    res_page_cap = await parser_page_cap.parse_file(multi_bad_pdf, mime_type="application/pdf")
    assert len(free_provider.calls) == 2
    assert res_page_cap.vision_completed_pages == [1, 2]
    assert res_page_cap.vision_budget_exhausted is True

    # 2) USD cost cap: $0.015 per page ($15/1M * 1000 tokens), cap $0.025 -> stops after 2 calls.
    paid_target = ModelTargetConfig(
        provider="fake",
        deployment_type="remote",
        model_name="gpt-4o-mini",
        input_price_per_1m_tokens=15.0,
        output_price_per_1m_tokens=0.0,
    )
    paid_provider = FakeVisionProvider(paid_target, tokens_in=1000, tokens_out=0)
    parser_cost_cap = DocumentParserService(
        pdf_extractor=NativePdfExtractor.from_settings(settings),
        ocr_handler=VisualOcrExtractor.from_settings(settings),
        vision_fallback=VisionPageFallbackService(
            _make_vision_chain(paid_provider),
            enabled=True,
            max_pages_per_doc=10,
            max_cost_usd_per_doc=0.025,
        ),
    )
    res_cost_cap = await parser_cost_cap.parse_file(multi_bad_pdf, mime_type="application/pdf")
    assert len(paid_provider.calls) == 2
    assert res_cost_cap.vision_cost_usd == pytest.approx(0.03)
    assert res_cost_cap.vision_budget_exhausted is True


@pytest.mark.asyncio
async def test_vision_provider_http_fallback_and_graceful_degradation(tmp_path: Path) -> None:
    vision_chain = ModelRoleChainConfig(
        role="vision",
        primary=ModelTargetConfig(
            provider="openai_compatible",
            deployment_type="remote",
            model_name="gpt-4o-mini",
            base_url="https://vision.example.test/v1",
            api_key=SecretStr("sk-vision-secret"),
        ),
        fallbacks=(
            ModelTargetConfig(
                provider="ollama",
                deployment_type="self_hosted",
                model_name="qwen2.5vl:7b",
                base_url="http://127.0.0.1:11434",
            ),
        ),
    )
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        vision_fallback_enabled=True,
        vision=vision_chain,
    )
    suite = settings.build_model_suite_config()
    assert suite.vision is not None

    seen_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        body = json.loads(request.content.decode("utf-8"))
        if str(request.url).startswith("https://vision.example.test"):
            assert request.headers["authorization"] == "Bearer sk-vision-secret"
            assert body["messages"][0]["content"][1]["type"] == "image_url"
            return httpx.Response(503, json={"error": "upstream overloaded"})
        assert "images" in body["messages"][0]
        return httpx.Response(
            200,
            json={
                "message": {
                    "content": json.dumps(
                        {
                            "blocks": [
                                {
                                    "text": "Texte récupéré via Ollama local",
                                    "block_type": "text",
                                    "x": 0.05,
                                    "y": 0.1,
                                    "width": 0.9,
                                    "height": 0.08,
                                }
                            ],
                            "confidence": 0.89,
                        }
                    )
                },
                "prompt_eval_count": 420,
                "eval_count": 40,
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        router = build_model_router(suite, http_client=client)
        assert router.vision is not None
        result = await router.vision.extract_page_text(
            VisionOCRRequest(image_base64="AAAA_BASE64_TEST", page_number=1, language_hint="fr")
        )
        assert isinstance(
            OpenAICompatibleVisionProvider(suite.vision.primary, client),
            OpenAICompatibleVisionProvider,
        )
        assert isinstance(
            OllamaVisionProvider(suite.vision.fallbacks[0], client),
            OllamaVisionProvider,
        )

    assert len(seen_urls) == 2
    assert result.fallback_used is True
    assert result.provider_used == "ollama"
    assert "Ollama local" in result.raw_text

    # When all providers fail, parser must degrade gracefully without crashing indexing.
    bad_photo = tmp_path / "fail_graceful.jpg"
    _make_unreadable_photo(bad_photo)
    broken_primary = FakeVisionProvider(
        suite.vision.fallbacks[0],
        error_to_raise=ProviderUnavailableError(
            "vision down",
            role="vision",
            provider="ollama",
            model="qwen2.5vl:7b",
            error_code="UPSTREAM_503",
        ),
    )
    parser = DocumentParserService.from_settings(
        settings, vision_client=_make_vision_chain(broken_primary)
    )
    degraded = await parser.parse_file(bad_photo, mime_type="image/jpeg")
    assert degraded.vision_completed_pages == []
    assert degraded.pages[0].vision_fallback_used is False


@pytest.mark.asyncio
async def test_worker_e2e_vision_fallback_and_privacy_logs(tmp_path: Path) -> None:
    storage_root = tmp_path / "storage"
    rel_key = "spaces/space-fr/docs/doc-vision/v1.jpg"
    doc_path = storage_root / rel_key
    doc_path.parent.mkdir(parents=True, exist_ok=True)
    _make_unreadable_photo(doc_path)
    checksum = hashlib.sha256(doc_path.read_bytes()).hexdigest()

    db_path = tmp_path / "worker_vision.db"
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
        request_id="req-vision-271",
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
            request_id="req-vision-271",
            action="index",
            school_id=school_id,
            space_id=space_id,
            document_id=doc_id,
            version_id=ver_id,
            version_no=1,
            collection_id=cfg.id,
            storage_key=rel_key,
            mime_type="image/jpeg",
            checksum=checksum,
            language_hint="fr",
            enqueued_at=datetime.now(tz=UTC),
        )
    )

    secret_phrase = "CONFIDENTIEL Note étudiante 19.5/20"
    v_target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-vl",
    )
    v_provider = FakeVisionProvider(
        v_target,
        responder=lambda _req: (
            VisionOCRBlock(text=secret_phrase, x=0.05, y=0.10, width=0.90, height=0.08),
        ),
    )
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        relational_store_url=dsn,
        vision_fallback_enabled=True,
        worker_id="worker-vision-test",
        worker_concurrency=1,
        worker_queue_poll_seconds=0.05,
    )
    temp_dir = tmp_path / "tmp_vision"
    loader = ObjectStorageDocumentLoader(
        mode="local", local_root=str(storage_root), temp_dir=temp_dir
    )
    parser = DocumentParserService.from_settings(
        settings, vision_client=_make_vision_chain(v_provider)
    )

    captured_pages_count = 0
    captured_sources: list[str] = []

    class CapturingExecutor(DefaultIndexingJobExecutor):
        async def execute(
            self, message: RagIngestQueueMessage, ctx: StageExecutionContext
        ) -> JobExecutionResult:
            async def _capture(
                _msg: RagIngestQueueMessage, inner_ctx: StageExecutionContext
            ) -> None:
                nonlocal captured_pages_count, captured_sources
                assert inner_ctx.parse_result is not None
                captured_pages_count = inner_ctx.parse_result.page_count
                pages = inner_ctx.parsed_pages or []
                captured_sources = [p.source for p in pages]

            self._hooks["chunking"] = _capture
            return await super().execute(message, ctx)

    logger = logging.getLogger("orvia_rag.parsing.vision_fallback")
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
        with bind_request_id("req-vision-271"):
            await processor.run_until_stopped(asyncio.Event(), max_empty_polls=3)
    finally:
        logger.removeHandler(capture)
        engine.dispose()

    assert captured_pages_count == 1
    assert captured_sources == ["vision_model"]
    assert list(temp_dir.iterdir()) == []

    formatted = "\n".join(formatted_lines)
    assert "req-vision-271" in formatted
    assert "vision_fallback" in formatted
    assert secret_phrase not in formatted
    assert "sk-vision-secret" not in formatted
