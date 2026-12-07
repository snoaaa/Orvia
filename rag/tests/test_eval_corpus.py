"""Integrity, schema, and coverage tests for the #207 golden sample corpus."""

from __future__ import annotations

from collections import Counter
from pathlib import Path

from orvia_rag.eval import (
    ALL_ACCEPTANCE_CRITERIA,
    default_corpus_dir,
    load_sample_corpus,
    verify_corpus_integrity,
)


def test_sample_corpus_integrity_formats_hashes_and_zero_pii() -> None:
    corpus_dir = default_corpus_dir()
    assert corpus_dir.is_dir()

    summary = verify_corpus_integrity(corpus_dir)
    assert summary["documents"] == 20
    assert 60 <= summary["questions"] <= 100
    assert summary["conversations"] >= 10
    assert summary["unanswerable"] >= 15
    assert summary["access_scenarios"] >= 5


def test_sample_corpus_covers_formats_languages_categories_and_section9() -> None:
    bundle = load_sample_corpus()

    fmt_counts = Counter(doc.format for doc in bundle.documents)
    assert fmt_counts["native_pdf"] >= 5
    assert fmt_counts["scanned_pdf"] >= 5
    assert fmt_counts["jpeg"] >= 2
    assert fmt_counts["png"] >= 2
    assert fmt_counts["heic"] >= 2

    lang_counts = Counter(doc.language for doc in bundle.documents)
    assert lang_counts["fr"] >= 8
    assert lang_counts["en"] >= 6

    cat_counts = Counter(q.category for q in bundle.questions)
    assert cat_counts["easy_lookup"] >= 10
    assert cat_counts["multi_sentence"] >= 8
    assert cat_counts["cross_language"] >= 8
    assert cat_counts["exact_code_number"] >= 10
    assert cat_counts["table"] >= 10
    assert cat_counts["scanned_ocr"] >= 8
    assert cat_counts["photo_ocr"] >= 8

    # Cross-language pairs exist in both directions (FR->EN and EN->FR).
    docs_by_id = {d.document_id: d for d in bundle.documents}
    cross_pairs = {
        (q.language, docs_by_id[q.expected_citations[0].document_id].language)
        for q in bundle.questions
        if q.category == "cross_language"
    }
    assert ("fr", "en") in cross_pairs
    assert ("en", "fr") in cross_pairs

    # Every §9 criterion has >= 5 test cases across questions, conversations, negatives, scenarios.
    ac_counts = Counter[str]()
    for group in (
        bundle.questions,
        bundle.conversations,
        bundle.unanswerable,
        bundle.access_scenarios,
    ):
        for entry in group:
            ac_counts.update(entry.acceptance_criteria)
    for ac in ALL_ACCEPTANCE_CRITERIA:
        assert ac_counts[ac] >= 5, f"Insufficient cases for {ac}: {ac_counts[ac]}"

    # Access scenarios include school, group, role, draft, deleted_later, and README exists.
    assert {s.scenario_type for s in bundle.access_scenarios} == {
        "school",
        "group",
        "role",
        "draft",
        "deleted_later",
    }
    assert (Path(default_corpus_dir()) / "README.md").is_file()
