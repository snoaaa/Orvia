# RAG Derived-State Relational Store & Migrations (`#214`)

- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf`
- **Backend System of Record**: `api/prisma/schema.prisma`

## Architectural Boundary: Derived Index State Only

The RAG MySQL schema (`RAG_RELATIONAL_STORE_URL`, with `ORVIA_RAG_MYSQL_DSN` supported as fallback alias) is strictly a **derived index-state store**.

1. **Zero Backend Domain Duplication**: The schema does **not** create or mirror backend-owned tables (`users`, `schools`, `roles`, `groups`, `spaces`, `documents`, `document_versions`, `document_access`, `conversations`, `messages`, `processing_jobs`), enforced in tests via `FORBIDDEN_BACKEND_TABLES`.
2. **Authorization Stays in Backend (`api/`)**: Access control rules are never copied or treated as truth inside RAG MySQL. Query retrieval (`#234`) accepts explicit, short-lived `allowedDocumentIds` / `allowedSpaceIds` resolved at request time by NestJS.
3. **Full Rebuildability**: Everything stored in `rag_*` tables is derived state and operational telemetry. If the RAG MySQL database and vector collections are lost or wiped, all derived tables and vector embeddings can be rebuilt from scratch using:
   - **Backend MySQL (`api/`)**: authoritative `documents`, `document_versions`, `spaces`, and `checksum` records.
   - **Object Storage (MinIO/S3)**: authoritative immutable raw document binaries (`raw_key`).

## Tables (`20261206_0001_initial_derived_index_store`)

All constraints use deterministic names (`NAMING_CONVENTION`) so Alembic upgrades, downgrades, and drift checks behave consistently on **MySQL 8** (`mysql+pymysql://`) and **SQLite** (CI tests).

| Table | Purpose | Key Invariants |
| :--- | :--- | :--- |
| `rag_collection_configs` | Active & candidate blue/green collection settings (embedding model, dimension, chunk size/overlap, strategy, prompt & rerank versions) | Unique `collection_name`; `embedding_dimension > 0`, `chunk_size_tokens > 0`, `0 <= chunk_overlap_tokens < chunk_size_tokens` |
| `rag_index_counters` | Monotonic `BIGINT` version counter (`scope_key`) preventing stale vector resurrection & cache drift | Transactional `SELECT ... FOR UPDATE`; `current_version >= 0` |
| `rag_index_registry` | Per-version index status keyed by backend `document_id` + `version_id` + `collection_id` | Unique `(version_id, collection_id)`; atomic switch sets prior active version to `superseded` (`is_active = false`) while activating the new indexed version |
| `rag_indexing_jobs` | Durable async worker job ledger & per-stage latency telemetry (`stage_timings_ms`, `request_id`) | Unique `idempotency_key`; redacts any URI/token secrets before persisting `error_message` |

## Repeatable Alembic Migrations (`orvia-rag-db`)

Migrations live in `rag/src/orvia_rag/stores/relational_store/migrations/` with configuration at `rag/alembic.ini`.

```powershell
# Upgrade an empty or behind database to head (logs include request_id, DSN password redacted)
$env:RAG_RELATIONAL_STORE_URL = "mysql://rag_user:password@localhost:3306/orvia_rag"
orvia-rag-db upgrade

# Inspect current applied revision
orvia-rag-db current

# Render offline DDL SQL without touching a server
orvia-rag-db sql

# Cleanly roll back all derived tables to an empty database
orvia-rag-db downgrade --revision base
```

## Rebuild Procedure From Backend + Object Storage

1. Provision an empty database/schema (or reset via `orvia-rag-db downgrade --revision base; orvia-rag-db upgrade`).
2. Seed/activate the desired `RagCollectionConfig` row (embedding model, chunk parameters, `prompt_version`).
3. Re-enqueue `available` / target `document_versions` from backend `api/` along with their `school_id`, `space_id`, `checksum`, and object-storage key; workers repopulate `rag_indexing_jobs`, `rag_index_registry`, `rag_index_counters`, and vector chunks with zero data loss to backend users, documents, or permissions.
