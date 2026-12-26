/* eslint-disable no-console */
/**
 * 阶段一返工 · 学生端专用反例 E2E（task-10）
 * P1-2b URL node/kp 矛盾纠正 + StudentLearningPage kpId 权威 / graphNode-node 链路校验；
 * P1-3 针对性练习状态机（loading/error/empty/exhausted/ready/review/invalid_kp/ambiguous_kp）；
 * P1-4 作答回执与返回条（未作答不得说已记录；区分待判分/已判分）；
 * P2 无技术字段、无重复『需优先巩固』、无孤立 0、390px 标题不截、查看证据定位。
 *
 * 运行：先 SeedOnly 新 run，起隔离后端，再设置 E2E_RUN_DIR/E2E_BASE_URL 运行本脚本。
 * 默认报告写 <run>/shots/student-rework-report.json（不覆盖主 E2E 的 e2e-report.json）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));
const { resolveRunPaths } = require('./_e2e_run_path.cjs');

const RUN = resolveRunPaths();
const BASE = (process.env.E2E_BASE_URL || 'http://127.0.0.1:8013').replace(/\/$/, '');
const SHOT_DIR = RUN.shotsDir;
const REPORT_PATH = path.join(SHOT_DIR, 'student-rework-report.json');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(RUN.manifestPath, 'utf8'));
const subjectId = manifest.course.subject_id;
const tokenUser = manifest.users.student_a;
const kpBracket = manifest.knowledge_points['去括号'];
const kpSimplify = manifest.knowledge_points['整式化简'];
const kpTranspose = manifest.knowledge_points['移项'];
const qBracket = manifest.practice_question;
const qBracketHist = manifest.questions.bracket_1;

const results = [];
const screenshots = [];
const pageErrors = [];
const consoleErrors = [];
const tracked = [];
const notes = [];
const startedAt = new Date().toISOString();
let browser = null;
let token = null;

function check(id, cond, detail = '') {
  const ok = Boolean(cond);
  results.push({ id, status: ok ? 'PASS' : 'FAIL', detail: String(detail == null ? '' : detail).slice(0, 1200) });
  console.log('[' + (ok ? 'PASS' : 'FAIL') + '] ' + id + (detail ? ' — ' + String(detail).slice(0, 520) : ''));
  return ok;
}

function attach(page, label) {
  const rec = { label, page, reqs: [] };
  page.on('request', (req) => {
    if (req.url().includes('/api/')) rec.reqs.push({ method: req.method(), url: req.url(), postData: req.postData() || '' });
  });
  page.on('pageerror', (err) => pageErrors.push('[' + label + '] ' + String(err).slice(0, 700)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push('[' + label + '] ' + msg.text().slice(0, 700)); });
  tracked.push(rec);
  return rec;
}

async function shot(page, name, fullPage = true) {
  await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage });
  if (!screenshots.includes(name)) screenshots.push(name);
}

async function api(urlPath, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['X-User-Token'] = token;
  const res = await fetch(BASE + urlPath, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  return { status: res.status, json, text };
}

async function getData(urlPath, what) {
  const r = await api(urlPath);
  if (r.status !== 200 || !r.json || r.json.success === false) throw new Error((what || urlPath) + ' failed: ' + r.status + ' ' + String(r.text).slice(0, 200));
  return r.json.data;
}

async function newCtx(viewport) {
  const ctx = await browser.newContext({ viewport: viewport || { width: 1440, height: 1000 }, locale: 'zh-CN' });
  await ctx.addInitScript(({ t }) => { try { localStorage.setItem('edu_user_token', t); } catch (e) { /* ignore */ } }, { t: token });
  return ctx;
}

function qreqs(rec, since = 0) {
  return rec.reqs.slice(since).filter((r) => /\/api\/quiz\/questions\?/.test(r.url));
}
function streams(rec, since = 0) { return rec.reqs.slice(since).filter((r) => /\/api\/tutor\/stream/.test(r.url)); }
function posts(rec, since = 0) { return rec.reqs.slice(since).filter((r) => r.method === 'POST' && /\/api\/tutor\/practice\/answer/.test(r.url)); }
function qurl(r) { try { return new URL(r.url); } catch (e) { return null; } }

async function waitState(page, state, timeout = 30000) {
  const loc = page.locator('[data-testid="targeted-practice"][data-state="' + state + '"]').first();
  await loc.waitFor({ state: 'visible', timeout });
  return loc;
}

async function bodyText(page) { return page.evaluate(() => document.body.innerText); }

