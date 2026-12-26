'use strict';
/*
 * 个人学情档案 × 知识图谱 —— 第一阶段返工「独立复验」浏览器反例 (verifier, task-12)
 *
 * 独立于 reviewer 的 wronguser.cjs / teacher.cjs / student.cjs / ids.cjs / mobile.cjs，
 * 用同一批反例重写断言：不依赖 reviewer 目录、不修改产品代码、不改旧 shots 或旧 run。
 *
 * 运行（要求：全新的隔离 seed run；本脚本会真实作答/补测，写入 run data）：
 *   E2E_BASE_URL=http://127.0.0.1:8013 ^
 *   E2E_SEED_MANIFEST=<run>\manifest\e2e_seed_manifest.json ^
 *   E2E_SHOT_DIR=<run>\shots ^
 *   E2E_OUT_DIR=<run>\review-evidence ^
 *   node scripts/e2e/e2e-profile-graph-rework-review.cjs
 *
 * 可选：
 *   E2E_GROUPS=p0,url,p2,urlid,p14,p13   （默认全部）
 *   E2E_MULTI_BASE_URL=http://127.0.0.1:8026 （合法多点节点 fixture 的服务；缺省则多点项记 SKIP）
 *   E2E_MULTI_MANIFEST=<同一 manifest>（多点为同一数据副本改 graph 文件，ID 保持一致）
 *
 * 断言失败不会中止整组；退出码 1 表示存在 FAIL。报告写 E2E_OUT_DIR/rework-review-report.json。
 * 注意：本脚本写真实学习数据，必须一个 run 只跑一次；请用新 seed run / 新副本。
 */
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const { chromium } = require(path.join(REPO_ROOT, 'frontend/node_modules/playwright'));

function fatal(msg) { console.error('[FATAL] ' + msg); process.exit(2); }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const BASE = (process.env.E2E_BASE_URL || 'http://127.0.0.1:8013').replace(/\/$/, '');
const RUN_DIR = process.env.E2E_RUN_DIR || '';
const MANIFEST_PATH = process.env.E2E_SEED_MANIFEST
  || (RUN_DIR ? path.join(RUN_DIR, 'manifest', 'e2e_seed_manifest.json') : '');
const SHOT_DIR = process.env.E2E_SHOT_DIR || (RUN_DIR ? path.join(RUN_DIR, 'shots') : '');
if (!MANIFEST_PATH || !fs.existsSync(MANIFEST_PATH)) fatal('缺少 E2E_SEED_MANIFEST（或 E2E_RUN_DIR）: ' + MANIFEST_PATH);
if (!SHOT_DIR) fatal('缺少 E2E_SHOT_DIR（或 E2E_RUN_DIR）');
const OUT_DIR = process.env.E2E_OUT_DIR || SHOT_DIR;
const REPORT_PATH = path.join(OUT_DIR, 'rework-review-report.json');

function assertSafeOutDir(p, label) {
  const norm = path.resolve(p).replace(/\\/g, '/').toLowerCase();
  if (norm.includes('git_text_e2e_review_1798254881080')) fatal(label + ' 不允许指向 reviewer 目录: ' + p);
  if (/\/git_text\/data(\/|$)/.test(norm)) fatal(label + ' 不允许指向正式 data: ' + p);
  if (norm.includes('git_text_release')) fatal(label + ' 不允许指向 release: ' + p);
}
assertSafeOutDir(SHOT_DIR, 'E2E_SHOT_DIR');
assertSafeOutDir(OUT_DIR, 'E2E_OUT_DIR');
fs.mkdirSync(SHOT_DIR, { recursive: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
if (!manifest.users || !manifest.knowledge_points || !manifest.course) fatal('manifest 结构缺少 users/knowledge_points/course');
const subject = manifest.course.subject_id;
const courseId = manifest.course.id;
const classId = manifest.class.id;
const assignmentId = manifest.assignment.id;
const users = manifest.users;
const studentAId = users.student_a.id;
const studentBId = users.student_b.id;
const kpBracket = manifest.knowledge_points['去括号'];
const kpSimplify = manifest.knowledge_points['整式化简'];
const kpSymbol = manifest.knowledge_points['符号规则'];
for (const [label, v] of [['去括号', kpBracket], ['整式化简', kpSimplify], ['符号规则', kpSymbol]]) {
  if (!v || !v.knowledge_point_id || !v.graph_node_id) fatal('manifest knowledge_points 缺少 ' + label);
}
const qBracketPractice = manifest.questions['bracket_practice'];
const qBracket1 = manifest.questions['bracket_1'];
const qSimplify2 = manifest.questions['simplify_2'];
if (!qBracketPractice || !qBracket1 || !qSimplify2) fatal('manifest 缺少 bracket_practice / bracket_1 / simplify_2');
const A_NAME = users.student_a.display_name || '陈小甲';
const B_NAME = users.student_b.display_name || '周小乙';

const ALL_GROUPS = ['p0', 'url', 'p2', 'urlid', 'p14', 'p13'];
const GROUPS = (process.env.E2E_GROUPS || ALL_GROUPS.join(',')).split(',').map((s) => s.trim()).filter(Boolean);

const results = [];
const screenshots = [];
const pageErrors = [];
const consoleErrors = [];
const writes = [];
let currentGroup = '';
function check(id, cond, detail) {
  const ok = Boolean(cond);
  const d = detail == null ? '' : String(detail).replace(/\s+/g, ' ').slice(0, 700);
  results.push({ id, group: currentGroup, status: ok ? 'PASS' : 'FAIL', detail: d });
  console.log('[' + (ok ? 'PASS' : 'FAIL') + '] ' + id + (d ? ' — ' + d : ''));
  return ok;
}
function skip(id, detail) {
  results.push({ id, group: currentGroup, status: 'SKIP', detail: String(detail || '').slice(0, 500) });
  console.log('[SKIP] ' + id + ' — ' + detail);
}
function sum() {
  const o = { PASS: 0, FAIL: 0, SKIP: 0 };
  for (const r of results) o[r.status] += 1;
  return o;
}
function writeReport(extra) {
  const totals = sum();
  const payload = {
    schema: 'profile-graph-rework-review/v1',
    generated_at: new Date().toISOString(),
    base_url: BASE,
    manifest_path: MANIFEST_PATH,
    run_dir: RUN_DIR || null,
    shot_dir: SHOT_DIR,
    out_dir: OUT_DIR,
    groups: GROUPS,
    totals,
    results,
    screenshots,
    page_errors: pageErrors,
    console_errors: consoleErrors.slice(0, 80),
    note: '独立复验脚本；含真实作答/补测写入，必须在新 seed run 上运行。',
    ...(extra || {}),
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

async function api(urlPath, opts) {
  const o = opts || {};
  const headers = {};
  if (o.body !== undefined) headers['Content-Type'] = 'application/json';
  if (o.token) headers['X-User-Token'] = o.token;
  const res = await fetch(BASE + urlPath, {
    method: o.method || 'GET', headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* non-json */ }
  return { status: res.status, json, text };
}
async function apiData(urlPath, token, what) {
  const r = await api(urlPath, { token });
  if (r.status !== 200 || !r.json || r.json.success === false) {
    throw new Error((what || urlPath) + ' failed: status=' + r.status + ' body=' + String(r.text).slice(0, 200));
  }
  return r.json.data;
}
const tokenCache = {};
async function login(key) {
  if (tokenCache[key]) return tokenCache[key];
  const u = users[key];
  if (!u) throw new Error('manifest.users 缺少 ' + key);
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u.username, password: u.password } });
  const tok = r.json && r.json.data && r.json.data.token;
  if (r.status !== 200 || !tok) throw new Error('login ' + key + ' failed status=' + r.status + ' body=' + String(r.text).slice(0, 160));
  tokenCache[key] = tok;
  return tok;
}
function profilePath(studentId) {
  return '/api/teacher/classes/' + encodeURIComponent(classId) + '/students/' + encodeURIComponent(studentId)
    + '/profile?days=30&assignment_id=' + encodeURIComponent(assignmentId);
}
async function profileApi(token, studentId) {
  return apiData(profilePath(studentId), token, 'profile ' + studentId);
}
function livePretestsPath(studentId) {
  return '/api/teacher/classes/' + encodeURIComponent(classId) + '/live-pretests?student_id=' + encodeURIComponent(studentId);
}
async function livePretestsApi(token, studentId) {
  const d = await apiData(livePretestsPath(studentId), token, 'live-pretests ' + studentId);
  return Array.isArray(d.records) ? d.records : [];
}
function rateText(p) { return p.summary.score_rate == null ? '' : (p.summary.score_rate * 100).toFixed(1) + '%'; }
function fracText(p) { return String(p.summary.earned_score) + '/' + String(p.summary.full_score) + ' 分'; }
function aSignature(p) {
  return JSON.stringify({
    summary: p.summary,
    practice: (p.practice_records || []).map((r) => [r.id, r.student_id, r.knowledge_point_id, r.supports, r.follow_up]),
    kps: (p.knowledge_points || []).map((k) => [k.knowledge_point_id, k.evidence_count, k.mastery_level, k.wrong_count]),
  });
}

/* ---------------- browser helpers ---------------- */
let browser = null;

function trackPage(page, label) {
  page.on('pageerror', (err) => pageErrors.push('[' + label + '] ' + String(err).slice(0, 400)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push('[' + label + '] ' + msg.text().slice(0, 300)); });
  page.on('request', (req) => {
    const m = req.method();
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return;
    const u = req.url();
    if (!u.includes('/api/')) return;
    let body = null;
    try { body = req.postDataJSON(); } catch (e) { /* not json */ }
    writes.push({ label, method: m, url: u.replace(BASE, ''), body });
  });
}
async function authedPage(token, viewport) {
  const ctx = await browser.newContext({ viewport: viewport || { width: 1440, height: 980 }, locale: 'zh-CN' });
  await ctx.addInitScript((tk) => { try { localStorage.setItem('edu_user_token', tk); } catch (e) { /* ignore */ } }, token);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  return page;
}

function visFn() {
  return null;
}
async function visibleCount(page, selector) {
  try {
    return await page.locator(selector).evaluateAll((els) => els.filter((el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }).length);
  } catch (e) { return 0; }
}
async function visibleText(page, selector) {
  try {
    const arr = await page.locator(selector).evaluateAll((els) => els.filter((el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }).map((el) => el.innerText || ''));
    return arr.join('\n');
  } catch (e) { return ''; }
}
async function enabledCount(page, selector) {
  try {
    return await page.locator(selector).evaluateAll((els) => els.filter((el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const vis = s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      return vis && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    }).length);
  } catch (e) { return 0; }
}
async function waitForVisible(page, selector, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 8000)) {
    if (await visibleCount(page, selector) > 0) return true;
    await sleep(120);
  }
  return false;
}
async function waitForHidden(page, selector, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 8000)) {
    if (await visibleCount(page, selector) === 0) return true;
    await sleep(120);
  }
  return false;
}
async function waitGone(cond, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 8000)) {
    if (await cond()) return true;
    await sleep(120);
  }
  return false;
}
async function shot(page, name, fullPage) {
  const file = path.join(SHOT_DIR, name + '.png');
  await page.screenshot({ path: file, fullPage: fullPage === true });
  if (!screenshots.includes(name + '.png')) screenshots.push(name + '.png');
  return file;
}
async function waitProfileReady(page, studentId, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 12000)) {
    const st = await profileVisibleState(page);
    if (st.drawer) {
      if (st.drawerStudentId === studentId) return true;
      if (!st.drawerStudentId) return true; // 旧构建无 data-student-id：由调用方断言兜底
    }
    await sleep(120);
  }
  return false;
}
async function profileVisibleState(page) {
  return page.evaluate(() => {
    function vis(el) {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }
    const pick = (sel) => Array.from(document.querySelectorAll(sel)).filter(vis)[0] || null;
    const d = pick('[data-testid="student-profile-drawer"]');
    const l = pick('[data-testid="profile-loading"]');
    const e = pick('[data-testid="profile-error"], [data-testid="profile-identity-mismatch"]');
    const names = Array.from(document.querySelectorAll('[data-testid="profile-student-name"]')).filter(vis).map((x) => x.innerText || '');
    return {
      drawer: Boolean(d), drawerStudentId: d ? (d.getAttribute('data-student-id') || '') : '',
      loading: Boolean(l), err: e ? (e.getAttribute('data-testid') || '') : '',
      errKind: e ? (e.getAttribute('data-error-kind') || '') : '',
      errText: e ? (e.innerText || '') : '',
      names: names,
    };
  });
}
async function drawerText(page) {
  return visibleText(page, '.ant-drawer-content');
}
async function closeDrawerByEscape(page) {
  await page.keyboard.press('Escape');
  await sleep(350);
  if (await visibleCount(page, '[data-testid="live-pretest-modal"]') > 0) {
    await page.keyboard.press('Escape');
    await sleep(350);
  }
  if (await visibleCount(page, '.ant-drawer-content') > 0) {
    // 点击过失效按钮后焦点可能离开 rc-drawer，Esc 不一定生效：改点 Drawer 自带关闭按钮。
    const closers = page.locator('.ant-drawer-close');
    const n = await closers.count();
    for (let i = n - 1; i >= 0; i -= 1) {
      try { if (await closers.nth(i).isVisible()) { await closers.nth(i).click(); break; } } catch (e) { /* next */ }
    }
    await sleep(400);
  }
  return waitForHidden(page, '.ant-drawer-content', 4000);
}
async function closeAllOverlays(page) {
  for (let i = 0; i < 4; i += 1) {
    const modalCancel = page.locator('[data-testid="live-pretest-cancel"]');
    if (await modalCancel.count() && await modalCancel.first().isVisible().catch(() => false)) {
      await modalCancel.first().click().catch(() => {});
      await sleep(350);
      continue;
    }
    const closers = page.locator('.ant-modal-close, .ant-drawer-close');
    const n = await closers.count();
    let clicked = false;
    for (let k = n - 1; k >= 0; k -= 1) {
      try {
        if (await closers.nth(k).isVisible()) { await closers.nth(k).click(); clicked = true; await sleep(350); break; }
      } catch (e) { /* try next */ }
    }
    if (!clicked) break;
  }
}
async function openStudentProfile(page, name) {
  await waitForVisible(page, '[data-testid="class-ranking"]', 20000);
  const row = page.getByTestId('class-ranking').locator('tbody tr').filter({ hasText: name }).first();
  await row.getByRole('button', { name: '个人档案', exact: true }).click();
}
async function openStudentProfileByDom(page, name) {
  // 用于「子弹窗打开时切学生」：绕过 antd 遮罩，直接触发背景 ranking 行的 React onClick。
  return page.evaluate((nm) => {
    const rows = Array.from(document.querySelectorAll('[data-testid="class-ranking"] tbody tr'));
    const row = rows.find((r) => (r.innerText || '').includes(nm));
    if (!row) return 'row-not-found';
    const btn = Array.from(row.querySelectorAll('button')).find((b) => (b.innerText || '').trim() === '个人档案');
    if (!btn) return 'button-not-found';
    btn.click();
    return 'clicked';
  }, name);
}

