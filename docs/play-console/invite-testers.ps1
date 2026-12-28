<#
.SYNOPSIS
    Bulk pre-invites Google Play reviewer & closed-tester Gmail addresses into Orvia Academy on the live VPS.

.EXAMPLE
    .\docs\play-console\invite-testers.ps1 -Emails "orvia.play.review@gmail.com","tester1@gmail.com"

.EXAMPLE
    .\docs\play-console\invite-testers.ps1 -EmailsFile ".\testers.txt" -Role STUDENT
#>
[CmdletBinding()]
param(
    [string[]]$Emails = @(),
    [string]$EmailsFile = "",
    [ValidateSet("STUDENT", "STAFF")]
    [string]$Role = "STUDENT",
    [string]$SchoolId = "bf0c574c-a5fa-4aec-99fe-a12b18c2c38e",
    [string]$ApiUrl = "https://orvia-api.141.95.162.141.sslip.io",
    [string]$VpsHost = "ubuntu@141.95.162.141",
    [string]$AdminEmail = "",
    [string]$AdminPassword = "",
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$targets = [System.Collections.Generic.List[string]]::new()
foreach ($entry in $Emails) {
    foreach ($part in ($entry -split "[,;`r`n]+")) {
        $trimmed = $part.Trim().ToLowerInvariant()
        if ($trimmed -and -not $targets.Contains($trimmed)) { $targets.Add($trimmed) }
    }
}
if ($EmailsFile) {
    if (-not (Test-Path -LiteralPath $EmailsFile)) {
        throw "Emails file not found: $EmailsFile"
    }
    foreach ($line in Get-Content -LiteralPath $EmailsFile) {
        $clean = ($line -replace "#.*$", "").Trim().ToLowerInvariant()
        if ($clean -and -not $targets.Contains($clean)) { $targets.Add($clean) }
    }
}

if ($targets.Count -eq 0) {
    throw "Provide at least one email via -Emails or -EmailsFile."
}

if (-not $AdminEmail -or -not $AdminPassword) {
    $envLines = ssh $VpsHost "grep -E '^PLATFORM_ADMIN_(EMAIL|PASSWORD)=' /opt/orvia-api/.env"
    if ($LASTEXITCODE -ne 0 -or -not $envLines) {
        throw "Failed to read PLATFORM_ADMIN credentials from $VpsHost. Pass -AdminEmail and -AdminPassword explicitly."
    }
    foreach ($line in $envLines) {
        if ($line -match '^PLATFORM_ADMIN_EMAIL=(.+)$' -and -not $AdminEmail) {
            $AdminEmail = $matches[1].Trim().Trim('"').Trim("'")
        }
        elseif ($line -match '^PLATFORM_ADMIN_PASSWORD=(.+)$' -and -not $AdminPassword) {
            $AdminPassword = $matches[1].Trim().Trim('"').Trim("'")
        }
    }
}

$loginBody = @{ email = $AdminEmail; password = $AdminPassword } | ConvertTo-Json -Compress
$loginResp = Invoke-RestMethod -Method Post -Uri "$ApiUrl/auth/admin/login" -ContentType "application/json" -Body $loginBody
$headers = @{ Authorization = "Bearer $($loginResp.accessToken)" }

foreach ($email in $targets) {
    $localPart = ($email -split "@")[0]
    $fullName = (($localPart -split "[._-]+") | Where-Object { $_ } | ForEach-Object {
        $_.Substring(0, 1).ToUpperInvariant() + $_.Substring(1)
    }) -join " "
    if (-not $fullName) { $fullName = $email }

    if ($DryRun) {
        Write-Host "[DRY RUN] Would invite $email ($fullName) -> school=$SchoolId role=$Role"
        continue
    }

    $payload = @{
        email    = $email
        fullName = $fullName
        schoolId = $SchoolId
        role     = $Role
    } | ConvertTo-Json -Compress

    try {
        $res = Invoke-RestMethod -Method Post -Uri "$ApiUrl/identity/users/invite" -Headers $headers -ContentType "application/json" -Body $payload
        Write-Host "[INVITED] $email ($($res.id)) as $Role" -ForegroundColor Green
    }
    catch {
        $statusCode = $null
        if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
            $statusCode = [int]$_.Exception.Response.StatusCode
        }
        if ($statusCode -eq 409) {
            Write-Host "[ALREADY EXISTS] $email" -ForegroundColor Yellow
        }
        else {
            Write-Error "Failed to invite $email (HTTP $statusCode): $_"
        }
    }
}
