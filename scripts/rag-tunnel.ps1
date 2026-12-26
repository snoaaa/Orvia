<#
.SYNOPSIS
  Opens the SSH tunnel between this machine (local API + web + mobile) and the RAG stack
  running on the VPS, and keeps it alive (auto-restart on drop).

.DESCRIPTION
  The VPS hosts only the RAG stack (rag :8090, rag-worker, bge-m3-embedder, MySQL, Redis,
  Qdrant, MinIO :9000/:9001). The NestJS API runs locally on this machine (:8084) and needs
  two directions of traffic:

    PC -> VPS   local forward   127.0.0.1:8090 -> VPS rag
                                127.0.0.1:9000 -> VPS MinIO (S3 endpoint used by the API)
                                127.0.0.1:9001 -> VPS MinIO console
    VPS -> PC   reverse forward VPS 0.0.0.0:18084 -> this PC 127.0.0.1:8084 (the API)
                (the rag-worker posts document/version status callbacks here; the VPS
                 env RAG_BACKEND_CALLBACK_URL must be http://host.docker.internal:18084)

  One-time VPS prerequisites (see docs/decisions/rag-local-tunnel.md):
    - /etc/ssh/sshd_config: GatewayPorts clientspecified  (and PermitListen 18084 or any)
    - ufw allow proto tcp from <compose network subnet> to any port 18084
    - /opt/orvia-rag/.env: RAG_BACKEND_CALLBACK_URL=http://host.docker.internal:18084
      then: docker compose -f compose.yaml -f compose.vps.yaml up -d rag rag-worker

  The script uses a dedicated SSH key (default ~/.ssh/orvia_agent). If it does not exist it
  is created and the script prints the public key + the commands to run on the VPS to
  authorize it. Later runs are password-less.

.PARAMETER Check
  Do not open the tunnel: only test key-based SSH access and report which local tunnel ports
  are currently listening.

.PARAMETER Once
  Open the tunnel once and exit when it drops (no auto-restart loop).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\rag-tunnel.ps1
  Leave the window open (it shows "tunnel open ..."; Ctrl+C stops it).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\rag-tunnel.ps1 -Check
#>
param(
  [string]$VpsHost = '141.95.162.141',
  [string]$VpsUser = 'ubuntu',
  [string]$KeyPath = (Join-Path $HOME '.ssh\orvia_agent'),
  [int]$RagPort = 8090,
  [int]$MinioPort = 9000,
  [int]$MinioConsolePort = 9001,
  [int]$CallbackPort = 18084,
  [int]$ApiPort = 8084,
  [switch]$Check,
  [switch]$Once
)

$ErrorActionPreference = 'Continue'

function Write-Info([string]$Message) { Write-Host "[rag-tunnel] $Message" }
function Write-Advice([string]$Message) { Write-Host "[rag-tunnel] $Message" -ForegroundColor Yellow }

$sshCommand = Get-Command ssh -ErrorAction SilentlyContinue
if (-not $sshCommand) {
  Write-Advice 'ssh.exe was not found. Install the Windows OpenSSH client (Settings > Apps > Optional features > OpenSSH Client).'
  exit 1
}

# ---------------------------------------------------------------------------
# 1) Dedicated SSH key
# ---------------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $KeyPath)) {
  Write-Info "SSH key not found at $KeyPath - creating a dedicated ed25519 key (no passphrase)."
  $keyDir = Split-Path -Parent $KeyPath
  if (-not (Test-Path -LiteralPath $keyDir)) { New-Item -ItemType Directory -Path $keyDir -Force | Out-Null }
  & ssh-keygen -t ed25519 -f $KeyPath -N '""' -C 'orvia-rag-tunnel' | Out-Null
  if (-not (Test-Path -LiteralPath $KeyPath)) {
    Write-Advice "Could not create the key at $KeyPath."
    exit 1
  }
}

$publicKey = (Get-Content -LiteralPath "$KeyPath.pub" -Raw).Trim()