async function main() {
  const lr = await api('/api/auth/login', { method: 'POST', body: { username: tokenUser.username, password: tokenUser.password } });
  token = lr.json && lr.json.data && lr.json.data.token;
  if (!token) throw new Error('login failed: ' + lr.status);
  browser = await chromium.launch({ channel: 'msedge', headless: true });

  // ==================== A：档案 URL node/kp 矛盾（node 权威 → 纠正并提示） ====================
  const ctxA = await newCtx({ width: 1440, height: 1000 });
  const pageA = await ctxA.newPage();
  const A = attach(pageA, 'profile');
  await pageA.goto(BASE + '/me?subject=' + encodeURIComponent(subjectId) + '&days=30&tab=graph&node=' + encodeURIComponent(kpBracket.graph_node_id) + '&kp=' + encodeURIComponent(kpSimplify.knowledge_point_id), { waitUntil: 'domcontentloaded' });
  await pageA.locator('[data-testid="profile-url-notice"]').waitFor({ state: 'visible', timeout: 30000 });
  await pageA.locator('[data-testid="graph-selected-node"]').waitFor({ state: 'visible', timeout: 20000 });
  await pageA.locator('[data-testid="evidence-kp-name"]').filter({ hasText: '去括号' }).waitFor({ state: 'visible', timeout: 20000 });
  await pageA.locator('[data-testid="evidence-count"]').filter({ hasText: '1' }).waitFor({ state: 'visible', timeout: 20000 });
  const uA = new URL(pageA.url());
  const noticeA = await pageA.locator('[data-testid="profile-url-notice"]').innerText();
  check('R01_profile_url_mismatch_corrected_to_node_kp',
    uA.searchParams.get('node') === kpBracket.graph_node_id && uA.searchParams.get('kp') === kpBracket.knowledge_point_id && uA.searchParams.get('tab') === 'graph',
    'url=' + pageA.url());
  check('R02_profile_url_notice_explains_correction',
    (await pageA.locator('[data-testid="profile-url-notice"]').getAttribute('data-kind')) === 'node-kp-mismatch'
    && noticeA.includes('不一致') && noticeA.includes('已按所选图谱节点纠正') && noticeA.includes('去括号'), noticeA.replace(/\n/g, ' | '));
  const selA = await pageA.locator('[data-testid="graph-selected-node"]').innerText();
  const selAId = await pageA.locator('[data-testid="graph-selected-node"]').getAttribute('data-node-id');
  const evNameA = await pageA.locator('[data-testid="evidence-kp-name"]').innerText();
  const evPanelA = await pageA.locator('[data-testid="learning-evidence-panel"]').innerText();
  check('R03_profile_selected_node_and_evidence_aligned_no_external_chip',
    selAId === kpBracket.graph_node_id && selA.includes('去括号') && evNameA.trim() === '去括号'
    && !evPanelA.includes('外部选中') && !evPanelA.includes(kpSimplify.knowledge_point_id),
    'node=' + selAId + ' ev=' + evNameA.trim() + ' external=' + evPanelA.includes('外部选中'));
  const renameHint = await pageA.locator('[data-testid="graph-selected-node"]').innerText();
  check('R04_profile_no_contained_auto_bind_hint_absent', !renameHint.includes('需优先巩固'), 'no duplicate status badge');
  await shot(pageA, 'R-01-profile-url-mismatch-corrected.png');

  // P2：首屏文案清理与重复标签
  await pageA.goto(BASE + '/me?subject=' + encodeURIComponent(subjectId) + '&days=30', { waitUntil: 'domcontentloaded' });
  await pageA.locator('[data-testid="profile-priority-card"]').waitFor({ state: 'visible', timeout: 30000 });
  await pageA.waitForTimeout(700);
  const cardText = await pageA.locator('[data-testid="profile-priority-card"]').innerText();
  const recentText = await pageA.locator('[data-testid="profile-recent-evidence"]').innerText();
  const ovText = await bodyText(pageA);
  check('R05_profile_recent_text_no_attempts', recentText.includes('最近 2 条真实作答') && !recentText.includes('attempts'), recentText.split('\n').slice(0, 3).join(' | '));
  check('R06_profile_no_duplicate_need_priority_badge', !cardText.includes('需优先巩固') && cardText.includes('优先巩固'), 'card has 优先巩固 only');
  check('R07_profile_no_tech_field_names', !/(attempts|knowledge_points|learning_state|quiz_attempts)/.test(ovText), 'body has no technical field names');
  await shot(pageA, 'R-03-profile-overview-clean-text.png');
  await ctxA.close();

  // ==================== B：390px 图谱标题不截 + 查看证据定位 ====================
  const ctxM = await newCtx({ width: 390, height: 844 });
  const pageM = await ctxM.newPage();
  const M = attach(pageM, 'mobile');
  await pageM.goto(BASE + '/me?subject=' + encodeURIComponent(subjectId) + '&days=30&tab=graph&node=' + encodeURIComponent(kpSimplify.graph_node_id) + '&kp=' + encodeURIComponent(kpSimplify.knowledge_point_id), { waitUntil: 'domcontentloaded' });
  await pageM.locator('[data-testid="graph-selected-node"][data-node-id="' + kpSimplify.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 30000 });
  await pageM.locator('[data-testid="evidence-kp-name"]').filter({ hasText: '整式化简' }).waitFor({ state: 'visible', timeout: 20000 });
  await pageM.locator('[data-testid="evidence-attempts"]').waitFor({ state: 'visible', timeout: 20000 });
  const mobBefore = await pageM.evaluate(() => {
    const title = document.querySelector('.profile-graph-layout .ant-card-head-title');
    const ev = document.querySelector('[data-testid="profile-evidence-panel"]');
    let scroller = ev ? ev.parentElement : null;
    while (scroller) { const cs = getComputedStyle(scroller); if (/(auto|scroll)/.test(cs.overflowY) && scroller.scrollHeight > scroller.clientHeight + 10) break; scroller = scroller.parentElement; }
    return {
      innerW: window.innerWidth, docSW: document.documentElement.scrollWidth,
      titleText: title ? title.innerText : '', titleSW: title ? title.scrollWidth : -1, titleCW: title ? title.clientWidth : -1,
      scrollerClass: scroller ? String(scroller.className || scroller.tagName) : 'window',
      scrollTop: scroller ? scroller.scrollTop : window.scrollY,
      evTop: ev ? Math.round(ev.getBoundingClientRect().top) : -1,
      viewBtn: document.querySelectorAll('[data-testid="profile-view-evidence"]').length,
    };
  });
  check('R08_mobile_no_horizontal_overflow', mobBefore.docSW <= mobBefore.innerW + 1, JSON.stringify(mobBefore));
  check('R09_mobile_graph_title_not_clipped', mobBefore.titleText.includes('知识图谱') && mobBefore.titleSW <= mobBefore.titleCW + 2 && mobBefore.titleCW > 150, 'sw=' + mobBefore.titleSW + ' cw=' + mobBefore.titleCW + ' title=' + mobBefore.titleText.replace(/\n/g, ' | '));
  check('R10_mobile_view_evidence_button_present', mobBefore.viewBtn === 1, 'count=' + mobBefore.viewBtn);
  await pageM.locator('[data-testid="profile-view-evidence"]').first().click();
  await pageM.waitForTimeout(900);
  const mobAfter = await pageM.evaluate(() => {
    const ev = document.querySelector('[data-testid="profile-evidence-panel"]');
    const r = ev ? ev.getBoundingClientRect() : null;
    let scroller = ev ? ev.parentElement : null;
    while (scroller) { const cs = getComputedStyle(scroller); if (/(auto|scroll)/.test(cs.overflowY) && scroller.scrollHeight > scroller.clientHeight + 10) break; scroller = scroller.parentElement; }
    return {
      top: r ? Math.round(r.top) : -1, bottom: r ? Math.round(r.bottom) : -1, h: r ? Math.round(r.height) : 0,
      scrollTop: scroller ? scroller.scrollTop : window.scrollY,
      innerH: window.innerHeight, innerW: window.innerWidth, docSW: document.documentElement.scrollWidth,
    };
  });
  check('R11_mobile_view_evidence_scrolls_to_full_evidence_panel',
    mobAfter.top >= -20 && mobAfter.top <= 180 && mobAfter.h > 600 && mobAfter.bottom > mobAfter.top
    && (mobAfter.scrollTop > mobBefore.scrollTop || mobAfter.top < 200) && mobAfter.docSW <= mobAfter.innerW + 1,
    JSON.stringify({ before: { top: mobBefore.evTop, scrollTop: mobBefore.scrollTop, scroller: mobBefore.scrollerClass }, after: mobAfter }));
  await shot(pageM, 'R-02-mobile-evidence-located.png', false);
  await pageM.locator('[data-testid="profile-graph-view"]').scrollIntoViewIfNeeded().catch(() => {});
  await shot(pageM, 'R-02b-mobile-graph-title-wrapped.png', false);
  await ctxM.close();

  // ==================== C：StudentLearningPage kpId 权威 / 链路校验 / 异常状态 ====================
  const ctxS = await newCtx({ width: 1440, height: 1000 });
  const pageS = await ctxS.newPage();
  const S = attach(pageS, 'student');
  const idsUrl = BASE + '/student?subject=' + encodeURIComponent(subjectId) + '&kp=' + encodeURIComponent('整式化简') + '&node=' + encodeURIComponent(kpBracket.map_node_id) + '&action=adaptive_quiz&graphNode=' + encodeURIComponent(kpBracket.graph_node_id) + '&kpId=' + encodeURIComponent(kpBracket.knowledge_point_id) + '&days=30';
  await pageS.goto(idsUrl, { waitUntil: 'domcontentloaded' });
  const tpReady = await waitState(pageS, 'ready');
  await pageS.locator('[data-testid="tutor-route-notice"]').filter({ hasText: '名称与所选知识点不一致' }).waitFor({ state: 'visible', timeout: 20000 });
  await pageS.waitForTimeout(300);
  const uS = new URL(pageS.url());
  const q1 = qreqs(S);
  const q1urls = q1.map(qurl).filter(Boolean);
  check('R12_student_kpid_authoritative_query_ignores_wrong_name',
    uS.searchParams.get('action') === null
    && q1.length >= 1 && q1urls.every((u) => u.searchParams.get('kp_id') === kpBracket.knowledge_point_id && u.searchParams.get('practice') === '1' && u.searchParams.get('view') === 'answerable' && !u.searchParams.get('knowledge_point')),
    'queries=' + q1.map((r) => r.url.replace(BASE, '')).join(' ; ').slice(0, 600));
  const tpText = await tpReady.innerText();
  check('R13_student_targeted_ready_uses_bracket_question_and_attrs',
    tpText.includes(qBracket.stem) && !tpText.includes('化简 2(x - 3) - (x - 4) 的结果是？')
    && (await tpReady.getAttribute('data-action')) === 'adaptive_quiz' && (await tpReady.getAttribute('data-kp')) === '去括号'
    && (await tpReady.getAttribute('data-kp-id')) === kpBracket.knowledge_point_id && (await tpReady.getAttribute('data-mode')) === 'answerable',
    'data-kp=' + await tpReady.getAttribute('data-kp') + ' data-action=' + await tpReady.getAttribute('data-action'));
  const rnText = await pageS.locator('[data-testid="tutor-route-notice"]').innerText();
  check('R14_student_name_conflict_notice', rnText.includes('名称与所选知识点不一致') && rnText.includes('已按知识点 ID 使用「去括号」'), rnText.replace(/\n/g, ' | '));
  const rbText = await pageS.locator('[data-testid="tutor-return-bar"]').innerText();
  check('R15_return_bar_idle_no_recorded_claim_before_answer',
    (await pageS.locator('[data-testid="tutor-return-bar"]').getAttribute('data-record-status')) === 'idle'
    && rbText.includes('尚未提交本轮作答') && !rbText.includes('已记录'), rbText.replace(/\n/g, ' | '));
  check('R16_no_model_stream_on_targeted_load', streams(S).length === 0, 'streams=' + streams(S).length);
  await shot(pageS, 'R-04-student-kpid-authority-ready.png');

  // 历史单列只读 + 可答题 1
  const hist = pageS.locator('[data-testid="targeted-history"]');
  const histItems = pageS.locator('[data-testid="targeted-history-item"]');
  const histText = await hist.innerText();
  check('R17_history_is_separate_readonly_bracket_1',
    (await histItems.count()) === 1 && histText.includes('只读') && histText.includes(qBracketHist.stem)
    && (await histItems.first().getAttribute('data-question-id')) === qBracketHist.id
    && (await hist.locator('[data-testid="practice-submit"]').count()) === 0
    && (await pageS.locator('[data-testid="targeted-practice"] [data-testid="practice-item"]').count()) === 1, histText.replace(/\n/g, ' | ').slice(0, 300));
  const countsText = await pageS.locator('[data-testid="targeted-counts"]').innerText();
  check('R18_counts_answerable_history_total', countsText.includes('可答 1') && countsText.includes('历史 1') && countsText.includes('共 2'), countsText);
  check('R19_history_card_has_no_orphan_zero', !histText.split('\n').some((l) => l.trim() === '0'), 'no standalone 0 in history');

  // C03 链路错误：graphNode / node 不属于当前 kp → 忽略、提示、返回按修正后的链路
  const markC03 = S.reqs.length;
  const badChainUrl = BASE + '/student?subject=' + encodeURIComponent(subjectId) + '&kp=' + encodeURIComponent('去括号') + '&kpId=' + encodeURIComponent(kpBracket.knowledge_point_id) + '&node=' + encodeURIComponent(kpSimplify.map_node_id) + '&graphNode=' + encodeURIComponent(kpSimplify.graph_node_id) + '&action=adaptive_quiz&days=30';
  await pageS.goto(badChainUrl, { waitUntil: 'domcontentloaded' });
  await waitState(pageS, 'ready');
  await pageS.locator('[data-testid="tutor-route-notice"]').waitFor({ state: 'visible', timeout: 20000 });
  const badNotice = await pageS.locator('[data-testid="tutor-route-notice"]').innerText();
  const qBad = qreqs(S, markC03);
  check('R20_student_wrong_chain_ignored_with_notice_and_kp_query',
    badNotice.includes('图谱节点与当前知识点不属于同一链路') && badNotice.includes('学习路线节点与当前知识点不属于同一链路')
    && qBad.some((r) => { const u = qurl(r); return u && u.searchParams.get('kp_id') === kpBracket.knowledge_point_id && u.searchParams.get('practice') === '1'; })
    && (await pageS.locator('[data-testid="targeted-practice"]').getAttribute('data-kp')) === '去括号',
    badNotice.replace(/\n/g, ' | ').slice(0, 400));
  await shot(pageS, 'R-05-student-wrong-chain-corrected.png');
  await pageS.locator('[data-testid="tutor-return-profile"]').click();
  await pageS.waitForURL((u) => u.pathname === '/me' && u.searchParams.get('tab') === 'graph' && u.searchParams.get('node') === kpBracket.graph_node_id, { timeout: 20000 });
  await pageS.locator('[data-testid="graph-selected-node"][data-node-id="' + kpBracket.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 20000 });
  await pageS.locator('[data-testid="evidence-kp-name"]').filter({ hasText: '去括号' }).waitFor({ state: 'visible', timeout: 20000 });
  const uBack = new URL(pageS.url());
  check('R21_student_return_restores_corrected_graph_node_kp',
    uBack.searchParams.get('node') === kpBracket.graph_node_id && uBack.searchParams.get('kp') === kpBracket.knowledge_point_id && uBack.searchParams.get('days') === '30',
    pageS.url());
  await shot(pageS, 'R-05b-student-return-corrected-profile.png');

  // C04 invalid kpId：绝不按名称回退
  const pInv = await ctxS.newPage(); const Inv = attach(pInv, 'student-invalid');
  await pInv.goto(BASE + '/student?subject=' + encodeURIComponent(subjectId) + '&kp=' + encodeURIComponent('去括号') + '&kpId=' + encodeURIComponent('kp_does_not_exist_e2e') + '&node=' + encodeURIComponent(kpBracket.map_node_id) + '&graphNode=' + encodeURIComponent(kpBracket.graph_node_id) + '&action=adaptive_quiz&days=30', { waitUntil: 'domcontentloaded' });
  await waitState(pInv, 'invalid_kp');
  const invErr = await pInv.locator('[data-testid="targeted-invalid-kp"]').innerText();
  const invQ = qreqs(Inv);
  check('R22_invalid_kpid_no_name_fallback_no_submit_no_stream',
    invQ.length >= 1 && invQ.every((r) => { const u = qurl(r); return u && u.searchParams.get('kp_id') === 'kp_does_not_exist_e2e' && !u.searchParams.get('knowledge_point'); })
    && invErr.includes('已失效') && invErr.includes('不会按名称') && (await pInv.locator('[data-testid="practice-submit"]').count()) === 0
    && streams(Inv).length === 0, 'queries=' + invQ.map((r) => r.url.replace(BASE, '')).join(' ; ').slice(0, 300));
  check('R23_invalid_kpid_return_bar_idle_not_recorded', (await pInv.locator('[data-testid="tutor-return-bar"]').getAttribute('data-record-status')) === 'idle' && !(await pInv.locator('[data-testid="tutor-return-bar"]').innerText()).includes('已记录'), 'idle');
  await shot(pInv, 'R-06-invalid-kp-no-name-fallback.png');
  await pInv.close();

  // C05 旧链接只有名称且模糊 → ambiguous_kp，不取题、不 stream
  const pAmb = await ctxS.newPage(); const Amb = attach(pAmb, 'student-ambiguous');
  await pAmb.goto(BASE + '/student?subject=' + encodeURIComponent(subjectId) + '&kp=' + encodeURIComponent('整式') + '&node=' + encodeURIComponent(kpSimplify.map_node_id) + '&action=adaptive_quiz&days=30', { waitUntil: 'domcontentloaded' });
  await waitState(pAmb, 'ambiguous_kp');
  const ambErr = await pAmb.locator('[data-testid="targeted-ambiguous-kp"]').innerText();
  const ambQ = qreqs(Amb);
  check('R24_ambiguous_old_name_shows_state_without_questions_or_stream',
    ambErr.includes('不能唯一匹配') && ambQ.length >= 1 && ambQ.every((r) => { const u = qurl(r); return u && !u.searchParams.get('kp_id') && u.searchParams.get('knowledge_point') === '整式'; })
    && (await pAmb.locator('[data-testid="practice-item"]').count()) === 0 && streams(Amb).length === 0, 'queries=' + ambQ.map((r) => r.url.replace(BASE, '')).join(' ; ').slice(0, 300));
  await shot(pAmb, 'R-07-ambiguous-old-name.png');
  await pAmb.close();

  // C06 查询 503 → 明确报错 + 重试；绝不自动 stream；未作答不显示已记录
  const pErr = await ctxS.newPage(); const Err = attach(pErr, 'student-error');
  let fail503 = true;
  await pErr.route('**/api/quiz/questions**', async (route) => {
    if (!fail503) return route.continue();
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ success: false, data: null, detail: '模拟题目服务不可用（e2e）' }) });
  });
  await pErr.goto(BASE + '/student?subject=' + encodeURIComponent(subjectId) + '&kp=' + encodeURIComponent('去括号') + '&kpId=' + encodeURIComponent(kpBracket.knowledge_point_id) + '&node=' + encodeURIComponent(kpBracket.map_node_id) + '&graphNode=' + encodeURIComponent(kpBracket.graph_node_id) + '&action=adaptive_quiz&days=30', { waitUntil: 'domcontentloaded' });
  const errState = await waitState(pErr, 'error');
  const errText = await pErr.locator('[data-testid="targeted-error"]').innerText();
  const errBar = await pErr.locator('[data-testid="tutor-return-bar"]').innerText();
  check('R25_query_503_shows_error_retry_no_stream_no_submit',
    errText.includes('题目查询失败') && errText.includes('不会自动调用 AI') && (await pErr.locator('[data-testid="targeted-retry"]').count()) === 1
    && streams(Err).length === 0 && (await pErr.locator('[data-testid="practice-submit"]').count()) === 0 && (await pErr.locator('[data-testid="practice-card"]').count()) === 0, errText.replace(/\n/g, ' | ').slice(0, 400));
  check('R26_query_503_return_bar_idle_no_recorded_claim',
    (await pErr.locator('[data-testid="tutor-return-bar"]').getAttribute('data-record-status')) === 'idle' && errBar.includes('尚未提交本轮作答') && !errBar.includes('已记录'), errBar.replace(/\n/g, ' | '));
  await shot(pErr, 'R-08-query-503-error.png');

  // 重试 → 可答题恢复
  fail503 = false;
  const qBeforeRetry = qreqs(Err).length;
  await pErr.locator('[data-testid="targeted-retry"]').click();
  const retryReady = await waitState(pErr, 'ready');
  check('R27_retry_recovers_ready_with_real_questions', qreqs(Err).length > qBeforeRetry && (await retryReady.innerText()).includes(qBracket.stem) && streams(Err).length === 0, 'queries=' + qreqs(Err).length);

  // ==================== D：作答回执 / 防双提交 / review / exhausted ====================
  const itemSel = '[data-question-id="' + qBracket.id + '"]';
  const item = pErr.locator('[data-testid="targeted-practice"] ' + itemSel).first();
  const radio = item.locator('.ant-radio-wrapper').filter({ hasText: '-2x + 6' }).first();
  await radio.click();
  const isChecked = await item.locator('input[type="radio"][value="B"]').isChecked().catch(() => false);
  check('R28_selected_correct_option_before_submit', isChecked && (await pErr.locator('[data-testid="practice-submit"]').count()) === 1, 'checked=' + isChecked);
  const postsBefore = posts(Err).length;
  await pErr.locator('[data-testid="practice-submit"]').first().evaluate((el) => { el.click(); el.click(); });
  await item.locator('[data-testid="practice-result"]').waitFor({ state: 'visible', timeout: 20000 });
  await pErr.waitForTimeout(500);
  const postList = posts(Err, 0);
  const postAfter = postList.length;
  const resultText = await item.locator('[data-testid="practice-result"]').innerText();
  check('R29_double_click_submit_only_one_post', postAfter === postsBefore + 1, 'posts=' + postAfter + ' delta=' + (postAfter - postsBefore));
  let postBody = null; try { postBody = JSON.parse(postList[postAfter - 1].postData || '{}'); } catch (e) { /* ignore */ }
  check('R30_single_post_has_stable_client_token_and_correct_answer', postBody && postBody.question_id === qBracket.id && postBody.answer === 'B' && typeof postBody.client_token === 'string' && postBody.client_token.length > 8, JSON.stringify(postBody));
  check('R31_answer_result_correct_and_no_orphan_zero', resultText.includes('答对') && !(await item.innerText()).split('\n').some((l) => l.trim() === '0'), resultText.replace(/\n/g, ' | ').slice(0, 220));
  const barAfter = await pErr.locator('[data-testid="tutor-return-bar"]').innerText();
  check('R32_return_bar_confirmed_graded_after_success',
    (await pErr.locator('[data-testid="tutor-return-bar"]').getAttribute('data-record-status')) === 'graded'
    && barAfter.includes('本次作答已记录') && barAfter.includes('已判分：答对')
    && (await pErr.locator('[data-testid="tutor-return-profile-after"]').count()) === 1, barAfter.replace(/\n/g, ' | '));
  check('R33_all_answered_shows_review_start_and_explicit_ai_cta', (await pErr.locator('[data-testid="targeted-all-done"]').count()) === 1 && (await pErr.locator('[data-testid="targeted-review-start"]').count()) === 1 && (await pErr.locator('[data-testid="targeted-generate-ai"]').count()) === 1 && streams(Err).length === 0, 'all-done + review + AI; no auto stream');
  await shot(pErr, 'R-09-answer-confirmed-return-bar.png');

  // D02 重练：view=review → data-state=review + note + prior + reviewMode
  const markReview = Err.reqs.length;
  await pErr.locator('[data-testid="targeted-review-start"]').click();
  await waitState(pErr, 'review');
  await pErr.locator('[data-testid="targeted-review-note"]').waitFor({ state: 'visible', timeout: 20000 });
  await pErr.locator('[data-testid="practice-card"][data-review-mode="true"]').waitFor({ state: 'visible', timeout: 20000 });
  const reviewQ = qreqs(Err, markReview);
  const revNote = await pErr.locator('[data-testid="targeted-review-note"]').innerText();
  const priorText = await pErr.locator('[data-testid="practice-prior"]').filter({ hasText: '上次答对' }).first().innerText();
  check('R34_review_mode_loads_view_review_and_marks_prior',
    reviewQ.some((r) => { const u = qurl(r); return u && u.searchParams.get('view') === 'review' && u.searchParams.get('kp_id') === kpBracket.knowledge_point_id; })
    && (await pErr.locator('[data-testid="targeted-practice"]').getAttribute('data-mode')) === 'review'
    && revNote.includes('不计为独立首次') && priorText.includes('上次答对') && priorText.includes('上次作答'), 'reviewQ=' + reviewQ.map((r) => r.url.replace(BASE, '')).join(' ; ').slice(0, 250));
  const revItem = pErr.locator('[data-testid="targeted-practice"] [data-question-id="' + qBracket.id + '"]').first();
  check('R35_review_mode_hides_readonly_history_and_has_submit', (await pErr.locator('[data-testid="targeted-history"]').count()) === 0 && (await revItem.locator('[data-testid="practice-submit"]').count()) === 1, 'review submit present for bracket question');
  await shot(pErr, 'R-10-review-mode.png');

  // D03 复测提交（故意答错）→ attempt_kind=review，attempt_no 不重置
  await revItem.locator('.ant-radio-wrapper').filter({ hasText: '-2x - 6' }).first().click();
  const markReviewPost = Err.reqs.length;
  await revItem.locator('[data-testid="practice-submit"]').click();
  const revResult = revItem.locator('[data-testid="practice-result"]');
  await revResult.waitFor({ state: 'visible', timeout: 20000 });
  await pErr.waitForTimeout(600);
  const revResultText = await revResult.innerText();
  check('R36_review_submit_result_marked_review_and_graded_wrong', revResultText.includes('本次复测') && revResultText.includes('答错') && posts(Err, markReviewPost).length === 1, revResultText.replace(/\n/g, ' | ').slice(0, 250));
  const allAttemptsRaw = await getData('/api/quiz/attempts?subject_id=' + encodeURIComponent(subjectId) + '&limit=100', 'attempts');
  const allAttempts = Array.isArray(allAttemptsRaw) ? allAttemptsRaw : (allAttemptsRaw.attempts || []);
  const qAttempts = allAttempts.filter((a) => a.question_id === qBracket.id).sort((a, b) => (b.attempt_no || 0) - (a.attempt_no || 0));
  const asBool = (v) => v === true || v === 1 || v === '1';
  check('R37_review_attempt_marked_review_no_reset_independent',
    qAttempts.length === 2 && qAttempts[0].attempt_kind === 'review' && !asBool(qAttempts[0].is_correct) && qAttempts[0].attempt_no === 2
    && qAttempts[1].attempt_kind === 'independent' && asBool(qAttempts[1].is_correct) && qAttempts[1].attempt_no === 1,
    JSON.stringify(qAttempts.map((a) => ({ no: a.attempt_no, kind: a.attempt_kind, ok: a.is_correct }))));
  const barReview = await pErr.locator('[data-testid="tutor-return-bar"]').innerText();
  check('R38_return_bar_after_review_stays_confirmed_with_graded_wrong', barReview.includes('本次作答已记录') && barReview.includes('已判分：答错') && (await pErr.locator('[data-testid="tutor-return-bar"]').getAttribute('data-record-status')) === 'graded', barReview.replace(/\n/g, ' | '));

  // D04 返回可答题 → exhausted：明确说明 + 重练 + 显式 AI 按钮；history 2 条只读
  await pErr.locator('[data-testid="targeted-back-answerable"]').click();
  await waitState(pErr, 'exhausted');
  await pErr.locator('[data-testid="targeted-exhausted"]').waitFor({ state: 'visible', timeout: 20000 });
  const exText = await pErr.locator('[data-testid="targeted-exhausted"]').innerText();
  const exHist = await pErr.locator('[data-testid="targeted-history"]').innerText();
  const exAttrs = await pErr.locator('[data-testid="targeted-practice"]').evaluate((el) => ({ state: el.getAttribute('data-state'), action: el.getAttribute('data-action'), mode: el.getAttribute('data-mode'), kp: el.getAttribute('data-kp') }));
  check('R39_exhausted_state_explicit_cta_and_history_readonly',
    exText.includes('已全部作答') && exAttrs.state === 'exhausted' && exAttrs.action === 'adaptive_quiz' && exAttrs.mode === 'answerable'
    && (await pErr.locator('[data-testid="targeted-review-start"]').count()) === 1 && (await pErr.locator('[data-testid="targeted-generate-ai"]').count()) === 1
    && (await pErr.locator('[data-testid="practice-card"]').count()) === 0 && (await pErr.locator('[data-testid="practice-submit"]').count()) === 0, exText.replace(/\n/g, ' | ').slice(0, 300));
  check('R40_exhausted_history_contains_both_attempted_questions_no_orphan_zero',
    (await pErr.locator('[data-testid="targeted-history-item"]').count()) === 2 && exHist.includes(qBracket.stem) && exHist.includes(qBracketHist.stem)
    && !exHist.split('\n').some((l) => l.trim() === '0') && streams(Err).length === 0, 'history items=' + await pErr.locator('[data-testid="targeted-history-item"]').count());
  await shot(pErr, 'R-11-exhausted-review-cta.png');

  // D05 返回档案：保留修正后的 selected node / kpId，证据切到去括号并已更新
  await pErr.locator('[data-testid="tutor-return-profile-after"]').click();
  await pErr.waitForURL((u) => u.pathname === '/me' && u.searchParams.get('tab') === 'graph' && u.searchParams.get('node') === kpBracket.graph_node_id, { timeout: 25000 });
  await pErr.locator('[data-testid="graph-selected-node"][data-node-id="' + kpBracket.graph_node_id + '"]').waitFor({ state: 'visible', timeout: 25000 });
  await pErr.locator('[data-testid="evidence-kp-name"]').filter({ hasText: '去括号' }).waitFor({ state: 'visible', timeout: 25000 });
  const uAfter = new URL(pErr.url());
  check('R41_return_profile_keeps_corrected_node_kp_days_tab',
    uAfter.searchParams.get('node') === kpBracket.graph_node_id && uAfter.searchParams.get('kp') === kpBracket.knowledge_point_id
    && uAfter.searchParams.get('tab') === 'graph' && uAfter.searchParams.get('days') === '30', pErr.url());
  await pErr.waitForTimeout(600);
  check('R42_profile_after_practice_no_tech_text', !/(attempts|knowledge_points|learning_state|quiz_attempts)/.test(await bodyText(pErr)), 'clean wording');
  await shot(pErr, 'R-12-profile-after-review.png');
  await pErr.close();
  await pageS.close();

  // ==================== E：空题库（移项 0 题）：不自动 stream，仅显式点击才生成 ====================
  const pEmpty = await ctxS.newPage(); const Empty = attach(pEmpty, 'student-empty');
  const streamBodies = [];
  await pEmpty.route('**/api/tutor/stream', async (route) => {
    streamBodies.push(route.request().postData() || '');
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: '模拟模型不可用（e2e 拦截，未调用真实模型）' }) });
  });
  await pEmpty.goto(BASE + '/student?subject=' + encodeURIComponent(subjectId) + '&kp=' + encodeURIComponent('移项') + '&kpId=' + encodeURIComponent(kpTranspose.knowledge_point_id) + '&node=' + encodeURIComponent(kpTranspose.map_node_id) + '&graphNode=' + encodeURIComponent(kpTranspose.graph_node_id) + '&action=adaptive_quiz&days=30', { waitUntil: 'domcontentloaded' });
  await waitState(pEmpty, 'empty');
  await pEmpty.locator('[data-testid="targeted-empty"]').waitFor({ state: 'visible', timeout: 20000 });
  const emptyText = await pEmpty.locator('[data-testid="targeted-empty"]').innerText();
  check('R43_empty_state_clear_with_explicit_ai_only_no_auto_stream',
    emptyText.includes('暂无可用题目') && emptyText.includes('不会自动调用 AI') && (await pEmpty.locator('[data-testid="practice-submit"]').count()) === 0
    && (await pEmpty.locator('[data-testid="targeted-generate-ai"]').count()) === 1 && streams(Empty).length === 0, emptyText.replace(/\n/g, ' | ').slice(0, 300));
  await shot(pEmpty, 'R-13-empty-state.png');
  await pEmpty.locator('[data-testid="targeted-generate-ai"]').click();
  await pEmpty.waitForTimeout(1200);
  const stAfterClick = streams(Empty);
  check('R44_empty_ai_cta_only_user_click_triggers_one_stream', stAfterClick.length === 1 && streamBodies.join(' ').includes('移项'), 'streams=' + stAfterClick.length + ' promptHasTopic=' + streamBodies.join(' ').includes('移项'));
  await shot(pEmpty, 'R-14-empty-explicit-ai-click.png');
  await pEmpty.close();

  // ==================== F：390px 学生端 exhausted 页面可到达、无横向溢出 ====================
  const ctxM2 = await newCtx({ width: 390, height: 844 });
  const pageM2 = await ctxM2.newPage(); const M2 = attach(pageM2, 'mobile-student');
  await pageM2.goto(BASE + '/student?subject=' + encodeURIComponent(subjectId) + '&kp=' + encodeURIComponent('去括号') + '&kpId=' + encodeURIComponent(kpBracket.knowledge_point_id) + '&node=' + encodeURIComponent(kpBracket.map_node_id) + '&graphNode=' + encodeURIComponent(kpBracket.graph_node_id) + '&action=adaptive_quiz&days=30', { waitUntil: 'domcontentloaded' });
  await waitState(pageM2, 'exhausted');
  await pageM2.locator('[data-testid="targeted-exhausted"]').waitFor({ state: 'visible', timeout: 20000 });
  const mobStu = await pageM2.evaluate(() => ({ innerW: window.innerWidth, docSW: document.documentElement.scrollWidth, btn: !!document.querySelector('[data-testid="targeted-review-start"]'), ai: !!document.querySelector('[data-testid="targeted-generate-ai"]'), state: document.querySelector('[data-testid="targeted-practice"]')?.getAttribute('data-state') }));
  check('R45_mobile_390_exhausted_reachable_no_overflow', mobStu.state === 'exhausted' && mobStu.docSW <= mobStu.innerW + 1 && mobStu.btn && mobStu.ai, JSON.stringify(mobStu));
  await shot(pageM2, 'R-15-mobile-exhausted.png', false);
  await ctxM2.close();
  await ctxS.close();

  // 校验：无 pageerror；console error 排除 E2E 自己模拟的 503
  const filteredConsole = consoleErrors.filter((t) => !/status of 503|503 \(Service Unavailable\)|模拟模型不可用|模拟题目服务不可用|API Error:.*e2e/.test(t));
  check('R46_no_page_errors', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 500));
  check('R47_no_unexpected_console_errors', filteredConsole.length === 0, filteredConsole.join(' | ').slice(0, 500));
}

