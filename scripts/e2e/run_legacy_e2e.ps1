<#
.SYNOPSIS
  旧 40 项 e2e-integration.cjs 的 P0-2 安全包装运行器（不改旧脚本；独立 legacy 子目录证据）。

.DESCRIPTION
  在专用根下已有 run（默认读 LATEST.json 或 -RunDir）的 data 上启动隔离 uvicorn，
  用"该 run 种子里的 e2e_teacher 账号"作为教师令牌（旧脚本需要 E2E_TEACHER_TOKEN 预设），
  按旧脚本原有约定 E2E_BASE_URL / E2E_SHOT_DIR 运行 scripts/e2e/e2e-integration.cjs。
  截图输出到 <run>\shots\legacy，日志在 <run>\logs\legacy-*；不覆盖 main shots。
  不修改旧脚本、不清理任何目录、不写正式 data/release/reviewer。
#>
[CmdletBinding()]
param(
  [int]$Port = 8013,
  [string]$RunRoot = 'E:\WORKBUDDY\Game\git_text_e2e_rework_runs',
  [string]$RunDir = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$py = Join-Path $root 'venv\Scripts\python.exe'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw '未找到 node（需要复用 frontend/node_modules/playwright 的系统 Node）' }
$node = $nodeCmd.Source
$TOOL = 'profile-graph-e2e'
$RUN_NAME_PATTERN = '^run-\d{8}-\d{6}-[0-9a-f]{6}$'

function Get-NormalizedPath([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { throw '[guard] 路径不能为空' }
  if (-not [System.IO.Path]::IsPathRooted($p)) { throw "[guard] 必须是绝对路径：$p" }
  return [System.IO.Path]::GetFullPath($p)
}

function Assert-NoReparse([string]$p, [string]$label) {
  $cur = Get-NormalizedPath $p
  while ($true) {
    if (Test-Path -LiteralPath $cur) {
      $item = Get-Item -LiteralPath $cur -Force
      if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "[guard] $label 含 symlink/junction：$cur" }
    }
    $parent = Split-Path -Parent $cur
    if ([string]::IsNullOrEmpty($parent) -or $parent -eq $cur) { break }
    $cur = $parent
  }
}

function Test-Marker([string]$file, [string]$kind) {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $false }
  try { $j = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $false }
  if ($null -eq $j) { return $false }
  return (($j.tool -eq $TOOL) -and ([int]$j.schema -eq 1) -and ($j.kind -eq $kind))
}

