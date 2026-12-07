# ADR: Native PDF & Visual OCR Extraction Stack (`#208`, `§5.2`, `§4.1`)

- **Status**: Decided (`#208`) — Gates `#228` (native PDF extraction) and `#229` (scan & photo OCR)
- **Architectural Reference**: [RAGFlow DeepDoc Blueprint](rag-architecture-ragflow-reference.md) (`deepdoc/parser/pdf_parser.py` & `deepdoc/vision/ocr.py`)
- **Spike Harness & Reproducibility**: [`rag/eval/ocr_spike.py`](../../rag/eval/ocr_spike.py), [`rag/tests/test_ocr_spike.py`](../../rag/tests/test_ocr_spike.py)
- **Benchmark Dataset**: [`rag/eval/corpus/`](../../rag/eval/corpus/) (`20` synthetic documents / `34` pages: `18` native PDF pages, `10` image-only scanned PDF pages, `6` tilted phone photos across `JPEG`/`PNG`/`HEIC`, `95` ground-truth `0..1` `expectedZoneBoxes`, `14` tables) + `20`-page synthetic scanned PDF (`scan_20pages.pdf`)
- **Target Small-Server Environment**: Linux `x86_64` container (`python:3.13-slim`), throttled to **`2` vCPUs** (`--cpus=2`), `2–3 GiB` RAM ceiling

---

## Executive Decision Summary

| Workload | Primary Engine (Selected) | Fallback Engine | Rationale |
| :--- | :--- | :--- | :--- |
| **Native PDFs (`has_text_layer=True`)** | **`pdfplumber`** (`MIT`) | **`pypdf`** (`BSD-3-Clause`) -> **Rasterize + RapidOCR** (`pypdfium2`, `Apache-2.0`/`BSD-3-Clause`) | Exact match to RAGFlow DeepDoc (`dedupe_chars` + line/table geometry); `99.86%` token recall, `100%` French accents, `98.61%` table cell recall, **`0.046 s/page`** (`0.92 s` per 20 pages), `72.85 MiB` peak RSS, zero AGPL risk. |
| **Scanned PDFs & Phone Photos (`JPEG`, `PNG`, `HEIC`)** | **`RapidOCR` (`PP-OCRv6_det_tiny + PP-OCRv6_rec_tiny` via `onnxruntime`, `Apache-2.0`)** at **`200 DPI`** (`150 DPI` fast profile optional) + `pillow-heif` (`Apache-2.0`) | **`Tesseract 5` (`tesseract-ocr` `fra+eng` `--psm 3`, `Apache-2.0`)** *(+ optional VLM fallback `#271` on low-confidence captures)* | Runs RAGFlow DeepDoc's ONNX DBNet+CRNN strategy with `6.58 MiB` weights; **`100.0%` token recall**, **`100.0%` French accents**, **`100.0%` zone containment** (`0.6099` merged photo IoU), **`4.94 s/page` (`98.80 s` measured on 20-page 2-vCPU scan)**, `246.6 MiB` corpus RSS — avoiding `PaddlePaddle`'s `2.33 GiB` image and oneDNN CPU PIR crash. |

---

## 1. Native PDF Extraction Benchmark (`18` Native Pages / `8` Docs + Scan-Layer Triage)

All three PDF engines were executed inside isolated Linux `--cpus=2` containers. Every engine correctly reported **`0` false-positive text layers** on the `6` bitmap-only scanned PDFs (making hybrid routing deterministic: `chars_count == 0` -> send page to OCR).

> **Note on raw Character Accuracy vs. Token Recall**: Ground-truth `documents.json` omits the running page header (`Orvia Academy Reference Corpus - Page X/Y`, ~41 chars) rendered on native PDFs and scans. That extra extracted header text introduces uniform insertion edits in strict Levenshtein CER (`0.8169` across all three engines), whereas **Reference Token Recall (`99.86%`)** and **French Diacritic F1 (`100.0%`)** confirm virtually lossless body/code extraction across all three native extractors.

