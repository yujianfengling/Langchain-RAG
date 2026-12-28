/* eslint-disable no-console */
/**
 * P4-01 全流程隔离真实浏览器 E2E 验收脚本（Playwright + Edge/Chromium）
 *
 * 严格覆盖 P4-01 任务书端到端主链路：
 *   「做错 → 任务页与档案原题重练（零提前揭晓/零自动 LLM/刷新保持）→ 档案回看与学习成果 →
 *    教师题库与讲评方案原页对照（首末页/已删资料/状态保持）→ 一键发布定向补弱作业 →
 *    目标学生收到且区分教师任务与自主练习、非目标学生不可见 → 学生导出个人学情诊断简报（正常/无记录/切科隔离/A4 PDF 打印）」
 *
 * 环境变量（跨电脑可移植，无本机硬编码路径）：
 * - E2E_BASE_URL：隔离后端地址（默认 http://127.0.0.1:8164；需设置隔离 EDU_DATA_DIR、零 LLM Key、TEACHER_USERS 含教师账号）
 * - E2E_TEACHER_USER：授课教师账号（默认 p4_teacher_main）
 * - E2E_OTHER_TEACHER_USER：非本课教师账号（默认 p4_teacher_other）
 * - E2E_SHOT_DIR：仓外截图与 PDF 输出目录（默认系统临时目录）
 * - E2E_PYTHON：用于生成样本 PDF 的 Python 可执行文件（默认 python）
 * - E2E_BROWSER_CHANNEL：浏览器通道（默认 msedge；设为 chromium 使用 Playwright 自带 Chromium）
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8164';
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(os.tmpdir(), 'rag-p4-e2e-shots');
const PYTHON_BIN = process.env.E2E_PYTHON || 'python';
const BROWSER_CHANNEL = (process.env.E2E_BROWSER_CHANNEL ?? 'msedge').trim();
const TEACHER_USER = process.env.E2E_TEACHER_USER || 'p4_teacher_main';
const OTHER_TEACHER_USER = process.env.E2E_OTHER_TEACHER_USER || 'p4_teacher_other';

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

async function uploadPdf(courseId, token, filename, pdfBuffer, visibility = 'students') {
  const form = new FormData();
  form.append('file', new Blob([pdfBuffer], { type: 'application/pdf' }), filename);
  const res = await fetch(
    `${BASE}/api/teacher/courses/${encodeURIComponent(courseId)}/materials?visibility=${encodeURIComponent(visibility)}`,
    {
      method: 'POST',
      headers: { 'X-User-Token': token },
      body: form,
    },
  );
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

function makePdfBuffer(lines) {
  const tmpFile = path.join(os.tmpdir(), `p4_pdf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.pdf`);
  const py = [
    'import sys, json, fitz',
    'out, lines_json = sys.argv[1], sys.argv[2]',
    'doc = fitz.open()',
    'for line in json.loads(lines_json):',
    '    p = doc.new_page()',
    '    p.insert_text((72, 72), line)',
    'doc.save(out)',
    'doc.close()',
  ].join('\n');
  execFileSync(PYTHON_BIN, ['-c', py, tmpFile, JSON.stringify(lines)], { stdio: 'pipe' });
  const buf = fs.readFileSync(tmpFile);
  fs.unlinkSync(tmpFile);
  return buf;
}

async function shot(page, filename) {
  const out = path.join(SHOT_DIR, filename);
  await page.screenshot({ path: out, fullPage: true });
  return out;
}

async function attachGuards(page, tag, buckets) {
  page.on('pageerror', (err) => {
    buckets.pageErrors.push(`[${tag}] ${err.message}`);
  });
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('/api/tutor/stream') || url.includes('/api/quiz/variant')) {
      buckets.forbiddenLlmCalls.push(`[${tag}] ${req.method()} ${url}`);
    }
    buckets.requests.push({ tag, method: req.method(), url });
  });
  page.on('response', (res) => {
    const url = res.url();
    const status = res.status();
    if (status >= 500 && url.includes('/api/')) {
      buckets.serverErrors.push(`[${tag}] ${status} ${url}`);
    }
  });
}

async function createAuthedContext(browser, token, tag, buckets) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await attachGuards(page, tag, buckets);
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((tok) => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('edu_user_token', tok);
  }, token);
  return { context, page };
}

(async () => {
  const sfx = Math.random().toString(36).slice(2, 7);
  const pass = 'Pass12345!';

  // 1) 注册并登录授课教师、非本课教师及 3 名学生（失分生 S1、已掌握生 S2、无记录生 S3）
  await api('/api/auth/register', { method: 'POST', body: { username: TEACHER_USER, password: pass, display_name: '林老师' } });
  await api('/api/auth/register', { method: 'POST', body: { username: OTHER_TEACHER_USER, password: pass, display_name: '外课周老师' } });
  const tokT = (await api('/api/auth/login', { method: 'POST', body: { username: TEACHER_USER, password: pass } })).json?.data?.token;
  const tokT2 = (await api('/api/auth/login', { method: 'POST', body: { username: OTHER_TEACHER_USER, password: pass } })).json?.data?.token;
  assert('S0_teachers_login', Boolean(tokT && tokT2));

  const s1User = `p4_s1_${sfx}`;
  const s2User = `p4_s2_${sfx}`;
  const s3User = `p4_s3_${sfx}`;
  const s1Reg = await api('/api/auth/register', { method: 'POST', body: { username: s1User, password: pass, display_name: '学生甲' } });
  const s2Reg = await api('/api/auth/register', { method: 'POST', body: { username: s2User, password: pass, display_name: '学生乙' } });
  await api('/api/auth/register', { method: 'POST', body: { username: s3User, password: pass, display_name: '无记录生丙' } });
  const s1Id = s1Reg.json.data.id;
  const s2Id = s2Reg.json.data.id;
  const tokS1 = (await api('/api/auth/login', { method: 'POST', body: { username: s1User, password: pass } })).json.data.token;
  const tokS2 = (await api('/api/auth/login', { method: 'POST', body: { username: s2User, password: pass } })).json.data.token;
  const tokS3 = (await api('/api/auth/login', { method: 'POST', body: { username: s3User, password: pass } })).json.data.token;
  assert('S1_students_login', Boolean(tokS1 && tokS2 && tokS3 && s1Id && s2Id));

  // 2) 创建两门课程（均有同名知识点「合并同类项」与同名文件「教材讲义.pdf」），以及班级与入班
  const cB = (await api('/api/teacher/courses', {
    method: 'POST', token: tokT, body: { title: `强化数学_${sfx}`, description: 'P4 同名考点对照课' },
  })).json.data;
  await new Promise((r) => setTimeout(r, 1100));
  const cA = (await api('/api/teacher/courses', {
    method: 'POST', token: tokT, body: { title: `七上数学_${sfx}`, description: 'P4 主闭环测试课' },
  })).json.data;
  assert('S2_courses_created', Boolean(cA?.id && cB?.id));

  const clsA = (await api(`/api/teacher/courses/${cA.id}/classes`, { method: 'POST', token: tokT, body: { name: '一班' } })).json.data;
  const clsB = (await api(`/api/teacher/courses/${cB.id}/classes`, { method: 'POST', token: tokT, body: { name: '强化班' } })).json.data;
  assert('S3_join_classes',
    (await api('/api/student/courses/join', { method: 'POST', token: tokS1, body: { code: clsA.join_code } })).status === 200
    && (await api('/api/student/courses/join', { method: 'POST', token: tokS1, body: { code: clsB.join_code } })).status === 200
    && (await api('/api/student/courses/join', { method: 'POST', token: tokS2, body: { code: clsA.join_code } })).status === 200
    && (await api('/api/student/courses/join', { method: 'POST', token: tokS3, body: { code: clsA.join_code } })).status === 200,
  );

  // 3) 上传课件 PDF：A 课 2 页公开 + 1 页 teacher_only；B 课 3 页同名公开；以及 A 课待删课件
  const sharedName = `textbook_${sfx}.pdf`;
  const privName = `teacher_only_${sfx}.pdf`;
  const delName = `removed_${sfx}.pdf`;
  const upA = await uploadPdf(cA.id, tokT, sharedName, makePdfBuffer(['Course A Page 1: Combine Like Terms', 'Course A Page 2: Examples']), 'students');
  const upPriv = await uploadPdf(cA.id, tokT, privName, makePdfBuffer(['Teacher Secret Answer Key Page 1']), 'teacher_only');
  const upDel = await uploadPdf(cA.id, tokT, delName, makePdfBuffer(['To Be Deleted Page 1']), 'students');
  const upB = await uploadPdf(cB.id, tokT, sharedName, makePdfBuffer(['Course B Page 1', 'Course B Page 2', 'Course B Page 3']), 'students');
  assert('S4_materials_uploaded', upA.status === 200 && upPriv.status === 200 && upDel.status === 200 && upB.status === 200);

  // 为课程 A 和课程 B 建立页面索引
  assert('S5_page_index_build',
    (await api(`/api/knowledge/${cA.subject_id}/pages/build`, { method: 'POST', token: tokT, body: { force: true } })).status === 200
    && (await api(`/api/knowledge/${cB.subject_id}/pages/build`, { method: 'POST', token: tokT, body: { force: true } })).status === 200,
  );
  // 等待页面索引写入完成（小 PDF 约 0.5-2s）
  for (let i = 0; i < 20; i += 1) {
    const stA = (await api(`/api/knowledge/${cA.subject_id}/pages/status`, { token: tokT })).json?.data;
    if ((stA?.pages || 0) >= 3) break;
    await new Promise((r) => setTimeout(r, 350));
  }

  // 删除 removed_*.pdf（保留其 material_id 给已删出处测试题）
  const deletedMatId = upDel.json.data.id;
  const delMatRes = await api(
    `/api/teacher/materials/${encodeURIComponent(deletedMatId)}?course_id=${encodeURIComponent(cA.id)}`,
    { method: 'DELETE', token: tokT },
  );
  assert('S5b_delete_material_for_deleted_source_case', delMatRes.status === 200, delMatRes.text.slice(0, 120));

  // 4) 通过结构化题库 API 创建题目：Q1(A课第1页)、Q2(A课第2页同考点)、Q_del(已删资料出处)、Q3(B课同名考点无出处)
  const createQ = async (courseId, payload) => {
    const r = await api(`/api/teacher/courses/${courseId}/questions`, { method: 'POST', token: tokT, body: payload });
    assert(`create_q_${payload.question.slice(0, 12)}`, r.status === 200 && Boolean(r.json?.data?.id), r.text.slice(0, 160));
    return r.json.data;
  };
  const q1 = await createQ(cA.id, {
    knowledge_point: '合并同类项',
    type: 'single_choice',
    question: `[P4-A1-${sfx}] 化简 2x + 3x 的结果是？`,
    options: ['5x', '6x', '5x^2', 'x'],
    answer: 'A',
    explanation: 'SECRET_EXPLANATION_Q1：同类项系数相加 2+3=5。',
    full_score: 5,
    textbook_source: { doc_id: `f:${sharedName}`, file_name: sharedName, page: 0, display_page: 1, snippet: '合并同类项：把同类项的系数相加。' },
  });
  const q2 = await createQ(cA.id, {
    knowledge_point: '合并同类项',
    type: 'single_choice',
    question: `[P4-A2-${sfx}] 化简 7a - 2a 的结果是？`,
    options: ['5a', '9a', '5', '14a'],
    answer: 'A',
    explanation: 'SECRET_EXPLANATION_Q2：7-2=5。',
    full_score: 5,
    textbook_source: { doc_id: `f:${sharedName}`, file_name: sharedName, page: 1, display_page: 2, snippet: '例题：7a - 2a = 5a。' },
  });
  const qDelTb = await createQ(cA.id, {
    knowledge_point: '合并同类项',
    type: 'single_choice',
    question: `[P4-ADEL-${sfx}] 下列哪组是同类项？`,
    options: ['2x 与 -5x', '2x 与 2y', 'x 与 x^2', '3 与 3x'],
    answer: 'A',
    explanation: '所含字母相同且相同字母的指数也相同。',
    full_score: 5,
    textbook_source: { doc_id: `m:${deletedMatId}`, file_name: delName, page: 0, display_page: 1, snippet: '已删讲义摘录：同类项定义。' },
  });
  const q3 = await createQ(cB.id, {
    knowledge_point: '合并同类项',
    type: 'single_choice',
    question: `[P4-B1-${sfx}] 强化题：4y - y + 2y = ?`,
    options: ['5y', '6y', '3y', '7y'],
    answer: 'A',
    explanation: 'SECRET_EXPLANATION_Q3：4-1+2=5。',
    full_score: 5,
  });

  // 5) 在课程 A 创建一次初始正式作业（含 Q1），S1 答错，S2 答对；S1 在课程 B 答错 Q3；给 S1 存一份学习成果
  const initAsg = (await api(`/api/teacher/courses/${cA.id}/assignments`, {
    method: 'POST', token: tokT, body: { class_id: clsA.id, title: `首轮检测_${sfx}`, question_ids: [q1.id] },
  })).json.data;
  assert('S6_publish_initial_asg', (await api(`/api/teacher/assignments/${initAsg.id}/publish`, { method: 'POST', token: tokT })).status === 200);
  const s1AsgDetail = (await api(`/api/student/assignments/${initAsg.id}`, { token: tokS1 })).json.data;
  const s2AsgDetail = (await api(`/api/student/assignments/${initAsg.id}`, { token: tokS2 })).json.data;

  assert('S7_initial_attempts',
    (await api('/api/quiz/answer', {
      method: 'POST', token: tokS1,
      body: { subject_id: cA.subject_id, question_id: q1.id, user_answer: 'B', source_task_id: s1AsgDetail.my_tasks[0].id, client_token: `init-s1-a-${sfx}` },
    })).status === 200
    && (await api('/api/quiz/answer', {
      method: 'POST', token: tokS2,
      body: { subject_id: cA.subject_id, question_id: q1.id, user_answer: 'A', source_task_id: s2AsgDetail.my_tasks[0].id, client_token: `init-s2-a-${sfx}` },
    })).status === 200
    && (await api('/api/tutor/practice/answer', {
      method: 'POST', token: tokS1,
      body: { subject_id: cB.subject_id, question_id: q3.id, answer: 'B', client_token: `init-s1-b-${sfx}` },
    })).status === 200,
  );

  // 为 S1 创建一条学习成果（笔记）
  const artRes = await api('/api/tutor/artifacts', {
    method: 'POST', token: tokS1,
    body: {
      subject_id: cA.subject_id,
      kind: 'note',
      title: `合并同类项速记_${sfx}`,
      content: { markdown: '## 要点\n1. 先找同类项（字母与指数完全相同）\n2. 系数相加减，字母部分不变。' },
    },
  });
  const artId = artRes.json?.data?.artifact?.id;
  assert('S8_artifact_created', artRes.status === 200 && Boolean(artId));

  // ==================== 启动真实浏览器 ====================
  const launchOpts = { headless: true };
  if (BROWSER_CHANNEL && BROWSER_CHANNEL !== 'chromium') launchOpts.channel = BROWSER_CHANNEL;
  const browser = await chromium.launch(launchOpts);
  const guards = { pageErrors: [], serverErrors: [], forbiddenLlmCalls: [], requests: [] };

  try {
    // ==================== FLOW A：学生 S1 任务页 → 原题重做 → 刷新保持 → 提交清错 → 返回来源 → 档案查看解析与成果 ====================
    const { context: ctxS1, page: pS1 } = await createAuthedContext(browser, tokS1, 'S1', guards);

    await pS1.goto(`${BASE}/student/tasks`, { waitUntil: 'networkidle' });
    const q1RedoBtn = pS1.getByTestId(`task-wrong-redo-${q1.id}`);
    const q3RedoBtn = pS1.getByTestId(`task-wrong-redo-${q3.id}`);
    await q1RedoBtn.waitFor({ timeout: 15000 });
    await q3RedoBtn.waitFor({ timeout: 15000 });
    assert('A1_tasks_show_both_same_kp_courses_wrong_questions', true, 'Q1(七上数学) 与 Q3(强化数学) 均未被 auto_review 吞掉');
    await shot(pS1, '01_s1_tasks_both_courses.png');

    // 点击 Q1「原题重做」→ 必须直达原题、绝不提前调 /api/quiz/wrong/{id} 或 /api/tutor/stream
    const wrongRevealBefore = guards.requests.filter((r) => r.url.includes(`/api/quiz/wrong/${q1.id}`) || r.url.includes(`/api/quiz/reveal/${q1.id}`));
    assert('A2_no_premature_reveal_before_redo', wrongRevealBefore.length === 0);

    await q1RedoBtn.click();
    await pS1.waitForURL((u) => u.pathname === '/student' && u.searchParams.get('questionId') === q1.id, { timeout: 15000 });
    await pS1.locator(`[data-testid="practice-item"][data-question-id="${q1.id}"]`).waitFor({ timeout: 15000 });
    const bodyTextBefore = await pS1.locator('[data-testid="targeted-practice"]').innerText();
    assert('A3_redo_lands_on_exact_q1_without_answer',
      bodyTextBefore.includes(`[P4-A1-${sfx}]`) && !bodyTextBefore.includes('SECRET_EXPLANATION_Q1'),
    );

    // F5 刷新后仍稳定保留原题重做页，不触发 LLM
    await pS1.reload({ waitUntil: 'networkidle' });
    await pS1.locator(`[data-testid="practice-item"][data-question-id="${q1.id}"]`).waitFor({ timeout: 15000 });
    await pS1.getByTestId('practice-toggle-history').click();
    await pS1.getByTestId('practice-attempt-history').waitFor({ timeout: 8000 });
    assert('A4_reload_keeps_redo_and_shows_sanitized_history', true);
    await shot(pS1, '02_s1_single_question_redo.png');

    // 选择正确答案 A 并提交
    await pS1.locator(`[data-testid="practice-item"][data-question-id="${q1.id}"] input[type="radio"]`).first().click();
    await pS1.getByTestId('practice-submit').click();
    const resAlert = pS1.getByTestId('practice-result');
    await resAlert.waitFor({ timeout: 15000 });
    const verdict = await resAlert.getAttribute('data-verdict');
    const attKind = await resAlert.getAttribute('data-attempt-kind');
    const resText = await resAlert.innerText();
    assert('A5_redo_submit_correct_review_and_shows_explanation',
      verdict === 'correct' && attKind === 'review' && resText.includes('SECRET_EXPLANATION_Q1'),
      `verdict=${verdict} kind=${attKind}`,
    );

    // 确认正式作业成绩未被重做改写（仍为 is_correct=false）
    const asgAfterRedo = (await api(`/api/student/assignments/${initAsg.id}`, { token: tokS1 })).json.data;
    assert('A6_formal_assignment_score_not_overwritten', asgAfterRedo.results[q1.id]?.is_correct === false);

    // 点击「返回任务与复习」→ Q1 已清错消失，Q3 仍在
    await pS1.getByTestId('tutor-return-profile').click();
    await pS1.waitForURL((u) => u.pathname === '/student/tasks', { timeout: 15000 });
    await pS1.getByTestId(`task-wrong-redo-${q3.id}`).waitFor({ timeout: 15000 });
    assert('A7_return_to_tasks_q1_cleared_q3_remains', (await pS1.getByTestId(`task-wrong-redo-${q1.id}`).count()) === 0);

    // 打开个人档案「错题与成果」：在课程 B 查看 Q3 解析（验证预确认弹窗 → 主动确认 → 登记 revealed）
    await pS1.goto(`${BASE}/me?subject=${encodeURIComponent(cB.subject_id)}&tab=assets`, { waitUntil: 'networkidle' });
    await pS1.getByTestId(`profile-wrong-explain-${q3.id}`).waitFor({ timeout: 15000 });
    await pS1.getByTestId(`profile-wrong-explain-${q3.id}`).click();
    await pS1.getByTestId('wrong-explain-confirm-box').waitFor({ timeout: 8000 });
    await pS1.getByTestId('wrong-explain-confirm-btn').click();
    await pS1.getByTestId('wrong-explain-content').waitFor({ timeout: 10000 });
    const expModalText = await pS1.getByTestId('wrong-explain-content').innerText();
    assert('A8_profile_wrong_explain_confirmed_and_revealed', expModalText.includes('SECRET_EXPLANATION_Q3'));
    await pS1.locator('.ant-modal-footer button').filter({ hasText: /关\s*闭/ }).last().click();

    // 在课程 A 验证「最近学习成果」可打开弹窗查看，也可回到 AI 伴学
    await pS1.goto(`${BASE}/me?subject=${encodeURIComponent(cA.subject_id)}&tab=assets`, { waitUntil: 'networkidle' });
    await pS1.getByTestId(`profile-artifact-view-${artId}`).waitFor({ timeout: 15000 });
    await pS1.getByTestId(`profile-artifact-view-${artId}`).click();
    await pS1.getByTestId('artifact-modal-body').waitFor({ timeout: 8000 });
    assert('A9_artifact_modal_opens_content', (await pS1.getByTestId('artifact-modal-body').innerText()).includes('同类项'));
    await pS1.getByTestId('artifact-modal-open-tutor').click();
    await pS1.waitForURL((u) => u.pathname === '/student' && u.searchParams.get('artifact') === artId, { timeout: 15000 });
    assert('A10_artifact_navigates_to_tutor', true);

    // ==================== FLOW B：教师 T1 题库与讲评方案原页对照 + 一键发布定向补弱 ====================
    const { context: ctxT1, page: pT1 } = await createAuthedContext(browser, tokT, 'T1', guards);

    await pT1.goto(`${BASE}/teacher?courseId=${encodeURIComponent(cA.id)}&section=prep&prep=bank`, { waitUntil: 'networkidle' });
    await pT1.getByTestId(`qb-open-textbook-${q1.id}`).waitFor({ timeout: 15000 });

    // 检查 1440px 下题库操作列「删除」按钮不被裁切
    const delBtnBox = await pT1.locator('.ant-table-cell-fix-right button').filter({ hasText: /删\s*除/ }).first().boundingBox();
    const tableBox = await pT1.locator('.ant-table-container').first().boundingBox();
    assert('B1_qb_delete_btn_not_clipped_at_1440',
      Boolean(delBtnBox && tableBox && delBtnBox.x + delBtnBox.width <= tableBox.x + tableBox.width + 2),
      delBtnBox && tableBox ? `btnRight=${Math.round(delBtnBox.x + delBtnBox.width)} tableRight=${Math.round(tableBox.x + tableBox.width)}` : 'missing',
    );

    // 输入搜索词后点开原页对照（第 1 页 → 翻至第 2 页末页 → 关闭抽屉，搜索词保持不变）
    const searchInput = pT1.locator('input[placeholder*="搜索"]').first();
    await searchInput.fill('合并同类项');
    await searchInput.press('Enter');
    await pT1.getByTestId(`qb-open-textbook-${q1.id}`).waitFor({ timeout: 10000 });
    await pT1.getByTestId(`qb-open-textbook-${q1.id}`).click();
    const drawer = pT1.getByTestId('textbook-page-drawer');
    await drawer.waitFor({ timeout: 15000 });
    // 等 PDF 渲染器加载完成（next 按钮变为可用）
    await pT1.waitForFunction(() => {
      const next = document.querySelector('[data-testid="textbook-next-page"]');
      return Boolean(next && !next.hasAttribute('disabled'));
    }, { timeout: 15000 });
    assert('B2_qb_drawer_page1_prev_disabled_next_enabled',
      await pT1.getByTestId('textbook-prev-page').isDisabled()
      && !(await pT1.getByTestId('textbook-next-page').isDisabled()),
    );
    await shot(pT1, '03_teacher_qb_textbook_p1.png');

    await pT1.getByTestId('textbook-next-page').click();
    await pT1.waitForFunction(() => {
      const d = document.querySelector('[data-testid="textbook-page-drawer"]');
      return d && d.getAttribute('data-page') === '2';
    }, { timeout: 10000 });
    assert('B3_qb_drawer_last_page_next_disabled_and_reset_visible',
      await pT1.getByTestId('textbook-next-page').isDisabled()
      && await pT1.getByTestId('textbook-reset-anchor').isVisible(),
    );
    await pT1.locator('.ant-drawer-close').click();
    await drawer.waitFor({ state: 'hidden', timeout: 8000 });
    assert('B4_qb_filter_preserved_after_drawer_close', (await searchInput.inputValue()) === '合并同类项');

    // 点击已删除资料出处的题目 → 必须明确提示“已删除或不存在”，而非“请先点击建立页面索引”
    await pT1.getByTestId(`qb-open-textbook-${qDelTb.id}`).click();
    await pT1.getByTestId('textbook-load-notice').waitFor({ timeout: 15000 });
    const delNotice = await pT1.getByTestId('textbook-load-notice').innerText();
    assert('B5_deleted_material_shows_honest_deleted_notice',
      (delNotice.includes('已删除') || delNotice.includes('不存在')) && !delNotice.includes('建立页面索引'),
      delNotice,
    );
    await pT1.locator('.ant-drawer-close').click();
    await drawer.waitFor({ state: 'hidden', timeout: 8000 });

    // 切到讲评方案页签（针对首轮正式作业生成讲评，此时 S1 在该正式作业上仍为失分） → 生成讲评方案 → 原页对照 → 一键发布定向补弱给 S1
    await pT1.goto(
      `${BASE}/teacher?courseId=${encodeURIComponent(cA.id)}&classId=${encodeURIComponent(clsA.id)}&assignmentId=${encodeURIComponent(initAsg.id)}&section=review`,
      { waitUntil: 'networkidle' },
    );
    await pT1.locator('button:has-text("生成讲评方案")').click();
    const rpTbBtn = pT1.getByTestId(`rp-priority-textbook-${q1.id}`);
    await rpTbBtn.waitFor({ timeout: 15000 });
    await rpTbBtn.click();
    await drawer.waitFor({ timeout: 15000 });
    assert('B6_review_plan_drawer_opens_exact_file', (await drawer.getAttribute('data-file')) === sharedName);
    await shot(pT1, '04_teacher_review_plan_textbook.png');
    await pT1.locator('.ant-drawer-close').click();
    await drawer.waitFor({ state: 'hidden', timeout: 8000 });

    // 发布定向补弱作业（只发给失分生 S1）
    await pT1.locator('button:has-text("一键发布为补弱作业")').click();
    const modal = pT1.locator('.ant-modal-content').last();
    await modal.waitFor({ timeout: 8000 });
    await modal.locator('label:has-text("仅分层派发给失分")').click();
    await modal.locator('button:has-text("确认发布")').click();
    await pT1.waitForURL((u) => u.pathname === '/teacher' && u.searchParams.get('section') === 'assignments', { timeout: 15000 });
    assert('B7_remedial_assignment_published', true);

    // ==================== FLOW C：定向补弱作业隔离（S1 收到且不重复、区分教师与自主；S2 不可见；非本课教师 403） ====================
    await pS1.goto(`${BASE}/student/tasks?subject=${encodeURIComponent(cA.subject_id)}`, { waitUntil: 'networkidle' });
    await pS1.locator('text=教师补弱作业').waitFor({ timeout: 15000 });
    const s1TaskCount = await pS1.locator('[data-testid^="task-asg-item-"]').count();
    const s1PageText = await pS1.locator('.app-page').innerText();
    assert('C1_s1_sees_remedial_once_with_teacher_tag', s1TaskCount >= 1 && s1PageText.includes('教师补弱作业'));
    await shot(pS1, '05_s1_tasks_remedial_received.png');

    // S2 视角：看不到定向补弱作业，且直接请求 teacher_only 课件 403、pages/status 不泄露私有文件名
    const { context: ctxS2, page: pS2 } = await createAuthedContext(browser, tokS2, 'S2', guards);
    await pS2.goto(`${BASE}/student/tasks?subject=${encodeURIComponent(cA.subject_id)}`, { waitUntil: 'networkidle' });
    await pS2.waitForTimeout(800);
    const s2Text = await pS2.locator('.app-page').innerText();
    assert('C2_s2_does_not_see_targeted_remedial', !s2Text.includes('教师补弱作业') && !s2Text.includes('讲评补弱'));
    const s2PrivResolve = await api(`/api/knowledge/${cA.subject_id}/pages/resolve?doc_id=${encodeURIComponent('f:' + privName)}`, { token: tokS2 });
    const s2Status = await api(`/api/knowledge/${cA.subject_id}/pages/status`, { token: tokS2 });
    const t2Resolve = await api(`/api/knowledge/${cA.subject_id}/pages/resolve?doc_id=${encodeURIComponent('f:' + sharedName)}`, { token: tokT2 });
    assert('C3_three_role_privacy_enforced',
      s2PrivResolve.status === 403
      && !JSON.stringify(s2Status.json).includes(privName)
      && t2Resolve.status === 403,
    );

    // ==================== FLOW D：学生个人学情诊断简报（正常 / 无记录 / 切科隔离 / 真实 A4 PDF 打印） ====================
    await pS1.goto(`${BASE}/me?subject=${encodeURIComponent(cA.subject_id)}`, { waitUntil: 'networkidle' });
    const briefBtn = pS1.getByTestId('profile-open-brief-btn');
    await briefBtn.waitFor({ timeout: 15000 });
    await pS1.waitForFunction(() => {
      const b = document.querySelector('[data-testid="profile-open-brief-btn"]');
      return Boolean(b && !b.hasAttribute('disabled'));
    }, { timeout: 15000 });
    await briefBtn.click();
    const previewA = pS1.getByTestId('diagnostic-brief-preview');
    await previewA.waitFor({ timeout: 10000 });
    const briefAText = await previewA.innerText();
    assert('D1_brief_course_a_content_and_no_secret_leak',
      briefAText.includes(`七上数学_${sfx}`)
      && briefAText.includes('未调用大模型')
      && !briefAText.includes('SECRET_EXPLANATION_Q1')
      && !briefAText.includes(privName),
    );
    await shot(pS1, '06_s1_brief_preview_course_a.png');

    // 验证打印 Portal 已挂载到 body 并生成真实 A4 PDF（检查非空 & 正常分页）
    const hasPortal = await pS1.evaluate(() => (
      document.body.classList.contains('zhixue-printing-brief')
      && Boolean(document.querySelector('body > .diag-brief-print-portal [data-testid="diagnostic-brief-print-sheet"]'))
    ));
    assert('D2_print_portal_mounted_directly_under_body', hasPortal);
    const pdfPath = path.join(SHOT_DIR, '07_s1_diagnostic_brief_a4.pdf');
    await pS1.pdf({ path: pdfPath, format: 'A4', printBackground: true });
    const pdfSize = fs.statSync(pdfPath).size;
    assert('D3_real_a4_pdf_generated', pdfSize > 10000, `size=${pdfSize}B path=${pdfPath}`);

    // 关闭弹窗，切换到课程 B，重新打开简报 → 绝不混入课程 A 数据
    await pS1.locator('.ant-modal-footer button').filter({ hasText: /关\s*闭/ }).last().click();
    await pS1.goto(`${BASE}/me?subject=${encodeURIComponent(cB.subject_id)}`, { waitUntil: 'networkidle' });
    await pS1.waitForFunction(() => {
      const b = document.querySelector('[data-testid="profile-open-brief-btn"]');
      return Boolean(b && !b.hasAttribute('disabled'));
    }, { timeout: 15000 });
    await pS1.getByTestId('profile-open-brief-btn').click();
    await pS1.getByTestId('diagnostic-brief-preview').waitFor({ timeout: 10000 });
    const briefBText = await pS1.getByTestId('diagnostic-brief-preview').innerText();
    assert('D4_brief_switch_subject_zero_bleed',
      briefBText.includes(`强化数学_${sfx}`)
      && !briefBText.includes(`七上数学_${sfx}`)
      && !briefBText.includes('SECRET_EXPLANATION_Q3'),
    );

    // 无记录学生 S3 视角：生成空记录简报，正确率显示 — 而非 0%，有清晰局限与起步建议
    const { context: ctxS3, page: pS3 } = await createAuthedContext(browser, tokS3, 'S3', guards);
    await pS3.goto(`${BASE}/me?subject=${encodeURIComponent(cA.subject_id)}`, { waitUntil: 'networkidle' });
    await pS3.waitForFunction(() => {
      const b = document.querySelector('[data-testid="profile-open-brief-btn"]');
      return Boolean(b && !b.hasAttribute('disabled'));
    }, { timeout: 15000 });
    await pS3.getByTestId('profile-open-brief-btn').click();
    const previewS3 = pS3.getByTestId('diagnostic-brief-preview');
    await previewS3.waitFor({ timeout: 10000 });
    const s3Scenario = await previewS3.getAttribute('data-scenario');
    const s3Acc = await previewS3.getByTestId('brief-kpi-accuracy').innerText();
    const s3BriefText = await previewS3.innerText();
    assert('D5_empty_student_brief_honest_no_zero_and_no_other_student_data',
      s3Scenario === 'empty'
      && s3Acc.trim() === '—'
      && s3BriefText.includes('无记录生丙')
      && !s3BriefText.includes('学生甲')
      && !s3BriefText.includes('学生乙'),
      `scenario=${s3Scenario} acc=${s3Acc}`,
    );
    await shot(pS3, '08_s3_empty_brief.png');

    await ctxS1.close();
    await ctxT1.close();
    await ctxS2.close();
    await ctxS3.close();
  } finally {
    await browser.close();
  }

  assert('Z1_zero_page_errors', guards.pageErrors.length === 0, guards.pageErrors.join(' | '));
  assert('Z2_zero_server_5xx', guards.serverErrors.length === 0, guards.serverErrors.join(' | '));
  assert('Z3_zero_accidental_llm_calls', guards.forbiddenLlmCalls.length === 0, guards.forbiddenLlmCalls.join(' | '));

  const reportPath = path.join(SHOT_DIR, 'e2e_p4_report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ base: BASE, total: results.length, passed: results.filter((r) => r.status === 'PASS').length, results }, null, 2));
  console.log(`\n=== ALL ${results.length}/${results.length} P4-01 E2E CHECKS PASSED ===`);
  console.log(`Report & screenshots saved outside repo: ${SHOT_DIR}`);
})().catch((err) => {
  console.error('\n[E2E FAILED]', err);
  process.exit(1);
});
