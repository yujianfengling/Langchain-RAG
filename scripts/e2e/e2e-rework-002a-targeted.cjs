/* eslint-disable no-console */
/**
 * Rework Batch 002-A 隔离真实浏览器 E2E 验收（Playwright + 系统 Microsoft Edge）
 *
 * 覆盖 P2-14 / P2-12 / P1-06 / P2-06 核心用户流程：
 * 1. 创建课程、班级、3 名学生（A 薄弱、B 已掌握、C 未受邀/未作答），将首次作业派发给 A & B：A 答错、B 答对、C 不在派发范围；
 * 2. 教师端「讲评方案与补测」生成方案（common），打开发布弹窗切到「仅分层派发」：
 *    - 验证 A 被默认勾选、B 不在推荐名单；
 *    - 验证修改标题与预计用时不会重置已选模式与勾选状态（P2-12）；
 *    - 核对弹窗提示文案已精准更新为「已选定的 1 名目标学生」；
 *    - 仅面向 A 发布定向补弱作业；
 * 3. 学生端浏览器与接口隔离验收：
 *    - 学生 A 在 `/student/assignments` 看到该定向补弱作业，且 A 获取的作业列表/详情接口响应不含 B/C 的 user_id；
 *    - 学生 C 在 `/student/assignments` 列表上看不到该定向作业，深链打开提示未找到，直连 `/api/student/assignments/{id}` 返回 403；
 * 4. 教师端档案与学情口径验收：
 *    - B、C 的个人档案（API 与界面抽屉）不包含 A 的定向补弱作业，无虚假 `unanswered_count`；
 *    - 筛选该定向补弱作业后，班级学情参与分母严格为 1 人（API 与界面「0 / 1 人」一致）；
 * 5. 学生与教师页面均挂载禁止自动调用请求监听器（`/api/tutor/stream`、`/api/quiz/variant`），全程零触发、零运行时报错。
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8014';
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(require('os').tmpdir(), 'rag-rework-002a-e2e-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function assert(name, cond, detail = '') {
  const status = cond ? 'PASS' : 'FAIL';
  results.push({ name, status, detail });
  console.log(`[${status}] ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) throw new Error(`Assertion failed: ${name} ${detail}`);
}

async function api(urlPath, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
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
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: true });
}

(async () => {
  const suffix = Math.random().toString(36).slice(2, 7);
  const pass = 'Pass12345!';
  const tUser = process.env.E2E_TEACHER_USER;
  const tokT = process.env.E2E_TEACHER_TOKEN;
  assert('A0_teacher_token_provided', Boolean(tUser && tokT));

  const userA = `rw002a_a_${suffix}`;
  const userB = `rw002a_b_${suffix}`;
  const userC = `rw002a_c_${suffix}`;
  const regA = await api('/api/auth/register', { method: 'POST', body: { username: userA, password: pass, display_name: '薄弱甲' } });
  const regB = await api('/api/auth/register', { method: 'POST', body: { username: userB, password: pass, display_name: '掌握乙' } });
  const regC = await api('/api/auth/register', { method: 'POST', body: { username: userC, password: pass, display_name: '未派发丙' } });
  assert('A1_register_3_students', regA.status === 200 && regB.status === 200 && regC.status === 200);
  const stuAId = regA.json.data.id;
  const stuBId = regB.json.data.id;
  const stuCId = regC.json.data.id;

  const loginA = await api('/api/auth/login', { method: 'POST', body: { username: userA, password: pass } });
  const loginB = await api('/api/auth/login', { method: 'POST', body: { username: userB, password: pass } });
  const loginC = await api('/api/auth/login', { method: 'POST', body: { username: userC, password: pass } });
  const tokA = loginA.json.data.token;
  const tokB = loginB.json.data.token;
  const tokC = loginC.json.data.token;

  // 1) 创建课程、班级并让 A、B、C 三名学生入班
  const courseRes = await api('/api/teacher/courses', {
    method: 'POST',
    token: tokT,
    body: { title: `分层隔离验收课_${suffix}`, description: 'Rework 002-A 定向派发与隔离 E2E' },
  });
  assert('A2_create_course', courseRes.status === 200 && Boolean(courseRes.json?.data?.id));
  const courseId = courseRes.json.data.id;

  const clsRes = await api(`/api/teacher/courses/${courseId}/classes`, {
    method: 'POST',
    token: tokT,
    body: { name: '试点一班' },
  });
  assert('A3_create_class', clsRes.status === 200);
  const classObj = clsRes.json.data;
  const classId = classObj.id;

  const jA = await api('/api/student/courses/join', { method: 'POST', token: tokA, body: { code: classObj.join_code } });
  const jB = await api('/api/student/courses/join', { method: 'POST', token: tokB, body: { code: classObj.join_code } });
  const jC = await api('/api/student/courses/join', { method: 'POST', token: tokC, body: { code: classObj.join_code } });
  assert('A4_all_3_students_joined', jA.status === 200 && jB.status === 200 && jC.status === 200);

  // 2) 录题并向 A、B 发布首次测试（C 未受派发 / 未作答）；A 答错、B 答对
  const qRes = await api(`/api/teacher/courses/${courseId}/questions`, {
    method: 'POST',
    token: tokT,
    body: {
      knowledge_point: '去括号法则',
      type: 'single_choice',
      question: '化简 -(m - 5) 的结果是？',
      options: ['-m + 5', '-m - 5', 'm - 5', 'm + 5'],
      answer: 'A',
      explanation: '括号前为负号，去括号后括号内各项变号。',
      full_score: 2,
    },
  });
  assert('A5_create_question', qRes.status === 200);
  const q1 = qRes.json.data;

  const asg1Res = await api(`/api/teacher/courses/${courseId}/assignments`, {
    method: 'POST',
    token: tokT,
    body: {
      class_id: classId,
      title: `前置诊断测_${suffix}`,
      question_ids: [q1.id],
      target_student_ids: [stuAId, stuBId],
    },
  });
  assert('A6_create_initial_assignment_for_AB', asg1Res.status === 200);
  const asg1 = asg1Res.json.data;
  const pub1 = await api(`/api/teacher/assignments/${asg1.id}/publish`, { method: 'POST', token: tokT });
  assert('A7_publish_initial_assignment', pub1.status === 200);

  const taskA = (await api(`/api/student/assignments/${asg1.id}`, { token: tokA })).json.data.my_tasks[0].id;
  const taskB = (await api(`/api/student/assignments/${asg1.id}`, { token: tokB })).json.data.my_tasks[0].id;
  const ansA = await api('/api/quiz/answer', {
    method: 'POST',
    token: tokA,
    body: { question_id: q1.id, user_answer: 'B', source_task_id: taskA, client_token: `rw-a-${suffix}` },
  });
  const ansB = await api('/api/quiz/answer', {
    method: 'POST',
    token: tokB,
    body: { question_id: q1.id, user_answer: 'A', source_task_id: taskB, client_token: `rw-b-${suffix}` },
  });
  assert('A8_A_wrong_B_right', ansA.status === 200 && ansA.json.data.is_correct === false && ansB.status === 200 && ansB.json.data.is_correct === true);

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const consoleErrors = [];
  const forbiddenRequests = [];

  const attachWatchers = (page, roleTag) => {
    page.on('pageerror', (err) => consoleErrors.push(`${roleTag}:${String(err)}`));
    page.on('request', (req) => {
      const u = req.url();
      if (u.includes('/api/tutor/stream') || u.includes('/api/quiz/variant')) {
        forbiddenRequests.push(`${roleTag}:${u}`);
      }
    });
  };

  try {
    // 3) 教师端 UI：生成 common 讲评方案 → 打开弹窗 → 切 targeted → 验证 A 勾选 & B 不在推荐名单 → 改标题/分钟数不重置勾选 → 发布给 A
    const teaCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await teaCtx.addInitScript((tk) => { localStorage.setItem('edu_user_token', tk); }, tokT);
    const teaPage = await teaCtx.newPage();
    attachWatchers(teaPage, 'teacher');

    await teaPage.goto(
      `${BASE}/teacher?courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classId)}&assignmentId=${encodeURIComponent(asg1.id)}&section=review`,
      { waitUntil: 'domcontentloaded' },
    );
    await teaPage.waitForSelector('button:has-text("生成讲评方案")', { timeout: 15000 });
    await teaPage.click('button:has-text("生成讲评方案")');
    await teaPage.waitForSelector('button:has-text("一键发布为补弱作业")', { timeout: 15000 });
    await teaPage.click('button:has-text("一键发布为补弱作业")');
    await teaPage.waitForSelector('[data-testid="remedial-target-mode"]', { timeout: 10000 });

    await teaPage.click('text=仅分层派发给失分');
    await teaPage.waitForSelector('[data-testid="remedial-target-students"]', { timeout: 8000 });

    const targetBoxText = await teaPage.locator('[data-testid="remedial-target-students"]').innerText();
    const chkA = teaPage.locator(`[data-testid="remedial-target-students"] input[type="checkbox"][value="${stuAId}"]`);
    const chkB = teaPage.locator(`[data-testid="remedial-target-students"] input[type="checkbox"][value="${stuBId}"]`);
    assert('B1_A_checked_and_B_absent_in_targeted_modal',
      targetBoxText.includes('薄弱甲')
      && !targetBoxText.includes('掌握乙')
      && (await chkA.isChecked())
      && (await chkB.count()) === 0,
      targetBoxText);

    // P2-12: 修改作业标题与预计用时，不得重置 targeted 模式与 A 的勾选状态
    const customTitle = `精准补弱_甲_${suffix}`;
    const modal = teaPage.locator('.ant-modal').last();
    await modal.locator('input[maxlength="80"]').fill(customTitle);
    const minInput = modal.locator('.ant-input-number-input').first();
    await minInput.fill('35');
    await minInput.press('Tab');

    const targetedRadio = teaPage.locator(`[data-testid="remedial-target-mode"] input[type="radio"][value="targeted"]`);
    const modalAlertText = await modal.locator('.ant-alert-message').first().innerText();
    assert('B2_editing_title_and_minutes_preserves_targeted_selection_and_copy',
      (await targetedRadio.isChecked())
      && (await chkA.isChecked())
      && modalAlertText.includes('已选定的 1 名目标学生'),
      modalAlertText);
    await shot(teaPage, 'rw002a-01-targeted-modal-preserved.png');

    await teaPage.click('button:has-text("确认发布并下发任务")');
    await teaPage.waitForSelector('.ant-modal-wrap', { state: 'hidden', timeout: 10000 });

    // 通过 API 获取刚刚发布的定向补弱作业对象
    const teaAsgsRes = await api(`/api/teacher/courses/${courseId}/assignments?class_id=${encodeURIComponent(classId)}`, { token: tokT });
    assert('B3_teacher_assignments_loaded', teaAsgsRes.status === 200);
    const remAsg = (teaAsgsRes.json.data.assignments || []).find((a) => a.title === customTitle);
    assert('B4_targeted_remedial_created_for_A_only',
      Boolean(remAsg)
      && Array.isArray(remAsg.target_student_ids)
      && remAsg.target_student_ids.length === 1
      && remAsg.target_student_ids[0] === stuAId,
      JSON.stringify(remAsg?.target_student_ids));

    // 4) 学生 A 真实浏览器验收：看到定向作业，且 API 不含其他学生 ID
    const stuACtx = await browser.newContext({ viewport: { width: 1366, height: 860 }, locale: 'zh-CN' });
    await stuACtx.addInitScript((tk) => { localStorage.setItem('edu_user_token', tk); }, tokA);
    const stuAPage = await stuACtx.newPage();
    attachWatchers(stuAPage, 'studentA');

    await stuAPage.goto(`${BASE}/student/assignments`, { waitUntil: 'domcontentloaded' });
    await stuAPage.waitForSelector(`text=${customTitle}`, { timeout: 15000 });
    await shot(stuAPage, 'rw002a-02-student-a-sees-targeted.png');

    const stuAListApi = await api('/api/student/assignments', { token: tokA });
    const stuADetailApi = await api(`/api/student/assignments/${remAsg.id}`, { token: tokA });
    const leakText = `${stuAListApi.text}\n${stuADetailApi.text}`;
    assert('C1_student_A_sees_targeted_and_no_other_student_ids_in_api',
      stuAListApi.status === 200
      && stuADetailApi.status === 200
      && !leakText.includes(stuBId)
      && !leakText.includes(stuCId));

    // 5) 学生 C 真实浏览器验收：列表上看不到定向作业，深链被提示未找到，直连 API 返回 403
    const stuCCtx = await browser.newContext({ viewport: { width: 1366, height: 860 }, locale: 'zh-CN' });
    await stuCCtx.addInitScript((tk) => { localStorage.setItem('edu_user_token', tk); }, tokC);
    const stuCPage = await stuCCtx.newPage();
    attachWatchers(stuCPage, 'studentC');

    await stuCPage.goto(`${BASE}/student/assignments`, { waitUntil: 'domcontentloaded' });
    await stuCPage.waitForSelector('text=老师布置的作业', { timeout: 15000 });
    const cBodyText = await stuCPage.locator('body').innerText();
    assert('C2_student_C_does_not_see_targeted_in_ui', !cBodyText.includes(customTitle));

    await stuCPage.goto(`${BASE}/student/assignments?assignment=${encodeURIComponent(remAsg.id)}`, { waitUntil: 'domcontentloaded' });
    await stuCPage.waitForSelector('text=没有找到这份作业', { timeout: 10000 });
    const cDirectApi = await api(`/api/student/assignments/${remAsg.id}`, { token: tokC });
    assert('C3_student_C_gets_403_on_direct_api', cDirectApi.status === 403, `status=${cDirectApi.status}`);
    await shot(stuCPage, 'rw002a-03-student-c-isolated.png');

    // 6) 教师端学生个人档案（B & C 无虚假 unanswered_count）与学情分母（严格 = 1）
    const profB = await api(`/api/teacher/classes/${classId}/students/${stuBId}/profile`, { token: tokT });
    const profC = await api(`/api/teacher/classes/${classId}/students/${stuCId}/profile`, { token: tokT });
    assert('D1_teacher_profile_B_and_C_exclude_targeted_assignment',
      profB.status === 200
      && profC.status === 200
      && !(profB.json.data.history || []).some((h) => h.assignment_id === remAsg.id)
      && !(profC.json.data.history || []).some((h) => h.assignment_id === remAsg.id));

    const anRem = await api(`/api/teacher/classes/${classId}/analytics?assignment_id=${encodeURIComponent(remAsg.id)}`, { token: tokT });
    assert('D2_analytics_denominator_equals_1',
      anRem.status === 200
      && anRem.json.data.participation.student_count === 1
      && anRem.json.data.task_completion.total === 1
      && anRem.json.data.score_summary.unanswered_count === 1,
      JSON.stringify(anRem.json?.data?.participation));

    await teaPage.goto(
      `${BASE}/teacher?courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classId)}&assignmentId=${encodeURIComponent(remAsg.id)}&section=analytics`,
      { waitUntil: 'domcontentloaded' },
    );
    await teaPage.waitForSelector('text=0 / 1 人', { timeout: 15000 });

    // 打开学生 B 的个人档案抽屉，确认历次作业成绩中不出现 A 的定向补弱作业
    // 注：App.tsx 当前对 /teacher 仍保留 location.pathname + location.search 作为 routeKey，
    // 缺少 days=30 时首帧会补写参数并重建 TeacherPage（已记入第 18 号报告风险清单待第四阶段统一治理）。
    await teaPage.goto(
      `${BASE}/teacher?courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classId)}&section=analytics&days=30`,
      { waitUntil: 'domcontentloaded' },
    );
    await teaPage.waitForSelector('[data-testid="class-ranking"]', { timeout: 15000 });
    await teaPage.locator('[data-testid="class-ranking"] tr', { hasText: '掌握乙' }).locator('button:has-text("个人档案")').click();
    await teaPage.waitForSelector('[data-testid="student-profile-drawer"]', { timeout: 10000 });
    await teaPage.waitForSelector('text=② 历次正式作业成绩', { timeout: 10000 });
    const profDrawerText = await teaPage.locator('[data-testid="student-profile-drawer"]').innerText();
    assert('D3_student_B_profile_drawer_has_no_targeted_assignment', !profDrawerText.includes(customTitle));
    await shot(teaPage, 'rw002a-04-teacher-profile-and-analytics.png');

    assert('F1_zero_forbidden_requests', forbiddenRequests.length === 0, forbiddenRequests.join(','));
    const unexpectedErrors = consoleErrors.filter((e) => !e.includes('favicon'));
    assert('F2_zero_runtime_page_errors', unexpectedErrors.length === 0, unexpectedErrors.join(' | '));

    console.log(`\nREWORK 002-A E2E SUMMARY: ${results.filter((r) => r.status === 'PASS').length} PASS / ${results.filter((r) => r.status === 'FAIL').length} FAIL`);
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('REWORK 002-A E2E FAILED:', err);
  process.exit(1);
});
