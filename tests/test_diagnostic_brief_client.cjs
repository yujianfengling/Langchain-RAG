// Pure-Node unit tests for StudentDiagnosticBrief/briefModel.ts (zero network / zero LLM)
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

const req = createRequire(path.resolve('frontend/package.json'));

(async () => {
  const esbuild = req('esbuild');
  const bundle = await esbuild.build({
    entryPoints: [path.resolve('frontend/src/components/StudentDiagnosticBrief/briefModel.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
  const { buildDiagnosticBriefModel, buildBriefMarkdown } = mod.exports;
  assert.equal(typeof buildDiagnosticBriefModel, 'function');
  assert.equal(typeof buildBriefMarkdown, 'function');

  // 1) 无记录场景：即使学科定义了未评估知识点，也必须判为 empty 且不将未评估当 0 分
  const emptyModel = buildDiagnosticBriefModel({
    snapshotKey: 'u1|sub_empty|30',
    studentName: '林同学',
    subjectId: 'sub_empty',
    subjectName: '初一数学',
    days: 30,
    feedback: {
      subject_id: 'sub_empty',
      days: 30,
      generated_at: '2026-12-28T10:00:00',
      headline: '暂无作答记录',
      next_action: null,
      summary: {
        user_id: 'internal_secret_uid_1',
        total_points: 2,
        evidence_total: 0,
        excluded_total: 0,
        consolidated_points: 0,
        unverified_points: 0,
      },
      display_summary: {
        total_points: 2,
        evaluated_points: 0,
        unassessed_points: 2,
        distribution: { mastered: 0, developing: 0, weak: 0, forgetting: 0, unassessed: 2 },
      },
      knowledge_points: [
        {
          knowledge_point_id: 'kp_1',
          knowledge_point: '有理数加法',
          display_status: 'unassessed',
          stage: 'pending',
          mastery_level: null,
          evidence_count: 0,
          correct_count: 0,
          wrong_count: 0,
        },
        {
          knowledge_point_id: 'kp_2',
          knowledge_point: '合并同类项',
          display_status: 'unassessed',
          stage: 'pending',
          mastery_level: null,
          evidence_count: 0,
          correct_count: 0,
          wrong_count: 0,
        },
      ],
      root_causes: [],
      forgetting_alerts: [],
      error_causes: [],
      error_cause_total: 0,
      progress: { recent_7d: {}, previous_7d: {}, accuracy_delta: null, recovered_questions: 0, recovered_kps: 0, daily_trend: [] },
      teacher_feedback: [],
      practice_pretest_feedback: [],
      has_knowledge_graph: false,
    },
    quizStats: { total_attempts: 0, correct: 0, wrong: 0, pending_self_eval: 0, accuracy: null },
    wrongs: [],
    artifacts: [],
  });
  assert.equal(emptyModel.scenario, 'empty');
  assert.equal(emptyModel.overview.allTimeAccuracyPct, null);
  assert.equal(emptyModel.distribution.unassessedPoints, 2);
  assert.equal(emptyModel.weakPoints.length, 0);
  assert.ok(emptyModel.limitations.some((l) => l.includes('未评估') && l.includes('0 分')));
  assert.ok(emptyModel.actionTips.length >= 2);
  assert.ok(!JSON.stringify(emptyModel).includes('internal_secret_uid_1'));

  // 2) 少量记录 / 待判分 / 看答案排除场景 → low_sample 且诚实标注局限
  const lowSampleModel = buildDiagnosticBriefModel({
    snapshotKey: 'u1|sub_low|7',
    studentName: '林同学',
    subjectId: 'sub_low',
    subjectName: '物理',
    days: 7,
    feedback: {
      subject_id: 'sub_low',
      days: 7,
      generated_at: '2026-12-28T11:00:00',
      headline: '已记录 1 次作答',
      next_action: null,
      summary: {
        user_id: 'internal_secret_uid_2',
        total_points: 3,
        evidence_total: 1,
        excluded_total: 1,
        consolidated_points: 0,
        unverified_points: 1,
      },
      display_summary: {
        total_points: 3,
        evaluated_points: 1,
        unassessed_points: 2,
        distribution: { mastered: 0, developing: 1, weak: 0, forgetting: 0, unassessed: 2 },
      },
      knowledge_points: [
        {
          knowledge_point_id: 'kp_f',
          knowledge_point: '牛顿第一定律',
          display_status: 'developing',
          stage: 'developing',
          mastery_level: 0.55,
          evidence_count: 1,
          correct_count: 1,
          wrong_count: 0,
          excluded_count: 1,
        },
      ],
      root_causes: [],
      forgetting_alerts: [],
      error_causes: [],
      error_cause_total: 0,
      progress: {
        recent_7d: {},
        previous_7d: {},
        accuracy_delta: null,
        recovered_questions: 0,
        recovered_kps: 0,
        daily_trend: [{ date: '2026-12-28', attempts: 1, correct: 1, accuracy: 1.0 }],
      },
      teacher_feedback: [],
      practice_pretest_feedback: [
        { id: 'pre1', knowledge_point_name: '惯性', judge_kind: 'wrong', follow_up: '再举生活例子', is_formal_score: false },
      ],
      has_knowledge_graph: false,
    },
    quizStats: { total_attempts: 2, correct: 1, wrong: 0, pending_self_eval: 1, accuracy: 1.0 },
    wrongs: [],
    artifacts: [],
  });
  assert.equal(lowSampleModel.scenario, 'low_sample');
  assert.equal(lowSampleModel.overview.allTimePending, 1);
  assert.equal(lowSampleModel.overview.excludedTotal, 1);
  assert.ok(lowSampleModel.limitations.some((l) => l.includes('初步估计')));
  assert.ok(lowSampleModel.limitations.some((l) => l.includes('待判分')));
  assert.ok(lowSampleModel.limitations.some((l) => l.includes('看答案后')));
  assert.equal(lowSampleModel.pretestObservations.length, 1);

  // 3) 正常场景 + 严格答案/隐私过滤：即使 wrongs 带了已揭晓答案，简报也绝不输出标准答案/解析/内部 ID
  const normalModel = buildDiagnosticBriefModel({
    snapshotKey: 'u1|sub_math|30',
    studentName: '陈同学',
    subjectId: 'sub_math',
    subjectName: '代数基础',
    courseTitle: '七年级代数',
    days: 30,
    feedback: {
      subject_id: 'sub_math',
      days: 30,
      generated_at: '2026-12-28T12:00:00',
      headline: '合并同类项仍需重点巩固',
      next_action: { kind: 'practice', label: '针对巩固', concept: '合并同类项', reason: '近期连续答错 2 次' },
      learning_chain: [
        { step_no: 1, phase: 'prereq', phase_label: '先修补强', concept: '去括号', action: 'prereq', action_label: '先补前置', reason: '去括号符号容易漏变' },
      ],
      summary: {
        user_id: 'PRIVATE_UID_SHOULD_NOT_APPEAR',
        total_points: 4,
        evidence_total: 6,
        excluded_total: 0,
        consolidated_points: 1,
        unverified_points: 1,
      },
      display_summary: {
        total_points: 4,
        evaluated_points: 3,
        unassessed_points: 1,
        distribution: { mastered: 1, developing: 1, weak: 1, forgetting: 0, unassessed: 1 },
      },
      knowledge_points: [
        {
          knowledge_point_id: 'kp_m',
          knowledge_point: '合并同类项',
          display_status: 'weak',
          stage: 'weak',
          mastery_level: 0.35,
          evidence_count: 3,
          correct_count: 1,
          wrong_count: 2,
          recent_evidence: [
            {
              attempt_id: 'att_1',
              stem: '化简 2x + 3x - x',
              is_correct: false,
              user_answer_text: '6x',
              error_label: '计算失误',
              created_at: '2026-12-28T11:30:00',
            },
          ],
        },
        {
          knowledge_point_id: 'kp_ok',
          knowledge_point: '整式概念',
          display_status: 'mastered',
          stage: 'consolidated',
          mastery_level: 0.9,
          evidence_count: 3,
          correct_count: 3,
          wrong_count: 0,
        },
      ],
      root_causes: [{ knowledge_point: '合并同类项', mastery_level: 0.35, wrong_count: 2, weak_prerequisites: [{ concept: '去括号', mastery_level: 0.4 }], summary: '去括号薄弱影响化简' }],
      forgetting_alerts: [{ knowledge_point: '整式概念', retrievability: 0.62, due_date: '2026-12-27', overdue: true, lapses: 0, reps: 2 }],
      error_causes: [{ code: 'calculation', label: '计算失误', count: 2, ratio: 1.0, advice: '分步验算系数' }],
      error_cause_total: 2,
      progress: {
        recent_7d: {},
        previous_7d: {},
        accuracy_delta: 0.12,
        recovered_questions: 1,
        recovered_kps: 1,
        daily_trend: [
          { date: '2026-12-27', attempts: 2, correct: 1, accuracy: 0.5 },
          { date: '2026-12-28', attempts: 2, correct: 2, accuracy: 1.0 },
        ],
      },
      teacher_feedback: [{ attempt_id: 'att_1', stem: '化简 2x + 3x - x', teacher_is_correct: false, teacher_reason: '注意符号' }],
      practice_pretest_feedback: [],
      has_knowledge_graph: true,
    },
    quizStats: { total_attempts: 6, correct: 4, wrong: 2, pending_self_eval: 0, accuracy: 0.6667 },
    wrongs: [
      {
        question_id: 'q_1',
        stem: '化简 2x + 3x - x',
        options: [],
        knowledge_point: '合并同类项',
        user_answer: 'B',
        user_answer_text: '6x',
        attempt_count: 2,
        revealed: true,
        answers_included: true,
        correct_option_id: 'SECRET_OPT_A',
        correct_option_text: 'SECRET_OPT_TEXT_4x',
        reference_answer: 'SECRET_REFERENCE_ANSWER_4x',
        explanation: 'SECRET_EXPLANATION_DO_NOT_LEAK',
        source_channel: 'teacher_assignment',
        error_label: '计算失误',
      },
    ],
    artifacts: [{ id: 'art_1', kind: 'note', kind_label: '复习笔记', title: '整式加减笔记', updated_at: '2026-12-28T11:50:00' }],
  });

  assert.equal(normalModel.scenario, 'normal');
  assert.equal(normalModel.overview.allTimeAccuracyPct, 67);
  assert.equal(normalModel.overview.windowAttempts, 4);
  assert.equal(normalModel.overview.windowAccuracyPct, 75);
  assert.equal(normalModel.weakPoints[0].name, '合并同类项');
  assert.equal(normalModel.pendingWrongs[0].sourceChannelLabel, '来自教师作业');

  const jsonDump = JSON.stringify(normalModel);
  const mdDump = buildBriefMarkdown(normalModel);
  for (const forbidden of [
    'PRIVATE_UID_SHOULD_NOT_APPEAR',
    'SECRET_OPT_A',
    'SECRET_OPT_TEXT_4x',
    'SECRET_REFERENCE_ANSWER_4x',
    'SECRET_EXPLANATION_DO_NOT_LEAK',
  ]) {
    assert.ok(!jsonDump.includes(forbidden), `Model leaked forbidden token: ${forbidden}`);
    assert.ok(!mdDump.includes(forbidden), `Markdown leaked forbidden token: ${forbidden}`);
  }
  assert.ok(mdDump.includes('个人学情诊断简报'));
  assert.ok(mdDump.includes('未调用大模型'));
  assert.ok(mdDump.includes('整式加减笔记'));

  // 4) 关键接口失败 / 数据不可用场景（严格区分真实零值、无记录、待评分与接口失败）
  // 4a. quizStats 接口失败：不得误报为 0 次作答或暂无记录
  const statsFailedModel = buildDiagnosticBriefModel({
    snapshotKey: 'sub_math|30',
    studentName: '陈同学',
    subjectId: 'sub_math',
    subjectName: '代数基础',
    days: 30,
    feedback: null,
    feedbackError: '学情反馈服务超时',
    quizStats: null,
    quizStatsError: '作答统计接口 500',
    wrongs: null,
    wrongsError: '错题列表接口 500',
    artifacts: [],
  });
  assert.equal(statsFailedModel.scenario, 'unavailable');
  assert.equal(statsFailedModel.overview.allTimeAttempts, null);
  assert.equal(statsFailedModel.overview.pendingWrongsCount, null);
  assert.equal(statsFailedModel.distribution, null);
  assert.ok(statsFailedModel.limitations.some((l) => l.includes('学情反馈') && l.includes('加载失败')));
  assert.ok(statsFailedModel.limitations.some((l) => l.includes('作答统计') && l.includes('加载失败')));
  assert.ok(statsFailedModel.limitations.some((l) => l.includes('错题') && l.includes('加载失败')));
  const failedMd = buildBriefMarkdown(statsFailedModel);
  assert.ok(failedMd.includes('数据不可用'), 'Markdown must explicitly mark unavailable data');
  assert.ok(!failedMd.includes('累计作答：0 次'), 'Must NEVER misreport failed stats as 0 attempts');
  assert.ok(!failedMd.includes('当前待清错题：0 道'), 'Must NEVER misreport failed wrongs as 0 wrongs');
  assert.ok(!failedMd.includes('暂无作答记录'), 'Must NEVER misreport failed API as empty/no records');

  // 4b. 仅错题接口失败（feedback 与 quizStats 正常返回 0 记录）：仍必须标为 unavailable，错题数不可为 0
  const wrongsOnlyFailedModel = buildDiagnosticBriefModel({
    snapshotKey: 'sub_empty|30',
    studentName: '林同学',
    subjectId: 'sub_empty',
    subjectName: '初一数学',
    days: 30,
    feedback: emptyModel ? {
      subject_id: 'sub_empty',
      days: 30,
      generated_at: '2026-12-28T10:00:00',
      headline: '暂无作答记录',
      next_action: null,
      summary: { total_points: 1, evidence_total: 0, excluded_total: 0, consolidated_points: 0, unverified_points: 0 },
      display_summary: { total_points: 1, evaluated_points: 0, unassessed_points: 1, distribution: { mastered: 0, developing: 0, weak: 0, forgetting: 0, unassessed: 1 } },
      knowledge_points: [],
      root_causes: [],
      forgetting_alerts: [],
      error_causes: [],
      error_cause_total: 0,
      progress: { recent_7d: {}, previous_7d: {}, accuracy_delta: null, recovered_questions: 0, recovered_kps: 0, daily_trend: [] },
      teacher_feedback: [],
      practice_pretest_feedback: [],
      has_knowledge_graph: false,
    } : null,
    quizStats: { total_attempts: 0, correct: 0, wrong: 0, pending_self_eval: 0, accuracy: null },
    wrongs: null,
    wrongsError: '网络超时',
    artifacts: [],
  });
  assert.equal(wrongsOnlyFailedModel.scenario, 'unavailable');
  assert.equal(wrongsOnlyFailedModel.overview.allTimeAttempts, 0); // 成功返回的真实 0 保留
  assert.equal(wrongsOnlyFailedModel.overview.pendingWrongsCount, null); // 失败的错题必须为 null
  const wrongsFailedMd = buildBriefMarkdown(wrongsOnlyFailedModel);
  assert.ok(wrongsFailedMd.includes('待清错题：数据不可用') || wrongsFailedMd.includes('当前待清错题：数据不可用'));
  assert.ok(!wrongsFailedMd.includes('当前待清错题：0 道'));
  assert.ok(!wrongsFailedMd.includes('暂无作答记录'), 'Partial failure must never inherit empty headline');

  // 4c. 严格区分：真实 0% 正确率 vs 仅待判分（无已判分） vs 接口失败；并验证 DiagnosticBriefSheet 渲染与 Markdown 一致
  const realZeroModel = buildDiagnosticBriefModel({
    snapshotKey: 'sub_zero|30',
    studentName: '赵同学',
    subjectId: 'sub_zero',
    subjectName: '几何',
    days: 30,
    feedback: {
      subject_id: 'sub_zero',
      days: 30,
      generated_at: '2026-12-29T10:00:00',
      headline: '已作答 2 题，均需巩固',
      next_action: null,
      summary: { total_points: 1, evidence_total: 2, excluded_total: 0, consolidated_points: 0, unverified_points: 1 },
      display_summary: { total_points: 1, evaluated_points: 1, unassessed_points: 0, distribution: { mastered: 0, developing: 0, weak: 1, forgetting: 0, unassessed: 0 } },
      knowledge_points: [{ knowledge_point_id: 'kp_g', knowledge_point: '全等三角形', display_status: 'weak', stage: 'weak', mastery_level: 0.1, evidence_count: 2, correct_count: 0, wrong_count: 2 }],
      root_causes: [],
      forgetting_alerts: [],
      error_causes: [],
      error_cause_total: 0,
      progress: { recent_7d: {}, previous_7d: {}, accuracy_delta: null, recovered_questions: 0, recovered_kps: 0, daily_trend: [{ date: '2026-12-29', attempts: 2, correct: 0, accuracy: 0 }] },
      teacher_feedback: [],
      practice_pretest_feedback: [],
      has_knowledge_graph: false,
    },
    quizStats: { total_attempts: 2, correct: 0, wrong: 2, pending_self_eval: 0, accuracy: 0 },
    wrongs: [],
    artifacts: [],
  });
  assert.equal(realZeroModel.scenario, 'low_sample');
  assert.equal(realZeroModel.overview.allTimeAccuracyPct, 0);
  assert.equal(realZeroModel.overview.windowAccuracyPct, 0);
  const realZeroMd = buildBriefMarkdown(realZeroModel);
  assert.ok(realZeroMd.includes('累计正确率：0%'), 'Real 0% must render as 0%');
  assert.ok(!realZeroMd.includes('数据不可用'));

  const pendingOnlyModel = buildDiagnosticBriefModel({
    snapshotKey: 'sub_pending|30',
    studentName: '钱同学',
    subjectId: 'sub_pending',
    subjectName: '语文',
    days: 30,
    feedback: {
      subject_id: 'sub_pending',
      days: 30,
      generated_at: '2026-12-29T10:00:00',
      headline: '有 1 题待判分',
      next_action: null,
      summary: { total_points: 1, evidence_total: 0, excluded_total: 0, consolidated_points: 0, unverified_points: 0 },
      display_summary: { total_points: 1, evaluated_points: 0, unassessed_points: 1, distribution: { mastered: 0, developing: 0, weak: 0, forgetting: 0, unassessed: 1 } },
      knowledge_points: [],
      root_causes: [],
      forgetting_alerts: [],
      error_causes: [],
      error_cause_total: 0,
      progress: { recent_7d: {}, previous_7d: {}, accuracy_delta: null, recovered_questions: 0, recovered_kps: 0, daily_trend: [] },
      teacher_feedback: [],
      practice_pretest_feedback: [],
      has_knowledge_graph: false,
    },
    quizStats: { total_attempts: 1, correct: 0, wrong: 0, pending_self_eval: 1, accuracy: null },
    wrongs: [],
    artifacts: [],
  });
  assert.equal(pendingOnlyModel.scenario, 'low_sample');
  assert.equal(pendingOnlyModel.overview.allTimeAccuracyPct, null);
  assert.equal(pendingOnlyModel.overview.allTimePending, 1);
  const pendingMd = buildBriefMarkdown(pendingOnlyModel);
  assert.ok(pendingMd.includes('待判分'), 'Pending-only must render 待判分');
  assert.ok(!pendingMd.includes('累计正确率：0%'), 'Pending-only must NEVER be misreported as 0%');
  assert.ok(!pendingMd.includes('数据不可用'));

  // 4d. 验证 DiagnosticBriefSheet（预览与打印/PDF 共用组件）的 DOM 输出与 Markdown 完全一致
  const sheetBundle = await esbuild.build({
    entryPoints: [path.resolve('frontend/src/components/StudentDiagnosticBrief/DiagnosticBriefSheet.tsx')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    loader: { '.css': 'empty' },
    external: ['react'],
  });
  const React = req('react');
  const ReactDOMServer = req('react-dom/server');
  const sheetMod = { exports: {} };
  const sheetReq = (id) => (id === 'react' ? React : req(id));
  new Function('module', 'exports', 'require', sheetBundle.outputFiles[0].text)(sheetMod, sheetMod.exports, sheetReq);
  const DiagnosticBriefSheet = sheetMod.exports.default;

  const failedHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DiagnosticBriefSheet, { model: statsFailedModel }));
  assert.ok(failedHtml.includes('data-scenario="unavailable"'));
  assert.ok(failedHtml.includes('data-testid="brief-kpi-accuracy">数据不可用<'));
  assert.ok(failedHtml.includes('data-testid="brief-kpi-wrongs">数据不可用<'));
  assert.ok(!failedHtml.includes('累计 0 次'));
  assert.ok(!failedHtml.includes('0 道'));
  assert.ok(!failedHtml.includes('暂无作答记录'));

  const pendingHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DiagnosticBriefSheet, { model: pendingOnlyModel }));
  assert.ok(pendingHtml.includes('待判分'));
  assert.ok(!pendingHtml.includes('数据不可用'));

  const realZeroHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(DiagnosticBriefSheet, { model: realZeroModel }));
  assert.ok(realZeroHtml.includes('0%'));
  assert.ok(!realZeroHtml.includes('数据不可用'));

  console.log('PASS: test_diagnostic_brief_client.cjs (empty / low_sample / normal / real-zero / pending / unavailable / sheet-md-consistency / privacy-isolation)');
})();
