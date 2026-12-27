# Keeps the local OpenTV canvas server alive for the whole session.
#
# Why: the whole UI is served by this one process. Whenever it is down, a browser tab that
# reloads (session restore after login, F5, the assistant rebuilding the web bundle) lands on
# Chromium's own "connection refused" page, which no page script can clear. Booting once at
# login is not enough - a crash, a manual kill or a port clash leaves it dead until the next
# login. This watchdog re-starts it within seconds and stays a single instance itself.
#
#   powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File scripts\watch-opentv.ps1
#
# Pure ASCII so Windows PowerShell 5.1 reads it safely; the repo path is derived, not typed.

$ErrorActionPreference = 'Continue'
$port = 41730
if ($env:PORT -and ($env:PORT -match '^\d+$')) { $port = [int]$env:PORT }
$base = "http://127.0.0.1:$port"
$repo = Split-Path -Parent $PSScriptRoot
$log = Join-Path $repo 'opentv-watch.log'

$mutex = New-Object System.Threading.Mutex($false, 'Global\OpenTVCanvasWatchdog')
if (-not $mutex.WaitOne(0)) { exit 0 }

function Write-Log([string]$text) {
  try {
    if ((Test-Path -LiteralPath $log) -and ((Get-Item -LiteralPath $log).Length -gt 262144)) {
      Move-Item -LiteralPath $log -Destination ($log + '.1') -Force
    }
    Add-Content -LiteralPath $log -Value ((Get-Date).ToString('s') + ' ' + $text) -Encoding UTF8
  } catch { }
}

function Test-Healthy {
  try {
    $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 3
    return [bool]($health -and $health.ok)
  } catch {
    return $false
  }
}

# The launcher .bat owns the environment (node path, project dir, model endpoints). Find it by
# content so this script never hard-codes a non-ASCII file name.
function Find-Launcher {
  Get-ChildItem -LiteralPath $repo -Filter '*.bat' -File -ErrorAction SilentlyContinue |
    Where-Object { (Get-Content -LiteralPath $_.FullName -Raw -Encoding Default) -match 'server[/\\]index\.ts' } |
    Select-Object -First 1
}

$launcher = Find-Launcher
if (-not $launcher) { Write-Log 'no launcher .bat found - exiting'; exit 1 }

Write-Log "watchdog up (launcher: $($launcher.Name))"

while ($true) {
  if (-not (Test-Healthy)) {
    Write-Log "server down - starting $($launcher.Name)"
    try {
      Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', ('"' + $launcher.FullName + '"') -WindowStyle Hidden -WorkingDirectory $repo
    } catch {
      Write-Log "start failed: $($_.Exception.Message)"
    }
    for ($i = 0; $i -lt 60; $i++) {
      Start-Sleep -Seconds 2
      if (Test-Healthy) { Write-Log 'server healthy again'; break }
    }
  }
  Start-Sleep -Seconds 10
}
