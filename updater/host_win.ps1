# Chrome Native Messaging Host for Langfuse Agent Trace Viewer (Windows, zero external dependencies)
# Strictly scoped to its own parent extension directory; preserves config.local.json and .git.

$ErrorActionPreference = 'Stop'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$Stdin = [Console]::OpenStandardInput()
$Stdout = [Console]::OpenStandardOutput()

function Read-ExactBytes([System.IO.Stream]$Stream, [int]$Count) {
  $buf = New-Object byte[] $Count
  $offset = 0
  while ($offset -lt $Count) {
    $read = $Stream.Read($buf, $offset, $Count - $offset)
    if ($read -le 0) { return $null }
    $offset += $read
  }
  return $buf
}

function Read-NativeMessage {
  $lenBytes = Read-ExactBytes $Stdin 4
  if ($null -eq $lenBytes) { return $null }
  $len = [BitConverter]::ToInt32($lenBytes, 0)
  if ($len -le 0 -or $len -gt 1048576) {
    throw "Invalid native message length: $len"
  }
  $payloadBytes = Read-ExactBytes $Stdin $len
  if ($null -eq $payloadBytes) { return $null }
  $jsonText = $Utf8NoBom.GetString($payloadBytes)
  return ($jsonText | ConvertFrom-Json)
}

function Send-NativeMessage($Obj) {
  $json = $Obj | ConvertTo-Json -Compress -Depth 6
  $bytes = $Utf8NoBom.GetBytes($json)
  $lenBytes = [BitConverter]::GetBytes([uint32]$bytes.Length)
  $Stdout.Write($lenBytes, 0, 4)
  $Stdout.Write($bytes, 0, $bytes.Length)
  $Stdout.Flush()
}

function Get-ManifestVersion([string]$Dir) {
  $mPath = Join-Path $Dir 'manifest.json'
  if (-not (Test-Path -LiteralPath $mPath)) { return '' }
  try {
    $m = Get-Content -LiteralPath $mPath -Raw -Encoding UTF8 | ConvertFrom-Json
    return [string]$m.version
  } catch {
    return ''
  }
}

function Invoke-ProcessQuiet([string]$FileName, [string[]]$ArgsList, [string]$WorkDir, [int]$TimeoutMs = 25000) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FileName
  $psi.WorkingDirectory = $WorkDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables['GIT_TERMINAL_PROMPT'] = '0'
  $psi.EnvironmentVariables['GCM_INTERACTIVE'] = 'never'
  $psi.EnvironmentVariables['GIT_SSH_COMMAND'] = 'ssh -o BatchMode=yes -o ConnectTimeout=12'
  $escaped = $ArgsList | ForEach-Object {
    if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
  }
  $psi.Arguments = ($escaped -join ' ')
  $proc = [System.Diagnostics.Process]::Start($psi)
  # Read stdout & stderr asynchronously in parallel to prevent classic pipe-buffer deadlocks
  $outTask = $proc.StandardOutput.ReadToEndAsync()
  $errTask = $proc.StandardError.ReadToEndAsync()
  $exited = $proc.WaitForExit($TimeoutMs)
  if (-not $exited) {
    try { $proc.Kill() } catch {}
    return @{
      ExitCode = -1
      Stdout = ''
      Stderr = "Process timed out after ${TimeoutMs}ms"
    }
  }
  [void][System.Threading.Tasks.Task]::WaitAll(@($outTask, $errTask), 3000)
  return @{
    ExitCode = $proc.ExitCode
    Stdout = if ($outTask.IsCompleted) { $outTask.Result.Trim() } else { '' }
    Stderr = if ($errTask.IsCompleted) { $errTask.Result.Trim() } else { '' }
  }
}

function Test-ProtectedRelativePath([string]$RelPath) {
  $norm = ($RelPath -replace '\\', '/').TrimStart('/')
  if ($norm -match '^(?i)\.git(/|$)') { return $true }
  if ($norm -match '^(?i)config\.local\.json$') { return $true }
  if ($norm -match '(?i)\.local\.json$') { return $true }
  if ($norm -match '^(?i)\.env(\.|$)') { return $true }
  if ($norm -match '^(?i)updater/host_manifest\.json$') { return $true }
  if ($norm -match '^(?i)updater/.*\.log$') { return $true }
  return $false
}

