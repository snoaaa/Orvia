# ADR: Optional Claim-Level Groundedness Checker (`#270`, `§4.5`)

- **Status**: Implemented & Configurable (`#270`) — Disabled by default (`RAG_GROUNDEDNESS_CHECK_ENABLED=false`)
- **Primary Code**: [`query_pipeline/post_processor/groundedness.py`](../../rag/src/orvia_rag/query_pipeline/post_processor/groundedness.py), [`query_pipeline/post_processor/verifier.py`](../../rag/src/orvia_rag/query_pipeline/post_processor/verifier.py), [`core/config.py`](../../rag/src/orvia_rag/core/config.py)
- **Tests**: [`rag/tests/test_groundedness_checker.py`](../../rag/tests/test_groundedness_checker.py)

---

## Context & Problem

Even when retrieval and citation markers point to real pages (`#255`, `#256`), answers can occasionally paraphrase numbers or claims slightly beyond the cited passages, or suffer false negatives under purely lexical overlap checks on cross-language (`FR -> EN`) answers.

## Design Implemented

`GroundednessVerifierService` evaluates sentence/claim support against the assembled cited passages after initial citation verification, controlled via typed `RagSettings` (and forwarded cleanly through [`compose.yaml`](../../compose.yaml)):

- **`RAG_GROUNDEDNESS_CHECK_ENABLED`** (`false` default): toggles the post-generation verification pass without code changes.
- **`RAG_GROUNDEDNESS_CHECK_MODE`** (`hybrid` default; also `llm`, `heuristic`):
  - `heuristic`: fast local token/code/number overlap check against cited passages.
  - `llm`: structured JSON claim check via `ModelRouter.generation` / `query_rewriter`.
  - `hybrid`: runs fast local lexical scoring first and invokes LLM claim verification only when local overlap falls below threshold (e.g., cross-language translations).
- **`RAG_GROUNDEDNESS_CHECK_TIMEOUT_SECONDS`** (`8.0` in Compose, `4.0` Pydantic default): strict fail-open timeout guard so upstream stalls never break answers.
- **`RAG_GROUNDEDNESS_MIN_SUPPORTED_RATIO`** (`0.85`): minimum supported claim ratio required to pass without remediation.
- **`RAG_GROUNDEDNESS_ON_FAILURE`** (`regenerate` default; also `soften`): either triggers one bounded strict regeneration or strips/softens unsupported claims while preserving insufficient-evidence caveats.

## Decision

1. **Keep `RAG_GROUNDEDNESS_CHECK_ENABLED=false` as the default** for production launch because:
   - Live Phase G evaluation (`tuned-final`, `1797288452-40a358`) already achieves `groundedness_score=0.8855` (`>= 0.85` gate), `citation_valid_zone_rate=1.0`, and `unanswerable_refusal_rate=1.0` with zero extra LLM round-trips and `latency_p95_ms=6095.23 ms`.
   - Avoiding mandatory extra LLM calls protects both p95 latency margins and token cost (`$0.000117`/query).
2. **Retain `#270` ready for immediate runtime opt-in** (`RAG_GROUNDEDNESS_CHECK_ENABLED=true`, `RAG_GROUNDEDNESS_CHECK_MODE=hybrid`) for tenants/environments prioritizing strict cross-language claim auditing over tail latency. *(Note: Unit tests in `test_groundedness_checker.py` pass inside the 257-test `pytest` suite; a live VPS `hybrid` A/B run after updating `compose.yaml` env forwarding was stopped mid-run at user request to keep release timing short.)*
