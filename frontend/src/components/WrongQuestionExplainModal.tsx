import React, { useEffect, useState } from 'react';
import { Alert, Button, Divider, Modal, Space, Spin, Tag, Typography } from 'antd';
import {
  BookOutlined, EyeOutlined, PlayCircleOutlined, ReloadOutlined,
} from '@ant-design/icons';
import { getWrongQuestionDetail, type WrongQuestion } from '../api/student';
import TextbookPageDrawer, {
  formatTextbookSourceLabel,
  type TextbookSourceMeta,
} from './TextbookPageDrawer';

const { Text, Paragraph } = Typography;

interface RevealedDetail {
  question_id: string;
  stem: string;
  question_type?: string;
  options?: { id: string; text: string }[];
  knowledge_point?: string | null;
  user_answer?: string | null;
  user_answer_text?: string | null;
  correct_option_id?: string | null;
  correct_option_text?: string | null;
  reference_answer?: string | null;
  explanation?: string | null;
  revealed: boolean;
  reveal_recorded?: boolean;
  note?: string;
}

export interface WrongQuestionExplainModalProps {
  open: boolean;
  wrong: WrongQuestion | null;
  subjectId?: string | null;
  onClose: () => void;
  /** 用户确认查看解析并由后端登记后回调（父级可刷新错题状态） */
  onRevealed?: (questionId: string) => void;
  /** 跳转到原题重做（不触发查看答案） */
  onRedo?: (wrong: WrongQuestion) => void;
  /** 跳转到同考点练习 */
  onSameKpPractice?: (wrong: WrongQuestion) => void;
}

/**
 * 错题「查看解析」弹窗。
 *
 * 严格遵循答案隔离与证据语义：
 * - 若该题尚未登记「已查看答案」，打开弹窗时**绝不自动请求** `GET /api/quiz/wrong/{id}`；
 *   先清晰告知查看解析后重做将记为 `after_reveal`（不计入独立掌握证据），
 *   仅在学生主动点击「确认查看答案与解析」后才向后端请求并登记。
 * - 若该题此前已看过答案（`wrong.revealed === true`），直接展示已授权解析。
 */