const report = {
  name: 'student-rework-e2e',
  generated_at: new Date().toISOString(),
  started_at: startedAt,
  run_dir: RUN.runDir,
  base_url: BASE,
  manifest: RUN.manifestPath,
  report_path: REPORT_PATH,
  notes,
};

(async () => {
  let fatal = null;
  try { await main(); } catch (e) { fatal = String(e && e.stack || e).slice(0, 2000); check('FATAL', false, fatal); }
  const failed = results.filter((r) => r.status === 'FAIL');
  const summary = { total: results.length, passed: results.length - failed.length, failed: failed.length, fatal };
  Object.assign(report, {
    summary, results, screenshots, page_errors: pageErrors,
    console_errors_raw: consoleErrors,
    console_errors_filtered: consoleErrors.filter((t) => !/status of 503|503 \(Service Unavailable\)|模拟模型不可用|模拟题目服务不可用|API Error:.*e2e/.test(t)),
    requests: tracked.map((t) => ({ label: t.label, count: t.reqs.length, api: t.reqs.map((r) => ({ method: r.method, url: r.url.replace(BASE, ''), body: r.postData ? r.postData.slice(0, 500) : '' })) })),
    request_counters: {
      quiz_question_requests: tracked.reduce((n, t) => n + t.reqs.filter((r) => /\/api\/quiz\/questions\?/.test(r.url)).length, 0),
      stream_requests: tracked.reduce((n, t) => n + t.reqs.filter((r) => /\/api\/tutor\/stream/.test(r.url)).length, 0),
      practice_answer_posts: tracked.reduce((n, t) => n + t.reqs.filter((r) => r.method === 'POST' && /\/api\/tutor\/practice\/answer/.test(r.url)).length, 0),
    },
  });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
  console.log('\n==== REWORK STUDENT E2E: ' + summary.passed + '/' + summary.total + ' PASS, ' + summary.failed + ' FAIL ====');
  console.log('REPORT=' + REPORT_PATH);
  console.log('SHOTS=' + SHOT_DIR);
  if (fatal) console.error('FATAL: ' + fatal);
  try { if (browser) await browser.close(); } catch (e) { /* ignore */ }
  process.exitCode = summary.failed ? 1 : 0;
})();