<#
.SYNOPSIS
  掌握度重练浏览器验收一键隔离运行器（全新 seed + 新端口 + 新 run；不覆盖旧证据）。

.DESCRIPTION
  每次调用默认在仓库外 E:\WORKBUDDY\Game\git_text_mastery_final_browser_runs 下
  新建 <Scenario>-<epochms>/ run-root，由 seed_profile_graph_e2e.py 生成唯一
  run-<YYYYMMDD-HHMMSS>-<6hex>/{data,manifest,shots,logs}，然后启动独立 uvicorn、
  用系统 Edge 跑 scripts/e2e/e2e-mastery-review-consistency.cjs 对应场景，结束后停服。
  禁止复用已有 run、禁止正式 data/、禁止真实模型 Key（占位符禁用，并检查 has_api_key=false）。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e/run_mastery_review_e2e.ps1 -Scenario wrong
  pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/e2e/run_mastery_review_e2e.ps1 -Scenario all-reviews -Port 8127
#>
[CmdletBinding()]
param(
  [ValidateSet('wrong', 'correct', 'all-reviews', 'all-answered', 'wrong-correct', 'correct-wrong')]
  [string]$Scenario = 'wrong',
  [ValidateRange(1, 12)]
  [int]$Repeats = 1,
  [int]$Port = 8125,
  [string]$RunRoot = '',
  [string]$Output = '',
  [switch]$SkipBuildCheck
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$py = Join-Path $root 'venv\Scripts\python.exe'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw '未找到 node（需要系统 Node>=22.16 以使用 node:sqlite，并复用 frontend/node_modules/playwright）' }
$node = $nodeCmd.Source
if (-not (Test-Path $py)) { throw "未找到项目 venv Python: $py" }

# ---------- 端口占用（只检查；不杀进程，不复用旧端口） ----------
$busy = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if ($busy) { throw "端口 $Port 已被占用（PID=$(($busy | Select-Object -First 1).OwningProcess)）；请先确认占用或换 -Port" }

# ---------- 前端构建产物新鲜度（只检查，不写 dist） ----------
if (-not $SkipBuildCheck) {
  $distIndex = Join-Path $root 'frontend\dist\index.html'
  if (-not (Test-Path $distIndex)) { throw "缺少 $distIndex —— 请先 npm run build 或加 -SkipBuildCheck" }
  $distNewest = (Get-ChildItem (Join-Path $root 'frontend\dist') -Recurse -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1).LastWriteTime
  $srcNewest = (Get-ChildItem (Join-Path $root 'frontend\src') -Recurse -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1).LastWriteTime
  if ($srcNewest -gt $distNewest.AddSeconds(2)) {
    throw ("frontend/dist 可能过期：最新源码 {0} 晚于最新 dist {1}；请先 npm run build 或加 -SkipBuildCheck。" -f $srcNewest.ToString('HH:mm:ss'), $distNewest.ToString('HH:mm:ss'))
  }
}

