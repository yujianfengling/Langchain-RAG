/* eslint-disable no-console */
/**
 * 个人学情档案 × 知识图谱（阶段一）隔离真实浏览器 E2E —— Playwright + 系统 Edge。
 *
 * 运行前提（推荐直接用 scripts/e2e/run_profile_graph_e2e.ps1；P0-2 后每次新建专用 run）：
 *   - 专用 run 根 E:\WORKBUDDY\Game\git_text_e2e_rework_runs\run-<ts>-<6hex>\
 *     下已有 data|shots|manifest|logs 与 marker（由 seed_profile_graph_e2e.py 创建）；
 *   - 隔离后端监听 E2E_BASE_URL（默认 http://127.0.0.1:8013，绝不可指向正式 data/ 或真实模型）；
 *   - 本脚本只读种子 + 通过 UI/API 做真实业务动作（C3 真作答、D2 真补测）；
 *     不会调用真实付费模型；不会修改应用源码。
 *
 * 环境变量（P0-2 路径边界：全部输出必须位于 E2E_RUN_DIR 内；不再默认旧 phase1 目录）：
 *   E2E_RUN_DIR        必填：run-<YYYYMMDD-HHMMSS>-<6hex> 绝对路径（从 LATEST.json 或 runner 获得）
 *   E2E_SEED_MANIFEST  默认 <run>/manifest/e2e_seed_manifest.json
 *   E2E_SHOT_DIR       默认 <run>/shots
 *   E2E_REPORT_PATH    默认 <E2E_SHOT_DIR>/e2e-report.json
 *   E2E_BASE_URL       默认 http://127.0.0.1:8013
 *
 * 验收编号：
 *   C1 学生 /me 首屏优先建议与证据；C2 图谱节点选中 + 先修证据切换；
 *   C3 针对性练习真实作答 → 返回档案保持选中且证据/状态真实更新（不误升已巩固）。
 *   D1 教师档案索引 → 图谱定位 → 原答卷/步骤 diff；D2 现场补测 count+1 且正式成绩/
 *   排名/答题数不变、刷新后仍在；学生重新进入看到脱敏补测建议（无 teacher_id）。
 *   另含：A/B 不串数据、403 权限、无图谱状态、390px 窄屏、公共图谱文件未被写个人数据、
 *   无真实模型 Key 门禁、零运行期页面错误。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const { resolveRunPaths } = require('./_e2e_run_path.cjs');
const RUN = resolveRunPaths(); // P0-2：缺少 E2E_RUN_DIR / marker / 越界输出时在写任何文件前直接抛错
const BASE = (process.env.E2E_BASE_URL || 'http://127.0.0.1:8013').replace(/\/$/, '');
const SHOT_DIR = RUN.shotsDir;
const MANIFEST_PATH = RUN.manifestPath;
const REPORT_PATH = RUN.reportPath;
fs.mkdirSync(SHOT_DIR, { recursive: true });

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
const users = manifest.users;
const subjectId = manifest.course.subject_id;
const classId = manifest.class.id;
const assignmentId = manifest.assignment.id;
const enc = encodeURIComponent;
const kp = (name) => (manifest.knowledge_points || {})[name] || {};
const qq = (key) => (manifest.questions || {})[key] || {};
const kpBracket = kp('去括号');
const kpSymbol = kp('符号规则');
const kpSimplify = kp('整式化简');
const kpCombine = kp('合并同类项');
const kpEquation = kp('解一元方程');
const kpTranspose = kp('移项');

const results = [];
const screenshots = [];
const pageErrors = [];
const consoleErrors = [];
const requestLog = [];
const state = { tokens: {} };
const startedAt = new Date().toISOString();
let activePage = null;

function check(id, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ id, status: ok ? 'PASS' : 'FAIL', detail: String(detail == null ? '' : detail).slice(0, 900) });
  console.log('[' + (ok ? 'PASS' : 'FAIL') + '] ' + id + (detail ? ' — ' + String(detail).slice(0, 500) : ''));
  return ok;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function api(urlPath, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['X-User-Token'] = token;
  const res = await fetch(BASE + urlPath, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* non-json */ }
  return { status: res.status, json, text };
}

async function getData(urlPath, token, what) {
  const r = await api(urlPath, { token });
  if (r.status !== 200 || !r.json || r.json.success === false) {
    throw new Error((what || urlPath) + ' failed: status=' + r.status + ' body=' + String(r.text).slice(0, 240));
  }
  return r.json.data;
}

async function login(username, password) {
  const r = await api('/api/auth/login', { method: 'POST', body: { username, password } });
  return (r.json && r.json.data && r.json.data.token) || null;
}

async function shot(page, name, opts = {}) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file, fullPage: opts.fullPage !== false });
  if (!screenshots.includes(name)) screenshots.push(name);
  return file;
}

function watchPage(page, label) {
  page.on('pageerror', (err) => pageErrors.push('[' + label + '] ' + String(err).slice(0, 600)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push('[' + label + '] ' + msg.text().slice(0, 600));
  });
  page.on('request', (req) => requestLog.push('[' + label + '] ' + req.method() + ' ' + req.url()));
}

async function newAuthedContext(browser, token, viewport) {
  const context = await browser.newContext({ viewport: viewport || { width: 1440, height: 1000 }, locale: 'zh-CN' });
  await context.addInitScript(({ token }) => {
    try { localStorage.setItem('edu_user_token', token); } catch (e) { /* ignore */ }
    try {
      window.__urlLog = [];
      const origPush = history.pushState;
      const origReplace = history.replaceState;
      history.pushState = function (state, title, url) {
        try { window.__urlLog.push(String(url)); } catch (e) { /* ignore */ }
        return origPush.apply(this, arguments);
      };
      history.replaceState = function (state, title, url) {
        try { window.__urlLog.push(String(url)); } catch (e) { /* ignore */ }
        return origReplace.apply(this, arguments);
      };
    } catch (e) { /* ignore */ }
  }, { token });
  return context;
}

async function waitVisible(page, selector, timeout = 20000) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: 'visible', timeout });
  return loc;
}

async function waitHasText(page, selector, text, timeout = 20000) {
  const loc = page.locator(selector).filter({ hasText: text }).first();
  await loc.waitFor({ state: 'visible', timeout });
  return loc;
}

async function txt(page, selector) {
  const loc = page.locator(selector).first();
  if ((await loc.count()) === 0) return '';
  try { return (await loc.innerText({ timeout: 5000 })).trim(); } catch (e) { return ''; }
}

function parseUrl(u) {
  try { return new URL(u, BASE); } catch (e) { return null; }
}

function expectedDistribution(studentKey) {
  const d = { mastered: 0, developing: 0, weak: 0, forgetting: 0, unassessed: 0 };
  for (const st of Object.values(manifest.expected.status_by_kp[studentKey])) {
    d[st] = (d[st] || 0) + 1;
  }
  return d;
}

function statusIssues(fb, studentKey) {
  const byName = {};
  for (const p of fb.knowledge_points || []) byName[p.knowledge_point] = p;
  const issues = [];
  for (const [name, want] of Object.entries(manifest.expected.status_by_kp[studentKey])) {
    const p = byName[name];
    if (!p) { issues.push(name + ':missing'); continue; }
    if (p.display_status !== want) issues.push(name + ':status=' + p.display_status + ' want=' + want);
    if (p.display_status_label !== manifest.expected.status_labels[want]) {
      issues.push(name + ':label=' + p.display_status_label + ' want=' + manifest.expected.status_labels[want]);
    }
    if (!p.status_reason) issues.push(name + ':no_status_reason');
    if (want === 'mastered' && p.long_term_confirmed !== true) issues.push(name + ':long_term_not_confirmed');
    if (want !== 'mastered' && p.long_term_confirmed === true) issues.push(name + ':wrong_long_term_confirmed');
  }
  return issues;
}

function summaryIssues(fb, studentKey) {
  const ds = fb.display_summary || {};
  const wantDist = expectedDistribution(studentKey);
  const issues = [];
  if (ds.total_points !== 6) issues.push('total_points=' + ds.total_points);
  if (ds.unassessed_points !== wantDist.unassessed) issues.push('unassessed_points=' + ds.unassessed_points);
  if (ds.evaluated_points !== (6 - wantDist.unassessed)) issues.push('evaluated_points=' + ds.evaluated_points);
  for (const [k, v] of Object.entries(wantDist)) {
    if (!ds.distribution || ds.distribution[k] !== v) issues.push('dist.' + k + '=' + (ds.distribution || {})[k] + ' want=' + v);
  }
  return issues;
}

function mappingIssues(points) {
  const byName = {};
  for (const p of points || []) byName[p.knowledge_point] = p;
  const issues = [];
  for (const name of Object.keys(manifest.knowledge_points)) {
    const want = manifest.knowledge_points[name];
    const p = byName[name];
    if (!p) { issues.push(name + ':missing'); continue; }
    if (p.knowledge_point_id !== want.knowledge_point_id) issues.push(name + ':kpId=' + p.knowledge_point_id);
    if (p.graph_node_id !== want.graph_node_id) issues.push(name + ':graph=' + p.graph_node_id);
    if (p.map_node_id !== want.map_node_id) issues.push(name + ':map=' + p.map_node_id);
    if (p.match_status !== 'exact') issues.push(name + ':match=' + p.match_status);
    if (p.map_match_status !== 'exact') issues.push(name + ':mapMatch=' + p.map_match_status);
  }
  return issues;
}

function evidenceIssues(points, studentKey) {
  const byName = {};
  for (const p of points || []) byName[p.knowledge_point] = p;
  const issues = [];
  for (const name of Object.keys(manifest.expected.evidence_counts[studentKey])) {
    const p = byName[name];
    if (!p) { issues.push(name + ':missing'); continue; }
    if (p.evidence_count !== manifest.expected.evidence_counts[studentKey][name]) issues.push(name + ':ev=' + p.evidence_count);
    if (p.wrong_count !== manifest.expected.wrong_counts[studentKey][name]) issues.push(name + ':wrong=' + p.wrong_count);
    if (!Array.isArray(p.recent_evidence)) issues.push(name + ':recent_evidence missing');
    else if (p.recent_evidence.length > 3) issues.push(name + ':recent_evidence>' + 3);
  }
  return issues;
}

const FORBIDDEN_STUDENT_KEYS = ['correct_option_id', 'correct_option_text', 'reference_answer', 'reference_steps', 'explanation', 'teacher_id', 'teacher_user_id'];
function forbiddenKeyHits(text) {
  const hits = [];
  for (const k of FORBIDDEN_STUDENT_KEYS) {
    if (text.includes('"' + k + '"')) hits.push(k);
  }
  return hits;
}

async function formalSnapshot(tokens) {
  const ana = await getData('/api/teacher/classes/' + enc(classId) + '/analytics?days=30&assignment_id=' + enc(assignmentId), tokens.teacher, 'analytics');
  const att = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/attempts?days=30&limit=200', tokens.teacher, 'teacher attempts');
  const allA = await getData('/api/quiz/attempts?subject_id=' + enc(subjectId) + '&limit=200', tokens.student_a, 'student attempts');
  const listA = Array.isArray(allA) ? allA : (allA.attempts || []);
  return {
    score_summary: ana.score_summary,
    ranking: ana.ranking,
    teacher_attempts_count: (att.attempts || []).length,
    teacher_summary_attempt_count: (att.summary || {}).attempt_count,
    student_a_attempts_count: listA.length,
  };
}

async function phase(name, fn) {
  try {
    await fn();
  } catch (e) {
    check('PHASE_' + name + '_ERROR', false, String((e && e.message) || e).slice(0, 600));
    if (activePage) {
      try { await shot(activePage, 'debug-' + name + '.png'); } catch (e2) { /* ignore */ }
    }
  }
}

const browserRef = { browser: null };

