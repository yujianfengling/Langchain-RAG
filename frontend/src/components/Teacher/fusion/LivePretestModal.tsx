import React, { useEffect, useRef, useState } from 'react';
import { Alert, Button, Form, Input, Modal, Radio, Space, Tag, Typography, message } from 'antd';
import { describeTeacherError, recordLivePretest } from '../../../api/teacher';
import { judgePretestExpressions, type PretestJudgeKind, type PretestJudgeResult } from './expr';
import PracticeHints from './PracticeHints';

const { Text } = Typography;

/** 已通过父级身份校验的当前学生对象；姓名与 student_id 必须从同一个对象取，不得分开拼。 */
export interface LivePretestIdentity {
  /** 班级 + 学生 + 作业 + 时间范围的快照 key（与 StudentProfileDrawer 当前就绪快照一致） */
  key: string;
  classId: string;
  studentId: string;
  studentName: string;
  assignmentId?: string | null;
  days?: number;
}

/** 补测目标：必须声明它属于哪个 identity；父级只传与当前就绪快照匹配的 target。 */
export interface LivePretestTarget {
  identityKey: string;
  kpId?: string | null;
  kpName?: string | null;
  questionId?: string | null;
}

export interface LivePretestModalProps {
  open: boolean;
  identity: LivePretestIdentity | null;
  target: LivePretestTarget | null;
  questionStem?: string | null;
  expectedMid?: string | null;
  expectedFinal?: string | null;
  hints?: string[] | null;
  originalQuestionId?: string | null;
  originalAttemptId?: string | null;
  /** 提交前向父级再次确认：当前就绪快照仍是这个 key（须返回 true 才允许 POST）。 */
  validateIdentity?: (identityKey: string) => boolean;
  onClose: () => void;
  /** 成功且响应归属校验通过后回调；传入本次提交的 identity key，父级据此决定是否刷新当前对象。 */
  onSaved?: (identityKey: string) => void;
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
  open, identity, target, questionStem,
  expectedMid, expectedFinal, hints, originalQuestionId, originalAttemptId,
  validateIdentity, onClose, onSaved,
}) => {
  // 只从同一个 identity/target 取值（姓名与 student_id/class_id/assignment_id 同源）
  const knowledgePointId = target?.kpId || null;
  const knowledgePointName = target?.kpName || null;
  const questionId = target?.questionId || null;
  const identityKey = identity?.key || '';
  const targetKey = target?.identityKey || '';
  const [form] = Form.useForm<{
    intermediate: string;
    combined?: string;
    final: string;
    manualKind?: PretestJudgeKind;
    note?: string;
  }>();
  const [preview, setPreview] = useState<PretestJudgeResult | null>(null);
  const [saving, setSaving] = useState(false);
  /** 防双击：state 更新前的同 tick 重复点击也只会提交一次 */
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const canAutoJudge = !!(expectedMid && expectedFinal);
  const kpLabel = (knowledgePointName || '').trim() || (knowledgePointId || '').trim();

  // 每次打开（或切换学生/补测目标）都回到干净状态：避免上一次的预览/报错/输入串到当前 KP/先修知识点。
  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setSaveError(null);
    form.resetFields();
  }, [open, identityKey, targetKey, knowledgePointId, knowledgePointName, questionId, form]);

  const handleCheck = () => {
    setSaveError(null);
    const vals = form.getFieldsValue();
    if (!canAutoJudge) {
      setPreview({
        kind: vals.manualKind || 'manual',
        diffs: [],
        autoSupported: false,
        hint: '该题未配置线性整式参考步骤，已采用教师人工观察口径（不编造自动判分）。',
        followUp: vals.note?.trim() || '记录已标注为教师现场观察结论。',
        supports: `教师现场观察：${kpLabel || '未关联知识点'}`,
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
    if (savingRef.current) return;
    // 提交前再次校验对象：identity 与 target 必须是同一个 key，且父级的当前就绪快照仍是它；
    // 任何一项不满足都绝不发送 POST（加载/失败/切换/身份不匹配期间禁止关联写入）。
    if (!identity || !target || target.identityKey !== identity.key
      || (validateIdentity && !validateIdentity(identity.key))) {
      const msg = '当前学生档案已切换或重新加载，已取消本次补测提交（未发送请求）。请回到当前学生档案重新发起补测。';
      setSaveError(msg);
      message.error(msg);
      return;
    }
    const submittedIdentity = identity;
    const submittedTarget = target;
    const submittedKpId = submittedTarget.kpId || null;
    const submittedKpName = submittedTarget.kpName || null;
    const vals = form.getFieldsValue();
    const result: PretestJudgeResult = preview || (canAutoJudge
      ? judgePretestExpressions(
          vals.intermediate || '',
          vals.final || '',
          expectedMid || '',
          expectedFinal || '',
          vals.combined || '',
          submittedTarget.questionId || '本题',
        )
      : {
          kind: vals.manualKind || 'manual',
          diffs: [],
          autoSupported: false,
          hint: vals.note?.trim() || '教师现场观察记录',
          followUp: vals.note?.trim() || '按观察结论跟进补练',
          supports: `教师现场观察：${kpLabel || '未关联知识点'}`,
        });

    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await recordLivePretest(submittedIdentity.classId, {
        student_id: submittedIdentity.studentId,
        judge_kind: result.kind,
        assignment_id: submittedIdentity.assignmentId || undefined,
        knowledge_point_id: (submittedKpId || '').trim() || null,
        knowledge_point_name: (submittedKpName || '').trim() || null,
        question_id: submittedTarget.questionId || null,
        original_question_id: originalQuestionId || submittedTarget.questionId || null,
        original_attempt_id: originalAttemptId || null,
        intermediate_expr: vals.intermediate || '',
        combined_expr: vals.combined || '',
        final_expr: vals.final || '',
        diffs: result.diffs,
        supports: result.supports,
        follow_up: result.followUp,
      });
      if (res && res.success === false) {
        throw new Error(res.message || '保存现场补测记录失败');
      }
      const saved = res?.data;
      if (!saved) {
        throw new Error('保存响应缺少补测记录，无法确认是否写入；请刷新档案后核对，勿重复提交。');
      }
      // 响应归属校验：返回记录必须是刚才这个 identity 的学生与班级（防串写/防错位误报成功）。
      if (saved.student_id !== submittedIdentity.studentId) {
        throw new Error('保存结果的学生与当前对象不一致，已停止刷新；请立即核对该学生的补测记录。');
      }
      if (saved.class_id && saved.class_id !== submittedIdentity.classId) {
        throw new Error('保存结果的班级与当前对象不一致，已停止刷新；请立即核对补测记录。');
      }
      // 成功文案只陈述已发生的事实：写入练习记录（累计），不改写正式成绩；并带上是哪一位学生。
      const savedName = (saved.knowledge_point_name || submittedKpName || '').trim();
      const savedId = (saved.knowledge_point_id || submittedKpId || '').trim();
      message.success(
        '现场补测记录已保存（' + submittedIdentity.studentName + ' · '
        + (savedName ? savedName + ' · ' : (savedId ? '已关联知识点 · ' : '全局补测 · '))
        + '累计计入练习记录，不改写正式成绩）',
      );
      setPreview(null);
      form.resetFields();
      // 若保存期间已切换学生/重新加载：不刷新当前新对象（handler 内部还会再校验 identityKey）。
      if (validateIdentity ? validateIdentity(submittedIdentity.key) : true) {
        onSaved?.(submittedIdentity.key);
      }
      onClose();
    } catch (e) {
      const errText = describeTeacherError(e, '保存现场补测记录失败').message;
      setSaveError(errText);
      message.error(errText);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  // 身份/目标不匹配（或已关闭）：不渲染任何补测弹窗内容，更不存在可提交入口。
  if (!open || !identity || !target || target.identityKey !== identity.key) return null;

  return (
    <Modal
      open={open}
      title={`现场补测 · ${identity.studentName || identity.studentId}`}
      onCancel={() => { if (savingRef.current) return; setPreview(null); setSaveError(null); onClose(); }}
      maskClosable={!saving}
      closable={!saving}
      keyboard={!saving}
      footer={[
        <Button key="check" data-testid="live-pretest-check" onClick={handleCheck} disabled={saving}>
          {canAutoJudge ? '先预览核验结果' : '预览观察记录'}
        </Button>,
        <Button key="cancel" data-testid="live-pretest-cancel" disabled={saving} onClick={() => { if (savingRef.current) return; setPreview(null); setSaveError(null); onClose(); }}>取消</Button>,
        <Button key="save" data-testid="live-pretest-save" type="primary" loading={saving} disabled={saving} onClick={() => void handleSave()}>
          保存补测记录
        </Button>,
      ]}
      width={600}
      zIndex={1150}
      destroyOnHidden
    >
      <div
        data-testid="live-pretest-modal"
        data-student-id={identity.studentId}
        data-student-name={identity.studentName}
        data-identity-key={identity.key}
        data-class-id={identity.classId}
        data-assignment-id={identity.assignmentId || ''}
        data-kp-id={knowledgePointId || ''}
      >
      <div data-testid="live-pretest-student" style={{ marginBottom: 8 }}>
        <Text strong>本次补测学生：</Text>
        <Tag color="purple">{identity.studentName}</Tag>
        {identity.studentId && (
          <Text type="secondary" style={{ fontSize: 11.5 }}>（{identity.studentId}）</Text>
        )}
      </div>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="现场补测记录与正式成绩严格分离"
        description="保存后仅进入该学生档案的「练习记录」区与讲评方案重算依据，绝不改写正式成绩。"
      />

      <div style={{ marginBottom: 10 }} data-testid="live-pretest-target">
        <Text strong>本次补测知识点：</Text>
        {kpLabel ? (
          <Tag color="blue">{kpLabel}</Tag>
        ) : (
          <Tag>未关联知识点（全局补测）</Tag>
        )}
        {knowledgePointId && kpLabel !== knowledgePointId && (
          <Text type="secondary" style={{ fontSize: 12, marginLeft: 6 }}>ID：{knowledgePointId}</Text>
        )}
        {knowledgePointId && !knowledgePointName && (
          <Text type="secondary" style={{ fontSize: 12, marginLeft: 6 }}>（仅传了知识点 ID）</Text>
        )}
      </div>
      {!kpLabel && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="未关联具体知识点（全局补测）"
          description="本次记录只进入练习记录（累计），不会计入任何知识点的补测汇总，也不会改写正式成绩。"
        />
      )}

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
            <div data-testid="live-pretest-judge">
              <Radio.Group options={JUDGE_KIND_OPTIONS} optionType="button" buttonStyle="solid" size="small" />
            </div>
          </Form.Item>
        )}
        <Form.Item name="intermediate" label="中间变形步骤（可选）">
          <Input data-testid="live-pretest-intermediate" placeholder={canAutoJudge ? '例如：2a-3b+2a-4b' : '记录学生关键推导步骤'} />
        </Form.Item>
        {canAutoJudge && (
          <Form.Item name="combined" label="合并后过程末行（可选）">
            <Input data-testid="live-pretest-combined" placeholder="例如：4a-7b" />
          </Form.Item>
        )}
        <Form.Item name="final" label="学生最终填答（可选）">
          <Input data-testid="live-pretest-final" placeholder="例如：4a-7b 或简述结论" />
        </Form.Item>
        <Form.Item name="note" label="教师观察备注（可选）">
          <Input.TextArea data-testid="live-pretest-note" rows={2} placeholder="记录追问要点或下一步安排" maxLength={300} />
        </Form.Item>
      </Form>

      {saveError && (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 12 }}
          message="现场补测保存失败（未写入，可修改后重试）"
          description={saveError}
        />
      )}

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
      </div>
    </Modal>
  );
};

export default LivePretestModal;
