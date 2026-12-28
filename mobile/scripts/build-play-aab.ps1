param(
  [string]$ApiUrl = "",
  [string]$GoogleWebClientId = "797083439604-e83554drlntk5kb08ejjpmj2ls29uv94.apps.googleusercontent.com",
  [switch]$CleanPrebuild,
  [switch]$SkipPrebuild,
  [string]$OutputPath = ""
)

$ErrorActionPreference = "Stop"

$mobileDir = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent $mobileDir
if ([string]::IsNullOrWhiteSpace($OutputPath)) {
  $OutputPath = Join-Path $repoRoot "docs\play-console\build\orvia-release.aab"
}

function Get-JavaMajor([string]$JavaHome) {
  if ([string]::IsNullOrWhiteSpace($JavaHome)) { return 0 }
  $javaExe = Join-Path $JavaHome "bin\java.exe"
  if (-not (Test-Path $javaExe)) { return 0 }
  $ver = (Get-Item $javaExe).VersionInfo.ProductVersion
  if ($ver -match '^(\d+)') { return [int]$matches[1] }
  return 0
}

if ((Get-JavaMajor $env:JAVA_HOME) -lt 17) {
  $candidates = @(
    "C:\Program Files\Java\jdk-21.0.11",
    "C:\Program Files\Android\Android Studio\jbr"
  ) + (Get-ChildItem "C:\Program Files\Java\jdk-*" -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object { $_.FullName })
  foreach ($candidate in $candidates) {
    if ((Get-JavaMajor $candidate) -ge 17) {
      $env:JAVA_HOME = $candidate
      break
    }
  }
}
if ((Get-JavaMajor $env:JAVA_HOME) -lt 17) {
  throw "Gradle requires JDK 17 or later, but JAVA_HOME is '$($env:JAVA_HOME)'. Install JDK 17/21 or set JAVA_HOME."
}
Write-Host "[orvia] Using JAVA_HOME=$($env:JAVA_HOME)"
$env:Path = (Join-Path $env:JAVA_HOME "bin") + ";" + $env:Path

if (-not $env:ANDROID_HOME -and (Test-Path "D:\Android\Sdk")) {
  $env:ANDROID_HOME = "D:\Android\Sdk"
  $env:ANDROID_SDK_ROOT = "D:\Android\Sdk"
}

$propsPath = Join-Path $mobileDir "keystore.properties"
if (-not (Test-Path $propsPath) -and -not $env:ORVIA_UPLOAD_STORE_FILE) {
  throw "Missing signing config: expected $propsPath (or ORVIA_UPLOAD_* env vars)."
}

$env:EAS_BUILD_PROFILE = "production"
$env:EXPO_PUBLIC_ALLOW_CLEARTEXT = "false"
if (-not [string]::IsNullOrWhiteSpace($GoogleWebClientId)) {
  $env:EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID = $GoogleWebClientId
}
if (-not [string]::IsNullOrWhiteSpace($ApiUrl)) {
  $env:EXPO_PUBLIC_API_URL = $ApiUrl
  Write-Host "[orvia] Using EXPO_PUBLIC_API_URL=$ApiUrl"
} elseif ($env:EXPO_PUBLIC_API_URL) {
  Write-Host "[orvia] Using existing EXPO_PUBLIC_API_URL=$($env:EXPO_PUBLIC_API_URL)"
} else {
  Write-Warning "[orvia] EXPO_PUBLIC_API_URL is not set; bundle will fall back to mobile/src/config/env.ts default."
}

