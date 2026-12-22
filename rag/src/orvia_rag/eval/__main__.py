"""Single-command CLI for Orvia RAG evaluation, AC checks, comparison, and load testing."""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
from pathlib import Path

from orvia_rag.eval.acceptance_gates import evaluate_all_acceptance_criteria
from orvia_rag.eval.harness import EvalRunOptions, RagEvalClient, run_sample_corpus_eval
from orvia_rag.eval.load_test import run_load_and_scaling_benchmark
from orvia_rag.eval.metrics import EvalRunReport, compare_eval_reports
from orvia_rag.eval.report import (
    render_acceptance_markdown,
    render_comparison_markdown,
    render_eval_markdown,
    render_scaling_markdown,
)
from orvia_rag.eval.s3_uploader import MinioS3Uploader


def _resolve_uploader(args: argparse.Namespace) -> MinioS3Uploader | None:
    if args.storage_mode != "s3":
        return None
    endpoint = args.s3_endpoint or os.environ.get("MINIO_ENDPOINT", "http://127.0.0.1:9000")
    bucket = args.s3_bucket or os.environ.get("MINIO_BUCKET", "orvia-documents")
    access_key = args.s3_access_key or os.environ.get("MINIO_ROOT_USER", "orvia-minio-admin")
    secret_key = args.s3_secret_key or os.environ.get("MINIO_ROOT_PASSWORD", "")
    if not secret_key:
        raise SystemExit(
            "Missing S3 secret key (--s3-secret-key or MINIO_ROOT_PASSWORD env) for s3 mode."
        )
    return MinioS3Uploader(
        endpoint=endpoint,
        bucket=bucket,
        access_key=access_key,
        secret_key=secret_key,
    )


def _add_connection_flags(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--base-url",
        default=os.environ.get("RAG_URL", "http://127.0.0.1:8090"),
        help="Base URL of internal RAG service",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("RAG_SERVICE_TOKEN", ""),
        help="Inbound RAG bearer token",
    )
    parser.add_argument("--storage-mode", choices=["s3", "local"], default="s3")
    parser.add_argument("--local-storage-root", type=Path, default=Path("./api/storage"))
    parser.add_argument("--s3-endpoint", default=None)
    parser.add_argument("--s3-bucket", default=None)
    parser.add_argument("--s3-access-key", default=None)
    parser.add_argument("--s3-secret-key", default=None)


def _write_json_and_md(json_path: Path, payload: str, markdown_text: str) -> Path:
    json_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(payload, encoding="utf-8")
    md_path = json_path.with_suffix(".md")
    md_path.write_text(markdown_text, encoding="utf-8")
    return md_path


async def _cmd_run(args: argparse.Namespace) -> int:
    uploader = _resolve_uploader(args)
    token = args.token or os.environ.get("RAG_SERVICE_TOKEN", "")
    if not token:
        raise SystemExit("Missing service token (--token or RAG_SERVICE_TOKEN env).")

    opts = EvalRunOptions(
        label=args.label,
        base_url=args.base_url,
        service_token=token,
        corpus_dir=args.corpus_dir,
        skip_ingest=args.skip_ingest,
        restore_lifecycle_before_qa=not args.no_restore_lifecycle,
        expand_query=args.expand_query,
        groundedness_check_enabled=args.groundedness_label,
        include_conversations=not args.skip_conversations,
        include_unanswerable=not args.skip_unanswerable,
        include_access_scenarios=not args.skip_acl,
        include_injections=not args.skip_injections,
        max_questions=args.max_questions,
        query_concurrency=args.concurrency,
        storage_mode=args.storage_mode,
        local_storage_root=args.local_storage_root,
        s3_uploader=uploader,
    )
    report = await run_sample_corpus_eval(opts)
    md = render_eval_markdown(report)
    md_path = _write_json_and_md(args.out, report.model_dump_json(indent=2), md)
    print(md)
    print(f"Saved JSON -> {args.out}")
    print(f"Saved Markdown -> {md_path}")
    if args.fail_on_threshold and not report.passed_all_thresholds:
        return 2
    return 0


def _cmd_compare(args: argparse.Namespace) -> int:
    baseline = EvalRunReport.model_validate_json(args.baseline.read_text(encoding="utf-8"))
    candidate = EvalRunReport.model_validate_json(args.candidate.read_text(encoding="utf-8"))
    comp = compare_eval_reports(baseline, candidate)
    md = render_comparison_markdown(comp)
    md_path = _write_json_and_md(args.out, comp.model_dump_json(indent=2), md)
    print(md)
    print(f"Saved comparison JSON -> {args.out}")
    print(f"Saved comparison Markdown -> {md_path}")
    return 0


