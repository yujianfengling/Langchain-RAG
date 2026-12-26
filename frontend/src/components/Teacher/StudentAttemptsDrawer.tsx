import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Button, Card, Col, Empty, Form, Input, InputNumber, message, Modal, Radio, Row, Space,
  Spin, Statistic, Table, Tag, Tooltip, Typography,
} from 'antd';
import { CheckCircleOutlined, CloseCircleOutlined, DiffOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  StudentAttempt, StudentAttemptsResult, describeTeacherError, listStudentAttempts,
  regradeAttempt,
} from '../../api/teacher';
import { formatTime } from './common';
import StepDiffDrawer from './fusion/StepDiffDrawer';

const { Text } = Typography;

export interface StudentAttemptsDrawerProps {
  open: boolean;
  studentId: string;
  studentName?: string;
  /** 稳定知识点 ID（新入口必传）：优先按 knowledge_point_id 精确过滤 */
  initialKpId?: string | null;
  /** 知识点名称：仅用于旧行（knowledge_point_id 为空）的“全名全等”回退与展示 */
  initialKpName?: string | null;
  /** @deprecated 旧名称筛选入口，兼容保留（已改为完整名称精确匹配，不再按子串/题干）；新代码请用 initialKpId + initialKpName */
  initialKpFilter?: string | null;
  onClose: () => void;
  /** 改判成功后通知外部刷新（学情/画像会随之变化） */
  onRegraded?: () => void;
}

/** 判分状态 → 中文说明（让教师看懂"这条结论是谁给的"） */
const GRADE_LABELS: Record<string, string> = {
  graded: '客观题自动判分',
  ai_graded: 'AI 判分（简答题）',
  self_evaluated: '学生自评',
  teacher_regraded: '教师改判',
  pending_self_eval: '待自评（无结论）',
};

const verdictTag = (v: boolean | null, label?: string) => {
  if (v === null || v === undefined) return <Tag>{label || '无结论'}</Tag>;
  return v
    ? <Tag color="success" icon={<CheckCircleOutlined />}>{label || '正确'}</Tag>
    : <Tag color="error" icon={<CloseCircleOutlined />}>{label || '错误'}</Tag>;
};

type AttemptsFailure = {
  kind: 'forbidden' | 'not_found' | 'network' | 'server' | 'mismatch' | 'invalid';
  status?: number | null;
  message: string;
};

/** 作答明细的失败说明：明确原因 + 恢复方式；不把失败当成“没有作答”。 */
function describeAttemptsFailure(e: unknown): AttemptsFailure {
  const f = describeTeacherError(e, '加载作答明细失败');
  if (f.status === 403) {
    return {
      kind: 'forbidden', status: 403,
      message: '无权查看该学生的作答明细（403）：' + (f.message || '当前账号无权访问')
        + '。请确认该学生仍在本班后点击“刷新”重试；加载成功前不会显示旧记录，也不能改判。',
    };
  }
  if (f.status === 404) {
    return {
      kind: 'not_found', status: 404,
      message: '未找到该学生的作答明细（404）：' + (f.message || '学生不存在')
        + '。请确认学生仍然有效后点击“刷新”重试。',
    };
  }
  if (f.status == null) {
    return {
      kind: 'network', status: null,
      message: '网络异常，未能加载该学生的作答明细。请检查网络后点击“刷新”重试；加载成功前不会显示旧记录，也不能改判。',
    };
  }
  return {
    kind: 'server', status: f.status,
    message: '加载作答明细失败（' + f.status + '）：' + (f.message || '服务暂时不可用')
      + '。请稍后点击“刷新”重试；若持续失败请联系管理员。',
  };
}

/**
 * 单学生作答明细 + 教师改判（2026-10-04）
 *
 * 负责人要求：教师能看某个学生的逐题明细，并能改判；**原判定、教师判定、理由和时间都要保留**。
 * 界面因此把三者分列展示，改判必须填理由（后端同样强制校验）。
 * 改判后生效判定变化，学情/错题本/掌握度/复习随之更新（后端联动）。
 */
