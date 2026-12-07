# Decision Note: Shared Boundary Contract Tests Across Mock and Real RAG (`#218`)

- **Status**: Accepted (`#218`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§4.2, §9)
- **Prerequisite ADRs & Schemas**: [`rag/schemas/internal-v1.contract.schema.json`](../../rag/schemas/internal-v1.contract.schema.json) (`#215`), [`backend-rag-client.md`](backend-rag-client.md) (`#217`)

## Context

Both `MockRagService` (`RAG_PROVIDER=mock`) and `HttpRagClient` (`RAG_PROVIDER=real`) implement the shared [`RagService`](../../api/src/rag-client/rag-service.interface.ts) boundary. Without one shared contract suite exercising identical inputs and invariants across both implementations, mock drift, unmapped `[k]` citation markers, or inconsistent error envelopes would only appear in integration environments.

## Decisions

1. **Zero-Dependency Runtime Validator Shared by Mock & HTTP Client (`rag-contract.validator.ts`)**
   - Implemented [`rag-contract.validator.ts`](../../api/src/rag-client/rag-contract.validator.ts) mirroring `rag/src/orvia_rag/contracts/{base,chat,ingestion}.py` rules without runtime `devDependencies`.
   - Enforces inline marker extraction outside code blocks/links (`extractInlineCitationMarkers`), ascending/unique citation markers, `0..1` `CitationZone` bounds, `notEnoughEvidence` zero-citation/zero-marker invariants, canonical UUIDs, `contractVersion === '1.0'`, and `MockRagService` question echo sanitization (`sanitizeEchoedQuestionText`) so `[n]` inside user prompts cannot inject dangling citations.
   - `HttpRagClient` propagates matching `X-Orvia-Contract-Version` headers from the outbound payload and validates every upstream answer via `validateRagAnswerResponse` so malformed responses fail immediately with `RAG_INTERNAL_ERROR`.

2. **Single Parameterized Boundary Suite (`registerRagServiceContractTests`)**
   - [`rag-contract.shared-suite.ts`](../../api/src/rag-client/rag-contract.shared-suite.ts) validates both request/response payloads against [`rag/schemas/internal-v1.contract.schema.json`](../../rag/schemas/internal-v1.contract.schema.json) (`Ajv2020`) and executes all 8 boundary cases:
     1. Normal grounded answer (`FR` + `EN`) where every inline `[k]` marker maps to a returned citation and valid `0..1` zone
     2. Bracketed-number question resilience (`[2]`) without dangling citation leakage
     3. Insufficient evidence (`spaceIds: []` & unanswerable question) with empty citations and zero markers
     4. Provider errors (`RAG_STORE_UNAVAILABLE`, `RAG_BUDGET_EXCEEDED`, `RAG_TIMEOUT`, `RAG_MODEL_UNAVAILABLE`) with secret redaction and `requestId` correlation
     5. Missing/empty `accessFilter` → `400 RAG_ACCESS_FILTER_REQUIRED`
     6. Invalid query/ingest payloads → `400 CONTRACT_VALIDATION_ERROR`
     7. Unsupported `contractVersion` → `400 CONTRACT_UNSUPPORTED_VERSION`
     8. Ingest idempotency (`deduplicated: true`), job lookup/`404`, `health`, and `metrics` parity

3. **Always Run Against Mock + HTTP Boundary, Plus Live Python Verification When Available**
   - `npm test` and `npm run test:contracts` ([rag-contract.matrix.spec.ts](../../api/src/rag-client/rag-contract.matrix.spec.ts)) run the full shared suite against both `MockRagService` and schema-validated loopback `HttpRagClient`, plus negative meta-tests confirming broken contracts fail the build.
   - `npm run test:e2e` ([rag-contract.e2e-spec.ts](../../api/test/rag-contract.e2e-spec.ts)) additionally boots NestJS DI and connects to live Python `orvia_rag` (`RAG_REAL_E2E_URL` or local `rag/.venv`) whenever available to confirm live schema, auth, health, metrics, and validation error parity.
