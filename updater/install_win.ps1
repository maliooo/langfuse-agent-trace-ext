$ErrorActionPreference = 'Stop'

$ExtDir = Split-Path -Parent $PSScriptRoot
$ManifestFile = Join-Path $ExtDir 'manifest.json'
if (-not (Test-Path -LiteralPath $ManifestFile)) {
  Write-Host "[ERROR] manifest.json not found in $ExtDir" -ForegroundColor Red
  exit 1
}

$m = Get-Content -LiteralPath $ManifestFile -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $m.key) {
  Write-Host '[ERROR] manifest.json is missing deterministic key field' -ForegroundColor Red
  exit 1
}

$der = [Convert]::FromBase64String([string]$m.key)
$sha = [System.Security.Cryptography.SHA256]::Create().ComputeHash($der)
$extId = -join (0..15 | ForEach-Object {
  [char](97 + ($sha[$_] -shr 4)) + [char](97 + ($sha[$_] -band 15))
})

$hostCmd = Join-Path $ExtDir 'updater\host_win.cmd'
$hostManifestPath = Join-Path $ExtDir 'updater\host_manifest.json'
$hostName = 'com.langfuse_trace_ext.updater'

$hostObj = [ordered]@{
  name            = $hostName
  description     = 'Local GitHub one-click updater for Langfuse Agent Trace Viewer'
  path            = $hostCmd
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$extId/")
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($hostManifestPath, ($hostObj | ConvertTo-Json -Depth 4), $utf8NoBom)

$regPaths = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName",
  "HKCU:\Software\Chromium\NativeMessagingHosts\$hostName",
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$hostName"
)
foreach ($rp in $regPaths) {
  New-Item -Path $rp -Force | Out-Null
  Set-ItemProperty -Path $rp -Name '(Default)' -Value $hostManifestPath
}

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  Langfuse Agent Trace Viewer - One-Click Updater Installer' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host "[OK] Extension Dir : $ExtDir" -ForegroundColor Green
Write-Host "[OK] Extension ID  : $extId" -ForegroundColor Green
Write-Host "[OK] Host Manifest : $hostManifestPath" -ForegroundColor Green
Write-Host '[OK] Registered for Chrome / Edge / Chromium / Brave (HKCU, no admin required).' -ForegroundColor Green
Write-Host ''
Write-Host 'Registration succeeded! You can now click One-Click Update inside Chrome.' -ForegroundColor Green
