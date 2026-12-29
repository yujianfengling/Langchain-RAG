import type {
  ErrorCauseStat,
  ForgettingAlert,
  LearningChainStep,
  LearningDisplayStatus,
  PracticePretestFeedbackItem,
  StudentFeedbackPoint,
  StudentFeedbackSummary,
  TeacherFeedbackItem,
  WrongQuestion,
} from '../../api/student';
import {
  resolveDisplayStatus,
} from '../KnowledgeGraph/learningState';
import type { ViewableArtifact } from '../ArtifactViewModal';

export interface BriefQuizStats {
  total_attempts: number;
  correct: number;
  wrong: number;
  pending_self_eval: number;
  accuracy: number | null;
}

export interface DiagnosticBriefInput {
  snapshotKey: string;
  studentName: string;
  subjectId: string;
  subjectName: string;
  courseTitle?: string | null;
  days: number;
  generatedAt?: string;
  feedback: StudentFeedbackSummary | null;
  feedbackError?: string | null;
  quizStats: BriefQuizStats | null;
  quizStatsError?: string | null;
  wrongs: WrongQuestion[] | null;
  wrongsError?: string | null;
  artifacts: ViewableArtifact[] | null;
  artifactsError?: string | null;
}

export type BriefScenario = 'empty' | 'low_sample' | 'normal' | 'unavailable';

export interface BriefSliceStatus {
  feedback: 'ok' | 'error';
  quizStats: 'ok' | 'error';
  wrongs: 'ok' | 'error';
  artifacts: 'ok' | 'error';
}

export interface BriefStateDistribution {
  totalPoints: number;
  evaluatedPoints: number;
  unassessedPoints: number;
  mastered: number;
  developing: number;
  weak: number;
  forgetting: number;
  unassessed: number;
}

export interface BriefEvidenceRow {
  id: string;
  verdict: 'correct' | 'wrong' | 'pending';
  verdictLabel: string;
  knowledgePoint: string;
  stem: string;
  userAnswerText: string;
  errorLabel: string | null;
  teacherRegraded: boolean;
  createdAt: string | null;
}

export interface BriefWeakPointRow {
  id: string;
  name: string;
  status: LearningDisplayStatus;
  statusLabel: string;
  masteryPct: number | null;
  evidenceCount: number;
  correctCount: number;
  wrongCount: number;
  reviewCount: number;
  excludedCount: number;
  retrievabilityPct: number | null;
  dueDate: string | null;
  reason: string;
  weakPrerequisites: string[];
}

/** 严格脱敏后的错题摘要：绝不含 correct_option_* / reference_answer / explanation */
export interface BriefWrongRow {
  questionId: string;
  stem: string;
  knowledgePoint: string;
  userAnswerText: string;
  attemptCount: number;
  errorLabel: string | null;
  sourceChannelLabel: string;
  teacherReason: string | null;
  lastAttemptAt: string | null;
}

export interface BriefArtifactRow {
  id: string;
  kindLabel: string;
  title: string;
  updatedAt: string | null;
  edited: boolean;
  stale: boolean;
}

export interface DiagnosticBriefModel {
  snapshotKey: string;
  studentName: string;
  subjectId: string;
  subjectName: string;
  courseTitle: string | null;
  days: number;
  generatedAt: string;
  scenario: BriefScenario;
  scenarioLabel: string;
  hasCriticalFailure: boolean;
  sliceStatus: BriefSliceStatus;
  unavailableSlices: string[];
  feedbackError: string | null;
  quizStatsError: string | null;
  wrongsError: string | null;
  artifactsError: string | null;
  scopeSummary: string;
  scopeNote: string;
  headline: string;
  limitations: string[];
  overview: {
    allTimeAttempts: number | null;
    allTimeCorrect: number | null;
    allTimeWrong: number | null;
    allTimePending: number | null;
    allTimeAccuracyPct: number | null;
    windowAttempts: number | null;
    windowCorrect: number | null;
    windowAccuracyPct: number | null;
    recent7dDeltaPct: number | null;
    recoveredQuestions: number | null;
    pendingWrongsCount: number | null;
    independentEvidenceTotal: number | null;
    excludedTotal: number | null;
    consolidatedPoints: number | null;
    unverifiedPoints: number | null;
  };
  distribution: BriefStateDistribution | null;
  recentEvidence: BriefEvidenceRow[];
  teacherFeedback: Array<{
    id: string;
    stem: string;
    knowledgePoint: string | null;
    verdictLabel: string;
    reason: string | null;
    gradedAt: string | null;
  }>;
  pretestObservations: Array<{
    id: string;
    knowledgePoint: string | null;
    judgeLabel: string;
    note: string;
    createdAt: string | null;
  }>;
  weakPoints: BriefWeakPointRow[];
  rootCauses: Array<{
    knowledgePoint: string;
    summary: string;
    weakPrerequisites: string[];
  }>;
  errorCauses: ErrorCauseStat[];
  pendingWrongs: BriefWrongRow[];
  nextAction: {
    label: string;
    concept: string;
    reason: string;
  } | null;
  learningChain: LearningChainStep[];
  forgettingAlerts: ForgettingAlert[];
  actionTips: string[];
  artifacts: BriefArtifactRow[];
  unassessedPointNames: string[];
}

