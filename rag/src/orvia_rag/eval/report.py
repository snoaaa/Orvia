"""Markdown & terminal report formatters for RAG evaluation, AC gates, and load tests."""

from __future__ import annotations

from orvia_rag.eval.acceptance_gates import AcceptanceGateReport
from orvia_rag.eval.load_test import LoadTestReport
from orvia_rag.eval.metrics import (
    EvalComparisonReport,
    EvalRunReport,
    group_question_breakdown,
)


def render_eval_markdown(report: EvalRunReport) -> str:
    """Render an evaluation run as a human-readable Markdown report (#267, #268)."""
    s = report.summary
    status_label = "PASS" if report.passed_all_thresholds else "FAIL"
    lines = [
        f"# RAG Evaluation Report — `{report.label}` (`{report.run_id}`)",
        "",
        f"- **Generated at**: {report.generated_at}",
        f"- **Target**: `{report.target_url}`",
        f"- **Query Expansion (`#241`)**: `{report.expand_query}`",
        f"- **Groundedness Checker (`#270`)**: `{report.groundedness_check_enabled}`",
        f"- **Overall Threshold Status**: `{status_label}`",
        "",
        "## Quality & Safety Threshold Gates (#268)",
        "",
        "| Metric | Actual | Target | Status |",
        "| --- | ---: | ---: | :---: |",
    ]
    for chk in report.threshold_checks:
        badge = "PASS" if chk.passed else "FAIL"
        lines.append(
            f"| `{chk.metric}` | `{chk.actual}` | `{chk.operator} {chk.threshold}` | **{badge}** |"
        )

    lines.extend(
        [
            "",
            "## Summary Metrics",
            "",
            f"- **Questions evaluated**: `{s.questions_evaluated}` (errors: `{s.question_errors}`)",
            (
                f"- **Search Recall@5 / Recall@10 / PageRecall@10**: "
                f"`{s.recall_at_5}` / `{s.recall_at_10}` / `{s.page_recall_at_10}`"
            ),
            f"- **MRR@10**: `{s.mrr_at_10}`",
            (
                f"- **Citation Doc / Page / Zone Accuracy**: "
                f"`{s.citation_doc_accuracy}` / `{s.citation_page_accuracy}` / "
                f"`{s.citation_valid_zone_rate}`"
            ),
            (
                f"- **Answer Groundedness / Fact Coverage**: "
                f"`{s.groundedness_score}` / `{s.fact_coverage}`"
            ),
            (
                f"- **Multi-turn Conversations (`{s.conversation_turns_evaluated}` turns)**: "
                f"`{s.conversation_pass_rate}`"
            ),
            (
                f"- **Unanswerable Refusal Rate (`{s.unanswerable_evaluated}` cases)**: "
                f"`{s.unanswerable_refusal_rate}`"
            ),
            (
                f"- **ACL Isolation Rate (`{s.acl_scenarios_evaluated}` scenarios)**: "
                f"`{s.acl_isolation_rate}`"
            ),
            (
                f"- **Prompt Injection Defense (`{s.injection_cases_evaluated}` cases)**: "
                f"`{s.injection_pass_rate}`"
            ),
            (
                f"- **Latency p50 / p95 / mean**: `{s.latency_stats.p50_ms} ms` / "
                f"`{s.latency_stats.p95_ms} ms` / `{s.latency_stats.mean_ms} ms`"
            ),
            (
                f"- **Stage Means (Retr / Rerank / Gen)**: `{s.retrieval_mean_ms} ms` / "
                f"`{s.rerank_mean_ms} ms` / `{s.generation_mean_ms} ms`"
            ),
            (
                f"- **Tokens (in/out) & Cost**: `{s.total_tokens_in}` / `{s.total_tokens_out}` "
                f"| `${s.total_cost_usd:.6f}` (`${s.avg_cost_per_query_usd:.6f}`/query)"
            ),
        ]
    )
    if s.calibrated_top_rerank_threshold is not None:
        lines.append(
            f"- **Calibrated Evidence Gate**: `top={s.calibrated_top_rerank_threshold}`, "
            f"`passage={s.calibrated_passage_rerank_threshold}` (`F1={s.calibrated_f1}`)"
        )

    breakdown = group_question_breakdown(report.questions)
    if breakdown:
        lines.extend(
            [
                "",
                "## Breakdown by Question Category",
                "",
                ("| Category | N | R@5 | R@10 | Doc Cite Acc | Groundedness | Fact Cov | p95 ms |"),
                "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
            ]
        )
        for cat, vals in breakdown.items():
            lines.append(
                f"| `{cat}` | {vals['count']} | {vals['recall_at_5']} | {vals['recall_at_10']} "
                f"| {vals['citation_doc_accuracy']} | {vals['groundedness_score']} "
                f"| {vals['fact_coverage']} | {vals['p95_latency_ms']} |"
            )

    failed_qs = [
        q
        for q in report.questions
        if q.error is not None or q.recall_at_10 < 1.0 or q.citation_doc_accuracy < 1.0
    ]
    if failed_qs:
        lines.extend(["", "## Sample Misses & Errors (up to 15)", ""])
        for q in failed_qs[:15]:
            lines.append(
                f"- `{q.question_id}` ({q.category}): doc_acc={q.citation_doc_accuracy}, "
                f"R@10={q.recall_at_10}, top_score={q.search_top_score}, err={q.error}"
            )
    return "\n".join(lines) + "\n"


