import React, { useState } from 'react';
import { Alert, Button, Form, Input, Modal, Radio, Space, Tag, Typography, message } from 'antd';
import { describeTeacherError, recordLivePretest } from '../../../api/teacher';
import { judgePretestExpressions, type PretestJudgeKind, type PretestJudgeResult } from './expr';
import PracticeHints from './PracticeHints';

const { Text } = Typography;

export interface LivePretestModalProps {
  open: boolean;
  classId: string;
  studentId: string;
  studentName?: string;
  assignmentId?: string;
  knowledgePointId?: string | null;
  knowledgePointName?: string | null;
  questionId?: string | null;
  questionStem?: string | null;
  expectedMid?: string | null;
  expectedFinal?: string | null;
  hints?: string[] | null;
  originalQuestionId?: string | null;
  originalAttemptId?: string | null;
  onClose: () => void;
  onSaved?: () => void;
}

const JUDGE_KIND_OPTIONS: { value: PretestJudgeKind; label: string }[] = [
  { value: 'correct', label: '观察通过' },
  { value: 'mid_wrong', label: '中间步骤/去括号有误' },
  { value: 'combine_wrong', label: '合并同类项有误' },
  { value: 'final_wrong', label: '最终结果有误' },
  { value: 'transcription_wrong', label: '抄录/誊写偏差' },
  { value: 'manual', label: '待人工核对' },
];

/**
 * 现场补测弹窗（课后 5 分钟观察记录）
 * - 对线性整式提供自动规范等价判定，其余题型诚实转「待人工核对」；
 * - 保存至后端 live_pretest_records 表，**不写回正式成绩表 quiz_attempts**。
 */
const LivePretestModal: React.FC<LivePretestModalProps> = ({
  open, classId, studentId, studentName, assignmentId,
  knowledgePointId, knowledgePointName, questionId, questionStem,
  expectedMid, expectedFinal, hints, originalQuestionId, originalAttemptId,
  onClose, onSaved,
}) => {
  const [form] = Form.useForm<{
    intermediate: string;
    combined?: string;
    final: string;
    manualKind?: PretestJudgeKind;
    note?: string;
  }>();
  const [preview, setPreview] = useState<PretestJudgeResult | null>(null);
  const [saving, setSaving] = useState(false);

  const canAutoJudge = !!(expectedMid && expectedFinal);

  const handleCheck = () => {
    const vals = form.getFieldsValue();
    if (!canAutoJudge) {
      setPreview({
        kind: vals.manualKind || 'manual',
        diffs: [],
        autoSupported: false,
        hint: '该题未配置线性整式参考步骤，已采用教师人工观察口径（不编造自动判分）。',
        followUp: vals.note?.trim() || '记录已标注为教师现场观察结论。',
        supports: `教师现场观察：${knowledgePointName || questionId || '当前考点'}`,
      });
      return;
    }
    const judged = judgePretestExpressions(
      vals.intermediate || '',
      vals.final || '',
      expectedMid || '',
      expectedFinal || '',
      vals.combined || '',
      questionId || '本题',
    );
    setPreview(judged);
  };

  const handleSave = async () => {
    const vals = form.getFieldsValue();
    const result: PretestJudgeResult = preview || (canAutoJudge
      ? judgePretestExpressions(
          vals.intermediate || '',
          vals.final || '',
          expectedMid || '',
          expectedFinal || '',
          vals.combined || '',
          questionId || '本题',
        )
      : {
          kind: vals.manualKind || 'manual',
          diffs: [],
          autoSupported: false,
          hint: vals.note?.trim() || '教师现场观察记录',
          followUp: vals.note?.trim() || '按观察结论跟进补练',
          supports: `教师现场观察：${knowledgePointName || '考点'}`,
        });

    setSaving(true);
    try {
      await recordLivePretest(classId, {
        student_id: studentId,
        judge_kind: result.kind,
        assignment_id: assignmentId,
        knowledge_point_id: knowledgePointId || null,
        knowledge_point_name: knowledgePointName || null,
        question_id: questionId || null,
        original_question_id: originalQuestionId || questionId || null,
        original_attempt_id: originalAttemptId || null,
        intermediate_expr: vals.intermediate || '',
        combined_expr: vals.combined || '',
        final_expr: vals.final || '',
        diffs: result.diffs,
        supports: result.supports,
        follow_up: result.followUp,
      });
      message.success('现场补测记录已保存（独立于正式成绩，已可供讲评方案重算参考）');
      setPreview(null);
      form.resetFields();
      onSaved?.();
      onClose();
    } catch (e) {
      message.error(describeTeacherError(e, '保存现场补测记录失败').message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={`现场补测 · ${studentName || studentId}`}
      onCancel={() => { setPreview(null); onClose(); }}
      footer={[
        <Button key="check" onClick={handleCheck}>
          {canAutoJudge ? '先预览核验结果' : '预览观察记录'}
        </Button>,
        <Button key="cancel" onClick={() => { setPreview(null); onClose(); }}>取消</Button>,
        <Button key="save" type="primary" loading={saving} onClick={() => void handleSave()}>
          保存补测记录
        </Button>,
      ]}
      width={600}
      zIndex={1150}
      destroyOnHidden
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="现场补测记录与正式成绩严格分离"
        description="保存后仅进入学生档案「练习记录」区及讲评方案重算依据，绝不改写 quiz_attempts 中的正式得分。"
      />

      {questionStem && (
        <div style={{ marginBottom: 10 }}>
          <Text strong>补测题目：</Text>
          <Text>{questionStem}</Text>
          {knowledgePointName && <Tag color="blue" style={{ marginLeft: 8 }}>{knowledgePointName}</Tag>}
        </div>
      )}

      {hints && hints.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <PracticeHints hints={hints} />
        </div>
      )}

      <Form form={form} layout="vertical" initialValues={{ manualKind: 'manual' }}>
        {!canAutoJudge && (
          <Form.Item name="manualKind" label="观察结论（非线性整式题型，人工判定）">
            <Radio.Group options={JUDGE_KIND_OPTIONS} optionType="button" buttonStyle="solid" size="small" />
          </Form.Item>
        )}
        <Form.Item name="intermediate" label="中间变形步骤（可选）">
          <Input placeholder={canAutoJudge ? '例如：2a-3b+2a-4b' : '记录学生关键推导步骤'} />
        </Form.Item>
        {canAutoJudge && (
          <Form.Item name="combined" label="合并后过程末行（可选）">
            <Input placeholder="例如：4a-7b" />
          </Form.Item>
        )}
        <Form.Item name="final" label="学生最终填答（可选）">
          <Input placeholder="例如：4a-7b 或简述结论" />
        </Form.Item>
        <Form.Item name="note" label="教师观察备注（可选）">
          <Input.TextArea rows={2} placeholder="记录追问要点或下一步安排" maxLength={300} />
        </Form.Item>
      </Form>

      {preview && (
        <Alert
          type={preview.kind === 'correct' ? 'success' : preview.kind === 'manual' ? 'warning' : 'error'}
          showIcon
          message={
            <Space size={6}>
              <span>核验结果：{JUDGE_KIND_OPTIONS.find((o) => o.value === preview.kind)?.label || preview.kind}</span>
              {!preview.autoSupported && <Tag color="orange">人工口径</Tag>}
            </Space>
          }
          description={
            <div>
              <div>{preview.hint}</div>
              <div style={{ marginTop: 4, fontSize: 12, color: '#475569' }}>后续：{preview.followUp}</div>
            </div>
          }
        />
      )}
    </Modal>
  );
};

export default LivePretestModal;
