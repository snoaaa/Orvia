"""Unit tests for #208 OCR and PDF extraction spike evaluation helpers."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

from orvia_rag.contracts import CitationZone
from orvia_rag.eval.corpus import load_sample_corpus

_SPIKE_PATH = Path(__file__).resolve().parents[1] / "eval" / "ocr_spike.py"
_SPEC = importlib.util.spec_from_file_location("ocr_spike", _SPIKE_PATH)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules["ocr_spike"] = _MOD
_SPEC.loader.exec_module(_MOD)


def test_normalize_bbox_clamps_to_unit_square() -> None:
    zone = _MOD.normalize_bbox_to_citation_zone(-2.0, 10.0, 600.0, 845.0, 595.0, 842.0)
    assert zone is not None
    assert zone.x == 0.0
    assert 0.0 < zone.y < 1.0
    assert zone.x + zone.width <= 1.0
    assert zone.y + zone.height <= 1.0

    assert _MOD.normalize_bbox_to_citation_zone(10.0, 10.0, 10.0, 20.0, 100.0, 100.0) is None
    assert _MOD.normalize_bbox_to_citation_zone(10.0, 10.0, 50.0, 20.0, 0.0, 100.0) is None


def test_sort_blocks_reading_order_y_firstly_and_merge_lines() -> None:
    b_right = _MOD.ExtractedBlock(
        text="Montant",
        zone=CitationZone(x=0.55, y=0.102, width=0.20, height=0.02),
    )
    b_left = _MOD.ExtractedBlock(
        text="Code",
        zone=CitationZone(x=0.08, y=0.100, width=0.15, height=0.02),
    )
    b_para1 = _MOD.ExtractedBlock(
        text="Premier paragraphe ligne 1.",
        zone=CitationZone(x=0.08, y=0.20, width=0.80, height=0.02),
    )
    b_para2 = _MOD.ExtractedBlock(
        text="Deuxième ligne du paragraphe.",
        zone=CitationZone(x=0.08, y=0.225, width=0.75, height=0.02),
    )
    b_far = _MOD.ExtractedBlock(
        text="Nouveau bloc séparé",
        zone=CitationZone(x=0.08, y=0.45, width=0.60, height=0.02),
    )

    ordered = _MOD.sort_blocks_reading_order([b_far, b_right, b_para2, b_left, b_para1])
    assert [b.text for b in ordered] == [
        "Code",
        "Montant",
        "Premier paragraphe ligne 1.",
        "Deuxième ligne du paragraphe.",
        "Nouveau bloc séparé",
    ]

    merged = _MOD.merge_lines_into_blocks(ordered)
    # Distant columns ("Code" at x=0.08..0.23 vs "Montant" at x=0.55..0.75) stay distinct cells,
    # whereas vertically contiguous paragraph lines merge into one block.
    assert len(merged) == 4
    assert merged[0].text == "Code"
    assert merged[1].text == "Montant"
    assert merged[2].text == "Premier paragraphe ligne 1.\nDeuxième ligne du paragraphe."
    assert merged[2].zone is not None
    assert merged[2].zone.y == 0.20
    assert merged[3].text == "Nouveau bloc séparé"


def test_french_accent_and_error_metrics() -> None:
    ref = "Règlement intérieur : 15 minutes de retard à l'école."
    exact = _MOD.score_page_against_ground_truth
    _ = exact

    assert _MOD.compute_cer(ref, ref) == 0.0
    assert _MOD.compute_wer(ref, ref) == 0.0
    assert _MOD.compute_accent_f1(ref, ref) == 1.0

    stripped_accents = "Reglement interieur : 15 minutes de retard a l'ecole."
    assert _MOD.compute_accent_f1(ref, stripped_accents) == 0.0
    assert 0.85 < 1.0 - _MOD.compute_cer(ref, stripped_accents) < 0.96


def test_parse_tesseract_tsv_groups_lines_and_normalizes_zones() -> None:
    tsv = "\n".join(
        [
            "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
            "5\t1\t1\t1\t1\t1\t100\t50\t80\t20\t96\tRèglement",
            "5\t1\t1\t1\t1\t2\t190\t50\t90\t20\t92\tIntérieur",
            "5\t1\t2\t1\t1\t1\t100\t120\t120\t25\t88\tCODE-2026",
        ]
    )
    blocks, mean_conf = _MOD.parse_tesseract_tsv(tsv, img_width=1000, img_height=1000)
    assert [b.text for b in blocks] == ["Règlement Intérieur", "CODE-2026"]
    assert blocks[0].zone is not None
    assert blocks[0].zone.x == 0.1
    assert blocks[0].zone.width == 0.18
    assert mean_conf is not None and 0.91 <= mean_conf <= 0.93


def test_score_page_against_ground_truth_corpus_page() -> None:
    bundle = load_sample_corpus()
    doc = next(d for d in bundle.documents if d.has_tables and d.format == "native_pdf")
    truth_page = next(p for p in doc.pages if p.tables)

    blocks = [
        _MOD.ExtractedBlock(text="heading", zone=zone)
        for zone in truth_page.expected_zone_boxes.values()
    ]
    synthetic_res = _MOD.PageExtractionResult(
        page_number=truth_page.page_number,
        text=truth_page.text,
        blocks=blocks,
        tables=truth_page.tables,
        elapsed_seconds=0.012,
    )
    metrics = _MOD.score_page_against_ground_truth(doc, truth_page, synthetic_res)
    assert metrics.char_accuracy == 1.0
    assert metrics.accent_f1 == 1.0
    assert metrics.merged_box_mean_iou == 1.0
    assert metrics.table_cell_recall == 1.0
