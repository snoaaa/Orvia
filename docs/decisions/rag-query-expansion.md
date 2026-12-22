# ADR & Evaluation Report: Configurable Query Expansion (`#241`, `§4.4`)

- **Status**: Evaluated & Configurable (`#241`) — Implemented in [`query_pipeline/query_preprocessor/expander.py`](../../rag/src/orvia_rag/query_pipeline/query_preprocessor/expander.py)
- **Default Setting**: `RAG_QUERY_EXPANSION_ENABLED=false` (per-request override supported via `RagQueryRequest.expandQuery`)

---

## Design Summary

`QueryExpander` augments the standalone query with French/English domain synonyms (rules mode, accent-folded via `fold_accents()`) and/or `ModelRouter.query_rewriter` expansions (`model` / `hybrid` modes) while enforcing:
- **Per-request & global configurability**: `RagQueryRequest.expandQuery` (`true` / `false` / `null`) overrides `RAG_QUERY_EXPANSION_ENABLED` per request.
- **Strict original-term priority**: `RAG_QUERY_EXPANSION_ORIGINAL_WEIGHT` (`1.0`) must be strictly greater than `RAG_QUERY_EXPANSION_TERM_WEIGHT` (`0.35`); `blend_weighted_sparse_vectors()` and `blend_weighted_dense_vectors()` preserve higher original-query weights.
- **Fail-open resilience**: model expansion timeouts/errors fall back safely to rule-based or unexpanded queries without failing the request.

---

## Empirical Recall Evaluation (`BAAI/bge-m3` + Lexical Sparse on Sample Corpus)

Evaluated on the VPS against the live `BAAI/bge-m3` INT8 sidecar across the `83`-question sample corpus (`CORPUS_83`) and `5` synonym-mismatch paraphrases (`PARAPHRASE_5`: e.g., *"cout de la cantine"*, *"recours pour une note"*, *"bus campus"*, *"annual tuition fee"*, *"safety gear"*):

| Benchmark Set | Retrieval Mode | `Recall@1` (Base -> Expanded) | `Recall@5` (Base -> Expanded) | `MRR@10` (Base -> Expanded) | Verdict |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **`CORPUS_83`** (`83` q) | Lexical Sparse Only | `0.7590` -> `0.7590` | `0.8795` -> `0.8795` | `0.8095` -> **`0.8122`** | Slight lexical MRR gain (`+0.0027`) |
| **`CORPUS_83`** (`83` q) | Hybrid (`0.65` BGE-M3 + `0.35` Lexical) | `0.8313` -> `0.8313` | `0.9639` -> `0.9639` | **`0.8857`** -> `0.8837` | Flat (`-0.0020` MRR; BGE-M3 already covers phrasing) |
| **`PARAPHRASE_5`** (`5` q) | Lexical Sparse Only | `0.2000` -> `0.2000` | `0.6000` -> `0.6000` | `0.3867` -> **`0.4286`** | Helps lexical ranking (`+0.0419` MRR) |
| **`PARAPHRASE_5`** (`5` q) | Hybrid (`0.65` BGE-M3 + `0.35` Lexical) | `0.4000` -> **`0.6000`** | `1.0000` -> `1.0000` | `0.6500` -> **`0.7667`** | Strong paraphrase boost (`+0.20` R@1, `+0.1167` MRR) |

### Full Pipeline End-to-End A/B Confirmation (Phase G Live VPS: `tuned` vs `expanded`)

Re-evaluated end-to-end through the live FastAPI query pipeline (`2026-12-14`, `tuned` ID `1797283056-5aad06` vs `expanded` ID `1797283542-a41739`):

| Metric | `tuned` (`expand=false`) | `expanded` (`expand=true`) | Delta |
| :--- | ---: | ---: | ---: |
| `recall_at_5` / `recall_at_10` | `0.988` / `0.988` | `0.988` / `0.988` | `+0.000` |
| `mrr_at_10` / `citation_doc_accuracy` | `0.9819` / `0.9639` | `0.9819` / `0.9639` | `+0.000` |
| `groundedness_score` / `fact_coverage` | `0.9036` / `0.8114` | `0.8976` / `0.8096` | `-0.006` / `-0.0018` |
| `latency_p50_ms` / **`latency_p95_ms`** | `3041.0` / **`5089.5`** | `3088.13` / **`6143.37`** | `+47.13` / **`+1053.87 ms`** |

`RAG_QUERY_EXPANSION_ENABLED` is now also forwarded explicitly via [`x-rag-environment`](../../compose.yaml).

## Decision

1. **Keep `RAG_QUERY_EXPANSION_ENABLED=false` by default** because `BAAI/bge-m3` dense+sparse hybrid retrieval already captures semantic phrasing on the `83`-question corpus without extra query-embedding latency or `-0.002` MRR dilution on well-phrased questions.
2. **Retain `QueryExpander` behind config & `expandQuery` per-request opt-in** because weighted synonym expansion (`1.0` original / `0.35` expansion) demonstrably improves recall (`+0.20` `Recall@1`, `+0.1167` `MRR@10`) when users phrase queries with non-matching domain synonyms.
