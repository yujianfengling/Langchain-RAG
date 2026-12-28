/* eslint-disable no-console */
/**
 * Rework Batch 002-C 模块 C 真实浏览器验收脚本（Playwright + 系统 Microsoft Edge）
 *
 * 覆盖：
 * - F-01 / F-02 教师页面路由与状态稳定性全部 10 项真实浏览器场景 + 课程/班级切换脏状态清理：
 *   1. 首页进入教师端；
 *   2. 点击「④ 班级学情与学生情况」；
 *   3. F5 刷新仍保持 section=analytics 与合法班级上下文；
 *   4. 从「③ 作业」切至班级学情，URL 正确且刷新不跳回作业；
 *   5. 直接访问不含 days 参数的学情链接（单次挂载、无冗余双倍请求、不丢 section）；
 *   6. 修改统计天数时保持正确页签；
 *   7. 浏览器前进、后退；
 *   8. 学生档案抽屉正常打开与关闭（观察 2s 不自动消失），以及切换班级重置抽屉与旧数据；
 *   9. 题库搜索按 Enter 后保持焦点（activeElement 仍为搜索框，不卸载重建，无冗余请求）；
 *  10. 定向发布弹窗已选学生不会意外重置，以及切换课程不残留旧课程数据；
 * - F-03 真实教师课件上传与页面索引构建 UI：
 *   - 校验 <input type="file"> accept 包含 .pptx/.ppt/.docx/.doc/.pdf/.txt/.md/图片等后端可用格式；
 *   - 真实浏览器通过 <input type="file"> 上传只读拷贝的 3 页彩色 PPTX；
 *   - 点击「建立页面索引」按钮，观察状态变为「成功（3 页）」；
 *   - 打开「原页预览」，验证第 1/2/3 页红/绿/蓝正确对应且翻页上下限按钮禁用边界正常。
 * 环境变量（跨电脑可移植，无本机硬编码路径）：
 * - E2E_BASE_URL：隔离后端地址（默认 http://127.0.0.1:8151；须开启 TEACHER_USERS 包含 E2E_TEACHER_USER）
 * - E2E_TEACHER_USER：教师测试账号（默认 e2e_teacher_002c）
 * - E2E_SHOT_DIR：截图与报告输出目录（默认系统临时目录）
 * - E2E_PPTX_PATH：可选自定义 3 页红/绿/蓝 PPTX；未提供时自动调用 scripts/e2e/make_rgb_pptx.py 在临时目录生成
 * - E2E_PYTHON：可选 Python 可执行文件（默认 python）
 * - E2E_BROWSER_CHANNEL：可选浏览器通道（默认 msedge；设为 empty/chromium 时使用 Playwright 自带 Chromium）
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8151';
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(os.tmpdir(), 'rag-rework-002c-shots');
const PYTHON_BIN = process.env.E2E_PYTHON || 'python';
const BROWSER_CHANNEL = (process.env.E2E_BROWSER_CHANNEL ?? 'msedge').trim();
const DEFAULT_PPTX_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-e2e-002c-pptx-'));
const PPTX_PATH = process.env.E2E_PPTX_PATH || path.join(DEFAULT_PPTX_DIR, 'accept003_3pages.pptx');
const PPTX_BASENAME = path.basename(PPTX_PATH);
if (!process.env.E2E_PPTX_PATH) {
  execFileSync(PYTHON_BIN, [path.join(__dirname, 'make_rgb_pptx.py'), PPTX_PATH], { stdio: 'inherit' });
}
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function assert(name, cond, detail = '') {
  const status = cond ? 'PASS' : 'FAIL';
  results.push({ name, status, detail });
  console.log(`[${status}] ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) throw new Error(`Assertion failed: ${name} ${detail}`);
}

async function api(urlPath, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['X-User-Token'] = token;
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

async function shot(page, filename) {
  const out = path.join(SHOT_DIR, filename);
  await page.screenshot({ path: out, fullPage: true });
  return out;
}

async function analyzeImageColor(page, selector) {
  return page.evaluate(async (sel) => {
    const img = document.querySelector(sel);
    if (!img) return null;
    if (!img.complete || img.naturalWidth === 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('img load timeout')), 8000);
        img.addEventListener('load', () => { clearTimeout(timer); resolve(); }, { once: true });
        img.addEventListener('error', () => { clearTimeout(timer); reject(new Error('img error')); }, { once: true });
      });
    }
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let redPixels = 0;
    let greenPixels = 0;
    let bluePixels = 0;
    for (let i = 0; i < data.length; i += 16) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r > g + 35 && r > b + 35) redPixels += 1;
      else if (g > r + 25 && g > b + 25) greenPixels += 1;
      else if (b > r + 35 && b > g + 35) bluePixels += 1;
    }
    return {
      width: canvas.width,
      height: canvas.height,
      src: img.src,
      redPixels,
      greenPixels,
      bluePixels,
    };
  }, selector);
}

(async () => {
  assert('A0_pptx_asset_exists', fs.existsSync(PPTX_PATH), PPTX_PATH);

  const suffix = Math.random().toString(36).slice(2, 7);
  const pass = 'Pass12345!';
  const tUser = process.env.E2E_TEACHER_USER || 'e2e_teacher_002c';

  // 1) 注册并登录教师与 2 名学生
  const regT = await api('/api/auth/register', {
    method: 'POST',
    body: { username: tUser, password: pass, display_name: '模块C教师' },
  });
  const loginT = await api('/api/auth/login', {
    method: 'POST',
    body: { username: tUser, password: pass },
  });
  assert('A1_teacher_login', loginT.status === 200 && Boolean(loginT.json?.data?.token), `reg=${regT.status}`);
  const tokT = loginT.json.data.token;

  const stu1User = `c_stu1_${suffix}`;
  const stu2User = `c_stu2_${suffix}`;
  await api('/api/auth/register', { method: 'POST', body: { username: stu1User, password: pass, display_name: '张弱项' } });
  await api('/api/auth/register', { method: 'POST', body: { username: stu2User, password: pass, display_name: '李掌握' } });
  const tokS1 = (await api('/api/auth/login', { method: 'POST', body: { username: stu1User, password: pass } })).json.data.token;
  const tokS2 = (await api('/api/auth/login', { method: 'POST', body: { username: stu2User, password: pass } })).json.data.token;

  // 2) 创建两门课程（后创建的高等数学排在列表首位作为默认课程）、班级、题库题目与一次已作答作业
  const c2Res = await api('/api/teacher/courses', {
    method: 'POST',
    token: tokT,
    body: { title: `大学物理_${suffix}`, description: '002-C 切换对照课程' },
  });
  await new Promise((r) => setTimeout(r, 1100));
  const c1Res = await api('/api/teacher/courses', {
    method: 'POST',
    token: tokT,
    body: { title: `高等数学_${suffix}`, description: '002-C 主验收课程' },
  });
  assert('A2_create_two_courses', c1Res.status === 200 && c2Res.status === 200);
  const course1Id = c1Res.json.data.id;
  const course2Id = c2Res.json.data.id;

  const cls1BRes = await api(`/api/teacher/courses/${course1Id}/classes`, {
    method: 'POST', token: tokT, body: { name: '二班' },
  });
  await new Promise((r) => setTimeout(r, 1100));
  const cls1ARes = await api(`/api/teacher/courses/${course1Id}/classes`, {
    method: 'POST', token: tokT, body: { name: '一班' },
  });
  const cls2ARes = await api(`/api/teacher/courses/${course2Id}/classes`, {
    method: 'POST', token: tokT, body: { name: '物理一班' },
  });
  assert('A3_create_classes', cls1ARes.status === 200 && cls1BRes.status === 200 && cls2ARes.status === 200);
  const class1AId = cls1ARes.json.data.id;
  const class1BId = cls1BRes.json.data.id;

  await api('/api/student/courses/join', { method: 'POST', token: tokS1, body: { code: cls1ARes.json.data.join_code } });
  await api('/api/student/courses/join', { method: 'POST', token: tokS2, body: { code: cls1ARes.json.data.join_code } });

  const q1Res = await api(`/api/teacher/courses/${course1Id}/questions`, {
    method: 'POST',
    token: tokT,
    body: {
      knowledge_point: '一元一次方程',
      type: 'single_choice',
      question: '求解方程 2x - 6 = 0 的解是？',
      options: ['x = 3', 'x = -3', 'x = 6', 'x = 0'],
      answer: 'A',
      explanation: '移项得 2x = 6，两边除以 2 得 x = 3。',
      full_score: 5,
    },
  });
  const q2Res = await api(`/api/teacher/courses/${course1Id}/questions`, {
    method: 'POST',
    token: tokT,
    body: {
      knowledge_point: '函数斜率',
      type: 'single_choice',
      question: '一次函数 y = 3x + 1 的斜率是多少？',
      options: ['3', '1', '-3', '0'],
      answer: 'A',
      explanation: '一次函数 y = kx + b 中 k 为斜率。',
      full_score: 5,
    },
  });
  const q3Res = await api(`/api/teacher/courses/${course2Id}/questions`, {
    method: 'POST',
    token: tokT,
    body: {
      knowledge_point: '牛顿定律',
      type: 'single_choice',
      question: '牛顿第二定律的表达式为？',
      options: ['F = ma', 'F = mv', 'E = mc^2', 'W = Fs'],
      answer: 'A',
      explanation: '合力等于质量乘以加速度。',
      full_score: 5,
    },
  });
  assert('A4_seed_questions', q1Res.status === 200 && q2Res.status === 200 && q3Res.status === 200);
  const q1Id = q1Res.json.data.id;

  const asgRes = await api(`/api/teacher/courses/${course1Id}/assignments`, {
    method: 'POST',
    token: tokT,
    body: {
      class_id: class1AId,
      title: `方程随堂测_${suffix}`,
      assign_type: 'quiz',
      question_ids: [q1Id],
    },
  });
  assert('A5_create_assignment', asgRes.status === 200);
  const asgId = asgRes.json.data.id;
  await api(`/api/teacher/assignments/${asgId}/publish`, { method: 'POST', token: tokT });

  const taskS1 = (await api(`/api/student/assignments/${asgId}`, { token: tokS1 })).json.data.my_tasks[0].id;
  const taskS2 = (await api(`/api/student/assignments/${asgId}`, { token: tokS2 })).json.data.my_tasks[0].id;
  await api('/api/quiz/answer', {
    method: 'POST',
    token: tokS1,
    body: { question_id: q1Id, user_answer: 'B', source_task_id: taskS1, client_token: `c-s1-${suffix}` },
  });
  await api('/api/quiz/answer', {
    method: 'POST',
    token: tokS2,
    body: { question_id: q1Id, user_answer: 'A', source_task_id: taskS2, client_token: `c-s2-${suffix}` },
  });

  // 3) 启动真实浏览器（Microsoft Edge headless）
  const launchOpts = { headless: true };
  if (BROWSER_CHANNEL && BROWSER_CHANNEL.toLowerCase() !== 'chromium' && BROWSER_CHANNEL.toLowerCase() !== 'none') {
    launchOpts.channel = BROWSER_CHANNEL;
  }
  const browser = await chromium.launch(launchOpts);
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  await ctx.addInitScript((tk) => { localStorage.setItem('edu_user_token', tk); }, tokT);
  const page = await ctx.newPage();

  const pageErrors = [];
  const forbiddenRequests = [];
  let reqLog = [];
  const resetReqLog = () => { reqLog = []; };
  const countReq = (re) => reqLog.filter((u) => re.test(u)).length;

  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('/api/')) {
      reqLog.push(url);
    }
    if (url.includes('/api/tutor/stream') || url.includes('/api/quiz/variant')) {
      forbiddenRequests.push(url);
    }
  });

  const evidence = { shots: {}, requestCounts: {}, domChecks: {} };

  try {
    // 场景 1：首页进入教师端
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=教师授课工作台', { timeout: 15000 });
    await page.waitForURL(/\/teacher/, { timeout: 10000 });
    evidence.shots.s01 = await shot(page, '01-teacher-home.png');
    assert('S01_home_to_teacher', new URL(page.url()).pathname === '/teacher');

    // 场景 2：点击「④ 班级学情与学生情况」（等待学情加载完成，如默认选到二班则先切到一班）
    await page.click('.ant-tabs-tab:has-text("④ 班级学情与学生情况")');
    await page.locator('[data-testid="student-profile-index"]').or(page.getByText('本班暂无学生成绩记录')).first().waitFor({ state: 'visible', timeout: 15000 });
    const hasStudentIndex = await page.locator('[data-testid="student-profile-index"]').count();
    if (hasStudentIndex === 0) {
      await page.locator('.ant-select-selector', { hasText: '二班' }).first().click();
      await page.locator('.ant-select-item-option-content', { hasText: '一班' }).first().click();
    }
    await page.waitForSelector('[data-testid="student-profile-index"]', { timeout: 15000 });
    await page.locator('[data-testid="student-profile-index"]').getByText('张弱项').first().waitFor({ state: 'visible', timeout: 10000 });
    const urlS2 = new URL(page.url());
    evidence.shots.s02 = await shot(page, '02-analytics-tab.png');
    assert('S02_click_analytics_tab', urlS2.searchParams.get('section') === 'analytics', page.url());

    // 场景 3：F5 刷新仍保持 section=analytics 与合法班级上下文
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="student-profile-index"]', { timeout: 15000 });
    await page.locator('[data-testid="student-profile-index"]').getByText('张弱项').first().waitFor({ state: 'visible', timeout: 10000 });
    const urlS3 = new URL(page.url());
    evidence.shots.s03 = await shot(page, '03-f5-analytics-preserved.png');
    assert(
      'S03_f5_preserves_analytics_and_class',
      urlS3.searchParams.get('section') === 'analytics' && urlS3.searchParams.get('classId') === class1AId,
      page.url(),
    );

    // 场景 4：从「③ 作业」切至班级学情，URL 正确且刷新不跳回作业
    await page.click('.ant-tabs-tab:has-text("③ 作业布置与批改")');
    await page.waitForSelector(`text=方程随堂测_${suffix}`, { timeout: 15000 });
    assert('S04a_switched_to_assignments', new URL(page.url()).searchParams.get('section') === 'assignments', page.url());

    await page.click('.ant-tabs-tab:has-text("④ 班级学情与学生情况")');
    await page.waitForSelector('[data-testid="student-profile-index"]', { timeout: 15000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="student-profile-index"]', { timeout: 15000 });
    const urlS4 = new URL(page.url());
    assert(
      'S04b_switch_to_analytics_and_f5_no_jump_back',
      urlS4.searchParams.get('section') === 'analytics',
      page.url(),
    );

    // 场景 5：直接访问不含 days 参数的学情链接（单次挂载、无冗余双倍请求、不丢 section）
    resetReqLog();
    const directNoDaysUrl = `${BASE}/teacher?courseId=${encodeURIComponent(course1Id)}&classId=${encodeURIComponent(class1AId)}&section=analytics`;
    await page.goto(directNoDaysUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="student-profile-index"]', { timeout: 15000 });
    await page.waitForTimeout(1000);

    const coursesReqs = countReq(/\/api\/teacher\/courses$/);
    const classesReqs = countReq(new RegExp(`/api/teacher/courses/${course1Id}/classes$`));
    const analyticsReqs = countReq(new RegExp(`/api/teacher/classes/${class1AId}/analytics(\\?|$)`));
    evidence.requestCounts.s05_directNoDays = { coursesReqs, classesReqs, analyticsReqs };
    const urlS5 = new URL(page.url());
    evidence.shots.s05 = await shot(page, '05-direct-no-days.png');
    assert(
      'S05_direct_no_days_single_mount_no_dup_requests_and_keep_section',
      coursesReqs >= 1 && coursesReqs <= 2
      && classesReqs === 1
      && analyticsReqs === 1
      && urlS5.searchParams.get('section') === 'analytics'
      && urlS5.searchParams.get('classId') === class1AId,
      JSON.stringify({ coursesReqs, classesReqs, analyticsReqs, url: page.url() }),
    );

    // 标记 TeacherPage 根节点 DOM 引用，验证后续查询参数变化不会卸载重建整页
    await page.evaluate(() => {
      const el = document.querySelector('.app-page');
      if (el) el.__e2eTeacherMountTag = 'mounted-once';
    });

    // 场景 6：修改统计天数时保持正确页签（且不把 section=analytics 覆盖丢失）
    await page.click('label:has-text("近 7 天")');
    await page.waitForTimeout(800);
    const urlS6 = new URL(page.url());
    const mountAliveAfterDays = await page.evaluate(() => document.querySelector('.app-page')?.__e2eTeacherMountTag === 'mounted-once');
    // 同时验证切换学情子视图（学生个体画像 -> 班级整体学情）不丢 courseId / classId / section
    await page.click('text=学生个体画像与逐题改判');
    await page.waitForTimeout(400);
    const urlS6Sub = new URL(page.url());
    await page.click('text=班级整体学情与图谱溯因');
    await page.waitForSelector('[data-testid="student-profile-index"]', { timeout: 10000 });
    evidence.shots.s06 = await shot(page, '06-days-7-preserved.png');
    assert(
      'S06_change_days_and_subtab_preserves_section_and_context',
      urlS6.searchParams.get('section') === 'analytics'
      && urlS6.searchParams.get('days') === '7'
      && mountAliveAfterDays
      && urlS6Sub.searchParams.get('section') === 'analytics'
      && urlS6Sub.searchParams.get('courseId') === course1Id
      && urlS6Sub.searchParams.get('classId') === class1AId,
      JSON.stringify({ urlS6: urlS6.toString(), urlS6Sub: urlS6Sub.toString(), mountAliveAfterDays }),
    );

    // 场景 7：浏览器前进、后退
    await page.click('.ant-tabs-tab:has-text("② 资料与教案备课")');
    await page.waitForSelector('[data-testid="teacher-materials-panel"]', { timeout: 10000 });
    await page.click('.ant-tabs-tab:has-text("③ 作业布置与批改")');
    await page.waitForSelector(`text=方程随堂测_${suffix}`, { timeout: 10000 });

    await page.goBack({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="teacher-materials-panel"]', { timeout: 10000 });
    const urlBack1 = new URL(page.url()).searchParams.get('section');

    await page.goForward({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`text=方程随堂测_${suffix}`, { timeout: 10000 });
    const urlFwd1 = new URL(page.url()).searchParams.get('section');

    await page.goBack({ waitUntil: 'domcontentloaded' });
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="student-profile-index"]', { timeout: 10000 });
    const urlBackToAnalytics = new URL(page.url()).searchParams.get('section');
    assert(
      'S07_browser_back_and_forward',
      urlBack1 === 'prep' && urlFwd1 === 'assignments' && urlBackToAnalytics === 'analytics',
      JSON.stringify({ urlBack1, urlFwd1, urlBackToAnalytics }),
    );

    // 场景 8：学生档案抽屉正常打开与关闭（观察 2s 不自动消失）+ 切换班级清理抽屉与脏状态
    const stuRow = page.locator('[data-testid="student-profile-index"] tr', { hasText: '张弱项' });
    await stuRow.locator('button:has-text("个人档案")').first().click();
    const drawer = page.locator('.ant-drawer-content-wrapper:visible').last();
    await drawer.waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForTimeout(2200);
    const stillVisible2s = await drawer.isVisible();
    const drawerText = stillVisible2s ? await drawer.innerText() : '';
    evidence.shots.s08 = await shot(page, '08-student-drawer-2s.png');
    assert(
      'S08a_student_drawer_stays_open_2s',
      stillVisible2s && drawerText.includes('张弱项'),
      `visible=${stillVisible2s}`,
    );
    await drawer.locator('.ant-drawer-close').first().click();
    await page.waitForTimeout(400);
    const closedCleanly = !(await drawer.isVisible());
    assert('S08b_student_drawer_closes_cleanly', closedCleanly);

    // 切换班级（一班 -> 二班），验证上一个班级的学生数据、筛选与状态立即被清理
    await page.locator('.ant-tabs-tabpane-active .ant-segmented-item:has-text("需干预")').first().click();
    const classSelect = page.locator('.ant-tabs-tabpane-active .ant-select-selector', { hasText: '一班' }).first();
    await classSelect.click();
    await page.locator('.ant-select-item-option-content', { hasText: '二班' }).first().click();
    await page.waitForSelector('.ant-tabs-tabpane-active :text("本班暂无学生成绩记录")', { timeout: 10000 });
    const activePaneTextAfterSwitch = await page.locator('.ant-tabs-tabpane-active').first().innerText();
    assert(
      'S08c_switch_class_resets_stale_student_data',
      !activePaneTextAfterSwitch.includes('张弱项') && activePaneTextAfterSwitch.includes('本班暂无学生成绩记录'),
    );
    // 切回一班
    await page.locator('.ant-tabs-tabpane-active .ant-select-selector', { hasText: '二班' }).first().click();
    await page.locator('.ant-select-item-option-content', { hasText: '一班' }).first().click();
    await page.locator('[data-testid="student-profile-index"]').getByText('张弱项').first().waitFor({ state: 'visible', timeout: 10000 });

    // 场景 9：题库搜索按 Enter 后保持焦点（activeElement 仍为搜索框，不卸载重建）
    await page.click('.ant-tabs-tab:has-text("② 资料与教案备课")');
    await page.waitForSelector('[data-testid="teacher-materials-panel"]', { timeout: 10000 });
    await page.click('text=课程题库与评分点');
    await page.waitForSelector('[data-testid="question-bank-panel"]', { timeout: 10000 });
    await page.waitForSelector('text=求解方程 2x - 6 = 0 的解是？', { timeout: 10000 });

    const searchSel = '[data-testid="question-bank-panel"] input[placeholder="搜索题干或知识点"]';
    await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const pg = document.querySelector('.app-page');
      if (inp) inp.__e2eSearchTag = 'same-input';
      if (pg) pg.__e2ePageTag = 'same-page';
    }, searchSel);

    resetReqLog();
    const searchInput = page.locator(searchSel);
    await searchInput.click();
    await searchInput.fill('方程');
    await searchInput.press('Enter');
    await page.waitForTimeout(800);

    const qbSearchReqs = countReq(new RegExp(`/api/teacher/courses/${course1Id}/questions`));
    const focusInfo = await page.evaluate((sel) => {
      const inp = document.querySelector(sel);
      const pg = document.querySelector('.app-page');
      return {
        isActive: document.activeElement === inp,
        sameInput: inp?.__e2eSearchTag === 'same-input',
        samePage: pg?.__e2ePageTag === 'same-page',
        value: inp?.value,
      };
    }, searchSel);
    const qbBody = await page.locator('[data-testid="question-bank-panel"]').innerText();
    evidence.requestCounts.s09_qbSearch = { qbSearchReqs };
    evidence.domChecks.s09_focusInfo = focusInfo;
    evidence.shots.s09 = await shot(page, '09-qb-search-focus.png');
    assert(
      'S09_qb_enter_keeps_focus_no_remount_single_request',
      focusInfo.isActive
      && focusInfo.sameInput
      && focusInfo.samePage
      && qbSearchReqs === 1
      && qbBody.includes('求解方程')
      && !qbBody.includes('函数斜率'),
      JSON.stringify({ focusInfo, qbSearchReqs }),
    );

    // 场景 10：定向发布弹窗已选学生不会意外重置 + 切换课程不残留旧课程数据
    await page.click('.ant-tabs-tab:has-text("⑤ 讲评方案与补测")');
    await page.waitForSelector('button:has-text("生成讲评方案")', { timeout: 10000 });
    await page.click('button:has-text("生成讲评方案")');
    await page.waitForSelector('button:has-text("一键发布为补弱作业")', { timeout: 15000 });
    await page.click('button:has-text("一键发布为补弱作业")');
    await page.waitForSelector('[data-testid="remedial-target-mode"]', { timeout: 10000 });
    await page.click('text=仅分层派发给失分');
    await page.waitForSelector('[data-testid="remedial-target-students"]', { timeout: 10000 });

    const modal = page.locator('.ant-modal').last();
    const stuCheckbox = modal.locator('[data-testid="remedial-target-students"] input[type="checkbox"]').first();
    const checkedBefore = await stuCheckbox.isChecked();
    await modal.locator('input[maxlength="80"]').fill(`讲评补弱_${suffix}`);
    await page.waitForTimeout(500);
    const targetedRadio = modal.locator('[data-testid="remedial-target-mode"] input[type="radio"][value="targeted"]');
    const checkedAfter = await stuCheckbox.isChecked();
    const targetedAfter = await targetedRadio.isChecked();
    evidence.shots.s10 = await shot(page, '10-targeted-modal-preserved.png');
    assert(
      'S10a_targeted_modal_keeps_selected_students',
      checkedBefore && checkedAfter && targetedAfter,
      JSON.stringify({ checkedBefore, checkedAfter, targetedAfter }),
    );
    await modal.locator('.ant-modal-close').first().click();
    await page.waitForSelector('.ant-modal-wrap', { state: 'hidden', timeout: 8000 });

    // 验证切换课程后（Course 1 -> Course 2），不残留 Course 1 数据
    const courseSelect = page.locator('.ant-select:has([aria-label="当前课程"])').first();
    await courseSelect.click();
    await page.locator('.ant-select-item-option-content', { hasText: `大学物理_${suffix}` }).first().click();
    await page.locator('[data-testid="review-plan-panel"]').getByText('物理一班').first().waitFor({ state: 'visible', timeout: 10000 });
    const c2Body = await page.locator('[data-testid="review-plan-panel"]').innerText();
    assert(
      'S10b_switch_course_no_stale_data',
      !c2Body.includes('张弱项') && !c2Body.includes('求解方程'),
    );

    // 切回 Course 1 继续 F-03 真实 UI PPTX 上传、建页、预览验收
    await courseSelect.click();
    await page.locator('.ant-select-item-option-content', { hasText: `高等数学_${suffix}` }).first().click();
    await page.locator('[data-testid="review-plan-panel"]').getByText('一班').first().waitFor({ state: 'visible', timeout: 10000 });

    // F-03：教师资料面板真实 UI 上传 3 页彩色 PPTX -> 点击「建立页面索引」-> 观察成功（3 页）-> 原页预览红/绿/蓝 + 上下限
    await page.click('.ant-tabs-tab:has-text("② 资料与教案备课")');
    await page.locator('.ant-tabs-tabpane-active .ant-segmented-item:has-text("课程资料与知识库")').first().click();
    await page.waitForSelector('[data-testid="teacher-materials-panel"]', { timeout: 10000 });
    await page.waitForSelector('[data-testid="teacher-materials-panel"] input[type="file"]', { state: 'attached', timeout: 10000 });

    const fileInput = page.locator('[data-testid="teacher-materials-panel"] input[type="file"]').first();
    const acceptAttr = (await fileInput.getAttribute('accept')) || '';
    const hintText = await page.locator('[data-testid="teacher-materials-panel"] .ant-upload-hint').innerText();
    evidence.domChecks.f03_accept = acceptAttr;
    assert(
      'F03_1_accept_and_hint_cover_backend_formats',
      ['.pptx', '.ppt', '.docx', '.doc', '.pdf', '.txt', '.md', '.jpg', '.png'].every((ext) => acceptAttr.includes(ext))
      && hintText.includes('PPTX'),
      `accept=${acceptAttr}`,
    );

    resetReqLog();
    await fileInput.setInputFiles(PPTX_PATH);
    await page.waitForSelector(`[data-testid="teacher-materials-panel"] td:has-text("${PPTX_BASENAME}")`, { timeout: 30000 });
    const pendingRowText = await page.locator('[data-testid="teacher-materials-panel"] tr', { hasText: PPTX_BASENAME }).first().innerText();
    evidence.shots.f03_uploaded = await shot(page, '11-pptx-uploaded-pending.png');
    assert(
      'F03_2_pptx_uploaded_shows_pending_page_index',
      pendingRowText.includes('已就绪') && pendingRowText.includes('待处理'),
      pendingRowText,
    );

    await page.click('[data-testid="btn-build-page-index"]');
    await page.waitForFunction(
      (fname) => {
        const row = Array.from(document.querySelectorAll('[data-testid="teacher-materials-panel"] tr'))
          .find((tr) => tr.textContent && tr.textContent.includes(fname));
        return Boolean(row && row.textContent.includes('成功（3 页）'));
      },
      PPTX_BASENAME,
      { timeout: 60000 },
    );
    const readyRowText = await page.locator('[data-testid="teacher-materials-panel"] tr', { hasText: PPTX_BASENAME }).first().innerText();
    const bannerText = await page.locator('[data-testid="page-index-status-banner"]').innerText();
    const buildReqs = countReq(/\/api\/knowledge\/.*\/pages\/build/);
    const statusReqs = countReq(/\/api\/knowledge\/.*\/pages\/status/);
    evidence.requestCounts.f03_pageIndex = { buildReqs, statusReqs };
    evidence.shots.f03_ready = await shot(page, '12-pptx-page-index-ready.png');
    assert(
      'F03_3_build_page_index_succeeds_3_pages',
      readyRowText.includes('成功（3 页）') && bannerText.includes('3 页') && buildReqs >= 1 && statusReqs >= 1,
      `${readyRowText} | banner=${bannerText}`,
    );

    // 打开原页预览
    const pptxRow = page.locator('[data-testid="teacher-materials-panel"] tr', { hasText: PPTX_BASENAME }).first();
    await pptxRow.locator('button:has-text("原页预览")').click();
    await page.waitForSelector('[data-testid="textbook-page-drawer"]', { timeout: 10000 });
    await page.waitForSelector('[data-testid="textbook-page-image"]', { timeout: 15000 });

    const prevBtn = page.locator('[data-testid="textbook-prev-page"]');
    const nextBtn = page.locator('[data-testid="textbook-next-page"]');

    // 第 1 页：红 + 上一页禁用 + 下一页可用
    const p1Color = await analyzeImageColor(page, '[data-testid="textbook-page-image"]');
    const p1PrevDisabled = await prevBtn.isDisabled();
    const p1NextDisabled = await nextBtn.isDisabled();
    const p1PageAttr = await page.locator('[data-testid="textbook-page-drawer"]').getAttribute('data-page');
    evidence.shots.f03_p1 = await shot(page, '13-pptx-preview-page1-red.png');
    assert(
      'F03_4_preview_page1_red_and_lower_bound',
      p1PageAttr === '1'
      && p1PrevDisabled
      && !p1NextDisabled
      && p1Color
      && p1Color.redPixels > p1Color.greenPixels
      && p1Color.redPixels > p1Color.bluePixels,
      JSON.stringify({ p1PageAttr, p1PrevDisabled, p1NextDisabled, p1Color }),
    );

    // 第 2 页：绿
    await nextBtn.click();
    await page.waitForFunction(
      (prevSrc) => {
        const d = document.querySelector('[data-testid="textbook-page-drawer"]');
        const img = document.querySelector('[data-testid="textbook-page-image"]');
        return d?.getAttribute('data-page') === '2' && img && img.complete && img.src !== prevSrc;
      },
      p1Color.src,
      { timeout: 10000 },
    );
    const p2Color = await analyzeImageColor(page, '[data-testid="textbook-page-image"]');
    evidence.shots.f03_p2 = await shot(page, '14-pptx-preview-page2-green.png');
    assert(
      'F03_5_preview_page2_green',
      p2Color && p2Color.greenPixels > p2Color.redPixels && p2Color.greenPixels > p2Color.bluePixels,
      JSON.stringify(p2Color),
    );

    // 第 3 页：蓝 + 下一页禁用（上限）+ 上一页可用
    await nextBtn.click();
    await page.waitForFunction(
      (prevSrc) => {
        const d = document.querySelector('[data-testid="textbook-page-drawer"]');
        const img = document.querySelector('[data-testid="textbook-page-image"]');
        return d?.getAttribute('data-page') === '3' && img && img.complete && img.src !== prevSrc;
      },
      p2Color.src,
      { timeout: 10000 },
    );
    const p3Color = await analyzeImageColor(page, '[data-testid="textbook-page-image"]');
    const p3PrevDisabled = await prevBtn.isDisabled();
    const p3NextDisabled = await nextBtn.isDisabled();
    evidence.shots.f03_p3 = await shot(page, '15-pptx-preview-page3-blue.png');
    assert(
      'F03_6_preview_page3_blue_and_upper_bound',
      !p3PrevDisabled
      && p3NextDisabled
      && p3Color
      && p3Color.bluePixels > p3Color.redPixels
      && p3Color.bluePixels > p3Color.greenPixels,
      JSON.stringify({ p3PrevDisabled, p3NextDisabled, p3Color }),
    );

    // 往回翻一页回到第 2 页
    await prevBtn.click();
    await page.waitForFunction(
      () => document.querySelector('[data-testid="textbook-page-drawer"]')?.getAttribute('data-page') === '2',
      null,
      { timeout: 10000 },
    );
    await page.locator('.ant-drawer-content-wrapper:visible .ant-drawer-close').first().click();

    assert('Z1_zero_page_errors', pageErrors.length === 0, JSON.stringify(pageErrors));
    assert('Z2_zero_forbidden_llm_requests', forbiddenRequests.length === 0, JSON.stringify(forbiddenRequests));

    const summary = { ok: true, results, evidence };
    fs.writeFileSync(path.join(SHOT_DIR, 'e2e-summary.json'), JSON.stringify(summary, null, 2), 'utf-8');
    console.log('\n=== E2E ALL PASSED ===');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('\n=== E2E FAILED ===');
  console.error(err);
  process.exit(1);
});