$RunRootFull = Get-NormalizedPath $RunRoot
$repoFull = Get-NormalizedPath $root
if ($RunRootFull -eq $repoFull -or $RunRootFull.StartsWith($repoFull.TrimEnd('\') + '\')) { throw "[guard] RunRoot 不允许落在仓库内：$RunRootFull" }
if ($repoFull.StartsWith($RunRootFull.TrimEnd('\') + '\')) { throw "[guard] RunRoot 不允许是仓库父目录/祖先：$RunRootFull" }
if ($RunRootFull -match 'git_text_release|git_text_e2e_review_|git_text_e2e_phase1') { throw "[guard] RunRoot 指向禁止目录：$RunRootFull" }
Assert-NoReparse $RunRootFull 'RunRoot'
if (-not (Test-Marker (Join-Path $RunRootFull '.e2e-run-root.json') 'run-root')) { throw "RunRoot 缺少有效 root marker：$RunRootFull" }

if ([string]::IsNullOrWhiteSpace($RunDir)) {
  $latestPath = Join-Path $RunRootFull 'LATEST.json'
  if (-not (Test-Path -LiteralPath $latestPath -PathType Leaf)) { throw "缺少 $latestPath；请先 -SeedOnly 新建 run" }
  $latest = Get-Content -LiteralPath $latestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $rdFull = Get-NormalizedPath ([string]$latest.run_dir)
} else {
  $rdFull = Get-NormalizedPath $RunDir
}
if ((Split-Path -Parent $rdFull) -ne $RunRootFull) { throw "[guard] RunDir 必须是 RunRoot 直接子目录：$rdFull" }
if ((Split-Path -Leaf $rdFull) -notmatch $RUN_NAME_PATTERN) { throw "[guard] RunDir 名称必须为 run-<YYYYMMDD-HHMMSS>-<6hex>：$rdFull" }
if (-not (Test-Path -LiteralPath $rdFull -PathType Container)) { throw "RunDir 不存在：$rdFull" }
Assert-NoReparse $rdFull 'RunDir'
if (-not (Test-Marker (Join-Path $rdFull '.e2e-owned-run.json') 'owned-run')) { throw "RunDir 缺少有效 owned-run marker：$rdFull" }
$manifestPath = Join-Path $rdFull 'manifest\e2e_seed_manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw "缺少该 run 的 manifest：$manifestPath" }
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$tUser = [string]$manifest.users.teacher.username
$tPass = [string]$manifest.users.teacher.password
if ([string]::IsNullOrWhiteSpace($tUser) -or [string]::IsNullOrWhiteSpace($tPass)) { throw 'manifest.users.teacher 缺少 username/password' }

$busy = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if ($busy) { throw "端口 $Port 已被占用（PID=$(($busy | Select-Object -First 1).OwningProcess)）；请先停掉或换 -Port" }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$shotDir = Join-Path $rdFull 'shots\legacy'
$logDir = Join-Path $rdFull 'logs'
New-Item -ItemType Directory -Path $shotDir -Force | Out-Null
$stdoutLog = Join-Path $logDir "legacy-server-$stamp.stdout.log"
$stderrLog = Join-Path $logDir "legacy-server-$stamp.stderr.log"
$legacyLog = Join-Path $logDir "legacy-console-$stamp.log"

$env:EDU_DATA_DIR = Join-Path $rdFull 'data'
$env:DEEPSEEK_API_KEY = 'e2e-disabled-xxx'
$env:MIMO_API_KEY = 'e2e-disabled-xxx'
$env:DASHSCOPE_API_KEY = 'e2e-disabled-xxx'
$env:TAVILY_API_KEY = 'e2e-disabled-xxx'
$env:WEB_SEARCH_ENABLED = 'false'
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:NO_PROXY = '127.0.0.1,localhost'
$env:E2E_BASE_URL = "http://127.0.0.1:$Port"
$env:E2E_SHOT_DIR = $shotDir
$env:E2E_TEACHER_USER = $tUser
$env:E2E_TEACHER_PASS = $tPass
Remove-Item Env:E2E_TEACHER_TOKEN -ErrorAction SilentlyContinue

$server = $null
$legacyExit = 1
try {
  Write-Host "[legacy] run_dir=$rdFull" -ForegroundColor Cyan
  Write-Host "[legacy] 启动隔离后端 http://127.0.0.1:$Port（legacy shots=$shotDir）" -ForegroundColor Cyan
  $server = Start-Process -FilePath $py -ArgumentList @('-m', 'uvicorn', 'api.app:app', '--host', '127.0.0.1', '--port', "$Port", '--log-level', 'warning') -WorkingDirectory $root -PassThru -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -WindowStyle Hidden
  $ready = $false
  $deadline = (Get-Date).AddSeconds(150)
  while ((Get-Date) -lt $deadline) {
    if ($server.HasExited) { break }
    try {
      $resp = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3
      if ($resp.StatusCode -eq 200) { $ready = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ready) { throw '隔离后端 /health 未在 150s 内就绪' }
  $modelsResp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/models/status" -TimeoutSec 5
  $models = @($modelsResp.data.models)
  $withKey = @($models | Where-Object { $_.has_api_key })
  if ($models.Count -eq 0 -or $withKey.Count -gt 0) { throw "模型 Key 门禁失败：$($withKey.Count) 个模型 has_api_key=true" }
  Write-Host "[legacy] 模型 Key 门禁通过（$($models.Count) 个模型 has_api_key=false）" -ForegroundColor Green

  $login = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/auth/login" -ContentType 'application/json' -Body (@{ username = $tUser; password = $tPass } | ConvertTo-Json -Compress) -TimeoutSec 10
  $token = [string]$login.data.token
  if ([string]::IsNullOrWhiteSpace($token)) { throw '使用 manifest e2e_teacher 登录取 token 失败' }
  $env:E2E_TEACHER_TOKEN = $token
  Write-Host "[legacy] 已取得 e2e_teacher token（旧脚本沿用 E2E_TEACHER_TOKEN/E2E_TEACHER_USER）" -ForegroundColor DarkGray

  $prevEAP = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & $node (Join-Path $root 'scripts\e2e\e2e-integration.cjs') 2>&1 | Tee-Object -FilePath $legacyLog
  $legacyExit = $LASTEXITCODE
  $ErrorActionPreference = $prevEAP
} finally {
  if ($server -and -not $server.HasExited) {
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400
    Write-Host "[legacy] 已停止隔离后端 PID=$($server.Id)" -ForegroundColor DarkGray
  }
}

Write-Host ''
Write-Host "[legacy] run_dir: $rdFull" -ForegroundColor Yellow
Write-Host "[legacy] legacy shots: $shotDir" -ForegroundColor Yellow
Write-Host "[legacy] legacy log: $legacyLog" -ForegroundColor Yellow
Write-Host "[legacy] server logs: $stdoutLog ; $stderrLog" -ForegroundColor Yellow
if ($legacyExit -ne 0) { Write-Host "[legacy] FAIL/异常（exit=$legacyExit）" -ForegroundColor Red; exit 1 }
Write-Host '[legacy] 完成（exit 0）' -ForegroundColor Green
exit 0
