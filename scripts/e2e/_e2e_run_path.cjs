/* eslint-disable no-console */
/**
 * P0-2：E2E run 路径边界（共享给 e2e-profile-graph / resilience / measure）。
 *
 * 规则：
 *   - 必须提供 E2E_RUN_DIR，且它是专用根（默认仓库同级的 git_text_e2e_rework_runs）下
 *     形如 run-<YYYYMMDD-HHMMSS>-<6hex> 的真实目录，带本工具 owned-run marker，父级有 run-root marker；
 *   - E2E_SEED_MANIFEST / E2E_SHOT_DIR / E2E_REPORT_PATH 若提供，必须位于同一 E2E_RUN_DIR 内；默认派生：
 *       manifest = <run>/manifest/e2e_seed_manifest.json
 *       shots    = <run>/shots
 *       report   = <shots>/e2e-report.json
 *   - 不再有旧 git_text_e2e_phase1_* 默认值；不会写到 reviewer / 旧证据 / 仓库内。
 *   - 提供 E2E_SHOT_DIR / E2E_REPORT_PATH 时仍必须在 E2E_RUN_DIR 内（禁止任意路径输出）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const TOOL_ID = 'profile-graph-e2e';
const ROOT_MARKER = '.e2e-run-root.json';
const RUN_MARKER = '.e2e-owned-run.json';
const RUN_NAME_RE = /^run-\d{8}-\d{6}-[0-9a-f]{6}$/;
const RUN_ROOT_DEFAULT = path.resolve(__dirname, '..', '..', '..', 'git_text_e2e_rework_runs');

function _fail(msg) {
  throw new Error('[E2E path guard] ' + msg);
}

function _norm(p) {
  return path.resolve(String(p));
}

function _isWithin(child, parent) {
  const rel = path.relative(parent, child);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function _markerOk(file, kind) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return !!j && j.tool === TOOL_ID && j.schema === 1 && j.kind === kind;
  } catch (e) {
    return false;
  }
}

/** 目标或任一已存在祖先是否 symlink/junction（Node：Windows junction 的 lstat().isSymbolicLink() 为 true）。 */
function _hasLinkComponent(p) {
  let cur = _norm(p);
  for (;;) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch (e) {
      if (e.code !== 'ENOENT') return true;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

/**
 * 解析并校验 E2E run 边界；返回 { runDir, runRoot, shotsDir, manifestPath, reportPath }。
 * 任何越界/缺失 marker/链接都会抛错，调用方应在写任何文件之前调用。
 */
function resolveRunPaths() {
  const rawRunDir = process.env.E2E_RUN_DIR;
  if (!rawRunDir || !String(rawRunDir).trim()) {
    _fail('缺少 E2E_RUN_DIR。请用 scripts/e2e/run_profile_graph_e2e.ps1，或从 <run_root>\\LATEST.json 读取 run_dir 后设置；不再默认使用旧 e2e_phase1 目录。');
  }
  if (!path.isAbsolute(String(rawRunDir))) _fail('E2E_RUN_DIR 必须是绝对路径：' + rawRunDir);
  if (_hasLinkComponent(rawRunDir)) _fail('E2E_RUN_DIR 含 symlink/junction：' + rawRunDir);
  const runDir = _norm(rawRunDir);
  const runRoot = path.dirname(runDir);
  if (!RUN_NAME_RE.test(path.basename(runDir))) {
    _fail('E2E_RUN_DIR 目录名必须为 run-<YYYYMMDD-HHMMSS>-<6hex>：' + runDir);
  }
  if (!fs.existsSync(runDir) || !fs.statSync(runDir).isDirectory()) _fail('E2E_RUN_DIR 不存在或不是目录：' + runDir);
  if (!_markerOk(path.join(runDir, RUN_MARKER), 'owned-run')) {
    _fail('E2E_RUN_DIR 缺少本工具 owned-run marker（' + RUN_MARKER + '）：' + runDir);
  }
  if (!_markerOk(path.join(runRoot, ROOT_MARKER), 'run-root')) {
    _fail('E2E_RUN_DIR 的父级缺少本工具 run-root marker（' + ROOT_MARKER + '）：' + runRoot);
  }

  const shotsDir = process.env.E2E_SHOT_DIR ? _norm(process.env.E2E_SHOT_DIR) : path.join(runDir, 'shots');
  const manifestPath = process.env.E2E_SEED_MANIFEST ? _norm(process.env.E2E_SEED_MANIFEST) : path.join(runDir, 'manifest', 'e2e_seed_manifest.json');
  const reportPath = process.env.E2E_REPORT_PATH ? _norm(process.env.E2E_REPORT_PATH) : path.join(shotsDir, 'e2e-report.json');

  const checks = [['E2E_SHOT_DIR', shotsDir], ['E2E_SEED_MANIFEST', manifestPath], ['E2E_REPORT_PATH', reportPath]];
  for (const [label, p] of checks) {
    if (!_isWithin(p, runDir)) _fail(label + ' 必须位于 E2E_RUN_DIR 内（不得任意路径输出）：' + p);
    if (_hasLinkComponent(p)) _fail(label + ' 含 symlink/junction：' + p);
  }
  if (!fs.existsSync(manifestPath)) _fail('E2E_SEED_MANIFEST 不存在（请先 seed 新 run）：' + manifestPath);
  return { runDir, runRoot, shotsDir, manifestPath, reportPath };
}

module.exports = { resolveRunPaths, TOOL_ID, RUN_ROOT_DEFAULT, RUN_NAME_RE };