# ---------------------------------------------------------------------------
# 2) Key-based SSH access to the VPS
# ---------------------------------------------------------------------------
$target = "$($VpsUser)@$($VpsHost)"
Write-Info "Testing key-based SSH access to $target ..."
$sshOk = $false
for ($attempt = 1; $attempt -le 3 -and -not $sshOk; $attempt++) {
  & ssh -i $KeyPath -o BatchMode=yes -o ConnectTimeout=12 -o StrictHostKeyChecking=accept-new $target "true" 2>$null | Out-Null
  $sshOk = ($LASTEXITCODE -eq 0)
  if (-not $sshOk) { Start-Sleep -Seconds 3 }
}

if (-not $sshOk) {
  Write-Advice 'SSH with the key failed. Authorize this public key on the VPS (once):'
  Write-Host ''
  Write-Host "  ssh $target"
  Write-Host '  mkdir -p ~/.ssh'
  Write-Host '  chmod 700 ~/.ssh'
  Write-Host "  echo '$publicKey' >> ~/.ssh/authorized_keys"
  Write-Host '  chmod 600 ~/.ssh/authorized_keys'
  Write-Host ''
  Write-Advice 'Then run this script again.'
  exit 1
}
Write-Info "SSH key OK for $target."

# ---------------------------------------------------------------------------
# 3) -Check: report the local tunnel endpoints
# ---------------------------------------------------------------------------
if ($Check) {
  Write-Info 'Local tunnel endpoints:'
  foreach ($port in @($RagPort, $MinioPort, $MinioConsolePort)) {
    $listening = $false
    try { $listening = [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) } catch {}
    Write-Host ("  {0,5} {1}" -f $port, $(if ($listening) { 'listening' } else { 'not listening' }))
  }
  $apiListening = $false
  try { $apiListening = [bool](Get-NetTCPConnection -LocalPort $ApiPort -State Listen -ErrorAction SilentlyContinue) } catch {}
  Write-Host ("  {0,5} {1}  (local API, reverse tunnel target)" -f $ApiPort, $(if ($apiListening) { 'listening' } else { 'not listening - start api: npm run start:dev' }))
  Write-Info "Run without -Check to open the tunnel (VPS $CallbackPort -> local $ApiPort)."
  exit 0
}

# ---------------------------------------------------------------------------
# 4) Local API hint (the reverse forward targets it)
# ---------------------------------------------------------------------------
$apiListening = $false
try { $apiListening = [bool](Get-NetTCPConnection -LocalPort $ApiPort -State Listen -ErrorAction SilentlyContinue) } catch {}
if (-not $apiListening) {
  Write-Advice "Local API is not listening on $ApiPort yet. The tunnel still opens; start the API (cd api; npm run start:dev) before uploading documents, otherwise callbacks fail."
}

# ---------------------------------------------------------------------------
# 5) Open the tunnel (keep-alive + auto-restart)
# ---------------------------------------------------------------------------
$sshArgs = @(
  '-N', '-i', $KeyPath,
  '-o', 'BatchMode=yes',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'ServerAliveInterval=20',
  '-o', 'ServerAliveCountMax=3',
  '-o', 'ConnectTimeout=15',
  '-L', "127.0.0.1:$($RagPort):127.0.0.1:$($RagPort)",
  '-L', "127.0.0.1:$($MinioPort):127.0.0.1:$($MinioPort)",
  '-L', "127.0.0.1:$($MinioConsolePort):127.0.0.1:$($MinioConsolePort)",
  '-R', "0.0.0.0:$($CallbackPort):127.0.0.1:$($ApiPort)",
  $target
)

Write-Info "Opening tunnel: local $RagPort -> VPS rag, local $MinioPort/$MinioConsolePort -> VPS MinIO, VPS :$CallbackPort -> local :$ApiPort"
Write-Info 'Leave this window open (Ctrl+C stops the tunnel).'
if ($Once) {
  & ssh @sshArgs
  exit $LASTEXITCODE
}

while ($true) {
  & ssh @sshArgs
  $code = $LASTEXITCODE
  Write-Advice "ssh exited with code $code - reconnecting in 3 s (Ctrl+C to stop)."
  Start-Sleep -Seconds 3
}
