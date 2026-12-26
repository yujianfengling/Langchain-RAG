import React, { useRef, useState } from 'react';
import { Alert, Button, Input, Radio, Space, Tag, Typography, message } from 'antd';
import { AimOutlined, CheckCircleOutlined, ClockCircleOutlined, CloseCircleOutlined, SendOutlined } from '@ant-design/icons';
import { answerPractice } from '../../api/tutor';
import { ERROR_CAUSE_LABELS, reportErrorCause, type ProfileAdaptation } from '../../api/student';

const { Text } = Typography;

export interface PracticeQuestion {
  id: string;
  question: string;
  type?: string;
  options?: any[];
  knowledge_point?: string;
  node_id?: string | null;
  /** 后端带回的"我上次的作答"（历史回看时用；本次会话内的提交走内部 state） */
  attempt?: any;
  /** review 视图/历史单列的最新作答摘要（脱敏，无标准答案） */
  latest_attempt?: any;
  attempt_count?: number;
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
  onFixPrereq?: (concept: string) => void;
  onNextNode?: () => void;
  nextNodeLabel?: string | null;
  /** 用户显式选择“重练已做过的题”：带历史作答的题仍可重新选择/提交（服务端自动标 review / after_reveal） */
  reviewMode?: boolean;
}> = ({ questions, subjectId, nodeId, adaptation, onAnswered,
       onAskExplain, onPracticeMore, onFixPrereq, onNextNode, nextNodeLabel, reviewMode = false }) => {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, any>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [taggedCause, setTaggedCause] = useState<Record<string, string>>({});
  const [taggingId, setTaggingId] = useState<string | null>(null);
  // 幂等 token：同一题在成功前始终复用同一个 client_token（双击/网络重试不会重复计分）；
  // 成功后才轮换，并立即用 result 禁用该题输入与提交按钮。
  const tokensRef = useRef<Record<string, string>>({});
  const submittingRef = useRef<Record<string, boolean>>({});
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
        return (
          <div className="tutor-practice-item" key={q.id} data-testid="practice-item" data-question-id={q.id}>
            <div className="tutor-practice-head">
              <Tag color="blue">{TYPE_LABEL[q.type || ''] || q.type || '题目'}</Tag>
              <span className="tutor-practice-index">第 {index + 1} 题</span>
              {q.knowledge_point && <Text type="secondary" style={{ fontSize: 12 }}>{q.knowledge_point}</Text>}
            </div>
            <div className="tutor-practice-stem">{q.question}</div>
            {reviewMode && priorSummary && (
              <div className="tutor-practice-prior" data-testid="practice-prior">
                <Tag color={toCorrectFlag(priorSummary.is_correct) === true ? 'success' : 'warning'} style={{ marginInlineEnd: 6 }}>
                  {toCorrectFlag(priorSummary.is_correct) === true ? '上次答对' : toCorrectFlag(priorSummary.is_correct) === false ? '上次答错' : '上次待判分'}
                </Tag>
                <span>上次作答：{priorSummary.user_answer_text || priorSummary.user_answer || '（未作答）'}</span>
                {priorSummary.created_at && (
                  <span className="le-muted"> · {String(priorSummary.created_at).replace('T', ' ').slice(0, 16)}</span>
                )}
                <span style={{ marginLeft: 6, color: '#64748b' }}>（本次为复测重练，不计为独立首次证据）</span>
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
                        {(result as any)?.prior && attempt?.correct_option_id === o.id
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
              <Button type="primary" size="small" icon={<SendOutlined />}
                      data-testid="practice-submit"
                      loading={Boolean(busy[q.id])} onClick={() => submit(q)} style={{ marginTop: 8 }}>
                提交作答
              </Button>
            )}
            {attempt && (
              <Alert
                data-testid="practice-result"
                data-verdict={verdictKey}
                style={{ marginTop: 8 }}
                type={isCorrect === true ? 'success' : isCorrect === false ? 'warning' : 'info'}
                showIcon
                icon={isCorrect === true ? <CheckCircleOutlined /> : isCorrect === false ? <CloseCircleOutlined /> : <ClockCircleOutlined />}
                message={verdictLabel
                  + ((result as any)?.prior ? '（这是你上次的作答）' : (reviewMode ? '（本次复测）' : '本次'))}
                description={(
                  <div style={{ fontSize: 12 }}>
                    {isCorrect == null && (
                      <div style={{ marginBottom: 4 }}>已收到作答，待老师/系统判分；判分前不按「答错」计入，返回学情档案可查看最新状态。</div>
                    )}
                    {reviewMode && (
                      <div style={{ marginBottom: 4 }}>本次为复测重练，服务端会标记为复测 / 查看答案后的重练，不计为独立首次证据。</div>
                    )}
                    {(result as any)?.prior && selected && (
                      <div>你的作答：{optionText(attempt.user_answer) || attempt.user_answer_text || selected}</div>
                    )}
                    {attempt.explanation && <div>{attempt.explanation}</div>}
                    {attempt.standard_answer && <div>参考答案：{attempt.standard_answer}</div>}
                    {(result as any)?.prior && attempt.correct_option_id && (
                      <div>正确答案：{optionText(attempt.correct_option_id) || attempt.correct_option_id}</div>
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
                    {/* 错因一键归档：直接写回个人学情档案，驱动后续定制出题与规划 */}
                    {isCorrect === false && attempt.attempt_id && (
                      <div style={{ marginTop: 8 }}>
                        {(taggedCause[q.id] || attempt.error_code) ? (
                          <Tag color="orange" style={{ margin: 0 }}>
                            已归档错因：{ERROR_CAUSE_LABELS[taggedCause[q.id] || attempt.error_code] || attempt.error_label || '已记录'}（后续出题与规划将重点防范）
                          </Tag>
                        ) : (
                          <div>
                            <span style={{ color: '#64748b', marginRight: 6 }}>标记错因（回流个人学情档案）：</span>
                            <Space size={4} wrap style={{ marginTop: 4 }}>
                              {Object.entries(ERROR_CAUSE_LABELS).map(([code, label]) => (
                                <Tag
                                  key={code}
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
                    {/* 作答后明确下一步——答错可直接换例子讲解/再练一道；答对可继续下一知识点 */}
                    {isCorrect === false && (onAskExplain || onPracticeMore) && (
                      <Space size={4} wrap style={{ marginTop: 8 }}>
                        {onAskExplain && (
                          <Button size="small" onClick={onAskExplain}>换个例子讲解</Button>
                        )}
                        {onPracticeMore && (
                          <Button size="small" onClick={onPracticeMore}>按错因再练一道</Button>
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
    </div>
  );
};

export default PracticeCard;
