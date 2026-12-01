<#
.SYNOPSIS
    把 desktop profile 里的 @tencent-connect/dsh-qqbot 从 npm 官方版切换到本地 fork。

.DESCRIPTION
    做三件事（每步都有备份与断言，失败自动回滚）：
      1. profile/package.json 里把依赖改成 link:<fork>，让 profile 直接用 fork 的 lib/；
      2. 在 profile 目录跑 pnpm install 重建链接；
      3. （可选 -WithAccess）把 cordis.patch.yml 的 access 段改成每号策略 + 配对开关。

    运行前必须**彻底退出 DeepSeek Harness**：profile 的 node_modules 被替换时，
    正在运行的进程会 hold 住句柄并继续用旧代码；改 cordis.patch.yml 还会触发
    热重载，把当前会话的插件行拆掉。

    计划任务用法（Desktop 由脚本等它退出并自己启回来）：
        powershell -File install-fork.ps1 -WithAccess -WaitForExitSeconds 900 -Relaunch
    这样调用时脚本会先等 Desktop 消失再动手，失败也照样把 Desktop 启回来，
    不会把人锁在门外。

.PARAMETER WithAccess
    同时改写 cordis.patch.yml 的 access 段（C2C 一号一议 + pairing）。
    不写的话，第二个 QQ 号仍然进不来。必须同时给 -Openid。

.PARAMETER Openid
    你自己那个 QQ 号的 openid，`-WithAccess` 时写进 `access.c2cAllow` 与 `users` 段。
    拿法：先开 pairing，用自己的号发一条消息，回执里就是 openid。

.PARAMETER WaitForExitSeconds
    大于 0 时先等 Desktop 退出（最多这么多秒）。超时则什么都不改、直接退出（exit 2）。

.PARAMETER Relaunch
    结束时（无论成功失败）重新拉起 Desktop。

.PARAMETER Force
    Desktop 还在运行时也强行继续（危险，一般不要用）。

.EXAMPLE
    # 手动方式：先彻底退出 Desktop，再运行
    powershell -File .\scripts\install-fork.ps1 -WithAccess -Openid <你的openid>
