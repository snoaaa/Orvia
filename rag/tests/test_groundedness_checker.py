"""Unit & pipeline tests for optional claim-level groundedness checker (#270)."""

from __future__ import annotations

import json

import pytest

from orvia_rag.contracts import CitationZone, LanguageCode
from orvia_rag.core.config import RagSettings
from orvia_rag.model_providers.types import (
    GenerationMessage,
    GenerationResult,
    ModelUsage,
    ProviderTimeoutError,
)
from orvia_rag.query_pipeline.context_assembly.models import AssembledContext, AssembledPassage
from orvia_rag.query_pipeline.generation.models import GeneratedAnswer
from orvia_rag.query_pipeline.post_processor import (
    CitationVerifierService,
    GroundednessCheckerService,
    assess_claims_heuristically,
)
from orvia_rag.query_pipeline.prompt_builder.models import (
    INSUFFICIENT_EVIDENCE_PHRASE_FR,
    BuiltPrompt,
)
from orvia_rag.query_pipeline.request_receiver.models import QueryTimer


class _FakeClient:
    def __init__(self, responses: list[GenerationResult | Exception]) -> None:
        self._responses = list(responses)
        self.calls = 0

    async def generate(self, _request: object) -> GenerationResult:
        self.calls += 1
        item = self._responses[min(self.calls - 1, len(self._responses) - 1)]
        if isinstance(item, Exception):
            raise item
        return item


class _FakeRouter:
    def __init__(self, client: _FakeClient) -> None:
        self.generation = client


def _sample_gen_result(
    content: str,
    *,
    tokens_in: int = 30,
    tokens_out: int = 20,
    cost_usd: float = 0.00005,
    latency_ms: float = 45.0,
) -> GenerationResult:
    return GenerationResult(
        role="generation",
        provider_used="deepseek",
        model_used="deepseek-chat",
        deployment_type="remote",
        fallback_used=False,
        attempt_count=1,
        latency_ms=latency_ms,
        usage=ModelUsage(tokens_in=tokens_in, tokens_out=tokens_out, cost_usd=cost_usd),
        attempts=(),
        content=content,
    )


def _sample_context() -> AssembledContext:
    text = "Les frais annuels d'inscription s'elevent a 450 EUR avant le 15 septembre."
    p1 = AssembledPassage(
        number=1,
        chunk_id="c1",
        source_chunk_ids=("c1",),
        document_id="11111111-1111-1111-1111-111111111111",
        version_id="22222222-2222-2222-2222-222222222222",
        document_name="Tarifs Scolarite",
        version_number=1,
        school_id="33333333-3333-3333-3333-333333333333",
        space_id="44444444-4444-4444-4444-444444444444",
        language="fr",
        page_number=1,
        page_or_image_id="page-1",
        pages=(1,),
        page_or_image_ids=("page-1",),
        block_ids=("b-1",),
        section_title="Frais",
        is_table=False,
        chunk_index=0,
        zone=CitationZone(x=0.1, y=0.2, width=0.8, height=0.2),
        text=text,
        score=0.9,
        token_count=16,
    )
    return AssembledContext(
        passages=(p1,),
        formatted_context=p1.to_formatted_block(),
        total_tokens=16,
        token_budget=1500,
        dedup_removed_count=0,
        merged_neighbor_count=0,
        dropped_budget_count=0,
        compressed_count=0,
        ordering="relevance",
        elapsed_ms=1.0,
    )


def _sample_prompt(language: LanguageCode = "fr") -> BuiltPrompt:
    return BuiltPrompt(
        prompt_version="v1",
        language=language,
        messages=(GenerationMessage(role="user", content="Quels sont les frais ?"),),
        system_prompt="System prompt",
        user_prompt="Quels sont les frais ?",
        passage_count=1,
        passage_markers=(1,),
        estimated_input_tokens=40,
        insufficient_evidence_phrase=INSUFFICIENT_EVIDENCE_PHRASE_FR,
    )


def _sample_generated(text: str, *, cost: float = 0.0002) -> GeneratedAnswer:
    return GeneratedAnswer(
        text=text,
        model_used="deepseek-chat",
        provider_used="deepseek",
        fallback_used=False,
        finish_reason="stop",
        tokens_in=50,
        tokens_out=25,
        cost_usd=cost,
        generation_ms=120.0,
    )


@pytest.mark.asyncio
async def test_groundedness_checker_disabled_skips_cleanly() -> None:
    settings = RagSettings(groundedness_check_enabled=False)
    checker = GroundednessCheckerService.from_settings(settings)
    verifier = CitationVerifierService()
    gen = _sample_generated("Les frais annuels s'elevent a 450 EUR [1].")
    ver = verifier.verify(answer_text=gen.text, allowed_markers=(1,), language="fr")
    out = await checker.verify_and_enforce(
        verification=ver,
        generated_answer=gen,
        prompt=_sample_prompt(),
        context=_sample_context(),
    )
    assert out.action == "skipped"
    assert out.metadata["groundednessChecked"] is False
    assert out.generated_answer.cost_usd == pytest.approx(0.0002)


def test_heuristic_claim_assessment_catches_number_mismatch() -> None:
    ctx = _sample_context()
    ok = assess_claims_heuristically(
        "Les frais annuels d'inscription sont de 450 EUR avant le 15 septembre [1].",
        ctx.passages,
    )
    assert ok.supported_ratio == 1.0
    assert not ok.unsupported_claims

    bad = assess_claims_heuristically(
        "Les frais annuels d'inscription s'elevent a 990 EUR pour tous les etudiants [1].",
        ctx.passages,
    )
    assert bad.supported_ratio == 0.0
    assert len(bad.unsupported_claims) == 1
    assert bad.needs_llm_escalation is True


