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

### 2. RAG Service (`rag/`)

Requires Python 3.13+ (or Docker).

```bash
cd rag
python -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# macOS / Linux: source .venv/bin/activate
pip install -e ".[dev]"
cp .env.example .env
python -m orvia_rag
```

- Liveness: `http://127.0.0.1:8090/internal/v1/health`
- Store readiness: `http://127.0.0.1:8090/internal/v1/ready`
- See [rag/README.md](rag/README.md) and [docs/decisions/rag-architecture-ragflow-reference.md](docs/decisions/rag-architecture-ragflow-reference.md) for architecture mapping and Docker instructions.

### 3. Web Client (`web/`)

```bash
cd web
npm install
npm run start
```

Runs on `http://localhost:4200`.

### 4. Mobile Client (`mobile/`)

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

