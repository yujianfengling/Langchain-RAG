/* eslint-disable no-console */
/**
 * P0-1 教师切换学生对象一致性反例（真实浏览器，独立隔离 run，不打真实模型/外网）。
 *
 * 覆盖：
 *  1) A 已加载 → 切 B 延迟成功：加载期不得显示 A 旧详情、不得发起补测/答卷（forced DOM click 也无效）
 *  2) A 已加载 → 切 B 返回 403 / 断网：错误面板 + 重试恢复，期间无旧详情/无写入
 *  3) 乱序：A 请求延迟，期间切 B 成功，A 迟到不得覆盖 B
 *  4) 弹窗打开时切学生：A 补测弹窗 / A 改判弹窗打开时切 B → 弹窗立即消失，不改写；B 就绪后才可操作
 *  5) 身份不匹配：B 档案响应被改成 A 学生 / 错班级 / 错作业 / 错日期范围 → 拒绝展示 + 禁用 + 重试
 *  6) 正常写归属：B 的补测 POST（student_id/class/assignment/kp）落库属于 B；B 改判只作用于 B 的 attempt；
 *     A 的补测记录、attempts、档案统计完全不变。错位写请求 = 0。
 *
 * 运行：先由 run_profile_graph_e2e.ps1 -SeedOnly 建新 run（不要复用别人在写的 run），
 * 再起后端/前端并设置 E2E_RUN_DIR、E2E_SEED_MANIFEST、E2E_SHOT_DIR、E2E_BASE_URL。
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const RUN_DIR = process.env.E2E_RUN_DIR;
if (!RUN_DIR) { console.error('E2E_RUN_DIR is required (isolated rework run directory)'); process.exit(2); }
const RUN_ROOT = path.resolve(process.env.E2E_RUN_ROOT || path.join(__dirname, '..', '..', '..', 'git_text_e2e_rework_runs'));
const RUN_ABS = path.resolve(RUN_DIR);
if (RUN_ABS !== RUN_ROOT && !RUN_ABS.startsWith(RUN_ROOT + path.sep)) {
  console.error('E2E_RUN_DIR must be inside isolated run root: ' + RUN_ROOT);
  process.exit(2);
}
const MANIFEST = path.resolve(process.env.E2E_SEED_MANIFEST || path.join(RUN_ABS, 'manifest', 'e2e_seed_manifest.json'));
if (!MANIFEST.startsWith(RUN_ABS + path.sep)) { console.error('E2E_SEED_MANIFEST must be inside E2E_RUN_DIR'); process.exit(2); }
const SHOT_DIR = path.resolve(process.env.E2E_SHOT_DIR || path.join(RUN_ABS, 'shots'));
if (!SHOT_DIR.startsWith(RUN_ABS + path.sep)) { console.error('E2E_SHOT_DIR must be inside E2E_RUN_DIR'); process.exit(2); }
fs.mkdirSync(SHOT_DIR, { recursive: true });
const REPORT_PATH = path.join(SHOT_DIR, 'e2e-teacher-identity-report.json');
const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8013';
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

const results = [];
function check(name, cond, detail) {
  const status = cond ? 'PASS' : 'FAIL';
  results.push({ name, status, detail: detail ? String(detail).slice(0, 600) : '' });
  console.log('[' + status + '] ' + name + (detail ? ' — ' + String(detail).slice(0, 400) : ''));
}
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
function enc(v) { return encodeURIComponent(String(v)); }
function gate() {
  let release;
  const promise = new Promise(function (resolve) { release = resolve; });
  return { promise: promise, release: release };
}
async function api(urlPath, opts) {
  opts = opts || {};
  const headers = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers['X-User-Token'] = opts.token;
  const res = await fetch(BASE + urlPath, {
    method: opts.method || 'GET', headers: headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  return { status: res.status, json: json, text: text };
}
async function getData(urlPath, token, what) {
  const r = await api(urlPath, { token: token });
  if (r.status !== 200 || !r.json || r.json.success === false) {
    throw new Error((what || urlPath) + ' failed: status=' + r.status + ' body=' + String(r.text).slice(0, 260));
  }
  return r.json.data;
}
async function login(user) {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: user.username, password: user.password } });
  return r.json && r.json.data ? r.json.data.token : null;
}
async function shot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file, fullPage: true });
  return file;
}
async function count(page, selector) { return page.locator(selector).count(); }
async function isVisible(page, selector) {
  try { return await page.locator(selector).first().isVisible(); } catch (e) { return false; }
}
async function text(page, selector) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: 'visible', timeout: 15000 });
  return (await loc.innerText()).trim();
}
async function waitUntil(fn, label, timeout) {
  const started = Date.now();
  const limit = timeout || 15000;
  let lastErr = null;
  while (Date.now() - started < limit) {
    try { if (await fn()) return; } catch (e) { lastErr = e; }
    await sleep(100);
  }
  throw new Error('等待超时: ' + label + (lastErr ? ' (' + lastErr.message + ')' : ''));
}
async function waitVisible(page, selector, timeout) {
  await page.locator(selector).first().waitFor({ state: 'visible', timeout: timeout || 15000 });
}
async function waitHidden(page, selector, timeout) {
  await page.locator(selector).first().waitFor({ state: 'hidden', timeout: timeout || 10000 });
}
async function visibleDrawerText(page) {
  const arr = await page.locator('.ant-drawer-content:visible').allInnerTexts();
  return arr.join('\n');
}
async function visibleModalText(page) {
  const arr = await page.locator('.ant-modal-content:visible').allInnerTexts();
  return arr.join('\n');
}

/* 真实状态切换（不是改 props）：直接触发背景排名里目标学生的「个人档案」按钮；
 * antd 的 mask 只遮挡指针，DOM 按钮仍在，这正对应“弹窗打开时父级切换学生”的场景。 */
