# Companion for the desktop launcher (startup .bat):
# waits until the local OpenTV server reports healthy, then opens the web UI
# in the default browser. Pure ASCII so Windows PowerShell 5.1 reads it safely.
#
#   -Probe : if the server is already running, open the UI and exit 0; else exit 1.
#   default: poll /api/health, open the UI once ready (or exit 1 after timeout).
param(
  [switch]$Probe,
  [int]$TimeoutSeconds = 150
)

$port = 41730
if ($env:PORT -and ($env:PORT -match '^\d+$')) { $port = [int]$env:PORT }
$base = "http://127.0.0.1:$port"

function Test-ServerReady {
  try {
    $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 2
    return [bool]($health -and $health.ok)
  } catch {
    return $false
  }
}

if (Test-ServerReady) {
  # The browser is a convenience: a session that cannot open one (hidden, remote) must still
  # report "already running" so the launcher never starts a second server on a taken port.
  try {
    $reuse = 'D:\脚本管家\tools\open-or-refresh-web.ps1'
    if (Test-Path -LiteralPath $reuse) {
      & powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File $reuse -Url $base | Out-Null
    } else {
      Start-Process $base
    }
  } catch { }
  exit 0
}
if ($Probe) { exit 1 }

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
  if (Test-ServerReady) {
    try {
    $reuse = 'D:\脚本管家\tools\open-or-refresh-web.ps1'
    if (Test-Path -LiteralPath $reuse) {
      & powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File $reuse -Url $base | Out-Null
    } else {
      Start-Process $base
    }
  } catch { }
    exit 0
  }
  Start-Sleep -Milliseconds 1200
}
exit 1