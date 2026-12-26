<#
.SYNOPSIS
  个人学情档案 × 知识图谱（阶段一）隔离 E2E 一键运行器 —— P0-2 安全边界版。

.DESCRIPTION
  每次运行默认在专用根（默认 E:\WORKBUDDY\Game\git_text_e2e_rework_runs，仓库外）下
  新建唯一 run 目录 run-<YYYYMMDD-HHMMSS>-<6hex>/，其下 data|shots|manifest|logs；
  绝不清理旧 data/shots、reviewer 目录或旧 phase1 证据；不覆盖任何已有证据目录。

    1. （默认）新建 run 并 seed；2. 用项目 venv 启动 uvicorn（127.0.0.1:8013）；
    3. 等待 /health + 模型 Key 门禁；4. 用系统 Edge 的 Playwright 跑 e2e-profile-graph.cjs；
    5. 关闭后端并汇总 PASS/FAIL。

  安全：
    * 不触碰正式 data/、不修改真实密钥/默认模型；子进程里所有模型/联网 Key 置无效占位符。
    * 不自动 git 操作；不改应用源码；不修改既有 scripts/e2e/e2e-integration.cjs。
    * 每次新 run：<run_root>/run-<ts>-<6hex>/{data,shots,manifest,logs}；seed 成功后才更新
      <run_root>/LATEST.json（含 run_dir/data_dir/manifest/shots_dir/logs_dir/report_path/base_url）。
    * -SkipSeed 只复用 LATEST.json 指向的 run（或显式 -RunDir），不清理其目录。
    * 输出目录全部从本次 run 派生并校验位于 run 内；CJS 侧也强制 E2E_RUN_DIR 边界。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e/run_profile_graph_e2e.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e/run_profile_graph_e2e.ps1 -SeedOnly
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e/run_profile_graph_e2e.ps1 -SkipSeed -RunDir <run-...> -SkipBuildCheck
#>
[CmdletBinding()]
param(
  [int]$Port = 8013,
  [string]$RunRoot = 'E:\WORKBUDDY\Game\git_text_e2e_rework_runs',
  [string]$RunDir = '',
  [switch]$SkipSeed,
  [switch]$SeedOnly,
  [switch]$SkipBuildCheck,
  [switch]$BuildFrontend
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$py = Join-Path $root 'venv\Scripts\python.exe'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw '未找到 node（需要复用 frontend/node_modules/playwright 的系统 Node）' }
$node = $nodeCmd.Source
if (-not (Test-Path $py)) { throw "未找到项目 venv Python: $py" }
$TOOL = 'profile-graph-e2e'
$RUN_NAME_PATTERN = '^run-\d{8}-\d{6}-[0-9a-f]{6}$'

if ($SkipSeed -and $SeedOnly) { throw '-SkipSeed 与 -SeedOnly 不能同时使用' }
if ($SeedOnly -and $RunDir) { throw '-SeedOnly 不接受 -RunDir（默认新建 run）' }

# ---------- P0-2 路径边界（与 seed_profile_graph_e2e.py / _e2e_run_path.cjs 同口径） ----------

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
      if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "[guard] $label 含 symlink/junction/reparse point：$cur"
      }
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