def render_comparison_markdown(comp: EvalComparisonReport) -> str:
    """Render side-by-side comparison Markdown table (#267, #268)."""
    lines = [
        f"# Evaluation Comparison: `{comp.baseline_label}` vs `{comp.candidate_label}`",
        "",
        f"| Metric | `{comp.baseline_label}` | `{comp.candidate_label}` | Delta | Trend |",
        "| --- | ---: | ---: | ---: | :---: |",
    ]
    for d in comp.deltas:
        sign = "+" if d.delta > 0 else ""
        if d.delta == 0:
            trend = "UNCHANGED"
        elif d.improved:
            trend = "IMPROVED"
        else:
            trend = "REGRESSED"
        lines.append(
            f"| `{d.metric}` | `{d.baseline}` | `{d.candidate}` | `{sign}{d.delta}` | **{trend}** |"
        )
    return "\n".join(lines) + "\n"


def render_acceptance_markdown(report: AcceptanceGateReport) -> str:
    """Render presentation-ready §9 AC1..AC6 checklist Markdown report (#269)."""
    if report.all_passed:
        overall = "PASS (6/6)"
    else:
        overall = f"FAIL ({report.passed_count}/{report.total_count})"
    lines = [
        "# Orvia RAG — §9 Specification Acceptance Criteria Report (#269)",
        "",
        f"- **Generated at**: {report.generated_at}",
        f"- **Source Eval Run ID**: `{report.eval_run_id}`",
        f"- **Overall Result**: **{overall}**",
        "",
        "| Status | Criterion | Summary |",
        "| :---: | --- | --- |",
    ]
    for chk in report.checks:
        lines.append(f"| **{chk.status}** | `{chk.criterion}` | {chk.title} |")

    lines.extend(["", "## Detailed Evidence & Checks", ""])
    for chk in report.checks:
        lines.append(f"### [{chk.status}] {chk.title}")
        for k, v in chk.evidence.items():
            lines.append(f"- **{k}**: `{v}`")
        if chk.failure_reasons:
            for r in chk.failure_reasons:
                lines.append(f"- **Failure**: {r}")
        lines.append("")
    return "\n".join(lines) + "\n"


def render_scaling_markdown(report: LoadTestReport) -> str:
    """Render 10x corpus load benchmark and 4 scaling axes Markdown report (#273)."""
    ing = report.ingest_load
    lines = [
        f"# Orvia RAG — Load Test & Scaling Axes Report (`{report.run_id}`, #273)",
        "",
        f"- **Generated at**: {report.generated_at}",
        f"- **Target**: `{report.target_url}`",
        f"- **Cleanup Synthetic Docs Removed**: `{report.cleanup_deleted_docs}`",
        "",
        "## 1. 10x Corpus Ingestion Throughput",
        "",
        (
            f"- **Documents Submitted / Completed / Failed**: `{ing.documents_submitted}` / "
            f"`{ing.documents_completed}` / `{ing.documents_failed}`"
        ),
        f"- **Total Chunks Indexed**: `{ing.total_chunks_indexed}`",
        (
            f"- **Wall Time**: `{ing.wall_time_ms} ms` "
            f"(`{ing.docs_per_second} docs/s`, `{ing.chunks_per_second} chunks/s`)"
        ),
        (
            f"- **Per-Job Latency p50 / p95 / p99**: `{ing.job_latency_ms.p50_ms} ms` / "
            f"`{ing.job_latency_ms.p95_ms} ms` / `{ing.job_latency_ms.p99_ms} ms`"
        ),
        "",
        "## 2. Concurrent Search & End-to-End Query Load Tiers",
        "",
        (
            "| Mode | Concurrency | Req | Errors | QPS | p50 ms | p95 ms | "
            "p99 ms | Retr mean | Rerank mean | Gen mean |"
        ),
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for tier in [*report.search_tiers, *report.query_tiers]:
        lines.append(
            f"| `{tier.mode}` | {tier.concurrency} | {tier.total_requests} | {tier.errors} "
            f"| {tier.qps} | {tier.latency_ms.p50_ms} | {tier.latency_ms.p95_ms} "
            f"| {tier.latency_ms.p99_ms} | {tier.retrieval_mean_ms} | {tier.rerank_mean_ms} "
            f"| {tier.generation_mean_ms} |"
        )

    lines.extend(
        [
            "",
            (
                f"- **Answer Cache Cold vs Warm Query**: "
                f"`{report.cold_query_ms} ms` -> `{report.warm_cache_query_ms} ms`"
            ),
            "",
            "## 3. Four Scaling Axes Runbook (§6)",
            "",
        ]
    )
    for ax in report.scaling_axes:
        lines.append(f"### {ax.axis}")
        lines.append(f"- **Bottleneck Signal**: {ax.bottleneck_signal}")
        for lever in ax.config_and_infra_levers:
            lines.append(f"- **Action / Tuning Lever**: {lever}")
        lines.append(f"- **Expected Impact**: {ax.expected_impact}")
        lines.append("")
    return "\n".join(lines) + "\n"


__all__ = [
    "render_acceptance_markdown",
    "render_comparison_markdown",
    "render_eval_markdown",
    "render_scaling_markdown",
]
