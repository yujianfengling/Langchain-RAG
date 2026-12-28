import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Button, Card, Empty, Form, Input, InputNumber, Modal, Popconfirm, Radio, Select,
  Space, Table, Tag, Tooltip, Typography, message,
} from 'antd';
import {
  BookOutlined, DeleteOutlined, EditOutlined, LockOutlined, MinusCircleOutlined,
  PlusOutlined, ReloadOutlined,
} from '@ant-design/icons';
import {
  createCourseQuestion,
  deleteCourseQuestion,
  describeTeacherError,
  getTeacherQuestionDetail,
  isForbiddenError,
  listCoursePageIndexPages,
  listCourseQuestions,
  updateCourseQuestion,
  type PageIndexDocOption,
  type QuestionBankListItem,
  type QuestionTeacherDetail,
  type QuestionWritePayload,
  type ScoringPointDef,
} from '../../api/teacher';
import {
  ErrorAlert, LoadingBlock, PermissionAlert, questionTypeColor, questionTypeLabel,
} from './common';
import TextbookPageDrawer, {
  formatTextbookSourceLabel,
  hasTextbookSource,
  type TextbookSourceMeta,
} from '../TextbookPageDrawer';
import './fusion/teacherFusion.css';

const { Text, Title } = Typography;
const { TextArea } = Input;

export interface QuestionBankPanelProps {
  courseId: string;
  courseTitle?: string;
  subjectId?: string;
  initialSearch?: string;
  initialType?: string;
  initialPage?: number;
  onFilterChange?: (filters: { qSearch?: string; qType?: string; qPage?: number }) => void;
}

interface QbFormValues {
  knowledge_point: string;
  type: 'single_choice' | 'judgement' | 'short_answer';
  question: string;
  options: string[];
  answer: string;
  explanation: string;
  full_score: number;
  scoring_points: { id?: string; label?: string; full_score?: number }[];
  reference_steps: string[];
  hints: string[];
  tb_doc_id?: string;
  tb_page?: number;
  tb_printed_page?: string;
}

const DEFAULT_OPTIONS = ['', '', '', ''];
const PAGE_SIZE = 10;
const EPS = 1e-4;

/**
 * 课程结构化题库管理面板（沿用 .tf- 作用域样式与 AntD 风格，学生端零污染）
 * - 支持搜索/题型筛选/分页（同步 URL 参数）
 * - 列表不含标准答案；编辑弹窗拉取教师授权详情并展示引用/作答锁定状态
 * - 评分点动态增删 + 实时分值合计校验（必须等于 full_score，id 唯一非空）
 * - 教材出处直接读取 course page_index 真实页码，无任何硬编码
 */
