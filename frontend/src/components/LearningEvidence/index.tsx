import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Empty, Space, Spin, Tag, Tooltip, Typography, message } from 'antd';
import {
  ArrowLeftOutlined, BookOutlined, CheckCircleOutlined, CloseCircleOutlined, InfoCircleOutlined,
  ReloadOutlined, RightOutlined, WarningOutlined,
} from '@ant-design/icons';
import TextbookPageDrawer, {
  formatTextbookSourceLabel,
  type TextbookSourceMeta,
} from '../TextbookPageDrawer';
import {
  ERROR_CAUSE_ADVICE,
  ERROR_CAUSE_LABELS,
  getStudentKnowledgePointEvidence,
  reportErrorCause,
  type KnowledgeEvidenceAttempt,
  type KnowledgeLearningState,
  type KnowledgePointEvidence,
  type PrerequisiteDiagnosis,
  type PrerequisiteEntry,
  type RecommendedLearningAction,
} from '../../api/student';
import {
  getTeacherStudentKnowledgePointEvidence,
  type TeacherPracticeSummary,
} from '../../api/teacher';
import {
  displayStatusLabel, displayStatusMeta, getKnowledgePointLinks,
  isGraphCandidateStatus, isGraphCoveredStatus, linkStatusMeta, matchStatusLabel, resolveDisplayStatus,
} from '../KnowledgeGraph/learningState';

const { Text } = Typography;

/* ------------------------------------------------------------------ */
/* 类型（学生 / 教师共用）                                              */
/* ------------------------------------------------------------------ */

export interface EvidenceNodeLearningState extends KnowledgeLearningState {
  prerequisite_diagnosis?: PrerequisiteDiagnosis | null;
  map_node_id?: string | null;
  status?: string;
  status_label?: string;
}

/** 直接传 KnowledgeGraph 的 GraphNode 即可（保留 learning_state 上的先修诊断、KP 链路）。 */
export interface EvidenceNode {
  id?: string;
  label?: string;
  learning_state?: EvidenceNodeLearningState | null;
  class_state?: unknown;
}

export interface LearningEvidenceProps {
  mode: 'student' | 'teacher';
  subjectId: string;
  classId?: string;
  studentId?: string;
  node?: EvidenceNode | null;
  selectedKpId?: string | null;
  onSelectKp?: (kpId: string, kpName?: string) => void;
  onOpenAttempts?: (kpId: string, kpName: string) => void;
  onPretest?: (kpId: string, kpName: string) => void;
  onAction?: (action: RecommendedLearningAction) => void;
  onRefresh?: () => void;
  refreshToken?: string | number;
  onBackToProfile?: (kpId?: string | null) => void;
  practiceSummaryByKp?: Record<string, TeacherPracticeSummary> | null;
  practiceScopeNote?: string | null;
  /** 本轮证据数据已加载完成（含失败）——供父级在异步内容撑高后重新定位 */
  onLoaded?: () => void;
}

type TeacherEvidenceData = KnowledgePointEvidence & {
  practice_records?: {
    id?: string;
    judge_kind?: string;
    supports?: string | null;
    follow_up?: string | null;
    created_at?: string | null;
    knowledge_point_name?: string | null;
  }[];
  practice_summary?: TeacherPracticeSummary | null;
  teaching_suggestion?: string | null;
};

type PrereqWithIds = PrerequisiteEntry & {
  knowledge_point_id?: string | null;
  graph_node_id?: string | null;
  map_node_id?: string | null;
};

/* ------------------------------------------------------------------ */
/* 展示辅助（只做展示，不重算任何掌握度阈值）                              */
/* ------------------------------------------------------------------ */

const RESULT_STATUS_LABEL: Record<string, string> = {
  valid_score: '有效得分',
  valid_zero: '真实零分',
  pending_grade: '待评分',
  unanswered: '未作答',
  not_in_scope: '本次未测',
};

const GRADE_STATUS_LABEL: Record<string, string> = {
  graded: '已判分',
  ai_graded: 'AI 判分',
  pending_self_eval: '待自评',
  self_evaluated: '已自评',
  pending_grade: '待评分',
};

const ATTEMPT_KIND_LABEL: Record<string, string> = {
  independent: '独立作答',
  review: '复测',
  after_reveal: '看答案后作答',
};

const JUDGE_LABEL: Record<string, string> = {
  correct: '补测通过',
  mid_wrong: '中间步骤待巩固',
  combine_wrong: '合并同类项待巩固',
  transcription_wrong: '誊写符号待留心',
  final_wrong: '最终结果待巩固',
  manual: '待继续跟进',
};