#>
[CmdletBinding()]
param(
  [string]$ForkPath = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$ProfilePath = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop'),
  [string]$LogPath = (Join-Path ([System.IO.Path]::GetTempPath()) 'dsh-qqbot-install'),
  [string]$Openid = '',
  [switch]$WithAccess,
  [int]$WaitForExitSeconds = 0,
  [switch]$Relaunch,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$PkgName = '@tencent-connect/dsh-qqbot'
$appName = 'DeepSeek Harness'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

# ── 日志（Desktop 退出后没人看着，事后要能从文件复盘） ──────────────────────
if (-not (Test-Path $LogPath)) { New-Item -ItemType Directory -Path $LogPath -Force | Out-Null }
$logFile = Join-Path $LogPath "install-fork-$stamp.log"
function Add-Log([string]$line) {
  try { Add-Content -Path $logFile -Value $line -Encoding utf8 } catch { }
}
function Write-Step([string]$text) { Write-Host "`n▶ $text" -ForegroundColor Cyan; Add-Log "STEP $text" }
function Write-Ok([string]$text) { Write-Host "  ✓ $text" -ForegroundColor Green; Add-Log "OK   $text" }
function Write-Warn2([string]$text) { Write-Host "  ! $text" -ForegroundColor Yellow; Add-Log "WARN $text" }
function Fail([string]$text) { Write-Host "  ✗ $text" -ForegroundColor Red; Add-Log "FAIL $text"; throw $text }

# ── 参数前置校验（必须在动任何文件之前）────────────────────────────────────
# 早先 -Openid 的校验留在第 5 步，而那时依赖已经被改掉、pnpm install 也跑完了；
# 参数给错要等到那一步才报错，等于白改一遍 profile。挪到最前面。
if ($WithAccess) {
  if ([string]::IsNullOrWhiteSpace($Openid)) {
    Fail '-WithAccess 需要同时给 -Openid（你自己那个 QQ 号的 openid）'
  }
  if ($Openid -notmatch '^[0-9A-Fa-f]{32}$') {
    Fail "-Openid 格式不像 QQ 的 member_openid（应该是 32 位十六进制）：$Openid"
  }
}

function Restart-Desktop {
  if (-not $Relaunch) { return }
  $exe = $script:appExe
  if (-not $exe -or -not (Test-Path $exe)) {
    Write-Warn2 '找不到 Desktop 可执行文件，未自动启动（请手动打开）'
    return
  }
  try {
    Start-Process -FilePath $exe | Out-Null
    Write-Ok "已重新启动：$exe"
  } catch {
    Write-Warn2 "自动启动失败（$($_.Exception.Message)），请手动打开 Desktop"
  }
}

# 失败也把 Desktop 启回来，别把人锁在门外
trap {
  Write-Host "  ✗ $($_.Exception.Message)" -ForegroundColor Red
  Add-Log "TRAP $($_.Exception.Message)"
  Restart-Desktop
  exit 1
}

Add-Log "==== install-fork $stamp ===="
Add-Log "fork=$ForkPath profile=$ProfilePath withAccess=$WithAccess wait=$WaitForExitSeconds relaunch=$Relaunch"

# ── 0. 前置校验 ──────────────────────────────────────────────────────────────
Write-Step '前置校验'

if (-not (Test-Path (Join-Path $ForkPath 'lib\features\attach-picker.js'))) {
  Fail "fork 没有构建产物：$ForkPath\lib\features\attach-picker.js 不存在，先在 fork 里跑 pnpm run build"
}
if (-not (Test-Path (Join-Path $ForkPath 'package.json'))) { Fail "fork 路径无效: $ForkPath" }
if (-not (Test-Path (Join-Path $ProfilePath 'package.json'))) { Fail "profile 路径无效: $ProfilePath" }
Write-Ok "fork: $ForkPath（lib 已构建）"
Write-Ok "profile: $ProfilePath"

# Desktop 可执行文件路径：优先取运行中进程的 Path，其次用安装默认位置
$script:appExe = (Join-Path $env:ProgramFiles 'DSH\DeepSeek Harness.exe')
$liveProc = Get-Process -Name $appName -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1
if ($liveProc) { $script:appExe = $liveProc.Path }

$running = Get-Process -Name $appName -ErrorAction SilentlyContinue
if ($running -and $WaitForExitSeconds -gt 0) {
  Write-Step "等待 Desktop 退出（最多 $WaitForExitSeconds 秒）"
  Add-Log "waiting for $appName to exit ($($running.Count) procs)"
  $deadline = (Get-Date).AddSeconds($WaitForExitSeconds)
  $lastNote = Get-Date
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 1
    if (-not (Get-Process -Name $appName -ErrorAction SilentlyContinue)) { break }
    if (((Get-Date) - $lastNote).TotalSeconds -ge 20) {
      $left = [int]($deadline - (Get-Date)).TotalSeconds
      Write-Host "  … 仍在运行，继续等待（剩余 ${left}s）" -ForegroundColor DarkGray
      $lastNote = Get-Date
    }
  }
  if (Get-Process -Name $appName -ErrorAction SilentlyContinue) {
    Add-Log 'TIMEOUT waiting for Desktop exit; nothing changed'
    Write-Warn2 "等待超时：Desktop 还在运行，本次未做任何改动（exit 2）"
    exit 2
  }
  Write-Ok 'Desktop 已退出'
  Start-Sleep -Seconds 2
  $running = $null
}
if ($running) {
  if (-not $Force) {
    Fail ("$appName 仍在运行（$($running.Count) 个进程）。请彻底退出后再运行；" +
          'profile 的 node_modules 在被占用的状态下替换会失败或只生效一半。')
  }
  Write-Warn2 "$appName 仍在运行，按 -Force 继续（结果可能不生效）"
}