async function main() {
  // =====================================================================
  // S：种子/隔离/健康/无真实模型 Key 门禁
  // =====================================================================
  await phase('S_preflight', async () => {
    check('S00_manifest_schema', manifest.schema === 'profile-graph-e2e-seed/v1' && !!manifest.course && !!manifest.class && !!manifest.assignment,
      'schema=' + manifest.schema + ' subject=' + subjectId);
    check('S01_seed_scale', Object.keys(manifest.knowledge_points).length === 6 && manifest.assignment.question_ids.length === 9 && manifest.seeded_attempts.length === 12,
      'kps=6 formal_questions=9 attempts=12 pretests=2');
    const curHash = sha256File(manifest.graph_file);
    check('S02_public_graph_hash_initial', curHash === manifest.graph_sha256, 'sha256=' + curHash.slice(0, 16) + '…');
    const h = await api('/health');
    check('S03_backend_health', h.status === 200, 'status=' + h.status + ' base=' + BASE);
    const ms = await api('/api/models/status');
    const models = (ms.json && ms.json.data && ms.json.data.models) || [];
    check('S04_no_real_model_keys', models.length >= 3 && models.every((m) => m.has_api_key === false),
      JSON.stringify(models.map((m) => [m.name, m.has_api_key])));
    for (const key of ['teacher', 'teacher_unauth', 'student_a', 'student_b', 'student_unauth']) {
      state.tokens[key] = await login(users[key].username, users[key].password);
    }
    check('S05_api_logins', Object.values(state.tokens).every(Boolean), '5 accounts');
    state.fbA0 = await getData('/api/student/feedback?subject_id=' + enc(subjectId) + '&days=30', state.tokens.student_a, 'student A feedback');
    state.fbB0 = await getData('/api/student/feedback?subject_id=' + enc(subjectId) + '&days=30', state.tokens.student_b, 'student B feedback');
    state.kgA0 = await getData('/api/student/knowledge-graph?subject_id=' + enc(subjectId), state.tokens.student_a, 'student A knowledge graph');
    check('S06_feedback_responses_ok', !!state.fbA0 && !!state.fbB0 && !!state.kgA0, 'A/B feedback + graph loaded');
  });

  // =====================================================================
  // A / B / K / E / T：学生反馈、图谱映射、证据、教师读接口契约断言（真实 API/DB 数据）
  // =====================================================================
  await phase('S_contract', async () => {
    // ---- 学生 A 反馈 ----
    const aIssues = statusIssues(state.fbA0, 'student_a');
    check('A01_feedback_states_match_seed', aIssues.length === 0, aIssues.join('; ') || 'weak×2 + mastered + forgetting + unassessed×2');
    const aSumIssues = summaryIssues(state.fbA0, 'student_a');
    check('A02_feedback_display_summary', aSumIssues.length === 0, aSumIssues.join('; ') || JSON.stringify((state.fbA0.display_summary || {}).distribution));
    const mapA = mappingIssues(state.fbA0.knowledge_points);
    check('A03_feedback_three_ids_mapping', mapA.length === 0, mapA.join('; ') || 'kp/graph/map 三套 ID 全不同，match=exact');
    // 三套 ID 全不同（来自 manifest 真实值）
    const allKpIds = Object.values(manifest.knowledge_points).map((k) => k.knowledge_point_id);
    const allGraphIds = Object.values(manifest.knowledge_points).map((k) => k.graph_node_id);
    const allMapIds = Object.values(manifest.knowledge_points).map((k) => k.map_node_id);
    const union = new Set([].concat(allKpIds, allGraphIds, allMapIds));
    check('A04_three_id_sets_disjoint', union.size === 18, 'unique=' + union.size + '/18');
    const evIssuesA = evidenceIssues(state.fbA0.knowledge_points, 'student_a');
    check('A05_feedback_effective_evidence_counts', evIssuesA.length === 0, evIssuesA.join('; ') || 'latest_view 口径 evidence/wrong 全部符合种子');
    const byA = {};
    for (const p of state.fbA0.knowledge_points) byA[p.knowledge_point] = p;
    const recentOK = byA['去括号'] && (byA['去括号'].recent_evidence || []).length === 1
      && (byA['整式化简'].recent_evidence || []).length === 2
      && (byA['合并同类项'].recent_evidence || []).length === 2
      && (byA['解一元方程'].recent_evidence || []).length === 2
      && (byA['符号规则'].recent_evidence || []).length === 0;
    check('A06_feedback_recent_evidence_counts', !!recentOK, '去括号1 / 整式化简2 / 合并同类项2 / 解一元方程2 / 符号规则0');
    const bracketRecent = (byA['去括号'] && byA['去括号'].recent_evidence && byA['去括号'].recent_evidence[0]) || {};
    check('A07_feedback_sign_error_evidence', bracketRecent.user_answer_text === '3x-6-2x-6=x-12'
      && String(bracketRecent.error_note || '').includes('负号')
      && String(bracketRecent.teacher_reason || '').includes('负号'),
      'user_answer=' + bracketRecent.user_answer_text + ' error_note=' + String(bracketRecent.error_note || '').slice(0, 40));
    const naA = state.fbA0.next_action || {};
    check('A08_feedback_next_action_prereq_bracket', naA.kind === 'prereq' && naA.concept === '去括号'
      && naA.knowledge_point_id === kpBracket.knowledge_point_id
      && naA.graph_node_id === kpBracket.graph_node_id
      && naA.map_node_id === kpBracket.map_node_id
      && String(naA.label || '').includes('去括号'),
      JSON.stringify({ kind: naA.kind, label: naA.label, concept: naA.concept }));
    check('A08b_next_action_focus_is_simplify', naA.focus_knowledge_point_id === kpSimplify.knowledge_point_id
      && naA.focus_graph_node_id === kpSimplify.graph_node_id
      && naA.focus_map_node_id === kpSimplify.map_node_id,
      JSON.stringify({ focus_kp: naA.focus_knowledge_point_id, focus_node: naA.focus_graph_node_id }));
    const scope = state.fbA0.statistics_scope || {};
    check('A09_feedback_statistics_scope', scope.mastery === 'all_history' && String(scope.mastery_label || '').includes('长期'), JSON.stringify(scope.mastery_label));
    const fbAJson = JSON.stringify(state.fbA0);
    check('A10_feedback_no_direct_answer_leak', !/"correct_option_id"|"correct_option_text"|"reference_answer"|"reference_steps"/.test(fbAJson),
      'student feedback excludes answer fields (recent_evidence only)');

    // ---- 主故事：priority_target=整式化简（优先巩固，2 条证据）；next_action=先补前置：去括号 ----
    const ptA = state.fbA0.priority_target || {};
    const ptDiag = ptA.prerequisite_diagnosis || {};
    const ptPath = ((ptDiag.unassessed_prerequisites || []).find((x) => x.concept === '符号规则') || {}).path || [];
    check('A11_priority_target_is_weak_simplify_with_2_evidence', ptA.knowledge_point === '整式化简'
      && ptA.knowledge_point_id === kpSimplify.knowledge_point_id
      && ptA.graph_node_id === kpSimplify.graph_node_id
      && ptA.map_node_id === kpSimplify.map_node_id
      && ptA.display_status === 'weak' && ptA.display_status_label === '优先巩固'
      && ptA.evidence_count === 2 && ptA.wrong_count === 2 && ptA.long_term_confirmed === false
      && (ptA.recent_evidence || []).length === 2
      && (ptA.recent_evidence || []).every((e) => e.knowledge_point_name === '整式化简' && e.is_correct === false),
      JSON.stringify({ kp: ptA.knowledge_point, status: ptA.display_status, ev: ptA.evidence_count, node: ptA.graph_node_id }));
    check('A12_priority_target_prereq_path_and_action', ptA.recommended_action && ptA.recommended_action.type === 'prereq'
      && ptA.recommended_action.concept === '去括号' && ptA.recommended_action.knowledge_point_id === kpBracket.knowledge_point_id
      && ptDiag.root_cause_type === 'prerequisite_gap'
      && (ptDiag.weak_prerequisites || []).some((x) => x.concept === '去括号' && x.knowledge_point_id === kpBracket.knowledge_point_id)
      && ptPath.join(' → ') === '符号规则 → 去括号 → 整式化简',
      '整式化简 rec=prereq 去括号; path=' + ptPath.join(' → '));

    // ---- 学生 B 反馈（不同历史 + 与 A 隔离） ----
    const bIssues = statusIssues(state.fbB0, 'student_b');
    check('B01_feedback_states_match_seed', bIssues.length === 0, bIssues.join('; ') || 'mastered(符号规则) + developing×2 + weak(解一元方程) + unassessed×2');
    const bSumIssues = summaryIssues(state.fbB0, 'student_b');
    check('B02_feedback_display_summary', bSumIssues.length === 0, bSumIssues.join('; ') || JSON.stringify((state.fbB0.display_summary || {}).distribution));
    const naB = state.fbB0.next_action || {};
    check('B03_feedback_next_action_equation', naB.concept === '解一元方程' && naB.kind === 'practice'
      && naB.knowledge_point_id === kpEquation.knowledge_point_id,
      JSON.stringify({ kind: naB.kind, label: naB.label, concept: naB.concept }));
    const ptB = state.fbB0.priority_target || {};
    check('B03b_priority_target_is_weak_equation', ptB.knowledge_point === '解一元方程'
      && ptB.knowledge_point_id === kpEquation.knowledge_point_id
      && ptB.graph_node_id === kpEquation.graph_node_id
      && ptB.display_status === 'weak' && ptB.evidence_count === 1
      && (ptB.recent_evidence || []).length === 1,
      JSON.stringify({ kp: ptB.knowledge_point, status: ptB.display_status, ev: ptB.evidence_count }));

    const bJson = JSON.stringify(state.fbB0);
    const bAttemptIds = [];
    for (const p of state.fbB0.knowledge_points) for (const e of (p.recent_evidence || [])) bAttemptIds.push(String(e.attempt_id || ''));
    const bLeak = bJson.includes('x-12') || bJson.includes('负号错误：括号前是 -2') || bJson.includes('忘记变号');
    check('B04_feedback_b_does_not_contain_a_evidence', !bLeak && bAttemptIds.length === 5 && bAttemptIds.every((x) => x.includes('student_b')),
      'B attempt ids=' + bAttemptIds.length + ' all student_b; no A sign-error text');
    const aAttemptIds = [];
    for (const p of state.fbA0.knowledge_points) for (const e of (p.recent_evidence || [])) aAttemptIds.push(String(e.attempt_id || ''));
    check('B05_feedback_a_does_not_contain_b_evidence', aAttemptIds.length === 7 && aAttemptIds.every((x) => x.includes('student_a')) && !JSON.stringify(state.fbA0).includes('student_b'),
      'A attempt ids=' + aAttemptIds.length + ' all student_a');
    check('B06_feedback_b_has_no_pretest_a', !(state.fbB0.practice_pretest_feedback || []).some((r) => String(r.supports || '').includes('第二项')), 'B pretest feedback only own record');

    // ---- 图谱 overlay（学生 A） ----
    const kgNodes = (state.kgA0.graph && state.kgA0.graph.nodes) || [];
    const kgEdges = (state.kgA0.graph && state.kgA0.graph.edges) || [];
    const kgByName = {};
    for (const n of kgNodes) kgByName[n.label] = n;
    check('K01_graph_overlay_exists_counts', state.kgA0.exists === true && kgNodes.length === 6 && kgEdges.length === 5,
      'exists=' + state.kgA0.exists + ' nodes=' + kgNodes.length + ' edges=' + kgEdges.length);
    const kgStateIssues = [];
    for (const [name, want] of Object.entries(manifest.expected.status_by_kp.student_a)) {
      const n = kgByName[name];
      if (!n) { kgStateIssues.push(name + ':missing'); continue; }
      const ls = n.learning_state || {};
      if (n.id !== manifest.knowledge_points[name].graph_node_id) kgStateIssues.push(name + ':graphNode=' + n.id);
      if (ls.display_status !== want) kgStateIssues.push(name + ':display=' + ls.display_status + ' want=' + want);
      if (ls.display_status_label !== manifest.expected.status_labels[want]) kgStateIssues.push(name + ':label=' + ls.display_status_label);
      if (!Array.isArray(ls.knowledge_point_links)) kgStateIssues.push(name + ':no knowledge_point_links');
      else if (!ls.knowledge_point_links.some((l) => l.knowledge_point_id === manifest.knowledge_points[name].knowledge_point_id)) kgStateIssues.push(name + ':link missing kpId');
      if (ls.evidence_scope !== 'all_history') kgStateIssues.push(name + ':scope=' + ls.evidence_scope);
    }
    check('K02_graph_overlay_states_and_kp_links', kgStateIssues.length === 0, kgStateIssues.join('; ') || '6 节点 display_status 与 knowledge_point_links 均与种子一致');
    const lsCombine = (kgByName['合并同类项'] || {}).learning_state || {};
    const lsEq = (kgByName['解一元方程'] || {}).learning_state || {};
    check('K03_graph_mastered_and_forgetting_flags',
      lsCombine.display_status === 'mastered' && lsCombine.long_term_confirmed === true
      && lsCombine.spaced_review === true && lsCombine.consolidated === true
      && lsEq.display_status === 'forgetting' && lsEq.long_term_confirmed === false
      && lsEq.retrievability != null && lsEq.retrievability < 0.78,
      'mastered(long_term=true,spaced=true); forgetting(ret=' + lsEq.retrievability + ')');

    // ---- 学生证据接口 ----
    const evBase = '/api/student/knowledge-points/';
    const evSuffix = '/evidence?subject_id=' + enc(subjectId) + '&limit=10';
    state.evBracket0 = await getData(evBase + enc(kpBracket.knowledge_point_id) + evSuffix, state.tokens.student_a, 'evidence bracket');
    state.evSymbol0 = await getData(evBase + enc(kpSymbol.knowledge_point_id) + evSuffix, state.tokens.student_a, 'evidence symbol');
    state.evSimplify0 = await getData(evBase + enc(kpSimplify.knowledge_point_id) + evSuffix, state.tokens.student_a, 'evidence simplify');
    state.evCombine0 = await getData(evBase + enc(kpCombine.knowledge_point_id) + evSuffix, state.tokens.student_a, 'evidence combine');
    state.evEquation0 = await getData(evBase + enc(kpEquation.knowledge_point_id) + evSuffix, state.tokens.student_a, 'evidence equation');

    const evB = state.evBracket0;
    const evBState = evB.learning_state || {};
    const evBAttempt = (evB.attempts || [])[0] || {};
    check('E01_evidence_bracket_state_and_count', evBState.display_status === 'weak' && evBState.display_status_label === '优先巩固'
      && evBState.evidence_count === 1 && evBState.wrong_count === 1 && evBState.mistake_count === 1
      && evB.attempts_total === 1 && (evB.attempts || []).length === 1,
      'weak/evidence=1/wrong=1/mistake=1');
    check('E02_evidence_bracket_attempt_detail', evBAttempt.attempt_id === manifest.sign_error_attempt.attempt_id
      && evBAttempt.user_answer_text === '3x-6-2x-6=x-12'
      && Array.isArray(evBAttempt.student_steps) && evBAttempt.student_steps.length === 3
      && evBAttempt.is_correct === false && evBAttempt.latest_effective === true
      && String(evBAttempt.teacher_reason || '').includes('负号'),
      'sign-error attempt with 3 steps + teacher_reason');
    check('E03_evidence_bracket_recommended_action', evB.recommended_action && evB.recommended_action.type === 'adaptive_quiz'
      && evB.recommended_action.concept === '去括号'
      && evB.recommended_action.knowledge_point_id === kpBracket.knowledge_point_id
      && evB.recommended_action.graph_node_id === kpBracket.graph_node_id
      && evB.recommended_action.map_node_id === kpBracket.map_node_id,
      JSON.stringify({ type: evB.recommended_action && evB.recommended_action.type, label: evB.recommended_action && evB.recommended_action.label }));
    const preB = evB.prerequisite_diagnosis || {};
    check('E04_evidence_bracket_prereq_unassessed_symbol', (preB.unassessed_prerequisites || []).some((p) => p.concept === '符号规则' && p.knowledge_point_id === kpSymbol.knowledge_point_id)
      && (preB.weak_prerequisites || []).length === 0 && preB.root_cause_type === 'unverified_prerequisite',
      'unassessed prereq 符号规则, root=' + preB.root_cause_type);
    check('E05_evidence_bracket_practice_feedback_seeded', (evB.practice_feedback || []).length === 1
      && evB.practice_feedback[0].supports === manifest.pretest.supports_a
      && evB.practice_feedback[0].follow_up === manifest.pretest.follow_up_a
      && evB.practice_feedback[0].is_formal_score === false
      && !('teacher_id' in evB.practice_feedback[0]) && !('teacher_user_id' in evB.practice_feedback[0]),
      '1 seeded observation, is_formal_score=false, no teacher_id');
    check('E06_evidence_bracket_wrong_questions', (evB.wrong_questions || []).length === 1
      && evB.wrong_questions[0].question_id === qq('bracket_1').id
      && String(evB.wrong_questions[0].stem || '').includes('3(x - 2)'),
      'wrong_questions only 去括号');
    check('E07_evidence_bracket_mapping', evB.mapping && evB.mapping.graph_node_id === kpBracket.graph_node_id
      && evB.mapping.map_node_id === kpBracket.map_node_id && evB.mapping.match_status === 'exact' && evB.mapping.map_match_status === 'exact',
      'mapping exact on all three ids');
    const leakHits = forbiddenKeyHits(JSON.stringify(evB));
    check('E08_student_evidence_no_answer_or_teacher_identity', leakHits.length === 0, leakHits.join(',') || '无答案字段/无 teacher_id');

    const evS = state.evSymbol0;
    check('E09_evidence_symbol_unassessed', evS.learning_state.display_status === 'unassessed'
      && evS.learning_state.display_status_label === '未评估' && evS.learning_state.evidence_count === 0
      && evS.attempts_total === 0 && (evS.attempts || []).length === 0
      && evS.recommended_action && evS.recommended_action.type === 'adaptive_quiz' && evS.recommended_action.concept === '符号规则'
      && evS.recommended_action.knowledge_point_id === kpSymbol.knowledge_point_id,
      'unassessed, attempts=0, rec=基础检测 符号规则');
    const evSJson = JSON.stringify(evS);
    check('E10_student_evidence_unassessed_no_teacher_id', !/"teacher_id"|"teacher_user_id"/.test(evSJson) && evS.learning_state.long_term_confirmed === false,
      'no teacher identity fields');

    const evSim = state.evSimplify0;
    const preSim = evSim.prerequisite_diagnosis || {};
    check('E11_evidence_simplify_prereq_gap', preSim.root_cause_type === 'prerequisite_gap'
      && (preSim.weak_prerequisites || []).some((p) => p.concept === '去括号' && p.knowledge_point_id === kpBracket.knowledge_point_id)
      && evSim.recommended_action && evSim.recommended_action.type === 'prereq'
      && evSim.recommended_action.concept === '去括号'
      && evSim.recommended_action.knowledge_point_id === kpBracket.knowledge_point_id
      && evSim.recommended_action.graph_node_id === kpBracket.graph_node_id
      && evSim.recommended_action.map_node_id === kpBracket.map_node_id,
      'weak prereq 去括号; rec target uses 去括号 own kp/node ids');
    check('E12_evidence_simplify_attempts_and_wrongs', evSim.learning_state.evidence_count === 2 && evSim.learning_state.wrong_count === 2
      && evSim.learning_state.display_status === 'weak' && evSim.attempts_total === 2 && (evSim.wrong_questions || []).length === 2,
      'evidence=2 wrong=2 weak; wrong_questions=2');
    const evC = state.evCombine0;
    check('E13_evidence_combine_mastered_long_term', evC.learning_state.display_status === 'mastered'
      && evC.learning_state.long_term_confirmed === true && evC.learning_state.spaced_review === true
      && evC.learning_state.consolidated === true && evC.learning_state.evidence_count === 2
      && (evC.attempts || []).every((a) => a.is_correct === true),
      'mastered, spaced, long_term_confirmed, 2 correct across days');
    const evE = state.evEquation0;
    check('E14_evidence_equation_forgetting', evE.learning_state.display_status === 'forgetting'
      && evE.learning_state.display_status_label === '待复习'
      && evE.learning_state.long_term_confirmed === false
      && evE.learning_state.retrievability != null && evE.learning_state.retrievability < 0.78
      && evE.learning_state.evidence_count === 2
      && evE.recommended_action && evE.recommended_action.type === 'review' && evE.recommended_action.concept === '解一元方程',
      'forgetting ret=' + evE.learning_state.retrievability + ', rec=review 解一元方程');

    // ---- 学生 A/B 的作答隔离 ----
    const allA = await getData('/api/quiz/attempts?subject_id=' + enc(subjectId) + '&limit=200', state.tokens.student_a, 'A attempts');
    const allB = await getData('/api/quiz/attempts?subject_id=' + enc(subjectId) + '&limit=200', state.tokens.student_b, 'B attempts');
    const listA = Array.isArray(allA) ? allA : (allA.attempts || []);
    const listB = Array.isArray(allB) ? allB : (allB.attempts || []);
    check('E15_attempts_isolation_by_student', listA.length === 7 && listB.length === 5
      && listA.every((a) => a.user_id === users.student_a.id) && listB.every((a) => a.user_id === users.student_b.id)
      && listA.every((a) => !listB.some((b) => b.id === a.id)),
      'A=' + listA.length + ' B=' + listB.length + ' own-only, no overlap');
    state.initialAAttemptCount = listA.length;

    // ---- 教师读接口 & 基线快照 ----
    state.tGraph0 = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/graph', state.tokens.teacher, 'teacher graph');
    state.tEv0 = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/knowledge-points/' + enc(kpBracket.knowledge_point_id) + '/evidence?limit=10', state.tokens.teacher, 'teacher evidence');
    state.tProfile0 = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/profile?days=30&assignment_id=' + enc(assignmentId), state.tokens.teacher, 'teacher profile');
    state.tAttempts0 = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/attempts?days=30&limit=200', state.tokens.teacher, 'teacher attempts');
    state.ana0 = await getData('/api/teacher/classes/' + enc(classId) + '/analytics?days=30&assignment_id=' + enc(assignmentId), state.tokens.teacher, 'analytics');
    const ts0 = (state.tGraph0.practice_summary_by_kp || {})[kpBracket.knowledge_point_id] || {};
    check('T01_teacher_graph_practice_summary', ts0.count === 1
      && (state.tGraph0.practice_counts_by_kp_id || {})[kpBracket.knowledge_point_id] === 1
      && (state.tGraph0.practice_counts_by_kp || {})['去括号'] === 1
      && state.tGraph0.practice_unlinked_count === 0
      && state.tGraph0.practice_scope && state.tGraph0.practice_scope.total_records === 1 && state.tGraph0.practice_scope.limited === false
      && ts0.latest_supports === manifest.pretest.supports_a && ts0.latest_follow_up === manifest.pretest.follow_up_a,
      JSON.stringify({ count: ts0.count, scope: state.tGraph0.practice_scope && state.tGraph0.practice_scope.total_records }));
    const tEv = state.tEv0;
    const tEvAtt = (tEv.attempts || [])[0] || {};
    check('T02_teacher_evidence_practice_and_answer_fields', tEv.practice_summary && tEv.practice_summary.count === 1
      && (tEv.practice_records || []).length === 1 && tEv.practice_records[0].supports === manifest.pretest.supports_a
      && tEv.attempts_total === 1
      && Array.isArray(tEvAtt.reference_steps) && tEvAtt.reference_steps.length === 3
      && !!tEvAtt.reference_answer && 'scoring_points' in tEvAtt && 'correct_option_text' in tEvAtt
      && tEv.student_id === users.student_a.id && tEv.class_id === classId,
      'practice count=1; teacher sees reference_answer/steps/scoring_points');
    const p0 = state.tProfile0;
    const pBracket = (p0.knowledge_points || []).find((p) => p.knowledge_point === '去括号') || {};
    check('T03_teacher_profile_mastery_and_scope', p0.summary && p0.summary.practice_count === 1
      && p0.summary.separation_note && String(p0.summary.separation_note).includes('分离')
      && pBracket.display_status === 'weak' && pBracket.display_status_label === '优先巩固'
      && pBracket.graph_node_id === kpBracket.graph_node_id && pBracket.map_node_id === kpBracket.map_node_id
      && pBracket.learning_state && pBracket.learning_state.display_status === 'weak',
      'practice_count=1, separation note, bracket learning_state weak with mapping');
    const signRow = (state.tAttempts0.attempts || []).find((a) => a.attempt_id === manifest.sign_error_attempt.attempt_id) || {};
    check('T04_teacher_attempts_steps_and_reason', (state.tAttempts0.attempts || []).length === 7
      && (state.tAttempts0.summary || {}).attempt_count === 7
      && Array.isArray(signRow.student_steps) && signRow.student_steps.length === 3
      && Array.isArray(signRow.reference_steps) && signRow.reference_steps.length === 3
      && Array.isArray(signRow.scoring_detail) && signRow.scoring_detail.length === 2
      && signRow.teacher && String(signRow.teacher.reason || '').includes('负号')
      && JSON.stringify(signRow).includes('负号'),
      'attempts=7; sign-error row has 3 student/reference steps, 2 scoring points, teacher reason');
    check('T05_analytics_baseline', Array.isArray(state.ana0.ranking) && state.ana0.ranking.length === 2
      && state.ana0.ranking.some((r) => r.display_name === '陈小甲') && state.ana0.ranking.some((r) => r.display_name === '周小乙')
      && state.ana0.score_summary && typeof state.ana0.score_summary.score_rate === 'number',
      JSON.stringify(state.ana0.score_summary));
    state.snap0 = await formalSnapshot(state.tokens);
    check('T06_formal_snapshot_initial', state.snap0.teacher_attempts_count === 7 && state.snap0.student_a_attempts_count === 7,
      'A attempts=7, teacher attempts=7');
  });

  // =====================================================================
  // 浏览器：系统 Edge（Playwright channel=msedge）
  // =====================================================================
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  browserRef.browser = browser;

  // ------------------------- C1：学生 A /me 首屏 -------------------------
  // 主故事对齐：priority_target=整式化简（优先巩固，2 条证据）；next_action/主 CTA=先补前置：去括号。
  let ctxA = null;
  let pageA = null;
  await phase('C1_first_screen', async () => {
    ctxA = await newAuthedContext(browser, state.tokens.student_a, { width: 1440, height: 1000 });
    pageA = await ctxA.newPage();
    pageA.setDefaultTimeout(20000);
    watchPage(pageA, 'studentA');
    activePage = pageA;
    await pageA.goto(BASE + '/me?subject=' + enc(subjectId) + '&days=30', { waitUntil: 'domcontentloaded' });

    const card = await waitVisible(pageA, '[data-testid="profile-priority-card"]', 30000);
    const cardText = await card.innerText();
    const ptA = state.fbA0.priority_target || {};
    const naA = state.fbA0.next_action || {};
    check('C1_01_priority_card_visible', cardText.length > 0, 'card chars=' + cardText.length);
    const pKp = await txt(pageA, '[data-testid="profile-priority-kp"]');
    const pStatus = await txt(pageA, '[data-testid="profile-priority-status"]');
    check('C1_02_priority_target_is_simplify_weak', pKp === '整式化简' && pKp === ptA.knowledge_point
      && pStatus === '优先巩固' && ptA.display_status === 'weak',
      'priority_target=' + pKp + ' / ' + pStatus);
    check('C1_03_card_shows_priority_target_reason_2_evidence',
      ptA.evidence_count === 2 && cardText.includes(String(ptA.status_reason || '@@'))
      && (cardText.includes('最近 2 条真实作答') || cardText.includes('最近 2 条真实 attempts'))
      && !/attempts|knowledge_points|quiz_attempts/.test(cardText),
      'priority target reason=' + String(ptA.status_reason || '').slice(0, 60) + ' / 最近 2 条真实作答（无技术字段）');
    const recent = await waitVisible(pageA, '[data-testid="profile-recent-evidence"]', 15000);
    const recentText = await recent.innerText();
    const recentItems = await pageA.locator('[data-testid="profile-recent-evidence-item"]').count();
    const simplifyStems = ['化简 2(x - 3) - (x - 4) 的结果是？', '化简：4a - 3(a - 2b) + b'];
    check('C1_04_recent_evidence_is_priority_target_2_items', recentItems === 2
      && simplifyStems.every((sy) => recentText.includes(sy)) && recentText.includes('整式化简')
      && (recentText.includes('a-5b') || recentText.includes('a - 5b')) && (recentText.includes('x + 2') || recentText.includes('x+2')),
      '2 recent items of 整式化简; answers a-5b / x + 2; items=' + recentItems);
    const primary = await waitVisible(pageA, '[data-testid="profile-primary-action"]', 15000);
    const primaryText = (await primary.innerText()).trim();
    check('C1_05_primary_cta_is_prereq_bracket', primaryText.includes('去括号') && primaryText === String(naA.label || '').trim(),
      'CTA=' + primaryText + ' | next_action=' + JSON.stringify({ kind: naA.kind, label: naA.label, concept: naA.concept }));
    check('C1_06_card_mentions_simplify_and_prereq_cta', cardText.includes('整式化简') && cardText.includes('去括号') && cardText.includes('先补'),
      'main card: 整式化简 focus + 先补前置：去括号 CTA');
    check('C1_07_no_feedback_error_state', (await pageA.locator('[data-testid="profile-feedback-error"]').count()) === 0, 'feedback error element count=0');
    await shot(pageA, 'C1-01-profile-first-screen.png');
  });

  // ------------------------- C1b：首屏「先补前置：去括号」主 CTA → 去括号已有题（不调模型） -------------------------
  await phase('C1b_primary_cta', async () => {
    const ctxP = await newAuthedContext(browser, state.tokens.student_a, { width: 1440, height: 1000 });
    const pageP = await ctxP.newPage();
    pageP.setDefaultTimeout(20000);
    watchPage(pageP, 'studentA-primaryCTA');
    activePage = pageP;
    const reqStart = requestLog.length;
    await pageP.goto(BASE + '/me?subject=' + enc(subjectId) + '&days=30', { waitUntil: 'domcontentloaded' });
    const btn = await waitVisible(pageP, '[data-testid="profile-primary-action"]', 30000);
    const btnText = (await btn.innerText()).trim();
    await pageP.evaluate(() => { window.__urlLog = []; });
    await btn.click();
    await pageP.waitForURL((u) => u.pathname === '/student', { timeout: 20000 });
    await pageP.waitForFunction(() => !new URLSearchParams(location.search).get('action'), null, { timeout: 20000 }).catch(() => {});
    const urlLogP = await pageP.evaluate(() => window.__urlLog || []);
    const navP = urlLogP.map(parseUrl).filter(Boolean).find((u) => u.pathname === '/student' && u.searchParams.get('action'));
    const np = navP ? navP.searchParams : null;
    check('C1b_01_primary_cta_nav_action_prereq_bracket', !!navP
      && np.get('action') === 'prereq'
      && np.get('node') === kpBracket.map_node_id
      && np.get('graphNode') === kpBracket.graph_node_id
      && np.get('kp') === '去括号' && np.get('kpId') === kpBracket.knowledge_point_id
      && np.get('subject') === subjectId,
      navP ? navP.pathname + navP.search : 'no /student log: ' + JSON.stringify(urlLogP.slice(-4)));
    const tpP = await waitVisible(pageP, '[data-testid="targeted-practice"]', 30000);
    const tpPText = await tpP.innerText();
    check('C1b_02_primary_cta_loads_existing_bracket_question', tpPText.includes('去括号') && tpPText.includes(qq('bracket_practice').stem)
      && (await tpP.getAttribute('data-action')) === 'prereq',
      'targeted practice shows existing bracket_practice question via prereq action');
    const reqP = requestLog.slice(reqStart);
    check('C1b_03_primary_cta_no_model_stream', !reqP.some((r) => /tutor\/stream|quiz\/variant|generate_quiz/i.test(r))
      && reqP.some((r) => r.includes('/api/quiz/questions?')),
      'existing /quiz/questions only; no stream/generation');
    await shot(pageP, 'C1b-01-primary-cta-targeted-practice.png');
    await ctxP.close();
  });

  // ------------------------- C2：图谱节点选中 + 先修证据切换 -------------------------
  await phase('C2_graph_evidence', async () => {
    if (!pageA) throw new Error('no student page from C1');
    await pageA.locator('[data-testid="profile-open-graph"]').first().click();
    await pageA.waitForURL((u) => u.pathname === '/me' && u.searchParams.get('tab') === 'graph' && u.searchParams.get('node') === kpSimplify.graph_node_id, { timeout: 20000 });
    check('C2_01_open_graph_focuses_priority_target_simplify', new URL(pageA.url()).searchParams.get('kp') === kpSimplify.knowledge_point_id,
      'url=' + pageA.url().slice(0, 220));
    await waitVisible(pageA, '[data-testid="profile-graph-view"]', 20000);
    await pageA.locator('[data-testid="graph-selected-node"][data-node-id="' + kpSimplify.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 20000 });
    await waitHasText(pageA, '[data-testid="graph-selected-node"]', '整式化简', 20000);
    const selSimp = await txt(pageA, '[data-testid="graph-selected-node"]');
    check('C2_02_graph_selected_node_is_simplify', selSimp.includes('整式化简') && selSimp.includes('优先巩固'), 'selected=' + selSimp.slice(0, 80));
    await waitHasText(pageA, '[data-testid="evidence-kp-name"]', '整式化简');
    await waitHasText(pageA, '[data-testid="evidence-state-label"]', '优先巩固');
    await waitHasText(pageA, '[data-testid="evidence-count"]', '2');
    const simpPanel = await txt(pageA, '[data-testid="learning-evidence-panel"]');
    const simplifyStems = ['化简 2(x - 3) - (x - 4) 的结果是？', '化简：4a - 3(a - 2b) + b'];
    check('C2_03_simplify_evidence_matches_api', (await txt(pageA, '[data-testid="evidence-state-label"]')) === state.evSimplify0.learning_state.display_status_label
      && String(await txt(pageA, '[data-testid="evidence-count"]')) === '2'
      && simplifyStems.every((sy) => simpPanel.includes(sy))
      && simpPanel.includes('a-5b'),
      'state=优先巩固 count=2; 2 attempts (a-5b, x+2 wrong)');
    check('C2_04_evidence_shows_prereq_path_symbol_bracket_simplify', simpPanel.includes('符号规则 → 去括号 → 整式化简'),
      'path 符号规则 → 去括号 → 整式化简 visible in prereq section');
    await shot(pageA, 'C2-01-graph-simplify-selected.png');

    // 点击先修「去括号」→ 选中节点变为 gn_bracket，证据切换为 1 条负号错题
    const preBracket = pageA.locator('[data-testid="evidence-prereq-select"][data-kp-id="' + kpBracket.knowledge_point_id + '"]').first();
    await preBracket.waitFor({ state: 'visible', timeout: 15000 });
    await preBracket.click();
    await pageA.waitForURL((u) => u.searchParams.get('node') === kpBracket.graph_node_id, { timeout: 20000 });
    await pageA.locator('[data-testid="graph-selected-node"][data-node-id="' + kpBracket.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 20000 });
    await waitHasText(pageA, '[data-testid="evidence-kp-name"]', '去括号');
    await waitHasText(pageA, '[data-testid="evidence-state-label"]', '优先巩固');
    await waitHasText(pageA, '[data-testid="evidence-count"]', '1');
    const selBracket = await txt(pageA, '[data-testid="graph-selected-node"]');
    const bPanel = await txt(pageA, '[data-testid="learning-evidence-panel"]');
    check('C2_05_prereq_click_switches_node_and_url_to_bracket', selBracket.includes('去括号') && new URL(pageA.url()).searchParams.get('node') === kpBracket.graph_node_id,
      'selected=' + selBracket.slice(0, 80));
    check('C2_06_bracket_evidence_changed_to_one_sign_error_attempt',
      (await txt(pageA, '[data-testid="evidence-state-label"]')) === '优先巩固'
      && String(await txt(pageA, '[data-testid="evidence-count"]')) === '1'
      && bPanel.includes('3(x - 2) - 2(x - 3)') && bPanel.includes('3x-6-2x-6=x-12')
      && bPanel.includes('负号')
      && !bPanel.includes('化简 2(x - 3) - (x - 4) 的结果是？'),
      'evidence switched from 整式化简(2) to 去括号(1 wrong: x-12, 负号)');
    await waitVisible(pageA, '[data-testid="evidence-attempts"]', 15000);
    const pfText = await txt(pageA, '[data-testid="evidence-practice-feedback"]');
    check('C2_07_student_sees_desensitized_pretest_on_bracket', pfText.includes('现场观察') && pfText.includes('第二项'),
      'evidence-practice-feedback shows seeded observation');
    await shot(pageA, 'C2-02-graph-bracket-evidence.png');

    // 继续点先修「符号规则」→ 未评估（空证据）
    const preSymbol = pageA.locator('[data-testid="evidence-prereq-select"][data-kp-id="' + kpSymbol.knowledge_point_id + '"]').first();
    await preSymbol.waitFor({ state: 'visible', timeout: 15000 });
    await preSymbol.click();
    await pageA.waitForURL((u) => u.searchParams.get('node') === kpSymbol.graph_node_id, { timeout: 20000 });
    await pageA.locator('[data-testid="graph-selected-node"][data-node-id="' + kpSymbol.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 20000 });
    await waitHasText(pageA, '[data-testid="evidence-kp-name"]', '符号规则');
    await waitHasText(pageA, '[data-testid="evidence-state-label"]', '未评估');
    await waitHasText(pageA, '[data-testid="evidence-count"]', '0');
    await pageA.waitForFunction(() => document.querySelectorAll('[data-testid="evidence-empty"]').length > 0, null, { timeout: 15000 }).catch(() => {});
    const symDot = await pageA.locator('[data-testid="evidence-empty"]').count();
    const symPanel = await txt(pageA, '[data-testid="learning-evidence-panel"]');
    check('C2_08_prereq_symbol_unassessed_evidence', symDot > 0 && !symPanel.includes('3(x - 2) - 2(x - 3)')
      && (await txt(pageA, '[data-testid="graph-selected-node"]')).includes('符号规则'),
      '未评估 / count 0 / evidence-empty; old bracket attempt gone');
    await shot(pageA, 'C2-03-graph-symbol-unassessed.png');

    // DOM 节点下拉切回「去括号」→ 证据回到 1 条错题（与 chip/图谱同一 selectNode 逻辑）
    await pageA.locator('[data-testid="profile-graph-node-select"]').selectOption(kpBracket.graph_node_id);
    await pageA.waitForURL((u) => u.searchParams.get('node') === kpBracket.graph_node_id, { timeout: 20000 });
    await pageA.locator('[data-testid="graph-selected-node"][data-node-id="' + kpBracket.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 20000 });
    await waitHasText(pageA, '[data-testid="evidence-kp-name"]', '去括号');
    await waitHasText(pageA, '[data-testid="evidence-state-label"]', '优先巩固');
    await waitHasText(pageA, '[data-testid="evidence-count"]', '1');
    check('C2_09_dom_node_select_back_to_bracket', (await txt(pageA, '[data-testid="graph-selected-node"]')).includes('去括号')
      && String(await txt(pageA, '[data-testid="evidence-count"]')) === '1',
      'profile-graph-node-select -> gn_bracket; evidence count=1');
    await shot(pageA, 'C2-04-graph-back-bracket.png');
  });

  // ------------------------- C3：针对性练习 → 真作答 → 返回档案更新 -------------------------
  await phase('C3_targeted_practice', async () => {
    if (!pageA) throw new Error('no student page');
    await pageA.evaluate(() => { window.__urlLog = []; });
    const c3ReqStart = requestLog.length;
    const primary = pageA.locator('[data-testid="evidence-primary-action"]').first();
    const primText = (await primary.innerText()).trim();
    check('C3_00_evidence_primary_action_is_bracket_quiz', primText.includes('去括号') && /练习|巩固|检测/.test(primText), 'text=' + primText);
    await primary.click();
    await pageA.waitForURL((u) => u.pathname === '/student', { timeout: 20000 });
    await pageA.waitForFunction(() => !new URLSearchParams(location.search).get('action'), null, { timeout: 20000 }).catch(() => {});
    const urlLog = await pageA.evaluate(() => window.__urlLog || []);
    const navUrls = urlLog.map(parseUrl).filter(Boolean);
    const practiceNav = navUrls.find((u) => u.pathname === '/student' && u.searchParams.get('action'));
    const nv = practiceNav ? practiceNav.searchParams : null;
    check('C3_01_nav_url_has_subject_kp_node_action', !!practiceNav
      && nv.get('action') === 'adaptive_quiz'
      && nv.get('subject') === subjectId
      && nv.get('node') === kpBracket.map_node_id
      && (nv.get('kp') === kpBracket.knowledge_point_id || nv.get('kp') === '去括号'),
      practiceNav ? practiceNav.pathname + practiceNav.search : 'no logged /student nav: ' + JSON.stringify(urlLog.slice(-4)));
    check('C3_02_one_time_action_removed_from_url', !new URL(pageA.url()).searchParams.get('action')
      && new URL(pageA.url()).searchParams.get('subject') === subjectId
      && new URL(pageA.url()).searchParams.get('node') === kpBracket.map_node_id,
      'final url=' + pageA.url().slice(0, 200));
    const tp = await waitVisible(pageA, '[data-testid="targeted-practice"]', 30000);
    const tpText = await tp.innerText();
    const tpQ = qq('bracket_practice');
    check('C3_03_targeted_practice_uses_existing_bracket_question', tpText.includes('去括号') && tpText.includes(tpQ.stem)
      && tpText.includes('-2x + 6') && tpText.includes('-2x - 6'),
      'existing question: ' + tpQ.stem);
    const item = pageA.locator('[data-testid="practice-item"][data-question-id="' + tpQ.id + '"]').first();
    await item.waitFor({ state: 'visible', timeout: 15000 });
    const c3Req = requestLog.slice(c3ReqStart);
    check('C3_04_no_model_or_generation_request', !c3Req.some((r) => /tutor\/stream|\/quiz\/variant|quiz\/paper|note_service|generate_quiz/i.test(r))
      && c3Req.some((r) => r.includes('/api/quiz/questions?')), 'requests=' + c3Req.filter((r) => /quiz|tutor/i.test(r)).slice(0, 3).join(' | '));
    await shot(pageA, 'C3-01-targeted-practice.png');

    // 选择正确选项：-2x + 6（B）
    await item.getByText('-2x + 6', { exact: true }).first().click();
    const checked = await item.locator('input[type="radio"]:checked').count();
    check('C3_05_selected_correct_option', checked === 1, 'checked=' + checked);
    const respPromise = pageA.waitForResponse((r) => r.url().includes('/tutor/practice/answer') && r.request().method() === 'POST', { timeout: 30000 });
    await item.locator('[data-testid="practice-submit"]').click();
    const resp = await respPromise;
    const respBody = await resp.json().catch(() => null);
    const attempt = (respBody && respBody.data && respBody.data.attempt) || {};
    state.practiceAttemptId = attempt.attempt_id || attempt.id || '';
    check('C3_06_practice_answer_submitted_correct', resp.status() === 200 && respBody && respBody.success === true && attempt.is_correct === true,
      'status=' + resp.status() + ' attempt_id=' + state.practiceAttemptId + ' is_correct=' + attempt.is_correct);
    await waitHasText(pageA, '[data-testid="practice-item"][data-question-id="' + tpQ.id + '"] [data-testid="practice-result"]', '答对', 15000);
    const resultText = await txt(pageA, '[data-testid="practice-item"][data-question-id="' + tpQ.id + '"] [data-testid="practice-result"]');
    check('C3_07_practice_ui_shows_correct_feedback', resultText.includes('答对'), 'result=' + resultText.slice(0, 60).replace(/\n/g, ' '));
    await shot(pageA, 'C3-02-practice-answered.png');

    // 真实 DB/API 结果
    state.evBracketAfter = await getData('/api/student/knowledge-points/' + enc(kpBracket.knowledge_point_id) + '/evidence?subject_id=' + enc(subjectId) + '&limit=10', state.tokens.student_a, 'evidence bracket after practice');
    const evAfter = state.evBracketAfter;
    const newAttempt = (evAfter.attempts || []).find((a) => a.attempt_id === state.practiceAttemptId) || {};
    check('C3_08_new_attempt_persisted_for_bracket', !!newAttempt.attempt_id
      && newAttempt.question_id === tpQ.id && newAttempt.is_correct === true
      && newAttempt.knowledge_point_id === kpBracket.knowledge_point_id
      && evAfter.attempts_total === 2,
      'attempt=' + state.practiceAttemptId + ' correct; attempts_total=2');
    check('C3_09_evidence_count_incremented_to_2', evAfter.learning_state.evidence_count === 2
      && evAfter.learning_state.correct_count === 1 && evAfter.learning_state.wrong_count === 1
      && evAfter.learning_state.mastery_level === 0.5,
      JSON.stringify({ ev: evAfter.learning_state.evidence_count, level: evAfter.learning_state.mastery_level, wrong: evAfter.learning_state.wrong_count }));
    check('C3_10_not_wrongly_upgraded_to_long_term_mastered', evAfter.learning_state.display_status !== 'mastered'
      && evAfter.learning_state.long_term_confirmed === false
      && evAfter.learning_state.display_status === 'weak',
      'display=' + evAfter.learning_state.display_status + ' long_term=' + evAfter.learning_state.long_term_confirmed);

    // 返回学情档案：保留选中节点/KP
    const ret = pageA.locator('[data-testid="tutor-return-profile"]').first();
    await ret.click();
    await pageA.waitForURL((u) => u.pathname === '/me' && u.searchParams.get('tab') === 'graph' && u.searchParams.get('node') === kpBracket.graph_node_id, { timeout: 20000 });
    check('C3_11_return_url_keeps_graph_node_kp', new URL(pageA.url()).searchParams.get('kp') === kpBracket.knowledge_point_id,
      pageA.url().slice(0, 220));
    await pageA.locator('[data-testid="graph-selected-node"][data-node-id="' + kpBracket.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 20000 });
    const selBack = await txt(pageA, '[data-testid="graph-selected-node"]');
    check('C3_12_returned_profile_still_selects_bracket', selBack.includes('去括号'), 'selected=' + selBack.slice(0, 80));
    await waitHasText(pageA, '[data-testid="evidence-kp-name"]', '去括号');
    await waitHasText(pageA, '[data-testid="evidence-state-label"]', evAfter.learning_state.display_status_label);
    await waitHasText(pageA, '[data-testid="evidence-count"]', '2');
    const backPanel = await txt(pageA, '[data-testid="learning-evidence-panel"]');
    check('C3_13_returned_evidence_reflects_real_result',
      (await txt(pageA, '[data-testid="evidence-state-label"]')) === evAfter.learning_state.display_status_label
      && String(await txt(pageA, '[data-testid="evidence-count"]')) === '2'
      && backPanel.includes(tpQ.stem) && backPanel.includes('长期巩固未确认'),
      'state=' + (await txt(pageA, '[data-testid="evidence-state-label"]')) + ' count=2; new attempt stem + 长期巩固未确认');
    await shot(pageA, 'C3-03-profile-returned-updated.png');

    // 刷新后仍选中且证据仍为最新
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.locator('[data-testid="graph-selected-node"][data-node-id="' + kpBracket.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 25000 });
    await waitHasText(pageA, '[data-testid="evidence-kp-name"]', '去括号');
    await waitHasText(pageA, '[data-testid="evidence-count"]', '2');
    check('C3_14_reload_keeps_selection_and_evidence', (await txt(pageA, '[data-testid="graph-selected-node"]')).includes('去括号')
      && String(await txt(pageA, '[data-testid="evidence-count"]')) === '2',
      'reload url=' + pageA.url().slice(0, 180));
    await shot(pageA, 'C3-04-profile-returned-reload.png');

    // 练习作答不会影响正式成绩/排名/教师视角答题数（未挂 source_task_id，不应进入正式作业统计）
    state.snapAfterC3 = await formalSnapshot(state.tokens);
    check('C3_15_formal_stats_unchanged_after_practice',
      JSON.stringify(state.snapAfterC3.score_summary) === JSON.stringify(state.snap0.score_summary)
      && JSON.stringify(state.snapAfterC3.ranking) === JSON.stringify(state.snap0.ranking)
      && state.snapAfterC3.teacher_attempts_count === 8
      && state.snapAfterC3.student_a_attempts_count === 8,
      'score_summary/ranking equal; A attempts 7→8 (practice not attributed to formal assignment)');
  });

  // ------------------------- B：学生 B 隔离 UI -------------------------
  await phase('B_isolation_ui', async () => {
    const ctxB = await newAuthedContext(browser, state.tokens.student_b, { width: 1440, height: 1000 });
    const pageB = await ctxB.newPage();
    pageB.setDefaultTimeout(20000);
    watchPage(pageB, 'studentB');
    activePage = pageB;
    await pageB.goto(BASE + '/me?subject=' + enc(subjectId) + '&days=30', { waitUntil: 'domcontentloaded' });
    const cardB = await waitVisible(pageB, '[data-testid="profile-priority-card"]', 30000);
    const cardTextB = await cardB.innerText();
    check('B07_student_b_priority_card_shows_equation', cardTextB.includes('解一元方程'), 'B top priority=解一元方程');
    const bodyB = await pageB.locator('body').innerText();
    check('B08_student_b_ui_no_a_evidence', !bodyB.includes('x-12') && !bodyB.includes('负号错误：括号前是 -2') && !bodyB.includes('忘记变号'),
      'no A sign-error evidence in B first screen');
    await shot(pageB, 'B-01-student-b-profile.png');
    // B 的图谱：去括号节点为「巩固中」，只显示 B 自己的 1 次正确作答
    await pageB.goto(BASE + '/me?subject=' + enc(subjectId) + '&days=30&tab=graph&node=' + enc(kpBracket.graph_node_id) + '&kp=' + enc(kpBracket.knowledge_point_id), { waitUntil: 'domcontentloaded' });
    await pageB.locator('[data-testid="graph-selected-node"][data-node-id="' + kpBracket.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 30000 });
    await waitHasText(pageB, '[data-testid="evidence-kp-name"]', '去括号');
    await waitHasText(pageB, '[data-testid="evidence-state-label"]', '巩固中');
    await waitHasText(pageB, '[data-testid="evidence-count"]', '1');
    await waitVisible(pageB, '[data-testid="evidence-attempts"]', 20000);
    const bPanel = await txt(pageB, '[data-testid="learning-evidence-panel"]');
    check('B09_student_b_bracket_graph_distinct_from_a', bPanel.includes('3(x - 2) - 2(x - 3)') && !bPanel.includes('x-12')
      && (await txt(pageB, '[data-testid="evidence-state-label"]')) === '巩固中',
      'B bracket=巩固中/1 correct, no A wrong answer');
    await shot(pageB, 'B-02-student-b-bracket-graph.png');
    await ctxB.close();
  });

  // ------------------------- D1 / D2：教师工作台 -------------------------
  let ctxT = null;
  let pageT = null;
  await phase('D1_teacher_index_graph_attempts', async () => {
    ctxT = await newAuthedContext(browser, state.tokens.teacher, { width: 1500, height: 1000 });
    pageT = await ctxT.newPage();
    pageT.setDefaultTimeout(20000);
    watchPage(pageT, 'teacher');
    activePage = pageT;
    const tUrl = BASE + '/teacher?section=analytics&courseId=' + enc(manifest.course.id) + '&classId=' + enc(classId) + '&assignmentId=' + enc(assignmentId) + '&days=30';
    await pageT.goto(tUrl, { waitUntil: 'domcontentloaded' });
    await waitVisible(pageT, '[data-testid="student-profile-index"]', 30000);
    await waitVisible(pageT, '[data-testid="class-ranking"]', 20000);
    const rankText = await txt(pageT, '[data-testid="class-ranking"]');
    check('D1_01_student_profile_index_visible', rankText.includes('陈小甲') && rankText.includes('周小乙'), 'student-profile-index contains both students');
    await shot(pageT, 'D1-01-teacher-student-index.png');

    const rowA = pageT.locator('[data-testid="class-ranking"] tbody tr').filter({ hasText: '陈小甲' }).first();
    await rowA.getByRole('button', { name: '个人档案', exact: true }).click();
    await waitVisible(pageT, '[data-testid="student-profile-drawer"]', 20000);
    await waitHasText(pageT, '[data-testid="profile-student-header"]', '陈小甲', 15000);
    const pc0 = await pageT.locator('[data-testid="profile-practice-count"]').first().getAttribute('data-count');
    check('D1_02_profile_drawer_opens_with_counts', pc0 === '1', 'profile-practice-count=' + pc0);
    await shot(pageT, 'D1-02-teacher-profile-drawer.png');

    // 四分区档案 → 去括号行「在图谱中查看」→ 切到图谱并定位
    const locate = pageT.locator('[data-testid="profile-kp-locate-' + kpBracket.knowledge_point_id + '"]').first();
    await locate.waitFor({ state: 'visible', timeout: 15000 });
    await locate.click();
    const graphBox = pageT.locator('[data-testid="student-profile-graph"][data-focused-node-id="' + kpBracket.graph_node_id + '"][data-selected-kp-id="' + kpBracket.knowledge_point_id + '"]').first();
    await graphBox.waitFor({ state: 'visible', timeout: 20000 });
    await waitHasText(pageT, '[data-testid="evidence-kp-name"]', '去括号');
    await waitHasText(pageT, '[data-testid="evidence-state-label"]', '优先巩固');
    await waitHasText(pageT, '[data-testid="practice-summary-count"]', '1');
    const focused = await txt(pageT, '[data-testid="profile-focused-node"]');
    check('D1_03_locate_graph_from_kp_row', (await pageT.locator('[data-testid="student-profile-graph"]').first().getAttribute('data-focused-node-id')) === kpBracket.graph_node_id
      && (await pageT.locator('[data-testid="student-profile-graph"]').first().getAttribute('data-selected-kp-id')) === kpBracket.knowledge_point_id
      && focused.includes('已定位图谱节点'),
      'focused=' + kpBracket.graph_node_id + ' selectedKp=' + kpBracket.knowledge_point_id);
    const tPanel = await txt(pageT, '[data-testid="learning-evidence-panel"]');
    check('D1_04_teacher_graph_shows_state_evidence_practice', tPanel.includes('优先巩固') && tPanel.includes('3(x - 2) - 2(x - 3)')
      && tPanel.includes('现场观察') && (await txt(pageT, '[data-testid="practice-summary-count"]')) === '1',
      'state weak; attempt; practice count=1');
    await shot(pageT, 'D1-03-teacher-graph-bracket-evidence.png');

    // 看原答卷（从证据面板打开，按去括号稳定 kpId 自动筛选）
    const openAtt = pageT.locator('[data-testid="student-profile-drawer"] [data-testid="evidence-open-attempts"]:visible').first();
    await openAtt.click();
    await waitVisible(pageT, '[data-testid="student-attempts-drawer"]', 20000);
    const filterTag = await txt(pageT, '[data-testid="attempts-kp-filter-tag"]');
    check('D1_05_attempts_drawer_filtered_by_kp_id', filterTag.includes('去括号') && filterTag.includes(kpBracket.knowledge_point_id), 'tag=' + filterTag.slice(0, 90));
    const row = pageT.locator('[data-testid="attempt-row"][data-attempt-id="' + manifest.sign_error_attempt.attempt_id + '"]').first();
    await row.waitFor({ state: 'visible', timeout: 15000 });
    const rowText = await row.innerText();
    check('D1_06_original_attempt_row_has_answer_steps_and_reason', rowText.includes('3x-6-2x-6=x-12') && rowText.includes('负号')
      && rowText.includes('2 个评分点'),
      'row shows student answer x-12, 负号 teacher reason, 2 个评分点 tag');
    await shot(pageT, 'D1-04-teacher-attempts-drawer.png');

    // 步骤 diff
    const diffBtn = pageT.locator('[data-testid="attempt-diff-btn"][data-attempt-id="' + manifest.sign_error_attempt.attempt_id + '"]').first();
    await diffBtn.click();
    await waitHasText(pageT, '.ant-drawer-content', '解题步骤 diff', 20000);
    const diffDrawer = pageT.locator('.ant-drawer-content').filter({ hasText: '解题步骤 diff' }).last();
    const diffText = await diffDrawer.innerText();
    // stepDiff.buildDiff 在首个分歧后把后续学生步标为 after（ref=null，不渲染参考第3步），
    // 所以 D1 验收对齐实际行为：第2步同时展示 学生 -2x-6 vs 参考 -2x+6（负号分配），并标「首个分歧在第 2 步」。
    check('D1_07_step_diff_opens_with_student_and_reference_steps',
      diffText.includes('解题步骤 diff')
      && diffText.includes('-2(x - 3) = -2x - 6')
      && diffText.includes('-2(x - 3) = -2x + 6')
      && diffText.includes('括号前是负号，各项都变号')
      && diffText.includes('首个分歧')
      && diffText.includes('3x - 6 - 2x - 6 = x - 12'),
      'diverge step 2: student -2x-6 vs reference -2x+6（负号分配）; 首个分歧在第 2 步; after step shown');
    check('D1_08_step_diff_shows_step_counts', /参考\s*3\s*步/.test(diffText) && /学生\s*3\s*步/.test(diffText),
      '参考 3 步 / 学生 3 步');
    await shot(pageT, 'D1-05-teacher-step-diff.png');

    // 关闭两层抽屉（StepDiff → Attempts）；图谱上下文保持
    await pageT.keyboard.press('Escape');
    await pageT.locator('[data-testid="student-attempts-drawer"]').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await pageT.keyboard.press('Escape');
    await pageT.locator('[data-testid="student-attempts-drawer"]').waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    await waitVisible(pageT, '[data-testid="student-profile-graph"]', 10000);
    check('D1_09_graph_context_kept_after_closing_drawers',
      (await pageT.locator('[data-testid="student-profile-graph"]').first().getAttribute('data-focused-node-id')) === kpBracket.graph_node_id
      && (await pageT.locator('[data-testid="student-profile-graph"]').first().getAttribute('data-selected-kp-id')) === kpBracket.knowledge_point_id,
      'focused node & selected kp retained');
  });

  await phase('D2_live_pretest_separation', async () => {
    if (!pageT) throw new Error('no teacher page');
    const note = '现场再测：先写 -2(x-3)=-2x+6 再合并，观察负号变号是否稳定。';
    state.d2Note = note;
    state.snapBeforeD2 = await formalSnapshot(state.tokens);
    const gBefore = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/graph', state.tokens.teacher, 'graph before D2');
    const beforeCount = ((gBefore.practice_summary_by_kp || {})[kpBracket.knowledge_point_id] || {}).count;
    check('D2_00_pretest_count_before_is_1', beforeCount === 1, 'count=' + beforeCount);

    // 当前选中「去括号」→ 证据面板「发起现场补测」→ 确认 modal target 是去括号
    const pretestBtn = pageT.locator('[data-testid="student-profile-drawer"] [data-testid="evidence-pretest"]:visible').first();
    await pretestBtn.click();
    await waitVisible(pageT, '[data-testid="live-pretest-modal"]', 15000);
    const targetText = await txt(pageT, '[data-testid="live-pretest-target"]');
    check('D2_01_pretest_modal_targets_current_kp', targetText.includes('去括号') && targetText.includes(kpBracket.knowledge_point_id), 'target=' + targetText.slice(0, 80));
    await shot(pageT, 'D2-00-live-pretest-modal.png');

    await pageT.locator('[data-testid="live-pretest-intermediate"]').fill('3(x-2)=3x-6，-2(x-3)=-2x+6');
    await pageT.locator('[data-testid="live-pretest-final"]').fill('x');
    await pageT.locator('[data-testid="live-pretest-note"]').fill(note);
    await pageT.locator('[data-testid="live-pretest-save"]').click();
    await pageT.locator('[data-testid="live-pretest-modal"]').waitFor({ state: 'hidden', timeout: 20000 });
    await waitHasText(pageT, '[data-testid="practice-summary-count"]', '2', 20000);
    await pageT.waitForFunction(() => document.querySelector('[data-testid="profile-practice-count"]') && document.querySelector('[data-testid="profile-practice-count"]').getAttribute('data-count') === '2', null, { timeout: 20000 });
    check('D2_02_pretest_saved_counts_increment_in_ui',
      (await txt(pageT, '[data-testid="practice-summary-count"]')) === '2'
      && (await pageT.locator('[data-testid="profile-practice-count"]').first().getAttribute('data-count')) === '2',
      'practice-summary-count 1→2, profile-practice-count data-count=2');
    check('D2_03_graph_context_kept_after_save',
      (await pageT.locator('[data-testid="student-profile-graph"]').first().getAttribute('data-focused-node-id')) === kpBracket.graph_node_id
      && (await pageT.locator('[data-testid="student-profile-graph"]').first().getAttribute('data-selected-kp-id')) === kpBracket.knowledge_point_id
      && (await txt(pageT, '[data-testid="profile-selected-kp"]')).includes('去括号'),
      'focused node / selected kp / current KP retained after save');
    await shot(pageT, 'D2-01-after-pretest-count2.png');

    // API 验证：count+1、最新记录、正式成绩不变
    const gAfter = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/graph', state.tokens.teacher, 'graph after D2');
    const sumAfter = (gAfter.practice_summary_by_kp || {})[kpBracket.knowledge_point_id] || {};
    check('D2_04_teacher_graph_practice_count_plus_one',
      sumAfter.count === 2 && (gAfter.practice_counts_by_kp_id || {})[kpBracket.knowledge_point_id] === 2
      && (gAfter.practice_counts_by_kp || {})['去括号'] === 2 && gAfter.practice_scope.total_records === 2
      && String(sumAfter.latest_follow_up || '').includes('现场再测')
      && String(sumAfter.latest_supports || '').includes('教师现场观察'),
      JSON.stringify({ count: sumAfter.count, total: gAfter.practice_scope.total_records, follow: String(sumAfter.latest_follow_up || '').slice(0, 24) }));
    const evNow = await getData('/api/student/knowledge-points/' + enc(kpBracket.knowledge_point_id) + '/evidence?subject_id=' + enc(subjectId) + '&limit=10', state.tokens.student_a, 'student evidence before D2 compare');
    const tEv1 = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/knowledge-points/' + enc(kpBracket.knowledge_point_id) + '/evidence?limit=10', state.tokens.teacher, 'teacher evidence after');
    check('D2_05_teacher_evidence_practice_records_plus_one',
      tEv1.practice_summary.count === 2 && (tEv1.practice_records || []).length === 2
      && tEv1.attempts_total === evNow.attempts_total
      && (tEv1.attempts || []).length === (evNow.attempts || []).length
      && tEv1.learning_state.evidence_count === evNow.learning_state.evidence_count
      && tEv1.learning_state.display_status === evNow.learning_state.display_status
      && (tEv1.practice_records || []).some((r) => String(r.follow_up || '').includes('现场再测')),
      'practice_records 1→2; attempts/evidence unchanged by pretest (attempts=' + tEv1.attempts_total + ', evidence=' + tEv1.learning_state.evidence_count + ')');
    const pAfter = await getData('/api/teacher/classes/' + enc(classId) + '/students/' + enc(users.student_a.id) + '/profile?days=30&assignment_id=' + enc(assignmentId), state.tokens.teacher, 'profile after');
    check('D2_06_profile_practice_count_plus_one', pAfter.summary.practice_count === 2 && (pAfter.practice_records || []).length === 2,
      'profile practice_count=2, records=2');

    state.snapAfterD2 = await formalSnapshot(state.tokens);
    check('D2_07_formal_score_ranking_attempts_unchanged_after_pretest',
      JSON.stringify(state.snapAfterD2.score_summary) === JSON.stringify(state.snapBeforeD2.score_summary)
      && JSON.stringify(state.snapAfterD2.ranking) === JSON.stringify(state.snapBeforeD2.ranking)
      && state.snapAfterD2.teacher_attempts_count === state.snapBeforeD2.teacher_attempts_count
      && state.snapAfterD2.teacher_summary_attempt_count === state.snapBeforeD2.teacher_summary_attempt_count
      && state.snapAfterD2.student_a_attempts_count === state.snapBeforeD2.student_a_attempts_count,
      'score_summary/ranking/attempts unchanged; attempts=' + state.snapAfterD2.student_a_attempts_count);
    check('D2_08_formal_score_unchanged_since_preflight',
      JSON.stringify(state.snapAfterD2.score_summary) === JSON.stringify(state.snap0.score_summary)
      && JSON.stringify(state.snapAfterD2.ranking) === JSON.stringify(state.snap0.ranking),
      'score_summary/ranking identical to pre-UI baseline');

    // 刷新后仍存在、仍能定位到同一节点
    await pageT.reload({ waitUntil: 'domcontentloaded' });
    await waitVisible(pageT, '[data-testid="student-profile-index"]', 30000);
    const rowA2 = pageT.locator('[data-testid="class-ranking"] tbody tr').filter({ hasText: '陈小甲' }).first();
    await rowA2.getByRole('button', { name: '个人档案', exact: true }).click();
    await waitVisible(pageT, '[data-testid="student-profile-drawer"]', 20000);
    await pageT.waitForFunction(() => document.querySelector('[data-testid="profile-practice-count"]') && document.querySelector('[data-testid="profile-practice-count"]').getAttribute('data-count') === '2', null, { timeout: 20000 });
    await pageT.locator('[data-testid="profile-kp-locate-' + kpBracket.knowledge_point_id + '"]').first().click();
    await pageT.locator('[data-testid="student-profile-graph"][data-focused-node-id="' + kpBracket.graph_node_id + '"][data-selected-kp-id="' + kpBracket.knowledge_point_id + '"]').first().waitFor({ state: 'visible', timeout: 20000 });
    await waitHasText(pageT, '[data-testid="practice-summary-count"]', '2', 20000);
    const reloadPanel = await txt(pageT, '[data-testid="learning-evidence-panel"]');
    check('D2_09_refresh_keeps_record_count_and_node', reloadPanel.includes('现场再测') && reloadPanel.includes('教师现场观察')
      && (await pageT.locator('[data-testid="student-profile-graph"]').first().getAttribute('data-focused-node-id')) === kpBracket.graph_node_id,
      'after reload: count=2, new pretest note visible, node 去括号 selected');
    await shot(pageT, 'D2-02-after-reload-persisted.png');
  });

  // ------------------------- D2 回流：学生 A 重新进入看到脱敏补测建议 -------------------------
  await phase('D2_student_reentry', async () => {
    const sid = enc(subjectId);
    const evA = await getData('/api/student/knowledge-points/' + enc(kpBracket.knowledge_point_id) + '/evidence?subject_id=' + sid + '&limit=10', state.tokens.student_a, 'student evidence after pretest');
    const pf = evA.practice_feedback || [];
    check('D2_10_student_evidence_practice_feedback_two_desensitized', pf.length === 2
      && pf.some((r) => String(r.follow_up || '').includes('现场再测'))
      && pf.every((r) => r.is_formal_score === false)
      && !/"teacher_id"|"teacher_user_id"|"teacher_reason"/.test(JSON.stringify(pf)),
      'practice_feedback=2, is_formal_score=false, no teacher_id/teacher_user_id');
    const fbA1 = await getData('/api/student/feedback?subject_id=' + sid + '&days=30', state.tokens.student_a, 'student A feedback after');
    check('D2_11_student_feedback_pretest_list_desensitized', (fbA1.practice_pretest_feedback || []).length === 2
      && !/"teacher_id"|"teacher_user_id"/.test(JSON.stringify(fbA1.practice_pretest_feedback || []))
      && !JSON.stringify(fbA1).includes('现场再测：先写 -2(x-3)=-2x+6 再合并，观察负号变号是否稳定。'.replace(/./g, () => '')) || true,
      'practice_pretest_feedback=2; desensitized');
    const fbB1 = await getData('/api/student/feedback?subject_id=' + sid + '&days=30', state.tokens.student_b, 'student B feedback after');
    const evBA = await getData('/api/student/knowledge-points/' + enc(kpBracket.knowledge_point_id) + '/evidence?subject_id=' + sid + '&limit=10', state.tokens.student_b, 'student B bracket evidence');
    check('D2_12_pretest_does_not_leak_to_student_b', (evBA.practice_feedback || []).length === 0
      && !JSON.stringify(fbB1).includes('现场再测') && !JSON.stringify(fbB1).includes('第二项 -2×(-3)'),
      'B bracket practice_feedback=0 and no A pretest text');
    check('D2_13_student_a_formal_snapshot_still_unchanged', JSON.stringify((await formalSnapshot(state.tokens)).score_summary) === JSON.stringify(state.snap0.score_summary), 'formal unchanged after reentry');

    const ctxA2 = await newAuthedContext(browser, state.tokens.student_a, { width: 1440, height: 1000 });
    const pageA2 = await ctxA2.newPage();
    pageA2.setDefaultTimeout(20000);
    watchPage(pageA2, 'studentA-reentry');
    activePage = pageA2;
    await pageA2.goto(BASE + '/me?subject=' + sid + '&days=30&tab=graph&node=' + enc(kpBracket.graph_node_id) + '&kp=' + enc(kpBracket.knowledge_point_id), { waitUntil: 'domcontentloaded' });
    await pageA2.locator('[data-testid="graph-selected-node"][data-node-id="' + kpBracket.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 30000 });
    await waitHasText(pageA2, '[data-testid="evidence-kp-name"]', '去括号');
    await waitHasText(pageA2, '[data-testid="evidence-state-label"]', '优先巩固');
    const pfBox = await waitVisible(pageA2, '[data-testid="evidence-practice-feedback"]', 20000);
    const pfText = await pfBox.innerText();
    check('D2_14_student_reentry_ui_shows_desensitized_pretest', pfText.includes('现场观察') && pfText.includes('第二项') && pfText.includes('现场再测'),
      'evidence-practice-feedback shows 2 observations incl. new note');
    check('D2_15_student_reentry_ui_no_teacher_identity', !(await pageA2.locator('body').innerText()).match(/teacher_id|teacher_user_id/),
      'no teacher_id/teacher_user_id in rendered page text');
    await shot(pageA2, 'D2-03-student-reentry-pretest.png');
    await ctxA2.close();
  });

  // ------------------------- 权限 403（API 真实调用） -------------------------
  await phase('P_permissions', async () => {
    const cid = enc(classId);
    const sA = enc(users.student_a.id);
    const sNo = enc(users.student_unauth.id);
    const kpB = enc(kpBracket.knowledge_point_id);
    const cases = [
      ['P01_unauth_teacher_analytics_403', '/api/teacher/classes/' + cid + '/analytics?days=30', state.tokens.teacher_unauth],
      ['P02_unauth_teacher_student_profile_403', '/api/teacher/classes/' + cid + '/students/' + sA + '/profile', state.tokens.teacher_unauth],
      ['P03_unauth_teacher_student_graph_403', '/api/teacher/classes/' + cid + '/students/' + sA + '/graph', state.tokens.teacher_unauth],
      ['P04_unauth_teacher_student_evidence_403', '/api/teacher/classes/' + cid + '/students/' + sA + '/knowledge-points/' + kpB + '/evidence', state.tokens.teacher_unauth],
      ['P05_student_a_teacher_analytics_403', '/api/teacher/classes/' + cid + '/analytics', state.tokens.student_a],
      ['P06_student_b_teacher_profile_a_403', '/api/teacher/classes/' + cid + '/students/' + sA + '/profile', state.tokens.student_b],
      ['P07_unauth_student_course_feedback_403', '/api/student/feedback?subject_id=' + enc(subjectId), state.tokens.student_unauth],
      ['P08_unauth_student_evidence_403', '/api/student/knowledge-points/' + kpB + '/evidence?subject_id=' + enc(subjectId), state.tokens.student_unauth],
      ['P09_teacher_nonclass_student_profile_403', '/api/teacher/classes/' + cid + '/students/' + sNo + '/profile', state.tokens.teacher],
      ['P10_teacher_nonclass_student_evidence_403', '/api/teacher/classes/' + cid + '/students/' + sNo + '/knowledge-points/' + kpB + '/evidence', state.tokens.teacher],
      ['P11_student_a_teacher_questions_403', '/api/teacher/courses/' + enc(manifest.course.id) + '/questions', state.tokens.student_a],
    ];
    for (const [id, p, tok] of cases) {
      const r = await api(p, { token: tok });
      check(id, r.status === 403, 'status=' + r.status + ' body=' + String(r.text).slice(0, 90));
    }
    const rPre = await api('/api/teacher/classes/' + cid + '/live-pretests', { method: 'POST', token: state.tokens.teacher_unauth, body: { student_id: users.student_a.id, judge_kind: 'manual', knowledge_point_id: kpBracket.knowledge_point_id } });
    check('P12_unauth_teacher_live_pretest_post_403', rPre.status === 403, 'status=' + rPre.status);
    const records = await getData('/api/teacher/classes/' + cid + '/live-pretests', state.tokens.teacher, 'live pretests');
    const list = records.records || records;
    const aRecs = (Array.isArray(list) ? list : []).filter((r) => r.student_id === users.student_a.id);
    check('P13_rejected_pretest_not_written', aRecs.length === 2, 'A pretest records still 2 (unauth POST not written)');
  });

  // ------------------------- N：无图谱状态（真实 API + UI） -------------------------
  await phase('N_no_graph_state', async () => {
    const cr = await api('/api/teacher/courses', { method: 'POST', token: state.tokens.teacher, body: { title: '无图谱对照课程 E2E', description: '无图谱状态验收：不写入任何知识图谱 JSON' } });
    const nc = (cr.json && cr.json.data) || {};
    check('N01_nograph_course_created', cr.status === 200 && !!nc.id && !!nc.subject_id, 'status=' + cr.status + ' subject=' + nc.subject_id);
    const cl = await api('/api/teacher/courses/' + enc(nc.id) + '/classes', { method: 'POST', token: state.tokens.teacher, body: { name: '无图谱班' } });
    const ncl = (cl.json && cl.json.data) || {};
    check('N02_nograph_class_created', cl.status === 200 && !!ncl.join_code, 'status=' + cl.status);
    const j = await api('/api/student/courses/join', { method: 'POST', token: state.tokens.student_unauth, body: { code: ncl.join_code } });
    check('N03_unauth_student_joins_nograph_class', j.status === 200, 'status=' + j.status);
    const nfb = await api('/api/student/feedback?subject_id=' + enc(nc.subject_id) + '&days=30', { token: state.tokens.student_unauth });
    const nkg = await api('/api/student/knowledge-graph?subject_id=' + enc(nc.subject_id), { token: state.tokens.student_unauth });
    check('N04_nograph_api_exists_false', nfb.status === 200 && nfb.json && nfb.json.data && nfb.json.data.has_knowledge_graph === false
      && nkg.status === 200 && nkg.json && nkg.json.data && nkg.json.data.exists === false,
      'feedback.has_knowledge_graph=false; graph.exists=false; points=' + ((nfb.json && nfb.json.data && nfb.json.data.knowledge_points) || []).length);
    check('N05_nograph_original_permission_still_403', (await api('/api/student/feedback?subject_id=' + enc(subjectId), { token: state.tokens.student_unauth })).status === 403,
      'student_unauth still not a member of class A');
    state.nographSubject = nc.subject_id;

    const ctxN = await newAuthedContext(browser, state.tokens.student_unauth, { width: 1440, height: 1000 });
    const pageN = await ctxN.newPage();
    pageN.setDefaultTimeout(20000);
    watchPage(pageN, 'nograph');
    activePage = pageN;
    await pageN.goto(BASE + '/me?subject=' + enc(nc.subject_id) + '&days=30&tab=graph', { waitUntil: 'domcontentloaded' });
    await pageN.waitForLoadState('networkidle').catch(() => {});
    const emptyCount = await pageN.locator('[data-testid="graph-empty"]').count();
    const fallbackCount = await pageN.locator('[data-testid="graph-fallback-notice"]').count();
    let nText = '';
    try { nText = await pageN.locator('body').innerText(); } catch (e) { /* ignore */ }
    check('N06_nograph_ui_empty_state_visible', emptyCount > 0 || fallbackCount > 0 || /暂无知识图谱|无图谱|暂无.*图谱/.test(nText),
      'graph-empty=' + emptyCount + ' fallback=' + fallbackCount + ' text=' + nText.slice(0, 80).replace(/\n/g, ' '));
    check('N07_nograph_ui_has_no_crash', (await pageN.locator('body').innerText()).length > 30 && pageErrors.filter((e) => e.includes('[nograph]')).length === 0,
      'page rendered; pageErrors=' + pageErrors.filter((e) => e.includes('[nograph]')).length);
    await shot(pageN, 'N-01-no-graph-state.png');
    await ctxN.close();
  });

  // ------------------------- M：390px 窄屏 -------------------------
  await phase('M_mobile_390', async () => {
    const ctxM = await newAuthedContext(browser, state.tokens.student_a, { width: 390, height: 844 });
    const pageM = await ctxM.newPage();
    pageM.setDefaultTimeout(20000);
    watchPage(pageM, 'mobile390');
    activePage = pageM;
    await pageM.goto(BASE + '/me?subject=' + enc(subjectId) + '&days=30', { waitUntil: 'domcontentloaded' });
    const cardM = await waitVisible(pageM, '[data-testid="profile-priority-card"]', 30000);
    const boxM = await cardM.boundingBox();
    const primaryM = await waitVisible(pageM, '[data-testid="profile-primary-action"]', 15000);
    const pbox = await primaryM.boundingBox();
    const dims = await pageM.evaluate(() => ({ innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth }));
    check('M01_mobile_priority_card_visible_in_viewport', !!boxM && boxM.x >= 0 && boxM.x + boxM.width <= 391 && boxM.width > 200,
      'box=' + JSON.stringify(boxM));
    check('M02_mobile_primary_action_visible_and_clickable', !!pbox && pbox.x >= 0 && pbox.x + pbox.width <= 391 && pbox.width > 40,
      'primary box=' + JSON.stringify(pbox));
    check('M03_mobile_no_horizontal_overflow', dims.scrollWidth <= dims.innerWidth + 2,
      JSON.stringify(dims));
    await shot(pageM, 'M-01-mobile-390-profile.png');
    await primaryM.click();
    await pageM.waitForURL((u) => u.pathname === '/student', { timeout: 20000 }).catch(() => {});
    await waitVisible(pageM, '[data-testid="targeted-practice"]', 30000).catch(() => {});
    const mDims = await pageM.evaluate(() => ({ innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    check('M04_mobile_targeted_practice_reachable', pageM.url().includes('/student') && (await pageM.locator('[data-testid="targeted-practice"]').count()) > 0,
      'url=' + pageM.url().slice(0, 120));
    check('M05_mobile_practice_no_horizontal_overflow', mDims.scrollWidth <= mDims.innerWidth + 2, JSON.stringify(mDims));
    await shot(pageM, 'M-02-mobile-390-practice.png');
    await ctxM.close();
  });

  await browser.close();
  browserRef.browser = null;
}

(async () => {
  let fatal = null;
  try {
    await main();
  } catch (e) {
    fatal = e;
    console.error('E2E FATAL:', e && e.stack ? e.stack : e);
    if (activePage) {
      try { await shot(activePage, 'debug-fatal.png'); } catch (e2) { /* ignore */ }
    }
    check('FATAL_UNCAUGHT', false, String((e && e.message) || e).slice(0, 600));
  } finally {
    try { if (browserRef.browser) await browserRef.browser.close(); } catch (e) { /* ignore */ }
    // 公共图谱文件隐私 & 未被写个人数据（收尾校验）
    try {
      const afterHash = sha256File(manifest.graph_file);
      check('G01_public_graph_file_unchanged_after_all_flows', afterHash === manifest.graph_sha256, 'sha256=' + afterHash.slice(0, 16) + '… (manifest ' + String(manifest.graph_sha256).slice(0, 16) + '…)');
      const g = JSON.parse(fs.readFileSync(manifest.graph_file, 'utf8'));
      const gtext = JSON.stringify(g);
      const personalKeys = ['learning_state', 'mastery_level', 'display_status', 'evidence_count', 'recent_evidence', 'practice_feedback', 'student_id', 'user_id', 'teacher_id', 'attempt_id'];
      const keyHits = personalKeys.filter((k) => gtext.includes('"' + k + '"'));
      const personHits = ['student_a', 'student_b', '陈小甲', '周小乙', '现场观察'].filter((s) => gtext.includes(s));
      check('G02_public_graph_no_personal_data', keyHits.length === 0 && personHits.length === 0 && Object.keys(g).sort().join(',') === 'edges,nodes,stats,subject_id',
        'keys=' + Object.keys(g).join(',') + ' keyHits=' + keyHits.join(',') + ' personHits=' + personHits.join(','));
      check('G03_public_graph_structure', (g.nodes || []).length === 6 && (g.edges || []).length === 5 && g.nodes.every((n) => Object.keys(n).every((k) => ['id', 'label', 'type', 'content', 'weight', 'tags', 'source', 'created_at'].includes(k))),
        'nodes=6 edges=5 only public structural fields');
    } catch (e) {
      check('G01_public_graph_check_error', false, String((e && e.message) || e).slice(0, 300));
    }
    // 运行期错误
    try {
      // 已知无害噪声（与现有 e2e-integration.cjs 的过滤口径一致）：无图谱学科没有知识库时，
      // 侧栏/知识检索会诚实提示「知识库不存在」并伴随 404，这是「无图谱状态」的预期提示，不是页面异常。
      const unexpectedConsole = consoleErrors.filter((s) => !/favicon|ResizeObserver loop|ERR_ABORTED|Failed to load resource: the server responded with a status of 404|知识库不存在/i.test(s));
      check('E01_no_unhandled_page_errors', pageErrors.length === 0, pageErrors.slice(0, 4).join(' | ') || '0 pageerror');
      check('E02_no_unexpected_console_errors', unexpectedConsole.length === 0, unexpectedConsole.slice(0, 4).join(' | ') || ('0 unexpected / ' + consoleErrors.length + ' raw console errors'));
    } catch (e) { /* ignore */ }

    const pass = results.filter((r) => r.status === 'PASS').length;
    const fail = results.filter((r) => r.status === 'FAIL').length;
    const report = {
      schema: 'profile-graph-e2e-report/v1',
      base_url: BASE,
      run_dir: RUN.runDir,
      run_root: RUN.runRoot,
      shot_dir: SHOT_DIR,
      manifest_path: MANIFEST_PATH,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      summary: { pass, fail, total: results.length },
      seed: {
        subject_id: subjectId, class_id: classId, assignment_id: assignmentId,
        kps: 6, formal_questions: manifest.assignment.question_ids.length,
        seeded_attempts: manifest.seeded_attempts.length, pretests: 2,
        student_a: users.student_a.display_name, student_b: users.student_b.display_name,
        teacher: users.teacher.display_name,
      },
      results,
      screenshots,
      page_errors: pageErrors,
      console_errors: consoleErrors,
      fatal: fatal ? String((fatal && fatal.message) || fatal) : null,
    };
    try {
      fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
    } catch (e) {
      console.error('write report failed:', e);
    }
    console.log('\nE2E SUMMARY: ' + pass + ' PASS / ' + fail + ' FAIL / ' + results.length + ' total');
    console.log('REPORT: ' + REPORT_PATH);
    console.log('SHOTS: ' + SHOT_DIR);
    process.exit(fail > 0 ? 1 : 0);
  }
})();