async function clickProfile(page, displayName) {
  const ok = await page.evaluate(function (name) {
    const rows = Array.prototype.slice.call(document.querySelectorAll('[data-testid="class-ranking"] tbody tr'));
    const row = rows.find(function (r) { return (r.innerText || '').indexOf(name) >= 0; });
    if (!row) return false;
    const btn = Array.prototype.slice.call(row.querySelectorAll('button')).find(function (b) {
      return (b.innerText || '').trim() === '个人档案';
    });
    if (!btn) return false;
    btn.click();
    return true;
  }, displayName);
  if (!ok) throw new Error('未找到排名行个人档案按钮: ' + displayName);
}
async function waitProfileReady(page, user) {
  await waitUntil(async function () {
    return (await count(page, '[data-testid="student-profile-drawer"][data-student-id="' + user.id + '"]')) > 0
      && await isVisible(page, '[data-testid="student-profile-drawer"]');
  }, 'profile ready ' + user.display_name, 20000);
  const nameText = await text(page, '[data-testid="student-profile-drawer"] [data-testid="profile-student-name"]');
  if (nameText.indexOf(user.display_name) < 0) throw new Error('profile 学生名不符: ' + nameText);
}
async function waitProfileClosed(page) {
  await waitUntil(async function () {
    const visible = await page.locator('.ant-drawer-content:visible').count();
    const content = await count(page, '[data-testid="student-profile-drawer"], [data-testid="profile-loading"], [data-testid="profile-error"], [data-testid="profile-identity-mismatch"]');
    return visible === 0 && content === 0;
  }, 'profile drawer closed', 10000);
}
async function closeAttempts(page) {
  // attempts 是 Modal（不是 Drawer）：加载/重试后焦点会丢到 body，Escape 可能不生效；优先点可见 Modal 的关闭按钮。
  const closeBtn = page.locator('.ant-modal-wrap:visible .ant-modal-close').first();
  if ((await closeBtn.count()) > 0) {
    try { await closeBtn.click({ timeout: 3000 }); } catch (e) { await page.keyboard.press('Escape'); }
  } else {
    await page.keyboard.press('Escape');
  }
  try {
    await waitUntil(async function () { return (await count(page, '[data-testid="student-attempts-drawer"]')) === 0; }, 'attempts modal closed', 8000);
  } catch (e) {
    await page.keyboard.press('Escape');
    await waitUntil(async function () { return (await count(page, '[data-testid="student-attempts-drawer"]')) === 0; }, 'attempts modal closed', 8000);
  }
}
async function closeProfile(page) {
  // 焦点不一定还在 Drawer 内（例如刚点了 header 的刷新/重试），优先点可见关闭按钮，失败再 Escape。
  const closeBtn = page.locator('.ant-drawer-close:visible').first();
  if ((await closeBtn.count()) > 0) {
    try { await closeBtn.click({ timeout: 3000 }); } catch (e) { await page.keyboard.press('Escape'); }
  } else {
    await page.keyboard.press('Escape');
  }
  try {
    await waitProfileClosed(page);
  } catch (e) {
    await page.keyboard.press('Escape');
    await waitProfileClosed(page);
  }
}
async function forceClickDisabled(page, testid) {
  await page.evaluate(function (id) {
    const el = document.querySelector('[data-testid="' + id + '"]');
    if (el) el.click();
  }, testid);
  await sleep(250);
}
async function assertOpsDisabled(page) {
  const pre = await page.getByTestId('profile-open-pretest').isDisabled().catch(function () { return false; });
  const att = await page.getByTestId('profile-open-attempts').isDisabled().catch(function () { return false; });
  return pre && att;
}