| Metric | `pdfplumber` **(`0.11.11`, Chosen)** | `PyMuPDF` (`2.2` / `pymupdf4llm`) | `pypdf` (`7.3.0`, Fallback) |
| :--- | :---: | :---: | :---: |
| **SPDX Licence** | **MIT** | **Dual AGPL-3.0 / Commercial** *(copyleft trigger)* | **BSD-3-Clause** |
| **Token Recall (FR + EN)** | **`0.9986`** | `0.9986` | `0.9986` |
| **Token F1 / Char Accuracy** | `0.9180` / `0.8169` | `0.9180` / `0.8169` | `0.9180` / `0.8169` |
| **French Accent F1 (`é, è, à, ç…`)** | **`1.0000`** | `1.0000` | `1.0000` |
| **Structured Table Cell Recall** | **`0.9861`** | `0.9861` | `0.0000` *(plain text only)* |
| **0..1 Box Valid Rate** | **`1.0000`** | `1.0000` | `0.0000` *(no word/line boxes)* |
| **Merged-Block Box IoU / Containment** | `0.4939` / `0.8704` | `0.5924` / `0.9722` | `0.0000` / `0.0000` |
| **Linux 2-vCPU Speed (`s / page`)** | **`0.0460 s`** | `1.7004 s` *(37x slower; imports `pymupdf_layout`/ONNX)* | `0.0038 s` |
| **Projected 20 Native Pages** | **`0.92 s`** | `34.01 s` | `0.08 s` |
| **Peak Process RSS (`MiB`)** | **`72.85 MiB`** | `269.41 MiB` | `69.02 MiB` |
| **Install / Runtime Footprint** | Pure Python + `pdfminer.six` + `cryptography` (`< 25 MiB`) | `69 MiB` native C wheel + `onnxruntime` + `networkx` | Pure Python (`< 5 MiB`) |

### Why `pdfplumber` Wins for Native PDFs
1. **RAGFlow Alignment**: Directly implements RAGFlow `deepdoc/parser/pdf_parser.py`'s character-stream approach (`page.dedupe_chars()`, word/line aggregation via `sort_Y_firstly`, and explicit cell-grid `extract_tables()`).
2. **Speed & Memory**: `0.046 s/page` (`< 1 s` for 20 pages) at `72.85 MiB` peak RSS fits comfortably inside Orvia's `rag-worker` `512 MiB` Compose memory limit.
3. **Licensing & Risk Avoidance**: Clean **MIT** license. **PyMuPDF (`AGPL-3.0`) is rejected** as a default runtime dependency because AGPL requires network-accessible services using it (without a paid commercial license) to release full source or risk downstream licensing compliance blockers; its default `2.2` distribution also pulls `pymupdf-layout` (`onnxruntime`), raising peak RSS to `269.41 MiB` and slowing extraction `37x`.
4. **`pypdf` as Native Fallback**: `pypdf` (`BSD-3-Clause`, `0.0038 s/page`) lacks geometric bounding boxes and table structures needed for Orvia mobile citation highlighting (`#141`, `#260`), so it serves solely for lightweight structural inspection and fallback recovery (or page-level rasterization -> RapidOCR when a PDF uses broken font CMap encodings).

---

## 2. Visual OCR & Phone Photo Benchmark (`10` Scan Pages + `6` Photos + Real `20`-Page Scan)

Measured across all `10` image-only scanned PDF pages (containing zero `/Font` objects) plus all `6` desk-angled mobile phone photos (`2` JPEG, `2` PNG, `2` HEIC via `pillow-heif` with `ImageOps.exif_transpose`), plus an isolated **`20`-page scanned PDF** (`scan_20pages.pdf`) inside `--cpus=2` Linux containers.

