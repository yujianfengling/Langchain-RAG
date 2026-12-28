import React, { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Radio, Space, Tag, Typography, message } from 'antd';
import {
  AimOutlined, BookOutlined, BulbOutlined, CheckCircleOutlined, ClockCircleOutlined,
  CloseCircleOutlined, EyeOutlined, SendOutlined,
} from '@ant-design/icons';
import TextbookPageDrawer, {
  formatTextbookSourceLabel,
  type TextbookSourceMeta,
} from '../TextbookPageDrawer';
import { answerPractice } from '../../api/tutor';
import {
  ERROR_CAUSE_ADVICE, ERROR_CAUSE_LABELS, reportErrorCause, revealAnswer, selfEvaluate,
  type ProfileAdaptation,
} from '../../api/student';

const { Text } = Typography;

export interface PracticeQuestion {
  id: string;
  question: string;
  type?: string;
  options?: any[];
  knowledge_point?: string;
  knowledge_point_id?: string | null;
  node_id?: string | null;
  hints?: string[];
  scaffold_hints?: string[];
  scoring_point_labels?: { id: string; label: string; full_score: number }[];
  textbook_source?: TextbookSourceMeta | null;
  /** 后端带回的"我上次的作答"（历史回看时用；本次会话内的提交走内部 state） */
  attempt?: any;
  /** review 视图/历史单列的最新作答摘要（脱敏，无标准答案） */
  latest_attempt?: any;
  /** 单题重做视图返回的脱敏历史作答列表（最新在前，不含标准答案） */
  attempt_history?: any[];
  /** 服务端已登记该生是否此前查看过本题答案 */
  revealed?: boolean;
  attempt_count?: number;
}

/** 严格按同一知识点匹配下一题：优先比较 knowledge_point_id，仅当双方均无 ID 时按精确名称匹配。 */
function sameKnowledgePoint(a: PracticeQuestion, b: PracticeQuestion): boolean {
  const aId = a.knowledge_point_id ? String(a.knowledge_point_id).trim() : '';
  const bId = b.knowledge_point_id ? String(b.knowledge_point_id).trim() : '';
  if (aId && bId) return aId === bId;
  if (aId || bId) return false;
  const aName = a.knowledge_point ? String(a.knowledge_point).trim() : '';
  const bName = b.knowledge_point ? String(b.knowledge_point).trim() : '';
  return Boolean(aName && bName && aName === bName);
}

/** 后端可能以 0/1 数值返回 is_correct：统一成 boolean|null，避免 `is_correct && ...` 把 0 渲染成文字「0」。 */
function toCorrectFlag(value: unknown): boolean | null {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return null;
}

const TYPE_LABEL: Record<string, string> = {
  single_choice: '单选',
  multiple_choice: '多选',
  judgement: '判断',
  short_answer: '简答',
};

function makeClientToken(questionId: string): string {
  let random = '';
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') random = crypto.randomUUID();
  } catch { /* 非安全上下文回退 */ }
  if (!random) random = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return `tutor-${questionId}-${random}`;
}

/**
 * 练习与检测卡片。
 *
 * 判分完全由后端完成（不接受前端传入的 is_correct）；
 * 结果里区分"本次检测通过"与"需要复习"，并支持一键错因归档回流个人学情档案及图谱前置补课。
 */