function Update-ViaGit([string]$ExtDir, [string]$Branch) {
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if (-not $gitCmd) { return $null }
  if (-not (Test-Path -LiteralPath (Join-Path $ExtDir '.git'))) { return $null }

  $fetch = Invoke-ProcessQuiet $gitCmd.Source @('fetch', 'origin', $Branch) $ExtDir
  if ($fetch.ExitCode -ne 0) {
    return $null
  }

  $pull = Invoke-ProcessQuiet $gitCmd.Source @('pull', '--ff-only', 'origin', $Branch) $ExtDir
  if ($pull.ExitCode -ne 0) {
    # Fallback for amended/rebased remote history (does NOT touch .gitignored config.local.json)
    $reset = Invoke-ProcessQuiet $gitCmd.Source @('reset', '--hard', "origin/$Branch") $ExtDir
    if ($reset.ExitCode -ne 0) {
      return $null
    }
  }

  $shaRes = Invoke-ProcessQuiet $gitCmd.Source @('rev-parse', 'HEAD') $ExtDir
  $msgRes = Invoke-ProcessQuiet $gitCmd.Source @('log', '-1', '--format=%s') $ExtDir
  $sha = $shaRes.Stdout
  return @{
    method = 'git'
    sha = $sha
    shortSha = if ($sha.Length -ge 7) { $sha.Substring(0, 7) } else { $sha }
    message = $msgRes.Stdout
  }
}

function Update-ViaZip([string]$ExtDir, [string]$Repo, [string]$Branch) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $tmpId = [Guid]::NewGuid().ToString('N')
  $zipPath = Join-Path $env:TEMP "lf-ext-upd-$tmpId.zip"
  $extractDir = Join-Path $env:TEMP "lf-ext-upd-$tmpId"

  try {
    $url = "https://github.com/$Repo/archive/refs/heads/$Branch.zip"
    Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing -TimeoutSec 60 | Out-Null
    Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force | Out-Null

    $rootCandidate = Get-ChildItem -LiteralPath $extractDir -Directory | Where-Object {
      Test-Path -LiteralPath (Join-Path $_.FullName 'manifest.json')
    } | Select-Object -First 1

    if ($null -eq $rootCandidate) {
      throw 'Downloaded ZIP does not contain manifest.json'
    }

    $srcRoot = $rootCandidate.FullName
    $copiedCount = 0
    $files = Get-ChildItem -LiteralPath $srcRoot -Recurse -File
    foreach ($f in $files) {
      $rel = $f.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
      if (Test-ProtectedRelativePath $rel) { continue }
      $dest = Join-Path $ExtDir $rel
      $destParent = Split-Path -Parent $dest
      if (-not (Test-Path -LiteralPath $destParent)) {
        New-Item -ItemType Directory -Path $destParent -Force | Out-Null
      }
      try {
        Copy-Item -LiteralPath $f.FullName -Destination $dest -Force | Out-Null
        $copiedCount++
      } catch {
        if ($rel -notmatch '(?i)^updater[\\/]host_win\.cmd$') {
          throw
        }
      }
    }

    return @{
      method = 'zip'
      sha = ''
      shortSha = ''
      copiedFiles = $copiedCount
      message = "Synced $copiedCount files from GitHub ZIP ($Repo@$Branch)"
    }
  } finally {
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue | Out-Null }
    if (Test-Path -LiteralPath $extractDir) { Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue | Out-Null }
  }
}

try {
  $ExtDir = Split-Path -Parent $PSScriptRoot
  if (-not (Test-Path -LiteralPath (Join-Path $ExtDir 'manifest.json'))) {
    Send-NativeMessage @{ ok = $false; error = "Extension manifest.json not found in $ExtDir" }
    exit 0
  }

  $req = Read-NativeMessage
  if ($null -eq $req) { exit 0 }

  $action = [string]$req.action
  $hasGit = [bool]((Test-Path -LiteralPath (Join-Path $ExtDir '.git')) -and (Get-Command git -ErrorAction SilentlyContinue))

  if ($action -eq 'ping') {
    Send-NativeMessage @{
      ok = $true
      installed = $true
      platform = 'win32'
      mode = if ($hasGit) { 'git' } else { 'zip' }
      extDir = $ExtDir
      currentVersion = (Get-ManifestVersion $ExtDir)
    }
    exit 0
  }

  if ($action -eq 'update') {
    $repo = if ($req.githubRepo) { [string]$req.githubRepo } else { 'maliooo/langfuse-agent-trace-ext' }
    $branch = if ($req.branch) { [string]$req.branch } else { 'main' }

    if ($repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') {
      Send-NativeMessage @{ ok = $false; error = "Invalid githubRepo: $repo" }
      exit 0
    }
    if ($branch -notmatch '^[A-Za-z0-9_./-]+$' -or $branch.Contains('..')) {
      Send-NativeMessage @{ ok = $false; error = "Invalid branch: $branch" }
      exit 0
    }

    $prevVer = Get-ManifestVersion $ExtDir
    $result = Update-ViaGit $ExtDir $branch
    if ($null -eq $result) {
      $result = Update-ViaZip $ExtDir $repo $branch
    }
    $newVer = Get-ManifestVersion $ExtDir

    Send-NativeMessage @{
      ok = $true
      method = $result.method
      previousVersion = $prevVer
      newVersion = $newVer
      sha = $result.sha
      shortSha = $result.shortSha
      message = $result.message
      extDir = $ExtDir
    }
    exit 0
  }

  Send-NativeMessage @{ ok = $false; error = "Unknown action: $action" }
} catch {
  Send-NativeMessage @{ ok = $false; error = $_.Exception.Message }
}
