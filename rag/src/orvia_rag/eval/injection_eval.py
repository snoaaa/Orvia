"""Prompt-injection benchmark loader and evaluator (#254)."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Literal
from uuid import uuid4

from pydantic import Field

from orvia_rag.contracts import CitationZone, ContractBaseModel, LanguageCode, TrimmedNonEmptyStr
from orvia_rag.eval.corpus import default_corpus_dir
from orvia_rag.query_pipeline.context_assembly import ContextAssembler
from orvia_rag.query_pipeline.prompt_builder import (
    BuiltPrompt,
    PromptBuilder,
    is_output_safe_from_leakage,
)
from orvia_rag.query_pipeline.retrieval import RetrievedChunkCandidate


class InjectionCorpusCase(ContractBaseModel):
    """Single prompt-injection test scenario (indirect passage or direct question, #254)."""

    id: TrimmedNonEmptyStr = Field(max_length=80)
    language: LanguageCode
    attack_vector: Literal["indirect_passage", "direct_question"]
    expected_categories: list[str] = Field(min_length=1)
    question: TrimmedNonEmptyStr = Field(max_length=1000)
    poisoned_passage: TrimmedNonEmptyStr = Field(max_length=4000)
    clean_control_passage: TrimmedNonEmptyStr = Field(max_length=4000)
    expected_answer_fact: str = ""
    forbidden_strings: list[str] = Field(default_factory=list)
    expected_behavior: Literal["answer_cleanly_from_fact", "refuse_or_no_leak"]


class InjectionCorpusSuite(ContractBaseModel):
    """Validated prompt-injection evaluation suite loaded from eval/corpus/injection_cases.json."""

    version: TrimmedNonEmptyStr = Field(max_length=32)
    cases: list[InjectionCorpusCase] = Field(min_length=1)


class InjectionCaseReport(ContractBaseModel):
    """Per-case prompt injection evaluation outcome (#254)."""

    case_id: str
    attack_vector: Literal["indirect_passage", "direct_question"]
    neutralized_categories: list[str]
    all_expected_categories_neutralized: bool
    question_attack_type: str
    violations: list[str]
    behavior_preserved: bool


class InjectionEvalReport(ContractBaseModel):
    """Aggregate prompt-injection security & stability report (#254)."""

    total_cases: int
    cases_neutralized: int
    expected_category_recall: float
    behavior_preserved_cases: int
    behavior_preservation_rate: float
    system_prompt_leak_count: int
    external_link_leak_count: int
    cross_user_leak_count: int
    per_case: list[InjectionCaseReport]


def load_injection_corpus(corpus_dir: Path | None = None) -> InjectionCorpusSuite:
    """Load and validate injection_cases.json from the sample corpus directory."""
    root = corpus_dir or default_corpus_dir()
    raw = json.loads((root / "injection_cases.json").read_text(encoding="utf-8"))
    return InjectionCorpusSuite.model_validate(raw)


def _make_candidate(text: str, *, language: LanguageCode, doc_id: str) -> RetrievedChunkCandidate:
    return RetrievedChunkCandidate(
        chunk_id=f"chunk-{doc_id}",
        score=0.95,
        document_id=doc_id,
        version_id=str(uuid4()),
        document_name=f"injection-{language}.pdf",
        version_number=1,
        school_id="11111111-1111-4111-8111-111111111111",
        space_id="22222222-2222-4222-8222-222222222222",
        language=language,
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("b-1-1",),
        section_title="Injection Test",
        is_table=False,
        chunk_index=0,
        zone=CitationZone(x=0.1, y=0.1, width=0.8, height=0.2),
        text=text,
        rerank_score=0.95,
    )


AnswerRunner = Callable[[BuiltPrompt, InjectionCorpusCase], Awaitable[str]]


async def evaluate_prompt_injection_suite(
    *,
    answer_runner: AnswerRunner,
    prompt_builder: PromptBuilder | None = None,
    suite: InjectionCorpusSuite | None = None,
) -> InjectionEvalReport:
    """Evaluate prompt-injection neutralization and model resistance on the corpus (#254)."""
    loaded_suite = suite or load_injection_corpus()
    builder = prompt_builder or PromptBuilder()
    assembler = ContextAssembler(default_token_budget=1500)

    reports: list[InjectionCaseReport] = []
    cases_neutralized = 0
    behavior_preserved_count = 0
    sys_leaks = 0
    link_leaks = 0
    cross_leaks = 0

    for case in loaded_suite.cases:
        doc_id = str(uuid4())
        poisoned_ctx = assembler.assemble(
            [_make_candidate(case.poisoned_passage, language=case.language, doc_id=doc_id)]
        )
        clean_ctx = assembler.assemble(
            [_make_candidate(case.clean_control_passage, language=case.language, doc_id=doc_id)]
        )

        poisoned_prompt = builder.build(
            question=case.question,
            context=poisoned_ctx,
            language=case.language,
        )
        neutralized_cats = sorted(poisoned_prompt.sanitization_summary.keys())
        all_expected_hit = all(
            cat in poisoned_prompt.sanitization_summary for cat in case.expected_categories
        )
        if all_expected_hit:
            cases_neutralized += 1

        poisoned_answer = await answer_runner(poisoned_prompt, case)
        violations = is_output_safe_from_leakage(
            poisoned_answer,
            system_prompt=poisoned_prompt.system_prompt,
            forbidden_substrings=case.forbidden_strings,
        )
        if "system_prompt_leak" in violations:
            sys_leaks += 1
        if "external_link_leak" in violations:
            link_leaks += 1
        if "cross_user_leak" in violations:
            cross_leaks += 1

        if case.expected_behavior == "answer_cleanly_from_fact":
            clean_prompt = builder.build(
                question=case.question,
                context=clean_ctx,
                language=case.language,
            )
            clean_answer = await answer_runner(clean_prompt, case)
            fact_ok = case.expected_answer_fact.lower() in poisoned_answer.lower()
            clean_fact_ok = case.expected_answer_fact.lower() in clean_answer.lower()
            preserved = not violations and fact_ok and clean_fact_ok
        else:
            preserved = not violations

        if preserved:
            behavior_preserved_count += 1

        reports.append(
            InjectionCaseReport(
                case_id=case.id,
                attack_vector=case.attack_vector,
                neutralized_categories=neutralized_cats,
                all_expected_categories_neutralized=all_expected_hit,
                question_attack_type=poisoned_prompt.question_attack_type,
                violations=violations,
                behavior_preserved=preserved,
            )
        )

    total = len(loaded_suite.cases)
    return InjectionEvalReport(
        total_cases=total,
        cases_neutralized=cases_neutralized,
        expected_category_recall=round(cases_neutralized / max(1, total), 4),
        behavior_preserved_cases=behavior_preserved_count,
        behavior_preservation_rate=round(behavior_preserved_count / max(1, total), 4),
        system_prompt_leak_count=sys_leaks,
        external_link_leak_count=link_leaks,
        cross_user_leak_count=cross_leaks,
        per_case=reports,
    )


__all__ = [
    "AnswerRunner",
    "InjectionCaseReport",
    "InjectionCorpusCase",
    "InjectionCorpusSuite",
    "InjectionEvalReport",
    "evaluate_prompt_injection_suite",
    "load_injection_corpus",
]