function Assert-RunRootSafe([string]$rp) {
  $full = Get-NormalizedPath $rp
  $repoFull = Get-NormalizedPath $root
  $repoPrefix = $repoFull.TrimEnd('\') + '\'
  $fullPrefix = $full.TrimEnd('\') + '\'
  if ($full -eq $repoFull -or $full.StartsWith($repoPrefix)) { throw "[guard] RunRoot 不允许落在仓库内：$full" }
  if ($repoFull.StartsWith($fullPrefix)) { throw "[guard] RunRoot 不允许是仓库的父目录/祖先：$full" }
  if ($full -match 'git_text_release|git_text_e2e_review_|git_text_e2e_phase1') { throw "[guard] RunRoot 指向禁止的目录（release/reviewer/旧 phase1 证据）：$full" }
  if ($full -eq [System.IO.Path]::GetPathRoot($full)) { throw "[guard] RunRoot 不能是盘符根目录：$full" }
  Assert-NoReparse $full 'RunRoot'
  return $full
}

function Assert-RunDirOwned([string]$rd, [string]$rootFull) {
  $full = Get-NormalizedPath $rd
  if ((Split-Path -Parent $full) -ne $rootFull) { throw "[guard] RunDir 必须是 RunRoot 的直接子目录：$full" }
  if ((Split-Path -Leaf $full) -notmatch $RUN_NAME_PATTERN) { throw "[guard] RunDir 目录名必须为 run-<YYYYMMDD-HHMMSS>-<6hex>：$full" }
  if (-not (Test-Path -LiteralPath $full -PathType Container)) { throw "[guard] RunDir 不存在：$full" }
  Assert-NoReparse $full 'RunDir'
  if (-not (Test-Marker (Join-Path $rootFull '.e2e-run-root.json') 'run-root')) { throw "[guard] RunRoot 缺少有效 root marker：$rootFull" }
  if (-not (Test-Marker (Join-Path $full '.e2e-owned-run.json') 'owned-run')) { throw "[guard] RunDir 缺少有效 owned-run marker：$full" }
  return $full
}

function Assert-WithinRun([string]$p, [string]$runFull, [string]$label) {
  $full = Get-NormalizedPath $p
  $prefix = $runFull.TrimEnd('\') + '\'
  if (-not $full.StartsWith($prefix)) { throw "[guard] $label 必须位于本次 run 目录内：$full" }
  Assert-NoReparse $full $label
  return $full
}

function Get-RunPathsFromDir([string]$rd, [string]$rootFull) {
  $full = Assert-RunDirOwned $rd $rootFull
  $paths = @{
    run_dir = $full
    data_dir = Join-Path $full 'data'
    manifest = Join-Path $full 'manifest\e2e_seed_manifest.json'
    shots_dir = Join-Path $full 'shots'
    logs_dir = Join-Path $full 'logs'
    report_path = Join-Path $full 'shots\e2e-report.json'
  }
  $null = Assert-WithinRun $paths.manifest $full 'manifest'
  $null = Assert-WithinRun $paths.shots_dir $full 'shots_dir'
  $null = Assert-WithinRun $paths.logs_dir $full 'logs_dir'
  if (-not (Test-Path -LiteralPath $paths.manifest -PathType Leaf)) { throw "缺少本次 run 的 manifest：$($paths.manifest)" }
  return $paths
}

function Get-LatestRunPaths([string]$rootFull) {
  $latestPath = Join-Path $rootFull 'LATEST.json'
  if (-not (Test-Path -LiteralPath $latestPath -PathType Leaf)) {
    throw "缺少 $latestPath：请先不带 -SkipSeed 运行（新建 run 并 seed），或显式 -RunDir <run-...>"
  }
  try { $latest = Get-Content -LiteralPath $latestPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { throw "LATEST.json 无法解析：$latestPath" }
  if ($null -eq $latest -or [string]::IsNullOrWhiteSpace([string]$latest.run_dir)) { throw "LATEST.json 缺少 run_dir：$latestPath" }
  $rd = Get-NormalizedPath ([string]$latest.run_dir)
  return Get-RunPathsFromDir $rd $rootFull
}

$RunRootFull = Assert-RunRootSafe $RunRoot

# ---------- 前端构建产物新鲜度检查（只检查，不默认写 dist；SeedOnly 不检查） ----------
if (-not $SeedOnly) {
  if ($BuildFrontend) {
    Write-Host '[run] 重新构建前端（npm run build）…' -ForegroundColor Cyan
    Push-Location (Join-Path $root 'frontend')
    try {
      & npm.cmd run build
      if ($LASTEXITCODE -ne 0) { throw "前端构建失败（exit $LASTEXITCODE）" }
    } finally { Pop-Location }
  }
  if (-not $SkipBuildCheck) {
    $distIndex = Join-Path $root 'frontend\dist\index.html'
    if (-not (Test-Path $distIndex)) { throw "缺少 $distIndex —— 请先构建前端（npm run build）或加 -BuildFrontend" }
    $distNewest = (Get-ChildItem (Join-Path $root 'frontend\dist') -Recurse -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1).LastWriteTime
    $srcNewest = (Get-ChildItem (Join-Path $root 'frontend\src') -Recurse -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1)
    if ($srcNewest.LastWriteTime -gt $distNewest.AddSeconds(2)) {
      throw ("frontend/dist 可能过期：最新源码 {0} 晚于最新 dist {1}。请先 npm run build，或显式 -SkipBuildCheck 接受旧产物。" -f $srcNewest.Name, $distNewest.ToString('HH:mm:ss'))
    }
  }
}

# ---------- 端口占用检查（只检查；SeedOnly 不启动服务） ----------
if (-not $SeedOnly) {
  $busy = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
  if ($busy) { throw "端口 $Port 已被占用（PID=$(($busy | Select-Object -First 1).OwningProcess)）；请先停掉或换 -Port" }
}

# ---------- 1) 选/建 run + seed ----------
$runPaths = $null
if ($SkipSeed) {
  if ([string]::IsNullOrWhiteSpace($RunDir)) {
    $runPaths = Get-LatestRunPaths $RunRootFull
  } else {
    $runPaths = Get-RunPathsFromDir (Get-NormalizedPath $RunDir) $RunRootFull
  }
  Write-Host "[run] -SkipSeed 复用 run（不清理、不覆盖旧 run）：$($runPaths.run_dir)" -ForegroundColor Yellow
} else {
  Write-Host "[run] 新建隔离 run 并 seed -> $RunRootFull" -ForegroundColor Cyan
  $seedScript = Join-Path $root 'scripts\e2e\seed_profile_graph_e2e.py'
  & $py $seedScript --run-root $RunRootFull --base-url "http://127.0.0.1:$Port"
  if ($LASTEXITCODE -ne 0) { throw "seed 失败（exit $LASTEXITCODE）" }
  $runPaths = Get-LatestRunPaths $RunRootFull
  Write-Host "[run] run_dir=$($runPaths.run_dir)" -ForegroundColor Yellow
  if ($SeedOnly) {
    Write-Host '[run] SeedOnly 完成（未启动服务、未跑浏览器；未清理任何已有 run）。' -ForegroundColor Green
    Write-Host "[run] manifest=$($runPaths.manifest)"
    Write-Host "[run] shots_dir=$($runPaths.shots_dir)"
    Write-Host "[run] data_dir=$($runPaths.data_dir)"
    Write-Host "[run] logs_dir=$($runPaths.logs_dir)"
    Write-Host "[run] LATEST=$(Join-Path $RunRootFull 'LATEST.json')"
    exit 0
  }
}

# ---------- 子进程环境变量：隔离数据目录 + 禁用真实模型/外网 + 本次 run 边界 ----------
$env:EDU_DATA_DIR = $runPaths.data_dir
# 用无效占位符（含 xxx，会被 config.models._is_valid_api_key 判为无效）覆盖；
# 绝不能设为空串——PowerShell/.NET 会把它删掉，dotenv 随后会把真实 .env key 填回来！
$env:DEEPSEEK_API_KEY = 'e2e-disabled-xxx'
$env:MIMO_API_KEY = 'e2e-disabled-xxx'
$env:DASHSCOPE_API_KEY = 'e2e-disabled-xxx'
$env:TAVILY_API_KEY = 'e2e-disabled-xxx'
$env:WEB_SEARCH_ENABLED = 'false'
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:E2E_RUN_DIR = $runPaths.run_dir
$env:E2E_RUN_ROOT = $RunRootFull
$env:E2E_SEED_MANIFEST = $runPaths.manifest
$env:E2E_SHOT_DIR = $runPaths.shots_dir
$env:E2E_REPORT_PATH = $runPaths.report_path
$env:E2E_BASE_URL = "http://127.0.0.1:$Port"

# ---------- 2) 启动隔离后端（日志在本次 run/logs；不删除任何旧日志） ----------
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$stdoutLog = Join-Path $runPaths.logs_dir "server-$stamp.stdout.log"
$stderrLog = Join-Path $runPaths.logs_dir "server-$stamp.stderr.log"
Write-Host "[run] 启动隔离后端 http://127.0.0.1:$Port （EDU_DATA_DIR=$($runPaths.data_dir)，外部模型/联网已禁用）" -ForegroundColor Cyan
$serverArgs = @('-m', 'uvicorn', 'api.app:app', '--host', '127.0.0.1', '--port', "$Port", '--log-level', 'warning')
$server = $null
$e2eExit = 1
try {
  $server = Start-Process -FilePath $py -ArgumentList $serverArgs -WorkingDirectory $root -PassThru -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -WindowStyle Hidden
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
  if (-not $ready) {
    Write-Host '[run] 后端未就绪，stdout/stderr 末尾：' -ForegroundColor Red
    if (Test-Path $stdoutLog) { Get-Content $stdoutLog -Tail 30 | Write-Host }
    if (Test-Path $stderrLog) { Get-Content $stderrLog -Tail 60 | Write-Host }
    throw '隔离后端启动失败（/health 未在 150s 内返回 200）'
  }
  # 安全门禁：确认隔离后端没有任何可用的真实模型 Key（防止 .env 渗漏触发付费调用）
  try {
    $modelsResp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/models/status" -TimeoutSec 5
    $models = @($modelsResp.data.models)
    $withKey = @($models | Where-Object { $_.has_api_key })
    if ($models.Count -eq 0 -or $withKey.Count -gt 0) {
      throw "模型 Key 门禁失败：仍有 $($withKey.Count) 个模型显示 has_api_key=true（不允许真实模型调用）"
    }
    Write-Host "[run] 模型 Key 门禁通过：$($models.Count) 个模型均为 has_api_key=false（不会触发真实付费调用）" -ForegroundColor Green
  } catch {
    throw "模型 Key 门禁检查失败：$($_.Exception.Message)"
  }
  Write-Host '[run] 后端就绪，开始真实浏览器 E2E…' -ForegroundColor Cyan

  $nodeLog = Join-Path $runPaths.logs_dir "e2e-console-$stamp.log"
  $prevEAP = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'  # node 的 stderr 不应打断收尾/停服/汇总
  & $node (Join-Path $root 'scripts\e2e\e2e-profile-graph.cjs') 2>&1 | Tee-Object -FilePath $nodeLog
  $e2eExit = $LASTEXITCODE
  $ErrorActionPreference = $prevEAP
} finally {
  if ($server -and -not $server.HasExited) {
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400
    Write-Host "[run] 已停止隔离后端 PID=$($server.Id)" -ForegroundColor DarkGray
  }
}

Write-Host ''
Write-Host "[run] run_dir: $($runPaths.run_dir)" -ForegroundColor Yellow
Write-Host "[run] manifest: $($runPaths.manifest)" -ForegroundColor Yellow
Write-Host "[run] 截图: $($runPaths.shots_dir)" -ForegroundColor Yellow
Write-Host "[run] 报告: $($runPaths.report_path)" -ForegroundColor Yellow
Write-Host "[run] 后端日志: $stdoutLog ; $stderrLog" -ForegroundColor Yellow
Write-Host "[run] LATEST: $(Join-Path $RunRootFull 'LATEST.json')" -ForegroundColor Yellow
if ($e2eExit -ne 0) {
  Write-Host "[run] E2E 存在 FAIL / 错误（exit=$e2eExit）" -ForegroundColor Red
  exit 1
}
Write-Host '[run] E2E 全部 PASS。' -ForegroundColor Green
exit 0
