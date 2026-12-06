# Traceability Guide: Following a Single Request Through Backend, RAG & Worker Logs (`#220`)

- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§5.1, §6)

## Standard Log Envelope

Both **NestJS (`api/`)** and **FastAPI + Workers (`rag/`)** emit single-line JSON logs containing:

| Field | Format | Description |
| :--- | :--- | :--- |
| `timestamp` | ISO-8601 UTC | Event creation time |
| `level` | `INFO` / `WARNING` / `ERROR` | Severity level |
| `logger` | string | Source module/class name |
| `requestId` (`api`) / `request_id` (`rag`) | `[A-Za-z0-9._-]{1,128}` | Single end-to-end correlation ID from HTTP ingress |
| `stage` | string | Pipeline stage (e.g. `http_request`, `question_ask`, `service_auth`, `contract_validate_query`, `ingestion_enqueue`, `ingestion_queue_dispatch`, `parsing_ocr`, `backend_callback`) |
| `durationMs` / `duration_ms` | number | Elapsed stage duration in milliseconds |
| `result` | `ok` / `failed` / `rejected` / `skipped` / `error` | Deterministic stage outcome |

## Privacy & Secret Redaction Guarantees

- **No raw questions or document text**: fields such as `question`, `excerpt`, `content`, `documentText`, `chunkText`, `prompt`, and `answer` are never logged in plaintext; both services automatically replace them with deterministic **SHA-256 hash + character length** (`questionSha256`/`questionLength` in `api/`, `question_sha256`/`question_length` in `rag/`). Note: when remote generation providers (such as DeepSeek V4 Flash, see `rag-model-providers.md`) are configured, ACL-filtered questions and retrieved passages are still transmitted to that provider API over TLS to synthesize answers, while remaining excluded from application logs.
- **No secrets or credentials**: `Authorization: Bearer ...`, `X-Service-Token`, `X-Api-Key`, embedded URI passwords (`scheme://user:pass@`), `JWT_ACCESS_SECRET`, `DEEPSEEK_API_KEY` (`sk-*`), `RAG_SERVICE_TOKEN*`, and `RAG_BACKEND_CALLBACK_TOKEN` are redacted (`***`) before formatting.

## How to Follow One Request Across All Services

1. Capture the `X-Request-Id` response header returned by NestJS (`api/`) or generate one explicitly at call time (`X-Request-Id: trace-demo-2026`).
2. Filter **API (`api/`)** stdout/stderr JSON logs for that ID:
   ```bash
   docker compose logs api | grep '"requestId":"trace-demo-2026"' | jq .
   ```
   You will see in order:
   - `stage: "question_ask"` (`questionSha256`, `questionLength`, `conversationId`, `messageId`, `durationMs`, `result`) **or** `stage: "ingestion_enqueue"` → `stage: "ingestion_queue_dispatch"` (async `setImmediate` job preserving `requestId`)
   - `stage: "http_request"` (`method`, `path`, `statusCode`, `durationMs`, `result`)
3. Filter **RAG (`rag/`)** and **Workers** logs using the same ID:
   ```bash
   docker compose logs rag rag-worker | grep '"request_id":"trace-demo-2026"' | jq .
   ```
   You will see every internal stage (`service_auth`, `contract_validate_query` / pipeline stages, `parsing_ocr` / `index_writer`, `backend_callback`, and `http_request`) stitched under the exact same correlation ID.