/* ============================================================
 * GROUP P0-1: 教师切学生对象一致性（延迟 / 403 / 断网 / 乱序 /
 * 子弹窗打开时切换 / 重试 / 正常写归属与落库）
 * ============================================================ */
async function runP0() {
  const teacherTok = await login('teacher');
  const page = await authedPage(teacherTok, { width: 1500, height: 980 });
  trackPage(page, 'teacher');
  const teacherUrl = BASE + '/teacher?section=analytics&courseId=' + encodeURIComponent(courseId)
    + '&classId=' + encodeURIComponent(classId) + '&assignmentId=' + encodeURIComponent(assignmentId) + '&days=30';
  await page.goto(teacherUrl, { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '[data-testid="class-ranking"]', 30000);

  const a0 = await profileApi(teacherTok, studentAId);
  const b0 = await profileApi(teacherTok, studentBId);
  const aRate = rateText(a0); const aFrac = fracText(a0);
  const bRate = rateText(b0); const bFrac = fracText(b0);
  const staleMarkers = [A_NAME, aRate, aFrac].filter(Boolean);

  // --- A 正常加载 ---
  await openStudentProfile(page, A_NAME);
  const aLoaded = await waitProfileReady(page, studentAId, 15000);
  const aText = await drawerText(page);
  check('P0-1.A-loaded', aLoaded && aText.includes(A_NAME), 'drawer=' + aLoaded + ' text=' + aText.slice(0, 100));
  check('P0-1.A-score-baseline', aText.includes(aRate) && aText.includes(aFrac), 'expect ' + aRate + ' / ' + aFrac);
  await shot(page, 'R-P01-A-loaded');
  await closeDrawerByEscape(page);
  check('P0-1.A-closed', (await visibleCount(page, '.ant-drawer-content')) === 0, 'drawer still visible');
  await sleep(250);

  // --- B 延迟 → 403：加载中 ---
  let releaseB; const latchB = new Promise((r) => { releaseB = r; });
  let markBStarted; const bStarted = new Promise((r) => { markBStarted = r; });
  let bHits = 0;
  const bRoute = '**/students/' + studentBId + '/profile*';
  const bDelay403 = async (route) => {
    bHits += 1; markBStarted();
    await latchB;
    try { await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ detail: '独立复验：模拟 403 无权限' }) }); } catch (e) { /* aborted */ }
  };
  await page.route(bRoute, bDelay403);
  const w0 = writes.length;
  await openStudentProfile(page, B_NAME);
  await Promise.race([bStarted, sleep(10000)]);
  await sleep(550);
  const stLoad = await profileVisibleState(page);
  const loadText = await drawerText(page);
  check('P0-1.B-loading.request-hit', bHits > 0, 'hits=' + bHits);
  check('P0-1.B-loading.no-old-name', !loadText.includes(A_NAME), 'drawer text: ' + loadText.slice(0, 200));
  check('P0-1.B-loading.no-old-score', !loadText.includes(aRate) && !loadText.includes(aFrac), 'stale markers ' + staleMarkers.join(','));
  check('P0-1.B-loading.no-stale-profile', !stLoad.drawer || stLoad.drawerStudentId === studentBId,
    'drawer=' + stLoad.drawer + ' studentId=' + stLoad.drawerStudentId);
  check('P0-1.B-loading.pretest-disabled', (await enabledCount(page, '[data-testid="profile-open-pretest"]')) === 0,
    'enabled pretest buttons exist while loading');
  check('P0-1.B-loading.attempts-disabled', (await enabledCount(page, '[data-testid="profile-open-attempts"]')) === 0,
    'enabled attempts buttons exist while loading');
  const loadKpPretestEnabled = await enabledCount(page, '[data-testid^="profile-kp-pretest-"]');
  const loadKpAttEnabled = await enabledCount(page, '[data-testid^="profile-kp-attempts-"]');
  check('P0-1.B-loading.kp-ops-disabled', loadKpPretestEnabled === 0 && loadKpAttEnabled === 0,
    'kpPretestEnabled=' + loadKpPretestEnabled + ' kpAttemptsEnabled=' + loadKpAttEnabled);
  check('P0-1.B-loading.no-visible-regrade', (await visibleCount(page, '[data-testid="attempt-regrade-btn"]')) === 0
    && (await visibleCount(page, '[data-testid="attempt-diff-btn"]')) === 0, 'regrade/diff buttons visible while loading');
  check('P0-1.B-loading.no-write', writes.length === w0, 'writes=' + writes.slice(w0).map((x) => x.method + ' ' + x.url).join(','));
  await shot(page, 'R-P01-B-loading');

  // --- 403 返回后 ---
  releaseB();
  await waitGone(async () => (await profileVisibleState(page)).err !== '', 5000);
  await sleep(350);
  const st403 = await profileVisibleState(page);
  const errText403 = await drawerText(page);
  check('P0-1.B-403.error-shown', st403.err !== '' || /403|无权限|加载失败/.test(errText403), 'err=' + st403.err + ' text=' + errText403.slice(0, 160));
  check('P0-1.B-403.no-old-name', !errText403.includes(A_NAME), 'drawer text: ' + errText403.slice(0, 200));
  check('P0-1.B-403.no-old-score', !errText403.includes(aRate) && !errText403.includes(aFrac), 'stale markers ' + staleMarkers.join(','));
  check('P0-1.B-403.no-stale-profile', !st403.drawer, 'stale drawer still visible');
  check('P0-1.B-403.pretest-disabled', (await enabledCount(page, '[data-testid="profile-open-pretest"]')) === 0, 'enabled pretest buttons');
  check('P0-1.B-403.attempts-disabled', (await enabledCount(page, '[data-testid="profile-open-attempts"]')) === 0, 'enabled attempts buttons');
  check('P0-1.B-403.kp-ops-disabled', (await enabledCount(page, '[data-testid^="profile-kp-pretest-"]')) === 0
    && (await enabledCount(page, '[data-testid^="profile-kp-attempts-"]')) === 0 && (await enabledCount(page, '[data-testid^="profile-kp-locate-"]')) === 0,
    'kp row ops enabled during 403');
  check('P0-1.B-403.no-visible-regrade', (await visibleCount(page, '[data-testid="attempt-regrade-btn"]')) === 0, 'regrade button visible during 403');
  await shot(page, 'R-P01-B-403');

  // --- 403 期间尝试补测/答卷：真实点开并拦截写入（不落库） ---
  const blockedPosts = [];
  const pretestIntercept = async (route) => {
    if (route.request().method() === 'POST') {
      let body = null;
      try { body = route.request().postDataJSON(); } catch (e) { /* ignore */ }
      blockedPosts.push(body);
      try { await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ detail: '独立复验拦截：未发送写入' }) }); } catch (e) { /* ignore */ }
    } else {
      try { await route.continue(); } catch (e) { /* ignore */ }
    }
  };
  await page.route('**/live-pretests*', pretestIntercept);
  const pretestEnabled403 = await enabledCount(page, '[data-testid="profile-open-pretest"]');
  if (pretestEnabled403 > 0) {
    await page.locator('[data-testid="profile-open-pretest"]').first().click().catch(() => {});
    await sleep(600);
    const modalOpen = (await visibleCount(page, '[data-testid="live-pretest-modal"]')) > 0;
    check('P0-1.B-403.pretest-not-openable', !modalOpen, 'modal opened during 403: ' + (await visibleText(page, '[data-testid="live-pretest-modal"]')).slice(0, 120));
    if (modalOpen) {
      const noteEl = page.locator('[data-testid="live-pretest-note"]').first();
      if (await noteEl.count()) await noteEl.fill('独立复验：403 期间尝试写入（应被拦截）').catch(() => {});
      const saveBtn = page.locator('[data-testid="live-pretest-save"]').first();
      if (await saveBtn.count() && await saveBtn.isEnabled().catch(() => false)) {
        await saveBtn.click().catch(() => {});
        await sleep(900);
      }
      await closeAllOverlays(page);
      await sleep(250);
    }
  } else {
    check('P0-1.B-403.pretest-not-openable', true, 'pretest button disabled/hidden');
  }
  if (blockedPosts.length) {
    const bp = blockedPosts[0] || {};
    check('P0-1.B-403.zero-misplaced-post', false,
      'intercepted POST /live-pretests body.student_id=' + bp.student_id + ' (current student=' + studentBId
      + ') knowledge_point_id=' + bp.knowledge_point_id + '; modal identity was 陈小甲 in baseline');
  } else {
    check('P0-1.B-403.zero-misplaced-post', true, 'no POST issued during 403 window');
  }
  // 尝试打开答卷/改判（若按钮意外可点）
  const attEnabled403 = await enabledCount(page, '[data-testid="profile-open-attempts"]');
  if (attEnabled403 > 0) {
    await page.locator('[data-testid="profile-open-attempts"]').first().click().catch(() => {});
    await sleep(900);
    const attOpen = (await visibleCount(page, '[data-testid="student-attempts-drawer"]')) > 0;
    const regradeEnabled = await enabledCount(page, '[data-testid="attempt-regrade-btn"]');
    check('P0-1.B-403.attempts-not-openable', !attOpen && regradeEnabled === 0,
      'attempts opened=' + attOpen + ' enabled regrade=' + regradeEnabled);
    await closeAllOverlays(page);
    await sleep(250);
    // 若 attempts 抽屉关闭后档案还在，用 Esc 确保回到干净状态
    await closeDrawerByEscape(page);
    await sleep(200);
  } else {
    check('P0-1.B-403.attempts-not-openable', true, 'attempts button disabled/hidden');
  }
  await page.unroute('**/live-pretests*', pretestIntercept).catch(() => {});
  await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
  check('P0-1.B-403.no-wrong-write', writes.length === w0, 'writes during 403 window: ' + JSON.stringify(writes.slice(w0)).slice(0, 300));
  await sleep(200);

  // 重新挂上延迟 403 路由（unrouteAll 会一并解掉，需要在重试前先解除）
  // 此时 bRoute 已被解掉 → 直接点刷新重试

  // --- 重试成功 ---
  const retryBtn = (await visibleCount(page, '[data-testid="profile-retry"]')) > 0 ? '[data-testid="profile-retry"]' : '[data-testid="profile-refresh"]';
  await page.locator(retryBtn).first().click().catch(() => {});
  const bRetried = await waitProfileReady(page, studentBId, 15000);
  const bText = await drawerText(page);
  check('P0-1.B-retry-loaded', bRetried && bText.includes(B_NAME), 'ready=' + bRetried + ' text=' + bText.slice(0, 100));
  check('P0-1.B-retry-shows-B-summary', bText.includes(bRate) && bText.includes(bFrac), 'expect ' + bRate + ' / ' + bFrac);
  check('P0-1.B-retry-no-A', !bText.includes(A_NAME) && !bText.includes(aRate) && !bText.includes(aFrac), 'stale A content present');
  check('P0-1.B-retry-practice-count', (await page.locator('[data-testid="profile-practice-count"]').first().getAttribute('data-count')) === String(b0.summary.practice_count),
    'expect ' + b0.summary.practice_count);
  await shot(page, 'R-P01-B-retry-success');
  await closeDrawerByEscape(page);
  await sleep(250);

  // --- 乱序：A 延迟 → 关 → B 成功 → A 迟到覆盖? ---
  let releaseOldA; const latchOldA = new Promise((r) => { releaseOldA = r; });
  let markOldAStarted; const oldAStarted = new Promise((r) => { markOldAStarted = r; });
  let oldAHits = 0;
  const aRoute = '**/students/' + studentAId + '/profile*';
  const aDelayed = async (route) => {
    oldAHits += 1;
    let response = null;
    try { response = await route.fetch(); } catch (e) { /* ignore */ }
    markOldAStarted();
    await latchOldA;
    try {
      if (response) await route.fulfill({ response }); else await route.abort();
    } catch (e) { /* already handled */ }
  };
  await page.route(aRoute, aDelayed);
  await openStudentProfile(page, A_NAME);
  await Promise.race([oldAStarted, sleep(9000)]);
  await sleep(450);
  await page.keyboard.press('Escape');
  await sleep(550);
  await openStudentProfile(page, B_NAME);
  const bReadyAgain = await waitProfileReady(page, studentBId, 12000);
  await sleep(400);
  releaseOldA();
  await sleep(900);
  const afterLate = await drawerText(page);
  const lateState = await profileVisibleState(page);
  check('P0-1.late-A.B-visible', bReadyAgain && afterLate.includes(B_NAME) && lateState.drawerStudentId === studentBId,
    'ready=' + bReadyAgain + ' state=' + JSON.stringify(lateState).slice(0, 200));
  check('P0-1.late-A.not-overwritten', !afterLate.includes(A_NAME) && !afterLate.includes(aRate) && !afterLate.includes(aFrac),
    'late A response leaked: ' + afterLate.slice(0, 200));
  check('P0-1.late-A.request-started', oldAHits > 0, 'delayed A route hits=' + oldAHits);
  await shot(page, 'R-P01-late-A-response');
  await page.unroute(aRoute, aDelayed).catch(() => {});
  await closeDrawerByEscape(page);
  await sleep(250);

  // --- 子弹窗打开时切学生：弹窗必须关闭，不能带着旧姓名/旧对象继续 ---
  await openStudentProfile(page, A_NAME);
  await waitProfileReady(page, studentAId, 12000);
  await page.locator('[data-testid="profile-open-pretest"]').first().click();
  const modalOpenedA = await waitForVisible(page, '[data-testid="live-pretest-modal"]', 5000);
  const modalTitleA = await visibleText(page, '.ant-modal-title');
  check('P0-1.modal-switch.modal-opened-A', modalOpenedA && modalTitleA.includes(A_NAME), 'title=' + modalTitleA);
  const wSwitch = writes.length;
  const switched = await openStudentProfileByDom(page, B_NAME);
  await waitGone(async () => (await visibleCount(page, '[data-testid="live-pretest-modal"]')) === 0, 3500);
  await waitProfileReady(page, studentBId, 12000);
  await sleep(350);
  const modalStill = (await visibleCount(page, '[data-testid="live-pretest-modal"]')) > 0;
  const afterSwitchText = await drawerText(page);
  const afterSwitchState = await profileVisibleState(page);
  check('P0-1.modal-switch.dom-click', switched === 'clicked', 'dom switch result=' + switched);
  check('P0-1.modal-switch.modal-closed', !modalStill, 'pretest modal still open; title=' + (await visibleText(page, '.ant-modal-title')));
  check('P0-1.modal-switch.drawer-is-B', afterSwitchState.drawer && afterSwitchState.drawerStudentId === studentBId && afterSwitchText.includes(B_NAME)
    && !afterSwitchText.includes(A_NAME), 'state=' + JSON.stringify(afterSwitchState).slice(0, 160) + ' text=' + afterSwitchText.slice(0, 120));
  check('P0-1.modal-switch.no-write', writes.length === wSwitch, 'writes=' + JSON.stringify(writes.slice(wSwitch)).slice(0, 200));
  await shot(page, 'R-P01-modal-switch');
  await sleep(200);

  // 正常成功写：B 成功加载后打开 KP 级补测并核对 POST/落库
  const bBefore = await profileApi(teacherTok, studentBId);
  const aBefore = await profileApi(teacherTok, studentAId);
  const aSigBefore = aSignature(aBefore);
  const aPreBefore = await livePretestsApi(teacherTok, studentAId);
  const bPreBefore = await livePretestsApi(teacherTok, studentBId);
  // 保证 B 已就绪
  let readyB = await profileVisibleState(page);
  if (!readyB.drawer || readyB.drawerStudentId !== studentBId) {
    await closeAllOverlays(page);
    await openStudentProfile(page, B_NAME);
    await waitProfileReady(page, studentBId, 12000);
  }
  const kpPretestSel = '[data-testid="profile-kp-pretest-' + kpBracket.knowledge_point_id + '"]';
  const kpPretestVisible = await visibleCount(page, kpPretestSel) > 0;
  check('P0-1.save.kp-pretest-entry', kpPretestVisible, 'missing ' + kpPretestSel);
  const noteText = '独立复验 P0-1 正常成功 ' + Date.now();
  let saveBody = null; let saveUrl = ''; let saveStatus = 0; let saveResp = null;
  if (kpPretestVisible) {
    const wSave = writes.length;
    await page.locator(kpPretestSel).first().click();
    await waitForVisible(page, '[data-testid="live-pretest-modal"]', 5000);
    const modalTitle = await visibleText(page, '.ant-modal-title');
    const modalTarget = await visibleText(page, '[data-testid="live-pretest-target"]');
    const modalStudentAttr = await page.locator('[data-testid="live-pretest-modal"]').first().getAttribute('data-student-id').catch(() => null);
    check('P0-1.save.modal-name-B', modalTitle.includes(B_NAME) && !modalTitle.includes(A_NAME), 'title=' + modalTitle);
    check('P0-1.save.modal-target-kp', modalTarget.includes('去括号'), 'target=' + modalTarget.slice(0, 120));
    check('P0-1.save.modal-identity-attr', modalStudentAttr === studentBId, 'data-student-id=' + modalStudentAttr);
    await page.locator('[data-testid="live-pretest-note"]').first().fill(noteText);
    await page.locator('[data-testid="live-pretest-final"]').first().fill('x');
    const reqP = page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/live-pretests'), { timeout: 8000 });
    const respP = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/live-pretests'), { timeout: 8000 });
    await page.locator('[data-testid="live-pretest-save"]').first().click();
    try {
      const req = await reqP;
      saveUrl = req.url();
      try { saveBody = req.postDataJSON(); } catch (e) { saveBody = null; }
      saveResp = await respP;
      saveStatus = saveResp.status();
    } catch (e) {
      check('P0-1.save.request-captured', false, 'no POST captured: ' + String(e).slice(0, 160));
    }
    await waitForHidden(page, '[data-testid="live-pretest-modal"]', 6000);
    await waitGone(async () => {
      const c = await page.locator('[data-testid="profile-practice-count"]').first().getAttribute('data-count').catch(() => null);
      return c === String(bBefore.summary.practice_count + 1);
    }, 8000);
    await sleep(300);
    const afterText = await drawerText(page);
    check('P0-1.save.post-student', Boolean(saveBody) && saveBody.student_id === studentBId, 'student_id=' + (saveBody && saveBody.student_id));
    check('P0-1.save.post-class-url', saveUrl.includes('/classes/' + classId + '/live-pretests'), 'url=' + saveUrl.replace(BASE, '').slice(0, 200));
    check('P0-1.save.post-assignment', Boolean(saveBody) && saveBody.assignment_id === assignmentId, 'assignment_id=' + (saveBody && saveBody.assignment_id));
    check('P0-1.save.post-kp', Boolean(saveBody) && saveBody.knowledge_point_id === kpBracket.knowledge_point_id
      && saveBody.knowledge_point_name === '去括号', 'kp=' + (saveBody && (saveBody.knowledge_point_id + '/' + saveBody.knowledge_point_name)));
    check('P0-1.save.post-not-A', Boolean(saveBody) && saveBody.student_id !== studentAId, 'student_id=' + (saveBody && saveBody.student_id));
    check('P0-1.save.response-ok', saveStatus === 200 && Boolean(saveResp) && saveResp.ok(), 'status=' + saveStatus);
    check('P0-1.save.note-persisted-in-body', Boolean(saveBody) && String(saveBody.follow_up || '').includes(noteText), 'follow_up=' + (saveBody && String(saveBody.follow_up).slice(0, 70)));
    check('P0-1.save.post-count-exactly-one', writes.length - wSave === 1, 'writes=' + JSON.stringify(writes.slice(wSave).map((x) => x.method + ' ' + x.url)).slice(0, 240));
    check('P0-1.save.drawer-refreshed-B', afterText.includes(B_NAME) && !afterText.includes(A_NAME), 'drawer text after save: ' + afterText.slice(0, 100));
    await shot(page, 'R-P01-normal-save');
  }

  // 落库归属 + A 记录不变
  const bAfter = await profileApi(teacherTok, studentBId);
  const aAfter = await profileApi(teacherTok, studentAId);
  const bPreAfter = await livePretestsApi(teacherTok, studentBId);
  const aPreAfter = await livePretestsApi(teacherTok, studentAId);
  const newRecord = bPreAfter.find((r) => !bPreBefore.some((x) => x.id === r.id));
  check('P0-1.persist.B-count-plus-1', bAfter.summary.practice_count === bBefore.summary.practice_count + 1,
    'before=' + bBefore.summary.practice_count + ' after=' + bAfter.summary.practice_count);
  check('P0-1.persist.new-record-is-B', Boolean(newRecord) && newRecord.student_id === studentBId && newRecord.class_id === classId
    && newRecord.assignment_id === assignmentId && newRecord.knowledge_point_id === kpBracket.knowledge_point_id,
    newRecord ? 'record=' + JSON.stringify({ student: newRecord.student_id, class: newRecord.class_id, asg: newRecord.assignment_id, kp: newRecord.knowledge_point_id }).slice(0, 200) : 'no new record for B');
  check('P0-1.persist.new-record-note', Boolean(newRecord) && String(newRecord.follow_up || '').includes(noteText), 'follow_up=' + (newRecord && String(newRecord.follow_up).slice(0, 70)));
  check('P0-1.persist.B-list-delta-1', bPreAfter.length === bPreBefore.length + 1, 'before=' + bPreBefore.length + ' after=' + bPreAfter.length);
  check('P0-1.persist.A-profile-unchanged', aSignature(aAfter) === aSigBefore, 'A profile signature changed');
  check('P0-1.persist.A-pretests-unchanged', aPreAfter.length === aPreBefore.length
    && aPreAfter.every((r) => aPreBefore.some((x) => x.id === r.id && x.student_id === r.student_id)),
    'A pretests before=' + aPreBefore.length + ' after=' + aPreAfter.length);
  check('P0-1.persist.no-record-to-A', !bPreAfter.some((r) => r.student_id === studentAId && String(r.follow_up || '').includes(noteText)),
    'misattributed record found on A');

  // --- 断网 + 重试 ---
  await closeDrawerByEscape(page);
  await sleep(250);
  const wOffline = writes.length;
  const offlineHandler = (route) => route.abort('failed').catch(() => {});
  await page.route(bRoute, offlineHandler);
  await openStudentProfile(page, B_NAME);
  await waitGone(async () => (await profileVisibleState(page)).err !== '', 6000);
  await sleep(500);
  const stOff = await profileVisibleState(page);
  const offText = await drawerText(page);
  check('P0-1.offline.error-shown', stOff.err !== '' || /网络|加载失败|Network|Failed/.test(offText), 'err=' + stOff.err + ' text=' + offText.slice(0, 160));
  check('P0-1.offline.no-old-name', !offText.includes(A_NAME), 'drawer text: ' + offText.slice(0, 200));
  check('P0-1.offline.no-old-score', !offText.includes(aRate) && !offText.includes(aFrac), 'stale A score');
  check('P0-1.offline.no-stale-profile', !stOff.drawer, 'stale drawer still visible');
  check('P0-1.offline.pretest-disabled', (await enabledCount(page, '[data-testid="profile-open-pretest"]')) === 0, 'pretest enabled offline');
  check('P0-1.offline.attempts-disabled', (await enabledCount(page, '[data-testid="profile-open-attempts"]')) === 0, 'attempts enabled offline');
  check('P0-1.offline.no-write', writes.length === wOffline, 'writes during offline window');
  await shot(page, 'R-P01-offline');
  await page.unroute(bRoute, offlineHandler).catch(() => {});
  await sleep(200);
  const offRetrySel = (await visibleCount(page, '[data-testid="profile-retry"]')) > 0 ? '[data-testid="profile-retry"]' : '[data-testid="profile-refresh"]';
  await page.locator(offRetrySel).first().click().catch(() => {});
  const retriedOffline = await waitProfileReady(page, studentBId, 12000);
  const retriedOfflineText = await drawerText(page);
  check('P0-1.offline-retry.loaded-B', retriedOffline && retriedOfflineText.includes(B_NAME) && !retriedOfflineText.includes(A_NAME),
    'ready=' + retriedOffline + ' text=' + retriedOfflineText.slice(0, 120));
  await shot(page, 'R-P01-offline-retry-success');

  await closeAllOverlays(page);
  await page.context().close();
}