function fmtTime(value?: string | null): string {
  if (!value) return '—';
  const raw = String(value);
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.replace('T', ' ').slice(0, 16);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function errorMessage(error: unknown): string {
  const e = error as { response?: { data?: { detail?: string; message?: string } }; message?: string };
  return e?.response?.data?.detail || e?.response?.data?.message || e?.message || '证据加载失败，请稍后重试';
}

function prerequisiteKpId(entry: PrereqWithIds): string | null {
  return entry.knowledge_point_id || entry.kp_id || null;
}

function prereqAction(entry: PrereqWithIds): RecommendedLearningAction {
  const kpId = prerequisiteKpId(entry);
  return {
    type: 'prereq',
    label: entry.concept,
    concept: entry.concept,
    reason: `知识图谱提示前置概念「${entry.concept}」需要先补齐，再回来学当前知识点。`,
    knowledge_point_id: kpId,
    graph_node_id: entry.graph_node_id ?? null,
    map_node_id: entry.map_node_id ?? null,
    match_status: null,
  };
}

/* ------------------------------------------------------------------ */
/* 单条真实作答（原题摘要 / 本人作答 / 判分 / 改判 / 错因 / 步骤）          */
/* ------------------------------------------------------------------ */

function AttemptCard({
  attempt,
  teacherMode,
  onTagErrorCause,
  taggingBusy,
  onOpenTextbook,
}: {
  attempt: KnowledgeEvidenceAttempt;
  teacherMode: boolean;
  onTagErrorCause?: (attemptId: string, code: string) => void;
  taggingBusy?: boolean;
  onOpenTextbook?: (tb: TextbookSourceMeta) => void;
}) {
  // 后端历史布尔可能以 0/1 数值出现：统一成 boolean|null（true/false/null），避免误判为待判分。
  const rawCorrect: unknown = attempt.is_correct;
  const isCorrect: boolean | null = rawCorrect === true || rawCorrect === 1 || rawCorrect === '1'
    ? true : (rawCorrect === false || rawCorrect === 0 || rawCorrect === '0' ? false : null);
  const verdict = isCorrect === true ? '答对' : isCorrect === false ? '答错' : '待判定';
  const verdictClass = isCorrect === true ? 'is-ok' : isCorrect === false ? 'is-bad' : 'is-pending';
  const steps = (attempt.student_steps || []).map((s) => String(s || '').trim()).filter(Boolean);
  const hasTeacherNote = attempt.teacher_regraded
    || attempt.teacher_is_correct != null
    || Boolean(attempt.teacher_reason)
    || Boolean(attempt.teacher_graded_at);
  return (
    <div className="le-attempt" data-testid="evidence-attempt" data-attempt-id={attempt.attempt_id}>
      <div className="le-attempt-head">
        <span className={`le-verdict ${verdictClass}`}>
          {isCorrect === true && <CheckCircleOutlined />}
          {isCorrect === false && <CloseCircleOutlined />}
          {isCorrect == null && <WarningOutlined />}
          {verdict}
        </span>
        <span className="le-attempt-time">{fmtTime(attempt.created_at)}</span>
        {attempt.attempt_kind && (
          <Tag style={{ marginInlineEnd: 0 }}>{ATTEMPT_KIND_LABEL[attempt.attempt_kind] || attempt.attempt_kind}</Tag>
        )}
        {attempt.attempt_no != null && (
          <Text type="secondary" style={{ fontSize: 11.5 }}>第 {attempt.attempt_no} 次</Text>
        )}
        {attempt.latest_effective && <Tag color="blue" style={{ marginInlineEnd: 0 }}>最新有效</Tag>}
        {attempt.counted_in_mastery === false && <Tag style={{ marginInlineEnd: 0 }}>未计入掌握</Tag>}
        {attempt.counted_in_mastery === true && <Tag color="green" style={{ marginInlineEnd: 0 }}>计入掌握</Tag>}
        {attempt.used_hint && <Tag color="gold" style={{ marginInlineEnd: 0 }}>用过提示</Tag>}
        {attempt.teacher_regraded && <Tag color="purple" style={{ marginInlineEnd: 0 }}>教师已改判</Tag>}
        {attempt.result_status && (
          <Tag color={attempt.result_status === 'valid_zero' ? 'error' : 'default'} style={{ marginInlineEnd: 0 }}>
            {RESULT_STATUS_LABEL[attempt.result_status] || attempt.result_status}
          </Tag>
        )}
      </div>
      <div className="le-attempt-stem">{attempt.stem || '（原题题干缺失）'}</div>
      <div className="le-attempt-row">
        <span className="le-mini-label">本人作答</span>
        <span className="le-answer-text">{attempt.user_answer_text || attempt.user_answer || '（未作答）'}</span>
        {attempt.score != null && attempt.full_score != null && (
          <span className="le-score">得分 {attempt.score} / {attempt.full_score}</span>
        )}
      </div>
      {hasTeacherNote && (
        <div className="le-attempt-note le-attempt-teacher">
          <div>
            教师改判：<strong>{attempt.teacher_is_correct == null ? '—' : (attempt.teacher_is_correct ? '答对' : '答错')}</strong>
            {attempt.original_is_correct != null && (
              <span className="le-muted">（原判：{attempt.original_is_correct ? '对' : '错'}）</span>
            )}
            {attempt.teacher_graded_at && (
              <span className="le-muted"> · {fmtTime(attempt.teacher_graded_at)}</span>
            )}
          </div>
          {attempt.teacher_reason && <div>教师评语：{attempt.teacher_reason}</div>}
        </div>
      )}
      {attempt.ai_feedback && (
        <div className="le-attempt-note">AI 判分说明：{attempt.ai_feedback}</div>
      )}
      {isCorrect !== true && (attempt.error_label || attempt.error_code || attempt.error_note) && (
        <div className="le-attempt-note" data-testid="evidence-attempt-error-cause">
          错因：{attempt.error_label || ERROR_CAUSE_LABELS[attempt.error_code || ''] || '已记录'}
          {attempt.error_note ? `（${attempt.error_note}）` : ''}
          {attempt.error_code && ERROR_CAUSE_ADVICE[attempt.error_code] && (
            <div className="le-muted" style={{ marginTop: 2 }}>{ERROR_CAUSE_ADVICE[attempt.error_code]}</div>
          )}
        </div>
      )}
      {!teacherMode && isCorrect === false && !attempt.error_label && onTagErrorCause && attempt.attempt_id && (
        <div className="le-attempt-note" data-testid="evidence-attempt-cause-picker">
          <span className="le-muted" style={{ marginRight: 6 }}>归档本次错因：</span>
          <Space size={4} wrap style={{ marginTop: 4 }}>
            {Object.entries(ERROR_CAUSE_LABELS).map(([code, label]) => (
              <Tag
                key={code}
                data-testid="evidence-attempt-tag-cause"
                data-cause-code={code}
                style={{ cursor: taggingBusy ? 'not-allowed' : 'pointer', margin: 0 }}
                onClick={() => { if (!taggingBusy) onTagErrorCause(attempt.attempt_id, code); }}
              >
                + {label}
              </Tag>
            ))}
          </Space>
        </div>
      )}
      {attempt.textbook_source && (attempt.textbook_source.file_name || attempt.textbook_source.doc_id) && (
        <div className="le-attempt-note" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
          <span>
            <BookOutlined style={{ color: '#4f46e5', marginRight: 5 }} />
            课件出处：{formatTextbookSourceLabel(attempt.textbook_source)}
          </span>
          {onOpenTextbook && (
            <Button
              size="small"
              type="link"
              style={{ padding: 0, height: 'auto' }}
              data-testid="evidence-open-textbook"
              onClick={() => onOpenTextbook(attempt.textbook_source!)}
            >
              查看课件原页 →
            </Button>
          )}
        </div>
      )}
      <div className="le-attempt-steps">
        <div className="le-mini-label">我的解题步骤</div>
        {steps.length > 0 ? (
          <ol className="le-steps-list">
            {steps.map((step, idx) => <li key={idx}>{step}</li>)}
          </ol>
        ) : (
          <div className="le-muted">未提交解题步骤（该题没有步骤记录）</div>
        )}
      </div>
      {teacherMode && (attempt.correct_option_text || attempt.reference_answer) && (
        <div className="le-attempt-note">
          {attempt.correct_option_text && <div>标准选项：{attempt.correct_option_text}</div>}
          {attempt.reference_answer && <div>参考答案：{attempt.reference_answer}</div>}
        </div>
      )}
      {attempt.grade_status && (
        <div className="le-attempt-foot">判分方式：{GRADE_STATUS_LABEL[attempt.grade_status] || attempt.grade_status}</div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 主组件                                                              */
/* ------------------------------------------------------------------ */

const LearningEvidence: React.FC<LearningEvidenceProps> = ({
  mode, subjectId, classId, studentId, node, selectedKpId,
  onSelectKp, onOpenAttempts, onPretest, onAction, onRefresh,
  refreshToken, onBackToProfile, practiceSummaryByKp, practiceScopeNote, onLoaded,
}) => {
  const teacherMode = mode === 'teacher';
  const links = useMemo(() => getKnowledgePointLinks(node?.learning_state), [node?.learning_state]);
  const nodeId = node?.id || '';
  /** 受控 selectedKpId 优先；本地点击立即生效（父级回写后由 effect 对齐） */
  const [innerPick, setInnerPick] = useState<{ nodeId: string; kpId: string | null }>({ nodeId, kpId: null });
  useEffect(() => {
    setInnerPick({ nodeId, kpId: selectedKpId ?? null });
  }, [selectedKpId, nodeId]);
  const innerKpId = innerPick.nodeId === nodeId ? innerPick.kpId : null;
  const activeKpId = innerKpId || links[0]?.knowledge_point_id || null;
  const activeLink = links.find((l) => l.knowledge_point_id === activeKpId) || null;

  const contextKey = `${mode}|${subjectId}|${classId || ''}|${studentId || ''}|${nodeId}|${activeKpId || ''}`;
  const [evidence, setEvidence] = useState<TeacherEvidenceData | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [limitState, setLimitState] = useState<{ contextKey: string; limit: number }>({ contextKey, limit: 10 });
  const attemptLimit = limitState.contextKey === contextKey ? limitState.limit : 10;
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [wrongExpanded, setWrongExpanded] = useState(false);
  const [taggingAttemptId, setTaggingAttemptId] = useState<string | null>(null);
  const [previewTextbook, setPreviewTextbook] = useState<TextbookSourceMeta | null>(null);
  const requestSeq = useRef(0);
  const lastContextKeyRef = useRef<string | null>(null);
  const evidenceRef = useRef<TeacherEvidenceData | null>(null);
  evidenceRef.current = evidence;
  const onLoadedRef = useRef(onLoaded);
  useEffect(() => {
    onLoadedRef.current = onLoaded;
  }, [onLoaded]);

  const reload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);
  const handleRefresh = useCallback(() => {
    onRefresh?.();
    reload();
  }, [onRefresh, reload]);
  const handleLoadMoreAttempts = useCallback(() => {
    setHistoryExpanded(true);
    setLimitState((prev) => {
      const current = prev.contextKey === contextKey ? prev.limit : 10;
      const next = current < 30 ? 30 : 100;
      return { contextKey, limit: next };
    });
  }, [contextKey]);

  const handleTagAttemptCause = useCallback(async (attemptId: string, code: string) => {
    if (!attemptId || taggingAttemptId) return;
    setTaggingAttemptId(attemptId);
    try {
      await reportErrorCause(attemptId, code);
      message.success(`已记录错因：${ERROR_CAUSE_LABELS[code] || '已归档'}`);
      reload();
      onRefresh?.();
    } catch (e) {
      message.error(errorMessage(e));
    } finally {
      setTaggingAttemptId(null);
    }
  }, [taggingAttemptId, reload, onRefresh]);

  useEffect(() => {
    setHistoryExpanded(false);
    setWrongExpanded(false);
  }, [contextKey]);

  useEffect(() => {
    const seq = ++requestSeq.current;
    const isContextSwitch = lastContextKeyRef.current !== contextKey;
    lastContextKeyRef.current = contextKey;

    if (!activeKpId) {
      setEvidence(null);
      setError(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    if (teacherMode && (!classId || !studentId)) {
      setEvidence(null);
      setLoading(false);
      setRefreshing(false);
      setError('缺少班级或学生信息，无法读取该知识点的证据。');
      return;
    }

    const keepExisting = !isContextSwitch && Boolean(evidenceRef.current);
    if (keepExisting) {
      // 同上下文刷新/加载更多/错因补标：保留现有证据 DOM、滚动位置与展开状态
      setRefreshing(true);
      setError(null);
    } else {
      // 切换 KP / 节点 / 学生：立刻清空旧证据，杜绝旧数据闪现
      setLoading(true);
      setRefreshing(false);
      setError(null);
      setEvidence(null);
    }

    (async () => {
      try {
        let data: TeacherEvidenceData | null = null;
        if (teacherMode) {
          const res = await getTeacherStudentKnowledgePointEvidence(
            classId as string,
            studentId as string,
            activeKpId,
            attemptLimit,
          );
          data = (res?.data as TeacherEvidenceData) || null;
        } else {
          const res = await getStudentKnowledgePointEvidence(activeKpId, subjectId, attemptLimit);
          data = (res?.data as TeacherEvidenceData) || null;
        }
        if (seq !== requestSeq.current) return;
        if (!data) {
          if (keepExisting) {
            message.error('证据接口未返回数据，请稍后重试');
          } else {
            setError('证据接口未返回数据，请稍后重试');
            setEvidence(null);
          }
          return;
        }
        setEvidence(data);
      } catch (e) {
        if (seq !== requestSeq.current) return;
        if (keepExisting) {
          message.error(errorMessage(e));
        } else {
          setEvidence(null);
          setError(errorMessage(e));
        }
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
          setRefreshing(false);
          onLoadedRef.current?.();
        }
      }
    })();
  }, [contextKey, activeKpId, teacherMode, classId, studentId, subjectId, attemptLimit, refreshToken, reloadNonce]);

  // 组件卸载后禁止迟到响应写入状态
  useEffect(() => () => { requestSeq.current += 1; }, []);

  const selectedName = activeLink?.knowledge_point
    || evidence?.knowledge_point?.name
    || (activeKpId ? '所选知识点' : (node?.label || ''));

  const selectKp = useCallback((kpId: string, kpName?: string) => {
    if (!kpId) return;
    setInnerPick({ nodeId, kpId });
    onSelectKp?.(kpId, kpName || links.find((l) => l.knowledge_point_id === kpId)?.knowledge_point);
  }, [nodeId, links, onSelectKp]);

  const retry = useCallback(() => { handleRefresh(); }, [handleRefresh]);

  /* ---------------- 教师：现场补测汇总（优先 evidence；加载中/失败时回退图数据） ---------------- */
  let practiceSummary: TeacherPracticeSummary | null = null;
  let practiceKnown = false;
  if (teacherMode) {
    if (!activeKpId) {
      // 未关联稳定 KP 的节点无法按 KP 汇总补测：绝不显示 0
      practiceSummary = null;
      practiceKnown = false;
    } else if (evidence?.practice_summary) {
      practiceSummary = evidence.practice_summary;
      practiceKnown = true;
    } else if (practiceSummaryByKp != null) {
      practiceSummary = practiceSummaryByKp[activeKpId || ''] || { count: 0 };
      practiceKnown = true;
    } else if (evidence && !loading && !error && activeKpId) {
      // 证据已成功加载但后端未返回 practice_summary：按『已加载、无汇总』显示，不伪装成 0 条记录
      practiceSummary = null;
      practiceKnown = false;
    }
  }

  const state: KnowledgeLearningState | null = evidence?.learning_state
    ?? ((!activeKpId && node?.learning_state) ? node.learning_state : null);
  const status = resolveDisplayStatus(state);
  const statusMeta = displayStatusMeta(status);
  const statusLabel = state ? displayStatusLabel(state) : statusMeta.label;
  const isUnassessed = status === 'unassessed';
  const stateReason = state?.status_reason
    || (isUnassessed
      ? (activeKpId ? '尚无有效作答证据，暂不评估掌握度。' : '该图谱节点尚未关联到具体知识点，暂无作答证据。')
      : '—');
  const unassessedNodeState = !activeKpId && node?.learning_state ? node.learning_state : null;
  const recommended = evidence?.recommended_action || null;
  const diagnosis: PrerequisiteDiagnosis | null = evidence?.prerequisite_diagnosis
    ?? node?.learning_state?.prerequisite_diagnosis ?? null;
  const attempts = evidence?.attempts || [];
  const visibleAttempts = historyExpanded ? attempts : attempts.slice(0, 3);
  const wrongQuestions = evidence?.wrong_questions || [];
  const visibleWrongs = wrongExpanded ? wrongQuestions : wrongQuestions.slice(0, 3);
  const practiceFeedback = evidence?.practice_feedback || [];
  const mapping = evidence?.mapping || null;
  const graphMatchStatus = mapping?.match_status || null;
  const mapMatchStatus = mapping?.map_match_status || null;
  // contained 仅是弱候选：不算已覆盖、不自动绑定图谱节点/先修关系，明确显示“候选，待确认”。
  const graphContained = isGraphCandidateStatus(graphMatchStatus);
  const graphNotCovered = Boolean(graphMatchStatus && !isGraphCoveredStatus(graphMatchStatus));
  const needsConfirm = Boolean(graphContained || mapping?.needs_confirmation || mapping?.map_needs_confirmation);
  const mappingCandidates = mapping?.graph_match_candidates || [];

  /* ---------------- 下一步分派 ---------------- */
  const teacherActionAllowed = recommended ? ['practice', 'adaptive_quiz', 'review', 'prereq'].includes(recommended.type) : false;
  const showRecommended = Boolean(recommended && (teacherMode ? teacherActionAllowed : true));
  const recPrereqMissingKp = Boolean(teacherMode && recommended?.type === 'prereq' && !recommended.knowledge_point_id);
  const recActionDisabled = !onAction || recPrereqMissingKp;
  const canOpenAttempts = Boolean(teacherMode && onOpenAttempts && activeKpId);
  const canPretest = Boolean(teacherMode && onPretest && activeKpId);
  const studentGenericAction: RecommendedLearningAction | null = (!teacherMode && evidence && !recommended && activeKpId)
    ? {
        type: 'adaptive_quiz',
        label: '做一次基础检测',
        concept: selectedName,
        reason: '后端暂未返回个性化建议，可先做一次基础检测来更新掌握证据。',
        knowledge_point_id: activeKpId,
        graph_node_id: node?.id || null,
        map_node_id: node?.learning_state?.map_node_id || null,
        match_status: null,
      }
    : null;
  const nodeOnlyStudentAction: RecommendedLearningAction | null = (!teacherMode && !activeKpId && node?.label && onAction)
    ? {
        type: 'adaptive_quiz',
        label: '开始基础检测',
        concept: node.label,
        reason: '该图谱节点尚未关联具体知识点，可先做一次基础检测积累证据。',
        knowledge_point_id: null,
        graph_node_id: node.id || null,
        map_node_id: node.learning_state?.map_node_id || null,
        match_status: null,
      }
    : null;

  /* ---------------- 先修分组 ---------------- */
  const prereqGroups: { key: string; title: string; tone: string; items: PrereqWithIds[] }[] = [
    { key: 'weak', title: '薄弱先修（优先补）', tone: 'weak', items: (diagnosis?.weak_prerequisites || []) as PrereqWithIds[] },
    { key: 'unassessed', title: '未评估先修', tone: 'unassessed', items: (diagnosis?.unassessed_prerequisites || []) as PrereqWithIds[] },
    { key: 'solid', title: '已稳固先修', tone: 'solid', items: (diagnosis?.solid_prerequisites || []) as PrereqWithIds[] },
  ];
  const hasDiagnosis = Boolean(diagnosis && (diagnosis.summary || diagnosis.weak_prerequisites?.length
    || diagnosis.unassessed_prerequisites?.length || diagnosis.solid_prerequisites?.length
    || diagnosis.downstream_concepts?.length));
  const downstream = diagnosis?.downstream_concepts || [];

  /* 学生模式下推荐动作旁的次要操作（查看全部作答入口由 onOpenAttempts 提供） */
  const studentModeSecondary = (): React.ReactNode => {
    if (teacherMode) return null;
    return (
      <>
        {onOpenAttempts && (
          <Tooltip title={activeKpId ? '按稳定知识点 ID 查看全部作答记录' : '未选中稳定知识点，无法查看作答记录'}>
            <span>
              <Button
                size="small"
                data-testid="evidence-open-attempts"
                disabled={!activeKpId}
                onClick={() => { if (activeKpId) onOpenAttempts(activeKpId, selectedName); }}
              >
                查看全部作答记录
              </Button>
            </span>
          </Tooltip>
        )}
      </>
    );
  };

  const renderPrereqEntry = (entry: PrereqWithIds, groupKey: string) => {
    const pid = prerequisiteKpId(entry);
    const entryName = entry.concept;
    const teacherMissingKp = teacherMode && !pid;
    return (
      <div className="le-prereq-item" key={`${groupKey}-${entryName}-${pid || ''}`} data-testid="evidence-prereq-item" data-kp-id={pid || undefined}>
        <div className="le-prereq-main">
          <span className="le-prereq-name">{entryName}</span>
          {entry.mastery_level != null && (
            <span className="le-prereq-meta">掌握约 {Math.round(entry.mastery_level * 100)}%</span>
          )}
          {entry.evidence_count != null && (
            <span className="le-prereq-meta">证据 {entry.evidence_count} 次</span>
          )}
          {entry.relation_label && <span className="le-prereq-meta">{entry.relation_label}</span>}
          {entry.depth != null && <span className="le-prereq-meta">距目标 {entry.depth} 跳</span>}
        </div>
        {entry.path?.length > 1 && (
          <div className="le-prereq-path">{entry.path.join(' → ')}</div>
        )}
        <div className="le-prereq-actions">
          {onSelectKp && pid && (
            <Tooltip title="在证据面板与图谱中选中这个先修知识点">
              <Button
                size="small"
                type="link"
                style={{ paddingInline: 4 }}
                data-testid="evidence-prereq-select"
                data-kp-id={pid}
                data-kp-name={entryName}
                onClick={() => selectKp(pid, entryName)}
              >
                查看该先修证据
              </Button>
            </Tooltip>
          )}
          {!teacherMode && onAction && (
            <Button
              size="small"
              type="link"
              style={{ paddingInline: 4 }}
              data-testid="evidence-prereq-action"
              data-kp-id={pid || undefined}
              data-kp-name={entryName}
              onClick={() => onAction(prereqAction(entry))}
            >
              先补此先修
            </Button>
          )}
          {teacherMode && (
            <>
              {onOpenAttempts && (
                <Tooltip title={teacherMissingKp ? '该先修缺少稳定知识点 ID，无法按知识点查看答卷' : '按该先修自己的知识点 ID 查看答卷与改判'}>
                  <span>
                    <Button
                      size="small"
                      type="link"
                      style={{ paddingInline: 4 }}
                      data-testid="evidence-prereq-attempts"
                      data-kp-id={pid || undefined}
                      disabled={!pid}
                      onClick={() => { if (pid) onOpenAttempts(pid, entryName); }}
                    >
                      看此先修答卷
                    </Button>
                  </span>
                </Tooltip>
              )}
              {onPretest && (
                <Tooltip title={teacherMissingKp ? '该先修未关联稳定知识点 ID，不能发起补测（不会回退成当前知识点）' : '按该先修自己的知识点 ID 发起现场补测'}>
                  <span>
                    <Button
                      size="small"
                      type="link"
                      style={{ paddingInline: 4 }}
                      data-testid="evidence-prereq-pretest"
                      data-kp-id={pid || undefined}
                      disabled={!pid}
                      onClick={() => { if (pid) onPretest(pid, entryName); }}
                    >
                      补测此先修
                    </Button>
                  </span>
                </Tooltip>
              )}
            </>
          )}
        </div>
      </div>
    );
  };

  /* ------------------------------------------------------------------ */
  /* 渲染                                                                */
  /* ------------------------------------------------------------------ */

  return (
    <div
      className="le-root"
      data-testid="learning-evidence-panel"
      data-mode={mode}
      data-kp-id={activeKpId || ''}
      data-evidence-count={state?.evidence_count ?? ''}
    >
      <div className="le-head">
        <div className="le-head-main">
          <div className="le-eyebrow"><InfoCircleOutlined /> 学习证据</div>
          <div className="le-title" data-testid="evidence-kp-name">{selectedName || '未选择知识点'}</div>
        </div>
        <div className="le-head-actions">
          {refreshing && <Spin size="small" data-testid="evidence-refreshing" />}
          {onRefresh && (
            <Tooltip title="刷新证据">
              <Button size="small" icon={<ReloadOutlined />} loading={loading || refreshing} onClick={handleRefresh} data-testid="evidence-refresh">
                刷新
              </Button>
            </Tooltip>
          )}
          {onBackToProfile && (
            <Button size="small" icon={<ArrowLeftOutlined />} onClick={() => onBackToProfile(activeKpId)} data-testid="evidence-back-profile">
              返回学情档案
            </Button>
          )}
        </div>
      </div>

      {/* KP 选择 chips：多个真实贡献知识点时可选；当前选中不只靠颜色（aria-pressed + 勾选图标 + 加粗边框） */}
      {(links.length > 1 || (activeKpId && !activeLink)) && (
        <div className="le-chips" data-testid="learning-evidence-kp-chips" role="group" aria-label="选择要查看证据的知识点">
          {links.map((link) => {
            const selected = link.knowledge_point_id === activeKpId;
            const meta = linkStatusMeta(link);
            return (
              <button
                key={link.knowledge_point_id}
                type="button"
                className={'le-chip' + (selected ? ' is-selected' : '')}
                aria-pressed={selected}
                data-testid="evidence-kp-chip"
                data-kp-id={link.knowledge_point_id}
                data-selected={selected ? 'true' : 'false'}
                onClick={() => selectKp(link.knowledge_point_id, link.knowledge_point)}
                style={{ borderColor: selected ? meta.color : 'var(--color-border)', background: selected ? meta.bg : 'transparent' }}
              >
                <span className="le-chip-dot" style={{ background: meta.color }} />
                <span className="le-chip-name">{link.knowledge_point}</span>
                <span className="le-chip-status" style={{ color: meta.text }}>{link.display_status_label || meta.label}</span>
                {selected && <CheckCircleOutlined className="le-chip-check" style={{ color: meta.color }} />}
              </button>
            );
          })}
          {activeKpId && !activeLink && (
            <button
              type="button"
              className="le-chip is-selected"
              aria-pressed="true"
              data-testid="evidence-kp-chip"
              data-kp-id={activeKpId}
              data-selected="true"
            >
              <CheckCircleOutlined className="le-chip-check" />
              <span className="le-chip-name">{selectedName}</span>
              <span className="le-chip-status">外部选中</span>
            </button>
          )}
        </div>
      )}

      {/* 教师：现场补测汇总（独立于证据加载，加载中/失败按图数据回退，绝不伪造 0） */}
      {teacherMode && (
        <div className="le-practice-summary" data-testid="learning-evidence-practice-summary" data-loaded={practiceKnown ? 'true' : 'false'}>
          <div className="le-practice-summary-head">
            <span className="le-mini-label">现场补测汇总（不计入正式成绩）</span>
            <Tag color="cyan" style={{ marginInlineEnd: 0 }}>累计</Tag>
          </div>
          {practiceKnown && practiceSummary ? (
            <div className="le-practice-grid">
              <div><span className="le-muted">补测次数</span><strong data-testid="practice-summary-count">{practiceSummary.count ?? 0}</strong></div>
              <div><span className="le-muted">最近时间</span><strong>{practiceSummary.latest_at ? fmtTime(practiceSummary.latest_at) : '—'}</strong></div>
              <div><span className="le-muted">最近结论</span><strong>{practiceSummary.latest_judge_label || JUDGE_LABEL[practiceSummary.latest_judge_kind || ''] || '—'}</strong></div>
              <div><span className="le-muted">最近观察</span><span>{practiceSummary.latest_supports || '—'}</span></div>
              <div className="le-practice-wide"><span className="le-muted">建议</span><span>{practiceSummary.latest_follow_up || '—'}</span></div>
            </div>
          ) : (
            <div className="le-muted" data-testid="practice-summary-loading">
              {activeKpId ? '补测汇总暂未加载（—），不是 0 次；可点击刷新重试。' : '该节点未关联知识点，无法按 KP 汇总补测。'}
            </div>
          )}
          <div className="le-practice-scope">
            {practiceScopeNote || '累计：全部历史现场补测（非正式成绩）'}
          </div>
        </div>
      )}

      {!activeKpId ? (
        /* 无关联 KP 的节点（未评估 / 图未覆盖）：明确说明，不伪装有证据、不显示 0% */
        <div className="le-node-only" data-testid="evidence-node-only">
          {node?.label ? (
            <>
              <div className="le-state-top">
                <span
                  className="le-state-pill"
                  data-testid="evidence-state-label"
                  style={{ background: statusMeta.bg, borderColor: statusMeta.border, color: statusMeta.text }}
                >
                  {unassessedNodeState ? displayStatusLabel(unassessedNodeState) : '未评估'}
                </span>
                <span className="le-muted">掌握估计：未评估（暂无有效证据，不显示百分比）</span>
              </div>
              <div className="le-status-reason" data-testid="evidence-status-reason">
                {unassessedNodeState?.status_reason || '该图谱节点尚未关联到具体知识点，暂无作答证据。'}

              </div>
              <Alert
                type="info"
                showIcon
                style={{ marginTop: 10 }}
                message="该图谱节点暂无关联知识点证据"
                description="当前节点还没有可精确对应的知识点（图未覆盖或尚未评估）。可以先做一次基础检测；作答后再回到档案查看真实证据。"
              />
              {nodeOnlyStudentAction && onAction && (
                <div style={{ marginTop: 10 }}>
                  <Button type="primary" icon={<RightOutlined />} data-testid="evidence-node-only-action" onClick={() => onAction(nodeOnlyStudentAction)}>
                    开始基础检测
                  </Button>
                </div>
              )}
              {teacherMode && (
                <div className="le-muted" style={{ marginTop: 8 }}>
                  该节点未关联稳定知识点 ID，暂不能按知识点发起补测或查看答卷（不会回退成其他知识点）。
                </div>
              )}
            </>
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请选择一个图谱节点或知识点查看学习证据" data-testid="evidence-empty" />
          )}
        </div>
      ) : loading ? (
        <div className="le-loading" data-testid="evidence-loading">
          <Spin size="small" />
          <span>正在读取「{selectedName}」的真实作答证据…</span>
        </div>
      ) : error ? (
        <Alert
          type="error"
          showIcon
          data-testid="evidence-error"
          message="证据加载失败"
          description={`${error}（没有把失败当成无证据或未评估）`}
          action={<Button size="small" onClick={retry} data-testid="evidence-retry">重试</Button>}
        />
      ) : evidence && state ? (
        <>
          {/* 图谱/学习路线映射说明：contained 中等置信、ambiguous、unmatched 如实提示 */}
          {mapping && (graphMatchStatus || mapMatchStatus) && (
            <div className="le-mapping" data-testid="evidence-mapping-status">
              <span className="le-mini-label">映射</span>
              {graphMatchStatus && (
                <Tag color={graphNotCovered ? (graphContained ? 'gold' : 'warning') : 'blue'} style={{ marginInlineEnd: 0 }}>
                  图谱：{matchStatusLabel(graphMatchStatus)}
                </Tag>
              )}
              {mapMatchStatus && (
                <Tag style={{ marginInlineEnd: 0 }}>学习路线：{matchStatusLabel(mapMatchStatus)}</Tag>
              )}
              {mapping.graph_node_label && <span className="le-muted">{graphContained ? '候选节点：' : '对应节点：'}{mapping.graph_node_label}</span>}
            </div>
          )}
          {graphNotCovered && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 10 }}
              data-testid="evidence-graph-uncovered"
              message={graphContained
                ? '该知识点与图谱节点的包含匹配仅为候选，待确认'
                : `该知识点尚未被知识图谱${graphMatchStatus === 'ambiguous' ? '唯一' : '精确'}覆盖`}
              description={(
                <div>
                  {graphContained ? (
                    <div>包含匹配仅为候选，待确认，不自动绑定图谱节点、学习路线或先修关系；以下证据仅来自该知识点自身的真实作答。</div>
                  ) : (
                    <div>映射状态：{matchStatusLabel(graphMatchStatus)}。图谱关系与先修诊断可能不完整，以下证据仅来自该知识点自身的真实作答。</div>
                  )}
                  {mappingCandidates.length > 0 && (
                    <div>候选节点：{mappingCandidates.map((c) => c.graph_node_label || c.label || '未命名').join('、')}</div>
                  )}
                </div>
              )}
            />
          )}
          {graphContained && (
            <div className="le-mapping-note" data-testid="evidence-contained-note">
              包含匹配仅为候选，待确认，不自动绑定图谱节点或先修关系；图谱先修关系仅供参考。
              {needsConfirm ? ' 等待确认后再纳入图谱证据与推荐。' : ''}
            </div>
          )}

          {/* ① 当前状态 */}
          <section className="le-section" data-testid="learning-evidence-status">
            <div className="le-section-title">① 当前状态 <span className="le-scope">长期知识掌握（全部历史有效作答）</span></div>
            <div className="le-state-top">
              <span
                className="le-state-pill"
                data-testid="evidence-state-label"
                style={{ background: statusMeta.bg, borderColor: statusMeta.border, color: statusMeta.text }}
              >
                {statusLabel}
              </span>
              {!isUnassessed && state.mastery_level != null ? (
                <span className="le-mastery" data-testid="evidence-mastery">
                  掌握估计约 <strong>{Math.round(state.mastery_level * 100)}%</strong>
                </span>
              ) : (
                <span className="le-mastery is-muted" data-testid="evidence-mastery">掌握估计：未评估（暂无有效证据）</span>
              )}
              {state.long_term_confirmed != null && (
                <Tag color={state.long_term_confirmed ? 'success' : 'default'} style={{ marginInlineEnd: 0 }}>
                  {state.long_term_confirmed ? '长期巩固已确认' : '长期巩固未确认'}
                </Tag>
              )}
              {state.evidence_scope === 'all_history' && <span className="le-scope">口径：全部历史</span>}
            </div>
            <div className="le-status-reason" data-testid="evidence-status-reason">{stateReason}</div>
            <div className="le-metrics" data-testid="evidence-state-metrics">
              <div className="le-metric"><span>有效证据</span><strong><span data-testid="evidence-count">{state.evidence_count ?? 0}</span> 次</strong></div>
              <div className="le-metric"><span>独立答对</span><strong>{state.correct_count ?? 0} 次</strong></div>
              <div className="le-metric"><span>独立答错</span><strong style={{ color: state.wrong_count > 0 ? '#b91c1c' : undefined }}>{state.wrong_count ?? 0} 次</strong></div>
              <div className="le-metric">
                <span>有效复习</span>
                <strong data-testid="evidence-review-count">
                  {(() => {
                    const rc = evidence.attempt_breakdown?.review_correct ?? state.review_correct_count ?? 0;
                    const rw = evidence.attempt_breakdown?.review_wrong ?? state.review_wrong_count ?? 0;
                    const totalRev = evidence.attempt_breakdown?.effective_review_count ?? state.review_count ?? (rc + rw);
                    return totalRev > 0 ? `${totalRev} 题（对 ${rc}/错 ${rw}）` : '0 题';
                  })()}
                </strong>
              </div>
              {((evidence.attempt_breakdown?.after_reveal_count ?? state.after_reveal_count ?? 0) > 0) && (
                <div className="le-metric">
                  <span>看答案后练习</span>
                  <strong data-testid="evidence-after-reveal-count">
                    {evidence.attempt_breakdown?.after_reveal_count ?? state.after_reveal_count ?? 0} 次（不计掌握）
                  </strong>
                </div>
              )}
              <div className="le-metric">
                <span>排除证据</span>
                <strong data-testid="evidence-excluded-count">
                  {evidence.attempt_breakdown?.excluded_count ?? state.excluded_count ?? 0} 次
                </strong>
              </div>
              <div className="le-metric">
                <span>待判分</span>
                <strong data-testid="evidence-pending-count">
                  {evidence.attempt_breakdown?.pending_count ?? 0} 次
                </strong>
              </div>
              <div className="le-metric"><span>错题本</span><strong>{state.mistake_count != null ? `${state.mistake_count} 题` : '—'}</strong></div>
              <div className="le-metric"><span>最近作答</span><strong>{state.last_evidence_at ? fmtTime(state.last_evidence_at) : '暂无'}</strong></div>
              <div className="le-metric"><span>间隔复测</span><strong>{state.spaced_review == null ? '—' : (state.spaced_review ? '已满足' : '未满足')}</strong></div>
              <div className="le-metric"><span>复测到期</span><strong>{state.due_date ? `${state.due_date}${state.overdue ? '（已到期）' : ''}` : '—'}</strong></div>
              <div className="le-metric"><span>记忆保持率</span><strong>{state.retrievability != null ? `${Math.round(state.retrievability * 100)}%` : '—'}</strong></div>
            </div>
            <div className="le-footnote">
              证据口径：有效证据统计独立作答（权重 1），有效复习按每题最新一次计入（权重 0.5），看答案后练习仅留历史不虚增掌握度；未评估不显示 0%。
            </div>
          </section>

          {/* ② 判断依据 */}
          <section className="le-section" data-testid="learning-evidence-basis">
            <div className="le-section-title">② 判断依据 <span className="le-scope">最近 {attempts.length} 条真实作答</span></div>
            {evidence.error_clinic && evidence.error_clinic.total_wrong_attempts > 0 && (
              <div
                className="le-subblock"
                data-testid="evidence-error-clinic"
                style={{ marginBottom: 10, padding: '8px 10px', borderRadius: 8, background: '#fff7ed', border: '1px solid #fed7aa' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                  <Space size={6} wrap>
                    <Text strong style={{ fontSize: 12.5, color: '#9a3412' }}>错因诊所</Text>
                    {evidence.error_clinic.causes.map((c) => (
                      <Tag key={c.code} color="orange" style={{ margin: 0 }}>
                        {c.label} {c.count} 次
                      </Tag>
                    ))}
                  </Space>
                  {!teacherMode && evidence.error_clinic.untagged_wrong_attempts > 0 && (
                    <Text style={{ fontSize: 11.5, color: '#c2410c' }}>
                      还有 {evidence.error_clinic.untagged_wrong_attempts} 次错答可在下方标记错因
                    </Text>
                  )}
                </div>
                {evidence.error_clinic.top_cause?.advice && (
                  <div style={{ fontSize: 12, color: '#9a3412', marginTop: 4 }}>
                    改进建议：{evidence.error_clinic.top_cause.advice}
                  </div>
                )}
              </div>
            )}
            {attempts.length === 0 ? (
              <div className="le-empty-basis" data-testid="evidence-empty">
                {state.evidence_count > 0
                  ? '当前知识点暂无最近作答明细，无法展示原题与步骤。'
                  : '还没有有效作答证据。完成一次针对性检测后，这里会出现原题、本人作答、判分与步骤。'}
              </div>
            ) : (
              <div className="le-attempts" data-testid="evidence-attempts">
                {visibleAttempts.map((attempt) => (
                  <AttemptCard
                    key={attempt.attempt_id}
                    attempt={attempt}
                    teacherMode={teacherMode}
                    onTagErrorCause={!teacherMode ? handleTagAttemptCause : undefined}
                    taggingBusy={Boolean(taggingAttemptId)}
                    onOpenTextbook={(tb) => setPreviewTextbook(tb)}
                  />
                ))}
              </div>
            )}
            {attempts.length > 0 && (
              <div className="le-attempt-tools">
                {(attempts.length > 3 || (evidence.attempts_total || 0) > attempts.length) && (
                  <Space size={8} wrap>
                    {attempts.length > 3 && (
                      <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => setHistoryExpanded((v) => !v)} data-testid="evidence-history-toggle">
                        {historyExpanded ? '收起历史作答' : `展开其余 ${attempts.length - 3} 条历史作答`}
                      </Button>
                    )}
                    {(evidence.attempts_total || 0) > attempts.length && attemptLimit < 100 && (
                      <Button
                        size="small"
                        type="link"
                        style={{ paddingInline: 0 }}
                        loading={refreshing}
                        onClick={handleLoadMoreAttempts}
                        data-testid="evidence-load-more"
                      >
                        加载更多历史作答（已展示 {attempts.length} / {evidence.attempts_total} 条）
                      </Button>
                    )}
                    {(evidence.attempts_total || 0) > attempts.length && attemptLimit >= 100 && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        已展示最近 {attempts.length} 条（共 {evidence.attempts_total} 条历史）
                      </Text>
                    )}
                  </Space>
                )}
              </div>
            )}

            {wrongQuestions.length > 0 && (
              <div className="le-subblock" data-testid="evidence-wrong-questions">
                <div className="le-subtitle">错题本（{wrongQuestions.length} 题）</div>
                {visibleWrongs.map((w) => (
                  <div className="le-wrong-row" key={w.question_id}>
                    <div className="le-wrong-stem">{w.stem}</div>
                    <div className="le-wrong-meta">
                      {w.error_label && <Tag color="orange" style={{ marginInlineEnd: 0 }}>{w.error_label}</Tag>}
                      {w.error_note && <span className="le-muted">错因备注：{w.error_note}</span>}
                      {w.textbook_source && (w.textbook_source.file_name || w.textbook_source.doc_id) && (
                        <Button
                          size="small"
                          type="link"
                          icon={<BookOutlined />}
                          style={{ padding: 0, height: 'auto' }}
                          data-testid="evidence-wrong-open-textbook"
                          onClick={() => setPreviewTextbook(w.textbook_source!)}
                        >
                          {formatTextbookSourceLabel(w.textbook_source)}
                        </Button>
                      )}
                      {w.last_attempt_at && <span className="le-muted">{fmtTime(w.last_attempt_at)}</span>}
                    </div>
                  </div>
                ))}
                {wrongQuestions.length > 3 && (
                  <Button size="small" type="link" style={{ paddingInline: 0 }} onClick={() => setWrongExpanded((v) => !v)}>
                    {wrongExpanded ? '收起错题' : `展开其余 ${wrongQuestions.length - 3} 道错题`}
                  </Button>
                )}
              </div>
            )}

            {!teacherMode && practiceFeedback.length > 0 && (
              <div className="le-subblock" data-testid="evidence-practice-feedback">
                <div className="le-subtitle">现场补测观察（练习记录，不计入正式成绩）</div>
                {practiceFeedback.map((rec) => (
                  <div className="le-practice-row" key={rec.id}>
                    <div>
                      <Tag color={rec.judge_kind === 'correct' ? 'success' : 'warning'} style={{ marginInlineEnd: 6 }}>
                        {JUDGE_LABEL[rec.judge_kind] || rec.judge_kind}
                      </Tag>
                      {rec.created_at && <span className="le-muted">{fmtTime(rec.created_at)}</span>}
                    </div>
                    {rec.supports && <div className="le-practice-text">观察：{rec.supports}</div>}
                    {rec.follow_up && <div className="le-practice-text">建议：{rec.follow_up}</div>}
                  </div>
                ))}
              </div>
            )}

            {teacherMode && (evidence.practice_records || []).length > 0 && (
              <div className="le-subblock" data-testid="evidence-practice-records">
                <div className="le-subtitle">最近现场补测记录（{evidence.practice_records!.length} 条）</div>
                {evidence.practice_records!.slice(0, 3).map((rec, idx) => (
                  <div className="le-practice-row" key={rec.id || idx}>
                    <div>
                      <Tag color={rec.judge_kind === 'correct' ? 'success' : rec.judge_kind === 'manual' ? 'warning' : 'error'} style={{ marginInlineEnd: 6 }}>
                        {JUDGE_LABEL[rec.judge_kind || ''] || rec.judge_kind || '补测'}
                      </Tag>
                      {rec.created_at && <span className="le-muted">{fmtTime(rec.created_at)}</span>}
                    </div>
                    {rec.supports && <div className="le-practice-text">观察：{rec.supports}</div>}
                    {rec.follow_up && <div className="le-practice-text">建议：{rec.follow_up}</div>}
                  </div>
                ))}
              </div>
            )}
            {teacherMode && evidence.teaching_suggestion && (
              <div className="le-subblock" data-testid="evidence-teaching-suggestion">
                <div className="le-subtitle">教学建议</div>
                <div className="le-practice-text">{evidence.teaching_suggestion}</div>
              </div>
            )}
          </section>

          {/* ③ 可能先修 */}
          <section className="le-section" data-testid="learning-evidence-prereq">
            <div className="le-section-title">③ 可能先修</div>
            {!hasDiagnosis ? (
              <div className="le-muted" data-testid="evidence-prereq-none">
                {diagnosis?.summary || '暂无先修诊断：知识图谱尚未覆盖该知识点，或还没有可用的先修关系。'}
              </div>
            ) : (
              <>
                {diagnosis?.summary && <div className="le-prereq-summary">{diagnosis.summary}</div>}
                {prereqGroups.map((group) => (group.items.length > 0 ? (
                  <div className="le-prereq-group" key={group.key}>
                    <div className={`le-prereq-group-title is-${group.tone}`}>{group.title}（{group.items.length}）</div>
                    {group.items.map((entry) => renderPrereqEntry(entry, group.key))}
                  </div>
                ) : null))}
                {downstream.length > 0 && (
                  <div className="le-downstream">
                    <span className="le-mini-label">后续解锁</span>
                    {downstream.map((d) => <Tag key={d} style={{ marginInlineEnd: 4 }}>{d}</Tag>)}
                  </div>
                )}
              </>
            )}
          </section>

          {/* ④ 下一步 */}
          <section className="le-section le-section-next" data-testid="learning-evidence-next">
            <div className="le-section-title">④ 下一步</div>
            {showRecommended && recommended ? (
              <div className="le-next-card">
                <div className="le-next-context">
                  <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>{recommended.concept || selectedName}</Tag>
                  <span className="le-next-reason">{recommended.reason || '按后端推荐动作继续学习。'}</span>
                </div>
                <div className="le-next-actions">
                  {onAction && (
                    <Tooltip title={recPrereqMissingKp ? '该先修推荐未携带自己的稳定知识点 ID，不能发起补测/练习' : undefined}>
                      <span>
                        <Button
                          type="primary"
                          icon={<RightOutlined />}
                          data-testid="evidence-primary-action"
                          disabled={recActionDisabled}
                          onClick={() => onAction(recommended)}
                        >
                          {recommended.label || '按建议继续学习'}
                        </Button>
                      </span>
                    </Tooltip>
                  )}
                  {studentModeSecondary()}
                </div>
              </div>
            ) : (
              <div className="le-next-fallback">
                {teacherMode && recommended && (recommended.type === 'plan' || recommended.type === 'explain') ? (
                  <div className="le-muted">该建议（{recommended.label || recommended.type}）属于学生专属学习动作，教师端已隐藏；请使用下方补测 / 查看答卷操作。</div>
                ) : null}
                {studentGenericAction && onAction && (
                  <Button type="primary" data-testid="evidence-primary-action" onClick={() => onAction(studentGenericAction)}>
                    {studentGenericAction.label}
                  </Button>
                )}
                {teacherMode && (
                  <div className="le-next-actions">
                    {onPretest && (
                      <Tooltip title={activeKpId ? '按当前选中知识点发起现场补测' : '未选中稳定知识点，无法发起补测'}>
                        <span>
                          <Button type="primary" data-testid="evidence-pretest" disabled={!canPretest} onClick={() => { if (activeKpId) onPretest?.(activeKpId, selectedName); }}>
                            发起现场补测
                          </Button>
                        </span>
                      </Tooltip>
                    )}
                    {onOpenAttempts && (
                      <Tooltip title={activeKpId ? '查看该知识点的全部答卷与改判' : '未选中稳定知识点，无法查看答卷'}>
                        <span>
                          <Button data-testid="evidence-open-attempts" disabled={!canOpenAttempts} onClick={() => { if (activeKpId) onOpenAttempts?.(activeKpId, selectedName); }}>
                            查看全部答卷 / 改判
                          </Button>
                        </span>
                      </Tooltip>
                    )}
                  </div>
                )}
                {!teacherMode && !studentGenericAction && <div className="le-muted">暂无可执行的下一步建议。</div>}
              </div>
            )}
            {showRecommended && recommended && (
              <div className="le-next-secondary">
                {onOpenAttempts && (
                  <Tooltip title={activeKpId ? '按稳定知识点 ID 查看全部作答记录' : '未选中稳定知识点，无法查看作答记录'}>
                    <span>
                      <Button
                        size="small"
                        data-testid="evidence-open-attempts"
                        disabled={!activeKpId}
                        onClick={() => { if (activeKpId) onOpenAttempts(activeKpId, selectedName); }}
                      >
                        查看全部作答记录
                      </Button>
                    </span>
                  </Tooltip>
                )}
                {teacherMode && onPretest && (
                  <Tooltip title={activeKpId ? '按当前选中知识点发起现场补测' : '未选中稳定知识点，无法发起补测'}>
                    <span>
                      <Button
                        size="small"
                        data-testid="evidence-pretest"
                        disabled={!activeKpId}
                        onClick={() => { if (activeKpId) onPretest(activeKpId, selectedName); }}
                      >
                        发起现场补测
                      </Button>
                    </span>
                  </Tooltip>
                )}
                {teacherMode && recommended.knowledge_point_id && recommended.type !== 'prereq'
                  && recommended.knowledge_point_id !== activeKpId && onAction && (
                    <span className="le-muted">
                      推荐目标：{recommended.concept}（与当前选中不同）
                    </span>
                  )}
              </div>
            )}
            {evidence.statistics_scope && (
              <div className="le-scope-note">
                {typeof evidence.statistics_scope.note === 'string' ? evidence.statistics_scope.note : '统计口径以服务端返回为准。'}
              </div>
            )}
          </section>
        </>
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无证据数据" data-testid="evidence-empty" />
      )}
      <TextbookPageDrawer
        open={Boolean(previewTextbook)}
        subjectId={subjectId}
        source={previewTextbook}
        onClose={() => setPreviewTextbook(null)}
      />
    </div>
  );
};

export default LearningEvidence;
