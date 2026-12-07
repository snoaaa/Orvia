# ADR / Report: Sample Evaluation Corpus for RAG Spikes and Acceptance Criteria (#207)

- **Status**: Implemented & Verified Automatically (Teammate page-level manual review pending sign-off on PR)
- **Specification References**: `§2.3`, `§9` (Functional Acceptance Criteria 1–6)
- **Dataset Folder**: `rag/eval/corpus/`
- **Loader & Validator**: `rag/src/orvia_rag/eval/corpus.py` (`orvia_rag.eval`)

## Summary of Design Decisions

1. **100% Synthetic, Zero-PII Institutional Content**:
   - Generated under deterministic UUID namespace `7f3d58c0-4b2a-4989-a2f8-9c303a097ae6` for `Orvia Academy` (`Campus Nord Lyon` & `Campus Sud Yaoundé`).
   - Verified automatically via regex checks in `verify_corpus_integrity()` to ensure zero email addresses or personal phone numbers exist in documents, questions, or expected answers.
2. **True Bitmap Scanned PDFs + Real `HEIC` Phone Photos**:
   - Native PDFs (`doc_*.pdf`) are authored with ReportLab vector text and structured tables while capturing exact top-left normalized `0..1` bounding boxes (`CitationZone`).
   - Scanned PDFs (`scan_*.pdf`) are rendered via Pillow onto tilted/tinted sheets and saved purely as bitmap PDFs containing zero `/Font` objects so extraction spikes (`#208`) genuinely require OCR.
   - Phone photos include real `JPEG`, `PNG`, and ISO BMFF `HEIC` (`pillow-heif`) images framed on a slightly angled desk background.
3. **Complete Benchmark Assets**:
   - `20` documents (`8` native PDFs, `6` scanned PDFs, `2` JPEG, `2` PNG, `2` HEIC).
   - `83` single-turn Q&A pairs across all 7 categories (French, English, cross-language, exact codes/numbers, tables, scanned OCR, photo OCR) exported in both `questions.json` and `questions.csv`.
   - `10` multi-turn follow-up conversations with standalone rewritten query targets.
   - `18` unanswerable/negative questions verifying refusal behavior and deleted-document exclusion.
   - `5` RBAC/lifecycle access scenarios (`school`, `group`, `role`, `draft`, `deleted_later`).

## Open Manual Acceptance Item
- **Two-teammate manual review** of expected pages (`#207` Acceptance Criterion 3) is tracked for team sign-off during PR review before closing issue `#207`.
