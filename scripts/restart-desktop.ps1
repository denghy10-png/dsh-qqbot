<#
.SYNOPSIS
   等 Desktop 完全退出，然后把它重新启动（用于让新的 lib/ 或 profile 配置生效）。

.DESCRIPTION
    为什么用脚本 + 计划任务：本会话自己就跑在 Desktop 里，Desktop 一关，这个会话连同它
    拉起的子进程都会结束——所以「关掉」和「再启动」必须由一个不依附于 Desktop 的进程来做。

    本脚本只做两件事：等 `DeepSeek Harness` 进程全部消失 → Start-Process 重新拉起。
    不改任何配置、不写 profile（改配置请手动编辑 profile）。

    用法（计划任务）：
        powershell -NoProfile -ExecutionPolicy Bypass -File restart-desktop.ps1 -WaitForExitSeconds 1800
#>
[CmdletBinding()]
param(
  [string]$AppExe = (Join-Path $env:ProgramFiles 'DSH\DeepSeek Harness.exe'),
  [int]$WaitForExitSeconds = 1800,
  [string]$LogPath = (Join-Path ([System.IO.Path]::GetTempPath()) 'dsh-qqbot')
)

$ErrorActionPreference = 'Stop'
$appName = 'DeepSeek Harness'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

if (-not (Test-Path $LogPath)) { New-Item -ItemType Directory -Path $LogPath -Force | Out-Null }
$logFile = Join-Path $LogPath "restart-desktop-$stamp.log"
function Add-Log([string]$line) { try { Add-Content -Path $logFile -Value $line -Encoding utf8 } catch { } }

Add-Log "==== restart-desktop $stamp ===="
Add-Log "exe=$AppExe wait=$WaitForExitSeconds"

$live = Get-Process -Name $appName -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1
if ($live) { $AppExe = $live.Path; Add-Log "exe(live)=$AppExe" }

if (-not (Test-Path $AppExe)) {
  Add-Log "FAIL 找不到可执行文件：$AppExe"
  Write-Host "找不到 $AppExe" -ForegroundColor Red
  exit 1
}

if (Get-Process -Name $appName -ErrorAction SilentlyContinue) {
  Add-Log "等待 Desktop 退出（最多 $WaitForExitSeconds 秒）"
  Write-Host "等待 Desktop 退出（最多 $WaitForExitSeconds 秒）…" -ForegroundColor Cyan
  $deadline = (Get-Date).AddSeconds($WaitForExitSeconds)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 1
    if (-not (Get-Process -Name $appName -ErrorAction SilentlyContinue)) { break }
  }
  if (Get-Process -Name $appName -ErrorAction SilentlyContinue) {
    Add-Log 'TIMEOUT 等待超时：Desktop 仍在运行，未重启（exit 2）'
    Write-Host '等待超时：Desktop 仍在运行，未重启。' -ForegroundColor Yellow
    exit 2
  }
  Add-Log 'Desktop 已退出'
  Write-Host 'Desktop 已退出。' -ForegroundColor Green
  Start-Sleep -Seconds 2
} else {
  Add-Log 'Desktop 本来没在运行'
}

Start-Sleep -Seconds 1
try {
  Start-Process -FilePath $AppExe | Out-Null
  Add-Log "OK 已重新启动：$AppExe"
  Write-Host "已重新启动：$AppExe" -ForegroundColor Green
} catch {
  Add-Log "FAIL 启动失败：$($_.Exception.Message)"
  Write-Host "启动失败：$($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
exit 0