const StudentAttemptsDrawer: React.FC<StudentAttemptsDrawerProps> = ({
  open, studentId, studentName, initialKpId, initialKpName, initialKpFilter, onClose, onRegraded,
}) => {
  // 作答明细也按 key（学生 + 时间范围）绑定快照：key 变化/加载/失败期间不显示旧行、不能改判。
  const [attemptsData, setAttemptsData] = useState<{ key: string; data: StudentAttemptsResult } | null>(null);
  const [loadState, setLoadState] = useState<
    | { key: string; status: 'loading' }
    | { key: string; status: 'ready' }
    | { key: string; status: 'error' | 'mismatch'; failure: AttemptsFailure }
    | null
  >(null);
  const [days, setDays] = useState(30);
  // 手动筛选输入框（仅按知识点 ID / 完整名称精确匹配）
  const [kpQuery, setKpQuery] = useState<string>('');
  // 入口带入的“稳定知识点筛选”：有 initialKpId 时以 ID 为准，名称仅用于旧行回退/展示
  const [activeKpId, setActiveKpId] = useState<string | null>(null);
  const [activeKpName, setActiveKpName] = useState<string | null>(null);
  const [regradeTargetState, setRegradeTargetState] = useState<{ key: string; row: StudentAttempt } | null>(null);
  const [diffTargetState, setDiffTargetState] = useState<{ key: string; row: StudentAttempt } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm();
  const submittingRef = useRef(false);
  const seqRef = useRef(0);

  const attemptsKey = studentId + '|' + days;
  const attemptsKeyRef = useRef(attemptsKey);
  attemptsKeyRef.current = attemptsKey;

  const dataForCurrent = open && attemptsData && attemptsData.key === attemptsKey ? attemptsData.data : null;
  const stateForKey = open && loadState && loadState.key === attemptsKey ? loadState : null;
  const ready = Boolean(dataForCurrent && stateForKey?.status === 'ready');
  const failure = stateForKey && (stateForKey.status === 'error' || stateForKey.status === 'mismatch')
    ? stateForKey.failure
    : null;
  const loading = Boolean(open && !ready && !failure);
  const data = ready ? dataForCurrent : null;
  // 子弹窗只对当前 key 生效；key 变化后旧 target 立即失效（即便 effect 尚未清 state）。
  const target = regradeTargetState && regradeTargetState.key === attemptsKey ? regradeTargetState.row : null;
  const diffTarget = diffTargetState && diffTargetState.key === attemptsKey ? diffTargetState.row : null;

  useEffect(() => {
    if (!open) return;
    const kpId = (initialKpId || '').trim() || null;
    // 兼容旧入口：initialKpFilter 仅当作完整知识点名称做精确匹配（不再按子串/题干）
    const kpName = (initialKpName || '').trim() || (!kpId ? (initialKpFilter || '').trim() : '') || null;
    setActiveKpId(kpId);
    setActiveKpName(kpName);
    setKpQuery(kpName || kpId || '');
  }, [open, studentId, initialKpId, initialKpName, initialKpFilter]);

  const load = useCallback(async () => {
    const key = attemptsKeyRef.current;
    const seq = ++seqRef.current;
    setAttemptsData(null);
    if (!studentId) {
      setLoadState({
        key, status: 'error',
        failure: { kind: 'invalid', message: '缺少学生信息，无法查看作答明细。请关闭后重新选择学生。' },
      });
      return;
    }
    setLoadState({ key, status: 'loading' });
    try {
      const res = await listStudentAttempts(studentId, days);
      if (seq !== seqRef.current || attemptsKeyRef.current !== key) return;
      const payload = res?.data || null;
      if (!payload) {
        setAttemptsData(null);
        setLoadState({ key, status: 'error', failure: { kind: 'server', message: '作答明细响应为空，请点击“刷新”重试。' } });
        return;
      }
      if (payload.student?.user_id !== studentId) {
        setAttemptsData(null);
        setLoadState({
          key, status: 'mismatch',
          failure: { kind: 'mismatch', message: '作答明细返回的学生与当前选择不一致，已拒绝展示并禁用改判。请点击“刷新”重试。' },
        });
        return;
      }
      setAttemptsData({ key, data: payload });
      setLoadState({ key, status: 'ready' });
    } catch (e) {
      if (seq !== seqRef.current || attemptsKeyRef.current !== key) return;
      setAttemptsData(null);
      setLoadState({ key, status: 'error', failure: describeAttemptsFailure(e) });
    }
  }, [studentId, days]);

  // key（学生/时间范围）或开关变化：作废旧响应 + 清空旧明细/旧行/子弹窗，再按当前 key 加载。
  useEffect(() => {
    seqRef.current += 1;
    setAttemptsData(null);
    setLoadState(null);
    setRegradeTargetState(null);
    setDiffTargetState(null);
    setSubmitting(false);
    submittingRef.current = false;
    if (!open) return;
    void load();
  }, [open, attemptsKey, load]);

  const openRegrade = (row: StudentAttempt) => {
    if (!ready || !dataForCurrent) return;
    if (!dataForCurrent.attempts.some((a) => a.attempt_id === row.attempt_id)) return;
    setRegradeTargetState({ key: attemptsKey, row });
    const fs = row.full_score ?? 1;
    form.setFieldsValue({
      is_correct: row.effective_is_correct === null ? true : !row.effective_is_correct,
      score: row.score != null ? row.score : (row.effective_is_correct ? fs : 0),
      reason: '',
    });
  };

  const submitRegrade = async () => {
    if (submittingRef.current) return;
    const activeRow = target;
    if (!activeRow) return;
    // 提交前再次校验：当前仍加载着同一学生/时间范围，且待改判的作答仍属于当前列表。
    if (!ready || !dataForCurrent || !dataForCurrent.attempts.some((a) => a.attempt_id === activeRow.attempt_id)) {
      message.warning('当前学生或作答对象已变化，已取消本次改判（未发送请求）。请重新打开该学生的作答明细。');
      setRegradeTargetState(null);
      return;
    }
    const submittedKey = attemptsKey;
    const submittedStudentName = studentName || studentId;
    try {
      const values = await form.validateFields();
      if (attemptsKeyRef.current !== submittedKey) {
        message.warning('学生已切换，已取消本次改判（未发送请求）。');
        setRegradeTargetState(null);
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      const res = await regradeAttempt(
        activeRow.attempt_id,
        values.is_correct,
        values.reason,
        values.score !== undefined && values.score !== null ? Number(values.score) : undefined,
      );
      if (attemptsKeyRef.current !== submittedKey) {
        // 提交期间切换了学生：写入属于原学生，但不刷新当前新对象。
        message.success('原学生「' + submittedStudentName + '」的改判已提交；当前已切换学生，未刷新当前页面数据。');
        return;
      }
      const returnedAttemptId = (res?.data as any)?.attempt?.attempt_id;
      if (returnedAttemptId && returnedAttemptId !== activeRow.attempt_id) {
        throw new Error('改判响应对象与当前作答不一致，已停止刷新；请核对后重试。');
      }
      const linkage = (res?.data as any)?.linkage || {};
      message.success(
        '改判成功（' + (values.is_correct ? '正确' : '错误') + '）'
        + (linkage?.mastery?.rebuilt ? '；掌握度已重算' : '')
        + (linkage?.review?.action === 'completed' ? '；已关闭待复习'
          : linkage?.review?.action === 'ensured' ? '；已安排复习' : ''),
      );
      setRegradeTargetState(null);
      await load();
      onRegraded?.();
    } catch (e) {
      if ((e as any)?.errorFields) return;      // 表单校验失败
      if (attemptsKeyRef.current !== submittedKey) return;
      message.error(describeTeacherError(e, '改判失败').message);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };


  const columns = [
    { title: '时间', dataIndex: 'created_at', width: 150, render: (t: string) => formatTime(t) },
    {
      title: '题目 / 知识点',
      render: (_: unknown, r: StudentAttempt) => (
        <div>
          <div style={{ maxWidth: 320 }}>{r.stem || r.question_id}</div>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {r.knowledge_point_name || '（无知识点）'}
            {r.attempt_kind === 'review' ? ' · 复习重做' : ''}
            {r.used_hint ? ' · 用过提示' : ''}
            {r.revealed_answer ? ' · 看过答案' : ''}
          </Text>
        </div>
      ),
    },
    {
      title: '学生答案', dataIndex: 'user_answer', width: 110,
      render: (v: string, r: StudentAttempt) => (
        <Tooltip title={r.user_answer_text || undefined}>{v || '—'}</Tooltip>
      ),
    },
    {
      title: '原判定', width: 130,
      render: (_: unknown, r: StudentAttempt) => (
        r.original
          ? <Space direction="vertical" size={0}>
              {verdictTag(r.original.is_correct)}
              <Text type="secondary" style={{ fontSize: 11 }}>
                {GRADE_LABELS[r.original.grade_status || ''] || r.original.grade_status}
              </Text>
            </Space>
          : <Text type="secondary">未改判</Text>
      ),
    },
    {
      title: '教师判定', width: 180,
      render: (_: unknown, r: StudentAttempt) => (
        r.teacher
          ? <Space direction="vertical" size={0}>
              {verdictTag(r.teacher.is_correct, r.teacher.is_correct ? '教师判正确' : '教师判错误')}
              <Text type="secondary" style={{ fontSize: 11 }} ellipsis={{ tooltip: r.teacher.reason || '' }}>
                理由：{r.teacher.reason || '—'}
              </Text>
              <Text type="secondary" style={{ fontSize: 11 }}>{formatTime(r.teacher.graded_at)}</Text>
            </Space>
          : <Text type="secondary">—</Text>
      ),
    },
    {
      title: '生效判定（用于学情）', width: 140,
      render: (_: unknown, r: StudentAttempt) => (
        <Space direction="vertical" size={0}>
          {verdictTag(r.effective_is_correct)}
          <Text type="secondary" style={{ fontSize: 11 }}>
            {GRADE_LABELS[r.effective_grade_status] || r.effective_grade_status}
          </Text>
        </Space>
      ),
    },
    {
      title: '得分 / 满分', width: 110,
      render: (_: unknown, r: StudentAttempt) => (
        <Space direction="vertical" size={0}>
          <Text strong={r.score != null}>
            {r.score == null ? '待评分' : `${r.score} / ${r.full_score ?? 1}`}
          </Text>
          {r.scoring_detail?.length ? (
            <Tooltip
              title={r.scoring_detail.map((sp) => `${sp.label}: ${sp.earned_score}/${sp.full_score}`).join('；')}
            >
              <Tag color="geekblue" style={{ margin: 0, fontSize: 11 }}>{r.scoring_detail.length} 个评分点</Tag>
            </Tooltip>
          ) : null}
        </Space>
      ),
    },
    {
      title: '操作', width: 140,
      render: (_: unknown, r: StudentAttempt) => (
        <Space size={0}>
          <Button size="small" type="link" icon={<DiffOutlined />} data-testid="attempt-diff-btn" data-attempt-id={r.attempt_id} onClick={() => setDiffTargetState({ key: attemptsKey, row: r })}>
            步骤 diff
          </Button>
          <Button size="small" type="link" data-testid="attempt-regrade-btn" data-attempt-id={r.attempt_id} onClick={() => openRegrade(r)}>改判</Button>
        </Space>
      ),
    },
  ];

  const clearFilter = () => {
    setKpQuery('');
    setActiveKpId(null);
    setActiveKpName(null);
  };

  const hasStableFilter = Boolean(activeKpId || activeKpName);
  const manualQuery = kpQuery.trim();

  // 稳定 ID 过滤（唯一可信口径）：
  // 1) 行有 knowledge_point_id → 必须与 kpId 严格相等；名称相同但 ID 不同不匹配；
  // 2) 旧行 knowledge_point_id 为空 → 仅当知识点名称“整串完全相等”才回退；
  // 3) 绝不按题干、绝不按子串/模糊包含。
  const matchesStableKp = (a: StudentAttempt, kpId: string | null, kpName: string | null): boolean => {
    const rowId = (a.knowledge_point_id || '').trim();
    if (rowId) return Boolean(kpId) && rowId === kpId;
    if (!kpName) return false;
    return (a.knowledge_point_name || '').trim() === kpName;
  };

  // 手动输入同样安全：只接受知识点 ID 或完整知识点名称的精确匹配（不再搜索题干/子串）。
  const matchesManualQuery = (a: StudentAttempt, q: string): boolean => {
    const rowId = (a.knowledge_point_id || '').trim();
    if (rowId && rowId === q) return true;
    return (a.knowledge_point_name || '').trim() === q;
  };

  const allAttempts = data?.attempts || [];
  const filteredAttempts = hasStableFilter
    ? allAttempts.filter((a) => matchesStableKp(a, activeKpId, activeKpName))
    : (manualQuery ? allAttempts.filter((a) => matchesManualQuery(a, manualQuery)) : allAttempts);
  const filterLabel = hasStableFilter ? (activeKpName || activeKpId || '') : manualQuery;

  return (
    <>
      <Modal
        open={open}
        onCancel={onClose}
        footer={null}
        width={1180}
        title={`作答明细：${studentName || studentId}`}
        destroyOnHidden
      >
        <div
          data-testid="student-attempts-drawer"
          data-student-id={studentId}
          data-attempts-key={attemptsKey}
        >
        <div data-testid="attempts-student-name" style={{ marginBottom: 6 }}>
          <Text strong>学生：{studentName || studentId}</Text>
          {studentName && <Text type="secondary" style={{ fontSize: 11.5, marginLeft: 6 }}>（{studentId}）</Text>}
        </div>
        <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 8 }} wrap>
          <Space wrap size={6}>
            <Radio.Group
              size="small"
              value={days}
              onChange={(e) => setDays(e.target.value)}
              options={[{ label: '近 7 天', value: 7 }, { label: '近 30 天', value: 30 },
                        { label: '近 90 天', value: 90 }]}
              optionType="button"
            />
            <Input
              size="small"
              allowClear
              style={{ width: 280 }}
              data-testid="attempts-kp-filter-input"
              placeholder="知识点 ID 或完整名称（精确匹配）"
              value={kpQuery}
              onChange={(e) => {
                setKpQuery(e.target.value);
                // 用户一旦手动修改，就改用输入框的精确匹配口径
                setActiveKpId(null);
                setActiveKpName(null);
              }}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>
              仅按知识点 ID / 完整名称精确筛选，不匹配题干或子串
            </Text>
            {hasStableFilter && (
              <Tag
                color="blue"
                closable
                onClose={(e) => { e.preventDefault(); clearFilter(); }}
                style={{ marginInlineEnd: 0 }}
                data-testid="attempts-kp-filter-tag"
              >
                {activeKpName ? `知识点：${activeKpName}` : `知识点 ID：${activeKpId}`}
                {activeKpName && activeKpId ? `（ID：${activeKpId}）` : ''}
                {activeKpName && !activeKpId ? '（旧记录仅按名称全等回退）' : ''}
              </Tag>
            )}
            {data && (hasStableFilter || manualQuery) && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                筛选后 {filteredAttempts.length} / {allAttempts.length} 条
              </Text>
            )}
          </Space>
          <Button size="small" icon={<ReloadOutlined />} data-testid="attempts-refresh" onClick={load} loading={loading} disabled={loading}>刷新</Button>
        </Space>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
          改判后：学情、错题本、掌握度、复习任务会同步更新；原判定仍保留。
          手动筛选只接受知识点 ID 或完整知识点名称的精确匹配（不按题干、不按子串）。
        </Text>

        {failure && (
          <div data-testid="attempts-error" data-error-kind={failure.kind} data-student-id={studentId}>
            <Alert
              type={failure.kind === 'mismatch' ? 'warning' : 'error'}
              showIcon
              message="作答明细加载失败（当前学生）"
              description={failure.message}
              action={<Button size="small" data-testid="attempts-retry" onClick={() => { void load(); }}>重试</Button>}
            />
          </div>
        )}
        {loading && (
          <div data-testid="attempts-loading" data-student-id={studentId} style={{ padding: '12px 4px' }}>
            <Space size={8} align="center">
              <Spin size="small" />
              <Text type="secondary">正在加载 {studentName || studentId} 的作答明细…</Text>
            </Space>
          </div>
        )}

        {data && (
          <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
            <Col xs={12} md={4}><Card size="small"><Statistic title="作答" value={data.summary.attempt_count} /></Card></Col>
            <Col xs={12} md={4}><Card size="small"><Statistic title="正确" value={data.summary.correct_count} valueStyle={{ color: '#059669' }} /></Card></Col>
            <Col xs={12} md={4}><Card size="small"><Statistic title="错误" value={data.summary.wrong_count} valueStyle={{ color: '#dc2626' }} /></Card></Col>
            <Col xs={12} md={4}><Card size="small"><Statistic title="未判分" value={data.summary.ungraded_count} /></Card></Col>
            <Col xs={12} md={4}><Card size="small"><Statistic title="已改判" value={data.summary.regraded_count} /></Card></Col>
            <Col xs={12} md={4}>
              <Card size="small">
                <Statistic title="数据范围" value={data.summary.range_days} suffix="天" />
              </Card>
            </Col>
          </Row>
        )}

        {data && data.attempts.length === 0 && (
          <Empty description="该学生在所选时间范围内没有作答记录" />
        )}
        {data && allAttempts.length > 0 && (
          filteredAttempts.length === 0 ? (
            <Empty
              description={hasStableFilter
                ? (activeKpId
                  ? `没有匹配「${filterLabel}」的作答记录（按稳定知识点 ID 精确筛选${activeKpName ? '；ID 为空的旧记录仅名称全等时回退' : ''}，不匹配题干/子串）`
                  : `没有匹配「${filterLabel}」的作答记录（该知识点缺少稳定 ID，仅回退匹配 ID 为空且名称完全相等的旧记录）`)
                : `没有匹配「${manualQuery}」的作答记录（仅按知识点 ID 或完整名称精确匹配，不匹配题干/子串）`}
            >
              <Button size="small" onClick={clearFilter}>清除筛选</Button>
            </Empty>
          ) : (
            <div data-testid="attempts-table" data-student-id={studentId} data-attempts-key={attemptsKey}>
              <Table
                rowKey="attempt_id"
                dataSource={filteredAttempts}
                columns={columns as any}
                size="small"
                pagination={{ pageSize: 10, showSizeChanger: false }}
                scroll={{ x: 1080 }}
                className="app-table-scroll"
                onRow={(r: StudentAttempt) => ({
                  'data-testid': 'attempt-row',
                  'data-attempt-id': r.attempt_id,
                  'data-kp-id': r.knowledge_point_id || '',
                  'data-kp-name': r.knowledge_point_name || '',
                  'data-student-id': studentId,
                } as React.HTMLAttributes<HTMLElement>)}
              />
            </div>
          )
        )}
        {data?.sources?.length ? (
          <Text type="secondary" style={{ fontSize: 12 }}>
            数据来源：{data.sources.join('；').replace(/quiz_attempts/g, '学生作答与判分记录').replace(/live_pretest_records/g, '现场补测记录')}
          </Text>
        ) : null}
        </div>
      </Modal>

      <Modal
        open={!!target}
        title="教师改判"
        onCancel={() => setRegradeTargetState(null)}
        onOk={submitRegrade}
        okText="确认改判"
        cancelText="取消"
        confirmLoading={submitting}
        destroyOnHidden
      >
        <div data-testid="attempt-regrade-modal" data-student-id={studentId} data-attempt-id={target?.attempt_id || ''}>
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="改判会立即影响学情统计、错题本与掌握度；原判定与理由会一并保留，便于追溯。"
        />
        <div style={{ marginBottom: 12 }}>
          <Text strong>题目：</Text>
          <Text>{target?.stem || target?.question_id}</Text>
        </div>
        <div style={{ marginBottom: 12 }}>
          <Space size={16}>
            <span><Text strong>学生答案：</Text>{target?.user_answer || '—'}</span>
            <span><Text strong>当前判定：</Text>{verdictTag(target?.effective_is_correct ?? null)}</span>
          </Space>
        </div>
        {target?.ai_feedback ? (
          <div style={{ marginBottom: 12 }}>
            <Text strong>AI 说明：</Text><Text type="secondary">{target.ai_feedback}</Text>
          </div>
        ) : null}
        <Form form={form} layout="vertical">
          <Form.Item name="is_correct" label="教师判定" rules={[{ required: true, message: '请选择判定' }]}>
            <Radio.Group>
              <Radio.Button value={true}>判为正确</Radio.Button>
              <Radio.Button value={false}>判为错误</Radio.Button>
            </Radio.Group>
          </Form.Item>
          <Form.Item
            name="score"
            label={`得分（0 ~ ${target?.full_score ?? 1}，支持部分得分，留空按对错赋分）`}
          >
            <InputNumber min={0} max={target?.full_score ?? 1} step={0.5} style={{ width: 160 }} />
          </Form.Item>
          <Form.Item
            name="reason"
            label="改判理由（必填，会随记录保留）"
            rules={[{ required: true, message: '请填写改判理由' }, { max: 500, message: '最多 500 字' }]}
          >
            <Input.TextArea rows={3} placeholder="例如：学生口头复述完全正确，AI 误判；或答案缺少关键条件，应为错误" />
          </Form.Item>
        </Form>
        </div>
      </Modal>

      <StepDiffDrawer
        open={!!diffTarget}
        attempt={diffTarget}
        onClose={() => setDiffTargetState(null)}
      />
    </>
  );
};

export default StudentAttemptsDrawer;