| Metric | `RapidOCR v6_tiny` **`200 DPI` (Chosen)** | `RapidOCR v6_tiny` `150 DPI` *(Fast Profile)* | `RapidOCR v5_latin` `200 DPI` | `RapidOCR v6_small` `200 DPI` | `Tesseract 5` (`fra+eng --psm 3`, Fallback) | `PaddleOCR 3.8` (`lang=fr`, `enable_mkldnn=False`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **SPDX Licence** | **Apache-2.0** | **Apache-2.0** | **Apache-2.0** | **Apache-2.0** | **Apache-2.0** | **Apache-2.0** |
| **Weights / Image Impact** | **`6.58 MiB` ONNX** (`~300 MiB` image delta) | `6.58 MiB` ONNX | `12.70 MiB` ONNX | `30.28 MiB` ONNX | `tesseract-ocr` + `fra`/`eng` apt pkgs | **`2.33 GiB` Docker image** (`paddlepaddle`+`paddlex`) |
| **Overall Token Recall (16 pages)** | **`1.0000`** | `0.9989` | `1.0000` | *(token_f1 `0.9331`)* | `0.8965` (`--psm 6`: `0.8021` F1) | **`1.0000`** *(2-page FR scan+photo sample)* |
| **Scanned PDF Token Recall / F1** | **`1.0000`** / **`0.9259`** | `0.9983` / `0.9243` | `1.0000` / `0.9259` | `—` / `0.9259` | `0.9168` / `0.8752` | `1.0000` *(FR scan)* |
| **Phone Photo Token Recall / F1** | **`1.0000`** / **`0.9479`** | `1.0000` / `0.9479` | `1.0000` / `0.9479` | `—` / `0.9450` | **`0.8627`** / `0.8612` | `1.0000` *(FR photo)* |
| **French Accent F1 (Overall / Photos)** | **`1.0000`** / **`1.0000`** | `0.9922` / `1.0000` | `1.0000` / `1.0000` | `1.0000` / `1.0000` | `0.9538` / `0.9325` | `1.0000` / `1.0000` |
| **0..1 Box Valid / Containment** | **`1.0000`** / **`1.0000`** | `1.0000` / `1.0000` | `1.0000` / `1.0000` | `1.0000` / `1.0000` | `1.0000` / `0.9375` | `1.0000` / `—` |
| **Merged-Block Box IoU (Scan / Photo)** | `0.5104` / **`0.6099`** | `0.5060` / `0.6099` | `0.5139` / `0.6072` | `0.5136` / `0.6098` | `0.4619` / `0.5638` | `0.5588` / `0.6349` |
| **Cold Init Time (`s`)** | **`2.21 s`** | `2.30 s` | `2.40 s` | `1.88 s` | `0.00 s` *(CLI spawn/page)* | `~10–15 s` *(model load + init)* |
| **Corpus Speed (`s / page`, 2 vCPU)** | **`5.93 s`** *(Photo: `4.20 s`)* | **`4.21 s`** *(Photo: `3.45 s`)* | `14.59 s` | `22.25 s` | `1.75 s` | **`~80–102 s/page`** |
| **Measured 20-Page Scan (2 vCPU)** | **`98.80 s`** (`4.94 s/p`) | **`74.66 s`** (`3.73 s/p`) | *~292 s proj.* | *~445 s proj.* | **`38.18 s`** (`1.91 s/p`) | *~1,795–2,040 s (~30–34 min) proj.* |
| **Peak RSS (Corpus / 20-Page Batch)** | **`246.60 MiB`** / `472.02 MiB` | **`225.25 MiB`** / `389.20 MiB` | `238.04 MiB` / `—` | `289.84 MiB` / `—` | `162.57 MiB` / `399.79 MiB` | **`766.71–781.92 MiB`** *(1 page!)* |

---

## 3. Bounding-Box Normalization & Citation Highlights (`0..1`)

Orvia's API and mobile citation viewer (`#119`, `#141`, `#260`) require top-left normalized coordinates:

```text
x      = clamp01(x0 / page_width)
y      = clamp01(top / page_height)
width  = clamp01((x1 - x0) / page_width)
height = clamp01((bottom - top) / page_height)
```

Measured compliance (`CitationZone` Pydantic validator enforcing finite values, `x, y in [0,1]`, `x + width <= 1`, `y + height <= 1`):
- **`pdfplumber`**: Transforms bottom-up PDF points cleanly using `page.top`/`page.bottom` and `dedupe_chars()` + word clustering -> `100%` valid boxes, `0.4939` merged IoU against section/paragraph ground truth, `87.0%` containment.
- **`RapidOCR PP-OCRv6_tiny`**: Emits 4-point pixel polygons converted via `[min(xs), min(ys), max(xs), max(ys)] / [W, H]`, sorted via RAGFlow `sort_Y_firstly`, and consolidated into paragraph blocks -> **`100%` valid boxes**, **`100%` box containment** (`16/16` pages), **`0.6099` IoU on angled phone photos** and **`0.5104` on scanned PDFs**.
- **`pypdf`**: No bounding boxes -> **unsuitable for citation highlight coordinates**.

---

## 4. Target Small-Server Sizing & 20-Page Scan Timing Analysis

1. **Why Full `PaddleOCR` (`paddlepaddle 3.3.1` + `paddlex`) Lost**:
   - Bloats container image from `324 MiB` (`orvia-rag:local`) to **`2.33 GiB`**, consumes **`767–782 MiB` RSS** for a single page (exceeding `rag-worker`'s `512 MiB` container limit in `compose.yaml`!), crashes out-of-the-box on x86_64 CPU under PaddlePaddle 3.3's oneDNN PIR mode (`ConvertPirAttribute2RuntimeAttribute` in `onednn_instruction.cc:116`), and when worked around via `enable_mkldnn=False`, slows to **`80–102 s/page`** (~30–34 minutes per 20-page scan).
   - **Critical insight**: `RapidOCR` runs **the exact same PaddlePaddle PP-OCRv6 architecture exported to ONNX Runtime** (`PP-OCRv6_det_tiny.onnx` = `1.74 MiB`, `PP-OCRv6_rec_tiny.onnx` = `4.28 MiB`, `ch_ppocr_mobile_v2.0_cls_mobile.onnx` = `0.56 MiB`) with **`100%` French accuracy, zero PIR crash, `246.6 MiB` corpus RSS, and `~18–21x` higher CPU speed**!
2. **20-Page Scan Time on Target 2-vCPU Server**:
   - **`200 DPI` default (`PP-OCRv6 tiny`)**: **`98.80 s`** measured end-to-end (`2.18 s` rasterize via `pypdfium2` + `96.62 s` ONNX init + OCR), preserving **`100.0%` French accent F1** and **`100.0%` token recall**. Well inside our Redis async worker lease (`#226`, `worker_job_timeout_seconds=300`s) without blocking the interactive Q&A path (§6 "separate asynchronous ingestion/OCR processing from the conversational API").
   - **`150 DPI` fast profile (`PP-OCRv6 tiny`)**: **`74.66 s`** measured (`3.73 s/page`), minor trade-off on fine scan diacritics (`accent_f1 = 0.9875`).
   - **Container RAM adjustment for Phase D (`#229`)**: Raise `rag-worker` Compose memory limit in `#229` from `512M` to **`1024M`** (`472 MiB` measured peak during 20-page batch -> leaves `>2x` headroom during concurrent jobs) and bundle the `6.58 MiB` `PP-OCRv6 tiny` ONNX models at container build time so workers make zero external downloads at startup.
3. **Phone Photo Behaviour (`JPEG`, `PNG`, `HEIC`)**:
   - `HEIC` images from iOS cameras decode cleanly via `pillow-heif` (`register_heif_opener()`) + `ImageOps.exif_transpose()` before RGB numpy handoff.
   - `RapidOCR v6_tiny` scored **`100.0%` token recall**, **`100.0%` accent F1**, and **`0.6099` merged-block IoU** across angled desk-background photos, whereas **`Tesseract 5 --psm 3`** dropped to **`86.27%` token recall** and **`93.25%` accent F1** on photos (and **`--psm 6`** dropped overall corpus `token_f1` to `0.8021`).

---

## 5. Fallback Architecture (Implemented in `#228` & `#229`)

1. **Native PDF (`#228` — Implemented in [`rag/src/orvia_rag/indexing_pipeline/parsing_ocr/`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/))**:
   - [`NativePdfExtractor`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/native_pdf.py) runs **`pdfplumber`** (`MIT`) per page (`dedupe_chars()`, lattice `find_tables()` with `>=2x2` table grid validation and non-duplicate word suppression, gutter-aware line clustering, font-scale/bold heading preservation, paragraph merging excluding cross-font merges, and `[0..1]` `CitationZone` clamping).
   - Pages triggering triage (`no_text_layer`, `low_text_density` including image-dominant watermarked scans, or `broken_font_encoding` CID/replacement glyphs) set `needs_ocr=True` and automatically route through `PageOcrHandler` when attached; per-page or file-level `pdfplumber` failures fall back cleanly to **`pypdf`** (`BSD-3-Clause`), while encrypted/corrupted PDFs fail permanently (`RAG_PDF_ENCRYPTED` / `RAG_PDF_CORRUPTED`).
2. **Visual OCR (`#229` — Implemented in [`preprocess.py`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/preprocess.py) & [`ocr_engine.py`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/ocr_engine.py))**:
   - [`prepare_image_for_ocr()`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/preprocess.py) decodes `JPEG`/`PNG`/`HEIC`/`HEIF`/`WebP`/`TIFF` via `pillow-heif` + `ImageOps.exif_transpose()`, normalizes resolution (`max=2400px`, `min=900px`), applies bilateral noise reduction + gentle LAB CLAHE contrast normalization, deskews up to `±15°` via text-line morphological angle estimation, and tracks an exact composite `inverse_affine_2x3` transform so every OCR bounding box maps back to original `[0..1]` `CitationZone` coordinates.
       - [`VisualOcrExtractor`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/ocr_engine.py) serves as both `PageOcrHandler` (rasterizing scanned/low-text PDF pages at `200 DPI` via `pypdfium2`) and direct image OCR (`RapidOCR PP-OCRv6_tiny` ONNX, with optional `Tesseract 5 fra+eng --psm 3` fallback). Pages with mean character-weighted confidence `< 0.72`, `>= 40%` low-confidence characters (`< 0.60`), or `< 12` visible characters automatically set `needs_vision_fallback=True`. `compose.yaml` raises `rag-worker` to `1024M` RAM and `8.0s/page` timeout, and `rag/Dockerfile` pre-bakes `PP-OCRv6_tiny` ONNX weights.
3. **Optional Vision Model Fallback (`#271` — Implemented in [`vision_fallback.py`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/vision_fallback.py) & [`model_providers/vision/`](../../rag/src/orvia_rag/model_providers/vision/providers.py))**:
   - **Disabled by default** (`RAG_VISION_FALLBACK_ENABLED=false`) for cost predictability and strict data privacy.
   - When enabled, [`VisionPageFallbackService`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/vision_fallback.py) sends **only** OCR-flagged pages (`needs_vision_fallback=True`) resized to `<= RAG_VISION_FALLBACK_MAX_IMAGE_DIMENSION` (`1600px`) JPEG base64 through `ModelRouter.vision` (`FallbackVisionClient`, supporting self-hosted `ollama` e.g. `qwen2.5vl:7b` and remote `openai_compatible` multimodal APIs with ordered fallback), strictly bounded by `RAG_VISION_FALLBACK_MAX_PAGES_PER_DOC` (`5`) and `RAG_VISION_FALLBACK_MAX_COST_USD_PER_DOC` (`$0.05`).
   - Returned blocks populate `[0..1]` `CitationZone` coordinates, mark `page.source = "vision_model"` and `block.source = "vision_model"`, and gracefully fall back to the existing OCR output on provider failure without aborting ingestion.
   - **Privacy Consequence**: Enabling `vision` with a **remote** provider (`openai_compatible` / cloud VLM) transmits raw page images (potentially containing sensitive school schedules, student/staff records, or administrative forms) outside the Orvia infrastructure boundary. Deployments requiring zero data egress must keep `RAG_VISION_FALLBACK_ENABLED=false` or configure a **self-hosted** target (`RAG_VISION__PRIMARY__PROVIDER=ollama` or `vllm` on the private network).
4. **Per-Page Language Detection (`#230` — Implemented in [`language.py`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/language.py))**:
   - [`PageLanguageDetector`](../../rag/src/orvia_rag/indexing_pipeline/parsing_ocr/language.py) classifies each parsed page (native PDF, OCR, or vision fallback) deterministically as `"fr"`, `"en"`, or `"other"` (`page.language`, `page.language_confidence`, `page.language_scores`), wiring directly into `DefaultIndexingJobExecutor`'s `"language_detection"` stage with zero external network calls.
   - Combines Unicode script ratio (non-Latin scripts immediately -> `"other"`), French contraction/diacritic scoring, stopword profiles for French, English, and major non-FR/EN European languages (`es`/`de`/`it`/`pt`/`nl`), character 3-gram weights, line-level mixed-language detection (`scores["mixed"] = 1.0`), and document-majority / `language_hint` fallback for ambiguous ultra-short pages. Down-stream chunking (`#231`) can invoke `detect_text_language` on individual chunks within mixed pages so FR and EN passages each carry their true language metadata.
