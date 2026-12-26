# Decision Note: Local API with the RAG Stack on a VPS (SSH tunnel)

- **Status**: Accepted
- **Related**: [`rag-docker-compose.md`](rag-docker-compose.md), [`backend-rag-client.md`](backend-rag-client.md), [`rag-model-providers.md`](rag-model-providers.md)
- **Script**: [`scripts/rag-tunnel.ps1`](../../scripts/rag-tunnel.ps1)

## Context

During development the **RAG stack runs on the VPS** (`rag`, `rag-worker`, `bge-m3-embedder`,
`mysql-rag`, `redis`, `qdrant`, `minio`), while `api/`, `web/` and `mobile/` stay on the
developer machine. Every port on the VPS is bound to `127.0.0.1` only (no public HTTP), so the
local API reaches it through an SSH tunnel with both directions:

| Direction | Forward | Purpose |
| :--- | :--- | :--- |
| PC -> VPS | `127.0.0.1:8090` -> VPS `127.0.0.1:8090` | RAG API (`/internal/v1/*`, service token) |
| PC -> VPS | `127.0.0.1:9000` -> VPS `127.0.0.1:9000` | MinIO S3 endpoint (the API stores uploads there) |
| PC -> VPS | `127.0.0.1:9001` -> VPS `127.0.0.1:9001` | MinIO console (optional) |
| VPS -> PC | VPS `0.0.0.0:18084` -> PC `127.0.0.1:8084` | rag-worker status callbacks to the local API |

The callback is the subtle one: `rag-worker` calls
`POST /internal/v1/documents/versions/:versionId/status` on `RAG_BACKEND_CALLBACK_URL`, and the
API only marks a document **available** when that callback arrives.

## One-time VPS setup

On the VPS (`/opt/orvia-rag`):

1. **sshd**: allow the reverse forward to bind outside loopback and reserve the callback port.
   In `/etc/ssh/sshd_config`:
   ```
   GatewayPorts clientspecified
   PermitListen 18084
   ```
   then `sudo systemctl restart ssh` (check with `sudo sshd -T | grep -Ei 'gatewayports|permitlisten'`).

2. **Firewall**: the RAG containers reach the host on port 18084 through the Docker bridge.
   ```bash
   NET=$(docker network inspect orvia-rag-local_rag_internal --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}')
   sudo ufw allow proto tcp from "$NET" to any port 18084
   sudo ufw reload
   ```

3. **VPS `.env`** (`/opt/orvia-rag/.env`):
   ```dotenv
   RAG_BACKEND_CALLBACK_URL=http://host.docker.internal:18084
   RAG_OBJECT_STORAGE_MODE=s3
   MINIO_BUCKET=orvia-documents
   DEEPSEEK_API_KEY=<key>
   ```
   then recreate the containers that read it:
   ```bash
   docker compose -f compose.yaml -f compose.vps.yaml up -d rag rag-worker
   ```

4. **Worker budget for large PDFs**: on the CPU VPS the defaults were too tight for a
   16-page / 57-chunk document (the embedder takes ~29 s per 32-chunk batch, the dynamic job
   budget was `60 + 2 s x pages = 92 s`) and indexing failed with `RAG_INDEXING_TIMEOUT`.
   Working values in the VPS `.env`:
   ```dotenv
   RAG_WORKER_JOB_BASE_TIMEOUT_SECONDS=300.0
   RAG_WORKER_JOB_PER_PAGE_TIMEOUT_SECONDS=8.0
   RAG_EMBEDDING_BATCH_SIZE=8
   ```
   (an indexing job of that PDF then takes ~168 s and reaches `available`). Recreate
   `rag-worker` after the change.

## Local machine setup

1. **SSH key** — the tunnel script uses a dedicated key (`~/.ssh/orvia_agent`) with
   `BatchMode=yes` (passwordless key auth required). The first run creates the key and prints
   the public key; authorize it on the VPS once:
   ```bash
   mkdir -p ~/.ssh && chmod 700 ~/.ssh
   echo '<public key from the script>' >> ~/.ssh/authorized_keys
   chmod 600 ~/.ssh/authorized_keys
   ```

