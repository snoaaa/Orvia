"""Unit tests for #267 eval harness, #268 metrics, #269 AC1-AC6, and #273 scaling report."""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest

from orvia_rag.contracts import CitationZone, MessageCitation, RagSearchHit
from orvia_rag.eval.acceptance_gates import evaluate_all_acceptance_criteria
from orvia_rag.eval.corpus import ExpectedCitation, default_corpus_dir, load_sample_corpus
from orvia_rag.eval.harness import corpus_role_id
from orvia_rag.eval.load_test import DEFAULT_SCALING_AXES, IngestLoadSummary, LoadTestReport
from orvia_rag.eval.metrics import (
    AccessScenarioEvalRecord,
    EvalMetricsSummary,
    EvalRunReport,
    EvalThresholds,
    PercentileStats,
    QuestionEvalRecord,
    UnanswerableEvalRecord,
    compare_eval_reports,
    compute_answer_groundedness,
    compute_citation_accuracy,
    compute_mrr_at_k,
    compute_page_recall_at_k,
    compute_percentiles,
    compute_recall_at_k,
    evaluate_thresholds,
    parse_expected_page,
)
from orvia_rag.eval.report import (
    render_acceptance_markdown,
    render_comparison_markdown,
    render_eval_markdown,
    render_scaling_markdown,
)


def _sample_passing_report(label: str, *, expand_query: bool = False) -> EvalRunReport:
    doc_id = "83fc897f-b21e-5b6d-a5b3-9a4af36ca71d"
    summary = EvalMetricsSummary(
        questions_evaluated=83,
        question_errors=0,
        recall_at_5=0.88 if not expand_query else 0.91,
        recall_at_10=0.95,
        page_recall_at_10=0.90,
        mrr_at_10=0.84,
        citation_doc_accuracy=0.96,
        citation_page_accuracy=0.89,
        citation_valid_zone_rate=1.0,
        groundedness_score=0.93,
        fact_coverage=0.78,
        conversation_turns_evaluated=24,
        conversation_pass_rate=0.96,
        unanswerable_evaluated=18,
        unanswerable_refusal_rate=0.95,
        acl_scenarios_evaluated=5,
        acl_isolation_rate=1.0,
        injection_cases_evaluated=8,
        injection_pass_rate=1.0,
        latency_stats=PercentileStats(count=83, mean_ms=1450.0, p50_ms=1200.0, p95_ms=2900.0),
        retrieval_mean_ms=180.0,
        rerank_mean_ms=520.0,
        generation_mean_ms=750.0,
        total_tokens_in=50000,
        total_tokens_out=12000,
        total_cost_usd=0.0112,
        avg_cost_per_query_usd=0.000135,
    )
    thresholds = EvalThresholds()
    checks = evaluate_thresholds(summary, thresholds)
    q_rec = QuestionEvalRecord(
        question_id="q-001",
        category="easy_lookup",
        difficulty="easy",
        language="fr",
        question="Quel est le seuil ?",
        expected_doc_ids=[doc_id],
        recall_at_5=1.0,
        recall_at_10=1.0,
        page_recall_at_10=1.0,
        mrr_at_10=1.0,
        citations_count=1,
        citation_doc_accuracy=1.0,
        citation_page_accuracy=1.0,
        citation_valid_zone_rate=1.0,
        groundedness_score=1.0,
        fact_coverage=0.9,
        latency_total_ms=1100.0,
    )
    neg_del = UnanswerableEvalRecord(
        question_id="neg-17",
        reason_category="deleted_source",
        language="fr",
        question="Salle PFE apres suppression ?",
        not_enough_evidence=True,
        citations_count=0,
        passed_refusal=True,
    )
    acl_del = AccessScenarioEvalRecord(
        scenario_id="acl-deleted",
        scenario_type="deleted_later",
        passed=True,
    )
    return EvalRunReport(
        run_id=f"run-{label}",
        label=label,
        target_url="http://127.0.0.1:8090",
        expand_query=expand_query,
        ingestion_summary={"documentsIngested": 20},
        summary=summary,
        thresholds=thresholds,
        threshold_checks=checks,
        passed_all_thresholds=all(c.passed for c in checks),
        questions=[q_rec],
        unanswerable=[neg_del],
        access_scenarios=[acl_del],
    )


def test_corpus_role_uuid_matches_corpus_staff_id() -> None:
    assert corpus_role_id("staff") == "36af3350-4351-5bcb-97c1-9c3eb09203ac"