(async function main() {
  const users = manifest.users;
  const A = users.student_a, B = users.student_b;
  const classId = manifest.class.id;
  const assignmentId = manifest.assignment.id;
  const courseId = manifest.course.id;
  const bracketKp = manifest.knowledge_points['去括号'];
  const teacherToken = await login(users.teacher);
  check('TID00_teacher_login', Boolean(teacherToken), 'teacher token acquired');
  if (!teacherToken) throw new Error('teacher login failed');

  function profilePath(uid) {
    return '/api/teacher/classes/' + enc(classId) + '/students/' + enc(uid) + '/profile?days=30&assignment_id=' + enc(assignmentId);
  }
  function pretestsPath(uid) {
    return '/api/teacher/classes/' + enc(classId) + '/live-pretests?student_id=' + enc(uid);
  }
  function attemptsPath(uid) {
    return '/api/teacher/classes/' + enc(classId) + '/students/' + enc(uid) + '/attempts?days=30&limit=200';
  }

  // ---------- API 基线（只读；不经过页面 writeLog） ----------
  const pA0 = await getData(profilePath(A.id), teacherToken, 'profile A baseline');
  const pB0 = await getData(profilePath(B.id), teacherToken, 'profile B baseline');
  const prA0 = await getData(pretestsPath(A.id), teacherToken, 'pretests A baseline');
  const prB0 = await getData(pretestsPath(B.id), teacherToken, 'pretests B baseline');
  const attA0 = await getData(attemptsPath(A.id), teacherToken, 'attempts A baseline');
  const attB0 = await getData(attemptsPath(B.id), teacherToken, 'attempts B baseline');
  const aAttemptIds = attA0.attempts.map(function (a) { return a.attempt_id; });
  const bAttemptIds = attB0.attempts.map(function (a) { return a.attempt_id; });
  check('TID00_baseline_identities_match',
    pA0.student.user_id === A.id && pA0.class.id === classId && pB0.student.user_id === B.id && pB0.class.id === classId,
    'A=' + pA0.student.user_id + ' B=' + pB0.student.user_id + ' class=' + pA0.class.id);
  check('TID00_baseline_attempts_have_rows', attA0.attempts.length > 0 && attB0.attempts.length > 0,
    'A attempts=' + attA0.attempts.length + ' B attempts=' + attB0.attempts.length);
  const prCountA0 = prA0.records.length;
  const prCountB0 = prB0.records.length;
  const pcA0 = pA0.summary.practice_count;
  const pcB0 = pB0.summary.practice_count;
  check('TID00_baseline_identity_overlap_absent', aAttemptIds.every(function (id) { return bAttemptIds.indexOf(id) < 0; })
    && prA0.records.every(function (r) { return r.student_id === A.id; })
    && prB0.records.every(function (r) { return r.student_id === B.id; }),
    'A pretests=' + prCountA0 + ' B pretests=' + prCountB0);

  // B 选一个真实存在、可发起补测的 KP（取其档案行）
  const bKp = pB0.knowledge_points.find(function (k) { return Boolean(k.knowledge_point_id); });
  const aKp = pA0.knowledge_points.find(function (k) { return k.knowledge_point_id === bracketKp.knowledge_point_id; })
    || pA0.knowledge_points.find(function (k) { return Boolean(k.knowledge_point_id); });
  check('TID00_target_kps_available', Boolean(bKp && aKp), 'bKp=' + (bKp ? bKp.knowledge_point : 'none') + ' aKp=' + (aKp ? aKp.knowledge_point : 'none'));
  if (!bKp || !aKp) throw new Error('缺少可用的知识点行，无法执行补测脚本');

  const rateText = function (p) {
    return p.summary.score_rate == null ? '—' : (p.summary.score_rate * 100).toFixed(1) + '%';
  };

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  let ctx = null;
  let page = null;
  const pageErrors = [];
  const consoleErrors = [];
  const writeLog = [];
  const attachWriteLog = function (pg) {
    pg.on('request', function (req) {
      if (req.method() !== 'POST') return;
      const url = req.url();
      if (!/\/live-pretests|\/regrade/.test(url)) return;
      let body = null;
      try { body = req.postDataJSON(); } catch (e) { /* ignore */ }
      writeLog.push({ kind: /\/live-pretests/.test(url) ? 'pretest' : 'regrade', url: url, body: body });
    });
  };

  try {
    ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, locale: 'zh-CN' });
    await ctx.addInitScript(function (token) {
      try { localStorage.setItem('edu_user_token', token); } catch (e) { /* ignore */ }
    }, teacherToken);
    page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', function (e) { pageErrors.push(String(e && e.message || e).slice(0, 400)); });
    page.on('console', function (msg) { if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 300)); });
    attachWriteLog(page);

    await page.goto(BASE + '/teacher?section=analytics&courseId=' + enc(courseId) + '&classId=' + enc(classId)
      + '&assignmentId=' + enc(assignmentId) + '&days=30', { waitUntil: 'domcontentloaded' });
    await waitVisible(page, '[data-testid="student-profile-index"]', 30000);
    await waitVisible(page, '[data-testid="class-ranking"]', 20000);
    check('TID01_teacher_index_ready', true, 'class-ranking visible');

    const aProfileGlob = '**/api/teacher/classes/' + classId + '/students/' + A.id + '/profile*';
    const bProfileGlob = '**/api/teacher/classes/' + classId + '/students/' + B.id + '/profile*';
    const bAttemptsGlob = '**/api/teacher/students/' + B.id + '/attempts*';
    const routeMutex = { active: null };

    // ================= 1) A 已加载 → B 延迟成功 =================
    await clickProfile(page, A.display_name);
    await waitProfileReady(page, A);
    const aText0 = await text(page, '[data-testid="student-profile-drawer"]');
    const aCount0 = await page.getByTestId('profile-practice-count').getAttribute('data-count');
    check('TID01_A_loaded_details_not_only_title',
      aText0.indexOf('学生：' + A.display_name) >= 0 && aText0.indexOf(rateText(pA0)) >= 0
      && aText0.indexOf('① 当前考点表现') >= 0 && aCount0 === String(pcA0),
      'A rate=' + rateText(pA0) + ' practiceCount=' + aCount0);
    check('TID01_A_ops_enabled', !(await page.getByTestId('profile-open-pretest').isDisabled())
      && !(await page.getByTestId('profile-open-attempts').isDisabled()), 'pretest/attempts enabled when ready');
    await shot(page, 'TID-01-A-ready.png');
    await closeProfile(page);

    const gateB = gate();
    let bStarted = false;
    await page.route(bProfileGlob, async function (route) {
      bStarted = true;
      await gateB.promise;
      await route.continue();
    });
    await clickProfile(page, B.display_name);
    await waitUntil(function () { return bStarted; }, 'B profile request started', 10000);
    // 不先等新 testid：旧实现（未修复）加载期会直接显示 A 旧档案，这里先取可见文案并留证，让失败断言直指旧 bug。
    await sleep(600);
    const loadingDrawerText = await visibleDrawerText(page);
    const loadingPanelVisible = await isVisible(page, '[data-testid="profile-loading"]');
    await shot(page, 'TID-02-B-delayed-loading.png');
    check('TID02_B_loading_hides_all_A_details',
      loadingPanelVisible
      && loadingDrawerText.indexOf(A.display_name) < 0 && loadingDrawerText.indexOf(B.display_name) >= 0
      && loadingDrawerText.indexOf('合并得分率') < 0 && loadingDrawerText.indexOf('① 当前考点表现') < 0
      && (await count(page, '[data-testid="student-profile-drawer"]')) === 0
      && (await count(page, '[data-testid="profile-practice-count"]')) === 0
      && (await count(page, '[data-testid="profile-tab-list"]')) === 0
      && (await count(page, '[data-testid="profile-kp-pretest-' + aKp.knowledge_point_id + '"]')) === 0,
      'loadingPanel=' + loadingPanelVisible + '; ' + loadingDrawerText.replace(/\n/g, ' | ').slice(0, 220));
    check('TID02_B_loading_ops_disabled', (await assertOpsDisabled(page))
      && (await page.getByTestId('profile-refresh').isDisabled()),
      'pretest/attempts/refresh disabled while loading');
    await forceClickDisabled(page, 'profile-open-pretest');
    await forceClickDisabled(page, 'profile-open-attempts');
    check('TID02_B_loading_forced_click_no_modal_no_write',
      (await count(page, '[data-testid="live-pretest-modal"]')) === 0
      && (await count(page, '[data-testid="student-attempts-drawer"]')) === 0
      && writeLog.length === 0,
      'writeLog=' + writeLog.length);
    gateB.release();
    await waitProfileReady(page, B);
    const bText0 = await text(page, '[data-testid="student-profile-drawer"]');
    const bCount0 = await page.getByTestId('profile-practice-count').getAttribute('data-count');
    check('TID03_B_slow_success_shows_only_B',
      bText0.indexOf('学生：' + B.display_name) >= 0 && bText0.indexOf(rateText(pB0)) >= 0
      && bText0.indexOf(A.display_name) < 0 && bCount0 === String(pcB0)
      && (await count(page, '[data-testid="profile-loading"]')) === 0,
      'B rate=' + rateText(pB0) + ' practiceCount=' + bCount0);
    check('TID03_B_slow_success_ops_enabled', (await assertOpsDisabled(page)) === false, 'pretest/attempts enabled after ready');
    await page.unroute(bProfileGlob);
    await shot(page, 'TID-03-B-loaded.png');
    await closeProfile(page);

    // ================= 2) A 已加载 → B 403 → 重试成功 =================
    await clickProfile(page, A.display_name);
    await waitProfileReady(page, A);
    await closeProfile(page);
    await page.route(bProfileGlob, async function (route) {
      await route.fulfill({
        status: 403, contentType: 'application/json',
        body: JSON.stringify({ success: false, data: null, message: '隔离验收：无权查看该学生档案（403）' }),
      });
    });
    await clickProfile(page, B.display_name);
    await waitVisible(page, '[data-testid="profile-error"]', 15000);
    const err403Text = await text(page, '[data-testid="profile-error"]');
    const err403Drawer = await visibleDrawerText(page);
    check('TID04_B_403_shows_error_no_old_A_detail',
      /403|无权/.test(err403Text) && err403Drawer.indexOf(B.display_name) >= 0
      && err403Drawer.indexOf(A.display_name) < 0 && err403Drawer.indexOf('合并得分率') < 0
      && (await count(page, '[data-testid="student-profile-drawer"]')) === 0
      && (await page.locator('[data-testid="profile-error"]').getAttribute('data-error-kind')) === 'forbidden',
      err403Text.replace(/\n/g, ' | ').slice(0, 180));
    check('TID04_B_403_ops_disabled_retry_visible',
      (await assertOpsDisabled(page)) && (await isVisible(page, '[data-testid="profile-retry"]')),
      'pretest/attempts disabled; retry visible');
    await forceClickDisabled(page, 'profile-open-pretest');
    await forceClickDisabled(page, 'profile-open-attempts');
    check('TID04_B_403_forced_click_no_write', writeLog.length === 0
      && (await count(page, '[data-testid="live-pretest-modal"]')) === 0
      && (await count(page, '[data-testid="student-attempts-drawer"]')) === 0, 'writeLog=' + writeLog.length);
    await shot(page, 'TID-04-B-403.png');
    await page.unroute(bProfileGlob);
    await page.getByTestId('profile-refresh').click();
    await waitProfileReady(page, B);
    check('TID05_B_retry_success_after_403',
      (await count(page, '[data-testid="profile-error"]')) === 0
      && (await text(page, '[data-testid="student-profile-drawer"]')).indexOf(B.display_name) >= 0
      && (await visibleDrawerText(page)).indexOf(A.display_name) < 0,
      'B recovered after retry');
    await shot(page, 'TID-05-B-retry-ok.png');
    await closeProfile(page);

    // ================= 3) A 已加载 → B 断网 → 重试成功 =================
    await clickProfile(page, A.display_name);
    await waitProfileReady(page, A);
    await closeProfile(page);
    await page.route(bProfileGlob, async function (route) { await route.abort('failed'); });
    await clickProfile(page, B.display_name);
    await waitVisible(page, '[data-testid="profile-error"]', 15000);
    const netText = await text(page, '[data-testid="profile-error"]');
    const netDrawer = await visibleDrawerText(page);
    check('TID06_B_network_error_no_old_A_detail',
      netDrawer.indexOf(A.display_name) < 0 && netDrawer.indexOf('① 当前考点表现') < 0
      && (await page.locator('[data-testid="profile-error"]').getAttribute('data-error-kind')) === 'network'
      && /网络/.test(netText) && (await count(page, '[data-testid="student-profile-drawer"]')) === 0
      && (await assertOpsDisabled(page)),
      netText.replace(/\n/g, ' | ').slice(0, 180));
    await forceClickDisabled(page, 'profile-open-pretest');
    await forceClickDisabled(page, 'profile-open-attempts');
    check('TID06_B_network_forced_click_no_write', writeLog.length === 0, 'writeLog=' + writeLog.length);
    await shot(page, 'TID-06-B-network-error.png');
    await page.unroute(bProfileGlob);
    await page.getByTestId('profile-retry').click();
    await waitProfileReady(page, B);
    check('TID07_B_network_retry_success',
      (await count(page, '[data-testid="profile-error"]')) === 0
      && (await visibleDrawerText(page)).indexOf(A.display_name) < 0
      && (await visibleDrawerText(page)).indexOf(B.display_name) >= 0, 'B recovered from network error');
    await shot(page, 'TID-07-B-network-retry.png');
    await closeProfile(page);

    // ================= 4) 乱序：A 请求延迟，期间切 B 成功，A 迟到不得覆盖 =================
    const gateA = gate();
    let aStarted = false;
    await page.route(aProfileGlob, async function (route) {
      aStarted = true;
      await gateA.promise;
      await route.continue();
    });
    await clickProfile(page, A.display_name);
    await waitUntil(function () { return aStarted; }, 'A delayed profile started', 10000);
    await waitVisible(page, '[data-testid="profile-loading"]', 10000);
    await sleep(250);
    // 真实状态切换：A 还在 loading 时直接点 B 的档案
    await clickProfile(page, B.display_name);
    await waitProfileReady(page, B);
    gateA.release();
    await sleep(1000);
    const lateText = await text(page, '[data-testid="student-profile-drawer"]');
    check('TID08_late_A_response_does_not_override_B',
      lateText.indexOf(B.display_name) >= 0 && lateText.indexOf(A.display_name) < 0
      && (await page.locator('[data-testid="student-profile-drawer"]').getAttribute('data-student-id')) === B.id
      && lateText.indexOf(rateText(pB0)) >= 0 && (await count(page, '[data-testid="profile-loading"]')) === 0,
      'still B after late A; writeLog=' + writeLog.length);
    await page.unroute(aProfileGlob);
    await shot(page, 'TID-08-late-A-ignored.png');
    await closeProfile(page);

    // ================= 5) 弹窗打开时切学生：A 补测弹窗打开 → 切 B =================
    await clickProfile(page, A.display_name);
    await waitProfileReady(page, A);
    const aPretestBtn = '[data-testid="profile-kp-pretest-' + aKp.knowledge_point_id + '"]';
    await page.locator(aPretestBtn).first().click();
    await waitVisible(page, '[data-testid="live-pretest-modal"]', 10000);
    const modalBefore = await text(page, '[data-testid="live-pretest-modal"]');
    check('TID09_A_pretest_modal_uses_A_identity',
      (await page.locator('[data-testid="live-pretest-modal"]').getAttribute('data-student-id')) === A.id
      && modalBefore.indexOf(A.display_name) >= 0
      && (await page.locator('.ant-modal-title:visible').first().innerText()).indexOf(A.display_name) >= 0,
      'A pretest modal opened for ' + A.display_name);
    await page.getByTestId('live-pretest-note').fill('A 不应提交：弹窗打开时切换学生');
    await shot(page, 'TID-09-A-pretest-modal-open.png');
    await clickProfile(page, B.display_name);
    await waitUntil(async function () { return (await count(page, '[data-testid="live-pretest-modal"]')) === 0; }, 'pretest modal removed after switch', 6000);
    await waitProfileReady(page, B);
    const afterSwitchText = await visibleDrawerText(page);
    check('TID09_switch_while_pretest_open_closes_modal_and_hides_A',
      afterSwitchText.indexOf(A.display_name) < 0
      && afterSwitchText.indexOf(B.display_name) >= 0
      && (await count(page, '[data-testid="student-profile-drawer"][data-student-id="' + B.id + '"]')) === 1
      && (await count(page, '[data-testid="live-pretest-modal"]')) === 0
      && writeLog.length === 0,
      'no A write; modal removed; writeLog=' + writeLog.length);
    await sleep(300);
    await shot(page, 'TID-10-switched-B-ready-after-pretest-modal.png');

    // ================= 6) 弹窗打开时切学生：A 答卷+改判弹窗打开 → 切 B =================
    await closeProfile(page);
    await clickProfile(page, A.display_name);
    await waitProfileReady(page, A);
    await page.getByTestId('profile-open-attempts').click();
    await waitVisible(page, '[data-testid="student-attempts-drawer"]', 10000);
    await waitVisible(page, '[data-testid="attempt-row"]', 15000);
    const rowsA = await page.locator('[data-testid="attempt-row"]').evaluateAll(function (els) {
      return els.map(function (e) { return { id: e.getAttribute('data-attempt-id'), sid: e.getAttribute('data-student-id') }; });
    });
    check('TID11_A_attempts_rows_are_A_only',
      rowsA.length > 0 && rowsA.every(function (r) { return r.sid === A.id && aAttemptIds.indexOf(r.id) >= 0; })
      && (await text(page, '[data-testid="attempts-student-name"]')).indexOf(A.display_name) >= 0,
      'rows=' + rowsA.length + ' first=' + (rowsA[0] || {}).id);
    await page.locator('[data-testid="attempt-regrade-btn"]').first().click();
    await waitVisible(page, '[data-testid="attempt-regrade-modal"]', 10000);
    const regradeBefore = page.locator('[data-testid="attempt-regrade-modal"]');
    const rgAid = await regradeBefore.getAttribute('data-attempt-id');
    check('TID11_A_regrade_modal_uses_A_attempt',
      (await regradeBefore.getAttribute('data-student-id')) === A.id && aAttemptIds.indexOf(rgAid) >= 0,
      'regrade attempt=' + rgAid);
    await shot(page, 'TID-11-A-regrade-modal-open.png');
    await clickProfile(page, B.display_name);
    await waitUntil(async function () {
      return (await count(page, '[data-testid="student-attempts-drawer"]')) === 0
        && (await count(page, '[data-testid="attempt-regrade-modal"]')) === 0;
    }, 'attempts + regrade modal closed after switch', 8000);
    await waitProfileReady(page, B);
    check('TID12_switch_with_attempts_open_closes_old_attempts_no_write',
      (await count(page, '[data-testid="attempt-row"]')) === 0
      && (await count(page, '[data-testid="attempt-regrade-modal"]')) === 0
      && writeLog.length === 0
      && (await visibleDrawerText(page)).indexOf(A.display_name) < 0,
      'old attempts/regrade gone; writeLog=' + writeLog.length);
    await sleep(300);
    await shot(page, 'TID-12-B-ready-after-attempts-switch.png');

    // ================= 6b) B 的 attempts 错误/身份不匹配/重试 + 行归属 =================
    await page.route(bAttemptsGlob, async function (route) {
      await route.fulfill({
        status: 403, contentType: 'application/json',
        body: JSON.stringify({ success: false, data: null, message: '隔离验收：无权查看该学生作答明细（403）' }),
      });
    });
    await page.getByTestId('profile-open-attempts').click();
    await waitVisible(page, '[data-testid="attempts-error"]', 10000);
    check('TID13_attempts_403_error_no_rows_no_write',
      (await page.locator('[data-testid="attempts-error"]').getAttribute('data-error-kind')) === 'forbidden'
      && (await count(page, '[data-testid="attempt-row"]')) === 0
      && (await count(page, '[data-testid="attempt-regrade-btn"]')) === 0
      && (await text(page, '[data-testid="attempts-student-name"]')).indexOf(B.display_name) >= 0
      && writeLog.length === 0,
      'attempts error for B; rows=0');
    await shot(page, 'TID-13-attempts-403.png');
    await page.unroute(bAttemptsGlob);
    await page.getByTestId('attempts-retry').click();
    await waitVisible(page, '[data-testid="attempt-row"]', 15000);
    const rowsB = await page.locator('[data-testid="attempt-row"]').evaluateAll(function (els) {
      return els.map(function (e) { return { id: e.getAttribute('data-attempt-id'), sid: e.getAttribute('data-student-id') }; });
    });
    check('TID14_attempts_retry_rows_are_B_only',
      rowsB.length > 0 && rowsB.every(function (r) { return r.sid === B.id && bAttemptIds.indexOf(r.id) >= 0; })
      && rowsB.every(function (r) { return aAttemptIds.indexOf(r.id) < 0; }),
      'B rows=' + rowsB.length);

    // attempts 身份不匹配：把 B attempts 响应的 student.user_id 篡改为 A
    const bAttemptsMutated = '**/api/teacher/students/' + B.id + '/attempts*';
    await page.route(bAttemptsMutated, async function (route) {
      const resp = await route.fetch();
      const json = await resp.json();
      if (json && json.data && json.data.student) json.data.student.user_id = A.id;
      await route.fulfill({ response: resp, json: json });
    });
    await page.getByTestId('attempts-refresh').click();
    await waitVisible(page, '[data-testid="attempts-error"]', 10000);
    check('TID15_attempts_identity_mismatch_rejected_no_rows',
      (await page.locator('[data-testid="attempts-error"]').getAttribute('data-error-kind')) === 'mismatch'
      && (await count(page, '[data-testid="attempt-row"]')) === 0
      && (await count(page, '[data-testid="attempt-regrade-btn"]')) === 0,
      'attempts mismatch refused; rows=0');
    await page.unroute(bAttemptsMutated);
    await page.getByTestId('attempts-retry').click();
    await waitVisible(page, '[data-testid="attempt-row"]', 15000);
    check('TID15b_attempts_recovers_after_mismatch_retry',
      (await count(page, '[data-testid="attempts-error"]')) === 0
      && (await page.locator('[data-testid="attempt-row"]').first().getAttribute('data-student-id')) === B.id,
      'attempts retry OK for B');
    await closeAttempts(page);
    await closeProfile(page);

    // ================= 7) 身份不匹配（档案响应）：
    //  student / class / assignment / range 任一不符都拒绝展示、禁用操作、可重试恢复 =================
    await clickProfile(page, A.display_name);
    await waitProfileReady(page, A);
    await closeProfile(page);

    const mutateProfileRoute = async function (mutator) {
      await page.route(bProfileGlob, async function (route) {
        const resp = await route.fetch();
        const json = await resp.json();
        if (json && json.data) mutator(json.data);
        await route.fulfill({ response: resp, json: json });
      });
    };
    const assertMismatchState = async function (label) {
      await waitVisible(page, '[data-testid="profile-identity-mismatch"]', 15000);
      const mText = await text(page, '[data-testid="profile-identity-mismatch"]');
      const mDrawer = await visibleDrawerText(page);
      check(label, (await page.locator('[data-testid="profile-identity-mismatch"]').getAttribute('data-error-kind')) === 'mismatch'
        && (await count(page, '[data-testid="student-profile-drawer"]')) === 0
        && mDrawer.indexOf(A.display_name) < 0 && mDrawer.indexOf('合并得分率') < 0
        && (await assertOpsDisabled(page))
        && (await isVisible(page, '[data-testid="profile-retry"]')),
        mText.replace(/\n/g, ' | ').slice(0, 170));
      await forceClickDisabled(page, 'profile-open-pretest');
      await forceClickDisabled(page, 'profile-open-attempts');
      check(label + '_no_write', writeLog.length === 0
        && (await count(page, '[data-testid="live-pretest-modal"]')) === 0
        && (await count(page, '[data-testid="student-attempts-drawer"]')) === 0, 'writeLog=' + writeLog.length);
    };
    const recoverB = async function () {
      await page.unroute(bProfileGlob);
      await page.getByTestId('profile-retry').click();
      await waitProfileReady(page, B);
      return (await count(page, '[data-testid="profile-identity-mismatch"]')) === 0;
    };

    await mutateProfileRoute(function (data) { data.student.user_id = A.id; data.student.display_name = A.display_name; });
    await clickProfile(page, B.display_name);
    await assertMismatchState('TID16_profile_student_identity_mismatch_rejected');
    await shot(page, 'TID-16-profile-identity-mismatch.png');
    check('TID16b_profile_mismatch_retry_recovers', await recoverB(), 'B recovered after student mismatch');

    await mutateProfileRoute(function (data) { data.class.id = 'class_WRONG_ID'; });
    await page.getByTestId('profile-refresh').click();
    await assertMismatchState('TID17_profile_class_mismatch_rejected');
    check('TID17b_profile_class_mismatch_retry_recovers', await recoverB(), 'B recovered after class mismatch');

    await mutateProfileRoute(function (data) { data.assignment_id = 'asg_WRONG_ID'; });
    await page.getByTestId('profile-refresh').click();
    await assertMismatchState('TID18_profile_assignment_mismatch_rejected');
    check('TID18b_profile_assignment_mismatch_retry_recovers', await recoverB(), 'B recovered after assignment mismatch');

    await mutateProfileRoute(function (data) { data.range.start = '2000-01-01'; });
    await page.getByTestId('profile-refresh').click();
    await assertMismatchState('TID19_profile_range_mismatch_rejected');
    check('TID19b_profile_range_mismatch_retry_recovers', await recoverB(), 'B recovered after range mismatch');

    // ================= 8) B 正常补测：弹窗姓名/POST 字段/落库都属于 B；A 旧记录不变 =================
    check('TID20_no_writes_before_valid_B_pretest', writeLog.length === 0, 'writeLog=' + writeLog.length);
    const prA1 = await getData(pretestsPath(A.id), teacherToken, 'pretests A before valid write');
    const prB1 = await getData(pretestsPath(B.id), teacherToken, 'pretests B before valid write');
    check('TID20_A_records_unchanged_through_all_error_phases',
      JSON.stringify(prA1.records) === JSON.stringify(prA0.records) && prA1.records.length === prCountA0,
      'A records=' + prA1.records.length);

    await page.locator('[data-testid="profile-kp-pretest-' + bKp.knowledge_point_id + '"]').first().click();
    await waitVisible(page, '[data-testid="live-pretest-modal"]', 10000);
    const bModal = page.locator('[data-testid="live-pretest-modal"]');
    const bModalTitle = await page.locator('.ant-modal-title:visible').first().innerText();
    const bModalStudent = await text(page, '[data-testid="live-pretest-student"]');
    check('TID21_B_pretest_modal_identity_is_B_and_current_kp',
      (await bModal.getAttribute('data-student-id')) === B.id
      && (await bModal.getAttribute('data-student-name')) === B.display_name
      && (await bModal.getAttribute('data-class-id')) === classId
      && (await bModal.getAttribute('data-assignment-id')) === assignmentId
      && (await bModal.getAttribute('data-kp-id')) === bKp.knowledge_point_id
      && bModalTitle.indexOf(B.display_name) >= 0 && bModalTitle.indexOf(A.display_name) < 0
      && bModalStudent.indexOf(B.display_name) >= 0 && bModalStudent.indexOf(A.display_name) < 0,
      'title=' + bModalTitle + '; kp=' + bKp.knowledge_point);
    const noteB = 'P0-1 正常归属：周小乙补测校验';
    await page.getByTestId('live-pretest-note').fill(noteB);
    await page.getByTestId('live-pretest-final').fill('x');
    await shot(page, 'TID-17-B-pretest-modal.png');
    await page.getByTestId('live-pretest-save').click();
    await waitUntil(async function () { return (await count(page, '[data-testid="live-pretest-modal"]')) === 0; }, 'B pretest modal closed', 10000);
    await waitUntil(async function () {
      return (await page.getByTestId('profile-practice-count').getAttribute('data-count').catch(function () { return null; })) === String(pcB0 + 1);
    }, 'B profile practice count +1', 20000);
    await waitUntil(async function () { return (await count(page, '[data-testid="profile-loading"]')) === 0 && (await count(page, '[data-testid="student-profile-drawer"]')) === 1; }, 'B profile ready after pretest save', 15000);
    const pretestWrites = writeLog.filter(function (w) { return w.kind === 'pretest'; });
    const pw = pretestWrites[0] || {};
    const pwBody = pw.body || {};
    check('TID22_B_pretest_POST_fields_are_B_current_scope',
      pretestWrites.length === 1
      && pw.url.indexOf('/api/teacher/classes/' + classId + '/live-pretests') >= 0
      && pwBody.student_id === B.id
      && pwBody.assignment_id === assignmentId
      && pwBody.knowledge_point_id === bKp.knowledge_point_id
      && pwBody.knowledge_point_name === bKp.knowledge_point
      && String(pwBody.follow_up || '').indexOf(noteB) >= 0
      && pwBody.student_id !== A.id,
      JSON.stringify({ url: (pw.url || '').replace(BASE, ''), student_id: pwBody.student_id, assignment_id: pwBody.assignment_id, knowledge_point_id: pwBody.knowledge_point_id, knowledge_point_name: pwBody.knowledge_point_name, follow_up: pwBody.follow_up }));
    const prA2 = await getData(pretestsPath(A.id), teacherToken, 'pretests A after B pretest');
    const prB2 = await getData(pretestsPath(B.id), teacherToken, 'pretests B after B pretest');
    const newRec = (prB2.records || []).find(function (r) { return String(r.follow_up || '').indexOf(noteB) >= 0; });
    check('TID22b_B_pretest_record_persisted_to_B_and_A_unchanged',
      Boolean(newRec) && newRec.student_id === B.id && newRec.class_id === classId
      && newRec.assignment_id === assignmentId && newRec.knowledge_point_id === bKp.knowledge_point_id
      && prB2.records.length === prCountB0 + 1
      && JSON.stringify(prA2.records) === JSON.stringify(prA0.records) && prA2.records.length === prCountA0,
      'B records=' + prB2.records.length + ' (was ' + prCountB0 + '); A=' + prA2.records.length);
    const pA1 = await getData(profilePath(A.id), teacherToken, 'profile A after B pretest');
    check('TID22c_A_profile_stats_unchanged',
      pA1.summary.practice_count === pcA0
      && JSON.stringify(pA1.practice_records) === JSON.stringify(pA0.practice_records)
      && JSON.stringify(pA1.knowledge_points) === JSON.stringify(pA0.knowledge_points),
      'A practiceCount=' + pA1.summary.practice_count);
    check('TID22d_B_ui_still_shows_B_after_pretest',
      (await visibleDrawerText(page)).indexOf(B.display_name) >= 0
      && (await visibleDrawerText(page)).indexOf(A.display_name) < 0, 'still B ready');
    await shot(page, 'TID-18-B-pretest-saved.png');

    // ================= 9) B 正常改判：只作用于 B 的 attempt；A attempts 不变 =================
    await page.getByTestId('profile-open-attempts').click();
    await waitVisible(page, '[data-testid="attempt-row"]', 15000);
    const bWrong = attB0.attempts.find(function (a) { return a.effective_is_correct === false; }) || attB0.attempts[0];
    const bTargetId = bWrong.attempt_id;
    const regradeBtnSel = '[data-testid="attempt-row"][data-attempt-id="' + bTargetId + '"] [data-testid="attempt-regrade-btn"]';
    await page.locator(regradeBtnSel).first().click();
    await waitVisible(page, '[data-testid="attempt-regrade-modal"]', 10000);
    const rgModal = page.locator('[data-testid="attempt-regrade-modal"]');
    check('TID23_B_regrade_modal_targets_B_attempt',
      (await rgModal.getAttribute('data-student-id')) === B.id
      && (await rgModal.getAttribute('data-attempt-id')) === bTargetId
      && bAttemptIds.indexOf(bTargetId) >= 0 && aAttemptIds.indexOf(bTargetId) < 0,
      'B attempt=' + bTargetId + ' effective=' + bWrong.effective_is_correct);
    const reasonB = 'P0-1 正常归属：周小乙改判校验';
    await page.locator('[data-testid="attempt-regrade-modal"] textarea').fill(reasonB);
    await shot(page, 'TID-19-B-regrade-modal.png');
    await page.getByRole('button', { name: '确认改判', exact: true }).click();
    await waitUntil(async function () { return (await count(page, '[data-testid="attempt-regrade-modal"]')) === 0; }, 'B regrade modal closed', 10000);
    await waitUntil(async function () { return (await count(page, '[data-testid="attempt-row"]')) > 0 && (await count(page, '[data-testid="attempts-loading"]')) === 0; }, 'B attempts reloaded after regrade', 15000);
    const rw = (writeLog.filter(function (w) { return w.kind === 'regrade'; }))[0] || {};
    check('TID24_B_regrade_POST_targets_B_attempt',
      writeLog.filter(function (w) { return w.kind === 'regrade'; }).length === 1
      && rw.url.indexOf('/api/teacher/attempts/' + bTargetId + '/regrade') >= 0
      && rw.body && rw.body.reason === reasonB
      && rw.body.is_correct === true,
      JSON.stringify({ url: (rw.url || '').replace(BASE, ''), is_correct: rw.body && rw.body.is_correct, reason: rw.body && rw.body.reason }));
    const attA1 = await getData(attemptsPath(A.id), teacherToken, 'attempts A after B regrade');
    const attB1 = await getData(attemptsPath(B.id), teacherToken, 'attempts B after B regrade');
    const bAfterTarget = attB1.attempts.find(function (a) { return a.attempt_id === bTargetId; });
    check('TID24b_B_regrade_landed_on_B_attempt_and_A_attempts_unchanged',
      Boolean(bAfterTarget) && Boolean(bAfterTarget.teacher) && bAfterTarget.teacher.is_correct === true
      && String(bAfterTarget.teacher.reason || '').indexOf(reasonB) >= 0
      && JSON.stringify(attA1.attempts) === JSON.stringify(attA0.attempts)
      && attA1.attempts.length === attA0.attempts.length,
      'B teacher=' + JSON.stringify(bAfterTarget && bAfterTarget.teacher ? { is_correct: bAfterTarget.teacher.is_correct, reason: String(bAfterTarget.teacher.reason || '').slice(0, 30) } : null) + '; A attempts unchanged=' + attA1.attempts.length);
    const pA2 = await getData(profilePath(A.id), teacherToken, 'profile A after B regrade');
    check('TID24c_A_profile_unchanged_after_B_regrade',
      pA2.summary.practice_count === pcA0 && JSON.stringify(pA2.knowledge_points) === JSON.stringify(pA0.knowledge_points),
      'A practiceCount=' + pA2.summary.practice_count);
    await shot(page, 'TID-20-B-regrade-done.png');
    // 关闭 attempts（改判 modal 已关；若仍在则先 Escape）与 profile
    await page.keyboard.press('Escape');
    await sleep(200);
    await closeAttempts(page);
    await closeProfile(page);

    // ================= 10) 汇总：错位写请求 = 0；成功写全部归属 B =================
    const badPretest = writeLog.filter(function (w) { return w.kind === 'pretest' && (!w.body || w.body.student_id !== B.id); });
    const badRegrade = writeLog.filter(function (w) { return w.kind === 'regrade' && !new RegExp('/teacher/attempts/([^/]+)/regrade').exec(w.url); });
    const regradeWrongTarget = writeLog.filter(function (w) {
      if (w.kind !== 'regrade') return false;
      const m = /\/teacher\/attempts\/([^/]+)\/regrade/.exec(w.url);
      return !m || bAttemptIds.indexOf(decodeURIComponent(m[1])) < 0;
    });
    check('TID25_zero_misattributed_write_requests',
      badPretest.length === 0 && badRegrade.length === 0 && regradeWrongTarget.length === 0
      && writeLog.length === 2,
      'total writes=' + writeLog.length + ' pretest=' + (writeLog.filter(function (w) { return w.kind === 'pretest'; }).length) + ' regrade=' + (writeLog.filter(function (w) { return w.kind === 'regrade'; }).length));
    check('TID25b_no_page_errors', pageErrors.length === 0, pageErrors.length ? pageErrors.join(' | ').slice(0, 300) : '0 pageerror');

    // 最终 A 档案总览：不因 B 的补测/改判而改变
    const pAFinal = await getData(profilePath(A.id), teacherToken, 'profile A final');
    const prAFinal = await getData(pretestsPath(A.id), teacherToken, 'pretests A final');
    check('TID26_A_record_and_stats_unchanged_final',
      pAFinal.summary.practice_count === pcA0
      && JSON.stringify(pAFinal.practice_records) === JSON.stringify(pA0.practice_records)
      && JSON.stringify(prAFinal.records) === JSON.stringify(prA0.records),
      'A pretests=' + prAFinal.records.length + ' practiceCount=' + pAFinal.summary.practice_count);
  } catch (e) {
    check('FATAL_UNCAUGHT', false, String(e && e.stack ? e.stack : e).slice(0, 600));
  } finally {
    try { if (browser) await browser.close(); } catch (e) { /* ignore */ }
  }

  const failed = results.filter(function (r) { return r.status === 'FAIL'; });
  const summary = {
    at: new Date().toISOString(), base: BASE, run_dir: RUN_ABS, manifest: MANIFEST,
    total: results.length, pass: results.length - failed.length, fail: failed.length,
    results: results, write_log: writeLog.map(function (w) {
      return { kind: w.kind, url: w.url.replace(BASE, ''), body: w.body ? {
        student_id: w.body.student_id, assignment_id: w.body.assignment_id,
        knowledge_point_id: w.body.knowledge_point_id, knowledge_point_name: w.body.knowledge_point_name,
        judge_kind: w.body.judge_kind, follow_up: w.body.follow_up, is_correct: w.body.is_correct, reason: w.body.reason,
      } : null };
    }),
  };
  try { fs.writeFileSync(REPORT_PATH, JSON.stringify(summary, null, 2), 'utf8'); } catch (e) { console.error('write report failed', e); }
  console.log('TEACHER IDENTITY SUMMARY: ' + summary.pass + ' PASS / ' + summary.fail + ' FAIL / ' + summary.total + ' total');
  console.log('REPORT: ' + REPORT_PATH);
  console.log('SHOTS: ' + SHOT_DIR);
  if (failed.length > 0) process.exitCode = 1;
})();
