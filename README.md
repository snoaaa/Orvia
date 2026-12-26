# Orvia

Educational knowledge platform with RAG assistant, web administration portal, and offline-capable mobile application.

## Repository Structure

- `api/` – NestJS backend API with MySQL 8 & Prisma ORM
- `rag/` – Python FastAPI RAG microservice (internal query & ingestion pipelines)
- `web/` – Angular web management client
- `mobile/` – React Native / Expo mobile application
- `docs/` – Technical documentation and system architecture diagrams

---

## Quick Start

### 1. Backend (`api/`)

Requires Node.js (v20+) and a running MySQL 8 database.

```bash
cd api
npm install

# Copy environment template and set DATABASE_URL (app user) and DATABASE_ADMIN_URL (MySQL admin)
cp .env.example .env

# Generate Prisma client, apply migrations as admin, make the audit trail insert-only
npx prisma generate
npm run db:migrate

# Seed base roles, permissions, and initial platform administrator
npm run seed

# Start development server
npm run start:dev
```

- API server: `http://localhost:3000`
- Swagger documentation: `http://localhost:3000/api/docs`
- Database health check: `http://localhost:3000/health`

### 2. RAG Stack via Docker Compose (`compose.yaml`) — Recommended

One command starts the full local RAG infrastructure (`mysql-rag`, `rag-migrate`, `redis`, `qdrant`, `minio`, `minio-init` with least-privilege read-only RAG credentials, `clamav`, `rag` API, and `rag-worker`).

#### Prerequisites & Resource Requirements

- **Docker Engine** with **Docker Compose v2+**
- **RAM**: **4 GB minimum** allocated to Docker (**8 GB recommended** when running alongside `api/` and `web/`)
  - Idle stack footprint measured at **~1.87 GiB** (~2.7 GiB peak during ClamAV signature reload); `clamav` alone accounts for ~1.0 GiB idle / ~1.84 GiB reload peak.
  - Per-container Compose limits total **5.5 GiB RAM / 6.5 vCPU** (`clamav` `2560M`, `mysql-rag` `768M`, `minio` `512M`, `qdrant` `512M`, `rag` `512M`, `rag-worker` `512M`, `redis` `256M`).
- **CPU**: **2 vCPU minimum** (**4+ vCPU recommended**).
- **Disk**: ~4 GB free for container images and named volumes.

#### First-Time Setup (From Repository Root)

1. Create `.env` from [`.env.example`](.env.example) and generate local random secrets (no secrets are committed in `.env.example`):

   **macOS / Linux (bash):**
   ```bash
   cp .env.example .env
   for key in RAG_SERVICE_TOKEN RAG_BACKEND_CALLBACK_TOKEN MYSQL_RAG_PASSWORD MYSQL_RAG_ROOT_PASSWORD REDIS_PASSWORD MINIO_ROOT_PASSWORD RAG_OBJECT_STORAGE_SECRET_KEY; do
     sed -i.bak "s|^${key}=$|${key}=$(openssl rand -hex 24)|" .env
   done
   rm -f .env.bak
   ```

   **Windows (PowerShell):**
   ```powershell
   Copy-Item .env.example .env
   $content = Get-Content .env -Raw
   foreach ($key in 'RAG_SERVICE_TOKEN','RAG_BACKEND_CALLBACK_TOKEN','MYSQL_RAG_PASSWORD','MYSQL_RAG_ROOT_PASSWORD','REDIS_PASSWORD','MINIO_ROOT_PASSWORD','RAG_OBJECT_STORAGE_SECRET_KEY') {
     $bytes = New-Object byte[] 24
     [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
     $hex = ([BitConverter]::ToString($bytes) -replace '-','').ToLowerInvariant()
     $content = [regex]::Replace($content, "(?m)^$key=\r?$", "$key=$hex")
   }
   [System.IO.File]::WriteAllText("$PWD\.env", $content)
   ```

   *(Optional)* Add `DEEPSEEK_API_KEY=...` in `.env` if you will invoke remote DeepSeek generation; startup and readiness checks work without it.

2. Start the entire stack and wait until every container reports healthy:

   ```bash
   docker compose up -d --wait
   docker compose ps -a
   ```

   All long-running services (`mysql-rag`, `redis`, `qdrant`, `minio`, `clamav`, `rag`, `rag-worker`) will report `(healthy)`, and one-shot initialization jobs (`minio-init`, `rag-migrate`) will report `Exited (0)`.

3. Verify the internal RAG endpoints and request-ID log tracing:

   ```bash
   # macOS / Linux (bash)
   TOKEN=$(grep '^RAG_SERVICE_TOKEN=' .env | cut -d= -f2-)
   curl -fsS -H "Authorization: Bearer $TOKEN" -H "X-Request-Id: trace-smoke-1" http://127.0.0.1:8090/internal/v1/ready
   docker compose logs rag rag-worker | grep '"request_id"'
   ```

   ```powershell
   # Windows (PowerShell)
   $token = (Get-Content .env | Where-Object { $_ -match '^RAG_SERVICE_TOKEN=' }) -replace '^RAG_SERVICE_TOKEN=',''
   Invoke-RestMethod -Uri http://127.0.0.1:8090/internal/v1/ready -Headers @{ Authorization = "Bearer $token"; "X-Request-Id" = "trace-smoke-1" }
   docker compose logs rag rag-worker | Select-String '"request_id"'
   ```

