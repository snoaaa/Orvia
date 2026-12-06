# Decision Note: Internal RAG Service Authentication, Token Rotation & Network Isolation (`#216`)

- **Status**: Accepted (`#216`)
- **Spec Reference**: `docs/eng_Projet_DeveloppementMobile_Architecture web avance_Inge_4_ISI version2.pdf` (§4.7, §5.1)

## Security Decisions

1. **Mandatory Token Enforcement Across `/internal/v1/*` (`ServiceAuthMiddleware`)**
   - Every route under the versioned `/internal/v1` prefix (including `/health`, `/ready`, `/openapi.json`, `/docs`, and unknown subpaths after path normalization) requires a valid inbound service token supplied via `Authorization: Bearer <token>` (or `X-Service-Token` when `Authorization` is omitted).
   - Verification hashes both expected and presented secrets with SHA-256 and compares fixed-length digests via `hmac.compare_digest` without short-circuiting.
   - Missing, empty, malformed, unconfigured (fail-closed), or invalid tokens receive the identical `401 Unauthorized` response (`errorCode: "RAG_UNAUTHORIZED"`, `WWW-Authenticate: Bearer`, `X-Request-Id`, `X-Orvia-Api-Version`) and emit structured security logs (`stage="service_auth"`, `result="denied"`) with zero token material logged.

2. **Zero-Downtime Key Rotation**
   - `RagSettings` accepts a primary key (`RAG_SERVICE_TOKEN`), a secondary rotation key (`RAG_SERVICE_TOKEN_PREVIOUS`), a comma/JSON list (`RAG_SERVICE_TOKENS`), and a dynamically reloaded secret file (`RAG_SERVICE_TOKEN_FILE`, one token per line) so keys can be overlapped and retired without downtime.

3. **Separate Credential for RAG → Backend Callbacks (`BackendCallbackClient`)**
   - Outbound RAG → Backend status callbacks must use `RAG_BACKEND_CALLBACK_TOKEN`, which settings and client initialization strictly forbid from matching any inbound service token.

4. **Private Network Binding Only**
   - `RAG_HOST` defaults to `127.0.0.1` and configuration validation rejects public routable IPs, public DNS FQDNs, and wildcard binds (`0.0.0.0` / `::`) unless `RAG_ALLOW_WILDCARD_BIND=true` is explicitly enabled inside a private container bridge (`Dockerfile`) without public host port exposure.
   - No `CORSMiddleware` is registered; web portals and mobile clients never contact the RAG service directly.
