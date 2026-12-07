# ADR Reference: RAG Architecture Blueprint Inspired by RAGFlow

- **Status**: Proposed Reference Architecture (Non-binding blueprint recorded during `#212`)
- **Related Specifications**:
  - `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§2.3, §4.2, §4.3, §4.4, §4.7, §5.1, §5.2, §6, §9)
  - `docs/RAGBackend.pdf`
  - `docs/ragSystemModeling.png`
  - [`docs/architecture-rag-pipeline.md`](../architecture-rag-pipeline.md) *(post-Phase-B empirical pipeline flowchart)*
  - [`docs/decisions/thin-slice-e2e.md`](thin-slice-e2e.md) *(`#211` end-to-end timing, cost & Compose delta ADR)*
- **External Inspiration**: [RAGFlow (`infiniflow/ragflow`)](https://github.com/infiniflow/ragflow.git)

## Context

Orvia requires an institutional, bilingual (French-first + English) RAG system supporting native PDFs, scanned PDFs, and phone photos (`JPEG`, `PNG`, `HEIC`), strict role/school/group document authorization, verifiable citations with page coordinates, refusal when evidence is insufficient, and offline-capable consumption via the mobile app.

RAGFlow's engineering philosophy (*"Quality in, quality out"*) provides battle-tested parsing, layout recognition, chunking, hybrid retrieval, and citation grounding implementations.

## Core Engineering Directive: Adapt Proven RAGFlow Methods (Do Not Reinvent)

- As we build out the `rag/` pipeline across upcoming issues (`#208`–`#272`), **we do not invent ad-hoc parsing, chunking, fusion, or citation heuristics from scratch**.
- Instead, we deliberately study, reuse, and adapt proven RAGFlow algorithms, libraries (e.g., DeepDoc-style PDF/OCR layout & table extractors, structure-aware template chunking, dense + BM25 RRF fusion, reranking, and grounded citation mapping), and architectural boundaries inside our Python FastAPI service while strictly honoring Orvia's security and MySQL/NestJS ownership constraints.

## Key RAGFlow Concepts Adopted as Our Blueprint

1. **DeepDoc-Inspired Layout & Coordinate Fidelity (`#228`, `#229`)**
   - Extract text and structure (headings, paragraphs, tables, reading order) rather than blind fixed-character slicing.
   - Preserve normalized `0..1` page bounding boxes (`zone`) per extracted block so every retrieved passage maps to highlightable citation overlays in the mobile document viewer (`#139`, `#141`, `#260`).
2. **Structure-Aware & Provenance-Rich Chunking (`#231` — Implemented in [`indexing_pipeline/chunking/`](../../rag/src/orvia_rag/indexing_pipeline/chunking/))**
   - [`DocumentChunker`](../../rag/src/orvia_rag/indexing_pipeline/chunking/chunker.py) splits extracted pages respecting headings (`section_title` propagation), paragraphs (sentence-bounded splitting when oversized), and tables (preserving pipe rows and repeating column headers across oversized table splits), governed by configurable `RAG_DEFAULT_CHUNK_SIZE_TOKENS` (`512`) and `RAG_DEFAULT_CHUNK_OVERLAP_TOKENS` (`64`).
   - Attaches complete provenance (`document_id`, `version_id`, `pages`, `page_or_image_ids`, `block_ids`, merged per-page `[0..1]` `CitationZone`s via `union_zones()`, `language`, `section_title`) plus deterministic RFC 4122 UUIDv5 `chunk_id` values so re-running the same version replaces cleanly without duplicates.
3. **Hybrid Retrieval + Fusion + Reranking (`#244`–`#248`)**
   - Combine dense multilingual semantic vectors with sparse keyword search (BM25 tuned for French and English) fused via Reciprocal Rank Fusion (RRF), followed by second-stage cross-encoder reranking.
   - Enforce an explicit relevance/evidence threshold after reranking to trigger the strict **"Not enough evidence"** refusal behavior instead of hallucinating citations.
4. **Configuration-Driven Model Provider Abstraction (`#221`, `#222`)**
   - Separate model roles cleanly (query rewriting, embedding, reranking, generation, and optional groundedness/judge) behind provider interfaces with fallback chains and token/cost accounting.

## Mandatory Orvia Constraints (Non-Negotiable Divergences from RAGFlow)

| Area | RAGFlow Default | Orvia Constraint (Must Be Respected) |
| :--- | :--- | :--- |
| **Auth, Users & RBAC** | Built-in auth/workspace/UI | Owned strictly by **NestJS `api/` + `wamdp_db`** (Google OAuth/OIDC, schools, roles, groups, `document_access`). |
| **Network Exposure** | User-facing REST/WebSocket SPA | `rag/` is strictly **internal-only** (`/internal/v1`), callable only by NestJS with service tokens (`#216`); `mobile/` & `web/` never talk to `rag/`. |
| **Relational Ownership** | Owns documents/datasets/chats | Backend MySQL owns documents, versions, access rules, conversations, and metrics. RAG schema holds **derived index state only** (`#214`). |
| **Access Enforcement** | Dataset/user scoping | Backend computes ACL filters (`school_id`, `role_ids`, `group_ids`, `space_id`) and `rag/` enforces them **at search time inside the vector/lexical index** (§4.7), never post-generation only. |
| **Footprint** | Full Go + Python + React + ES | Lightweight Python **FastAPI + async worker** containers sized for a small server (validated via spikes `#208`–`#211`). |
