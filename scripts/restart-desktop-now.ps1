# Restart DeepSeek Harness without depending on the caller's process.
#
# Why a separate script + scheduled task: the session that triggers this restart
# runs INSIDE Desktop. Killing Desktop kills that session and every child process
# it spawned, so "kill then relaunch" must be done by an independent process.
#
# ASCII only on purpose: Windows PowerShell 5.1 reads .ps1 as ANSI when there is
# no BOM, and non-ASCII text then breaks parsing.
param(
  [int]$KillDelaySeconds = 20,
  [int]$WaitForExitSeconds = 180,
  [int]$SettleSeconds = 3,
  [string]$AppExe = (Join-Path $env:ProgramFiles 'DSH\DeepSeek Harness.exe'),
  [string]$LogDir = (Join-Path ([System.IO.Path]::GetTempPath()) 'dsh-qqbot')
)

$ErrorActionPreference = 'Continue'
$appName = 'DeepSeek Harness'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$logFile = Join-Path $LogDir "restart-now-$stamp.log"
function Add-Log([string]$line) {
  $ts = Get-Date -Format 'HH:mm:ss'
  try { Add-Content -Path $logFile -Value "[$ts] $line" -Encoding utf8 } catch { }
}

Add-Log "start killDelay=$KillDelaySeconds waitForExit=$WaitForExitSeconds"

$live = Get-Process -Name $appName -ErrorAction SilentlyContinue |
  Where-Object { $_.Path } | Select-Object -First 1
if ($live) { $AppExe = $live.Path; Add-Log "exe(live)=$AppExe" }

if (-not (Test-Path $AppExe)) {
  Add-Log "FAIL exe not found: $AppExe"
  exit 1
}

Add-Log "sleeping $KillDelaySeconds s before kill"
Start-Sleep -Seconds $KillDelaySeconds

$procs = Get-Process -Name $appName -ErrorAction SilentlyContinue
Add-Log "killing $($procs.Count) process(es)"
$procs | Stop-Process -Force -ErrorAction SilentlyContinue

$deadline = (Get-Date).AddSeconds($WaitForExitSeconds)
while ((Get-Date) -lt $deadline) {
  if (-not (Get-Process -Name $appName -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Seconds 1
}
if (Get-Process -Name $appName -ErrorAction SilentlyContinue) {
  Add-Log 'TIMEOUT still running, not relaunching (exit 2)'
  exit 2
}

Add-Log 'desktop gone, settling'
Start-Sleep -Seconds $SettleSeconds

try {
  Start-Process -FilePath $AppExe | Out-Null
  Add-Log "OK relaunched: $AppExe"
} catch {
  Add-Log "FAIL relaunch: $($_.Exception.Message)"
  exit 1
}
exit 0