/* ---------------- shared API helpers for alternate base (multi-KP fixture) ---------------- */
async function apiOn(base, urlPath, opts) {
  const o = opts || {};
  const headers = {};
  if (o.body !== undefined) headers['Content-Type'] = 'application/json';
  if (o.token) headers['X-User-Token'] = o.token;
  const res = await fetch(base + urlPath, {
    method: o.method || 'GET', headers,
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* non-json */ }
  return { status: res.status, json, text };
}
async function loginAt(base, key) {
  const u = users[key];
  const r = await apiOn(base, '/api/auth/login', { method: 'POST', body: { username: u.username, password: u.password } });
  const tk = r.json && r.json.data && r.json.data.token;
  if (r.status !== 200 || !tk) throw new Error('loginAt ' + key + ' failed status=' + r.status);
  return tk;
}

async function computeExpected(tok, kpName) {
  const qids = Object.values(manifest.questions).filter((q) => q.kp === kpName).map((q) => String(q.id));
  const r = await api('/api/quiz/attempts?subject_id=' + encodeURIComponent(subject) + '&limit=200', { token: tok });
  if (r.status !== 200 || !r.json) throw new Error('attempts api failed status=' + r.status);
  const rows = r.json.data || [];
  const attempted = new Set(rows.filter((x) => qids.includes(String(x.question_id))).map((x) => String(x.question_id)));
  const answerableIds = qids.filter((id) => !attempted.has(id));
  const historyIds = qids.filter((id) => attempted.has(id));
  return {
    total: qids.length, answerable: answerableIds.length, history: historyIds.length,
    state: answerableIds.length > 0 ? 'ready' : (historyIds.length > 0 ? 'exhausted' : 'empty'),
    qids, answerableIds, historyIds,
  };
}
async function latestAttempt(tok, questionId) {
  const r = await api('/api/quiz/attempts?subject_id=' + encodeURIComponent(subject) + '&question_id=' + encodeURIComponent(questionId) + '&limit=20', { token: tok });
  const rows = (r.json && r.json.data) || [];
  return rows[0] || null;
}

async function targetedUi(page) {
  return page.evaluate(() => {
    function vis(el) {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }
    const e = Array.from(document.querySelectorAll('[data-testid="targeted-practice"]')).filter(vis)[0];
    if (!e) return null;
    return {
      state: e.getAttribute('data-state') || '', action: e.getAttribute('data-action') || '',
      kp: e.getAttribute('data-kp') || '', kpId: e.getAttribute('data-kp-id') || '',
      mode: e.getAttribute('data-mode') || '', text: e.innerText || '',
    };
  });
}
async function waitTargetedSettled(page, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 15000)) {
    const u = await targetedUi(page);
    if (u && u.state && u.state !== 'loading') return u;
    await sleep(150);
  }
  return null;
}
async function waitTargetedState(page, want, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 15000)) {
    const u = await targetedUi(page);
    if (u && u.state === want) return u;
    await sleep(150);
  }
  return null;
}
async function waitAttr(page, selector, attr, expected, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 8000)) {
    const v = await page.locator(selector).first().getAttribute(attr).catch(() => null);
    if (v === expected) return true;
    await sleep(120);
  }
  return false;
}
async function waitText(page, selector, pred, timeout) {
  const t0 = Date.now();
  while (Date.now() - t0 < (timeout || 8000)) {
    const t = (await visibleText(page, selector)).trim();
    if (pred(t)) return t;
    await sleep(120);
  }
  return (await visibleText(page, selector)).trim();
}
async function gotoHome(page) {
  await page.goto(BASE + '/me?subject=' + encodeURIComponent(subject) + '&days=30', { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '[data-testid="profile-priority-card"]', 25000);
  await sleep(400);
}
async function clickAndWaitTargeted(page, testid) {
  await page.locator('[data-testid="' + testid + '"]').first().click();
  return waitTargetedSettled(page, 18000);
}
async function historyItemIds(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="targeted-history-item"]'))
    .filter((el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && r.width > 0; })
    .map((el) => el.getAttribute('data-question-id') || ''));
}
async function practiceItemIds(page) {
  return page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="practice-item"]'))
    .filter((el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && r.width > 0; })
    .map((el) => el.getAttribute('data-question-id') || ''));
}
function sameSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const sa = a.slice().sort(); const sb = b.slice().sort();
  return sa.every((v, i) => v === sb[i]);
}

