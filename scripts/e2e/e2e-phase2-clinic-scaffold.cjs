/* eslint-disable no-console */
/**
 * 第二阶段隔离真实浏览器 E2E 验收（Playwright + 系统 Microsoft Edge）
 *
 * 覆盖核心用户流程：
 * 1. 跨班无权限学生请求 reveal 被 403 拦截；
 * 2. 学生从优先薄弱点进入伴学针对性练习 → 点击阶梯提示（含教师提示与无提示题的苏格拉底引导，零答案泄露）→ 答错后一键归档错因并展示改进建议；
 * 3. 在卡住的题上显式点击「卡住了，先看解析」→ 展开参考答案与诚实声明 → 提交后记为「看答案后练习（不计入掌握度）」，掌握度与有效证据绝不虚增；
 * 4. 点击「巩固下一道同考点题」独立答对同考点题，并完成一次有效复测 → 返回知识图谱核验「有效证据 / 有效复习 / 看答案后练习 / 错因诊所 / 用过提示」全部一致；
 * 5. 在图谱证据面板内对未标错因的错答卡现场一键补标错因，错因诊所实时更新；教师端学生认知图谱证据面板看到一致的分列数据与错因诊所。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8014';
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(require('os').tmpdir(), 'rag-phase2-e2e-shots');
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

  const stuUser = `p2_stu_${suffix}`;
  const goodUser = `p2_good_${suffix}`;
  const outUser = `p2_out_${suffix}`;
  const regS = await api('/api/auth/register', { method: 'POST', body: { username: stuUser, password: pass, display_name: '陈小甲' } });
  const regG = await api('/api/auth/register', { method: 'POST', body: { username: goodUser, password: pass, display_name: '周小乙' } });
  const regO = await api('/api/auth/register', { method: 'POST', body: { username: outUser, password: pass, display_name: '外班生' } });
  assert('A1_register_students', regS.status === 200 && regG.status === 200 && regO.status === 200);
  const stuId = regS.json.data.id;

  const loginS = await api('/api/auth/login', { method: 'POST', body: { username: stuUser, password: pass } });
  const loginG = await api('/api/auth/login', { method: 'POST', body: { username: goodUser, password: pass } });
  const loginO = await api('/api/auth/login', { method: 'POST', body: { username: outUser, password: pass } });
  const tokS = loginS.json.data.token;
  const tokG = loginG.json.data.token;
  const tokO = loginO.json.data.token;

  // 教师建课程与班级，陈小甲入班
  const courseRes = await api('/api/teacher/courses', {
    method: 'POST', token: tokT,
    body: { title: `整式错因诊所课_${suffix}`, description: '第二阶段隔离浏览器验收课程' },
  });
  assert('A2_create_course', courseRes.status === 200 && Boolean(courseRes.json?.data?.id));
  const courseId = courseRes.json.data.id;
  const subjectId = courseRes.json.data.subject_id;

  const clsRes = await api(`/api/teacher/courses/${courseId}/classes`, {
    method: 'POST', token: tokT, body: { name: '一班' },
  });
  assert('A3_create_class', clsRes.status === 200);
  const classA = clsRes.json.data;

  const joinRes = await api('/api/student/courses/join', {
    method: 'POST', token: tokS, body: { code: classA.join_code },
  });
  const joinGoodRes = await api('/api/student/courses/join', {
    method: 'POST', token: tokG, body: { code: classA.join_code },
  });
  assert('A4_student_join_class', joinRes.status === 200 && joinGoodRes.status === 200, joinRes.text.slice(0, 120));

  // 教师录入 3 道同知识点「去括号」题目：q1 带教师提示与课件页码出处，q2/q3 不带提示（走苏格拉底脚手架）
  const q1Res = await api(`/api/teacher/courses/${courseId}/questions`, {
    method: 'POST', token: tokT,
    body: {
      knowledge_point: '去括号',
      type: 'single_choice',
      question: '化简 -(a - 2b) 的正确结果是？',
      options: ['-a + 2b', '-a - 2b', 'a - 2b', 'a + 2b'],
      answer: 'A',
      explanation: '括号前是负号，去括号后各项都要变号。',
      hints: ['注意括号前的负号要同时作用在 a 和 -2b 上', '负负得正：-(-2b) 变成 +2b'],
      textbook_source: {
        doc_id: 'f:代数讲义.pdf',
        file_name: '代数讲义.pdf',
        page: 2,
        display_page: 3,
        snippet: '括号前是负号时，去掉括号和负号后，括号内各项都要改变符号。',
      },
      full_score: 2,
    },
  });
  const q2Res = await api(`/api/teacher/courses/${courseId}/questions`, {
    method: 'POST', token: tokT,
    body: {
      knowledge_point: '去括号',
      type: 'single_choice',
      question: '化简 -2(x - 3) 的正确结果是？',
      options: ['-2x - 6', '-2x + 6', '2x - 6', '-2x + 3'],
      answer: 'B',
      explanation: '-2 乘以 x 得 -2x，-2 乘以 -3 得 +6。',
      full_score: 2,
    },
  });
  const q3Res = await api(`/api/teacher/courses/${courseId}/questions`, {
    method: 'POST', token: tokT,
    body: {
      knowledge_point: '去括号',
      type: 'single_choice',
      question: '化简 4 - (y - 1) 的正确结果是？',
      options: ['3 - y', '5 - y', '5 + y', '3 + y'],
      answer: 'B',
      explanation: '4 - y + 1 = 5 - y。',
      full_score: 2,
    },
  });
  assert('A5_create_3_same_kp_questions', q1Res.status === 200 && q2Res.status === 200 && q3Res.status === 200);
  const q1 = q1Res.json.data;
  const q2 = q2Res.json.data;
  const q3 = q3Res.json.data;
  const kpId = q1.knowledge_point_id;
  assert('A6_kp_id_consistent', Boolean(kpId) && kpId === q2.knowledge_point_id && kpId === q3.knowledge_point_id);

  // 写入隔离数据目录下的课程知识图谱（gn_p2_bracket=去括号 -> gn_p2_simplify=整式化简），不调用任何在线模型
  const pyExe = process.env.E2E_PYTHON || path.resolve(__dirname, '../../venv/Scripts/python.exe');
  const pyEnv = { ...process.env };
  delete pyEnv.PYTHONPATH;
  execFileSync(pyExe, [
    '-c',
    [
      'import json, sys',
      'from pathlib import Path',
      'from config.path_config import get_data_dir',
      'from rag.vector_store import _safe_dir_name',
      'sub = sys.argv[1]',
      'gdir = Path(get_data_dir()) / "knowledge_graph"',
      'gdir.mkdir(parents=True, exist_ok=True)',
      'doc = {"subject_id": sub, "nodes":[{"id":"gn_p2_bracket","label":"去括号","type":"concept","weight":3},{"id":"gn_p2_simplify","label":"整式化简","type":"skill","weight":4}],"edges":[{"source":"gn_p2_simplify","target":"gn_p2_bracket","relation":"前置条件"}]}',
      '(gdir / f"{_safe_dir_name(sub)}.json").write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")',
    ].join('; '),
    subjectId,
  ], { cwd: path.resolve(__dirname, '../..'), env: pyEnv });
  const graphNodeId = 'gn_p2_bracket';

  // 权限门禁：外班未选课学生不能通过 reveal 偷看答案
  const outReveal = await api(`/api/quiz/reveal/${q2.id}`, { method: 'POST', token: tokO });
  assert('B1_outsider_reveal_blocked_403', outReveal.status === 403, `status=${outReveal.status}`);

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const consoleErrors = [];
  const autoForbiddenRequests = [];
  let allowExplicitReveal = false;

  try {
    const stuCtx = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: 'zh-CN' });
    await stuCtx.addInitScript((tk) => { localStorage.setItem('edu_user_token', tk); }, tokS);
    const page = await stuCtx.newPage();
    page.on('pageerror', (err) => consoleErrors.push(String(err)));
    page.on('request', (req) => {
      const u = req.url();
      if (u.includes('/api/tutor/stream') || u.includes('/api/quiz/variant')) {
        autoForbiddenRequests.push(u);
      }
      if (u.includes('/api/quiz/reveal/') && !allowExplicitReveal) {
        autoForbiddenRequests.push(`unexpected_reveal:${u}`);
      }
    });

    // 进入针对性练习页
    const targetUrl = `${BASE}/student?subject=${encodeURIComponent(subjectId)}&kp=${encodeURIComponent('去括号')}&kpId=${encodeURIComponent(kpId)}&action=practice${graphNodeId ? `&graphNode=${encodeURIComponent(graphNodeId)}` : ''}`;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="targeted-ready"] [data-testid="practice-card"]', { timeout: 15000 });
    assert('C1_no_auto_reveal_or_llm_on_enter', autoForbiddenRequests.length === 0, autoForbiddenRequests.join(','));

    // 1) 在 q1 上点击阶梯提示 → 验证教师提示展示且无自动 reveal
    const item1 = page.locator(`[data-testid="practice-item"][data-question-id="${q1.id}"]`);
    await item1.locator('[data-testid="practice-hint-btn"]').click();
    await item1.locator('[data-testid="practice-hints-box"]').waitFor({ state: 'visible', timeout: 8000 });
    const hint1Text = await item1.locator('[data-testid="practice-hints-box"]').innerText();
    assert('C2_teacher_hint_step1_visible', hint1Text.includes('括号前的负号') && !hint1Text.includes('-a + 2b'));

    // 在 q1 提交错误选项 B，随后一键标记错因「计算失误」
    await item1.locator('.ant-radio-wrapper').nth(1).click();
    await item1.locator('[data-testid="practice-submit"]').click();
    await item1.locator('[data-testid="practice-result"][data-verdict="wrong"]').waitFor({ state: 'visible', timeout: 10000 });
    await item1.locator('[data-testid="practice-cause-tag"][data-cause-code="calculation"]').click();
    await item1.locator('[data-testid="practice-cause-archived"]').waitFor({ state: 'visible', timeout: 8000 });
    const adviceText = await item1.locator('[data-testid="practice-cause-advice"]').innerText();
    assert('C3_wrong_attempt_tagged_with_clinic_advice', adviceText.includes('分步书写'));
    assert('C3b_next_sibling_button_ready', (await item1.locator('[data-testid="practice-next-sibling"]').count()) === 1);
    await shot(page, 'p2-01-hint-and-error-clinic.png');

    // 2) 在无预设提示的 q2 上点击阶梯提示（验证苏格拉底引导不泄题），再显式点击「卡住了，先看解析」并重做
    const item2 = page.locator(`[data-testid="practice-item"][data-question-id="${q2.id}"]`);
    await item2.locator('[data-testid="practice-hint-btn"]').click();
    await item2.locator('[data-testid="practice-hints-box"]').waitFor({ state: 'visible', timeout: 8000 });
    const scaffoldText = await item2.locator('[data-testid="practice-hints-box"]').innerText();
    assert('C4_scaffold_hint_zero_answer_leak',
      scaffoldText.includes('审题定位') && !scaffoldText.includes('-2x + 6') && !scaffoldText.includes('乘以 -3'));

    allowExplicitReveal = true;
    await item2.locator('[data-testid="practice-reveal-btn"]').click();
    await item2.locator('[data-testid="practice-reveal-panel"]').waitFor({ state: 'visible', timeout: 8000 });
    allowExplicitReveal = false;
    const revPanelText = await item2.locator('[data-testid="practice-reveal-panel"]').innerText();
    assert('C5_explicit_reveal_shows_explanation_and_honest_notice',
      revPanelText.includes('-2x + 6') && revPanelText.includes('不虚增掌握度'));

    // 选择正确答案 B 并提交 → 必须标记为 after_reveal，掌握度维持 1/3 (0.3333)
    await item2.locator('.ant-radio-wrapper').nth(1).click();
    await item2.locator('[data-testid="practice-submit"]').click();
    await item2.locator('[data-testid="practice-after-reveal-note"]').waitFor({ state: 'visible', timeout: 10000 });
    const evAfterReveal = await api(`/api/student/knowledge-points/${encodeURIComponent(kpId)}/evidence?subject_id=${encodeURIComponent(subjectId)}`, { token: tokS });
    assert('C6_after_reveal_does_not_inflate_mastery',
      evAfterReveal.status === 200
      && evAfterReveal.json.data.learning_state.evidence_count === 1
      && evAfterReveal.json.data.learning_state.mastery_level === 0.3333
      && evAfterReveal.json.data.attempt_breakdown.after_reveal_count === 1,
      JSON.stringify(evAfterReveal.json?.data?.attempt_breakdown));
    await shot(page, 'p2-02-honest-after-reveal.png');

    // 3) 点击「巩固下一道同考点题」，独立答对 q3（掌握度升至 50%），再进入重练模式对 q3 复测答对（升至 55.56%）
    await item2.locator('[data-testid="practice-next-sibling"]').click();
    const item3 = page.locator(`[data-testid="practice-item"][data-question-id="${q3.id}"]`);
    await item3.locator('.ant-radio-wrapper').nth(1).click();
    await item3.locator('[data-testid="practice-submit"]').click();
    await item3.locator('[data-testid="practice-result"][data-verdict="correct"]').waitFor({ state: 'visible', timeout: 10000 });

    await page.locator('[data-testid="targeted-all-done"] [data-testid="targeted-review-start"]').click();
    await page.waitForSelector('[data-testid="targeted-review-ready"]', { timeout: 10000 });
    const revItem3 = page.locator(`[data-testid="targeted-review-ready"] [data-testid="practice-item"][data-question-id="${q3.id}"]`);
    await revItem3.locator('.ant-radio-wrapper').nth(1).click();
    await revItem3.locator('[data-testid="practice-submit"]').click();
    await revItem3.locator('[data-testid="practice-result"][data-verdict="correct"]').waitFor({ state: 'visible', timeout: 10000 });

    // 再用 API 对 q1 提交一次未标错因的复测错答，方便验证证据面板内直接补标错因！
    // （此时：独立 2 题 [q1错, q3对] + 有效复习 2 题 [q1错, q3对] + 看答案后练习 1 次 [q2]）
    const extraWrong = await api('/api/tutor/practice/answer', {
      method: 'POST', token: tokS,
      body: { subject_id: subjectId, question_id: q1.id, answer: 'C', client_token: `p2-extra-${suffix}` },
    });
    assert('C7_extra_untagged_review_wrong_recorded', extraWrong.status === 200);

    // 4) 进入个人学情图谱页核验分列指标与证据面板现场补标错因
    const meGraphUrl = `${BASE}/me?subject=${encodeURIComponent(subjectId)}&days=30&tab=graph${graphNodeId ? `&node=${encodeURIComponent(graphNodeId)}` : ''}&kp=${encodeURIComponent(kpId)}`;
    await page.goto(meGraphUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="learning-evidence-panel"]', { timeout: 20000 });
    await page.waitForSelector('[data-testid="evidence-review-count"]', { timeout: 15000 });

    const evCountText = (await page.locator('[data-testid="evidence-count"]').first().innerText()).trim();
    const revCountText = (await page.locator('[data-testid="evidence-review-count"]').first().innerText()).trim();
    const afterRevText = (await page.locator('[data-testid="evidence-after-reveal-count"]').first().innerText()).trim();
    assert('D1_evidence_panel_separates_independent_review_and_after_reveal',
      evCountText === '2' && revCountText.includes('2 题（对 1/错 1）') && afterRevText.includes('1 次（不计掌握）'),
      `ev=${evCountText} rev=${revCountText} after=${afterRevText}`);

    // 在证据面板展开全部历史，并在最新未标错因的错答卡上一键补标「审题偏差」
    const histToggle = page.locator('[data-testid="evidence-history-toggle"]');
    if (await histToggle.count() > 0) await histToggle.first().click();
    await page.waitForSelector('[data-testid="evidence-attempt-cause-picker"]', { timeout: 10000 });
    await page.locator('[data-testid="evidence-attempt-tag-cause"][data-cause-code="misread"]').first().click();
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="evidence-error-clinic"]');
      return Boolean(el && el.textContent && el.textContent.includes('计算失误') && el.textContent.includes('审题偏差'));
    }, null, { timeout: 10000 });
    const panelBodyText = await page.locator('[data-testid="learning-evidence-panel"]').innerText();
    assert('D2_inline_error_clinic_updated_and_shows_used_hint_tag',
      panelBodyText.includes('计算失误 1 次')
      && panelBodyText.includes('审题偏差 1 次')
      && panelBodyText.includes('用过提示')
      && !panelBodyText.includes('after_reveal')
      && !panelBodyText.includes('knowledge_point_id'),
      panelBodyText.slice(0, 260));
    await shot(page, 'p2-03-graph-evidence-breakdown.png');

    // 4b) 在图谱证据面板点击「查看课件原页」→ 弹出课件原页对照抽屉，显示第 3 页原文摘录
    await page.locator('[data-testid="evidence-open-textbook"]').first().click();
    await page.waitForSelector('[data-testid="textbook-page-drawer"]', { timeout: 10000 });
    await page.waitForSelector('[data-testid="textbook-page-excerpt"]', { timeout: 10000 });
    const tbFileAttr = await page.locator('[data-testid="textbook-page-drawer"]').getAttribute('data-file');
    const tbExcerpt = await page.locator('[data-testid="textbook-page-drawer"]').innerText();
    assert('D3_textbook_page_drawer_shows_anchor_page_and_excerpt',
      tbFileAttr === '代数讲义.pdf' && tbExcerpt.includes('第 3 页') && tbExcerpt.includes('改变符号'),
      `file=${tbFileAttr} text=${tbExcerpt.slice(0, 140)}`);
    await shot(page, 'p3-01-textbook-page-drawer.png');

    // 5) 核对教师端证据接口返回完全一致的细分统计与错因诊所
    const teaEv = await api(`/api/teacher/classes/${classA.id}/students/${stuId}/knowledge-points/${encodeURIComponent(kpId)}/evidence`, { token: tokT });
    assert('E1_teacher_evidence_matches_student_breakdown_and_clinic',
      teaEv.status === 200
      && teaEv.json?.data?.attempt_breakdown?.independent_count === 2
      && teaEv.json?.data?.attempt_breakdown?.effective_review_count === 2
      && teaEv.json?.data?.attempt_breakdown?.after_reveal_count === 1
      && teaEv.json?.data?.error_clinic?.tagged_wrong_attempts === 2);

    // 6) 准备包含「化简」（contained 待确认知识点）的 3 步参考解法正式作业：陈小甲第 1 步分歧失分，周小乙全对
    const qStepRes = await api(`/api/teacher/courses/${courseId}/questions`, {
      method: 'POST', token: tokT,
      body: {
        knowledge_point: '化简',
        type: 'short_answer',
        question: '分步化简 2(a - b) + (a - 3b)',
        answer: '3a - 5b',
        full_score: 2,
        reference_steps: ['2a - 2b + a - 3b', '3a - 2b - 3b', '3a - 5b'],
        scoring_points: [
          { id: 'P1', label: '正确去括号', full_score: 1 },
          { id: 'P2', label: '合并同类项', full_score: 1 },
        ],
      },
    });
    assert('G1_create_contained_kp_step_question', qStepRes.status === 200);
    const qStep = qStepRes.json.data;
    const asgRes = await api(`/api/teacher/courses/${courseId}/assignments`, {
      method: 'POST', token: tokT,
      body: { class_id: classA.id, title: `随堂步骤测_${suffix}`, question_ids: [qStep.id] },
    });
    const asgId = asgRes.json.data.id;
    await api(`/api/teacher/assignments/${asgId}/publish`, { method: 'POST', token: tokT });

    const sTask = (await api(`/api/student/assignments/${asgId}`, { token: tokS })).json.data.my_tasks[0].id;
    const gTask = (await api(`/api/student/assignments/${asgId}`, { token: tokG })).json.data.my_tasks[0].id;
    const sStepAns = await api('/api/quiz/answer', {
      method: 'POST', token: tokS,
      body: {
        question_id: qStep.id,
        user_answer: '3a + b',
        student_steps: ['2a + 2b + a - 3b', '3a - b'],
        source_task_id: sTask,
        client_token: `p3-step-s-${suffix}`,
      },
    });
    await api('/api/quiz/answer', {
      method: 'POST', token: tokG,
      body: {
        question_id: q1.id,
        user_answer: 'A',
        client_token: `p3-q1-g-${suffix}`,
      },
    });
    const gStepAns = await api('/api/quiz/answer', {
      method: 'POST', token: tokG,
      body: {
        question_id: qStep.id,
        user_answer: '3a - 5b',
        student_steps: ['2a - 2b + a - 3b', '3a - 2b - 3b', '3a - 5b'],
        source_task_id: gTask,
        client_token: `p3-step-g-${suffix}`,
      },
    });
    await api(`/api/teacher/classes/${classA.id}/attempts/${sStepAns.json.data.attempt_id}/regrade`, {
      method: 'POST', token: tokT,
      body: { is_correct: false, score: 0, reason: '第 1 步去括号符号错误' },
    });
    await api(`/api/teacher/classes/${classA.id}/attempts/${gStepAns.json.data.attempt_id}/regrade`, {
      method: 'POST', token: tokT,
      body: { is_correct: true, score: 2, reason: '步骤完整正确' },
    });

    // 7) 教师端 UI 验收：待确认映射一键认领 + 步骤对比展开后续完整参考步 + 讲评方案仅向失分生分层派发补弱
    const teaCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await teaCtx.addInitScript((tk) => { localStorage.setItem('edu_user_token', tk); }, tokT);
    const teaPage = await teaCtx.newPage();
    teaPage.on('pageerror', (err) => consoleErrors.push(String(err)));

    await teaPage.goto(`${BASE}/teacher?course=${encodeURIComponent(courseId)}&class=${encodeURIComponent(classA.id)}&section=analytics`, { waitUntil: 'domcontentloaded' });
    await teaPage.waitForSelector('text=知识点与图谱', { timeout: 15000 });
    await teaPage.click('text=知识点与图谱');
    await teaPage.waitForSelector('[data-testid="open-kp-mapping-drawer"]', { timeout: 10000 });
    await teaPage.click('[data-testid="open-kp-mapping-drawer"]');
    await teaPage.waitForSelector('[data-testid="kp-mapping-drawer"]', { timeout: 10000 });
    await teaPage.waitForSelector('[data-testid="kp-bind-candidate"]', { timeout: 10000 });
    await shot(teaPage, 'p3-02-kp-mapping-drawer.png');
    await teaPage.locator('[data-testid="kp-bind-candidate"]').first().click();
    await teaPage.waitForFunction(() => {
      const el = document.querySelector('[data-testid="kp-mapping-drawer"]');
      return Boolean(el && el.textContent && el.textContent.includes('待确认 / 未关联 (0)'));
    }, null, { timeout: 10000 });
    assert('G2_teacher_kp_mapping_bound_in_ui', true);
    await teaPage.locator('.ant-drawer-open .ant-drawer-close').first().click();
    await teaPage.waitForSelector('.ant-drawer-open', { state: 'hidden', timeout: 5000 });

    // 打开陈小甲答卷 → 步骤 diff → 点击展开首分歧后的其余 2 步完整参考解法
    await teaPage.click('text=总览与行动');
    await teaPage.waitForSelector('text=答卷/改判', { timeout: 10000 });
    await teaPage.locator('tr', { hasText: '陈小甲' }).locator('button:has-text("答卷/改判")').click();
    await teaPage.waitForSelector('[data-testid="attempt-diff-btn"]', { timeout: 12000 });
    await teaPage.locator(`[data-testid="attempt-diff-btn"][data-attempt-id="${sStepAns.json.data.attempt_id}"]`).click();
    await teaPage.waitForSelector('[data-testid="stepdiff-toggle-remaining-ref"]', { timeout: 10000 });
    await teaPage.click('[data-testid="stepdiff-toggle-remaining-ref"]');
    await teaPage.waitForSelector('[data-testid="stepdiff-remaining-ref"]', { timeout: 8000 });
    const remRefText = await teaPage.locator('[data-testid="stepdiff-remaining-ref"]').innerText();
    assert('G3_stepdiff_expands_remaining_reference_steps',
      remRefText.includes('3a - 2b - 3b') && remRefText.includes('3a - 5b'),
      remRefText.slice(0, 120));
    await shot(teaPage, 'p3-03-stepdiff-full-ref.png');

    // 切到「讲评方案与补测」→ 生成方案 → 选「仅分层派发给失分 / 待补测学生」发布 → 验证陈小甲收到、周小乙未被打扰
    await teaPage.goto(`${BASE}/teacher?course=${encodeURIComponent(courseId)}&class=${encodeURIComponent(classA.id)}&section=review`, { waitUntil: 'domcontentloaded' });
    await teaPage.waitForSelector('button:has-text("生成讲评方案")', { timeout: 15000 });
    await teaPage.click('button:has-text("生成讲评方案")');
    await teaPage.waitForSelector('button:has-text("一键发布为补弱作业")', { timeout: 15000 });
    await teaPage.click('button:has-text("一键发布为补弱作业")');
    await teaPage.waitForSelector('[data-testid="remedial-target-mode"]', { timeout: 10000 });
    await teaPage.click('text=仅分层派发给失分');
    await teaPage.waitForSelector('[data-testid="remedial-target-students"]', { timeout: 8000 });
    await shot(teaPage, 'p3-04-targeted-remedial-modal.png');
    await teaPage.click('button:has-text("确认发布并下发任务")');
    await teaPage.waitForTimeout(800);

    const stuAsgs = (await api('/api/student/assignments', { token: tokS })).json.data.assignments;
    const goodAsgs = (await api('/api/student/assignments', { token: tokG })).json.data.assignments;
    assert('G4_subgroup_remedial_reaches_weak_only',
      stuAsgs.length === 2 && goodAsgs.length === 1,
      `weak=${stuAsgs.length} good=${goodAsgs.length}`);

    assert('F1_zero_forbidden_auto_requests', autoForbiddenRequests.length === 0, autoForbiddenRequests.join(','));
    const unexpectedErrors = consoleErrors.filter((e) => !e.includes('favicon'));
    assert('F2_zero_runtime_page_errors', unexpectedErrors.length === 0, unexpectedErrors.join(' | '));

    console.log(`\nPHASE 2 E2E SUMMARY: ${results.filter((r) => r.status === 'PASS').length} PASS / ${results.filter((r) => r.status === 'FAIL').length} FAIL`);
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('PHASE 2 E2E FAILED:', err);
  process.exit(1);
});