#### Exposed Loopback Ports & Read-Only Storage

All published ports bind strictly to `127.0.0.1`:

| Service | Loopback Address | Notes |
| :--- | :--- | :--- |
| `rag` | `http://127.0.0.1:8090` | Internal FastAPI service (`/internal/v1/*`, service token required) |
| `rag-worker` | *(internal only)* | Dedicated async worker process (no host ports) |
| `mysql-rag` | `127.0.0.1:3307` | Derived RAG MySQL 8.4 (`orvia_rag`, mapped to `3307` to avoid host `3306`) |
| `redis` | `127.0.0.1:6379` | Redis 7.4 cache and worker queue |
| `qdrant` | `127.0.0.1:6333` / `6334` | Qdrant REST & gRPC hybrid vector store |
| `minio` | `127.0.0.1:9000` / `9001` | MinIO S3 API & Web Console |
| `clamav` | `127.0.0.1:3310` | ClamAV TCP `INSTREAM` scanner |

- **Read-only MinIO access**: `minio-init` provisions user `orvia-rag-ro` (`RAG_OBJECT_STORAGE_ACCESS_KEY`) with policy `orvia-rag-readonly` (`s3:GetBucketLocation`, `s3:ListBucket`, `s3:GetObject` only on `${MINIO_BUCKET}`). Write and delete operations from RAG credentials are denied.
- **Backend local disk compatibility**: `./api/storage` is also mounted read-only (`:ro`) at `/data/api-storage`; set `RAG_OBJECT_STORAGE_MODE=local` in `.env` if reading files written by `api/`'s `LocalDiskStorageService`.

#### Resetting Local RAG Data

Because `rag/` stores derived index state only, resetting volumes never touches backend `wamdp_db` data:

```bash
# Full reset: stop services and delete all RAG named volumes (MySQL, Redis, Qdrant, MinIO, ClamAV)
# Note: also run this if you regenerate passwords in `.env` after volumes already exist.
docker compose down -v --remove-orphans
docker compose up -d --wait

# Schema-only reset: roll back and re-apply derived MySQL migrations
docker compose run --rm rag-migrate orvia-rag-db downgrade --revision base
docker compose run --rm rag-migrate orvia-rag-db upgrade
```

See [rag/README.md](rag/README.md) and [docs/decisions/rag-docker-compose.md](docs/decisions/rag-docker-compose.md) for architecture details.

### 3. RAG Service (`rag/`) — Standalone Python (Without Compose)

Requires Python 3.13+ (or Docker).

```bash
cd rag
python -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# macOS / Linux: source .venv/bin/activate
pip install -e ".[dev]"
cp .env.example .env
# Set RAG_SERVICE_TOKEN in .env (or export RAG_SERVICE_TOKEN="dev-rag-service-token")
python -m orvia_rag
```

- Liveness: `http://127.0.0.1:8090/internal/v1/health`
- Store readiness: `http://127.0.0.1:8090/internal/v1/ready`
- See [rag/README.md](rag/README.md) and [docs/decisions/rag-architecture-ragflow-reference.md](docs/decisions/rag-architecture-ragflow-reference.md) for architecture mapping.

### 3b. Local API + RAG on a VPS (SSH tunnel)

When the RAG stack runs on a VPS and `api/`, `web/` and `mobile/` stay on your machine,
open the tunnel (auto-reconnects if the connection drops):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\rag-tunnel.ps1
```

It forwards `8090` (RAG), `9000`/`9001` (MinIO) locally and `VPS:18084 -> local:8084`
for the rag-worker status callbacks. `-Check` only tests SSH and lists listeners. The one-time
VPS settings, the `api/.env` values and troubleshooting are in
[docs/decisions/rag-local-tunnel.md](docs/decisions/rag-local-tunnel.md).

### 4. Web Client (`web/`)

```bash
cd web
npm install
npm run start
```

Runs on `http://localhost:4200`.

### 5. Mobile Client (`mobile/`)

```bash
cd mobile
npm install
npm run start
```

---

## Architecture & Subdomains

The backend is modularized according to the system specifications (`docs/RAGBackend.pdf`):

- **Identity & Access**: Multi-tenant institutions, users, role-based access control, session management
- **Documents**: Academic spaces, document versioning, chunk processing
- **Conversations**: RAG query sessions, message history, saved answers, citations
- **RAG Performance**: Latency, token metrics, cost tracking, citation validation
- **Mobile Sync**: Device registration, offline resource selection, delta synchronization
- **Audit**: Hash-chained, append-only audit event trail

---

## Branch Rules & Code Review Policy

This repository enforces branch protection and code ownership on `develop` (default integration branch) and `main` (production release branch):
- **Designated Reviewers & Code Owners**: [@snoaaa](https://github.com/snoaaa) and [@N2K-keli](https://github.com/N2K-keli)
- Direct pushes to protected branches are disabled. All merges require pull requests with approval from at least one designated reviewer/code owner.
- Detailed contribution rules and checklist are documented in [CONTRIBUTING.md](CONTRIBUTING.md).