2. **`api/.env`** — the RAG block:
   ```dotenv
   RAG_PROVIDER=real
   RAG_URL=http://127.0.0.1:8090
   RAG_SERVICE_TOKEN=<same value as the VPS .env>
   RAG_BACKEND_CALLBACK_TOKEN=<same value as the VPS .env>
   RAG_CONTRACT_VERSION=1.0
   RAG_OUTBOX_ENABLED=true

   STORAGE_DRIVER=s3
   S3_ENDPOINT=http://127.0.0.1:9000
   S3_BUCKET=orvia-documents
   S3_REGION=us-east-1
   S3_ACCESS_KEY=orvia-minio-admin
   S3_SECRET_KEY=<MINIO_ROOT_PASSWORD from the VPS .env>
   S3_FORCE_PATH_STYLE=true
   ```

3. **Open the tunnel** (keep the window open; Ctrl+C stops it):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\rag-tunnel.ps1
   ```
   It prints the port map, runs `ssh -N` with `ExitOnForwardFailure=yes` and
   `ServerAliveInterval=20`, and restarts it 3 seconds after any drop or forward-bind failure. Options: `-Check` (test SSH + list local listeners, open nothing),
   `-Once` (single run), `-VpsHost`, `-VpsUser`, `-KeyPath`, `-ApiPort`, `-CallbackPort`.

4. **Start the API**: `cd api && npm run start:dev` (port 8084). The reverse tunnel target is
   this process; start it before uploading documents.

## Verification

```powershell
$tok = ((Get-Content api/.env | Where-Object { $_ -match '^RAG_SERVICE_TOKEN=' }) -replace '^RAG_SERVICE_TOKEN=','')
Invoke-RestMethod http://127.0.0.1:8090/internal/v1/health -Headers @{ Authorization = "Bearer $tok" }
(Invoke-WebRequest http://127.0.0.1:9000/minio/health/live -UseBasicParsing).StatusCode
```
```bash
# on the VPS: the worker -> local API callback path (must print 200)
docker exec orvia-rag-local-rag-1 python -c "import urllib.request as u; print(u.urlopen('http://host.docker.internal:18084/health', timeout=5).status)"
```

Then upload a document in the web admin (or API), **publish it** (`POST /documents/:id/access`
with e.g. a `school` rule - a document without rules is a draft and the RAG correctly refuses
to use it), and ask a question in a conversation. The version status goes
`pending -> segmentation -> available`; questions then return answers with `[n]` citations
(page + zone) or `notEnoughEvidence: true` with zero citations.

## Troubleshooting

- **`Warning: remote port forwarding failed for listen port 18084`** - the port is already
  bound on the VPS, usually by the `sshd-session` of a previous tunnel that dropped without
  closing. Find and kill that session: `sudo ss -ltnp | grep ':18084'`, then
  `sudo kill <pid>` (check with `sudo ps -o pid,user,etime,cmd -p <pid>` first: it is a
  leftover `sshd-session: ubuntu@notty`). Or free it by using another `-CallbackPort`.
- **`RAG_INDEXING_TIMEOUT` on a big PDF** - raise the worker timeouts / lower
  `RAG_EMBEDDING_BATCH_SIZE` as in step 4 above.
- **Questions always answer "not enough evidence"** - the document is a draft (no access
  rule), or the space/school in the access filter does not match the document's school.
- **Document stuck in `segmentation`** - the callback never reached the API: check the VPS
  callback URL, the UFW rule, and that the API is running on the port the reverse tunnel targets.
- **Local API can't reach RAG or MinIO** - the tunnel is not running; re-run the script.

The `.orvia-*` files (state/log of ad-hoc tunnel runs) and all `.env` files are git-ignored;
never commit the tunnel state, a keystore or an SSH private key.
