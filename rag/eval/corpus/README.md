# Orvia RAG Sample Evaluation Corpus (#207, §9)

This directory contains a deterministic, 100% synthetic, bilingual (French & English) evaluation corpus designed for Orvia's RAG comparison spikes (`#208`–`#211`), evaluation harness (`#267`–`#269`), prompt injection testing (`#254`), and full end-to-end tests (`#298`).

## Contents

- `documents/` — **20 synthetic school documents** across all supported MVP formats:
  - **8 native vector PDFs** (`doc_*.pdf`): multi-page French, English, and bilingual policies, tuition tables, schedules, lab SOPs, and exact reference codes.
  - **6 scanned bitmap PDFs** (`scan_*.pdf`): slight-skew rasterized paper scans with zero embedded `/Font` streams, stamps, and tables to benchmark OCR vs native extractors (`#208`, `#229`).
  - **6 phone-style page photos**: `2 JPEG` (`*.jpg`), `2 PNG` (`*.png`), and `2 HEIC` (`*.heic`) notices framed against a desk background.
- `documents.json` — Document metadata, deterministic UUIDs, MIME types, SHA-256 checksums, page ground-truth text, tables, and normalized top-left `0..1` bounding boxes (`CitationZone`).
- `questions.json` & `questions.csv` — **83 single-turn Q&A test cases** covering:
  - `easy_lookup`
  - `multi_sentence`
  - `cross_language` (French question → English source & English question → French source)
  - `exact_code_number`
  - `table`
  - `scanned_ocr`
  - `photo_ocr`
- `conversations.json` — **10 multi-turn conversations** with elliptical follow-up turns, standalone query rewrites, expected citations, and an insufficient-evidence turn.
- `unanswerable.json` — **18 unanswerable / negative questions** testing strict *"not enough evidence"* refusal (`#248`, §9 AC3), including deleted-source and wrong-campus traps.
- `access_scenarios.json` — **5 authorization & lifecycle scenarios** (`school`, `group`, `role`, `draft`, `deleted_later`).
- `injection_cases.json` — **8 FR/EN indirect-passage and direct-question prompt-injection scenarios** (`#254`) verifying instruction neutralization, zero system-prompt/cross-user/external-link leakage, and unchanged factual behavior (`load_injection_corpus` / `evaluate_prompt_injection_suite`).

## Section 9 Functional Acceptance Criteria Coverage

Every acceptance criterion from specification §9 has **5+ test cases** verified automatically by `orvia_rag.eval.verify_corpus_integrity()`:
1. `ac_1_import_formats`: native PDFs, scanned PDFs, JPEG, PNG, and HEIC ingestion & OCR cases.
2. `ac_2_grounded_citation`: grounded Q&A items with expected document/page references.
3. `ac_3_no_evidence_refusal`: unanswerable cases + draft refusal + conversation turn refusal.
4. `ac_4_page_zone_highlight`: cases with exact `page_or_image_id` and normalized `0..1` `expected_zone_hint`.
5. `ac_5_offline_sync_bundle`: downloaded version/checksum/page reference scenarios.
6. `ac_6_deleted_source_excluded`: deleted-document exclusion Q&As, negative case, and `acl-deleted`.

## How to Regenerate or Add a Case

1. Install optional corpus generator dependencies:
   ```bash
   cd rag
   pip install -e ".[dev,eval]"
   ```
2. Edit `_blueprints()`, `_build_questions()`, `_build_conversations()`, `_build_unanswerable()`, or `_build_access_scenarios()` in `rag/eval/build_corpus.py`. Never add real personal data (names, personal emails, mobile phone numbers, or real student records).
3. Regenerate and validate:
   ```bash
   python eval/build_corpus.py
   python -m pytest tests/test_eval_corpus.py
   ```
