$ErrorActionPreference = 'Stop'

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
Set-Location $repoRoot

Write-Host '=== [1/6] Verify version sync & Windows WebView2 config ==='
$tauriConf = Get-Content -Raw 'src-tauri/tauri.conf.json' | ConvertFrom-Json
$winConf = Get-Content -Raw 'src-tauri/tauri.windows.conf.json' | ConvertFrom-Json
$webPkg = Get-Content -Raw 'web/package.json' | ConvertFrom-Json
$sidecarPkg = Get-Content -Raw 'sidecar/package.json' | ConvertFrom-Json

$ver = [string]$tauriConf.version
if ([string]$tauriConf.bundle.windows.wix.version -ne "$ver.0") {
  throw "WiX version mismatch: $($tauriConf.bundle.windows.wix.version) != $ver.0"
}
if ([string]$webPkg.version -ne $ver) {
  throw "web/package.json version mismatch: $($webPkg.version) != $ver"
}
if ([string]$sidecarPkg.version -ne $ver) {
  throw "sidecar/package.json version mismatch: $($sidecarPkg.version) != $ver"
}
if ([string]$winConf.bundle.windows.webviewInstallMode.type -ne 'downloadBootstrapper') {
  throw "tauri.windows.conf.json webviewInstallMode must be downloadBootstrapper (got $($winConf.bundle.windows.webviewInstallMode.type))"
}
Write-Host "Version $ver aligned; webviewInstallMode = downloadBootstrapper"

Write-Host '=== [2/6] Build, test & bundle Sidecar ==='
pnpm -C sidecar build
if ($LASTEXITCODE -ne 0) { throw 'sidecar build failed' }
pnpm -C sidecar test
if ($LASTEXITCODE -ne 0) { throw 'sidecar test failed' }
pnpm -C sidecar run build:bundle
if ($LASTEXITCODE -ne 0) { throw 'sidecar bundle failed' }

$requiredDist = @(
  'sidecar/dist/node.exe',
  'sidecar/dist/server.mjs',
  'sidecar/dist/mcp-server.mjs',
  'sidecar/dist/schema.sql',
  'sidecar/dist/node_modules/better-sqlite3'
)
foreach ($rel in $requiredDist) {
  if (-not (Test-Path (Join-Path $repoRoot $rel))) {
    throw "Missing required bundled artifact: $rel"
  }
}

Write-Host '=== [3/6] Smoke-test bundled node.exe + \\?\ verbatim path + CORS + zero DEP0190 ==='
$smokePort = 17899
$smokeDb = Join-Path $env:TEMP "ml_verify_smoke_$([System.Diagnostics.Process]::GetCurrentProcess().Id).db"
$smokeOut = Join-Path $env:TEMP 'ml_verify_smoke.out.log'
$smokeErr = Join-Path $env:TEMP 'ml_verify_smoke.err.log'
Remove-Item "$smokeDb*", $smokeOut, $smokeErr -Force -ErrorAction SilentlyContinue

$nodeExe = Join-Path $repoRoot 'sidecar\dist\node.exe'
$verbatimServer = "\\?\$repoRoot\sidecar\dist\server.mjs"
$prevPort = $env:PORT
$prevDb = $env:OPENTAKE_STUDIO_DB
$env:PORT = [string]$smokePort
$env:OPENTAKE_STUDIO_DB = $smokeDb
$proc = $null
try {
  $proc = Start-Process -FilePath $nodeExe -ArgumentList "`"$verbatimServer`"" -WorkingDirectory (Join-Path $repoRoot 'sidecar') -NoNewWindow -PassThru -RedirectStandardOutput $smokeOut -RedirectStandardError $smokeErr
  $ok = $false
  for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 300
    if ($proc.HasExited) { break }
    try {
      $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$smokePort/api/health" -Headers @{ Origin = 'http://tauri.localhost' } -UseBasicParsing -TimeoutSec 2
      if ($resp.StatusCode -eq 200) {
        $acao = [string]$resp.Headers['Access-Control-Allow-Origin']
        if ($acao -ne 'http://tauri.localhost') {
          throw "Unexpected Access-Control-Allow-Origin: $acao"
        }
        $body = $resp.Content | ConvertFrom-Json
        if ([string]$body.version -ne $ver) {
          throw "Health version $($body.version) != $ver"
        }
        $ok = $true
        Write-Host "Smoke test OK: HTTP 200, ACAO=$acao, version=$($body.version)"
        break
      }
    } catch {}
  }
  if (-not $ok) {
    $errText = if (Test-Path $smokeErr) { Get-Content -Raw $smokeErr } else { '' }
    throw "Bundled Sidecar smoke test failed (exit=$($proc.ExitCode)): $errText"
  }
  if (Test-Path $smokeErr) {
    $stderrText = Get-Content -Raw $smokeErr
    if ($stderrText -match 'DEP0190') {
      throw "Detected DEP0190 warning in Sidecar stderr:`n$stderrText"
    }
  }
} finally {
  if ($proc -and -not $proc.HasExited) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  }
  if ($null -eq $prevPort) { Remove-Item Env:PORT -ErrorAction SilentlyContinue } else { $env:PORT = $prevPort }
  if ($null -eq $prevDb) { Remove-Item Env:OPENTAKE_STUDIO_DB -ErrorAction SilentlyContinue } else { $env:OPENTAKE_STUDIO_DB = $prevDb }
  Remove-Item "$smokeDb*", $smokeOut, $smokeErr -Force -ErrorAction SilentlyContinue
}

Write-Host '=== [4/6] Run Web tests ==='
pnpm -C web test
if ($LASTEXITCODE -ne 0) { throw 'web test failed' }

Write-Host '=== [5/6] Run Web production build & check Vite warnings ==='
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$webBuildLines = & pnpm -C web build 2>&1
$webBuildExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
$webBuildLines | ForEach-Object { Write-Host $_ }
if ($webBuildExit -ne 0) { throw 'web build failed' }
if (($webBuildLines -join "`n") -match 'INEFFECTIVE_DYNAMIC_IMPORT') {
  throw 'Detected INEFFECTIVE_DYNAMIC_IMPORT warning in web build'
}

Write-Host '=== [6/6] Run Rust cargo check ==='
cargo check --manifest-path src-tauri/Cargo.toml
if ($LASTEXITCODE -ne 0) { throw 'cargo check failed' }

Write-Host "ALL CHECKS PASSED for MagicLight AI v$ver"