# ---------- 新建专属 run-root（默认在仓库外、每次唯一） ----------
if (-not $RunRoot) {
  $baseRoot = 'E:\WORKBUDDY\Game\git_text_mastery_final_browser_runs'
  if (-not (Test-Path $baseRoot)) { New-Item -ItemType Directory -Path $baseRoot | Out-Null }
  $RunRoot = Join-Path $baseRoot ("$Scenario-" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
}
$RunRootFull = [System.IO.Path]::GetFullPath($RunRoot)
if (Test-Path -LiteralPath $RunRootFull) { throw "RunRoot 已存在，拒绝复用/覆盖旧证据：$RunRootFull" }
if ($RunRootFull.StartsWith(([System.IO.Path]::GetFullPath($root)).TrimEnd('\') + '\')) { throw "RunRoot 不允许落在仓库内：$RunRootFull" }

Write-Host "[run] 新建隔离 run-root -> $RunRootFull" -ForegroundColor Cyan
$seedScript = Join-Path $root 'scripts\e2e\seed_profile_graph_e2e.py'
& $py $seedScript --run-root $RunRootFull --base-url "http://127.0.0.1:$Port"
if ($LASTEXITCODE -ne 0) { throw "seed 失败（exit $LASTEXITCODE）" }
$latestPath = Join-Path $RunRootFull 'LATEST.json'
$latest = Get-Content -LiteralPath $latestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$runDir = [string]$latest.run_dir
$dataDir = [string]$latest.data_dir
$logsDir = [string]$latest.logs_dir
if (-not (Test-Path -LiteralPath (Join-Path $runDir '.e2e-owned-run.json'))) { throw "seed 未生成 owned-run marker：$runDir" }
Write-Host "[run] run_dir=$runDir" -ForegroundColor Yellow

# ---------- 子进程环境：隔离数据目录 + 禁用真实模型/外网 ----------
$env:EDU_DATA_DIR = $dataDir
$env:DEEPSEEK_API_KEY = 'e2e-disabled-xxx'
$env:MIMO_API_KEY = 'e2e-disabled-xxx'
$env:DASHSCOPE_API_KEY = 'e2e-disabled-xxx'
$env:TAVILY_API_KEY = 'e2e-disabled-xxx'
$env:WEB_SEARCH_ENABLED = 'false'
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:E2E_RUN_DIR = $runDir
$env:E2E_BASE_URL = "http://127.0.0.1:$Port"

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$stdoutLog = Join-Path $logsDir "mastery-server-$stamp.stdout.log"
$stderrLog = Join-Path $logsDir "mastery-server-$stamp.stderr.log"
$nodeLog = Join-Path $logsDir "mastery-e2e-console-$stamp.log"

$server = $null
$e2eExit = 1
try {
  $serverArgs = @('-m', 'uvicorn', 'api.app:app', '--host', '127.0.0.1', '--port', "$Port", '--log-level', 'warning')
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
    if (Test-Path $stdoutLog) { Get-Content $stdoutLog -Tail 30 | Write-Host }
    if (Test-Path $stderrLog) { Get-Content $stderrLog -Tail 60 | Write-Host }
    throw '隔离后端启动失败（/health 未在 150s 内返回 200）'
  }
  try {
    $modelsResp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/models/status" -TimeoutSec 5
    $models = @($modelsResp.data.models)
    $withKey = @($models | Where-Object { $_.has_api_key })
    if ($models.Count -eq 0 -or $withKey.Count -gt 0) { throw "模型 Key 门禁失败：仍有 $($withKey.Count) 个模型显示 has_api_key=true" }
    Write-Host "[run] 模型 Key 门禁通过：$($models.Count) 个模型均 has_api_key=false" -ForegroundColor Green
  } catch { throw "模型 Key 门禁检查失败：$($_.Exception.Message)" }

  Write-Host "[run] 后端就绪（$Port），开始浏览器重练验收 scenario=$Scenario repeats=$Repeats …" -ForegroundColor Cyan
  $nodeArgs = @((Join-Path $root 'scripts\e2e\e2e-mastery-review-consistency.cjs'), '--scenario', $Scenario, '--repeats', "$Repeats")
  if ($Output) { $nodeArgs += @('--output', $Output) }
  $prevEAP = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & $node @nodeArgs 2>&1 | Tee-Object -FilePath $nodeLog
  $e2eExit = $LASTEXITCODE
  $ErrorActionPreference = $prevEAP
} finally {
  if ($server -and -not $server.HasExited) {
    Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
    Write-Host "[run] 已停止隔离后端 PID=$($server.Id)" -ForegroundColor DarkGray
  }
}

$reportDir = if ($Output) { Join-Path $runDir $Output } else { Join-Path $runDir ("review-consistency\" + $Scenario) }
$reportPath = Join-Path $reportDir 'e2e-report.json'
try {
  $latest | Add-Member -NotePropertyName scenario -NotePropertyValue $Scenario -Force
  $latest | Add-Member -NotePropertyName repeats -NotePropertyValue $Repeats -Force
  $latest | Add-Member -NotePropertyName exit_code -NotePropertyValue $e2eExit -Force
  $latest | Add-Member -NotePropertyName report_path -NotePropertyValue $reportPath -Force
  $latest | Add-Member -NotePropertyName node_console_log -NotePropertyValue $nodeLog -Force
  $latest | Add-Member -NotePropertyName server_stdout_log -NotePropertyValue $stdoutLog -Force
  $latest | Add-Member -NotePropertyName server_stderr_log -NotePropertyValue $stderrLog -Force
  $latest | Add-Member -NotePropertyName finished_at -NotePropertyValue (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss') -Force
  $latestJson = $latest | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($latestPath, $latestJson, (New-Object System.Text.UTF8Encoding($false)))
} catch { Write-Warning "更新 LATEST.json 失败：$($_.Exception.Message)" }

Write-Host ''
Write-Host "[run] run_dir: $runDir" -ForegroundColor Yellow
Write-Host "[run] report:  $reportPath" -ForegroundColor Yellow
Write-Host "[run] shots:   $reportDir" -ForegroundColor Yellow
Write-Host "[run] LATEST:  $latestPath" -ForegroundColor Yellow
if ($e2eExit -ne 0) { Write-Host "[run] 验收未全部通过（exit=$e2eExit），请查看 $nodeLog 与 report" -ForegroundColor Red; exit 1 }
Write-Host '[run] 验收脚本零 FAIL。' -ForegroundColor Green
exit 0