# ── 1. 备份 ──────────────────────────────────────────────────────────────────
Write-Step '备份'
$backupDir = Join-Path $ProfilePath "_backup-$stamp"
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
foreach ($name in 'package.json', 'pnpm-lock.yaml', 'cordis.patch.yml') {
  $src = Join-Path $ProfilePath $name
  if (Test-Path $src) { Copy-Item $src (Join-Path $backupDir $name); Write-Ok "$name → _backup-$stamp\" }
}
$pkgPath = Join-Path $ProfilePath 'package.json'
$patchPath = Join-Path $ProfilePath 'cordis.patch.yml'

function Restore-Backup([string]$reason) {
  Write-Warn2 "回滚：$reason"
  foreach ($name in 'package.json', 'pnpm-lock.yaml', 'cordis.patch.yml') {
    $bak = Join-Path $backupDir $name
    if (Test-Path $bak) { Copy-Item $bak (Join-Path $ProfilePath $name) -Force }
  }
  Write-Warn2 "已从 _backup-$stamp 还原，Desktop 仍可用官方 0.5.5 启动。"
}

# ── 2. package.json：依赖改为 link: ──────────────────────────────────────────
Write-Step "package.json 依赖改为 link:"
$raw = Get-Content $pkgPath -Raw -Encoding utf8
$linkSpec = 'link:' + ($ForkPath -replace '\\', '/')
if ($raw -match [regex]::Escape($linkSpec)) {
  Write-Ok "已是 $linkSpec，跳过"
} else {
  $updated = [regex]::Replace(
    $raw,
    '("@tencent-connect/dsh-qqbot"\s*:\s*)"[^"]*"',
    { param($m) $m.Groups[1].Value + '"' + $linkSpec + '"' }
  )
  if ($updated -eq $raw) { Fail "package.json 里找不到 $PkgName 依赖声明" }
  # 无 BOM 写回：Node/pnpm 的 JSON.parse 对 BOM 不友好
  [System.IO.File]::WriteAllText($pkgPath, $updated, (New-Object System.Text.UTF8Encoding($false)))
  Write-Ok "$PkgName → $linkSpec"
}

# ── 3. pnpm install ──────────────────────────────────────────────────────────
Write-Step '在 profile 里 pnpm install'
Push-Location $ProfilePath
try {
  $installLog = Join-Path $backupDir 'pnpm-install.log'
  & corepack pnpm install --reporter=append-only *>&1 | Tee-Object -FilePath $installLog | Select-Object -Last 12
  if ($LASTEXITCODE -ne 0) {
    Restore-Backup "pnpm install 失败（详见 $installLog）"
    Fail '安装失败'
  }
} finally { Pop-Location }
Write-Ok 'install 完成'

# ── 4. 验证链接指向 fork ────────────────────────────────────────────────────
Write-Step '验证'
$linkedPkg = Join-Path $ProfilePath "node_modules\$($PkgName -replace '/', '\')"
$marker = Join-Path $linkedPkg 'lib\features\attach-picker.js'
if (-not (Test-Path $marker)) {
  Restore-Backup 'profile 里看不到 fork 的 lib/features/attach-picker.js'
  Fail '链接未生效'
}
$item = Get-Item $linkedPkg
$target = ($item.Target | Select-Object -First 1)
Write-Ok "profile 的 $PkgName → $target"

$forkHash = (Get-FileHash (Join-Path $ForkPath 'lib\features\attach-picker.js')).Hash
$profHash = (Get-FileHash $marker).Hash
if ($forkHash -ne $profHash) { Fail "attach-picker.js 哈希不一致（fork=$forkHash profile=$profHash）" }
Write-Ok '产物哈希与 fork 一致（profile 确实在跑 fork 的代码）'

# ── 5.（可选）access 段：每号策略 ─────────────────────────────────────────
# 参数（-Openid）已在脚本开头校验过，这里不再重复。
if ($WithAccess) {
  Write-Step 'cordis.patch.yml：改写 access 段'
  $patch = Get-Content $patchPath -Raw -Encoding utf8
  $oldBlock = @"
    access:
      c2cMode: allowlist
      c2cAllow:
        - $Openid
"@
  $newBlock = @"
    access:
      c2cMode: allowlist
      c2cAllow:
        - $Openid
      # 配对默认关闭，且配对登记出来的角色是 guest（只有 /bot-help /bot-ping
      # /bot-version /bot-me），不会因此获得接管桌面会话的权限。
      # 要给第二个号开权限：临时把 pairing 改成 true，让那个号发一条消息，
      # 从回执里抄下 openid，写进下面的 users 段并给它 role: admin，然后改回 false。
      pairing: false
      pairingRole: guest
      users:
        # 第一个号：现在绑着会话的那个
        ${Openid}:
          role: member
          label: 自己
          commands: all
          projects: []
"@
  $oldNorm = $oldBlock -replace "`r`n", "`n"
  $patchNorm = $patch -replace "`r`n", "`n"
  $newNorm = $newBlock -replace "`r`n", "`n"
  if ($patchNorm.Contains($newNorm)) {
    Write-Ok 'access 段已是新版，跳过'
  } elseif ($patchNorm.Contains($oldNorm)) {
    $patched = $patchNorm.Replace($oldNorm, $newNorm)
    [System.IO.File]::WriteAllText($patchPath, $patched, (New-Object System.Text.UTF8Encoding($false)))
    Write-Ok 'access 段已更新（pairing: false + users 自己）'
  } else {
    Restore-Backup 'cordis.patch.yml 的 access 段与预期不符（可能已被手改）'
    Fail 'access 段匹配失败'
  }
}

# ── 6. 收尾 ─────────────────────────────────────────────────────────────────
Write-Host ''
Write-Host '════════════════════════════════════════════════════════════' -ForegroundColor Cyan
Write-Host " 完成。备份在：$backupDir" -ForegroundColor Cyan
Write-Host " 日志：$logFile" -ForegroundColor Cyan
Write-Host ' 启动 Desktop 后按这个顺序验：' -ForegroundColor Cyan
Write-Host '   1) 自己发任意消息 → 有回复（旧会话被接上）' -ForegroundColor Gray
Write-Host '   2) 发 /attach → 弹序号按钮 → 点一个接管真实会话' -ForegroundColor Gray
Write-Host '   3) 第二个号发消息 → 收到回执，里面就是它的 openid' -ForegroundColor Gray
Write-Host '   4) 把该 openid 写进 users 段（role: admin），pairing 改回 false' -ForegroundColor Gray
Write-Host '════════════════════════════════════════════════════════════' -ForegroundColor Cyan
Write-Host ''
Write-Host '回滚（任一步出问题）：' -ForegroundColor Yellow
Write-Host "  Copy-Item '$backupDir\*' '$ProfilePath' -Force   # 退出 Desktop 后执行" -ForegroundColor Gray

Add-Log "DONE backup=$backupDir"
Restart-Desktop
exit 0
