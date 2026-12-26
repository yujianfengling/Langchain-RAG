/* eslint-disable no-console */
/**
 * 阶段一性能观测（当前版本绝对值；不用于宣称相比基线的提升百分比）。
 * 使用隔离种子 / 8013 服务，测量 /me 首屏与从主卡进入知识图谱并加载证据的 API 请求数、耗时。
 * 运行：E2E_RUN_DIR=<run> E2E_BASE_URL=... node scripts/e2e/measure-profile-graph.cjs（输出必须在该 run 内）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const { resolveRunPaths } = require('./_e2e_run_path.cjs');
const RUN = resolveRunPaths(); // P0-2：必须 E2E_RUN_DIR；输出只能落在同一 run 内
const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8013';
const SHOT_DIR = process.env.E2E_SHOT_DIR ? RUN.shotsDir : path.join(RUN.runDir, 'shots', 'measure');
const MANIFEST = RUN.manifestPath;
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
fs.mkdirSync(SHOT_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(urlPath, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (opts.token) headers['X-User-Token'] = opts.token;
  const res = await fetch(BASE + urlPath, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return res.json();
}
const pathsOnly = (items) => [...new Set(items.map((u) => { try { return new URL(u).pathname + new URL(u).search; } catch { return u; } }))];

(async () => {
  const login = await api('/api/auth/login', { method: 'POST', body: { username: manifest.users.student_a.username, password: manifest.users.student_a.password } });
  const token = login?.data?.token;
  if (!token) throw new Error('student A login failed');
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  await context.addInitScript(({ token }) => { try { localStorage.setItem('edu_user_token', token); } catch { /* ignore */ } }, { token });
  const page = await context.newPage();
  let requests = [];
  page.on('request', (req) => { if (req.url().includes('/api/')) requests.push(req.url()); });
  const subject = manifest.course.subject_id;

  const t0 = Date.now();
  await page.goto(BASE + '/me?subject=' + encodeURIComponent(subject) + '&days=30', { waitUntil: 'domcontentloaded' });
  await page.locator('[data-testid="profile-priority-kp"]').waitFor({ state: 'visible', timeout: 30000 });
  const msToProfileCard = Date.now() - t0;
  await sleep(350);
  const initialApi = requests.slice();
  const perfResources = await page.evaluate(() => performance.getEntriesByType('resource').map((x) => ({ name: x.name, duration: Math.round(x.duration), transferSize: x.transferSize || 0 })).filter((x) => x.name.includes('/api/')));
  const initialJs = await page.evaluate(() => performance.getEntriesByType('resource').filter((x) => /\.js(\?|$)/.test(x.name)).map((x) => ({ name: x.name.split('/').pop(), transferSize: x.transferSize || 0, duration: Math.round(x.duration) })).sort((a, b) => b.transferSize - a.transferSize));
  await page.screenshot({ path: path.join(SHOT_DIR, 'P-01-me-first-screen-measured.png'), fullPage: true });

  // 从主卡进入图谱并等待节点/证据
  const startGraph = requests.length;
  const t1 = Date.now();
  await page.locator('[data-testid="profile-open-graph"]').first().click();
  await page.waitForURL((u) => u.pathname === '/me' && u.searchParams.get('tab') === 'graph' && u.searchParams.get('node') === 'gn_simplify', { timeout: 20000 });
  await page.locator('[data-testid="graph-selected-node"][data-node-id="gn_simplify"]').waitFor({ state: 'visible', timeout: 30000 });
  await page.locator('[data-testid="evidence-attempts"]').waitFor({ state: 'visible', timeout: 30000 });
  const msToGraphEvidence = Date.now() - t1;
  await sleep(350);
  const graphApi = requests.slice(startGraph);

  // 切回学情反馈再回图谱：观察是否重复请求
  await page.getByText('学情反馈', { exact: true }).click();
  await page.locator('[data-testid="profile-priority-card"]').waitFor({ state: 'visible', timeout: 10000 });
  const beforeRevisit = requests.length;
  await page.locator('[data-testid="profile-graph-tab"]').click();
  await page.locator('[data-testid="evidence-attempts"]').waitFor({ state: 'visible', timeout: 15000 });
  await sleep(400);
  const revisitApi = requests.slice(beforeRevisit);

  // 多次切换日期（仅近期维度变化）：图谱/证据是否被无意义重建
  const beforeDays = requests.length;
  await page.getByText('90天', { exact: true }).click();
  await page.locator('[data-testid="evidence-attempts"]').waitFor({ state: 'visible', timeout: 15000 });
  await sleep(500);
  const daysApi = requests.slice(beforeDays);

  const result = {
    measured_at: new Date().toISOString(),
    base_url: BASE,
    environment: {
      os: process.platform + ' ' + os.release(),
      cpu: (os.cpus()[0] || {}).model || 'unknown',
      cpu_count: os.cpus().length,
      total_mem_gb: Math.round(os.totalmem() / 1024 / 1024 / 1024 * 10) / 10,
      node: process.version,
      browser: browser.version(),
      viewport: '1440x1000',
    },
    sample: {
      subject_id: subject,
      nodes: 6, edges: 5, knowledge_points: 6,
      formal_questions: 9,
      student_a_attempts: manifest.seeded_attempts ? manifest.seeded_attempts.student_a || manifest.seeded_attempts.length : 7,
      evidence_points: 6,
    },
    metrics: {
      profile_initial: { ms_to_priority_card: msToProfileCard, api_request_count: initialApi.length, api_requests: pathsOnly(initialApi) },
      graph_open: { ms_to_evidence: msToGraphEvidence, api_request_count: graphApi.length, api_requests: pathsOnly(graphApi) },
      graph_tab_revisit: { api_request_count: revisitApi.length, api_requests: pathsOnly(revisitApi) },
      switch_days_while_graph_open: { api_request_count: daysApi.length, api_requests: pathsOnly(daysApi) },
    },
    resource_timing: {
      initial_api_resources: perfResources.map((x) => ({ path: x.name.replace(BASE, ''), duration_ms: x.duration, transfer_bytes: x.transferSize })),
      initial_js_resources: initialJs,
    },
    note: '仅记录当前版本绝对值；未在同一隔离样本对 8d81947 做等效插桩，因此不计算或宣称性能提升百分比。',
  };
  fs.writeFileSync(path.join(SHOT_DIR, 'performance-measurement.json'), JSON.stringify(result, null, 2), 'utf8');
  console.log(JSON.stringify(result, null, 2));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