const WrongQuestionExplainModal: React.FC<WrongQuestionExplainModalProps> = ({
  open,
  wrong,
  subjectId,
  onClose,
  onRevealed,
  onRedo,
  onSameKpPractice,
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<RevealedDetail | null>(null);
  const [previewTextbook, setPreviewTextbook] = useState<TextbookSourceMeta | null>(null);

  const effectiveSubjectId = wrong?.subject_id || subjectId || '';

  useEffect(() => {
    if (!open || !wrong) {
      setLoading(false);
      setError(null);
      setDetail(null);
      setPreviewTextbook(null);
      return;
    }
    setError(null);
    if (wrong.revealed && wrong.answers_included) {
      setDetail({
        question_id: wrong.question_id,
        stem: wrong.stem,
        question_type: wrong.question_type || undefined,
        options: wrong.options,
        knowledge_point: wrong.knowledge_point,
        user_answer: wrong.user_answer,
        user_answer_text: wrong.user_answer_text,
        correct_option_id: wrong.correct_option_id,
        correct_option_text: wrong.correct_option_text,
        reference_answer: wrong.reference_answer,
        explanation: wrong.explanation,
        revealed: true,
        note: '你此前已查看过本题答案；后续重做会记为「看答案后练习」，不计入独立掌握证据。',
      });
    } else {
      setDetail(null);
    }
  }, [open, wrong]);

  const handleConfirmReveal = async () => {
    if (!wrong || loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await getWrongQuestionDetail(wrong.question_id);
      if (res?.data) {
        setDetail(res.data);
        onRevealed?.(wrong.question_id);
      } else {
        setError('未获取到解析内容，请稍后重试。');
      }
    } catch (e: any) {
      const status = e?.response?.status;
      const msg = e?.response?.data?.message || e?.response?.data?.detail || e?.message;
      if (status === 403) {
        setError(msg || '该题当前不在你的错题本中（可能已重做答对移出，或无访问权限）。');
      } else if (status === 404) {
        setError(msg || '该题目不存在或已被移除。');
      } else {
        setError(msg || '加载解析失败，请稍后重试。');
      }
    } finally {
      setLoading(false);
    }
  };

  const tb = wrong?.textbook_source as TextbookSourceMeta | null | undefined;
  const hasTextbook = Boolean(effectiveSubjectId && tb && (tb.file_name || tb.doc_id));
  const hasKp = Boolean(
    wrong?.knowledge_point_id
    || (wrong?.knowledge_point && wrong.knowledge_point !== '待确认'),
  );

  return (
    <>
      <Modal
        open={open}
        title="查看错题解析"
        width={620}
        onCancel={onClose}
        destroyOnHidden
        footer={(
          <Space wrap>
            {wrong && !wrong.deleted && onRedo && (
              <Button
                icon={<PlayCircleOutlined />}
                data-testid="wrong-explain-goto-redo"
                onClick={() => {
                  onClose();
                  onRedo(wrong);
                }}
              >
                {detail ? '重做本题（看答案后练习）' : '先不看解析，直接原题重做'}
              </Button>
            )}
            {wrong && hasKp && onSameKpPractice && (
              <Button
                data-testid="wrong-explain-same-kp"
                onClick={() => {
                  onClose();
                  onSameKpPractice(wrong);
                }}
              >
                同考点练习
              </Button>
            )}
            <Button type="primary" onClick={onClose}>关闭</Button>
          </Space>
        )}
      >
        {!wrong ? null : (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <div>
              <Space size={6} wrap style={{ marginBottom: 6 }}>
                {wrong.knowledge_point && <Tag color="geekblue">{wrong.knowledge_point}</Tag>}
                {wrong.error_label && <Tag color="orange">错因：{wrong.error_label}</Tag>}
                {wrong.source_channel === 'teacher_assignment' && <Tag color="blue">来自教师作业</Tag>}
                {wrong.deleted && <Tag color="red">题目已从题库移除</Tag>}
                {(wrong.revealed || detail?.revealed) && <Tag color="gold">已登记查看解析</Tag>}
              </Space>
              <Paragraph strong style={{ marginBottom: 6, fontSize: 14 }}>{wrong.stem}</Paragraph>
              <Text type="secondary" style={{ fontSize: 12.5 }}>
                你的上次作答：{wrong.user_answer_text || wrong.user_answer || '（未作答）'}
                {wrong.attempt_count ? ` · 累计作答 ${wrong.attempt_count} 次` : ''}
              </Text>
              {wrong.ai_feedback && (
                <div style={{ marginTop: 6, fontSize: 12.5, color: '#475569' }}>
                  评判说明：{wrong.ai_feedback}
                </div>
              )}
              {wrong.teacher_regraded && wrong.teacher_reason && (
                <div style={{ marginTop: 4, fontSize: 12.5, color: '#1d4ed8' }}>
                  教师评语：{wrong.teacher_reason}
                </div>
              )}
            </div>

            {error && (
              <Alert
                type="error"
                showIcon
                data-testid="wrong-explain-error"
                message="无法获取解析"
                description={error}
                action={(
                  <Button size="small" icon={<ReloadOutlined />} onClick={() => void handleConfirmReveal()}>
                    重试
                  </Button>
                )}
              />
            )}

            {!detail && !loading && (
              <Alert
                type="warning"
                showIcon
                data-testid="wrong-explain-confirm-box"
                message="查看标准答案前请注意证据规则"
                description={(
                  <div>
                    <div style={{ marginBottom: 8 }}>
                      确认查看后，系统会登记「已查看答案」。此后重做本题将标记为「看答案后练习」，
                      历史记录保留，但不计入独立掌握证据，也不会直接移出错题本；若希望独立攻克并清错，建议先「原题重做」或看懂后做「同考点练习」。
                    </div>
                    <Button
                      type="primary"
                      icon={<EyeOutlined />}
                      data-testid="wrong-explain-confirm-btn"
                      onClick={() => void handleConfirmReveal()}
                    >
                      确认查看答案与解析
                    </Button>
                  </div>
                )}
              />
            )}

            {loading && (
              <div style={{ textAlign: 'center', padding: 20 }}>
                <Spin tip="正在获取解析…" />
              </div>
            )}

            {detail && (
              <div
                data-testid="wrong-explain-content"
                style={{
                  padding: '12px 14px',
                  borderRadius: 10,
                  background: '#fffbeb',
                  border: '1px solid #fde68a',
                }}
              >
                <div style={{ fontWeight: 600, color: '#92400e', marginBottom: 8 }}>
                  参考答案与解析
                </div>
                {(detail.correct_option_id || detail.reference_answer) ? (
                  <div style={{ marginBottom: 6, fontSize: 13.5 }} data-testid="wrong-explain-answer">
                    参考答案：
                    <strong>
                      {detail.correct_option_id
                        ? `${detail.correct_option_id}${detail.correct_option_text ? `（${detail.correct_option_text}）` : ''}`
                        : detail.reference_answer}
                    </strong>
                  </div>
                ) : (
                  <div style={{ marginBottom: 6, fontSize: 13, color: '#64748b' }}>
                    本题暂未录入标准答案文本。
                  </div>
                )}
                {detail.explanation && (
                  <div style={{ fontSize: 13, color: '#334155', whiteSpace: 'pre-wrap' }} data-testid="wrong-explain-text">
                    解析：{detail.explanation}
                  </div>
                )}
                {hasTextbook && tb && (
                  <div style={{ marginTop: 8 }}>
                    <Button
                      size="small"
                      type="link"
                      icon={<BookOutlined />}
                      style={{ padding: 0, height: 'auto' }}
                      onClick={() => setPreviewTextbook(tb)}
                    >
                      对照课件原页：{formatTextbookSourceLabel(tb)} →
                    </Button>
                  </div>
                )}
                <Divider style={{ margin: '10px 0 8px' }} />
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {detail.note || '已登记查看答案：该题后续重做将标记为「看答案后练习」，不计入独立掌握证据；建议做同考点新题完成独立验证。'}
                </Text>
              </div>
            )}
          </Space>
        )}
      </Modal>

      <TextbookPageDrawer
        open={Boolean(previewTextbook) && Boolean(effectiveSubjectId)}
        subjectId={effectiveSubjectId}
        source={previewTextbook}
        onClose={() => setPreviewTextbook(null)}
      />
    </>
  );
};

export default WrongQuestionExplainModal;