async def _cmd_acceptance(args: argparse.Namespace) -> int:
    raw_json = await asyncio.to_thread(args.eval_json.read_text, encoding="utf-8")
    eval_report = EvalRunReport.model_validate_json(raw_json)
    token = args.token or os.environ.get("RAG_SERVICE_TOKEN", "")
    if token:
        async with RagEvalClient(base_url=args.base_url, service_token=token) as client:
            gate_report = await evaluate_all_acceptance_criteria(
                eval_report=eval_report,
                corpus_dir=args.corpus_dir,
                client=client,
            )
    else:
        gate_report = await evaluate_all_acceptance_criteria(
            eval_report=eval_report,
            corpus_dir=args.corpus_dir,
            client=None,
        )
    md = render_acceptance_markdown(gate_report)
    md_path = _write_json_and_md(args.out, gate_report.model_dump_json(indent=2), md)
    print(md)
    print(f"Saved AC JSON -> {args.out}")
    print(f"Saved AC Markdown -> {md_path}")
    return 0 if gate_report.all_passed else 3


async def _cmd_load_test(args: argparse.Namespace) -> int:
    uploader = _resolve_uploader(args)
    token = args.token or os.environ.get("RAG_SERVICE_TOKEN", "")
    if not token:
        raise SystemExit("Missing service token (--token or RAG_SERVICE_TOKEN env).")
    search_levels = [int(x) for x in args.search_concurrency.split(",") if x.strip()]
    query_levels = [int(x) for x in args.query_concurrency.split(",") if x.strip()]
    report = await run_load_and_scaling_benchmark(
        base_url=args.base_url,
        service_token=token,
        num_documents=args.docs,
        search_concurrency_levels=search_levels,
        query_concurrency_levels=query_levels,
        requests_per_search_tier=args.search_requests,
        requests_per_query_tier=args.query_requests,
        storage_mode=args.storage_mode,
        local_storage_root=args.local_storage_root,
        s3_uploader=uploader,
        cleanup=not args.no_cleanup,
    )
    md = render_scaling_markdown(report)
    md_path = _write_json_and_md(args.out, report.model_dump_json(indent=2), md)
    print(md)
    print(f"Saved Load Test JSON -> {args.out}")
    print(f"Saved Load Test Markdown -> {md_path}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Orvia RAG evaluation, acceptance & scale CLI")
    sub = parser.add_subparsers(dest="command", required=True)

    p_run = sub.add_parser("run", help="Run sample corpus evaluation harness (#267, #268)")
    _add_connection_flags(p_run)
    p_run.add_argument("--label", default="baseline")
    p_run.add_argument("--corpus-dir", type=Path, default=None)
    p_run.add_argument("--skip-ingest", action="store_true")
    p_run.add_argument("--no-restore-lifecycle", action="store_true")
    p_run.add_argument("--expand-query", action=argparse.BooleanOptionalAction, default=None)
    p_run.add_argument("--groundedness-label", action="store_true")
    p_run.add_argument("--skip-conversations", action="store_true")
    p_run.add_argument("--skip-unanswerable", action="store_true")
    p_run.add_argument("--skip-acl", action="store_true")
    p_run.add_argument("--skip-injections", action="store_true")
    p_run.add_argument("--max-questions", type=int, default=None)
    p_run.add_argument("--concurrency", type=int, default=2)
    p_run.add_argument("--fail-on-threshold", action="store_true")
    p_run.add_argument("--out", type=Path, default=Path("./eval/out/eval_run.json"))

    p_cmp = sub.add_parser("compare", help="Compare two saved evaluation JSON reports")
    p_cmp.add_argument("--baseline", type=Path, required=True)
    p_cmp.add_argument("--candidate", type=Path, required=True)
    p_cmp.add_argument("--out", type=Path, default=Path("./eval/out/comparison.json"))

    p_ac = sub.add_parser("acceptance", help="Check §9 acceptance criteria 1-6 (#269)")
    p_ac.add_argument("--eval-json", type=Path, required=True)
    p_ac.add_argument("--corpus-dir", type=Path, default=None)
    p_ac.add_argument("--base-url", default=os.environ.get("RAG_URL", "http://127.0.0.1:8090"))
    p_ac.add_argument("--token", default=os.environ.get("RAG_SERVICE_TOKEN", ""))
    p_ac.add_argument("--out", type=Path, default=Path("./eval/out/acceptance.json"))

    p_load = sub.add_parser("load-test", help="Run 10x corpus + concurrency load test (#273)")
    _add_connection_flags(p_load)
    p_load.add_argument("--docs", type=int, default=200)
    p_load.add_argument("--search-concurrency", default="1,4,8,12")
    p_load.add_argument("--query-concurrency", default="1,4,8")
    p_load.add_argument("--search-requests", type=int, default=16)
    p_load.add_argument("--query-requests", type=int, default=8)
    p_load.add_argument("--no-cleanup", action="store_true")
    p_load.add_argument("--out", type=Path, default=Path("./eval/out/load_test.json"))
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "run":
        return asyncio.run(_cmd_run(args))
    if args.command == "compare":
        return _cmd_compare(args)
    if args.command == "acceptance":
        return asyncio.run(_cmd_acceptance(args))
    if args.command == "load-test":
        return asyncio.run(_cmd_load_test(args))
    return 1


if __name__ == "__main__":
    sys.exit(main())