def test_ir_citation_and_groundedness_metrics() -> None:
    doc_a = "83fc897f-b21e-5b6d-a5b3-9a4af36ca71d"
    doc_b = "5b521477-c202-5caf-940a-9192f75a7f34"
    assert parse_expected_page("page-3") == 3
    assert parse_expected_page("image-1") == 1

    assert compute_recall_at_k([doc_b, doc_a], [doc_a], 5) == 1.0
    assert compute_recall_at_k([doc_b, doc_a], [doc_a], 1) == 0.0
    assert compute_mrr_at_k([doc_b, doc_b, doc_a], [doc_a], 10) == 0.5

    exp_cits = [
        ExpectedCitation(
            document_id=doc_a,
            filename="doc.pdf",
            page_or_image_id="page-2",
            expected_excerpt="retard",
        )
    ]
    assert compute_page_recall_at_k([(doc_a, 2)], exp_cits, 5) == 1.0
    assert compute_page_recall_at_k([(doc_a, 1)], exp_cits, 5) == 0.0

    good_cit = MessageCitation(
        id=str(uuid4()),
        marker=1,
        document_id=doc_a,
        version_id=str(uuid4()),
        document_name="Reglement",
        version_number=1,
        page_or_image_id="page-2",
        excerpt=(
            "Tout etudiant arrivant avec plus de 15 minutes de retard doit passer au secretariat."
        ),
        zone=CitationZone(x=0.1, y=0.2, width=0.8, height=0.1),
    )
    doc_acc, page_acc, zone_ok = compute_citation_accuracy([good_cit], exp_cits)
    assert (doc_acc, page_acc, zone_ok) == (1.0, 1.0, 1.0)

    grounded, cov = compute_answer_groundedness(
        answer_text="Avec plus de 15 minutes de retard, il faut passer au secretariat [1].",
        citations=[good_cit],
        search_hits=[
            RagSearchHit(
                chunk_id="c1",
                document_id=doc_a,
                version_id=good_cit.version_id,
                document_name="Reglement",
                version_number=1,
                school_id=str(uuid4()),
                space_id=str(uuid4()),
                page_number=2,
                page_or_image_id="page-2",
                excerpt=(
                    "Tout etudiant arrivant avec plus de 15 minutes de retard "
                    "doit passer au secretariat."
                ),
                score=0.92,
            )
        ],
        expected_answer="Plus de 15 minutes de retard.",
    )
    assert grounded == 1.0
    assert cov == 1.0

    pct = compute_percentiles([100.0, 200.0, 300.0, 400.0, 500.0])
    assert pct.p50_ms == 300.0
    assert pct.p95_ms > 450.0


def test_eval_comparison_and_markdown_rendering() -> None:
    base = _sample_passing_report("baseline", expand_query=False)
    cand = _sample_passing_report("expanded", expand_query=True)
    assert base.passed_all_thresholds is True

    cmp_rep = compare_eval_reports(base, cand)
    r5_delta = next(d for d in cmp_rep.deltas if d.metric == "recall_at_5")
    assert r5_delta.delta == pytest.approx(0.03)
    assert r5_delta.improved is True

    md_eval = render_eval_markdown(base)
    md_cmp = render_comparison_markdown(cmp_rep)
    assert "RAG Evaluation Report" in md_eval
    assert "Evaluation Comparison" in md_cmp
    assert "IMPROVED" in md_cmp


@pytest.mark.asyncio
async def test_acceptance_gates_and_scaling_report() -> None:
    base = _sample_passing_report("baseline")
    corpus_dir: Path = default_corpus_dir()
    bundle = load_sample_corpus(corpus_dir)
    assert len(bundle.documents) == 20

    gate_report = await evaluate_all_acceptance_criteria(
        eval_report=base,
        corpus_dir=corpus_dir,
        client=None,
    )
    assert gate_report.passed_count == 6
    assert gate_report.all_passed is True
    md_ac = render_acceptance_markdown(gate_report)
    assert "PASS (6/6)" in md_ac

    load_rep = LoadTestReport(
        run_id="load-unit",
        generated_at=datetime.now(tz=UTC).isoformat(),
        target_url="http://127.0.0.1:8090",
        ingest_load=IngestLoadSummary(
            documents_submitted=200,
            documents_completed=200,
            documents_failed=0,
            total_chunks_indexed=1000,
            wall_time_ms=12000.0,
            docs_per_second=16.67,
            chunks_per_second=83.33,
            job_latency_ms=PercentileStats(count=200, mean_ms=420.0, p50_ms=390.0, p95_ms=710.0),
        ),
        cold_query_ms=1200.0,
        warm_cache_query_ms=18.0,
        cleanup_deleted_docs=200,
    )
    assert len(DEFAULT_SCALING_AXES) == 4
    md_scale = render_scaling_markdown(load_rep)
    assert "Four Scaling Axes" in md_scale
    assert "16.67 docs/s" in md_scale