/* ============================================================
 * GROUP url (P1-2b): /me node=去括号 & kp=整式化简 → 纠正/解除并提示；
 * 无图 kp-only 合法；合法多点切换（独立 multi fixture）
 * ============================================================ */
async function runUrl() {
  const tok = await login('student_a');
  const page = await authedPage(tok, { width: 1440, height: 980 });
  trackPage(page, 'url');
  const home = BASE + '/me?subject=' + encodeURIComponent(subject) + '&days=30';
  const mismatchUrl = home + '&tab=graph&node=' + encodeURIComponent(kpBracket.graph_node_id)
    + '&kp=' + encodeURIComponent(kpSimplify.knowledge_point_id);
  await page.goto(mismatchUrl, { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '[data-testid="profile-graph-view"]', 25000);
  await waitForVisible(page, '[data-testid="profile-evidence-panel"]', 25000);
  await waitText(page, '[data-testid="evidence-kp-name"]', (t) => t.length > 0, 10000);
  await waitForVisible(page, '[data-testid="profile-url-notice"]', 5000);
  await sleep(700);
  const noticeText = (await visibleText(page, '[data-testid="profile-url-notice"]')).trim();
  const noticeKind = await page.locator('[data-testid="profile-url-notice"]').first().getAttribute('data-kind').catch(() => null);
  const nodeLabel = (await visibleText(page, '[data-testid="graph-selected-node-label"]')).trim();
  const evName = (await visibleText(page, '[data-testid="evidence-kp-name"]')).trim();
  const panelKpId = await page.locator('[data-testid="learning-evidence-panel"]').first().getAttribute('data-kp-id').catch(() => null);
  const evPanel = await visibleText(page, '[data-testid="profile-evidence-panel"]');
  const urlNow = new URL(page.url());
  check('P1-2b.mismatch.notice-shown', noticeText.length > 0, 'no profile-url-notice');
  check('P1-2b.mismatch.notice-kind', noticeKind === 'node-kp-mismatch', 'kind=' + noticeKind);
  check('P1-2b.mismatch.notice-explains', /不一致/.test(noticeText) && /纠正/.test(noticeText) && noticeText.includes('去括号'), noticeText.slice(0, 200));
  check('P1-2b.mismatch.node-is-bracket', nodeLabel === '去括号', 'node=' + nodeLabel);
  check('P1-2b.mismatch.evidence-is-node-kp', evName === '去括号', 'evidence=' + evName);
  check('P1-2b.mismatch.evidence-kp-id', panelKpId === kpBracket.knowledge_point_id, 'data-kp-id=' + panelKpId);
  check('P1-2b.mismatch.no-external-selected', !evPanel.includes('外部选中'), 'evidence still shows 外部选中 mismatch chip');
  check('P1-2b.mismatch.url-corrected', urlNow.searchParams.get('kp') === kpBracket.knowledge_point_id,
    'url kp=' + urlNow.searchParams.get('kp'));
  check('P1-2b.mismatch.evidence-not-simplify', !evName.includes('整式化简'), 'evidence=' + evName);
  check('P1-2b.mismatch.view-evidence-entry', (await visibleCount(page, '[data-testid="profile-view-evidence"]')) > 0, 'missing 查看证据 button');
  await shot(page, 'R-P12b-url-mismatch-corrected', true);

  // 无图 kp-only：不带 node，仅 kp=<去括号 kpId> 必须合法保留
  const kpOnlyUrl = home + '&tab=graph&kp=' + encodeURIComponent(kpBracket.knowledge_point_id);
  await page.goto(kpOnlyUrl, { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '[data-testid="profile-evidence-panel"]', 25000);
  const kpOnlyName = await waitText(page, '[data-testid="evidence-kp-name"]', (t) => t === '去括号', 10000);
  await sleep(400);
  const kpOnlyPanelKp = await page.locator('[data-testid="learning-evidence-panel"]').first().getAttribute('data-kp-id').catch(() => null);
  const kpOnlyLabel = (await visibleText(page, '[data-testid="graph-selected-node-label"]')).trim();
  const kpOnlyNoticeCount = await visibleCount(page, '[data-testid="profile-url-notice"]');
  const kpOnlyText = await visibleText(page, '[data-testid="profile-evidence-panel"]');
  check('P1-2b.kp-only.evidence-name', kpOnlyName === '去括号', 'evidence=' + kpOnlyName);
  check('P1-2b.kp-only.evidence-kp-id', kpOnlyPanelKp === kpBracket.knowledge_point_id, 'data-kp-id=' + kpOnlyPanelKp);
  check('P1-2b.kp-only.no-notice', kpOnlyNoticeCount === 0, 'unexpected profile-url-notice on legal kp-only link');
  check('P1-2b.kp-only.no-node', kpOnlyLabel === '尚未选择节点', 'label=' + kpOnlyLabel);
  check('P1-2b.kp-only.has-evidence', kpOnlyText.includes('去括号') && (await visibleText(page, '[data-testid="evidence-mastery"]')).includes('掌握估计'), 'evidence panel content missing for kp-only');
  await shot(page, 'R-P12b-kp-only', true);

  await page.context().close();
}

async function runMulti() {
  const multiBase = (process.env.E2E_MULTI_BASE_URL || '').replace(/\/$/, '');
  if (!multiBase) {
    skip('P1-2b.multi.*', '未提供 E2E_MULTI_BASE_URL（合法多点节点 fixture 未运行）');
    return;
  }
  const tok = await loginAt(multiBase, 'student_a');
  const page = await authedPage(tok, { width: 1440, height: 980 });
  trackPage(page, 'multi');
  const url = multiBase + '/me?subject=' + encodeURIComponent(subject) + '&days=30&tab=graph&node='
    + encodeURIComponent(kpBracket.graph_node_id) + '&kp=' + encodeURIComponent(kpSymbol.knowledge_point_id);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '[data-testid="profile-evidence-panel"]', 25000);
  const evName = await waitText(page, '[data-testid="evidence-kp-name"]', (t) => t === '符号规则', 10000);
  await sleep(800);
  const nodeLabel = (await visibleText(page, '[data-testid="graph-selected-node-label"]')).trim();
  const noticeCount = await visibleCount(page, '[data-testid="profile-url-notice"]');
  const chips = await page.evaluate(() => Array.from(document.querySelectorAll('[data-testid="evidence-kp-chip"]'))
    .filter((el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && r.width > 0; })
    .map((el) => ({ kpId: el.getAttribute('data-kp-id') || '', selected: el.getAttribute('data-selected') || '', text: (el.innerText || '').replace(/\s+/g, ' ').trim() })));
  check('P1-2b.multi.legal-kp-accepted', evName === '符号规则' && nodeLabel === '去括号', 'node=' + nodeLabel + ' evidence=' + evName);
  check('P1-2b.multi.no-mismatch-notice', noticeCount === 0, 'legal multi-KP link wrongly flagged as mismatch');
  check('P1-2b.multi.chips-two', chips.length === 2, 'chips=' + JSON.stringify(chips).slice(0, 240));
  check('P1-2b.multi.chips-ids', chips.some((c) => c.kpId === kpBracket.knowledge_point_id) && chips.some((c) => c.kpId === kpSymbol.knowledge_point_id),
    JSON.stringify(chips.map((c) => c.kpId)));
  const bracketChip = page.locator('[data-testid="evidence-kp-chip"][data-kp-id="' + kpBracket.knowledge_point_id + '"]').first();
  if (await bracketChip.count()) {
    await bracketChip.click();
    const ev2 = await waitText(page, '[data-testid="evidence-kp-name"]', (t) => t === '去括号', 8000);
    await sleep(400);
    check('P1-2b.multi.switch-to-bracket', ev2 === '去括号' && new URL(page.url()).searchParams.get('kp') === kpBracket.knowledge_point_id,
      'evidence=' + ev2 + ' kp=' + new URL(page.url()).searchParams.get('kp'));
    const symbolChip = page.locator('[data-testid="evidence-kp-chip"][data-kp-id="' + kpSymbol.knowledge_point_id + '"]').first();
    if (await symbolChip.count()) {
      await symbolChip.click();
      const ev3 = await waitText(page, '[data-testid="evidence-kp-name"]', (t) => t === '符号规则', 8000);
      await sleep(300);
      check('P1-2b.multi.switch-back-symbol', ev3 === '符号规则' && new URL(page.url()).searchParams.get('kp') === kpSymbol.knowledge_point_id,
        'evidence=' + ev3 + ' kp=' + new URL(page.url()).searchParams.get('kp'));
    } else {
      check('P1-2b.multi.switch-back-symbol', false, 'symbol chip not found after switching');
    }
  } else {
    check('P1-2b.multi.switch-to-bracket', false, 'bracket chip missing');
  }
  await shot(page, 'R-P12b-multi-kp-switch', true);
  await page.context().close();
}

/* ============================================================
 * GROUP p2: 首屏重复/技术字段、历史孤立 0、390px 图谱 + 查看证据
 * ============================================================ */
async function runP2() {
  const tok = await login('student_a');
  const home = BASE + '/me?subject=' + encodeURIComponent(subject) + '&days=30';
  const page = await authedPage(tok, { width: 1440, height: 980 });
  trackPage(page, 'p2');
  await page.goto(home, { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '[data-testid="profile-priority-card"]', 25000);
  await sleep(600);
  const body = await page.evaluate(() => document.body.innerText);
  const priorityCard = await visibleText(page, '[data-testid="profile-priority-card"]');
  const dupCount = (body.match(/需优先巩固/g) || []).length;
  check('P2.first-screen.no-duplicate-priority', dupCount === 0, 'docs contains 需优先巩固 x' + dupCount + '; card=' + priorityCard.slice(0, 140));
  check('P2.first-screen.priority-once-in-card', (priorityCard.match(/需优先巩固/g) || []).length === 0, priorityCard.slice(0, 140));
  const techTokens = ['attempts', 'knowledge_points', 'learning_state', 'quiz_attempts'];
  const techHits = techTokens.filter((t) => body.includes(t));
  check('P2.first-screen.no-tech-fields', techHits.length === 0, 'hits=' + techHits.join(','));
  const recentText = await visibleText(page, '[data-testid="profile-recent-evidence"]');
  check('P2.first-screen.recent-evidence-human-text', !techTokens.some((t) => recentText.includes(t)) && recentText.length > 0,
    'recent=' + recentText.slice(0, 160));
  await shot(page, 'R-P2-first-screen');

  // Graph tab 也检查没有技术字段
  await page.goto(home + '&tab=graph&node=' + encodeURIComponent(kpBracket.graph_node_id) + '&kp=' + encodeURIComponent(kpBracket.knowledge_point_id), { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '[data-testid="profile-evidence-panel"]', 25000);
  await waitText(page, '[data-testid="evidence-kp-name"]', (t) => t === '去括号', 10000);
  await sleep(700);
  const graphBody = await page.evaluate(() => document.body.innerText);
  const graphTechHits = techTokens.filter((t) => graphBody.includes(t));
  check('P2.graph-tab.no-tech-fields', graphTechHits.length === 0, 'hits=' + graphTechHits.join(','));

  // 历史卡孤立 0：已做完的 整式化简（custom exercise）
  await gotoHome(page);
  const custom = await clickAndWaitTargeted(page, 'profile-custom-practice');
  if (custom) {
    await sleep(300);
    const ttext = (await visibleText(page, '[data-testid="targeted-practice"]')).trim();
    const zeroLines = ttext.split('\n').map((s) => s.trim()).filter((s) => s === '0');
    const histText = (await visibleText(page, '[data-testid="targeted-history"]')).trim();
    const histZero = histText.split('\n').map((s) => s.trim()).filter((s) => s === '0');
    check('P2.history.no-isolated-zero', zeroLines.length === 0 && histZero.length === 0,
      'isolated 0 lines=' + zeroLines.length + ' hist=' + histZero.length + ' state=' + custom.state);
  } else {
    check('P2.history.no-isolated-zero', false, 'targeted-practice did not settle (state=' + (custom && custom.state) + ')');
  }
  await shot(page, 'R-P2-targeted-history-no-zero', true);

  // 390px 移动端：无横向溢出，图谱卡头/工具栏不截断，查看证据可达
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN' });
  await mctx.addInitScript((tk) => { try { localStorage.setItem('edu_user_token', tk); } catch (e) { /* ignore */ } }, tok);
  const mp = await mctx.newPage();
  mp.setDefaultTimeout(8000);
  trackPage(mp, 'mobile');
  await mp.goto(home + '&tab=graph&node=' + encodeURIComponent(kpBracket.graph_node_id) + '&kp=' + encodeURIComponent(kpBracket.knowledge_point_id), { waitUntil: 'domcontentloaded' });
  await waitForVisible(mp, '[data-testid="profile-graph-view"]', 25000);
  await waitForVisible(mp, '[data-testid="profile-evidence-panel"]', 25000);
  await waitText(mp, '[data-testid="evidence-kp-name"]', (t) => t === '去括号', 10000);
  await sleep(1000);
  const m = await mp.evaluate(() => {
    function vis(el) {
      const s = getComputedStyle(el); const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }
    const scope = document.querySelector('[data-testid="profile-graph-view"]');
    const title = Array.from(document.querySelectorAll('.ant-card-head-title')).filter(vis).find((e) => (e.innerText || '').includes('知识图谱'));
    const tb = Array.from(document.querySelectorAll('.profile-graph-toolbar')).filter(vis)[0];
    const sel = Array.from(document.querySelectorAll('.profile-selected-node')).filter(vis)[0];
    const lbl = Array.from(document.querySelectorAll('[data-testid="graph-selected-node-label"]')).filter(vis)[0];
    const btn = Array.from(document.querySelectorAll('[data-testid="profile-view-evidence"]')).filter(vis)[0];
    const rect = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) }; };
    return {
      innerWidth: window.innerWidth, docScrollWidth: document.documentElement.scrollWidth,
      title: title ? { text: (title.innerText || '').replace(/\s+/g, ' ').slice(0, 80), sw: title.scrollWidth, cw: title.clientWidth, sh: title.scrollHeight, ch: title.clientHeight, rect: rect(title) } : null,
      toolbar: tb ? { sw: tb.scrollWidth, cw: tb.clientWidth, rect: rect(tb) } : null,
      selected: sel ? { sw: sel.scrollWidth, cw: sel.clientWidth } : null,
      label: lbl ? { sw: lbl.scrollWidth, cw: lbl.clientWidth, text: (lbl.innerText || '').trim(), rect: rect(lbl) } : null,
      btn: btn ? { text: (btn.innerText || '').trim(), rect: rect(btn) } : null,
      overflow: Array.from(scope ? scope.querySelectorAll('*') : []).filter(vis).filter((e) => e.children.length === 0 && (e.innerText || '').trim() && e.scrollWidth > e.clientWidth + 1).slice(0, 12)
        .map((e) => ({ tag: e.tagName, text: (e.innerText || '').slice(0, 40), sw: e.scrollWidth, cw: e.clientWidth })),
    };
  });
  check('P2.mobile.no-horizontal-overflow', m.docScrollWidth <= m.innerWidth + 1, 'scrollWidth=' + m.docScrollWidth + ' innerWidth=' + m.innerWidth);
  check('P2.mobile.graph-title-not-clipped', Boolean(m.title) && m.title.sw <= m.title.cw + 1 && m.title.sh >= m.title.ch,
    JSON.stringify(m.title));
  check('P2.mobile.graph-title-text', Boolean(m.title) && m.title.text.includes('知识图谱（学情热力与概念关系）'), m.title && m.title.text);
  check('P2.mobile.toolbar-not-clipped', Boolean(m.toolbar) && m.toolbar.sw <= m.toolbar.cw + 1 && m.toolbar.rect.right <= m.innerWidth + 1,
    JSON.stringify(m.toolbar));
  check('P2.mobile.selected-label-not-clipped', Boolean(m.label) && m.label.sw <= m.label.cw + 1 && m.label.text === '去括号', JSON.stringify(m.label));
  check('P2.mobile.view-evidence-entry', Boolean(m.btn) && m.btn.text === '查看证据' && m.btn.rect.right <= m.innerWidth + 1, JSON.stringify(m.btn));
  check('P2.mobile.no-visible-text-overflow', m.overflow.length === 0, JSON.stringify(m.overflow).slice(0, 400));
  await shot(mp, 'R-P2-mobile-graph');
  const beforeEvTop = await mp.evaluate(() => { const e = document.querySelector('[data-testid="profile-evidence-panel"]'); return e ? Math.round(e.getBoundingClientRect().top) : null; });
  if (m.btn) {
    await mp.locator('[data-testid="profile-view-evidence"]').first().click();
    await sleep(900);
    const after = await mp.evaluate(() => {
      const e = document.querySelector('[data-testid="profile-evidence-panel"]');
      const n = document.querySelector('[data-testid="evidence-kp-name"]');
      const r = e ? e.getBoundingClientRect() : null;
      const nr = n ? n.getBoundingClientRect() : null;
      return { sy: window.scrollY, ih: window.innerHeight, evTop: r ? Math.round(r.top) : null, evH: r ? Math.round(r.height) : null,
        nameTop: nr ? Math.round(nr.top) : null, nameBottom: nr ? Math.round(nr.bottom) : null };
    });
    check('P2.mobile.view-evidence-reachable', after.evTop != null && after.evTop >= -2 && after.evTop < after.ih - 30
      && after.nameTop != null && after.nameBottom > 0 && after.nameTop < after.ih
      && (beforeEvTop == null || beforeEvTop > after.ih || after.evTop < beforeEvTop),
      'beforeEvTop=' + beforeEvTop + ' ' + JSON.stringify(after));
    await shot(mp, 'R-P2-mobile-evidence-after-click');
  } else {
    check('P2.mobile.view-evidence-reachable', false, '查看证据 button missing');
  }
  await mctx.close();
  await page.context().close();
}