function normalizeBool(v: unknown): boolean | null {
  if (v === true || v === 1 || v === '1' || v === 'true') return true;
  if (v === false || v === 0 || v === '0' || v === 'false') return false;
  return null;
}

function fmtDateTime(raw?: string | null): string {
  if (!raw) return new Date().toISOString().replace('T', ' ').slice(0, 16);
  return String(raw).replace('T', ' ').slice(0, 16);
}

function truncateText(text?: string | null, max = 90): string {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function computeDistribution(feedback: StudentFeedbackSummary | null): BriefStateDistribution {
  const ds = feedback?.display_summary;
  if (ds && ds.distribution) {
    const d = ds.distribution;
    return {
      totalPoints: Number(ds.total_points || 0),
      evaluatedPoints: Number(ds.evaluated_points || 0),
      unassessedPoints: Number(ds.unassessed_points || 0),
      mastered: Number(d.mastered || 0),
      developing: Number(d.developing || 0),
      weak: Number(d.weak || 0),
      forgetting: Number(d.forgetting || 0),
      unassessed: Number(d.unassessed || 0),
    };
  }
  const kps = feedback?.knowledge_points || [];
  const counts = { mastered: 0, developing: 0, weak: 0, forgetting: 0, unassessed: 0 };
  kps.forEach((p) => {
    const st = resolveDisplayStatus({
      display_status: p.display_status,
      display_status_label: p.display_status_label,
      stage: p.stage,
    });
    counts[st] += 1;
  });
  const total = kps.length;
  return {
    totalPoints: total,
    evaluatedPoints: total - counts.unassessed,
    unassessedPoints: counts.unassessed,
    ...counts,
  };
}

function statusLabelOf(status: LearningDisplayStatus): string {
  const map: Record<LearningDisplayStatus, string> = {
    mastered: '已巩固',
    developing: '巩固中',
    forgetting: '待复习',
    weak: '优先巩固',
    unassessed: '未评估',
  };
  return map[status] || status;
}

function pretestJudgeLabel(kind?: string | null): string {
  if (kind === 'correct') return '当堂答对';
  if (kind === 'wrong') return '当堂暴露薄弱';
  if (kind === 'partial') return '部分掌握';
  return '课堂观察';
}

/**
 * 纯前端确定性学情诊断简报构造器（零大模型调用、零额外网络请求）。
 *
 * 严格遵循：
 * - 不包含 user_id / teacher_id / 他人信息；
 * - 绝不读取或透传任何标准答案、解析、参考步骤、teacher_only 资料；
 * - 未评估 / 待判分 / 无证据绝不按 0 分处理，样本不足时显式标注局限。
 */
export function buildDiagnosticBriefModel(input: DiagnosticBriefInput): DiagnosticBriefModel {
  const { feedback, quizStats, wrongs, artifacts, days } = input;
  const feedbackUnavailable = Boolean(input.feedbackError) || !feedback;
  const quizStatsUnavailable = Boolean(input.quizStatsError) || !quizStats;
  const wrongsUnavailable = Boolean(input.wrongsError) || wrongs == null;
  const artifactsUnavailable = Boolean(input.artifactsError) || artifacts == null;

  const sliceStatus: BriefSliceStatus = {
    feedback: feedbackUnavailable ? 'error' : 'ok',
    quizStats: quizStatsUnavailable ? 'error' : 'ok',
    wrongs: wrongsUnavailable ? 'error' : 'ok',
    artifacts: artifactsUnavailable ? 'error' : 'ok',
  };

  const unavailableCriticalLabels: string[] = [];
  if (feedbackUnavailable) unavailableCriticalLabels.push('学情反馈');
  if (quizStatsUnavailable) unavailableCriticalLabels.push('作答统计');
  if (wrongsUnavailable) unavailableCriticalLabels.push('待清错题');
  const unavailableSlices = [
    ...unavailableCriticalLabels,
    ...(artifactsUnavailable ? ['学习成果'] : []),
  ];
  const hasCriticalFailure = unavailableCriticalLabels.length > 0;

  const kpList: StudentFeedbackPoint[] = feedbackUnavailable ? [] : (feedback?.knowledge_points || []);
  const distribution: BriefStateDistribution | null = feedbackUnavailable ? null : computeDistribution(feedback);
  const summary = feedbackUnavailable ? null : (feedback?.summary || null);

  const allTimeAttempts = quizStatsUnavailable ? null : Number(quizStats!.total_attempts ?? 0);
  const allTimeCorrect = quizStatsUnavailable ? null : Number(quizStats!.correct ?? 0);
  const allTimeWrong = quizStatsUnavailable ? null : Number(quizStats!.wrong ?? 0);
  const allTimePending = quizStatsUnavailable ? null : Number(quizStats!.pending_self_eval ?? 0);
  const allTimeAccuracyPct = quizStatsUnavailable || quizStats!.accuracy == null
    ? null
    : Math.round(quizStats!.accuracy * 100);

  const trendRows = feedbackUnavailable ? [] : (feedback?.progress?.daily_trend || []);
  const windowAttempts = feedbackUnavailable
    ? null
    : trendRows.reduce((acc, r) => acc + Number(r.attempts || 0), 0);
  const windowCorrect = feedbackUnavailable
    ? null
    : trendRows.reduce((acc, r) => acc + Number(r.correct || 0), 0);
  const windowAccuracyPct = (windowAttempts != null && windowAttempts > 0 && windowCorrect != null)
    ? Math.round((windowCorrect / windowAttempts) * 100)
    : null;
  const recent7dDeltaPct = (!feedbackUnavailable && feedback?.progress?.accuracy_delta != null)
    ? Math.round(feedback.progress.accuracy_delta * 100)
    : null;
  const recoveredQuestions = feedbackUnavailable
    ? null
    : Number(feedback?.progress?.recovered_questions ?? 0);

  const independentEvidenceTotal = feedbackUnavailable
    ? null
    : Number(
      summary?.evidence_total
        ?? kpList.reduce((acc, p) => acc + Number(p.evidence_count || 0), 0),
    );
  const excludedTotal = feedbackUnavailable
    ? null
    : Number(
      summary?.excluded_total
        ?? kpList.reduce((acc, p) => acc + Number((p as any).excluded_count || 0), 0),
    );
  const consolidatedPoints = feedbackUnavailable
    ? null
    : Number(summary?.consolidated_points ?? distribution?.mastered ?? 0);
  const unverifiedPoints = feedbackUnavailable
    ? null
    : Number(summary?.unverified_points ?? 0);

  const safeWrongs: WrongQuestion[] = wrongsUnavailable ? [] : (wrongs || []);
  const safeArtifacts: ViewableArtifact[] = artifactsUnavailable ? [] : (artifacts || []);
  const pendingWrongsCount = wrongsUnavailable ? null : safeWrongs.length;

  const teacherFbRaw: TeacherFeedbackItem[] = feedbackUnavailable ? [] : (feedback?.teacher_feedback || []);
  const pretestRaw: PracticePretestFeedbackItem[] = feedbackUnavailable ? [] : (feedback?.practice_pretest_feedback || []);

  const hasAnyRecord = (
    (allTimeAttempts ?? 0) > 0
    || (distribution?.evaluatedPoints ?? 0) > 0
    || (independentEvidenceTotal ?? 0) > 0
    || safeWrongs.length > 0
    || teacherFbRaw.length > 0
    || pretestRaw.length > 0
  );

  let scenario: BriefScenario = 'normal';
  if (hasCriticalFailure) {
    scenario = 'unavailable';
  } else if (!hasAnyRecord) {
    scenario = 'empty';
  } else if (
    (independentEvidenceTotal ?? 0) < 3
    || (distribution?.evaluatedPoints ?? 0) < 2
    || ((allTimeCorrect ?? 0) + (allTimeWrong ?? 0)) < 3
    || (distribution?.evaluatedPoints ?? 0) === 0
  ) {
    scenario = 'low_sample';
  }

  const scenarioLabel = scenario === 'unavailable'
    ? '部分数据不可用'
    : scenario === 'empty'
      ? '暂无作答记录'
      : scenario === 'low_sample'
        ? '样本较少 · 初步诊断'
        : '有效证据诊断';

  // ---- 局限与口径诚实说明 ----
  const limitations: string[] = [];
  if (feedbackUnavailable) {
    limitations.push(
      `学情反馈接口加载失败（${input.feedbackError || '未返回有效数据'}），知识点掌握分布、近期动态与错因画像暂不可用，不按 0 分或无记录处理。`,
    );
  }
  if (quizStatsUnavailable) {
    limitations.push(
      `作答统计接口加载失败（${input.quizStatsError || '未返回有效数据'}），累计作答次数与正确率数据不可用，不按零值作答处理。`,
    );
  }
  if (wrongsUnavailable) {
    limitations.push(
      `待清错题接口加载失败（${input.wrongsError || '未返回有效数据'}），待清错题数量与清单数据不可用，不按零道错题处理。`,
    );
  }
  if (artifactsUnavailable) {
    limitations.push(
      `学习成果接口加载失败（${input.artifactsError || '未返回有效数据'}），学习成果清单暂不可用。`,
    );
  }
  if (scenario === 'empty') {
    limitations.push('当前学科尚未产生可评估的作答记录；所有未评估知识点均保持「未评估」状态，不计作 0 分或薄弱。');
  } else if (scenario === 'low_sample') {
    limitations.push(
      `当前独立有效证据仅 ${independentEvidenceTotal ?? 0} 条（已评估知识点 ${distribution?.evaluatedPoints ?? 0} 个），`
      + '诊断结论属于初步估计，建议继续完成更多独立检测题后再复核。',
    );
  }
  if (distribution && distribution.unassessedPoints > 0 && scenario !== 'empty') {
    limitations.push(`本学科仍有 ${distribution.unassessedPoints}/${distribution.totalPoints} 个知识点处于「未评估」，未测知识点不按 0 分计入掌握度。`);
  }
  if ((allTimePending ?? 0) > 0) {
    limitations.push(`有 ${allTimePending} 次作答处于「待判分/待自评」状态，未计入正确率分母，也不当作答错或 0 分。`);
  }
  if ((excludedTotal ?? 0) > 0) {
    limitations.push(`有 ${excludedTotal} 次作答属于看答案后练习或单向从严排除记录，已保留在历史中但不计入独立掌握度。`);
  }
  if (scenario !== 'empty' && scenario !== 'unavailable' && consolidatedPoints === 0 && (unverifiedPoints ?? 0) > 0) {
    limitations.push(`当前有 ${unverifiedPoints} 个知识点尚处于单日初学/待跨日验证阶段，需要间隔复测确认长期掌握。`);
  }

  // ---- 关键学习证据（去重汇总，严格不含标准答案）----
  const seenAtt = new Set<string>();
  const recentEvidence: BriefEvidenceRow[] = [];
  const sourcePoints: StudentFeedbackPoint[] = [];
  if (feedback?.priority_target) sourcePoints.push(feedback.priority_target);
  kpList.forEach((p) => {
    if (!sourcePoints.some((x) => (x.knowledge_point_id && x.knowledge_point_id === p.knowledge_point_id) || x.knowledge_point === p.knowledge_point)) {
      sourcePoints.push(p);
    }
  });
  for (const pt of sourcePoints) {
    for (const ev of (pt.recent_evidence || [])) {
      const key = ev.attempt_id || `${pt.knowledge_point}:${ev.created_at}:${ev.stem}`;
      if (seenAtt.has(key)) continue;
      seenAtt.add(key);
      const ok = normalizeBool(ev.is_correct);
      recentEvidence.push({
        id: key,
        verdict: ok === true ? 'correct' : ok === false ? 'wrong' : 'pending',
        verdictLabel: ok === true ? '答对' : ok === false ? '答错' : '待判分',
        knowledgePoint: pt.knowledge_point,
        stem: truncateText(ev.stem, 84) || '（题目内容）',
        userAnswerText: truncateText(ev.user_answer_text || ev.user_answer || '（未填写）', 50),
        errorLabel: ev.error_label || null,
        teacherRegraded: Boolean(ev.teacher_regraded),
        createdAt: ev.created_at ? fmtDateTime(ev.created_at) : null,
      });
      if (recentEvidence.length >= 6) break;
    }
    if (recentEvidence.length >= 6) break;
  }

  // ---- 教师评语 vs 现场补测观察（严格分离）----
  const teacherFeedback = teacherFbRaw.slice(0, 5).map((tf, idx) => {
    const ok = normalizeBool(tf.teacher_is_correct);
    return {
      id: tf.attempt_id || `tf-${idx}`,
      stem: truncateText(tf.stem, 64) || '作业题目',
      knowledgePoint: tf.knowledge_point || null,
      verdictLabel: ok === true ? '教师判对' : ok === false ? '教师判错' : '教师评语',
      reason: tf.teacher_reason ? truncateText(tf.teacher_reason, 100) : null,
      gradedAt: tf.teacher_graded_at ? fmtDateTime(tf.teacher_graded_at) : null,
    };
  });

  const pretestObservations = pretestRaw.slice(0, 5).map((rec, idx) => ({
    id: rec.id || `pre-${idx}`,
    knowledgePoint: rec.knowledge_point_name || null,
    judgeLabel: pretestJudgeLabel(rec.judge_kind),
    note: truncateText(rec.follow_up || rec.supports || '教师已记录本次课堂补测观察', 100),
    createdAt: rec.created_at ? fmtDateTime(rec.created_at) : null,
  }));

  // ---- 薄弱与重点关注知识点 ----
  const statusWeight: Record<LearningDisplayStatus, number> = {
    weak: 0,
    forgetting: 1,
    developing: 2,
    mastered: 3,
    unassessed: 4,
  };
  const weakPoints: BriefWeakPointRow[] = kpList
    .map((p) => {
      const status = resolveDisplayStatus({
        display_status: p.display_status,
        display_status_label: p.display_status_label,
        stage: p.stage,
      });
      const weakPres = (p.prerequisite_diagnosis?.weak_prerequisites || [])
        .map((wp) => wp.concept)
        .filter(Boolean);
      return {
        id: p.knowledge_point_id || p.knowledge_point,
        name: p.knowledge_point,
        status,
        statusLabel: p.display_status_label || statusLabelOf(status),
        masteryPct: p.mastery_level != null ? Math.round(p.mastery_level * 100) : null,
        evidenceCount: Number(p.evidence_count || 0),
        correctCount: Number(p.correct_count || 0),
        wrongCount: Number(p.wrong_count || 0),
        reviewCount: Number((p as any).review_count || 0),
        excludedCount: Number((p as any).excluded_count || 0),
        retrievabilityPct: p.retrievability != null ? Math.round(p.retrievability * 100) : null,
        dueDate: p.due_date ? String(p.due_date).slice(0, 10) : null,
        reason: p.status_reason || (weakPres.length ? `存在薄弱前置：${weakPres.join('、')}` : ''),
        weakPrerequisites: weakPres,
      };
    })
    .filter((p) => p.status !== 'unassessed')
    .sort((a, b) => {
      const wDiff = statusWeight[a.status] - statusWeight[b.status];
      if (wDiff !== 0) return wDiff;
      return (a.masteryPct ?? 100) - (b.masteryPct ?? 100);
    })
    .slice(0, 10);

  const unassessedPointNames = kpList
    .filter((p) => resolveDisplayStatus({
      display_status: p.display_status,
      display_status_label: p.display_status_label,
      stage: p.stage,
    }) === 'unassessed')
    .map((p) => p.knowledge_point)
    .slice(0, 12);

  const rootCauses = (feedback?.root_causes || []).slice(0, 5).map((rc) => ({
    knowledgePoint: rc.knowledge_point,
    summary: rc.summary,
    weakPrerequisites: (rc.weak_prerequisites || []).map((w) => w.concept).filter(Boolean),
  }));

  const errorCauses = (feedback?.error_causes || []).slice(0, 6);

  // ---- 待清错题（严格白名单字段，绝不读 correct_option_* / explanation / reference_answer）----
  const pendingWrongs: BriefWrongRow[] = safeWrongs.slice(0, 8).map((w) => ({
    questionId: w.question_id,
    stem: truncateText(w.stem, 90) || '错题',
    knowledgePoint: w.knowledge_point || '未标注知识点',
    userAnswerText: truncateText(w.user_answer_text || w.user_answer || '（未作答）', 48),
    attemptCount: Number(w.attempt_count || 1),
    errorLabel: w.error_label || null,
    sourceChannelLabel: w.source_channel === 'teacher_assignment' ? '来自教师作业' : '自主练习',
    teacherReason: w.teacher_regraded && w.teacher_reason ? truncateText(w.teacher_reason, 70) : null,
    lastAttemptAt: w.last_attempt_at ? fmtDateTime(w.last_attempt_at) : null,
  }));

  const nextAction = !feedbackUnavailable && feedback?.next_action
    ? {
        label: feedback.next_action.label,
        concept: feedback.next_action.concept,
        reason: feedback.next_action.reason,
      }
    : null;

  const learningChain = feedbackUnavailable ? [] : (feedback?.learning_chain || []).slice(0, 6);
  const forgettingAlerts = feedbackUnavailable ? [] : (feedback?.forgetting_alerts || []).slice(0, 6);

  // ---- 确定性可执行复习建议（零大模型）----
  const actionTips: string[] = [];
  if (scenario === 'unavailable') {
    actionTips.push(
      `关键学情数据加载失败（${unavailableCriticalLabels.join('、')}），请先返回个人学情页点击「重试」确认数据完整后再导出正式诊断简报。`,
    );
    if (!wrongsUnavailable && pendingWrongs.length > 0) {
      actionTips.push(`已成功获取 ${safeWrongs.length} 道待清错题，可先在「任务与复习」中进行原题重做。`);
    }
    if (!feedbackUnavailable && forgettingAlerts.length > 0) {
      const topNames = forgettingAlerts.slice(0, 3).map((a) => a.knowledge_point).join('、');
      actionTips.push(`当前可确认的遗忘复测提醒：${topNames}，建议按期回访复测。`);
    }
  } else if (scenario === 'empty') {
    actionTips.push('先进入「AI 伴学」围绕当前学科的基础知识点完成 2–3 道独立检测题，建立首批有效学情证据。');
    if (unassessedPointNames.length > 0) {
      actionTips.push(`可优先从本学科待评估知识点开始：${unassessedPointNames.slice(0, 4).join('、')}。`);
    }
    actionTips.push('做错后先不要直接看解析：尝试原题重做或使用阶梯提示，再标记错因归入错因诊所。');
  } else {
    if (pendingWrongs.length > 0) {
      actionTips.push(
        `优先清理 ${safeWrongs.length} 道待清错题：在「任务与复习」或「错题与成果」中先进行「原题重做」（不要提前看答案），答错再看解析并补做同考点新题。`,
      );
    }
    if (forgettingAlerts.length > 0) {
      const overdueCount = forgettingAlerts.filter((a) => a.overdue).length;
      const topNames = forgettingAlerts.slice(0, 3).map((a) => a.knowledge_point).join('、');
      actionTips.push(
        overdueCount > 0
          ? `有 ${overdueCount} 个知识点已到遗忘复测节点（${topNames}），建议今天用 5 分钟完成间隔复测，拉长记忆保留期。`
          : `近期临近遗忘复测节点：${topNames}，建议按期回访复测确认长期掌握。`,
      );
    }
    if (errorCauses.length > 0) {
      const top = errorCauses[0];
      actionTips.push(
        `近期最高频错因为「${top.label}」（占比 ${Math.round(top.ratio * 100)}%）：${top.advice || '做题前先重点自检该类失误。'}`,
      );
    }
    if (scenario === 'low_sample' || (distribution && distribution.unassessedPoints > 0)) {
      actionTips.push(
        `当前样本仍有限（未评估知识点 ${distribution?.unassessedPoints ?? 0} 个），建议跨日完成 1–2 轮独立检测，使掌握度评估更稳健。`,
      );
    }
    if (actionTips.length === 0) {
      actionTips.push('当前已评估知识点整体平稳，可按计划推进下一章内容，并定期回顾到期复测提醒。');
    }
  }

  const briefArtifacts: BriefArtifactRow[] = safeArtifacts.slice(0, 5).map((a) => ({
    id: a.id,
    kindLabel: a.kind_label || a.kind,
    title: a.title,
    updatedAt: a.updated_at ? fmtDateTime(a.updated_at) : null,
    edited: Boolean(a.edited),
    stale: Boolean(a.stale),
  }));

  const scopeSummary = `近期动态：近 ${days} 天 · 长期掌握：全历史独立证据`;
  const baseScopeNote = (!feedbackUnavailable && feedback?.statistics_scope?.note)
    || '长期掌握度与累计作答基于本学科全历史记录；近期动态与错因分布基于所选时间窗；练习观察与看答案后练习不计入正式成绩或独立掌握度。';
  const scopeNote = unavailableSlices.length > 0
    ? `${baseScopeNote}（当前存在接口加载失败项，已标为「数据不可用」，未按零值填充。）`
    : baseScopeNote;

  const headline = scenario === 'unavailable'
    ? `「${input.subjectName}」部分关键数据加载失败（${unavailableCriticalLabels.join('、')}），暂无法形成完整诊断结论，请重试后再导出。`
    : (feedback?.headline
      || (scenario === 'empty'
        ? `「${input.subjectName}」暂无作答记录，完成首批练习后将生成完整学情画像。`
        : `「${input.subjectName}」已汇集 ${allTimeAttempts ?? 0} 次真实作答记录。`));

  return {
    snapshotKey: input.snapshotKey,
    studentName: input.studentName,
    subjectId: input.subjectId,
    subjectName: input.subjectName,
    courseTitle: input.courseTitle || null,
    days,
    generatedAt: fmtDateTime(input.generatedAt || feedback?.generated_at),
    scenario,
    scenarioLabel,
    hasCriticalFailure,
    sliceStatus,
    unavailableSlices,
    feedbackError: input.feedbackError || null,
    quizStatsError: input.quizStatsError || null,
    wrongsError: input.wrongsError || null,
    artifactsError: input.artifactsError || null,
    scopeSummary,
    scopeNote,
    headline,
    limitations,
    overview: {
      allTimeAttempts,
      allTimeCorrect,
      allTimeWrong,
      allTimePending,
      allTimeAccuracyPct,
      windowAttempts,
      windowCorrect,
      windowAccuracyPct,
      recent7dDeltaPct,
      recoveredQuestions,
      pendingWrongsCount,
      independentEvidenceTotal,
      excludedTotal,
      consolidatedPoints,
      unverifiedPoints,
    },
    distribution,
    recentEvidence,
    teacherFeedback,
    pretestObservations,
    weakPoints,
    rootCauses,
    errorCauses,
    pendingWrongs,
    nextAction,
    learningChain,
    forgettingAlerts,
    actionTips,
    artifacts: briefArtifacts,
    unassessedPointNames,
  };
}

/** 确定性 Markdown 导出（纯前端，不含标准答案与教师私有资料） */
export function buildBriefMarkdown(m: DiagnosticBriefModel): string {
  const lines: string[] = [];
  lines.push(`# 个人学情诊断简报 · ${m.subjectName}`);
  lines.push('');
  lines.push(`- **学生**：${m.studentName}`);
  lines.push(`- **学科**：${m.subjectName}${m.courseTitle && m.courseTitle !== m.subjectName ? `（${m.courseTitle}）` : ''}`);
  lines.push(`- **数据范围**：${m.scopeSummary}`);
  lines.push(`- **证据状态**：${m.scenarioLabel}`);
  lines.push(`- **生成时间**：${m.generatedAt}`);
  lines.push('');
  lines.push(`> ${m.headline}`);
  lines.push('');

  if (m.limitations.length > 0) {
    lines.push('## 数据范围与样本说明');
    m.limitations.forEach((l) => lines.push(`- ${l}`));
    lines.push('');
  }

  lines.push('## 一、学情总览与掌握分布');
  if (m.sliceStatus.quizStats === 'error' || m.overview.allTimeAttempts == null) {
    lines.push('- 累计作答：数据不可用（作答统计接口加载失败）');
  } else {
    const pendingCount = m.overview.allTimePending ?? 0;
    const accLabel = m.overview.allTimeAccuracyPct != null
      ? `${m.overview.allTimeAccuracyPct}%`
      : pendingCount > 0
        ? `待判分（暂无已判分样本，待判分 ${pendingCount} 次）`
        : '—（暂无已判分样本）';
    lines.push(
      `- 累计作答：${m.overview.allTimeAttempts} 次（对 ${m.overview.allTimeCorrect ?? 0} / 错 ${m.overview.allTimeWrong ?? 0}${pendingCount > 0 ? ` / 待判分 ${pendingCount}` : ''}），累计正确率：${accLabel}`,
    );
  }
  if (m.sliceStatus.feedback === 'error' || m.overview.windowAttempts == null) {
    lines.push(`- 近 ${m.days} 天作答：数据不可用（学情反馈接口加载失败）`);
  } else {
    lines.push(`- 近 ${m.days} 天作答：${m.overview.windowAttempts} 次，近期正确率：${m.overview.windowAccuracyPct != null ? `${m.overview.windowAccuracyPct}%` : '—'}`);
  }
  if (m.sliceStatus.feedback === 'error' || !m.distribution) {
    lines.push('- 知识点分布：数据不可用（学情反馈接口加载失败）');
  } else {
    lines.push(`- 知识点分布（共 ${m.distribution.totalPoints} 个，已评估 ${m.distribution.evaluatedPoints} 个）：已巩固 ${m.distribution.mastered} · 巩固中 ${m.distribution.developing} · 待复习 ${m.distribution.forgetting} · 优先巩固 ${m.distribution.weak} · 未评估 ${m.distribution.unassessed}`);
  }
  const recoveredText = m.sliceStatus.feedback === 'error' || m.overview.recoveredQuestions == null
    ? '数据不可用'
    : `${m.overview.recoveredQuestions} 题`;
  const pendingWrongsText = m.sliceStatus.wrongs === 'error' || m.overview.pendingWrongsCount == null
    ? '数据不可用'
    : `${m.overview.pendingWrongsCount} 道`;
  lines.push(`- 复测转对：${recoveredText} · 当前待清错题：${pendingWrongsText}`);
  lines.push('');

  lines.push('## 二、关键学习证据');
  if (m.sliceStatus.feedback === 'error') {
    lines.push('- 关键学习证据：数据不可用（学情反馈接口加载失败）。');
  } else if (m.recentEvidence.length === 0) {
    lines.push('- 暂无近期作答证据。');
  } else {
    m.recentEvidence.forEach((ev) => {
      lines.push(`- [${ev.verdictLabel}] **${ev.knowledgePoint}**：${ev.stem}｜我的作答：${ev.userAnswerText}${ev.errorLabel ? `｜错因：${ev.errorLabel}` : ''}${ev.createdAt ? `（${ev.createdAt}）` : ''}`);
    });
  }
  if (m.teacherFeedback.length > 0) {
    lines.push('');
    lines.push('### 教师正式批改反馈');
    m.teacherFeedback.forEach((tf) => {
      lines.push(`- [${tf.verdictLabel}] ${tf.stem}${tf.reason ? `：${tf.reason}` : ''}`);
    });
  }
  if (m.pretestObservations.length > 0) {
    lines.push('');
    lines.push('### 课堂补测观察（练习记录 · 不计入正式成绩）');
    m.pretestObservations.forEach((po) => {
      lines.push(`- [${po.judgeLabel}] ${po.knowledgePoint || '课堂观察'}：${po.note}`);
    });
  }
  lines.push('');

  lines.push('## 三、薄弱点与错因画像');
  if (m.sliceStatus.feedback === 'error') {
    lines.push('- 薄弱知识点与错因画像：数据不可用（学情反馈接口加载失败）。');
  } else if (m.weakPoints.length === 0) {
    lines.push('- 暂无已评估的薄弱知识点。');
  } else {
    m.weakPoints.forEach((wp) => {
      lines.push(`- **${wp.name}**（${wp.statusLabel}，掌握度 ${wp.masteryPct != null ? `${wp.masteryPct}%` : '未评估'}，独立对 ${wp.correctCount} / 错 ${wp.wrongCount}）${wp.reason ? `：${wp.reason}` : ''}`);
    });
  }
  if (m.errorCauses.length > 0) {
    lines.push('');
    lines.push('### 高频错因');
    m.errorCauses.forEach((ec) => {
      lines.push(`- **${ec.label}**：${ec.count} 次（${Math.round(ec.ratio * 100)}%）${ec.advice ? ` — ${ec.advice}` : ''}`);
    });
  }
  if (m.sliceStatus.wrongs === 'error') {
    lines.push('');
    lines.push('### 待清错题摘要（不含标准答案）');
    lines.push('- 待清错题：数据不可用（错题列表接口加载失败）。');
  } else if (m.pendingWrongs.length > 0) {
    lines.push('');
    lines.push('### 待清错题摘要（不含标准答案）');
    m.pendingWrongs.forEach((w) => {
      lines.push(`- [${w.knowledgePoint} · ${w.sourceChannelLabel}] ${w.stem}（上次作答：${w.userAnswerText}${w.errorLabel ? `，错因：${w.errorLabel}` : ''}）`);
    });
  }
  lines.push('');

  lines.push('## 四、可执行复习建议');
  if (m.nextAction) {
    lines.push(`- **当前优先行动**：${m.nextAction.label}「${m.nextAction.concept}」— ${m.nextAction.reason}`);
  }
  m.learningChain.forEach((step) => {
    lines.push(`- 第 ${step.step_no} 步（${step.phase_label}）**${step.concept}**：${step.action_label} — ${step.reason}`);
  });
  m.actionTips.forEach((tip) => lines.push(`- ${tip}`));
  if (m.sliceStatus.artifacts === 'error') {
    lines.push('');
    lines.push('### 近期已保存学习成果');
    lines.push('- 学习成果列表：数据不可用（接口加载失败）。');
  } else if (m.artifacts.length > 0) {
    lines.push('');
    lines.push('### 近期已保存学习成果');
    m.artifacts.forEach((a) => {
      lines.push(`- [${a.kindLabel}] ${a.title}${a.updatedAt ? `（更新于 ${a.updatedAt}）` : ''}${a.stale ? ' · 关联资料已更新' : ''}`);
    });
  }
  lines.push('');
  lines.push('---');
  lines.push('*说明：本简报由前端基于个人已授权可见学情记录实时生成，未调用大模型；练习观察不计入正式成绩，不含他人信息、标准答案与教师私有资料。*');
  return lines.join('\n');
}
