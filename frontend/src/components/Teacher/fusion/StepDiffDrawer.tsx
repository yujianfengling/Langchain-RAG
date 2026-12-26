import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Drawer, Empty, Tag, Typography, message } from 'antd';
import { BookOutlined, CopyOutlined, DiffOutlined } from '@ant-design/icons';
import type { StudentAttempt } from '../../../api/teacher';
import { buildDiff, equivalent, hintForRow, type DiffStatus } from './stepDiff';
import './teacherFusion.css';

const { Text, Paragraph } = Typography;

const STATUS_LABEL: Record<DiffStatus, { label: string; color: string }> = {
  match: { label: '等价', color: 'green' },
  diverge: { label: '首个分歧', color: 'red' },
  missing: { label: '缺步', color: 'orange' },
  extra: { label: '多步', color: 'orange' },
  after: { label: '受前步影响', color: 'default' },
};

export interface StepDiffDrawerProps {
  open: boolean;
  attempt: StudentAttempt | null;
  onClose: () => void;
}

/**
 * 解题步骤 diff 抽屉（融合改造版：读取真实 StudentAttempt，不依赖比赛 bundle）
 * - 存在 reference_steps 与 student_steps 时做单调等价对齐，首个分歧步标红；
 * - 缺步骤时诚实退化为结果级对照，不猜测过程；
 * - 教材出处使用 page_index 真实元数据（0 基 page 自动转 display_page 1 基展示）。
 */
