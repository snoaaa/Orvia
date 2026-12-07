"""Tests for configurable FR/EN query expansion, higher original weighting & recall eval (#241)."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

from orvia_rag.contracts import (
    SUPPORTED_CONTRACT_VERSION,
    AccessFilter,
    RagAnswerResponse,
    RagQueryRequest,
)
from orvia_rag.core import RagSettings
from orvia_rag.eval.corpus import load_sample_corpus
from orvia_rag.main import create_app
from orvia_rag.model_providers.base import ProviderEntry
from orvia_rag.model_providers.config import ModelRoleChainConfig, ModelTargetConfig
from orvia_rag.model_providers.embedding.providers import compute_lexical_sparse_weights
from orvia_rag.model_providers.query_rewriter.providers import (
    FakeQueryRewriterProvider,
    FallbackQueryRewriterClient,
)
from orvia_rag.model_providers.types import ProviderTimeoutError
from orvia_rag.query_pipeline.query_preprocessor import (
    QueryExpander,
    blend_weighted_dense_vectors,
    blend_weighted_sparse_vectors,
    extract_rule_expansions,
)
from orvia_rag.query_pipeline.request_receiver import (
    PreparedQueryContext,
    QueryRequestReceiver,
)
from orvia_rag.support.observability import JsonLogFormatter

_TEST_TOKEN = "test-query-expand-token-241"


def _sparse_dot(q_vec: dict[int, float], doc_vec: dict[int, float]) -> float:
    return sum(weight * doc_vec.get(idx, 0.0) for idx, weight in q_vec.items())


def test_settings_enforce_original_weight_strictly_higher_than_expansion() -> None:
    with pytest.raises(ValueError, match="query_expansion_term_weight"):
        RagSettings(
            _env_file=None,
            app_env="test",
            query_expansion_original_weight=0.5,
            query_expansion_term_weight=0.5,
        )

    settings = RagSettings(
        _env_file=None,
        app_env="test",
        query_expansion_enabled=True,
        query_expansion_original_weight=1.0,
        query_expansion_term_weight=0.35,
    )
    assert settings.query_expansion_enabled is True
    assert settings.query_expansion_original_weight > settings.query_expansion_term_weight


@pytest.mark.asyncio
async def test_expansion_config_toggle_and_per_request_override() -> None:
    expander_off = QueryExpander(enabled=False, mode="rules")
    out_off = await expander_off.expand("Quel est le tarif annuel ?", language="fr")
    assert out_off.enabled is False
    assert out_off.was_expanded is False
    assert out_off.expanded_terms == ()
    assert out_off.expanded_query == "Quel est le tarif annuel ?"

    # Per-request override turns expansion ON even when default config is OFF.
    req_on = RagQueryRequest(
        contract_version=SUPPORTED_CONTRACT_VERSION,
        conversation_id=str(uuid4()),
        message_id=str(uuid4()),
        question="Quel est le tarif annuel ?",
        space_ids=[str(uuid4())],
        language="fr",
        access_filter=AccessFilter(
            user_id=str(uuid4()),
            school_ids=[str(uuid4())],
            role_names=["STUDENT"],
            group_ids=[],
        ),
        expand_query=True,
    )
    out_req_on = await expander_off.expand(req_on.question, request=req_on)
    assert out_req_on.enabled is True
    assert out_req_on.was_expanded is True
    assert len(out_req_on.expanded_terms) >= 1
    assert out_req_on.weighted_terms[0].is_original is True
    assert out_req_on.weighted_terms[0].weight > out_req_on.weighted_terms[1].weight

    # Per-request override turns expansion OFF even when global config is ON.
    expander_on = QueryExpander(enabled=True, mode="rules")
    req_off = req_on.model_copy(update={"expand_query": False})
    out_req_off = await expander_on.expand(req_off.question, request=req_off)
    assert out_req_off.enabled is False
    assert out_req_off.was_expanded is False


def test_weighted_sparse_and_dense_blending_keep_original_terms_higher() -> None:
    orig_sparse = compute_lexical_sparse_weights("tarif annuel")
    exp_sparse = compute_lexical_sparse_weights("frais scolarite")
    blended = blend_weighted_sparse_vectors(
        orig_sparse,
        exp_sparse,
        original_weight=1.0,
        expansion_weight=0.35,
    )
    for idx, orig_w in orig_sparse.items():
        assert blended[idx] >= orig_w
    for idx, exp_w in exp_sparse.items():
        if idx not in orig_sparse:
            assert blended[idx] == pytest.approx(round(exp_w * 0.35, 6))

    dense_blended = blend_weighted_dense_vectors(
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        original_weight=1.0,
        expansion_weight=0.35,
    )
    assert dense_blended[0] > dense_blended[1]


@pytest.mark.asyncio
async def test_model_expansion_fallback_and_http_metadata_privacy() -> None:
    target = ModelTargetConfig(
        provider="fake",
        deployment_type="self_hosted",
        model_name="fake-expander",
    )
    failing = FakeQueryRewriterProvider(
        target,
        error_to_raise=ProviderTimeoutError(
            "timeout",
            role="query_rewriter",
            provider="fake",
            model="fake-expander",
            error_code="TIMEOUT",
        ),
    )
    client = FallbackQueryRewriterClient(
        ModelRoleChainConfig(role="query_rewriter", primary=target),
        entries=[ProviderEntry(target=target, provider=failing)],
    )
    hybrid_expander = QueryExpander(enabled=True, mode="hybrid", rewriter_client=client)
    out = await hybrid_expander.expand("What is the tuition fee?", language="en")
    assert out.fallback_used is True
    assert out.was_expanded is True
    assert any("annual fee" in term or "tuition" in term for term in out.expanded_terms)

    # HTTP endpoint integration with expandQuery=true & privacy verification.
    settings = RagSettings(
        _env_file=None,
        app_env="test",
        service_token=SecretStr(_TEST_TOKEN),
        relational_store_url=None,
        vector_store_url=None,
        redis_url=None,
        query_expansion_enabled=False,
    )

    class _EchoRunner:
        async def execute(self, context: PreparedQueryContext) -> RagAnswerResponse:
            now = datetime.now(tz=UTC)
            return RagAnswerResponse(
                contract_version=SUPPORTED_CONTRACT_VERSION,
                request_id=context.request_id,
                id=context.request.message_id,
                conversation_id=context.request.conversation_id,
                role="assistant",
                content="OK.",
                model_used="test-echo",
                parameters={
                    "expandedQuery": (
                        context.expansion_outcome.expanded_query
                        if context.expansion_outcome
                        else context.effective_query
                    )
                },
                status="done",
                not_enough_evidence=True,
                citations=[],
                retrieved_passages=[],
                created_at=now,
                updated_at=now,
            )

    receiver = QueryRequestReceiver(
        settings,
        pipeline_runner=_EchoRunner(),
        query_expander=QueryExpander.from_settings(settings),
    )
    app = create_app(settings=settings, probes=[], query_receiver=receiver)

    exp_logger = logging.getLogger("orvia_rag.query.preprocessor.expand")
    records: list[logging.LogRecord] = []

    class _Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    handler = _Capture()
    exp_logger.addHandler(handler)
    try:
        with TestClient(app) as test_client:
            res = test_client.post(
                "/internal/v1/query",
                json={
                    "contractVersion": SUPPORTED_CONTRACT_VERSION,
                    "conversationId": str(uuid4()),
                    "messageId": str(uuid4()),
                    "question": "Quel est le tarif annuel de scolarité ?",
                    "spaceIds": [str(uuid4())],
                    "language": "fr",
                    "expandQuery": True,
                    "accessFilter": {
                        "userId": str(uuid4()),
                        "schoolIds": [str(uuid4())],
                        "roleNames": ["STUDENT"],
                        "groupIds": [],
                    },
                    "trace": True,
                },
                headers={
                    "Authorization": f"Bearer {_TEST_TOKEN}",
                    "X-Request-Id": "req-expand-241",
                },
            )
    finally:
        exp_logger.removeHandler(handler)

    assert res.status_code == 200
    body = res.json()
    assert body["parameters"]["queryExpanded"] is True
    assert body["parameters"]["expansionOriginalWeight"] == 1.0
    assert body["parameters"]["expansionTermWeight"] == 0.35
    assert body["parameters"]["expandedTerms"]
    assert "query_expand" in body["trace"]["stageTimingsMs"]

    formatter = JsonLogFormatter()
    for rec in records:
        line = formatter.format(rec)
        assert "tarif annuel" not in line
        parsed = json.loads(line)
        assert parsed["request_id"] == "req-expand-241"


def test_lexical_paraphrase_recall_evaluation_on_sample_corpus() -> None:
    """Measure sparse lexical Recall@1 / Recall@5 with and without weighted expansion."""
    bundle = load_sample_corpus()
    pages: list[tuple[str, str, dict[int, float]]] = []
    for doc in bundle.documents:
        for page in doc.pages:
            pages.append(
                (
                    doc.document_id,
                    page.page_or_image_id,
                    compute_lexical_sparse_weights(page.text),
                )
            )

    # Synonym-mismatch paraphrases where user phrasing differs from exact corpus wording.
    paraphrase_cases: list[tuple[str, str, str, str]] = [
        (
            "fr",
            "Quel est le cout de la cantine pour un boursier ?",
            "abddf318-a408-53a5-a0ec-15b758f1a0de",
            "image-1",
        ),
        (
            "fr",
            "Comment faire un recours pour une note ?",
            "a1a60383-020c-57ab-bf20-2c93ac008b92",
            "page-1",
        ),
        (
            "fr",
            "Quels sont les horaires du bus campus ?",
            "995a92a2-6ce5-5ee2-86b6-0567ddc48cec",
            "page-1",
        ),
        (
            "en",
            "What is the annual tuition fee for Cycle A?",
            "5b521477-c202-5caf-940a-9192f75a7f34",
            "page-1",
        ),
        (
            "en",
            "What safety gear is required near the laser enclosure?",
            "68699f9d-9e03-5efa-ac5a-42de41636826",
            "page-1",
        ),
    ]

    baseline_r5 = 0
    expanded_r5 = 0
    for lang, q_text, expected_doc, expected_page in paraphrase_cases:
        orig_w = compute_lexical_sparse_weights(q_text)
        ranked_base = sorted(
            ((_sparse_dot(orig_w, d_vec), d_id, p_id) for d_id, p_id, d_vec in pages),
            key=lambda item: -item[0],
        )
        if any(d_id == expected_doc and p_id == expected_page for _, d_id, p_id in ranked_base[:5]):
            baseline_r5 += 1

        terms = extract_rule_expansions(q_text, language=lang, max_terms=4)  # type: ignore[arg-type]
        exp_w = compute_lexical_sparse_weights(" ".join(terms))
        blended_w = blend_weighted_sparse_vectors(
            orig_w, exp_w, original_weight=1.0, expansion_weight=0.35
        )
        ranked_exp = sorted(
            ((_sparse_dot(blended_w, d_vec), d_id, p_id) for d_id, p_id, d_vec in pages),
            key=lambda item: -item[0],
        )
        if any(d_id == expected_doc and p_id == expected_page for _, d_id, p_id in ranked_exp[:5]):
            expanded_r5 += 1

    assert expanded_r5 >= baseline_r5