const QuestionBankPanel: React.FC<QuestionBankPanelProps> = ({
  courseId, courseTitle, subjectId: propSubjectId, initialSearch = '', initialType, initialPage = 1, onFilterChange,
}) => {
  const [searchInput, setSearchInput] = useState(initialSearch);
  const [search, setSearch] = useState(initialSearch);
  const [qtype, setQtype] = useState<string | undefined>(initialType);
  const [page, setPage] = useState(Math.max(1, initialPage));

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState<string | null>(null);
  const [items, setItems] = useState<QuestionBankListItem[]>([]);
  const [total, setTotal] = useState(0);
  const [fetchedSubjectId, setFetchedSubjectId] = useState('');
  const [previewTextbook, setPreviewTextbook] = useState<TextbookSourceMeta | null>(null);

  const effectiveSubjectId = propSubjectId || fetchedSubjectId;

  const [docs, setDocs] = useState<PageIndexDocOption[]>([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalLoading, setModalLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<QuestionTeacherDetail | null>(null);
  const [form] = Form.useForm<QbFormValues>();

  const watchType = Form.useWatch('type', form) || 'short_answer';
  const watchFullScore = Number(Form.useWatch('full_score', form) ?? 1);
  const watchScoringPointsRaw = Form.useWatch('scoring_points', form);
  const watchScoringPoints = useMemo(() => watchScoringPointsRaw || [], [watchScoringPointsRaw]);
  const watchTbDocId = Form.useWatch('tb_doc_id', form);

  const spSum = useMemo(
    () => watchScoringPoints.reduce((acc, p) => acc + (Number(p?.full_score) || 0), 0),
    [watchScoringPoints],
  );
  const hasSp = watchScoringPoints.some((p) => (p?.label || '').trim() || (p?.id || '').trim());
  const spMismatch = hasSp && Math.abs(spSum - watchFullScore) > EPS;

  const selectedDoc = useMemo(
    () => docs.find((d) => d.doc_id === watchTbDocId) || null,
    [docs, watchTbDocId],
  );

  const loadList = useCallback(async (
    kw: string = search,
    t: string | undefined = qtype,
    p: number = page,
  ) => {
    if (!courseId) return;
    setLoading(true);
    setError(null);
    setForbidden(null);
    try {
      const res = await listCourseQuestions(courseId, {
        search: kw.trim() || undefined,
        type: t || undefined,
        page: p,
        page_size: PAGE_SIZE,
      });
      const d = res?.data;
      setItems(d?.items || []);
      setTotal(d?.total || 0);
      if (d?.subject_id) setFetchedSubjectId(String(d.subject_id));
    } catch (e) {
      const f = describeTeacherError(e, '加载题库失败');
      if (isForbiddenError(e)) setForbidden(f.message);
      else setError(f.message);
    } finally {
      setLoading(false);
    }
  }, [courseId, search, qtype, page]);

  const loadDocs = useCallback(async () => {
    if (!courseId) return;
    try {
      const res = await listCoursePageIndexPages(courseId);
      setDocs(res?.data?.documents || []);
      if (res?.data?.subject_id) setFetchedSubjectId(String(res.data.subject_id));
    } catch {
      setDocs([]);
    }
  }, [courseId]);

  useEffect(() => {
    setSearchInput(initialSearch);
    setSearch(initialSearch);
  }, [initialSearch]);

  useEffect(() => {
    setQtype(initialType);
  }, [initialType]);

  useEffect(() => {
    setPage(Math.max(1, initialPage));
  }, [initialPage]);

  useEffect(() => { void loadList(search, qtype, page); }, [search, qtype, page, loadList]);
  useEffect(() => { void loadDocs(); }, [loadDocs]);

  const firstFilterEffectRef = useRef(true);
  useEffect(() => {
    if (firstFilterEffectRef.current) {
      firstFilterEffectRef.current = false;
      return;
    }
    onFilterChange?.({
      qSearch: search || undefined,
      qType: qtype || undefined,
      qPage: page > 1 ? page : undefined,
    });
  }, [search, qtype, page, onFilterChange]);

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({
      knowledge_point: '',
      type: 'short_answer',
      question: '',
      options: [...DEFAULT_OPTIONS],
      answer: '',
      explanation: '',
      full_score: 1,
      scoring_points: [],
      reference_steps: [],
      hints: [],
      tb_doc_id: undefined,
      tb_page: undefined,
      tb_printed_page: '',
    });
    setModalOpen(true);
  };

  const openEdit = async (item: QuestionBankListItem) => {
    setModalOpen(true);
    setModalLoading(true);
    setEditing(null);
    form.resetFields();
    try {
      const res = await getTeacherQuestionDetail(item.id);
      const d = res?.data;
      if (!d) throw new Error('题目详情为空');
      setEditing(d);
      const opts = d.type === 'single_choice'
        ? (d.options || []).map((o) => o.text)
        : [...DEFAULT_OPTIONS];
      form.setFieldsValue({
        knowledge_point: d.knowledge_point || '',
        type: (d.type === 'single_choice' || d.type === 'judgement' || d.type === 'short_answer')
          ? d.type
          : 'short_answer',
        question: d.question || '',
        options: opts.length >= 2 ? opts : [...DEFAULT_OPTIONS],
        answer: d.type === 'short_answer' ? (d.reference_answer || '') : (d.correct_option_id || ''),
        explanation: d.explanation || '',
        full_score: d.full_score ?? 1,
        scoring_points: (d.scoring_points || []).map((sp) => ({
          id: sp.id,
          label: sp.label,
          full_score: sp.full_score,
        })),
        reference_steps: d.reference_steps || [],
        hints: d.hints || [],
        tb_doc_id: d.textbook_source?.doc_id || undefined,
        tb_page: d.textbook_source?.page != null ? d.textbook_source.page : undefined,
        tb_printed_page: d.textbook_source?.printed_page || '',
      });
    } catch (e) {
      message.error(describeTeacherError(e, '加载题目详情失败').message);
      setModalOpen(false);
    } finally {
      setModalLoading(false);
    }
  };

  const handleSave = async () => {
    try {
      const vals = await form.validateFields();
      const locked = !!editing?.constraints?.grading_locked;

      let tbPayload: QuestionWritePayload['textbook_source'] = null;
      if (vals.tb_doc_id || vals.tb_printed_page?.trim()) {
        const doc = docs.find((d) => d.doc_id === vals.tb_doc_id);
        const pg = doc && vals.tb_page != null ? doc.pages.find((p) => p.page === vals.tb_page) : null;
        tbPayload = {
          ...(doc ? { doc_id: doc.doc_id, file_name: doc.file_name } : (editing?.textbook_source || {})),
          ...(vals.tb_page != null ? { page: vals.tb_page, display_page: vals.tb_page + 1 } : {}),
          ...(vals.tb_printed_page?.trim() ? { printed_page: vals.tb_printed_page.trim() } : {}),
          ...(pg?.snippet ? { snippet: pg.snippet } : {}),
        };
      }

      const cleanSteps = (vals.reference_steps || []).map((s) => String(s || '').trim()).filter(Boolean);
      const cleanHints = (vals.hints || []).map((s) => String(s || '').trim()).filter(Boolean);

      if (editing && locked) {
        setSaving(true);
        await updateCourseQuestion(editing.id, {
          explanation: (vals.explanation || '').trim(),
          reference_steps: cleanSteps,
          hints: cleanHints,
          textbook_source: tbPayload,
        });
        message.success('已更新辅助信息（题面与评分字段已按作答/发布约束保持锁定）');
      } else {
        const fullScore = Number(vals.full_score);
        if (!Number.isFinite(fullScore) || fullScore <= 0) {
          message.error('题目满分必须大于 0');
          return;
        }
        const rawPoints = (vals.scoring_points || [])
          .filter((p) => p && ((p.id || '').trim() || (p.label || '').trim()));
        const seen = new Set<string>();
        const cleanPoints: ScoringPointDef[] = [];
        let sum = 0;
        for (let i = 0; i < rawPoints.length; i += 1) {
          const id = String(rawPoints[i].id || '').trim();
          const label = String(rawPoints[i].label || '').trim();
          const fs = Number(rawPoints[i].full_score);
          if (!id) { message.error(`第 ${i + 1} 个评分点缺少编号`); return; }
          if (seen.has(id)) { message.error(`评分点编号重复：${id}`); return; }
          seen.add(id);
          if (!label) { message.error(`评分点 ${id} 缺少说明`); return; }
          if (!Number.isFinite(fs) || fs <= 0) { message.error(`评分点 ${id} 的分值必须大于 0`); return; }
          sum += fs;
          cleanPoints.push({ id, label, full_score: fs });
        }
        if (cleanPoints.length > 0 && Math.abs(sum - fullScore) > EPS) {
          message.error(`评分点分值合计（${Number(sum.toFixed(2))}）必须等于题目满分（${fullScore}）`);
          return;
        }

        const cleanOptions = vals.type === 'single_choice'
          ? (vals.options || []).map((o) => String(o || '').trim()).filter(Boolean)
          : undefined;
        if (vals.type === 'single_choice' && (!cleanOptions || cleanOptions.length < 2)) {
          message.error('单选题至少需要 2 个非空选项');
          return;
        }

        const payload: QuestionWritePayload = {
          knowledge_point: vals.knowledge_point.trim(),
          type: vals.type,
          question: vals.question.trim(),
          options: cleanOptions,
          answer: String(vals.answer || '').trim(),
          explanation: (vals.explanation || '').trim(),
          full_score: fullScore,
          scoring_points: cleanPoints,
          reference_steps: cleanSteps,
          hints: cleanHints,
          textbook_source: tbPayload,
        };

        setSaving(true);
        if (editing) {
          await updateCourseQuestion(editing.id, payload);
          message.success('题目已更新');
        } else {
          await createCourseQuestion(courseId, payload);
          message.success('题目已录入题库');
        }
      }
      setModalOpen(false);
      await loadList(search, qtype, page);
    } catch (e) {
      if ((e as { errorFields?: unknown })?.errorFields) return;
      message.error(describeTeacherError(e, '保存题目失败').message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item: QuestionBankListItem) => {
    try {
      const res = await deleteCourseQuestion(item.id);
      message.success(res?.data?.message || '题目已删除');
      const nextPage = items.length === 1 && page > 1 ? page - 1 : page;
      setPage(nextPage);
      await loadList(search, qtype, nextPage);
    } catch (e) {
      message.error(describeTeacherError(e, '删除题目失败').message);
    }
  };

  const locked = !!editing?.constraints?.grading_locked;

  if (forbidden) return <PermissionAlert message={forbidden} />;

  return (
    <div data-testid="question-bank-panel">
      <div className="tf-qb-toolbar">
        <Space size={8} wrap>
          <Title level={5} style={{ margin: 0 }}>
            课程题库{courseTitle ? ` · ${courseTitle}` : ''}
          </Title>
          <Tag>{total} 题</Tag>
        </Space>
        <Space size={8} wrap>
          <Input.Search
            allowClear
            size="small"
            style={{ width: 220 }}
            placeholder="搜索题干或知识点"
            value={searchInput}
            onChange={(e) => {
              setSearchInput(e.target.value);
              if (!e.target.value) { setSearch(''); setPage(1); }
            }}
            onSearch={(val) => { setSearch(val.trim()); setPage(1); }}
          />
          <Select
            allowClear
            size="small"
            style={{ width: 130 }}
            placeholder="全部题型"
            value={qtype}
            onChange={(v) => { setQtype(v || undefined); setPage(1); }}
            options={[
              { value: 'single_choice', label: '单选题' },
              { value: 'judgement', label: '判断题' },
              { value: 'short_answer', label: '简答题' },
            ]}
          />
          <Button size="small" icon={<ReloadOutlined />} onClick={() => void loadList()} loading={loading}>
            刷新
          </Button>
          <Button size="small" type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            新建题目
          </Button>
        </Space>
      </div>

      {error && <ErrorAlert message={error} onRetry={() => void loadList()} />}

      <Card size="small">
        {loading && items.length === 0 ? (
          <LoadingBlock tip="正在加载课程题库…" />
        ) : items.length === 0 ? (
          <Empty description="当前课程题库暂无匹配题目，可点击「新建题目」录入结构化题或使用 AI 出题" />
        ) : (
          <Table<QuestionBankListItem>
            rowKey="id"
            size="small"
            loading={loading}
            dataSource={items}
            scroll={{ x: 1020 }}
            pagination={{
              current: page,
              pageSize: PAGE_SIZE,
              total,
              showSizeChanger: false,
              showTotal: (n) => `共 ${n} 题`,
              onChange: (p) => setPage(p),
            }}
            columns={[
              {
                title: '题干 / 知识点',
                render: (_: unknown, r) => (
                  <div>
                    <div style={{ maxWidth: 380, wordBreak: 'break-word' }}>{r.question}</div>
                    <Space size={6} wrap style={{ marginTop: 4 }}>
                      <Tag color="blue" style={{ margin: 0 }}>{r.knowledge_point}</Tag>
                      {hasTextbookSource(r.textbook_source) ? (
                        <Button
                          size="small"
                          type="link"
                          icon={<BookOutlined />}
                          style={{ padding: '0 4px', height: 22, fontSize: 12 }}
                          disabled={!effectiveSubjectId}
                          data-testid={`qb-open-textbook-${r.id}`}
                          onClick={() => setPreviewTextbook(r.textbook_source as TextbookSourceMeta)}
                        >
                          {formatTextbookSourceLabel(r.textbook_source)}
                        </Button>
                      ) : (
                        <Tag style={{ margin: 0, color: '#94a3b8' }}>无教材出处</Tag>
                      )}
                    </Space>
                  </div>
                ),
              },
              {
                title: '题型',
                dataIndex: 'type',
                width: 90,
                render: (t: string) => <Tag color={questionTypeColor(t)}>{questionTypeLabel(t)}</Tag>,
              },
              {
                title: '满分',
                dataIndex: 'full_score',
                width: 72,
                render: (v: number) => `${v} 分`,
              },
              {
                title: '结构化信息',
                width: 170,
                render: (_: unknown, r) => (
                  <Space size={4} wrap>
                    {r.scoring_point_count > 0
                      ? <Tag color="purple">{r.scoring_point_count} 个评分点</Tag>
                      : <Tag>无评分点</Tag>}
                    {r.has_reference_steps && <Tag color="cyan">有步骤</Tag>}
                    {r.hint_count > 0 && <Tag>{r.hint_count} 条提示</Tag>}
                  </Space>
                ),
              },
              {
                title: '引用 / 作答',
                width: 140,
                render: (_: unknown, r) => (
                  <Space direction="vertical" size={2}>
                    <Text style={{ fontSize: 12 }}>
                      作业引用 {r.assignment_ref_count} · 作答 {r.attempt_count}
                    </Text>
                    {r.grading_locked && (
                      <Tag icon={<LockOutlined />} color="warning" style={{ margin: 0 }}>
                        判分字段已锁
                      </Tag>
                    )}
                  </Space>
                ),
              },
              {
                title: '操作',
                width: 162,
                fixed: 'right',
                render: (_: unknown, r) => (
                  <Space size={4}>
                    <Button
                      size="small"
                      type="link"
                      icon={<EditOutlined />}
                      style={{ paddingInline: 4 }}
                      onClick={() => void openEdit(r)}
                    >
                      编辑
                    </Button>
                    {r.assignment_ref_count > 0 ? (
                      <Tooltip title="已被作业引用，不能删除；请先从草稿作业中移除">
                        <Button
                          size="small"
                          type="link"
                          danger
                          icon={<DeleteOutlined />}
                          style={{ paddingInline: 4 }}
                          disabled
                        >
                          删除
                        </Button>
                      </Tooltip>
                    ) : (
                      <Popconfirm
                        title="确认删除这道题？"
                        description={
                          r.attempt_count > 0
                            ? `已有 ${r.attempt_count} 条学生作答记录，将执行软删除（题库隐藏，历史作答与统计保留）。`
                            : '该题未被作业引用且无作答记录，将从题库永久删除。'
                        }
                        okText="确认删除"
                        cancelText="取消"
                        onConfirm={() => void handleDelete(r)}
                      >
                        <Button
                          size="small"
                          type="link"
                          danger
                          icon={<DeleteOutlined />}
                          style={{ paddingInline: 4 }}
                        >
                          删除
                        </Button>
                      </Popconfirm>
                    )}
                  </Space>
                ),
              },
            ]}
          />
        )}
      </Card>

      <Modal
        open={modalOpen}
        width={780}
        title={editing ? `编辑题目 · ${editing.id}` : '新建结构化题目'}
        onCancel={() => setModalOpen(false)}
        onOk={() => void handleSave()}
        okText={editing ? '保存修改' : '确认创建'}
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        {modalLoading ? (
          <LoadingBlock tip="正在加载题目详情…" />
        ) : (
          <>
            {locked && editing?.constraints?.lock_reason && (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 12 }}
                message="该题目判分相关字段已锁定"
                description={`${editing.constraints.lock_reason}。为避免静默改写历史判分，题干、知识点、题型、选项、答案、满分与评分点不可修改；仍可补充解析、参考步骤、分步提示与教材出处。`}
              />
            )}

            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 12 }}
              message="题库列表与学生端不下发标准答案和参考步骤；评分点分值合计必须等于题目满分。"
            />

            <Form form={form} layout="vertical">
              <Space style={{ width: '100%' }} size={12} align="start" wrap>
                <Form.Item
                  name="knowledge_point"
                  label="知识点"
                  rules={[{ required: true, message: '请填写知识点' }]}
                  style={{ minWidth: 240, flex: 1 }}
                >
                  <Input placeholder="例如：整式化简" maxLength={80} disabled={locked} />
                </Form.Item>
                <Form.Item name="type" label="题型" rules={[{ required: true }]} style={{ width: 140 }}>
                  <Select
                    disabled={locked}
                    options={[
                      { value: 'single_choice', label: '单选题' },
                      { value: 'judgement', label: '判断题' },
                      { value: 'short_answer', label: '简答题' },
                    ]}
                  />
                </Form.Item>
                <Form.Item
                  name="full_score"
                  label="满分"
                  rules={[{ required: true, message: '请输入满分' }]}
                  style={{ width: 110 }}
                >
                  <InputNumber min={0.5} max={100} step={0.5} disabled={locked} style={{ width: '100%' }} />
                </Form.Item>
              </Space>

              <Form.Item
                name="question"
                label="题干"
                rules={[{ required: true, message: '请输入题干' }]}
              >
                <TextArea rows={3} placeholder="输入完整题干" disabled={locked} maxLength={2000} />
              </Form.Item>

              {watchType === 'single_choice' && (
                <>
                  <Form.List name="options">
                    {(fields, { add, remove }) => (
                      <div style={{ marginBottom: 12 }}>
                        <div style={{ marginBottom: 6 }}>
                          <Text strong>选项（至少 2 个）</Text>
                        </div>
                        {fields.map((field, idx) => (
                          <div className="tf-qb-dynamic-row" key={field.key}>
                            <span className="tf-qb-step-badge">{String.fromCharCode(65 + idx)}</span>
                            <Form.Item
                              {...field}
                              style={{ flex: 1, marginBottom: 0 }}
                            >
                              <Input placeholder={`选项 ${String.fromCharCode(65 + idx)}`} disabled={locked} />
                            </Form.Item>
                            {!locked && fields.length > 2 && (
                              <MinusCircleOutlined
                                style={{ marginTop: 8, color: '#94a3b8', cursor: 'pointer' }}
                                onClick={() => remove(field.name)}
                              />
                            )}
                          </div>
                        ))}
                        {!locked && fields.length < 6 && (
                          <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={() => add('')}>
                            添加选项
                          </Button>
                        )}
                      </div>
                    )}
                  </Form.List>
                  <Form.Item
                    name="answer"
                    label="正确选项（输入选项字母如 A / B 或与某选项完全一致）"
                    rules={[{ required: true, message: '请指定正确选项' }]}
                  >
                    <Input placeholder="例如：A" disabled={locked} style={{ width: 220 }} />
                  </Form.Item>
                </>
              )}

              {watchType === 'judgement' && (
                <Form.Item name="answer" label="正确答案" rules={[{ required: true, message: '请选择正确答案' }]}>
                  <Radio.Group disabled={locked}>
                    <Radio.Button value="T">正确</Radio.Button>
                    <Radio.Button value="F">错误</Radio.Button>
                  </Radio.Group>
                </Form.Item>
              )}

              {watchType === 'short_answer' && (
                <Form.Item name="answer" label="参考答案（仅教师与提交后可见）">
                  <TextArea rows={2} placeholder="例如：4a-7b" disabled={locked} />
                </Form.Item>
              )}

              <Form.Item name="explanation" label="参考解析（可选）">
                <TextArea rows={2} placeholder="说明解题思路或判定依据" maxLength={2000} />
              </Form.Item>

              {/* 动态评分点 */}
              <div style={{ marginBottom: 14 }}>
                <div className="tf-qb-sp-summary">
                  <Text strong>评分点（可选；若填写则合计须等于满分）</Text>
                  {hasSp && (
                    <Tag color={spMismatch ? 'error' : 'success'}>
                      当前合计：{Number(spSum.toFixed(2))} / 满分 {watchFullScore}
                    </Tag>
                  )}
                </div>
                <Form.List name="scoring_points">
                  {(fields, { add, remove }) => (
                    <>
                      {fields.map((field) => (
                        <div className="tf-qb-dynamic-row" key={field.key}>
                          <Form.Item {...field} name={[field.name, 'id']} style={{ width: 90, marginBottom: 0 }}>
                            <Input placeholder="P1" disabled={locked} />
                          </Form.Item>
                          <Form.Item {...field} name={[field.name, 'label']} style={{ flex: 1, marginBottom: 0 }}>
                            <Input placeholder="评分点说明，例如：正确去括号" disabled={locked} />
                          </Form.Item>
                          <Form.Item {...field} name={[field.name, 'full_score']} style={{ width: 95, marginBottom: 0 }}>
                            <InputNumber min={0.5} step={0.5} placeholder="分值" disabled={locked} style={{ width: '100%' }} />
                          </Form.Item>
                          {!locked && (
                            <MinusCircleOutlined
                              style={{ marginTop: 8, color: '#94a3b8', cursor: 'pointer' }}
                              onClick={() => remove(field.name)}
                            />
                          )}
                        </div>
                      ))}
                      {!locked && (
                        <Button
                          size="small"
                          type="dashed"
                          icon={<PlusOutlined />}
                          onClick={() => add({ id: `P${fields.length + 1}`, label: '', full_score: 1 })}
                        >
                          添加评分点
                        </Button>
                      )}
                    </>
                  )}
                </Form.List>
              </div>

              {/* 参考步骤 */}
              <div style={{ marginBottom: 14 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  参考解题步骤（有序，可选；用于「步骤 diff」对齐，学生端不可见）
                </Text>
                <Form.List name="reference_steps">
                  {(fields, { add, remove }) => (
                    <>
                      {fields.map((field, idx) => (
                        <div className="tf-qb-dynamic-row" key={field.key}>
                          <span className="tf-qb-step-badge">{idx + 1}</span>
                          <Form.Item {...field} style={{ flex: 1, marginBottom: 0 }}>
                            <Input placeholder={`第 ${idx + 1} 步，例如：2a-2b+2a-5b`} />
                          </Form.Item>
                          <MinusCircleOutlined
                            style={{ marginTop: 8, color: '#94a3b8', cursor: 'pointer' }}
                            onClick={() => remove(field.name)}
                          />
                        </div>
                      ))}
                      <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={() => add('')}>
                        添加参考步骤
                      </Button>
                    </>
                  )}
                </Form.List>
              </div>

              {/* 分步提示 */}
              <div style={{ marginBottom: 14 }}>
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  分步提示（可选；现场补测与练习时一次一条展示）
                </Text>
                <Form.List name="hints">
                  {(fields, { add, remove }) => (
                    <>
                      {fields.map((field, idx) => (
                        <div className="tf-qb-dynamic-row" key={field.key}>
                          <span className="tf-qb-step-badge">{idx + 1}</span>
                          <Form.Item {...field} style={{ flex: 1, marginBottom: 0 }}>
                            <Input placeholder={`提示 ${idx + 1}`} />
                          </Form.Item>
                          <MinusCircleOutlined
                            style={{ marginTop: 8, color: '#94a3b8', cursor: 'pointer' }}
                            onClick={() => remove(field.name)}
                          />
                        </div>
                      ))}
                      <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={() => add('')}>
                        添加分步提示
                      </Button>
                    </>
                  )}
                </Form.List>
              </div>

              {/* 教材出处（动态读 page_index） */}
              <Space style={{ width: '100%' }} size={12} align="start" wrap>
                <Form.Item name="tb_doc_id" label="教材出处资料（来自课程页面索引）" style={{ minWidth: 250, flex: 1 }}>
                  <Select
                    allowClear
                    placeholder={docs.length ? '选择课程已索引课件' : '当前课程暂无已索引课件页'}
                    onChange={() => form.setFieldValue('tb_page', undefined)}
                    options={[
                      ...docs.map((d) => ({ value: d.doc_id, label: `${d.file_name}（${d.pages.length} 页）` })),
                      ...(watchTbDocId && !docs.some((d) => d.doc_id === watchTbDocId)
                        ? [{
                            value: watchTbDocId,
                            label: `${editing?.textbook_source?.file_name || watchTbDocId.replace(/^f:/, '')}（未索引或已移除）`,
                          }]
                        : []),
                    ]}
                  />
                </Form.Item>
                <Form.Item name="tb_page" label="页码" style={{ width: 220 }}>
                  <Select
                    allowClear
                    disabled={!selectedDoc}
                    placeholder={selectedDoc ? '选择页码' : '该资料暂无可选索引页'}
                    options={(selectedDoc?.pages || []).map((p) => ({
                      value: p.page,
                      label: `第 ${p.display_page} 页${p.snippet ? ` · ${p.snippet.slice(0, 14)}` : ''}`,
                    }))}
                  />
                </Form.Item>
                <Form.Item name="tb_printed_page" label="印刷页（可选）" style={{ width: 120 }}>
                  <Input placeholder="如 P12" maxLength={20} />
                </Form.Item>
                {watchTbDocId && effectiveSubjectId && (
                  <Button
                    style={{ marginTop: 30 }}
                    icon={<BookOutlined />}
                    onClick={() => {
                      const doc = docs.find((d) => d.doc_id === watchTbDocId);
                      const tbPage = form.getFieldValue('tb_page');
                      const sameDoc = watchTbDocId === editing?.textbook_source?.doc_id;
                      setPreviewTextbook({
                        doc_id: watchTbDocId,
                        file_name: doc?.file_name || (sameDoc ? editing?.textbook_source?.file_name : undefined) || undefined,
                        page: tbPage != null ? Number(tbPage) : (sameDoc ? editing?.textbook_source?.page : 0),
                        display_page: tbPage != null ? Number(tbPage) + 1 : (sameDoc ? editing?.textbook_source?.display_page : 1),
                        printed_page: form.getFieldValue('tb_printed_page') || undefined,
                        snippet: sameDoc ? (editing?.textbook_source?.snippet || undefined) : undefined,
                      });
                    }}
                  >
                    预览原页
                  </Button>
                )}
              </Space>
            </Form>
          </>
        )}
      </Modal>

      <TextbookPageDrawer
        open={Boolean(previewTextbook) && Boolean(effectiveSubjectId)}
        subjectId={effectiveSubjectId}
        source={previewTextbook}
        onClose={() => setPreviewTextbook(null)}
      />
    </div>
  );
};

export default QuestionBankPanel;
