/* eslint-disable no-console */
/**
 * 阶段一韧性/异常状态补充验收（Playwright + 系统 Edge，只读隔离种子，不调用真实模型）。
 * 覆盖：学情接口失败、个人图谱失败回退公共概念图、图谱双失败、失效节点定位、旧响应竞态、大图隐藏目标自动展开与树图保持。
 *
 * 运行前提：run_profile_graph_e2e.ps1 已 seed 的隔离数据；8013 上运行同一隔离后端的 uvicorn。
 * 环境变量：E2E_BASE_URL（默认 http://127.0.0.1:8013）
 *           E2E_RUN_DIR（必填；run-<ts>-<6hex>，从 LATEST.json 或 runner 获得）
 *           E2E_SEED_MANIFEST（默认 <run>\manifest\e2e_seed_manifest.json）
 *           E2E_SHOT_DIR（默认 <run>\shots\resilience，仍必须在该 run 内）
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const { resolveRunPaths } = require('./_e2e_run_path.cjs');
const RUN = resolveRunPaths(); // P0-2：必须 E2E_RUN_DIR；输出只能落在同一 run 内
const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8013';
const SHOT_DIR = process.env.E2E_SHOT_DIR ? RUN.shotsDir : path.join(RUN.runDir, 'shots', 'resilience');
const MANIFEST = RUN.manifestPath;
fs.mkdirSync(SHOT_DIR, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const results = [];
function check(name, cond, detail = '') {
  const status = cond ? 'PASS' : 'FAIL';
  results.push({ name, status, detail });
  console.log('[' + status + '] ' + name + (detail ? ' — ' + String(detail).slice(0, 500) : ''));
}
async function api(urlPath, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['X-User-Token'] = token;
  const res = await fetch(BASE + urlPath, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}
async function login(user) {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: user.username, password: user.password } });
  return r.json?.data?.token || null;
}
async function newCtx(browser, token, viewport = { width: 1440, height: 1000 }) {
  const ctx = await browser.newContext({ viewport, locale: 'zh-CN' });
  await ctx.addInitScript(({ token }) => {
    try { localStorage.setItem('edu_user_token', token); } catch { /* ignore */ }
  }, { token });
  return ctx;
}
async function shot(page, name) {
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file, fullPage: true });
  return file;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
