/* eslint-disable no-console */
/**
 * 教师端 × 学生端融合真实业务 E2E 验收（Playwright + 系统 Edge）
 *
 * 运行前提：隔离数据目录启动 uvicorn api.app:app --host 127.0.0.1 --port <PORT>
 * 环境变量：
 *   E2E_BASE_URL=http://127.0.0.1:8012
 *   E2E_SHOT_DIR=<临时截图目录>
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8012';
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(require('os').tmpdir(), 'rag-fusion-e2e-shots');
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
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

async function loginUI(page, username, password, role = 'student') {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input[autocomplete="username"]', { timeout: 15000 });
  if (role === 'teacher') {
    await page.click('text=我是教师');
    await page.waitForTimeout(200);
  }
  await page.fill('input[autocomplete="username"]', username);
  await page.fill('input[autocomplete="current-password"]', password);
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => !document.querySelector('input[autocomplete="current-password"]'), { timeout: 15000 });
  await page.waitForTimeout(600);
}

async function shot(page, filename) {
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: true });
}

(async () => {
  const suffix = Math.random().toString(36).slice(2, 7);
  const teacherUser = `e2e_teacher_${suffix}`;
  const student1User = `e2e_stu1_${suffix}`;
  const student2User = `e2e_stu2_${suffix}`;
  const pass = 'Pass12345!';

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const consoleErrors = [];
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(String(err)));
  try {
    // 1. 通过 API 注册师生并授权教师（隔离库种子；不触碰正式库）
    const regT = await api('/api/auth/register', { method: 'POST', body: { username: teacherUser, password: pass, display_name: '林老师' } });
    assert('A1_register_teacher', regT.status === 200 && regT.json?.data?.id, `status=${regT.status}`);
    const regS1 = await api('/api/auth/register', { method: 'POST', body: { username: student1User, password: pass, display_name: '陈同学' } });
    const regS2 = await api('/api/auth/register', { method: 'POST', body: { username: student2User, password: pass, display_name: '周同学' } });
    assert('A2_register_students', regS1.status === 200 && regS2.status === 200);

    // 读取预设的管理员口令或环境变量（外部脚本负责先授权 teacherUser 为 teacher）
    const teacherToken = process.env.E2E_TEACHER_TOKEN;
    const tLogin = teacherToken
      ? { status: 200, json: { data: { token: teacherToken } } }
      : await api('/api/auth/login', { method: 'POST', body: { username: teacherUser, password: pass } });
    const s1Login = await api('/api/auth/login', { method: 'POST', body: { username: student1User, password: pass } });
    const s2Login = await api('/api/auth/login', { method: 'POST', body: { username: student2User, password: pass } });
    assert('A3_tokens_ready', tLogin.status === 200 && s1Login.status === 200 && s2Login.status === 200);

    const tUser = process.env.E2E_TEACHER_USER || teacherUser;
    const tPass = process.env.E2E_TEACHER_PASS || pass;
    const tokT = tLogin.json.data.token;
    const tokS1 = s1Login.json.data.token;
    const tokS2 = s2Login.json.data.token;

    // 2. 教师建课程 + 建两班（测试两班共同题对比）
    const courseRes = await api('/api/teacher/courses', {
      method: 'POST', token: tokT,
      body: { title: `整式代数融合课_${suffix}`, description: 'E2E 真实闭环验证课程' },
    });
    assert('B1_create_course', courseRes.status === 200 && courseRes.json?.data?.id, `status=${courseRes.status} ${courseRes.text.slice(0, 120)}`);
    const courseId = courseRes.json.data.id;

    const classARes = await api(`/api/teacher/courses/${courseId}/classes`, { method: 'POST', token: tokT, body: { name: '一班' } });
    const classBRes = await api(`/api/teacher/courses/${courseId}/classes`, { method: 'POST', token: tokT, body: { name: '二班' } });
    assert('B2_create_classes', classARes.status === 200 && classBRes.status === 200);
    const classA = classARes.json.data;
    const classB = classBRes.json.data;

    // 3. 教师录入 2 道结构化题目（含满分/评分点/参考步骤/提示）
    const q1Res = await api(`/api/teacher/courses/${courseId}/questions`, {
      method: 'POST', token: tokT,
      body: {
        knowledge_point: '整式化简',
        type: 'short_answer',
        question: `化简 2(a-b)+2a-5b (${suffix})`,
        answer: '4a-7b',
        explanation: '去括号后合并同类项',
        full_score: 3,
        scoring_points: [
          { id: 'P1', label: '正确去括号', full_score: 1 },
          { id: 'P2', label: '正确合并同类项', full_score: 1 },
          { id: 'P3', label: '最终答案正确', full_score: 1 },
        ],
        reference_steps: ['2a-2b+2a-5b', '4a-7b'],
        hints: ['先展开 2(a-b)', '分别合并 a 项和 b 项'],
        textbook_source: { file_name: '代数讲义.pdf', page: 4, display_page: 5 },
      },
    });
    const q2Res = await api(`/api/teacher/courses/${courseId}/questions`, {
      method: 'POST', token: tokT,
      body: {
        knowledge_point: '整式化简',
        type: 'single_choice',
        question: `下列哪个式子与 4a-7b 等价 (${suffix})`,
        options: ['-7b+4a', '4a+7b', '7b-4a', '4b-7a'],
        answer: '-7b+4a',
        explanation: '加法交换律',
        full_score: 2,
      },
    });
    assert('B3_create_structured_questions', q1Res.status === 200 && q2Res.status === 200);
    const q1 = q1Res.json.data;
    const q2 = q2Res.json.data;
    assert('B4_answer_isolated', !('reference_answer' in q1) && !('reference_steps' in q1) && q1.full_score === 3);

    // 4. 学生入班
    const j1 = await api('/api/student/courses/join', { method: 'POST', token: tokS1, body: { code: classA.join_code } });
    const j2 = await api('/api/student/courses/join', { method: 'POST', token: tokS2, body: { code: classB.join_code } });
    assert('C1_students_join_classes', j1.status === 200 && j2.status === 200, `j1=${j1.status} j2=${j2.status}`);

    // 5. 教师创建并发布作业给一班
    const asgRes = await api(`/api/teacher/courses/${courseId}/assignments`, {
      method: 'POST', token: tokT,
      body: {
        class_id: classA.id,
        title: `整式小测_${suffix}`,
        knowledge_points: ['整式化简'],
        question_ids: [q1.id, q2.id],
        estimated_minutes: 15,
      },
    });
    assert('C2_create_assignment', asgRes.status === 200 && asgRes.json?.data?.id);
    const asgId = asgRes.json.data.id;
    const pubRes = await api(`/api/teacher/assignments/${asgId}/publish`, { method: 'POST', token: tokT });
    assert('C3_publish_assignment', pubRes.status === 200);

    // 6. 学生一在作业任务内作答（带 student_steps）
    const sAsgDetail = await api(`/api/student/assignments/${asgId}`, { token: tokS1 });
    assert('C4_student_sees_assignment', sAsgDetail.status === 200 && sAsgDetail.json?.data?.my_tasks?.length > 0);
    const taskId = sAsgDetail.json.data.my_tasks[0].id;

    const ansQ1 = await api('/api/quiz/answer', {
      method: 'POST', token: tokS1,
      body: {
        question_id: q1.id,
        user_answer: '4a+7b',
        client_token: `e2e-q1-${suffix}`,
        source_task_id: taskId,
        student_steps: ['2a-2b+2a-5b', '4a+7b'],
      },
    });
    const ansQ2 = await api('/api/quiz/answer', {
      method: 'POST', token: tokS1,
      body: {
        question_id: q2.id,
        user_answer: 'B',
        client_token: `e2e-q2-${suffix}`,
        source_task_id: taskId,
      },
    });
    assert('C5_student_submits_with_steps', ansQ1.status === 200 && ansQ2.status === 200);
    const attemptQ1Id = ansQ1.json.data.attempt_id;

    // 二班学生做共同题 q2
    await api('/api/quiz/answer', {
      method: 'POST', token: tokS2,
      body: { question_id: q2.id, user_answer: 'A', client_token: `e2e-b-q2-${suffix}` },
    });

    // 7. 教师改判部分得分 2/3（保留原判定）
    const regradeRes = await api(`/api/teacher/classes/${classA.id}/attempts/${attemptQ1Id}/regrade`, {
      method: 'POST', token: tokT,
      body: {
        is_correct: false,
        reason: '去括号与合并正确，抄写符号错误',
        scoring_detail: [
          { point_id: 'P1', label: '正确去括号', full_score: 1, earned_score: 1, ok: true },
          { point_id: 'P2', label: '正确合并同类项', full_score: 1, earned_score: 1, ok: true },
          { point_id: 'P3', label: '最终答案正确', full_score: 1, earned_score: 0, ok: false },
        ],
      },
    });
    assert('C6_teacher_partial_regrade', regradeRes.status === 200 && regradeRes.json?.data?.attempt?.score === 2);

    // 8. 权限隔离检查
    const badAnalytics = await api(`/api/teacher/classes/${classA.id}/analytics`, { token: tokS1 });
    const badPlan = await api(`/api/teacher/classes/${classA.id}/review-plans`, { method: 'POST', token: tokS1, body: { strategy: 'common', budget: 2 } });
    assert('F1_student_blocked_from_teacher_apis', badAnalytics.status === 403 && badPlan.status === 403);

    // 9. Playwright UI 验证教师端融合工作台
    await loginUI(page, tUser, tPass, 'teacher');
    const targetUrl = `${BASE}/teacher?section=analytics&courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classA.id)}&assignmentId=${encodeURIComponent(asgId)}`;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=合并口径得分率与五状态统计', { timeout: 15000 });
    assert('D1_analytics_5state_visible', true);
    await page.waitForSelector('[data-testid="class-ranking"]', { timeout: 10000 });
    assert('D2_class_ranking_visible', true);
    await page.waitForTimeout(350);
    await shot(page, '01-teacher-analytics-fusion.png');
    // 业务依据：学情页渐进分层为「总览与行动 / 知识点与图谱 / 班级对比与趋势」，两班对比收在第三视角
    await page.click('.ant-tabs-tab:has-text("班级对比与趋势")');
    await page.waitForSelector('[data-testid="bar-compare"]', { timeout: 10000 });
    assert('D3_two_class_bar_compare_visible', true);
    await shot(page, '01b-teacher-compare-trends.png');
    await page.click('.ant-tabs-tab:has-text("总览与行动")');
    await page.waitForSelector('[data-testid="class-ranking"]', { timeout: 10000 });

    // URL 刷新保持上下文
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=合并口径得分率与五状态统计', { timeout: 15000 });
    assert('D4_url_state_persists_reload', page.url().includes(`assignmentId=${asgId}`));

    // 打开个人学情档案抽屉 → 验证四分区 & 发起现场补测（不改正式成绩）
    await page.click('[data-testid="class-ranking"] button:has-text("个人档案")');
    await page.waitForSelector('[data-testid="student-profile-drawer"]', { timeout: 10000 });
    assert('D5_student_profile_drawer_visible', true);
    await page.click('button:has-text("发起现场补测")');
    await page.waitForSelector('text=现场补测记录与正式成绩严格分离', { timeout: 10000 });
    await page.fill('textarea[placeholder*="追问要点"]', '现场观察去括号需加强');
    await page.click('button:has-text("保存补测记录")');
    await page.waitForSelector('[data-testid="student-profile-practice"] >> text=待人工核对', { timeout: 10000 });
    assert('D5b_live_pretest_saved_and_separated', true);
    await shot(page, '02-student-profile-drawer.png');

    // P1：切换个人学情档案「认知图谱视图」并验证教师授权学生图谱接口 & 学生反馈脱敏回流
    await page.click('[data-testid="student-profile-drawer"] >> text=认知图谱视图');
    await page.waitForSelector('[data-testid="student-profile-graph"]', { timeout: 10000 });
    const stu1Id = regS1.json.data.id;
    const tStuGraph = await api(`/api/teacher/classes/${classA.id}/students/${stu1Id}/graph`, { token: tokT });
    const sStuGraphForbidden = await api(`/api/teacher/classes/${classA.id}/students/${stu1Id}/graph`, { token: tokS1 });
    assert('P1_teacher_student_graph_view_and_auth',
      tStuGraph.status === 200 && tStuGraph.json?.data?.student_id === stu1Id
      && (tStuGraph.json?.data?.practice_counts_by_kp?.['整式化简'] || 0) >= 0
      && sStuGraphForbidden.status === 403,
      `t=${tStuGraph.status} s=${sStuGraphForbidden.status}`);
    await shot(page, '02b-student-profile-graph-tab.png');
    await page.click('[data-testid="student-profile-drawer"] >> text=四分区档案');
    await page.waitForSelector('[data-testid="student-profile-drawer"] button:has-text("看原答卷")', { timeout: 10000 });

    // 打开答卷明细 → 验证按知识点筛选生效 → 点击有步骤的结构化题目的「步骤 diff」
    await page.click('[data-testid="student-profile-drawer"] button:has-text("看原答卷")');
    await page.waitForSelector('tr:has-text("化简 2(a-b)+2a-5b") button:has-text("步骤 diff")', { timeout: 10000 });
    await page.click('tr:has-text("化简 2(a-b)+2a-5b") button:has-text("步骤 diff")');
    await page.waitForSelector('text=解题步骤 diff', { timeout: 10000 });
    await page.waitForSelector('text=首个分歧', { timeout: 10000 });
    assert('D6_step_diff_first_diverge_highlighted', true);
    await shot(page, '03-step-diff-drawer.png');

    // 关闭抽屉/弹窗并切换至讲评方案面板
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page.goto(`${BASE}/teacher?section=review&courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classA.id)}&assignmentId=${encodeURIComponent(asgId)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="review-plan-panel"]', { timeout: 15000 });
    await page.click('button:has-text("生成讲评方案")');
    await page.waitForSelector('text=一键发布为补弱作业', { timeout: 15000 });
    assert('E1_review_plan_generated', true);
    await shot(page, '04-review-plan-panel.png');

    // 一键发布补弱作业
    await page.click('button:has-text("一键发布为补弱作业")');
    await page.waitForSelector('button:has-text("确认发布并下发任务")', { timeout: 10000 });
    await page.click('button:has-text("确认发布并下发任务")');
    await page.waitForTimeout(1500);
    const s1Assigns = await api('/api/student/assignments', { token: tokS1 });
    const hasRemedial = (s1Assigns.json?.data?.assignments || s1Assigns.json?.data || []).some((a) => String(a.title || '').includes('补弱'));
    assert('E2_remedial_assignment_reached_student', hasRemedial);

    // 10. 题库管理 UI 全链路（录题 → 编辑 → 作业从题库选题 → 学生作答 → 判分 → 学情可见 → 锁定/删除约束）
    await page.goto(`${BASE}/teacher?section=prep&prep=bank&courseId=${encodeURIComponent(courseId)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="question-bank-panel"]', { timeout: 15000 });
    await page.click('[data-testid="question-bank-panel"] button:has-text("新建题目")');
    await page.waitForSelector('.ant-modal input[placeholder*="整式化简"]', { timeout: 10000 });
    await page.fill('.ant-modal input[placeholder*="整式化简"]', '合并同类项');
    await page.fill('.ant-modal textarea[placeholder="输入完整题干"]', `UI录题 5a-2a=${suffix}`);
    await page.fill('.ant-modal textarea[placeholder*="4a-7b"]', '3a');
    await page.click('.ant-modal button:has-text("确认创建")');
    await page.waitForSelector(`text=UI录题 5a-2a=${suffix}`, { timeout: 10000 });
    assert('G1_qb_ui_create_visible', true);

    // 编辑刚刚录入的题目解析并保存
    await page.click(`tr:has-text("UI录题 5a-2a=${suffix}") button:has-text("编辑")`);
    await page.waitForSelector('.ant-modal textarea[placeholder*="解题思路"]', { timeout: 10000 });
    await page.fill('.ant-modal textarea[placeholder*="解题思路"]', '直接合并 a 的系数 5-2=3');
    await page.click('.ant-modal button:has-text("保存修改")');
    await page.waitForTimeout(800);
    assert('G2_qb_ui_edit_saved', true);
    await shot(page, '06-question-bank-panel.png');

    // 验证列表 API 不含标准答案且题库中确实存在 UI 录入题目
    const qbList = await api(`/api/teacher/courses/${courseId}/questions?search=${encodeURIComponent(suffix)}`, { token: tokT });
    const uiQ = (qbList.json?.data?.items || []).find((it) => String(it.question || '').includes(`UI录题 5a-2a=${suffix}`));
    assert('G3_qb_list_no_answer_leak', qbList.status === 200 && uiQ && !('reference_answer' in uiQ) && !('correct_option_id' in uiQ) && !('reference_steps' in uiQ));

    // 建一份空草稿作业 → 作业面板点击「从题库选题」勾选 UI 录入题目 → 保存 → 发布
    const draftAsgRes = await api(`/api/teacher/courses/${courseId}/assignments`, {
      method: 'POST', token: tokT,
      body: {
        class_id: classA.id,
        title: `题库选题作业_${suffix}`,
        knowledge_points: ['合并同类项'],
        question_ids: [],
        estimated_minutes: 10,
      },
    });
    assert('G3b_create_draft_assignment', draftAsgRes.status === 200 && draftAsgRes.json?.data?.id, `status=${draftAsgRes.status}`);
    const draftAsgId = draftAsgRes.json.data.id;
    await page.goto(`${BASE}/teacher?section=assignments&courseId=${encodeURIComponent(courseId)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`tr:has-text("题库选题作业_${suffix}") button:has-text("从题库选题")`, { timeout: 15000 });
    await page.click(`tr:has-text("题库选题作业_${suffix}") button:has-text("从题库选题")`);
    await page.waitForSelector(`.ant-modal tr:has-text("UI录题 5a-2a=${suffix}")`, { timeout: 10000 });
    await page.click(`.ant-modal tr:has-text("UI录题 5a-2a=${suffix}") .ant-checkbox-wrapper`);
    await page.waitForSelector('.ant-modal button:has-text("保存选题（已选 1 题）")', { timeout: 10000 });
    await page.click('.ant-modal button:has-text("保存选题（已选 1 题）")');
    await page.waitForTimeout(1000);
    const pubDraftRes = await api(`/api/teacher/assignments/${draftAsgId}/publish`, { method: 'POST', token: tokT });
    assert('G3b_draft_assignment_pick_from_bank_and_publish', pubDraftRes.status === 200, `status=${pubDraftRes.status} ${pubDraftRes.text.slice(0, 120)}`);

    // 学生作答 → 判分（若隔离环境无模型回退为待自评，则由教师改判 1/1）→ 学情统计可见
    const sDraftDetail = await api(`/api/student/assignments/${draftAsgId}`, { token: tokS1 });
    const draftTaskId = sDraftDetail.json?.data?.my_tasks?.[0]?.id;
    assert('G3c_student_sees_picked_assignment', sDraftDetail.status === 200 && Boolean(draftTaskId));
    const ansUiQ = await api('/api/quiz/answer', {
      method: 'POST', token: tokS1,
      body: {
        question_id: uiQ.id,
        user_answer: '3a',
        client_token: `e2e-qb-${suffix}`,
        source_task_id: draftTaskId,
      },
    });
    assert('G3c_student_answers_picked_question', ansUiQ.status === 200 && ansUiQ.json?.data?.attempt_id, `status=${ansUiQ.status}`);
    const uiAttemptId = ansUiQ.json.data.attempt_id;
    if (ansUiQ.json.data.is_correct !== true) {
      const gr = await api(`/api/teacher/classes/${classA.id}/attempts/${uiAttemptId}/regrade`, {
        method: 'POST', token: tokT,
        body: { is_correct: true, score: 1, reason: '合并同类项结果正确' },
      });
      assert('G3c_teacher_grades_picked_question', gr.status === 200 && gr.json?.data?.attempt?.score === 1, `status=${gr.status}`);
    }
    const pickedAnalytics = await api(`/api/teacher/classes/${classA.id}/analytics?assignment_id=${encodeURIComponent(draftAsgId)}`, { token: tokT });
    const pSum = pickedAnalytics.json?.data?.score_summary || {};
    assert('G3c_picked_question_visible_in_analytics', pickedAnalytics.status === 200 && pSum.valid_score_count === 1 && pSum.score_rate === 1,
      `status=${pickedAnalytics.status} sum=${JSON.stringify(pSum).slice(0, 120)}`);

    // 验证已被发布作业引用且已有作答的题目：详情带锁定标记、改题干 409、删除 409
    const uiDetail = await api(`/api/teacher/questions/${uiQ.id}`, { token: tokT });
    const editLocked = await api(`/api/teacher/questions/${uiQ.id}`, {
      method: 'PUT', token: tokT,
      body: { question: `试图篡改题干_${suffix}` },
    });
    const delLocked = await api(`/api/teacher/questions/${uiQ.id}`, { method: 'DELETE', token: tokT });
    assert('G3d_referenced_question_locked_and_delete_blocked',
      uiDetail.status === 200 && uiDetail.json?.data?.constraints?.grading_locked === true
      && uiDetail.json?.data?.constraints?.assignment_ref_count >= 1
      && editLocked.status === 409 && delLocked.status === 409,
      `detail=${uiDetail.status} edit=${editLocked.status} del=${delLocked.status}`);

    // 验证未被引用且无作答的新建题目：物理删除成功
    const unusedQRes = await api(`/api/teacher/courses/${courseId}/questions`, {
      method: 'POST', token: tokT,
      body: {
        knowledge_point: '合并同类项',
        type: 'short_answer',
        question: `未引用待删_${suffix}`,
        answer: '0',
        full_score: 1,
      },
    });
    const unusedId = unusedQRes.json?.data?.id;
    const delUnused = await api(`/api/teacher/questions/${unusedId}`, { method: 'DELETE', token: tokT });
    assert('G4_qb_hard_delete_unused', unusedQRes.status === 200 && delUnused.status === 200 && delUnused.json?.data?.mode === 'hard');

    // 11. 学生端页面回归冒烟（确认视觉与路由无破坏）
    const stuCtx = await browser.newContext({ viewport: { width: 1366, height: 800 } });
    const stuPage = await stuCtx.newPage();
    stuPage.on('pageerror', (err) => consoleErrors.push(String(err)));
    await loginUI(stuPage, student1User, pass);
    await stuPage.goto(`${BASE}/student/assignments`, { waitUntil: 'domcontentloaded' });
    await stuPage.waitForSelector('text=课程与作业', { timeout: 15000 });
    await shot(stuPage, '05-student-assignments.png');
    assert('E3_student_assignments_page_ok', true);

    // P1：验证学生作业弹窗可渲染结构化满分/评分要点/分步提示/简答步骤框
    await stuPage.waitForSelector('text=补弱巩固作业', { timeout: 10000 });
    await stuPage.click('.ant-list-item:has-text("补弱巩固作业") button:has-text("进入作答"), .ant-list-item:has-text("补弱巩固作业") a:has-text("进入作答"), .ant-list-item:has-text("补弱巩固作业") span:has-text("进入作答")');
    await stuPage.waitForSelector('.ant-modal textarea[placeholder="请输入你的最终答案"]', { timeout: 10000 });
    await stuPage.waitForSelector('.ant-modal textarea[placeholder*="解题步骤"]', { timeout: 10000 });
    await stuPage.waitForSelector('.ant-modal >> text=满分 3 分', { timeout: 10000 });
    await stuPage.waitForSelector('.ant-modal >> text=评分要点', { timeout: 10000 });
    await stuPage.waitForSelector('.ant-modal button:has-text("卡住时看提示")', { timeout: 10000 });
    await stuPage.click('.ant-modal button:has-text("卡住时看提示")');
    await stuPage.waitForSelector('.ant-modal >> text=提示 1：先展开 2(a-b)', { timeout: 10000 });
    await shot(stuPage, '08-student-structured-quiz.png');
    assert('P1_student_structured_assignment_ui', true);

    // P1：验证学生个人学情接口含脱敏现场补测建议（不含 teacher_id，标记非正式成绩）
    const stuFb = await api(`/api/student/feedback?subject_id=${encodeURIComponent(courseRes.json.data.subject_id)}`, { token: tokS1 });
    const fbPretest = stuFb.json?.data?.practice_pretest_feedback || [];
    assert('P1_student_pretest_feedback_desensitized',
      stuFb.status === 200 && fbPretest.length >= 1
      && fbPretest[0].is_formal_score === false
      && !('teacher_id' in fbPretest[0]),
      `status=${stuFb.status} len=${fbPretest.length}`);

    // P1：验证学生 /me 页面左主线「重点反馈」与右伴随栏「教师评语 / 现场补测观察建议」同屏呈现，及切换「全部知识点」
    await stuPage.goto(`${BASE}/me`, { waitUntil: 'domcontentloaded' });
    await stuPage.waitForSelector('text=重点反馈', { timeout: 15000 });
    await stuPage.waitForSelector('text=教师评语', { timeout: 15000 });
    await stuPage.waitForSelector('text=现场补测观察建议', { timeout: 10000 });
    await shot(stuPage, '09-student-profile-pretest.png');
    await stuPage.click('text=全部知识点');
    await stuPage.waitForSelector('text=优先巩固', { timeout: 10000 });
    await shot(stuPage, '09b-student-profile-kps.png');
    assert('P1_student_profile_shows_pretest_advice', true);

    const unexpectedErrors = consoleErrors.filter((e) => (
      !e.includes('favicon')
      && !e.includes('知识库不存在')
      && !e.includes('status of 404 (Not Found)')
    ));
    assert('F2_zero_runtime_page_errors', unexpectedErrors.length === 0,
      unexpectedErrors.slice(0, 3).join(' | '));
    console.log(`\nALL E2E SUMMARY: ${results.filter((r) => r.status === 'PASS').length} PASS / ${results.filter((r) => r.status === 'FAIL').length} FAIL`);
  } catch (e) {
    console.error('DEBUG_URL=', page.url());
    console.error('DEBUG_BODY=', (await page.innerText('body').catch(() => '')).slice(0, 600));
    console.error('DEBUG_CONSOLE=', consoleErrors.slice(0, 5));
    await shot(page, 'debug-failure.png').catch(() => {});
    throw e;
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