/* ============================================================
 * GROUP urlid (P1-2c): kpId/graphNode/node=去括号 但 kp=整式化简
 * 必须按 kpId 取题（不得按整式化简取题再返回去括号）
 * ============================================================ */
async function runUrlId() {
  const tok = await login('student_a');
  const page = await authedPage(tok, { width: 1440, height: 980 });
  trackPage(page, 'urlid');
  const quizReqUrls = [];
  page.on('request', (req) => { if (req.url().includes('/api/quiz/questions')) quizReqUrls.push(req.url()); });
  const broken = BASE + '/student?subject=' + encodeURIComponent(subject)
    + '&kp=' + encodeURIComponent('整式化简')
    + '&node=' + encodeURIComponent(kpBracket.map_node_id)
    + '&action=adaptive_quiz&days=30'
    + '&graphNode=' + encodeURIComponent(kpBracket.graph_node_id)
    + '&kpId=' + encodeURIComponent(kpBracket.knowledge_point_id);
  await page.goto(broken, { waitUntil: 'domcontentloaded' });
  const ui = await waitTargetedSettled(page, 20000);
  await sleep(500);
  const parsed = quizReqUrls.map((u) => {
    const x = new URL(u);
    return { kp_id: x.searchParams.get('kp_id'), knowledge_point: x.searchParams.get('knowledge_point'), practice: x.searchParams.get('practice'), view: x.searchParams.get('view'), raw: decodeURIComponent(u) };
  });
  const usesBracket = parsed.some((p) => p.kp_id === kpBracket.knowledge_point_id);
  const usesWrongName = parsed.some((p) => p.knowledge_point === '整式化简');
  const allKpIdBracket = parsed.length > 0 && parsed.every((p) => p.kp_id === kpBracket.knowledge_point_id);
  check('P1-2c.quiz-request-present', parsed.length > 0, 'quiz requests=' + parsed.length);
  check('P1-2c.quiz-request-kp-id-authoritative', allKpIdBracket && usesBracket, JSON.stringify(parsed.map((p) => ({ kp_id: p.kp_id, kp: p.knowledge_point, practice: p.practice, view: p.view }))).slice(0, 400));
  check('P1-2c.no-wrong-name-query', !usesWrongName, 'requests with knowledge_point=整式化简: ' + JSON.stringify(parsed.filter((p) => p.knowledge_point === '整式化简')).slice(0, 300));
  check('P1-2c.practice-and-view-params', parsed.some((p) => p.practice === '1' && p.view === 'answerable'), JSON.stringify(parsed.map((p) => ({ practice: p.practice, view: p.view }))).slice(0, 200));
  check('P1-2c.ui.kp-is-bracket', Boolean(ui) && ui.kpId === kpBracket.knowledge_point_id && ui.kp === '去括号', ui ? JSON.stringify({ state: ui.state, kp: ui.kp, kpId: ui.kpId }) : 'no targeted ui');
  check('P1-2c.ui.not-simplify-content', Boolean(ui) && !ui.text.includes('整式化简') && ui.text.includes('去括号'), ui ? ui.text.slice(0, 200) : '');
  const routeNotice = await waitText(page, '[data-testid="tutor-route-notice"]', (t) => t.includes('不一致') && t.includes('去括号'), 5000);
  check('P1-2c.name-mismatch-notice', routeNotice.includes('不一致') && routeNotice.includes('去括号'), routeNotice.slice(0, 240));
  await shot(page, 'R-P12c-id-url-practice');

  await page.locator('[data-testid="tutor-return-profile"]').first().click();
  await waitForVisible(page, '[data-testid="profile-evidence-panel"]', 20000);
  const retName = await waitText(page, '[data-testid="evidence-kp-name"]', (t) => t === '去括号', 10000);
  await sleep(400);
  const retLabel = (await visibleText(page, '[data-testid="graph-selected-node-label"]')).trim();
  check('P1-2c.return.evidence-bracket', retName === '去括号', 'evidence=' + retName);
  check('P1-2c.return.node-bracket', retLabel === '去括号', 'node=' + retLabel);
  check('P1-2c.return.url-kp-bracket', new URL(page.url()).searchParams.get('kp') === kpBracket.knowledge_point_id, page.url());
  check('P1-2c.return.no-mismatch-notice', (await visibleCount(page, '[data-testid="profile-url-notice"]')) === 0, 'unexpected profile-url-notice after return');
  await shot(page, 'R-P12c-id-url-return-profile');
  await page.context().close();
}

