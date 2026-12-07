# ADR: Local RAG Stack via Docker Compose (`#213`)

- **Status**: Accepted (`#213`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§5.1, §5.2, §6)
- **Compose Definition**: [`compose.yaml`](../../compose.yaml)
- **Environment Template**: [`.env.example`](../../.env.example)

## Context

The internal RAG subsystem requires multiple backing services to work together locally with identical configuration across teammates:

- **Derived relational store** (`mysql-rag` — `mysql:8.4` + Alembic `rag-migrate`)
- **Cache & async job queue broker** (`redis` — `redis:7.4-alpine`)
- **Vector + hybrid search store** (`qdrant` — `qdrant/qdrant:v1.13.6`)
- **Object storage** (`minio` — `cgr.dev/chainguard/minio:latest` + least-privilege `minio-init`)
- **Malware scanner** (`clamav` — `clamav/clamav:1.4`)
- **RAG HTTP API & dedicated async worker** (`rag` and `rag-worker` built from `rag/Dockerfile`)

## Key Decisions

1. **Root `compose.yaml` + Single Build Context (`./rag/Dockerfile`)**
   - Placed `compose.yaml` and `.env.example` at the repository root so teammates run `docker compose up -d` from one location matching [rag-request-tracing.md](rag-request-tracing.md) (`docker compose logs rag rag-worker`).
   - `rag-migrate`, `rag`, and `rag-worker` share the single `orvia-rag:local` image built from `rag/Dockerfile`.

2. **Chainguard MinIO + Least-Privilege Read-Only RAG Credentials**
   - Official `minio/minio` and `minio/mc` tags were removed from Docker Hub and `quay.io/minio/*` restricts anonymous pulls (`401 Unauthorized`). `cgr.dev/chainguard/minio:latest` bundles both `minio` and `mc` in a non-root (`UID 65532`), minimal-CVE image.
   - `minio-init` creates the `${MINIO_BUCKET:-orvia-documents}` bucket and provisions dedicated read-only user `${RAG_OBJECT_STORAGE_ACCESS_KEY:-orvia-rag-ro}` bound to policy `orvia-rag-readonly` (`s3:GetBucketLocation`, `s3:ListBucket` on the bucket; `s3:GetObject` on `${MINIO_BUCKET}/*` only — zero `PutObject`, `DeleteObject`, or admin actions).
   - `ObjectStorageProbe` signs a lightweight AWS SigV4 `ListObjectsV2` check (`max-keys=1`) when credentials are required (`RAG_OBJECT_STORAGE_REQUIRE_CREDENTIALS=true`), ensuring `/internal/v1/ready` verifies both MinIO liveness and read-only credential validity without bundling `boto3`.
   - `./api/storage` is also mounted read-only (`:ro`) at `/data/api-storage` so switching `RAG_OBJECT_STORAGE_MODE=local` works against the NestJS backend's current `LocalDiskStorageService` without altering `compose.yaml`.

3. **Private Loopback Binding & Fail-Closed Secrets (`#216`)**
   - `.env.example` commits **zero** passwords, tokens, or API keys. `compose.yaml` uses `${VAR:?...}` assertions for all required credentials so the stack never starts with blank or hardcoded secrets.
   - Every published host port binds strictly to `127.0.0.1` (`mysql-rag` defaults to host port `3307` to avoid colliding with a local backend MySQL instance on `3306`), and `rag-worker` exposes no host ports.

4. **Health Checks Across Every Service & Dedicated Worker Supervision**
   - `rag` runs `python -m orvia_rag.healthcheck --ready` so Compose marks `rag` healthy only when `/internal/v1/ready` confirms `relational_store` (including `RAG_RELATIONAL_STORE_VERIFY_SCHEMA=true`), `vector_store`, `cache_store`, `object_storage`, and `antivirus` are all `ok`.
   - `rag-worker` runs `python -m orvia_rag.workers`, supervising store readiness on a polling loop, updating an atomic JSON heartbeat (`/tmp/orvia-rag-worker-heartbeat.json`), logging `request_id` on every lifecycle stage (`worker_startup`, `worker_readiness`, `worker_shutdown`), and passing `python -m orvia_rag.workers.healthcheck`.
   - `clamav/clamav:1.4` bundles baseline virus signatures so cold boot completes in ~35s instead of waiting several minutes for initial `freshclam` database downloads.

## Measured Resource Footprint (RAM & CPU)

Measured empirically with `docker stats --no-stream` on an idle local stack:

| Service | Measured Idle RAM | Peak RAM | Compose Memory Limit | Compose CPU Limit |
| :--- | :---: | :---: | :---: | :---: |
| `clamav` | ~1.00 GiB | ~1.84 GiB *(signature reload)* | `2560M` | `1.5` |
| `mysql-rag` | ~444 MiB | ~550 MiB | `768M` | `1.0` |
| `minio` | ~254 MiB | ~300 MiB | `512M` | `0.5` |
| `rag` | ~74 MiB | ~250 MiB *(under query load)* | `512M` | `1.0` |
| `rag-worker` | ~73 MiB | ~400 MiB *(during ingestion)* | `512M` | `1.0` |
| `qdrant` | ~15 MiB | ~300 MiB *(with indexed chunks)* | `512M` | `1.0` |
| `redis` | ~5 MiB | ~64 MiB | `256M` | `0.5` |
| **Total stack** | **~1.87 GiB** | **~2.7 GiB idle peak** | **5.5 GiB sum** | **6.5 vCPU sum** |

- **Minimum Docker allocation**: **4 GB RAM / 2 vCPU** (tight during concurrent ClamAV reloads).
- **Recommended Docker allocation**: **8 GB RAM / 4+ vCPU** (leaves comfortable headroom for the NestJS API, Angular web client, and ingestion bursts).

## Resetting Local Data

All RAG stores are derived or scratch development state (`rag_collection_configs`, `rag_index_counters`, `rag_index_registry`, `rag_indexing_jobs`, Qdrant vectors, Redis cache, local MinIO bucket, ClamAV cache); backend `wamdp_db` is never touched:

```bash
# Full reset: stop all services and delete every RAG named volume
docker compose down -v --remove-orphans
docker compose up -d
```

To reset only the derived MySQL schema while keeping ClamAV signatures and MinIO buckets:

```bash
docker compose run --rm rag-migrate orvia-rag-db downgrade --revision base
docker compose run --rm rag-migrate orvia-rag-db upgrade
```