const StepDiffDrawer: React.FC<StepDiffDrawerProps> = ({ open, attempt, onClose }) => {
  const refSteps = useMemo(() => attempt?.reference_steps || [], [attempt?.reference_steps]);
  const stuSteps = useMemo(() => attempt?.student_steps || [], [attempt?.student_steps]);
  const diff = useMemo(() => buildDiff(refSteps, stuSteps), [refSteps, stuSteps]);

  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const [showFullRef, setShowFullRef] = useState(false);
  useEffect(() => {
    setSelectedIdx(null);
    setShowFullRef(false);
  }, [attempt?.attempt_id]);

  const activeIdx = selectedIdx ?? diff.first;
  const activeRow = activeIdx != null ? diff.rows[activeIdx] : null;
  const hint = activeRow ? hintForRow(activeRow) : null;

  const tb = attempt?.textbook_source;
  const displayPage = tb?.display_page ?? (tb?.page != null ? tb.page + 1 : null);

  const resultEq = useMemo(() => {
    const stuFinal = attempt?.user_answer_text || attempt?.user_answer || '';
    const refFinal = attempt?.reference_answer || '';
    if (!stuFinal || !refFinal) return null;
    return equivalent(stuFinal, refFinal);
  }, [attempt?.user_answer_text, attempt?.user_answer, attempt?.reference_answer]);

  const copyHint = async () => {
    if (!hint) return;
    const text = `第一层提示：${hint.focus}\n第二层提示：${hint.next}`;
    try {
      await navigator.clipboard.writeText(text);
      message.success('提示已复制');
    } catch {
      message.info('当前环境剪贴板不可用，请手动复制文本');
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={820}
      zIndex={1100}
      title={<span><DiffOutlined aria-hidden /> 解题步骤 diff{attempt ? ` · ${attempt.question_id}` : ''}</span>}
    >
      {!attempt ? (
        <Empty description="未选择作答记录" />
      ) : (
        <>
          <div style={{ marginBottom: 12 }}>
            <Text strong>题干：</Text>
            <Text>{attempt.stem || attempt.question_id}</Text>
            <div style={{ marginTop: 4 }}>
              <Tag color="blue">{attempt.knowledge_point_name || '未标注知识点'}</Tag>
              <Tag>
                得分：{attempt.score == null ? '待评分' : `${attempt.score} / ${attempt.full_score ?? 1}`}
              </Tag>
            </div>
          </div>

          {!stuSteps.length || !refSteps.length ? (
            <div>
              <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message={!stuSteps.length
                  ? '该作答未记录解题步骤，已退化为结果级对照（不猜测过程）'
                  : '该题未录入参考解题步骤，已退化为结果级对照（不编造参考步骤）'}
              />
              <div className="tf-stepdiff-result-grid">
                <div>
                  <Text type="secondary">学生最终作答</Text>
                  <div className="tf-stepdiff-cell">{attempt.user_answer_text || attempt.user_answer || '—'}</div>
                </div>
                <div>
                  <Text type="secondary">参考答案</Text>
                  <div className="tf-stepdiff-cell">{attempt.reference_answer || '（未录入）'}</div>
                </div>
              </div>
              {resultEq && (
                <Tag color={resultEq.ok ? 'green' : resultEq.autoChecked ? 'red' : 'orange'}>
                  {resultEq.ok
                    ? '结果等价'
                    : resultEq.autoChecked ? '结果不等价' : '超出自动判定范围，待人工核对'}
                </Tag>
              )}
              {tb && (
                <div style={{ marginTop: 12 }}>
                  <Tag icon={<BookOutlined />} color="geekblue">
                    教材出处：{tb.file_name || tb.doc_id || '课程资料'}
                    {displayPage != null ? ` · 第 ${displayPage} 页` : ''}
                    {tb.printed_page ? `（印刷页 ${tb.printed_page}）` : ''}
                  </Tag>
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="tf-stepdiff-head">
                <Tag>参考 {diff.refCount} 步</Tag>
                <Tag>学生 {diff.stuCount} 步</Tag>
                {diff.firstKind && diff.first != null ? (
                  <Tag color={diff.firstKind === 'diverge' ? 'red' : 'orange'}>
                    {STATUS_LABEL[diff.firstKind].label}在第 {(diff.rows[diff.first].stuIdx ?? diff.rows[diff.first].refIdx ?? 0) + 1} 步
                  </Tag>
                ) : (
                  <Tag color="green">逐步等价</Tag>
                )}
                {diff.hasNonLinear && (
                  <Tag color="orange">含非线性整式步骤，部分需人工核对</Tag>
                )}
              </div>

              <div className="tf-stepdiff-cols">
                <span />
                <span>参考解法</span>
                <span>学生解答</span>
                <span>状态</span>
              </div>
              <div className="tf-stepdiff-rows">
                {diff.rows.map((r, i) => (
                  <button
                    type="button"
                    key={r.key}
                    className={
                      `tf-stepdiff-row is-${r.status}`
                      + (i === diff.first ? ' is-first' : '')
                      + (i === activeIdx ? ' is-active' : '')
                    }
                    onClick={() => setSelectedIdx(i)}
                  >
                    <span className="tf-stepdiff-idx">{(r.stuIdx ?? r.refIdx ?? 0) + 1}</span>
                    <span className="tf-stepdiff-cell">
                      {r.ref || <Text type="secondary">（参考无对应步）</Text>}
                    </span>
                    <span className="tf-stepdiff-cell">
                      {r.stu || <Text type="secondary">（学生未写）</Text>}
                    </span>
                    <Tag color={STATUS_LABEL[r.status].color} style={{ margin: 0 }}>
                      {r.status === 'diverge' && i !== diff.first ? '分歧' : STATUS_LABEL[r.status].label}
                    </Tag>
                  </button>
                ))}
              </div>
              <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: diff.remainingRefSteps.length > 0 ? 6 : undefined }}>
                首个分歧步之后的步骤受其影响，不单独判对错；线性整式等价写法（如 4a-7b 与 -7b+4a）判对；其余题型退回人工核对。
              </Paragraph>

              {diff.remainingRefSteps.length > 0 && (
                <div style={{ marginBottom: 10 }}>
                  <Button
                    size="small"
                    type="link"
                    style={{ padding: 0 }}
                    data-testid="stepdiff-toggle-remaining-ref"
                    onClick={() => setShowFullRef((v) => !v)}
                  >
                    {showFullRef
                      ? '收起首分歧后的参考步骤'
                      : `展开首分歧后的其余 ${diff.remainingRefSteps.length} 步完整参考解法`}
                  </Button>
                  {showFullRef && (
                    <div
                      data-testid="stepdiff-remaining-ref"
                      style={{
                        marginTop: 6,
                        padding: '8px 12px',
                        borderRadius: 8,
                        background: 'var(--color-bg-subtle)',
                        border: '1px solid var(--color-border)',
                        fontSize: 13,
                      }}
                    >
                      <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>
                        完整后续参考步骤（供人工核对评分点）
                      </Text>
                      {diff.remainingRefSteps.map((step) => (
                        <div key={step.refIdx} style={{ padding: '3px 0' }}>
                          <Tag style={{ marginInlineEnd: 6 }}>参考第 {step.refIdx + 1} 步</Tag>
                          <span>{step.text}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeRow && hint && (
                <div className="tf-stepdiff-hint">
                  <div className="tf-stepdiff-hint-head">
                    <strong>第 {(activeRow.stuIdx ?? activeRow.refIdx ?? 0) + 1} 步 · 两层本地提示</strong>
                    <Button size="small" icon={<CopyOutlined />} onClick={() => void copyHint()}>
                      复制提示
                    </Button>
                  </div>
                  <p style={{ margin: '4px 0' }}><Text type="secondary">第一层 · 先关注哪一处：</Text>{hint.focus}</p>
                  <p style={{ margin: '4px 0' }}><Text type="secondary">第二层 · 再只做哪一步：</Text>{hint.next}</p>
                  {activeRow.diffs.length > 0 && (
                    <p style={{ margin: '4px 0', color: '#dc2626', fontSize: 12 }}>{activeRow.diffs.join('；')}</p>
                  )}
                  {tb && (
                    <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0, marginTop: 6 }}>
                      <BookOutlined /> 相关教材：{tb.file_name || tb.doc_id || '课程资料'}
                      {displayPage != null ? ` · 第 ${displayPage} 页` : ''}
                      {tb.printed_page ? `（印刷页 ${tb.printed_page}）` : ''}
                    </Paragraph>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </Drawer>
  );
};

export default StepDiffDrawer;