const PracticeCard: React.FC<{
  questions: PracticeQuestion[];
  subjectId: string;
  nodeId?: string | null;
  adaptation?: ProfileAdaptation | null;
  onAnswered?: (result: any) => void;
  onAskExplain?: () => void;
  onPracticeMore?: () => void;
  /** 离线题库优先的同考点巩固入口（优先切到题库下一题或复测题，不自动发起模型生成） */
  onConsolidateBank?: () => void;
  onFixPrereq?: (concept: string) => void;
  onNextNode?: () => void;
  nextNodeLabel?: string | null;
  /** 用户显式选择“重练已做过的题”：带历史作答的题仍可重新选择/提交（服务端自动标 review / after_reveal） */
  reviewMode?: boolean;
}> = ({ questions, subjectId, nodeId, adaptation, onAnswered,
       onAskExplain, onPracticeMore, onConsolidateBank, onFixPrereq, onNextNode, nextNodeLabel, reviewMode = false }) => {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, any>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [taggedCause, setTaggedCause] = useState<Record<string, string>>({});
  const [taggingId, setTaggingId] = useState<string | null>(null);
  const [hintStep, setHintStep] = useState<Record<string, number>>({});
  const [revealedMap, setRevealedMap] = useState<Record<string, {
    correct_option_id?: string | null;
    correct_option_text?: string | null;
    reference_answer?: string | null;
    explanation?: string | null;
  }>>({});
  const [revealingId, setRevealingId] = useState<string | null>(null);
  const [selfEvaluatingId, setSelfEvaluatingId] = useState<string | null>(null);
  const [expandedHistory, setExpandedHistory] = useState<Record<string, boolean>>({});
  const [previewTextbook, setPreviewTextbook] = useState<TextbookSourceMeta | null>(null);
  const itemRefs = useRef<Record<string, HTMLDivElement | null>>({});
  // 幂等 token：同一题在成功前始终复用同一个 client_token（双击/网络重试不会重复计分）；
  // 成功后才轮换，并立即用 result 禁用该题输入与提交按钮。
  const tokensRef = useRef<Record<string, string>>({});
  const submittingRef = useRef<Record<string, boolean>>({});
  const questionSignature = questions.map((q) => q.id).join('|');
  const prevResetKeyRef = useRef<string>(`${subjectId}::${questionSignature}`);

  useEffect(() => {
    const nextKey = `${subjectId}::${questionSignature}`;
    if (prevResetKeyRef.current === nextKey) return;
    prevResetKeyRef.current = nextKey;
    setAnswers({});
    setResults({});
    setHintStep({});
    setRevealedMap({});
    setTaggedCause({});
    setBusy({});
    setTaggingId(null);
    setRevealingId(null);
    setSelfEvaluatingId(null);
    setExpandedHistory({});
    submittingRef.current = {};
  }, [subjectId, questionSignature]);

  const tokenKeyOf = (questionId: string) => `${subjectId}:${questionId}`;
  const tokenFor = (questionId: string): string => {
    const key = tokenKeyOf(questionId);
    if (!tokensRef.current[key]) tokensRef.current[key] = makeClientToken(questionId);
    return tokensRef.current[key];
  };

  const submit = async (q: PracticeQuestion) => {
    // 已有本轮结果（或非重练模式下的历史作答）不再提交；同一题的并发双击用 ref 同步拦截。
    if (results[q.id] || (!reviewMode && q.attempt) || submittingRef.current[q.id]) return;
    const value = (answers[q.id] || '').trim();
    if (!value) { message.warning('请先作答'); return; }
    submittingRef.current[q.id] = true;
    setBusy((prev) => ({ ...prev, [q.id]: true }));
    const key = tokenKeyOf(q.id);
    const clientToken = tokenFor(q.id);
    try {
      const data = await answerPractice({
        subject_id: subjectId,
        question_id: q.id,
        answer: value,
        node_id: nodeId || q.node_id || null,
        client_token: clientToken,
        used_hint: (hintStep[q.id] || 0) > 0,
      });
      // 成功后轮换 token：即使未来题目被重新挂载/重置，也不会复用已计分的那一次。
      tokensRef.current[key] = makeClientToken(q.id);
      setResults((prev) => ({ ...prev, [q.id]: data }));
      onAnswered?.(data);
    } catch (e: any) {
      message.error(e?.response?.data?.detail || '提交失败，请稍后重试');
    } finally {
      submittingRef.current[q.id] = false;
      setBusy((prev) => {
        if (!prev[q.id]) return prev;
        const next = { ...prev };
        delete next[q.id];
        return next;
      });
    }
  };

  const handleTagErrorCause = async (qId: string, attemptId: string, code: string) => {
    if (!attemptId || taggingId) return;
    setTaggingId(qId);
    try {
      await reportErrorCause(attemptId, code);
      setTaggedCause((prev) => ({ ...prev, [qId]: code }));
      message.success(`已归入个人学情档案（${ERROR_CAUSE_LABELS[code] || code}）`);
    } catch (e: any) {
      message.error(e?.response?.data?.message || '错因记录失败');
    } finally {
      setTaggingId(null);
    }
  };

  const getHintsFor = (q: PracticeQuestion): string[] => {
    const teacherHints = (q.hints || []).map((h) => String(h || '').trim()).filter(Boolean);
    if (teacherHints.length > 0) return teacherHints;
    const scaffold = (q.scaffold_hints || []).map((h) => String(h || '').trim()).filter(Boolean);
    if (scaffold.length > 0) return scaffold;
    const kpLabel = q.knowledge_point && q.knowledge_point !== '待确认' ? `「${q.knowledge_point}」` : '本题';
    return [
      `第 1 步（审题定位）：先确认${kpLabel}考查的核心定义或法则，圈出已知条件与符号限制。`,
      '第 2 步（逐步自检）：分步写出关键变形或排除依据，逐项核对正负号、括号与系数变化。',
    ];
  };

  const handleAdvanceHint = (q: PracticeQuestion) => {
    const list = getHintsFor(q);
    if (!list.length) return;
    setHintStep((prev) => ({
      ...prev,
      [q.id]: Math.min(list.length, (prev[q.id] || 0) + 1),
    }));
  };

  const handleReveal = async (q: PracticeQuestion) => {
    if (revealedMap[q.id] || revealingId) return;
    setRevealingId(q.id);
    try {
      const res = await revealAnswer(q.id);
      if (res?.data) {
        setRevealedMap((prev) => ({ ...prev, [q.id]: res.data! }));
      }
    } catch (e: any) {
      message.error(e?.response?.data?.message || e?.response?.data?.detail || '获取解析失败，请稍后重试');
    } finally {
      setRevealingId(null);
    }
  };

  const handleSelfEvaluate = async (qId: string, attemptId: string, isCorrect: boolean) => {
    if (!attemptId || selfEvaluatingId) return;
    setSelfEvaluatingId(qId);
    try {
      const res = await selfEvaluate(attemptId, isCorrect);
      const updated = res?.data || {};
      setResults((prev) => {
        const cur = prev[qId];
        if (!cur) return prev;
        const nextAttempt = {
          ...(cur.attempt || {}),
          is_correct: updated.is_correct ?? isCorrect,
          grade_status: updated.grade_status || 'self_evaluated',
        };
        const nextRes = { ...cur, attempt: nextAttempt };
        onAnswered?.(nextRes);
        return { ...prev, [qId]: nextRes };
      });
      message.success(isCorrect
        ? '已记录自评为「答对」（注：自评答对不替代客观证据或覆盖历史错题）'
        : '已记录自评为「答错」，已同步纳入薄弱点与复习安排');
    } catch (e: any) {
      message.error(e?.response?.data?.message || e?.response?.data?.detail || '自评保存失败，请重试');
    } finally {
      setSelfEvaluatingId(null);
    }
  };

  const findNextUnansweredId = (currentId: string): string | null => {
    const current = questions.find((item) => item.id === currentId);
    if (!current) return null;
    const idx = questions.findIndex((item) => item.id === currentId);
    const ordered = idx >= 0
      ? [...questions.slice(idx + 1), ...questions.slice(0, idx)]
      : questions;
    const hit = ordered.find(
      (item) =>
        item.id !== currentId
        && sameKnowledgePoint(current, item)
        && !results[item.id]
        && (reviewMode || !item.attempt),
    );
    return hit ? hit.id : null;
  };

  const focusQuestion = (targetId: string) => {
    const el = itemRefs.current[targetId];
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  return (
    <div className="tutor-practice" data-testid="practice-card" data-review-mode={reviewMode ? 'true' : 'false'}>
      {adaptation?.applied && (
        <div
          style={{
            marginBottom: 10,
            padding: '6px 10px',
            borderRadius: 8,
            background: '#eef2ff',
            border: '1px solid #c7d2fe',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            fontSize: 12,
            color: '#3730a3',
          }}
        >
          <AimOutlined style={{ color: '#4f46e5' }} />
          <span style={{ fontWeight: 600 }}>学情档案定制：</span>
          <span>{adaptation.summary || adaptation.tier_label || '已结合掌握度与错因生成'}</span>
        </div>
      )}
      {questions.map((q, index) => {
        // 后端带回来的"上次作答"要能当成本次结果展示——否则已答过的题看起来
        // 像没做过，学生会重复作答，历史记录与知识点状态也就对不上了。
        // reviewMode 下历史只作参考（latest_attempt 摘要），不锁输入，允许重新提交。
        const priorSummary = (q as any).latest_attempt || q.attempt || null;
        const prior = !reviewMode && q.attempt ? { attempt: q.attempt, prior: true } : undefined;
        const result = results[q.id] || prior;
        const attempt = result?.attempt;
        const isCorrect = attempt ? toCorrectFlag(attempt.is_correct) : null;
        // 待判分（如简答自评/AI 判分不可用）：is_correct 为 null，绝不能显示成「答错」。
        const verdictLabel = isCorrect === true ? '答对' : isCorrect === false ? '答错' : '待判分';
        const verdictKey = isCorrect === true ? 'correct' : isCorrect === false ? 'wrong' : 'pending';
        const options = (q.options || []).map((o: any) =>
          typeof o === 'string' ? { id: o, text: o } : { id: o.id, text: o.text });
        const priorAnswer = (result as any)?.prior
          ? (attempt?.user_answer || attempt?.user_answer_text || '')
          : '';
        const selected = answers[q.id] || priorAnswer;
        const optionText = (id?: string | null) => {
          const found = options.find((o: any) => o.id === id);
          return found ? found.text : (id || '');
        };
        const hintsList = getHintsFor(q);
        const shownHintCount = hintStep[q.id] || 0;
        const revealed = revealedMap[q.id] || null;
        const serverPriorRevealed = Boolean(q.revealed);
        const isAfterRevealAttempt = attempt?.attempt_kind === 'after_reveal' || Boolean(revealed) || (Boolean(attempt) && serverPriorRevealed && !(result as any)?.prior);
        const attemptHistory = Array.isArray(q.attempt_history) ? q.attempt_history : [];
        const activeCauseCode = taggedCause[q.id] || attempt?.error_code || '';
        const nextSiblingId = findNextUnansweredId(q.id);
        const priorCorrectFlag = priorSummary ? toCorrectFlag(priorSummary.is_correct) : null;
        return (
          <div
            className="tutor-practice-item"
            key={q.id}
            ref={(el) => { itemRefs.current[q.id] = el; }}
            data-testid="practice-item"
            data-question-id={q.id}
          >
            <div className="tutor-practice-head">
              <Tag color="blue">{TYPE_LABEL[q.type || ''] || q.type || '题目'}</Tag>
              <span className="tutor-practice-index">第 {index + 1} 题</span>
              {q.knowledge_point && <Text type="secondary" style={{ fontSize: 12 }}>{q.knowledge_point}</Text>}
              {serverPriorRevealed && <Tag color="gold" style={{ margin: 0 }}>曾查看过解析</Tag>}
            </div>
            <div className="tutor-practice-stem">{q.question}</div>
            {reviewMode && serverPriorRevealed && !result && (
              <div
                data-testid="practice-prior-revealed-warning"
                style={{
                  marginBottom: 8,
                  padding: '6px 10px',
                  borderRadius: 8,
                  background: '#fffbeb',
                  border: '1px solid #fde68a',
                  fontSize: 12,
                  color: '#92400e',
                }}
              >
                提示：你此前已查看过本题答案与解析，本次重做会记为「看答案后练习」，保留历史记录，不计入独立掌握证据；建议同时完成一道同考点题做独立检验。
              </div>
            )}
            {reviewMode && priorSummary && (
              <div className="tutor-practice-prior" data-testid="practice-prior">
                <Tag
                  color={priorCorrectFlag === true ? 'success' : priorCorrectFlag === false ? 'warning' : 'default'}
                  style={{ marginInlineEnd: 6 }}
                >
                  {priorCorrectFlag === true ? '上次答对' : priorCorrectFlag === false ? '上次答错' : '上次待判分'}
                </Tag>
                <span>上次作答：{priorSummary.user_answer_text || priorSummary.user_answer || '（未作答）'}</span>
                {priorSummary.created_at && (
                  <span className="le-muted"> · {String(priorSummary.created_at).replace('T', ' ').slice(0, 16)}</span>
                )}
                <span style={{ marginLeft: 6, color: '#64748b' }}>
                  {serverPriorRevealed
                    ? '（已看过解析，本次重练按看答案后记录）'
                    : '（本次为复测重练，不改写正式作业成绩）'}
                </span>
                {attemptHistory.length > 0 && (
                  <Button
                    size="small"
                    type="link"
                    style={{ padding: '0 4px', height: 'auto', fontSize: 12 }}
                    data-testid="practice-toggle-history"
                    onClick={() => setExpandedHistory((prev) => ({ ...prev, [q.id]: !prev[q.id] }))}
                  >
                    {expandedHistory[q.id] ? '收起历史作答' : `查看全部 ${attemptHistory.length} 次历史作答`}
                  </Button>
                )}
              </div>
            )}
            {reviewMode && expandedHistory[q.id] && attemptHistory.length > 0 && (
              <div
                data-testid="practice-attempt-history"
                style={{
                  marginBottom: 8,
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  fontSize: 12,
                }}
              >
                <div style={{ fontWeight: 600, color: '#334155', marginBottom: 6 }}>
                  历史作答回看（共 {attemptHistory.length} 次，不含标准答案）
                </div>
                <Space direction="vertical" size={4} style={{ width: '100%' }}>
                  {attemptHistory.map((h: any, hIdx: number) => {
                    const hOk = toCorrectFlag(h.is_correct);
                    return (
                      <div
                        key={h.id || h.attempt_id || hIdx}
                        data-testid="practice-attempt-history-row"
                        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, color: '#475569' }}
                      >
                        <Tag
                          color={hOk === true ? 'success' : hOk === false ? 'warning' : 'default'}
                          style={{ margin: 0 }}
                        >
                          {hOk === true ? '答对' : hOk === false ? '答错' : '待判分'}
                        </Tag>
                        <span>作答：{h.user_answer_text || h.user_answer || '（未作答）'}</span>
                        {h.attempt_kind === 'review' && <Tag style={{ margin: 0 }}>复测</Tag>}
                        {h.attempt_kind === 'after_reveal' && <Tag color="orange" style={{ margin: 0 }}>看答案后练习</Tag>}
                        {h.error_label && <Tag color="orange" style={{ margin: 0 }}>{h.error_label}</Tag>}
                        {h.created_at && (
                          <span style={{ color: '#94a3b8' }}>{String(h.created_at).replace('T', ' ').slice(0, 16)}</span>
                        )}
                      </div>
                    );
                  })}
                </Space>
              </div>
            )}
            {options.length > 0 ? (
              <Radio.Group
                value={selected || undefined}
                disabled={Boolean(result)}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
              >
                <Space direction="vertical" size={4}>
                  {options.map((o: any) => (
                    <Radio key={o.id} value={o.id}>
                      <span>
                        {o.text}
                        {selected === o.id && (
                          <Tag color="blue" style={{ marginLeft: 6 }}>你的选择</Tag>
                        )}
                        {attempt?.correct_option_id === o.id
                          && selected !== o.id && (
                          <Tag color="green" style={{ marginLeft: 6 }}>正确答案</Tag>
                        )}
                      </span>
                    </Radio>
                  ))}
                </Space>
              </Radio.Group>
            ) : (
              <Input.TextArea
                rows={2}
                disabled={Boolean(result)}
                placeholder="写下你的答案"
                value={answers[q.id] || priorAnswer}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
              />
            )}
            {!result && (
              <div style={{ marginTop: 8 }}>
                {shownHintCount > 0 && (
                  <div
                    data-testid="practice-hints-box"
                    style={{
                      marginBottom: 8,
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: '#f8fafc',
                      border: '1px solid #cbd5e1',
                      fontSize: 12.5,
                    }}
                  >
                    <div style={{ fontWeight: 600, color: '#334155', marginBottom: 4 }}>
                      <BulbOutlined style={{ color: '#4f46e5', marginRight: 5 }} />
                      阶梯引导（已展开 {shownHintCount}/{hintsList.length}）
                    </div>
                    <Space direction="vertical" size={4} style={{ width: '100%' }}>
                      {hintsList.slice(0, shownHintCount).map((h, hIdx) => (
                        <div key={hIdx} data-testid="practice-hint-step" style={{ color: '#475569' }}>
                          {h}
                        </div>
                      ))}
                    </Space>
                  </div>
                )}
                {revealed && (
                  <div
                    data-testid="practice-reveal-panel"
                    style={{
                      marginBottom: 8,
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: '#fffbeb',
                      border: '1px solid #fde68a',
                      fontSize: 12.5,
                      color: '#92400e',
                    }}
                  >
                    <div style={{ fontWeight: 600, marginBottom: 3 }}>
                      参考解析已展开（已登记：随后提交本题记为「看答案后练习」，仅留练习记录，不虚增掌握度）
                    </div>
                    {(revealed.correct_option_id || revealed.reference_answer) && (
                      <div>
                        参考答案：
                        <strong>
                          {revealed.correct_option_id
                            ? `${revealed.correct_option_id}${revealed.correct_option_text ? `（${revealed.correct_option_text}）` : ''}`
                            : revealed.reference_answer}
                        </strong>
                      </div>
                    )}
                    {revealed.explanation && <div style={{ marginTop: 2 }}>解析：{revealed.explanation}</div>}
                    {q.textbook_source && (q.textbook_source.file_name || q.textbook_source.doc_id) && (
                      <div style={{ marginTop: 4 }}>
                        <Button
                          size="small"
                          type="link"
                          icon={<BookOutlined />}
                          style={{ padding: 0, height: 'auto' }}
                          data-testid="practice-open-textbook"
                          onClick={() => setPreviewTextbook(q.textbook_source!)}
                        >
                          查看课件原页：{formatTextbookSourceLabel(q.textbook_source)} →
                        </Button>
                      </div>
                    )}
                  </div>
                )}
                <Space size={8} wrap>
                  <Button
                    type="primary"
                    size="small"
                    icon={<SendOutlined />}
                    data-testid="practice-submit"
                    loading={Boolean(busy[q.id])}
                    onClick={() => submit(q)}
                  >
                    提交作答
                  </Button>
                  {hintsList.length > 0 && shownHintCount < hintsList.length && (
                    <Button
                      size="small"
                      icon={<BulbOutlined />}
                      data-testid="practice-hint-btn"
                      onClick={() => handleAdvanceHint(q)}
                    >
                      {shownHintCount === 0 ? `阶梯提示 (1/${hintsList.length})` : `下一条提示 (${shownHintCount + 1}/${hintsList.length})`}
                    </Button>
                  )}
                  {!revealed && (
                    <Button
                      size="small"
                      type="text"
                      icon={<EyeOutlined />}
                      data-testid="practice-reveal-btn"
                      loading={revealingId === q.id}
                      onClick={() => void handleReveal(q)}
                    >
                      卡住了，先看解析
                    </Button>
                  )}
                </Space>
              </div>
            )}
            {attempt && (
              <Alert
                data-testid="practice-result"
                data-verdict={verdictKey}
                data-attempt-kind={attempt.attempt_kind || ''}
                style={{ marginTop: 8 }}
                type={isCorrect === true ? 'success' : isCorrect === false ? 'warning' : 'info'}
                showIcon
                icon={isCorrect === true ? <CheckCircleOutlined /> : isCorrect === false ? <CloseCircleOutlined /> : <ClockCircleOutlined />}
                message={verdictLabel
                  + ((result as any)?.prior
                    ? '（这是你上次的作答）'
                    : isAfterRevealAttempt
                      ? '（看答案后练习 · 不计入掌握度）'
                      : (reviewMode ? '（本次复测）' : '本次'))}
                description={(
                  <div style={{ fontSize: 12 }}>
                    {isCorrect == null && (
                      <div style={{ marginBottom: 4 }}>
                        <div>已收到作答，待老师/系统判分；判分前不按「答错」或 0 分计入，返回来源可查看最新状态。</div>
                        {attempt.grade_status === 'pending_self_eval' && attempt.attempt_id && !(result as any)?.prior && (
                          <Space size={6} wrap style={{ marginTop: 6 }}>
                            <span style={{ color: '#64748b' }}>对照参考答案后可自评：</span>
                            <Button
                              size="small"
                              loading={selfEvaluatingId === q.id}
                              onClick={() => void handleSelfEvaluate(q.id, attempt.attempt_id, true)}
                            >
                              自评：答对
                            </Button>
                            <Button
                              size="small"
                              danger
                              loading={selfEvaluatingId === q.id}
                              onClick={() => void handleSelfEvaluate(q.id, attempt.attempt_id, false)}
                            >
                              自评：答错
                            </Button>
                          </Space>
                        )}
                      </div>
                    )}
                    {isAfterRevealAttempt && !(result as any)?.prior && (
                      <div style={{ marginBottom: 4, color: '#92400e' }} data-testid="practice-after-reveal-note">
                        本题在提交前已查看解析，系统已按「看答案后作答」保留在历史记录中，不会冲掉原错题或虚增掌握度；建议继续做一道同考点题独立检验。
                      </div>
                    )}
                    {reviewMode && !isAfterRevealAttempt && (
                      <div style={{ marginBottom: 4 }}>本次为复测重练，服务端会按复测规则记录，不改写正式作业成绩。</div>
                    )}
                    {(result as any)?.prior && selected && (
                      <div>你的作答：{optionText(attempt.user_answer) || attempt.user_answer_text || selected}</div>
                    )}
                    {attempt.correct_option_id && (
                      <div data-testid="practice-correct-answer">
                        正确答案：
                        <strong>
                          {attempt.correct_option_id}
                          {(attempt.correct_option_text || optionText(attempt.correct_option_id))
                            && (attempt.correct_option_text || optionText(attempt.correct_option_id)) !== attempt.correct_option_id
                            ? `（${attempt.correct_option_text || optionText(attempt.correct_option_id)}）`
                            : ''}
                        </strong>
                      </div>
                    )}
                    {(attempt.reference_answer || attempt.standard_answer) && (
                      <div data-testid="practice-reference-answer">
                        参考答案：{attempt.reference_answer || attempt.standard_answer}
                      </div>
                    )}
                    {attempt.ai_feedback && (
                      <div data-testid="practice-ai-feedback">评判说明：{attempt.ai_feedback}</div>
                    )}
                    {attempt.explanation && (
                      <div data-testid="practice-explanation">解析：{attempt.explanation}</div>
                    )}
                    {q.textbook_source && (q.textbook_source.file_name || q.textbook_source.doc_id) && (
                      <div style={{ marginTop: 4 }}>
                        <Button
                          size="small"
                          type="link"
                          icon={<BookOutlined />}
                          style={{ padding: 0, height: 'auto' }}
                          data-testid="practice-open-textbook"
                          onClick={() => setPreviewTextbook(q.textbook_source!)}
                        >
                          对照课件原页：{formatTextbookSourceLabel(q.textbook_source)} →
                        </Button>
                      </div>
                    )}
                    {result?.node && (
                      <div style={{ marginTop: 4 }}>
                        这个知识点：{result.node.status_label}
                        {result.node.mastery_level != null &&
                          '（掌握度约 ' + Math.round(result.node.mastery_level * 100) + '%）'}
                      </div>
                    )}
                    {/* 图谱前置薄弱即时溯因：答错时若上游先修概念薄弱，直接给出补基入口 */}
                    {isCorrect === false && result?.post_diagnosis?.root_cause_type === 'prerequisite_gap' && (
                      <div style={{
                        marginTop: 6, padding: '6px 8px', borderRadius: 6,
                        background: '#fff7ed', border: '1px solid #fed7aa', color: '#9a3412',
                      }}>
                        <div>{result.post_diagnosis.summary}</div>
                        {onFixPrereq && result.post_diagnosis.weak_prerequisites?.[0]?.concept && (
                          <Button
                            size="small"
                            type="link"
                            danger
                            style={{ padding: 0, height: 'auto', marginTop: 2 }}
                            onClick={() => onFixPrereq(result.post_diagnosis.weak_prerequisites[0].concept)}
                          >
                            先补前置：{result.post_diagnosis.weak_prerequisites[0].concept} →
                          </Button>
                        )}
                      </div>
                    )}
                    {/* 错因诊所归档：直接写回个人学情档案与图谱证据，附带确定性改进策略 */}
                    {isCorrect === false && attempt.attempt_id && (
                      <div style={{ marginTop: 8 }} data-testid="practice-error-clinic">
                        {activeCauseCode ? (
                          <div style={{ padding: '6px 8px', borderRadius: 6, background: '#fff7ed', border: '1px solid #fed7aa' }}>
                            <Tag color="orange" style={{ margin: 0 }} data-testid="practice-cause-archived">
                              已归档错因：{ERROR_CAUSE_LABELS[activeCauseCode] || attempt.error_label || '已记录'}
                            </Tag>
                            {ERROR_CAUSE_ADVICE[activeCauseCode] && (
                              <div style={{ marginTop: 4, color: '#9a3412' }} data-testid="practice-cause-advice">
                                改进建议：{ERROR_CAUSE_ADVICE[activeCauseCode]}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div>
                            <span style={{ color: '#64748b', marginRight: 6 }}>标记错因（同步至图谱错因诊所）：</span>
                            <Space size={4} wrap style={{ marginTop: 4 }}>
                              {Object.entries(ERROR_CAUSE_LABELS).map(([code, label]) => (
                                <Tag
                                  key={code}
                                  data-testid="practice-cause-tag"
                                  data-cause-code={code}
                                  style={{ cursor: 'pointer', margin: 0 }}
                                  onClick={() => void handleTagErrorCause(q.id, attempt.attempt_id, code)}
                                >
                                  + {label}
                                </Tag>
                              ))}
                            </Space>
                          </div>
                        )}
                      </div>
                    )}
                    {/* 作答后明确下一步——优先提供离线题库同考点巩固，其次讲解与 AI 变式 */}
                    {(isCorrect === false || (isAfterRevealAttempt && !(result as any)?.prior))
                      && (nextSiblingId || onConsolidateBank || onAskExplain || onPracticeMore) && (
                      <Space size={6} wrap style={{ marginTop: 8 }}>
                        {nextSiblingId ? (
                          <Button
                            size="small"
                            type="primary"
                            ghost
                            data-testid="practice-next-sibling"
                            onClick={() => focusQuestion(nextSiblingId)}
                          >
                            巩固下一道同考点题
                          </Button>
                        ) : onConsolidateBank ? (
                          <Button
                            size="small"
                            type="primary"
                            ghost
                            data-testid="practice-consolidate-bank"
                            onClick={onConsolidateBank}
                          >
                            同考点题库巩固
                          </Button>
                        ) : null}
                        {onAskExplain && (
                          <Button size="small" onClick={onAskExplain}>换个例子讲解</Button>
                        )}
                        {onPracticeMore && (
                          <Button size="small" onClick={onPracticeMore}>按错因生成变式（AI）</Button>
                        )}
                      </Space>
                    )}
                    {/* 只有可靠归属的答对题、且存在**不同于当前**的下一节点时才显示；
                        "待确认"归属的题不引导继续（不计入精确掌握）。 */}
                    {isCorrect === true && onNextNode && nextNodeLabel
                      && q.knowledge_point !== '待确认' && (
                      <div style={{ marginTop: 8 }}>
                        <Button size="small" type="primary" onClick={onNextNode}>
                          继续：{nextNodeLabel}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              />
            )}
          </div>
        );
      })}
      <TextbookPageDrawer
        open={Boolean(previewTextbook)}
        subjectId={subjectId}
        source={previewTextbook}
        onClose={() => setPreviewTextbook(null)}
      />
    </div>
  );
};

export default PracticeCard;