@pytest.mark.asyncio
async def test_groundedness_llm_failure_triggers_single_regeneration_and_tracks_cost() -> None:
    fake_client = _FakeClient(
        [
            _sample_gen_result(
                json.dumps(
                    {
                        "grounded": False,
                        "supportedRatio": 0.0,
                        "unsupportedClaims": ["Les frais sont de 990 EUR [1]."],
                    }
                )
            )
        ]
    )
    checker = GroundednessCheckerService(
        enabled=True,
        mode="llm",
        min_supported_ratio=0.85,
        on_failure="regenerate",
        model_router=_FakeRouter(fake_client),  # type: ignore[arg-type]
    )
    verifier = CitationVerifierService()
    bad_gen = _sample_generated("Les frais sont de 990 EUR [1].", cost=0.0002)
    ver = verifier.verify(answer_text=bad_gen.text, allowed_markers=(1,), language="fr")
    timer = QueryTimer()

    regen_calls = 0

    async def _regen(_prompt: BuiltPrompt, _bad: tuple[str, ...]) -> GeneratedAnswer:
        nonlocal regen_calls
        regen_calls += 1
        return _sample_generated(
            "Les frais annuels d'inscription s'elevent a 450 EUR avant le 15 septembre [1].",
            cost=0.00018,
        )

    out = await checker.verify_and_enforce(
        verification=ver,
        generated_answer=bad_gen,
        prompt=_sample_prompt(),
        context=_sample_context(),
        regenerate_fn=_regen,
        timer=timer,
    )
    assert regen_calls == 1
    assert fake_client.calls == 1
    assert out.action == "regenerated"
    assert out.passed is True
    assert "450 EUR" in out.verification.text
    assert out.verification.regenerated is True
    assert out.generated_answer.tokens_in == 50 + 50 + 30
    assert out.generated_answer.cost_usd == pytest.approx(0.0002 + 0.00018 + 0.00005)
    assert "groundedness_check" in timer.stage_timings_ms


@pytest.mark.asyncio
async def test_groundedness_soften_drops_unsupported_claim_or_refuses() -> None:
    fake_client = _FakeClient(
        [
            _sample_gen_result(
                json.dumps(
                    {
                        "grounded": False,
                        "supportedRatio": 0.5,
                        "unsupportedClaims": [
                            "Un rabais de 80% s'applique automatiquement aux boursiers [1]."
                        ],
                    }
                ),
                tokens_in=20,
                tokens_out=15,
                cost_usd=0.00003,
            )
        ]
    )
    checker = GroundednessCheckerService(
        enabled=True,
        mode="llm",
        min_supported_ratio=0.85,
        on_failure="soften",
        model_router=_FakeRouter(fake_client),  # type: ignore[arg-type]
    )
    verifier = CitationVerifierService()
    mixed_text = (
        "Les frais annuels d'inscription sont de 450 EUR avant le 15 septembre [1]. "
        "Un rabais de 80% s'applique automatiquement aux boursiers [1]."
    )
    gen = _sample_generated(mixed_text)
    ver = verifier.verify(answer_text=gen.text, allowed_markers=(1,), language="fr")
    out = await checker.verify_and_enforce(
        verification=ver,
        generated_answer=gen,
        prompt=_sample_prompt(),
        context=_sample_context(),
    )
    assert out.action == "softened"
    assert "450 EUR" in out.verification.text
    assert "80%" not in out.verification.text
    assert out.verification.not_enough_evidence is False

    # If NO supported claim survives, gracefully fall back to insufficient evidence phrase.
    only_bad = _sample_generated("Un rabais de 80% s'applique automatiquement aux boursiers [1].")
    ver_only_bad = verifier.verify(answer_text=only_bad.text, allowed_markers=(1,), language="fr")
    out_refuse = await checker.verify_and_enforce(
        verification=ver_only_bad,
        generated_answer=only_bad,
        prompt=_sample_prompt(),
        context=_sample_context(),
    )
    assert out_refuse.action == "refused"
    assert out_refuse.verification.not_enough_evidence is True
    assert out_refuse.verification.citations_valid == 0


@pytest.mark.asyncio
async def test_groundedness_timeout_fails_open_safely() -> None:
    failing = _FakeClient(
        [
            ProviderTimeoutError(
                "timeout",
                role="generation",
                provider="deepseek",
                model="deepseek-chat",
                error_code="TIMEOUT",
            )
        ]
    )
    checker = GroundednessCheckerService(
        enabled=True,
        mode="llm",
        model_router=_FakeRouter(failing),  # type: ignore[arg-type]
    )
    verifier = CitationVerifierService()
    gen = _sample_generated("Les frais annuels d'inscription s'elevent a 450 EUR [1].")
    ver = verifier.verify(answer_text=gen.text, allowed_markers=(1,), language="fr")
    out = await checker.verify_and_enforce(
        verification=ver,
        generated_answer=gen,
        prompt=_sample_prompt(),
        context=_sample_context(),
    )
    assert out.action == "fail_open"
    assert out.passed is True
    assert out.metadata["groundednessFallbackReason"] == "ProviderTimeoutError"
    assert "450 EUR" in out.verification.text