async function waitText(page, selector, timeout = 15000) {
  const loc = page.locator(selector).first();
  await loc.waitFor({ state: 'visible', timeout });
  return (await loc.innerText()).trim();
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const pageErrors = [];
  const subject = manifest.course.subject_id;
  const bracket = manifest.knowledge_points['去括号'];
  const budget = '?subject=' + encodeURIComponent(subject) + '&days=30';
  const tokenA = await login(manifest.users.student_a);
  const tokenT = await login(manifest.users.teacher);
  check('R00_api_logins', Boolean(tokenA && tokenT), 'student A + teacher');

  let ctx = null;
  try {
    // ---------- R1 学情接口失败：明确错误状态，不伪装无证据；恢复后正常 ----------
    ctx = await newCtx(browser, tokenA);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push('R1: ' + String(e).slice(0, 300)));
    await ctx.route('**/api/student/feedback**', async (route) => {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ success: false, data: null, message: '模拟学情服务不可用' }) });
    });
    await page.goto(BASE + '/me' + budget, { waitUntil: 'domcontentloaded' });
    const errText = await waitText(page, '[data-testid="profile-feedback-error"]', 20000);
    check('R01_feedback_failure_shows_explicit_error', /失败|不可用/.test(errText), errText.slice(0, 100));
    const bodyErr = await page.locator('body').innerText();
    check('R02_feedback_failure_not_misreported_as_unassessed', !bodyErr.includes('还没有作答记录') && !bodyErr.includes('尚未评估全部'), '未伪装成无证据/空数据');
    await shot(page, 'R-01-feedback-error.png');
    await ctx.unroute('**/api/student/feedback**');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid="profile-priority-card"]').waitFor({ state: 'visible', timeout: 20000 });
    await page.locator('[data-testid="profile-priority-kp"]').waitFor({ state: 'visible', timeout: 20000 });
    check('R03_feedback_recovers_after_retry_reload', (await page.locator('[data-testid="profile-feedback-error"]').count()) === 0 && (await page.locator('[data-testid="profile-priority-kp"]').innerText()).includes('整式化简'), '恢复后主卡/优先目标正常');
    await ctx.close(); ctx = null;

    // ---------- R2 个人热力失败 → 公共概念图回退并明示；双失败 → 明确错误 ----------
    ctx = await newCtx(browser, tokenA);
    const page2 = await ctx.newPage();
    page2.on('pageerror', (e) => pageErrors.push('R2: ' + String(e).slice(0, 300)));
    await ctx.route('**/api/student/knowledge-graph**', async (route) => {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ success: false, data: null, detail: '模拟个人图谱服务不可用' }) });
    });
    const graphUrl = '/me' + budget + '&tab=graph&node=' + encodeURIComponent(bracket.graph_node_id) + '&kp=' + encodeURIComponent(bracket.knowledge_point_id);
    await page2.goto(BASE + graphUrl, { waitUntil: 'domcontentloaded' });
    const notice = await waitText(page2, '[data-testid="graph-fallback-notice"]', 20000);
    check('R04_personal_overlay_failure_falls_back_to_public_graph', /课程概念图/.test(notice) && /个人掌握/.test(notice) && (await page2.locator('[data-testid="graph-empty"]').count()) === 0, notice.replace(/\n/g, ' ').slice(0, 120));
    check('R05_fallback_does_not_claim_personal_state', (await page2.locator('[data-testid="graph-load-error"]').count()) === 0, '无 graph-load-error');
    await shot(page2, 'R-02-graph-fallback-public.png');

    await ctx.route(/\/api\/knowledge\/[^/]+\/graph(\?.*)?$/, async (route) => {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ success: false, data: null, message: '模拟公共图谱服务不可用' }) });
    });
    await page2.reload({ waitUntil: 'domcontentloaded' });
    const gErr = await waitText(page2, '[data-testid="graph-load-error"]', 20000);
    check('R06_both_graph_services_failure_shows_error', /图谱.*失败|无法读取/.test(gErr), gErr.replace(/\n/g, ' ').slice(0, 100));
    await shot(page2, 'R-03-graph-load-error.png');
    await ctx.close(); ctx = null;

    // ---------- R3 失效节点（图谱已更新）：不能永远“正在定位…” ----------
    ctx = await newCtx(browser, tokenA);
    const page3 = await ctx.newPage();
    page3.on('pageerror', (e) => pageErrors.push('R3: ' + String(e).slice(0, 300)));
    const staleUrl = '/me' + budget + '&tab=graph&node=gn_removed_by_rebuild&kp=' + encodeURIComponent(bracket.knowledge_point_id);
    await page3.goto(BASE + staleUrl, { waitUntil: 'domcontentloaded' });
    await page3.locator('[data-testid="profile-graph-node-select"] option').nth(1).waitFor({ state: 'attached', timeout: 20000 });
    await sleep(500);
    const missing = await page3.locator('[data-testid="graph-node-missing"]').count();
    const selText = await page3.locator('[data-testid="graph-selected-node"]').first().innerText();
    check('R07_stale_node_id_shows_explicit_missing_state', missing > 0 && !selText.includes('正在定位所选节点'), 'missing=' + missing + ' selected=' + selText.replace(/\n/g, ' ').slice(0, 100));
    await shot(page3, 'R-04-stale-node-state.png');
    if (missing > 0) {
      const clearBtn = page3.locator('[data-testid="graph-node-clear-stale"]').first();
      if (await clearBtn.count()) {
        await clearBtn.click();
        await sleep(300);
        const u = new URL(page3.url());
        check('R08_stale_node_can_clear_and_evidence_remains', !u.searchParams.get('node') && (await page3.locator('[data-testid="profile-evidence-panel"]').count()) > 0, 'node cleared while kp retained');
      }
    }
    await ctx.close(); ctx = null;

    // ---------- R4 旧请求晚返回不能覆盖新周期 ----------
    ctx = await newCtx(browser, tokenA);
    const page4 = await ctx.newPage();
    page4.on('pageerror', (e) => pageErrors.push('R4: ' + String(e).slice(0, 300)));
    let delayed = false;
    await ctx.route('**/api/student/feedback**', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('days') === '7' && !delayed) {
        delayed = true;
        const response = await route.fetch();
        const body = await response.json();
        if (body && body.data) {
          body.data.headline = '__STALE_DAY7_RESPONSE__';
          body.data.priority_target = Object.assign({}, body.data.priority_target || {}, { knowledge_point: '__STALE_DAY7_RESPONSE__' });
          if (Array.isArray(body.data.knowledge_points) && body.data.knowledge_points.length) {
            body.data.knowledge_points[0] = Object.assign({}, body.data.knowledge_points[0], { knowledge_point: '__STALE_DAY7_RESPONSE__' });
          }
        }
        await sleep(1500);
        await route.fulfill({ status: response.status(), contentType: 'application/json', body: JSON.stringify(body) });
        return;
      }
      await route.continue();
    });
    await page4.goto(BASE + '/me' + budget, { waitUntil: 'domcontentloaded' });
    await page4.locator('[data-testid="profile-priority-kp"]').waitFor({ state: 'visible', timeout: 20000 });
    await page4.getByText('7天', { exact: true }).click();
    await sleep(120);
    await page4.getByText('90天', { exact: true }).click();
    await sleep(2400);
    const body4 = await page4.locator('body').innerText();
    const pk4 = await page4.locator('[data-testid="profile-priority-kp"]').innerText();
    check('R09_late_old_response_does_not_overwrite_newer_days', !body4.includes('__STALE_DAY7_RESPONSE__') && pk4.includes('整式化简'), 'priority=' + pk4.slice(0, 40) + ' delayed=' + delayed);
    await shot(page4, 'R-05-race-latest-wins.png');
    await ctx.close(); ctx = null;

    // ---------- R5 大图隐藏目标：自动展开局部邻域、切换树图保留选择 ----------
    const cr = await api('/api/teacher/courses', { method: 'POST', token: tokenT, body: { title: '阶段一大图折叠 E2E_' + Date.now() } });
    const course = cr.json?.data || {};
    check('R10_large_graph_course_created', cr.status === 200 && Boolean(course.id && course.subject_id), 'subject=' + course.subject_id);
    const cl = await api('/api/teacher/courses/' + encodeURIComponent(course.id) + '/classes', { method: 'POST', token: tokenT, body: { name: '大图折叠班' } });
    const klass = cl.json?.data || {};
    const join = await api('/api/student/courses/join', { method: 'POST', token: tokenA, body: { code: klass.join_code } });
    check('R11_large_graph_student_joined', join.status === 200, 'status=' + join.status);
    const largeSubject = course.subject_id;
    const nodes = [{ id: 'hub_main', label: '核心枢纽', type: '概念', weight: 20 }];
    const edges = [];
    for (let i = 1; i <= 23; i += 1) {
      nodes.push({ id: 'leaf_' + i, label: '外围概念' + i, type: '概念', weight: 1 });
      edges.push({ source: 'hub_main', target: 'leaf_' + i, relation: '相关', weight: 1 });
    }
    nodes.push({ id: 'deep_start', label: '深层入口', type: '概念', weight: 1 });
    nodes.push({ id: 'deep_target', label: '隐藏深层目标', type: '概念', weight: 2 });
    edges.push({ source: 'deep_start', target: 'deep_target', relation: '推导', weight: 2 });
    const graphDir = path.dirname(manifest.graph_file);
    const largeGraphPath = path.join(graphDir, largeSubject + '.json');
    fs.writeFileSync(largeGraphPath, JSON.stringify({ subject_id: largeSubject, nodes, edges, stats: { node_count: nodes.length, edge_count: edges.length } }, null, 2), 'utf8');

    ctx = await newCtx(browser, tokenA);
    const page5 = await ctx.newPage();
    page5.on('pageerror', (e) => pageErrors.push('R5: ' + String(e).slice(0, 300)));
    const largeUrl = '/me?subject=' + encodeURIComponent(largeSubject) + '&days=30&tab=graph&node=deep_target';
    await page5.goto(BASE + largeUrl, { waitUntil: 'domcontentloaded' });
    await page5.locator('[data-testid="graph-selected-node"][data-node-id="deep_target"]').waitFor({ state: 'visible', timeout: 25000 });
    await sleep(700);
    const selLarge = await page5.locator('[data-testid="graph-selected-node"]').first().innerText();
    const graphCardText = await page5.locator('[data-testid="profile-graph-view"]').innerText();
    const totalNodeCount = nodes.length;
    check('R12_large_graph_hidden_target_auto_expanded_and_selected',
      selLarge.includes('隐藏深层目标')
      && new RegExp('聚焦\\s*\\d+\\s*\\/\\s*共\\s*' + totalNodeCount + '\\s*节点').test(graphCardText)
      && graphCardText.includes('展开全部'),
      'selected=' + selLarge.replace(/\n/g, ' ').slice(0, 80) + ' total=' + totalNodeCount);
    await shot(page5, 'R-06-large-graph-target.png');
    await page5.getByText('层级树', { exact: true }).click();
    await sleep(900);
    const selTree = await page5.locator('[data-testid="graph-selected-node"]').first().getAttribute('data-node-id');
    check('R13_tree_view_keeps_selected_target', selTree === 'deep_target', 'selected=' + selTree);
    await shot(page5, 'R-07-large-graph-tree-target.png');
    await ctx.close(); ctx = null;

    check('R14_no_unhandled_page_errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
    const failed = results.filter((r) => r.status !== 'PASS').length;
    console.log('\nRESILIENCE SUMMARY: ' + (results.length - failed) + ' PASS / ' + failed + ' FAIL / ' + results.length + ' total');
    fs.writeFileSync(path.join(SHOT_DIR, 'resilience-report.json'), JSON.stringify({ base_url: BASE, summary: { total: results.length, pass: results.length - failed, fail: failed }, results, pageErrors }, null, 2), 'utf8');
    process.exitCode = failed > 0 ? 1 : 0;
  } catch (e) {
    console.error('RESILIENCE FATAL:', e);
    process.exitCode = 1;
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    await browser.close();
  }
})();