/* ============================================================
 * GROUP p14 (P1-4): 题库 503 → 可解释错误 + 重试 + 自动 stream=0
 * ============================================================ */
async function runP14() {
  const tok = await login('student_a');
  const page = await authedPage(tok, { width: 1440, height: 980 });
  trackPage(page, 'p14');
  let streamHits = 0;
  page.on('request', (req) => { if (req.url().includes('/api/tutor/stream')) streamHits += 1; });
  await page.route('**/api/tutor/stream*', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '独立复验拦截：未调用真实模型' }) }).catch(() => {}));
  const quiz503 = (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '独立复验：题库暂时不可用 (503)' }) }).catch(() => {});
  await page.route('**/api/quiz/questions*', quiz503);
  await page.goto(BASE + '/me?subject=' + encodeURIComponent(subject) + '&days=30', { waitUntil: 'domcontentloaded' });
  await waitForVisible(page, '[data-testid="profile-priority-card"]', 25000);
  await page.locator('[data-testid="profile-custom-practice"]').first().click();
  await sleep(1500);
  const errShown = await waitForVisible(page, '[data-testid="targeted-error"]', 8000);
  await sleep(2500); // 留出自动 stream 的观察窗
  const errText = (await visibleText(page, '[data-testid="targeted-error"]')).trim();
  const bodyText = await page.evaluate(() => document.body.innerText);
  check('P1-4.503.error-visible', errShown, 'targeted-error missing; ui=' + JSON.stringify(await targetedUi(page)).slice(0, 200));
  check('P1-4.503.error-explain', /题目查询失败/.test(errText) && /不会自动调用 AI/.test(errText), errText.slice(0, 240));
  check('P1-4.503.retry-entry', (await visibleCount(page, '[data-testid="targeted-retry"]')) > 0, 'targeted-retry missing');
  check('P1-4.503.no-submit', (await visibleCount(page, '[data-testid="practice-submit"]')) === 0
    && (await visibleCount(page, '[data-testid="practice-card"]')) === 0, 'practice card/submit shown during 503');
  check('P1-4.503.no-auto-stream', streamHits === 0, 'auto /api/tutor/stream count=' + streamHits);
  check('P1-4.503.no-recorded-claim', !bodyText.includes('已记录'), 'page claims 已记录 during 503');
  await shot(page, 'R-P14-question-bank-503');

  // 解除 503，点重试 → 正常状态（按当前数据应为 exhausted）
  await page.unroute('**/api/quiz/questions*', quiz503).catch(() => {});
  await page.locator('[data-testid="targeted-retry"]').first().click();
  let afterRetry = null;
  for (let i = 0; i < 120; i += 1) {
    const u = await targetedUi(page);
    if (u && u.state && u.state !== 'loading' && u.state !== 'error') { afterRetry = u; break; }
    await sleep(150);
  }
  const kpAfter = afterRetry ? Object.values(manifest.knowledge_points).find((k) => k.knowledge_point_id === afterRetry.kpId) || null : null;
  const exp = kpAfter ? await computeExpected(tok, kpAfter.name) : { state: 'unknown' };
  await sleep(300);
  check('P1-4.retry.settled', Boolean(afterRetry) && afterRetry.state === exp.state && afterRetry.state !== 'error',
    'state=' + (afterRetry && afterRetry.state) + ' expected=' + exp.state + ' kp=' + (afterRetry && afterRetry.kp));
  check('P1-4.retry.error-gone', (await visibleCount(page, '[data-testid="targeted-error"]')) === 0, 'error still visible after retry');
  check('P1-4.retry.no-auto-stream', streamHits === 0, 'auto stream after retry=' + streamHits);
  await shot(page, 'R-P14-question-bank-retry-ok');

  // --- P1-4 pending：fresh run 的 符号规则 sign_1 简答（AI 不可用）→ 待判分，不得显示“答错本次” ---
  const symbolUrl = BASE + '/student?subject=' + encodeURIComponent(subject)
    + '&kp=' + encodeURIComponent('符号规则')
    + '&node=' + encodeURIComponent(kpSymbol.map_node_id)
    + '&action=adaptive_quiz&days=30'
    + '&graphNode=' + encodeURIComponent(kpSymbol.graph_node_id)
    + '&kpId=' + encodeURIComponent(kpSymbol.knowledge_point_id);
  await page.goto(symbolUrl, { waitUntil: 'domcontentloaded' });
  const symUi = await waitTargetedSettled(page, 18000);
  check('P1-4.pending.symbol-ready', Boolean(symUi) && symUi.state === 'ready' && symUi.kpId === kpSymbol.knowledge_point_id,
    symUi ? JSON.stringify({ state: symUi.state, kpId: symUi.kpId, kp: symUi.kp }) : 'targeted ui missing');
  if (symUi && symUi.state === 'ready') {
    const qSign1 = manifest.questions['sign_1'];
    const qSign2 = manifest.questions['sign_2'];
    const itemS1 = page.locator('[data-testid="practice-item"][data-question-id="' + qSign1.id + '"]').first();
    if (await itemS1.count()) {
      await itemS1.locator('textarea').first().fill('x');
      await itemS1.locator('[data-testid="practice-submit"]').first().click();
      await waitForVisible(page, '[data-testid="practice-result"]', 12000);
      await sleep(600);
      const pRes = itemS1.locator('[data-testid="practice-result"]').first();
      const pVerdict = await pRes.getAttribute('data-verdict').catch(() => null);
      const pTxt = ((await pRes.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
      const pAttr = await page.locator('[data-testid="tutor-return-bar"]').first().getAttribute('data-record-status').catch(() => null);
      const pBar = (await visibleText(page, '[data-testid="tutor-return-record-status"]')).trim();
      const a1 = await latestAttempt(tok, qSign1.id);
      check('P1-4.pending.result-verdict', pVerdict === 'pending' && pTxt.includes('待判分') && !pTxt.includes('答错本次'),
        'data-verdict=' + pVerdict + ' text=' + pTxt.slice(0, 180));
      check('P1-4.pending.return-bar', pAttr === 'pending' && pBar.includes('本次作答已记录，待判分') && !pBar.includes('已判分：答错'),
        'status=' + pAttr + ' text=' + pBar.slice(0, 160));
      check('P1-4.pending.attempt-is-null', Boolean(a1) && a1.attempt_kind === 'independent' && a1.is_correct == null,
        'kind=' + (a1 && a1.attempt_kind) + ' is_correct=' + (a1 && a1.is_correct));
      await shot(page, 'R-P14-pending-result');

      // 同轮 graded 题：sign_2 选错选项 → data-verdict=wrong，返回条 graded 含 答错
      const itemS2 = page.locator('[data-testid="practice-item"][data-question-id="' + qSign2.id + '"]').first();
      if (await itemS2.count()) {
        const wrongOpt = (qSign2.options || []).find((o) => String(o.id) !== String(qSign2.correct_option_id)) || (qSign2.options || [])[0];
        await itemS2.locator('label').filter({ hasText: wrongOpt.text }).first().click();
        await itemS2.locator('[data-testid="practice-submit"]').first().click();
        await waitForVisible(page, '[data-testid="practice-result"]', 12000);
        await sleep(600);
        const s2Res = itemS2.locator('[data-testid="practice-result"]').first();
        const s2Verdict = await s2Res.getAttribute('data-verdict').catch(() => null);
        const s2Txt = ((await s2Res.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
        const gAttr = await page.locator('[data-testid="tutor-return-bar"]').first().getAttribute('data-record-status').catch(() => null);
        const gBar = (await visibleText(page, '[data-testid="tutor-return-record-status"]')).trim();
        check('P1-4.graded-wrong.result-verdict', s2Verdict === 'wrong' && s2Txt.includes('答错'), 'data-verdict=' + s2Verdict + ' text=' + s2Txt.slice(0, 140));
        check('P1-4.graded-wrong.return-bar', gAttr === 'graded' && gBar.includes('已判分') && gBar.includes('答错'), 'status=' + gAttr + ' text=' + gBar.slice(0, 140));
        await shot(page, 'R-P14-graded-wrong');
      } else {
        check('P1-4.graded-wrong.result-verdict', false, 'sign_2 practice-item missing');
      }
    } else {
      check('P1-4.pending.result-verdict', false, 'sign_1 practice-item missing');
    }
  } else {
    skip('P1-4.pending.*', '符号规则 not ready (state=' + (symUi && symUi.state) + '); pending branch skipped');
  }
  await page.context().close();
}

/* ============================================================
 * GROUP p13 (P1-3): 已做完状态、历史单列、重练(review/after_reveal)、
 * AI 变式仅点击、未作答返回不显示已记录、成功区分待判分/已判分、防双提交
 * ============================================================ */
async function verifyExhaustedUi(page, exp, label) {
  const ui = await targetedUi(page);
  const counts = (await visibleText(page, '[data-testid="targeted-counts"]')).trim();
  const histIds = await historyItemIds(page);
  const ttext = (await visibleText(page, '[data-testid="targeted-practice"]')).trim();
  const zeroLines = ttext.split('\n').map((s) => s.trim()).filter((s) => s === '0');
  check(label + '.state-exhausted', Boolean(ui) && ui.state === 'exhausted' && (await visibleCount(page, '[data-testid="targeted-exhausted"]')) > 0,
    'state=' + (ui && ui.state));
  check(label + '.submit-zero', (await visibleCount(page, '[data-testid="practice-submit"]')) === 0
    && (await visibleCount(page, '[data-testid="practice-card"]')) === 0, 'submittable cards still present');
  check(label + '.history-single-list', (await visibleCount(page, '[data-testid="targeted-history"]')) > 0 && sameSet(histIds, exp.historyIds),
    'history ids=' + JSON.stringify(histIds) + ' expected=' + JSON.stringify(exp.historyIds));
  check(label + '.counts', counts.includes('可答 0') && counts.includes('历史 ' + exp.history), 'counts=' + counts);
  check(label + '.review-entry', (await visibleCount(page, '[data-testid="targeted-review-start"]')) > 0, 'targeted-review-start missing');
  check(label + '.ai-entry', (await visibleCount(page, '[data-testid="targeted-generate-ai"]')) > 0, 'targeted-generate-ai missing');
  check(label + '.history-no-submit', (await page.locator('[data-testid="targeted-history"] [data-testid="practice-submit"]').count()) === 0, 'history has submit');
  check(label + '.no-isolated-zero', zeroLines.length === 0, 'isolated 0 lines=' + zeroLines.length);
  return ui;
}

async function runP13() {
  const tok = await login('student_a');
  const page = await authedPage(tok, { width: 1440, height: 980 });
  trackPage(page, 'p13');
  const answerPosts = [];
  const aiReq = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/tutor/practice/answer')) {
      let body = null; try { body = req.postDataJSON(); } catch (e) { /* ignore */ }
      answerPosts.push(body || {});
    }
    if (req.url().includes('/api/tutor/stream')) aiReq.push(req.url());
  });
  await page.route('**/api/tutor/stream*', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '独立复验拦截：未调用真实模型' }) }).catch(() => {}));

  // ===== 1) 定制练题（整式化简）：已做完 → 历史单列 + 重练 + AI 变式 =====
  await gotoHome(page);
  const priorityKp = (await visibleText(page, '[data-testid="profile-priority-kp"]')).trim();
  check('P1-3.home.priority-is-simplify', priorityKp === '整式化简', 'priority-kp=' + priorityKp);
  let ui = await clickAndWaitTargeted(page, 'profile-custom-practice');
  const expSimplify = await computeExpected(tok, '整式化简');
  await sleep(300);
  check('P1-3.custom.kp-identity', Boolean(ui) && ui.kpId === kpSimplify.knowledge_point_id && ui.kp === '整式化简',
    ui ? JSON.stringify({ kp: ui.kp, kpId: ui.kpId }) : 'no ui');
  let customExhaustedPass = false;
  if (expSimplify.state === 'exhausted') {
    customExhaustedPass = true;
    await verifyExhaustedUi(page, expSimplify, 'P1-3.custom');
    check('P1-3.custom.answerable-zero-submit', (await visibleCount(page, '[data-testid="practice-submit"]')) === 0, 'submit buttons=' + (await visibleCount(page, '[data-testid="practice-submit"]')));
  } else {
    check('P1-3.custom.expected-exhausted', false, 'expected exhausted for 整式化简 but data state=' + expSimplify.state);
  }
  check('P1-3.ai.no-stream-before-click', aiReq.length === 0, 'stream before any AI click=' + aiReq.length);
  await shot(page, 'R-P13-exhausted-custom', true);

  // ===== 2) 重练：review 状态、可提交、不伪造新题、服务端标 review =====
  if (customExhaustedPass) {
    await page.locator('[data-testid="targeted-review-start"]').first().click();
    const reviewUi = await waitTargetedState(page, 'review', 15000);
    await sleep(400);
    const reviewNote = (await visibleText(page, '[data-testid="targeted-review-note"]')).trim();
    const reviewIds = await practiceItemIds(page);
    check('P1-3.review.state', Boolean(reviewUi) && reviewUi.mode === 'review', JSON.stringify(reviewUi && { state: reviewUi.state, mode: reviewUi.mode }));
    check('P1-3.review.note', reviewNote.includes('不计为独立首次'), reviewNote.slice(0, 160));
    check('P1-3.review.questions-original-only', sameSet(reviewIds, expSimplify.qids), 'review ids=' + JSON.stringify(reviewIds) + ' expected=' + JSON.stringify(expSimplify.qids));
    check('P1-3.review.submit-enabled', (await visibleCount(page, '[data-testid="practice-submit"]')) === expSimplify.total, 'submits=' + (await visibleCount(page, '[data-testid="practice-submit"]')));
    check('P1-3.review.back-answerable', (await visibleCount(page, '[data-testid="targeted-back-answerable"]')) > 0, 'targeted-back-answerable missing');
    await shot(page, 'R-P13-review-mode', true);

    // 提交 simplify_2 的正确选项 → 服务端 attempt_kind 必须是 review（不能冒充 independent）
    const q2 = manifest.questions['simplify_2'];
    const opt2 = (q2.options || []).find((o) => String(o.id) === String(q2.correct_option_id)) || (q2.options || [])[0];
    const item2 = page.locator('[data-testid="practice-item"][data-question-id="' + q2.id + '"]').first();
    const label2 = item2.locator('label').filter({ hasText: opt2.text }).first();
    await label2.click();
    const before = answerPosts.length;
    await item2.locator('[data-testid="practice-submit"]').first().click();
    await waitForVisible(page, '[data-testid="practice-result"]', 10000);
    await sleep(500);
    const revVerdict = await item2.locator('[data-testid="practice-result"]').first().getAttribute('data-verdict').catch(() => null);
    check('P1-3.review.result-verdict', revVerdict === 'correct', 'data-verdict=' + revVerdict);
    const att2 = await latestAttempt(tok, q2.id);
    check('P1-3.review.single-post', answerPosts.length - before === 1, 'practice answer POSTs=' + (answerPosts.length - before));
    check('P1-3.review.attempt-kind', Boolean(att2) && ['review', 'after_reveal'].includes(String(att2.attempt_kind)), 'attempt_kind=' + (att2 && att2.attempt_kind));
    check('P1-3.review.correct', Boolean(att2) && (att2.is_correct === true || att2.is_correct === 1 || att2.is_correct === '1'), 'is_correct=' + (att2 && att2.is_correct));
    const barAttr = await page.locator('[data-testid="tutor-return-bar"]').first().getAttribute('data-record-status').catch(() => null);
    const barTxt = (await visibleText(page, '[data-testid="tutor-return-record-status"]')).trim();
    check('P1-3.review.record-graded-bar', barAttr === 'graded' && barTxt.includes('已记录') && barTxt.includes('已判分'), 'status=' + barAttr + ' text=' + barTxt.slice(0, 120));
    await shot(page, 'R-P13-review-submitted');
    await page.locator('[data-testid="targeted-back-answerable"]').first().click();
    const backEx = await waitTargetedState(page, 'exhausted', 12000);
    check('P1-3.review.back-to-exhausted', Boolean(backEx), 'state=' + (backEx && backEx.state));
    const expAfterReview = await computeExpected(tok, '整式化简');
    check('P1-3.review.no-fake-new-question', expAfterReview.total === expSimplify.total, 'question total after review=' + expAfterReview.total + ' before=' + expSimplify.total);
  } else {
    skip('P1-3.review.*', 'custom data not exhausted at start; review branch skipped');
  }

  // ===== 3) AI 变式只在用户点击时触发 stream =====
  const aiBefore = aiReq.length;
  const aiBtn = page.locator('[data-testid="targeted-generate-ai"]').first();
  if (await aiBtn.count()) {
    await aiBtn.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 6000 && aiReq.length === 0) await sleep(150);
    check('P1-3.ai.click-triggers-stream', aiReq.length === aiBefore + 1, 'before=' + aiBefore + ' after=' + aiReq.length);
    await sleep(500);
    await shot(page, 'R-P13-ai-click');
  } else {
    check('P1-3.ai.click-triggers-stream', false, 'targeted-generate-ai missing');
  }

  // ===== 4) 先补前置（去括号）：状态正确 / 未作答返回 / 双提交 / 成功回执 / 证据更新 =====
  await gotoHome(page);
  ui = await clickAndWaitTargeted(page, 'profile-primary-action');
  const expBracket = await computeExpected(tok, '去括号');
  await sleep(300);
  check('P1-3.primary.kp-identity', Boolean(ui) && ui.kpId === kpBracket.knowledge_point_id && ui.kp === '去括号',
    ui ? JSON.stringify({ kp: ui.kp, kpId: ui.kpId, state: ui.state }) : 'no ui');
  check('P1-3.primary.state-matches-data', Boolean(ui) && ui.state === expBracket.state, 'ui=' + (ui && ui.state) + ' expected=' + expBracket.state);
  let primaryDone = false;
  if (expBracket.state === 'ready') {
    primaryDone = true;
    const counts = (await visibleText(page, '[data-testid="targeted-counts"]')).trim();
    const histIds = await historyItemIds(page);
    const readyIds = await practiceItemIds(page);
    check('P1-3.primary.ready-submit-count', (await visibleCount(page, '[data-testid="practice-submit"]')) === expBracket.answerable
      && sameSet(readyIds, expBracket.answerableIds), 'submits=' + (await visibleCount(page, '[data-testid="practice-submit"]')) + ' ids=' + JSON.stringify(readyIds));
    check('P1-3.primary.history-single-list', sameSet(histIds, expBracket.historyIds) && (await page.locator('[data-testid="targeted-history"] [data-testid="practice-submit"]').count()) === 0,
      'history ids=' + JSON.stringify(histIds));
    check('P1-3.primary.counts', counts.includes('可答 ' + expBracket.answerable) && counts.includes('历史 ' + expBracket.history), counts);
    check('P1-3.primary.no-exhausted-block', (await visibleCount(page, '[data-testid="targeted-exhausted"]')) === 0, 'exhausted block shown for ready state');
    await shot(page, 'R-P13-primary-ready', true);

    // 未作答返回：不得显示“已记录”
    const idleAttr = await page.locator('[data-testid="tutor-return-bar"]').first().getAttribute('data-record-status').catch(() => null);
    const idleTxt = (await visibleText(page, '[data-testid="tutor-return-record-status"]')).trim();
    check('P1-3.unanswered.return-bar-idle', idleAttr === 'idle' && idleTxt.includes('尚未提交') && !idleTxt.includes('已记录'),
      'status=' + idleAttr + ' text=' + idleTxt.slice(0, 120));
    await page.locator('[data-testid="tutor-return-profile"]').first().click();
    await waitForVisible(page, '[data-testid="profile-graph-view"]', 20000);
    await waitForVisible(page, '[data-testid="profile-evidence-panel"]', 20000);
    check('P1-3.unanswered.returned-to-profile', page.url().includes('/me?'), page.url().slice(0, 160));
    await shot(page, 'R-P13-unanswered-return');

    // 再次进入先补前置，作答 + 双击防双提交
    await gotoHome(page);
    ui = await clickAndWaitTargeted(page, 'profile-primary-action');
    check('P1-3.primary.reentered-ready', Boolean(ui) && ui.state === 'ready', 'state=' + (ui && ui.state));
    const qp = manifest.questions['bracket_practice'];
    const optP = (qp.options || []).find((o) => String(o.id) === String(qp.correct_option_id)) || (qp.options || [])[0];
    const itemP = page.locator('[data-testid="practice-item"][data-question-id="' + qp.id + '"]').first();
    await itemP.locator('label').filter({ hasText: optP.text }).first().click();
    const beforeDbl = answerPosts.length;
    const subBtn = itemP.locator('[data-testid="practice-submit"]').first();
    await subBtn.dblclick();
    await waitForVisible(page, '[data-testid="practice-result"]', 10000);
    await sleep(700);
    const dblPosts = answerPosts.slice(beforeDbl).filter((b) => b && b.question_id === qp.id).length;
    const attsP = await api('/api/quiz/attempts?subject_id=' + encodeURIComponent(subject) + '&question_id=' + encodeURIComponent(qp.id) + '&limit=20', { token: tok });
    const attRowsP = (attsP.json && attsP.json.data) || [];
    check('P1-3.double-click.single-post', dblPosts === 1, 'POST count for bracket_practice=' + dblPosts);
    check('P1-3.double-click.single-attempt', attRowsP.length === 1, 'attempt rows for bracket_practice=' + attRowsP.length);
    const attP = attRowsP[0] || null;
    check('P1-3.primary.first-attempt', Boolean(attP) && attP.attempt_kind === 'independent' && (attP.is_correct === true || attP.is_correct === 1 || attP.is_correct === '1'),
      'kind=' + (attP && attP.attempt_kind) + ' correct=' + (attP && attP.is_correct));
    const gradedAttr = await page.locator('[data-testid="tutor-return-bar"]').first().getAttribute('data-record-status').catch(() => null);
    const gradedTxt = (await visibleText(page, '[data-testid="tutor-return-record-status"]')).trim();
    check('P1-3.graded.return-bar', gradedAttr === 'graded' && gradedTxt.includes('已记录') && gradedTxt.includes('已判分') && gradedTxt.includes('答对'),
      'status=' + gradedAttr + ' text=' + gradedTxt.slice(0, 140));
    const gradedVerdict = await itemP.locator('[data-testid="practice-result"]').first().getAttribute('data-verdict').catch(() => null);
    check('P1-3.graded.result-verdict', gradedVerdict === 'correct', 'data-verdict=' + gradedVerdict);
    await shot(page, 'R-P13-primary-graded');

    await page.locator('[data-testid="tutor-return-profile-after"]').first().click();
    await waitForVisible(page, '[data-testid="profile-evidence-panel"]', 20000);
    const evCount = await waitText(page, '[data-testid="evidence-count"]', (t) => t.trim() === '2', 10000);
    await sleep(400);
    const evName2 = (await visibleText(page, '[data-testid="evidence-kp-name"]')).trim();
    const evMastery = (await visibleText(page, '[data-testid="evidence-mastery"]')).trim();
    const evPanelText = await visibleText(page, '[data-testid="profile-evidence-panel"]');
    check('P1-3.return.evidence-updated', evName2 === '去括号' && evCount.trim() === '2' && /50/.test(evMastery),
      'name=' + evName2 + ' count=' + evCount.trim() + ' mastery=' + evMastery.slice(0, 80));
    check('P1-3.return.evidence-has-wrong-evidence', evPanelText.includes('独立答错') || evPanelText.includes('答错'), 'evidence panel not showing wrong evidence');
    await shot(page, 'R-P13-return-evidence-updated');
  } else {
    skip('P1-3.primary.ready-branch', '去括号 initial state=' + expBracket.state + ' (not ready); ready-only assertions skipped');
  }

  // ===== 5) 去括号做完 → exhausted → after_reveal 重练 + 待判分回执 =====
  await gotoHome(page);
  ui = await clickAndWaitTargeted(page, 'profile-primary-action');
  const expBracket2 = await computeExpected(tok, '去括号');
  await sleep(300);
  if (expBracket2.state === 'exhausted') {
    await verifyExhaustedUi(page, expBracket2, 'P1-3.bracket-done');
    await shot(page, 'R-P13-bracket-exhausted-after-answer', true);
    // 查看答案（显式 reveal）→ 重练 → after_reveal + 待判分
    const rv = await api('/api/quiz/reveal/' + encodeURIComponent(qBracket1.id), { method: 'POST', token: tok });
    check('P1-3.after-reveal.reveal-api', rv.status === 200, 'reveal status=' + rv.status);
    await page.locator('[data-testid="targeted-review-start"]').first().click();
    const revUi = await waitTargetedState(page, 'review', 15000);
    await sleep(300);
    check('P1-3.after-reveal.review-mode', Boolean(revUi) && revUi.mode === 'review', 'state=' + (revUi && revUi.state));
    const itemB1 = page.locator('[data-testid="practice-item"][data-question-id="' + qBracket1.id + '"]').first();
    if (await itemB1.count()) {
      const ta = itemB1.locator('textarea').first();
      await ta.fill('x');
      const beforeB1 = answerPosts.length;
      await itemB1.locator('[data-testid="practice-submit"]').first().click();
      await waitForVisible(page, '[data-testid="practice-result"]', 12000);
      await sleep(600);
      const afterB1 = answerPosts.slice(beforeB1).filter((b) => b && b.question_id === qBracket1.id).length;
      const attB1 = await latestAttempt(tok, qBracket1.id);
      check('P1-3.after-reveal.single-post', afterB1 === 1, 'POSTs=' + afterB1);
      check('P1-3.after-reveal.attempt-kind', Boolean(attB1) && attB1.attempt_kind === 'after_reveal', 'attempt_kind=' + (attB1 && attB1.attempt_kind));
      check('P1-3.after-reveal.pending', Boolean(attB1) && attB1.is_correct == null, 'is_correct=' + (attB1 && attB1.is_correct));
      const pendVerdictEl = itemB1.locator('[data-testid="practice-result"]').first();
      const pendVerdict = await pendVerdictEl.getAttribute('data-verdict').catch(() => null);
      const pendResultTxt = ((await pendVerdictEl.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
      check('P1-3.pending.result-verdict', pendVerdict === 'pending' && pendResultTxt.includes('待判分') && !pendResultTxt.includes('答错本次'),
        'data-verdict=' + pendVerdict + ' text=' + pendResultTxt.slice(0, 140));
      const pendAttr = await page.locator('[data-testid="tutor-return-bar"]').first().getAttribute('data-record-status').catch(() => null);
      const pendTxt = (await visibleText(page, '[data-testid="tutor-return-record-status"]')).trim();
      check('P1-3.pending.return-bar', pendAttr === 'pending' && pendTxt.includes('已记录') && pendTxt.includes('待判分') && !pendTxt.includes('已判分'),
        'status=' + pendAttr + ' text=' + pendTxt.slice(0, 140));
      await shot(page, 'R-P13-after-reveal-pending');
      await page.locator('[data-testid="targeted-back-answerable"]').first().click();
      const back2 = await waitTargetedState(page, 'exhausted', 12000);
      check('P1-3.after-reveal.back-to-exhausted', Boolean(back2), 'state=' + (back2 && back2.state));
    } else {
      check('P1-3.after-reveal.review-item-present', false, 'bracket_1 review item missing');
    }
  } else {
    skip('P1-3.after-reveal.*', '去括号 state=' + expBracket2.state + ' (not exhausted after steps)');
  }

  await page.context().close();
}

/* ============================================================ main ============================================================ */
async function main() {
  const startedAt = Date.now();
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  console.log('[review] base=' + BASE + ' manifest=' + MANIFEST_PATH + ' groups=' + GROUPS.join(','));
  console.log('[review] node=' + process.version + ' out=' + OUT_DIR);
  const runGroup = async (name, label, fn) => {
    currentGroup = name;
    console.log('\n===== GROUP ' + label + ' =====');
    try { await fn(); } catch (e) {
      const full = String((e && e.stack) || e);
      try { fs.writeFileSync(path.join(OUT_DIR, 'review-fatal-' + name + '.txt'), full, 'utf8'); } catch (x) { /* ignore */ }
      console.error('[FATAL-DETAIL] ' + full);
      check(name + '.fatal', false, full.slice(0, 700));
    }
    writeReport();
    console.log('[review] group ' + name + ' done: ' + JSON.stringify(sum()));
  };
  try {
    if (GROUPS.includes('p0')) await runGroup('p0', 'P0-1 teacher identity', runP0);
    if (GROUPS.includes('url')) await runGroup('url', 'P1-2b profile URL', runUrl);
    if (GROUPS.includes('multi')) await runGroup('multi', 'P1-2b legal multi-KP switch', runMulti);
    if (GROUPS.includes('p2')) await runGroup('p2', 'P2 UX', runP2);
    if (GROUPS.includes('urlid')) await runGroup('urlid', 'P1-2c practice URL ID', runUrlId);
    if (GROUPS.includes('p13')) await runGroup('p13', 'P1-3 exhausted/review/return', runP13);
    if (GROUPS.includes('p14')) await runGroup('p14', 'P1-4 question bank 503', runP14);
  } finally {
    try { await browser.close(); } catch (e) { /* ignore */ }
  }
  const totals = sum();
  writeReport({ elapsed_ms: Date.now() - startedAt });
  console.log('\n===== REVIEW SUMMARY =====');
  console.log(JSON.stringify(totals));
  console.log('report: ' + REPORT_PATH);
  if (totals.FAIL > 0) process.exitCode = 1;
}
main().catch((e) => { console.error('[FATAL] ' + (e && e.stack || e)); process.exitCode = 2; });