Push-Location $mobileDir
try {
  if (-not $SkipPrebuild) {
    $prebuildArgs = @("expo", "prebuild", "--platform", "android")
    if ($CleanPrebuild) {
      $prebuildArgs += "--clean"
    }
    Write-Host "[orvia] Running npx $($prebuildArgs -join ' ')..."
    & npx @prebuildArgs
    if ($LASTEXITCODE -ne 0) {
      throw "expo prebuild failed with exit code $LASTEXITCODE"
    }
  }

  $androidDir = Join-Path $mobileDir "android"
  $gradleArgs = @("bundleRelease", "--no-daemon")

  $initScriptPath = $null
  if ($env:ANDROID_HOME) {
    $platformsDir = Join-Path $env:ANDROID_HOME "platforms"
    $sdk37Exists = [bool](Get-ChildItem $platformsDir -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^android-37(?:\.|$)' } |
      Select-Object -First 1)
    $ndk27Exists = Test-Path (Join-Path $env:ANDROID_HOME "ndk\27.1.12297006")
    $fallbackSdk = $null
    $fallbackNdk = $null

    if (-not $sdk37Exists) {
      $installedSdk = Get-ChildItem $platformsDir -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^android-(\d+)' } |
        Sort-Object { [int]$matches[1] } -Descending |
        Select-Object -First 1
      if ($installedSdk -and ($installedSdk.Name -match '^android-(\d+)')) {
        $fallbackSdk = [int]$matches[1]
      }
    }

    if (-not $ndk27Exists) {
      $installedNdk = Get-ChildItem (Join-Path $env:ANDROID_HOME "ndk") -Directory -ErrorAction SilentlyContinue |
        Where-Object { Test-Path (Join-Path $_.FullName "source.properties") } |
        Sort-Object Name -Descending |
        Select-Object -First 1
      if ($installedNdk) {
        $fallbackNdk = $installedNdk.Name
      }
    }

    if ($fallbackSdk -or $fallbackNdk -or $true) {
      $initScriptPath = Join-Path $env:TEMP "orvia-local-sdk.init.gradle"
      $extLines = @()
      if ($fallbackSdk) {
        $extLines += "        compileSdkVersion = $fallbackSdk"
      }
      if ($fallbackNdk) {
        $extLines += "        ndkVersion = `"$fallbackNdk`""
        $env:ORG_GRADLE_PROJECT_ndkVersion = $fallbackNdk
      }
      @(
        'allprojects { proj ->'
        '    ext {'
        $extLines
        '    }'
        '    def nativeDirs = ["nitro", "reanimated", "worklets", "screens", "gesture-handler", "expo-modules-core", "expo-sqlite"]'
        '    if (proj.name == "app" || nativeDirs.any { proj.name.contains(it) }) {'
        '        ["com.android.library", "com.android.application"].each { pluginId ->'
        '            proj.plugins.withId(pluginId) {'
        '                def androidExt = proj.extensions.findByName("android")'
        '                if (androidExt != null) {'
        '                    def stageRoot = (proj.name == "app") ? new File(System.getProperty("user.home"), ".ox/a") : new File(System.getenv("TEMP") ?: "C:/Temp", "ox/" + Integer.toHexString(proj.path.hashCode()))'
        '                    def objMax = (proj.name == "app") ? 250 : 220'
        '                    androidExt.externalNativeBuild {'
        '                        cmake {'
        '                            buildStagingDirectory = stageRoot'
        '                            if (proj.name == "app") { version = "4.1.2" }'
        '                        }'
        '                    }'
        '                    androidExt.defaultConfig { externalNativeBuild { cmake { arguments "-DCMAKE_OBJECT_PATH_MAX=${objMax}" } } }'
        '                }'
        '            }'
        '        }'
        '    }'
        '}'
      ) | Set-Content -Path $initScriptPath -Encoding ASCII
      $gradleArgs += @("--init-script", $initScriptPath)
      $sdkLabel = if ($fallbackSdk) { "$fallbackSdk" } else { "default(37)" }
      $ndkLabel = if ($fallbackNdk) { "$fallbackNdk" } else { "default" }
      Write-Host "[orvia] Using local Android SDK/NDK override (compileSdk=$sdkLabel, ndk=$ndkLabel) with short CMake staging dir"
    }
  }

  Push-Location $androidDir
  try {
    Write-Host "[orvia] Building signed release Android App Bundle..."
    & .\gradlew.bat @gradleArgs
    if ($LASTEXITCODE -ne 0) {
      throw "Gradle bundleRelease failed with exit code $LASTEXITCODE"
    }
  } finally {
    if ($initScriptPath -and (Test-Path $initScriptPath)) {
      Remove-Item $initScriptPath -Force -ErrorAction SilentlyContinue
    }
    Pop-Location
  }

  $builtAab = Join-Path $androidDir "app\build\outputs\bundle\release\app-release.aab"
  if (-not (Test-Path $builtAab)) {
    throw "Expected AAB was not generated at $builtAab"
  }

  $outDir = Split-Path -Parent $OutputPath
  if (-not (Test-Path $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
  }
  Copy-Item -Path $builtAab -Destination $OutputPath -Force

  $jarsigner = Join-Path $env:JAVA_HOME "bin\jarsigner.exe"
  if (Test-Path $jarsigner) {
    $verifyOut = & $jarsigner -verify $OutputPath 2>&1
    if ($LASTEXITCODE -ne 0 -or -not ($verifyOut -match 'jar verified')) {
      throw "jarsigner verification failed for $OutputPath`: $verifyOut"
    }
  }
  $keytool = Join-Path $env:JAVA_HOME "bin\keytool.exe"
  if (Test-Path $keytool) {
    $certOut = & $keytool -printcert -jarfile $OutputPath 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0 -or $certOut -match 'Android Debug') {
      throw "AAB certificate check failed or used debug keystore for $OutputPath"
    }
  }

  $info = Get-Item $OutputPath
  $sha256 = (Get-FileHash -Path $OutputPath -Algorithm SHA256).Hash
  Write-Host "[orvia] Signed AAB ready: $OutputPath ($([Math]::Round($info.Length / 1MB, 2)) MB)"
  Write-Host "[orvia] AAB SHA256: $sha256"
} finally {
  Pop-Location
}
