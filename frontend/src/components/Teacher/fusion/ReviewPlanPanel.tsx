import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Button, Card, Checkbox, Col, DatePicker, Empty, Input, InputNumber, List, Modal, Radio, Row,
  Select, Space, Statistic, Switch, Tag, Typography, message,
} from 'antd';
import {
  BookOutlined, CheckCircleOutlined, RocketOutlined, SyncOutlined, ThunderboltOutlined,
} from '@ant-design/icons';
import type { Dayjs } from 'dayjs';
import {
  describeTeacherError,
  generateReviewPlan,
  listClasses,
  listReviewPlans,
  publishReviewPlan,
  type ReviewPlanRecord,
  type TeacherClass,
} from '../../../api/teacher';
import { formatTime } from '../common';
import TextbookPageDrawer, {
  formatTextbookSourceLabel,
  hasTextbookSource,
  type TextbookSourceMeta,
} from '../../TextbookPageDrawer';
import './teacherFusion.css';

const { Text, Paragraph } = Typography;

export interface ReviewPlanPanelProps {
  courseId: string;
  subjectId?: string;
  classId?: string;
  assignmentId?: string;
  days?: number;
  initialKnowledgePoints?: string[];
  onClassChange?: (classId: string) => void;
  onPublished?: (assignmentId: string) => void;
}

/**
 * 讲评方案面板（真实 API 版，落库持久化，取代比赛版 localStorage）
 * 遵循「预算取舍三段论」：优先讲评 / 暂缓讲评 / 补测观察，并可一键发布为补弱作业回流学生端。
 */
const ReviewPlanPanel: React.FC<ReviewPlanPanelProps> = ({
  courseId, subjectId = '', classId: propClassId, assignmentId, days = 30,
  initialKnowledgePoints, onClassChange, onPublished,
}) => {
  const [classes, setClasses] = useState<TeacherClass[]>([]);
  const [classId, setClassId] = useState<string | undefined>(propClassId);
  const [strategy, setStrategy] = useState<'common' | 'pretest'>('common');
  const [budget, setBudget] = useState<number>(3);
  const [includeLive, setIncludeLive] = useState<boolean>(true);
  const [busy, setBusy] = useState(false);
  const [plans, setPlans] = useState<ReviewPlanRecord[]>([]);
  const [active, setActive] = useState<ReviewPlanRecord | null>(null);
  const [previewTextbook, setPreviewTextbook] = useState<TextbookSourceMeta | null>(null);

  const [pubOpen, setPubOpen] = useState(false);
  const [pubTitle, setPubTitle] = useState('');
  const [pubDue, setPubDue] = useState<Dayjs | null>(null);
  const [pubMinutes, setPubMinutes] = useState<number>(20);
  const [pubTargetMode, setPubTargetMode] = useState<'all' | 'targeted'>('all');
  const [pubTargetIds, setPubTargetIds] = useState<string[]>([]);
  const [publishing, setPublishing] = useState(false);

  useEffect(() => {
    if (propClassId && propClassId !== classId) setClassId(propClassId);
  }, [propClassId, classId]);

  const loadClasses = useCallback(async () => {
    try {
      const res = await listClasses(courseId);
      const list = res?.data?.classes || [];
      setClasses(list);
      setClassId((prev) => (prev && list.some((c) => c.id === prev) ? prev : list[0]?.id));
    } catch (e) {
      message.error(describeTeacherError(e, '加载班级失败').message);
    }
  }, [courseId]);

  const loadPlans = useCallback(async (cid?: string) => {
    if (!cid) { setPlans([]); setActive(null); return; }
    try {
      const res = await listReviewPlans(cid, 20);
      const list = res?.data?.plans || [];
      setPlans(list);
      setActive((prev) => (prev && list.some((p) => p.id === prev.id)
        ? list.find((p) => p.id === prev.id) || list[0] || null
        : list[0] || null));
    } catch (e) {
      message.error(describeTeacherError(e, '加载历史讲评方案失败').message);
    }
  }, []);

  useEffect(() => { void loadClasses(); }, [loadClasses]);
  useEffect(() => { void loadPlans(classId); }, [classId, loadPlans]);

  const handleGenerate = async () => {
    if (!classId) return;
    setBusy(true);
    try {
      const res = await generateReviewPlan(classId, {
        assignment_id: assignmentId,
        knowledge_points: initialKnowledgePoints?.length ? initialKnowledgePoints : undefined,
        strategy,
        budget,
        days,
        include_live_evidence: includeLive,
      });
      const saved = res?.data;
      if (saved) {
        setActive(saved);
        message.success('已基于真实作答数据生成并保存讲评方案');
        await loadPlans(classId);
      }
    } catch (e) {
      message.error(describeTeacherError(e, '生成讲评方案失败').message);
    } finally {
      setBusy(false);
    }
  };

  const p = active?.plan;

  const weakCandidates = useMemo(() => {
    if (!p) return [] as { user_id: string; display_name: string; reason: string }[];
    const serverList = (p as any).recommended_target_students;
    if (Array.isArray(serverList)) return serverList;
    const byId = new Map<string, { user_id: string; display_name: string; reasons: string[] }>();
    (p.priority_items || []).forEach((it) => {
      (it.lost_students || []).forEach((stu) => {
        if (!stu?.user_id) return;
        const cur = byId.get(stu.user_id) || { user_id: stu.user_id, display_name: stu.display_name || stu.user_id, reasons: [] };
        if (it.knowledge_point && !cur.reasons.includes(it.knowledge_point)) cur.reasons.push(it.knowledge_point);
        byId.set(stu.user_id, cur);
      });
    });
    (p.observation_pretests || []).forEach((ob) => {
      if (!ob?.user_id) return;
      const cur = byId.get(ob.user_id) || { user_id: ob.user_id, display_name: ob.display_name || ob.user_id, reasons: [] };
      if (!cur.reasons.includes('待补测观察')) cur.reasons.push('待补测观察');
      byId.set(ob.user_id, cur);
    });
    return Array.from(byId.values()).map((x) => ({
      user_id: x.user_id,
      display_name: x.display_name,
      reason: x.reasons.slice(0, 3).join('、'),
    }));
  }, [p]);

  const prevPubOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = prevPubOpenRef.current;
    prevPubOpenRef.current = pubOpen;
    if (pubOpen && !wasOpen) {
      setPubTargetMode('all');
      setPubTargetIds(weakCandidates.map((c) => c.user_id));
    }
  }, [pubOpen, weakCandidates]);

  const handlePublish = async () => {
    if (!active) return;
    if (pubTargetMode === 'targeted' && pubTargetIds.length === 0) {
      message.warning('请至少勾选 1 名需要分层补弱的学生，或切回全班派发');
      return;
    }
    setPublishing(true);
    try {
      const res = await publishReviewPlan(active.id, {
        title: pubTitle.trim() || undefined,
        due_date: pubDue ? pubDue.format('YYYY-MM-DD') : undefined,
        estimated_minutes: pubMinutes,
        target_student_ids: pubTargetMode === 'targeted' ? pubTargetIds : undefined,
      });
      const assigned = res?.data?.assignment;
      if (res?.data?.already_published) {
        message.info('该讲评方案此前已发布为补弱作业');
      } else {
        const suffix = pubTargetMode === 'targeted' ? `（已精准派发给 ${pubTargetIds.length} 名待补弱学生）` : '';
        message.success(`补弱作业《${assigned?.title || ''}》已发布${suffix}`);
      }
      setPubOpen(false);
      await loadPlans(classId);
      if (assigned?.id) onPublished?.(assigned.id);
    } catch (e) {
      message.error(describeTeacherError(e, '发布补弱作业失败').message);
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div data-testid="review-plan-panel">
      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap size={12} style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={10}>
            <Select
              size="small"
              style={{ width: 190 }}
              placeholder="选择班级"
              value={classId}
              onChange={(v) => { setClassId(v); onClassChange?.(v); }}
              options={classes.map((c) => ({ value: c.id, label: c.name }))}
            />
            <Radio.Group
              size="small"
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as 'common' | 'pretest')}
              optionType="button"
              buttonStyle="solid"
            >
              <Radio.Button value="common">优先讲共性失分</Radio.Button>
              <Radio.Button value="pretest">优先补测未覆盖学生</Radio.Button>
            </Radio.Group>
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>讲评题预算：</Text>
              <InputNumber size="small" min={1} max={10} value={budget} onChange={(v) => setBudget(Number(v || 3))} style={{ width: 64 }} />
            </Space>
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>纳入现场补测：</Text>
              <Switch size="small" checked={includeLive} onChange={setIncludeLive} />
            </Space>
          </Space>
          <Space>
            <Button
              type="primary"
              size="small"
              icon={<ThunderboltOutlined />}
              loading={busy}
              disabled={!classId}
              onClick={() => void handleGenerate()}
            >
              生成讲评方案
            </Button>
          </Space>
        </Space>
        {initialKnowledgePoints && initialKnowledgePoints.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>聚焦知识点：</Text>
            {initialKnowledgePoints.map((kp) => <Tag key={kp} color="blue">{kp}</Tag>)}
          </div>
        )}
      </Card>

      {!active || !p ? (
        <Card size="small">
          <Empty description="选择策略与讲评题预算后，点击「生成讲评方案」即可依据本班真实作答生成三段论方案" />
        </Card>
      ) : (
        <>
          <Alert
            type={p.enough_data ? 'info' : 'warning'}
            showIcon
            style={{ marginBottom: 12 }}
            message={p.strategy_label}
            description={p.honest_note}
            action={
              active.status === 'published' ? (
                <Tag color="success" icon={<CheckCircleOutlined />}>已发布补弱作业</Tag>
              ) : p.priority_items.length > 0 ? (
                <Button
                  size="small"
                  type="primary"
                  icon={<RocketOutlined />}
                  onClick={() => {
                    setPubTitle(`补弱巩固作业（${p.priority_items.length} 题）`);
                    setPubOpen(true);
                  }}
                >
                  一键发布为补弱作业
                </Button>
              ) : null
            }
          />

          <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
            <Col xs={12} md={6}>
              <Card size="small"><Statistic title="优先讲评" value={p.workload.priority_questions} suffix="题" /></Card>
            </Col>
            <Col xs={12} md={6}>
              <Card size="small"><Statistic title="暂缓讲评" value={p.workload.deferred_questions} suffix="题" /></Card>
            </Col>
            <Col xs={12} md={6}>
              <Card size="small"><Statistic title="讲评覆盖任务" value={p.workload.lecture_student_tasks} suffix="人次" /></Card>
            </Col>
            <Col xs={12} md={6}>
              <Card size="small"><Statistic title="补测观察学生" value={p.workload.pretest_observation_students} suffix="人" /></Card>
            </Col>
          </Row>

          <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
            <Col xs={24} lg={14}>
              <Card size="small" title="① 优先讲评（预算内）" style={{ height: '100%' }}>
                {p.priority_items.length === 0 ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无优先讲评题目" />
                ) : (
                  <List
                    size="small"
                    dataSource={p.priority_items}
                    renderItem={(it, idx) => (
                      <List.Item>
                        <div style={{ width: '100%' }}>
                          <Space size={6} wrap style={{ marginBottom: 4 }}>
                            <Tag color="red">第 {idx + 1} 讲</Tag>
                            <Tag color="purple">{it.knowledge_point}</Tag>
                            <Tag>失分 {it.lost_student_count} 人</Tag>
                            {it.lost_point_count > 0 && <Tag color="orange">评分点失分 {it.lost_point_count} 处</Tag>}
                            {it.live_wrong_count > 0 && <Tag color="cyan">补测暴露 {it.live_wrong_count} 次</Tag>}
                          </Space>
                          <Paragraph style={{ marginBottom: 4 }}>{it.stem}</Paragraph>
                          <Text type="secondary" style={{ fontSize: 12 }}>理由：{it.rationale}</Text>
                          <div style={{ marginTop: 4 }}>
                            {hasTextbookSource(it.textbook_source) ? (
                              <Button
                                size="small"
                                type="link"
                                icon={<BookOutlined />}
                                style={{ padding: 0, height: 'auto', fontSize: 12.5 }}
                                disabled={!subjectId}
                                data-testid={`rp-priority-textbook-${it.question_id}`}
                                onClick={() => setPreviewTextbook(it.textbook_source as TextbookSourceMeta)}
                              >
                                对照课件原页：{formatTextbookSourceLabel(it.textbook_source)} →
                              </Button>
                            ) : (
                              <Text type="secondary" style={{ fontSize: 12 }}>无教材出处</Text>
                            )}
                          </div>
                        </div>
                      </List.Item>
                    )}
                  />
                )}
              </Card>
            </Col>

            <Col xs={24} lg={10}>
              <Card size="small" title="② 暂缓讲评（超出预算）" style={{ marginBottom: 12 }}>
                {p.deferred_items.length === 0 ? (
                  <Text type="secondary">所有失分题均已纳入本次预算</Text>
                ) : (
                  <List
                    size="small"
                    dataSource={p.deferred_items}
                    renderItem={(it) => (
                      <List.Item>
                        <div>
                          <Space size={6} wrap>
                            <Tag>{it.knowledge_point}</Tag>
                            <Text>{it.stem.slice(0, 38)}{it.stem.length > 38 ? '…' : ''}</Text>
                          </Space>
                          <div><Text type="secondary" style={{ fontSize: 12 }}>{it.defer_reason}</Text></div>
                          {hasTextbookSource(it.textbook_source) && (
                            <div style={{ marginTop: 2 }}>
                              <Button
                                size="small"
                                type="link"
                                icon={<BookOutlined />}
                                style={{ padding: 0, height: 'auto', fontSize: 12 }}
                                disabled={!subjectId}
                                data-testid={`rp-deferred-textbook-${it.question_id}`}
                                onClick={() => setPreviewTextbook(it.textbook_source as TextbookSourceMeta)}
                              >
                                {formatTextbookSourceLabel(it.textbook_source)} →
                              </Button>
                            </div>
                          )}
                        </div>
                      </List.Item>
                    )}
                  />
                )}
              </Card>

              <Card size="small" title="③ 补测观察（不占讲评题预算）">
                {p.observation_pretests.length === 0 ? (
                  <Text type="secondary">所有在班学生均有 ≥ 2 题有效记录</Text>
                ) : (
                  <List
                    size="small"
                    dataSource={p.observation_pretests}
                    renderItem={(ob) => (
                      <List.Item>
                        <div>
                          <Space size={6}>
                            <Text strong>{ob.display_name}</Text>
                            <Tag color="warning">有效 {ob.valid_question_count} 题</Tag>
                          </Space>
                          <div><Text type="secondary" style={{ fontSize: 12 }}>{ob.reason}</Text></div>
                        </div>
                      </List.Item>
                    )}
                  />
                )}
              </Card>
            </Col>
          </Row>

          {plans.length > 1 && (
            <Card size="small" title={<Space><SyncOutlined />历史讲评方案（已落库）</Space>}>
              <List
                size="small"
                dataSource={plans.slice(0, 8)}
                renderItem={(rec) => (
                  <List.Item
                    actions={[
                      <Button key="view" size="small" type="link" onClick={() => setActive(rec)}>查看</Button>,
                    ]}
                  >
                    <Space size={8} wrap>
                      <Tag color={rec.status === 'published' ? 'success' : 'default'}>
                        {rec.status === 'published' ? '已发布' : '草稿'}
                      </Tag>
                      <Text>{rec.strategy === 'pretest' ? '优先补测' : '优先共性'}</Text>
                      <Text type="secondary">预算 {rec.budget} 题 · 优先 {rec.plan.priority_items.length} 题</Text>
                      <Text type="secondary" style={{ fontSize: 12 }}>{formatTime(rec.created_at)}</Text>
                    </Space>
                  </List.Item>
                )}
              />
            </Card>
          )}
        </>
      )}

      <Modal
        open={pubOpen}
        title="将讲评方案发布为补弱作业"
        onCancel={() => setPubOpen(false)}
        onOk={() => void handlePublish()}
        okText="确认发布并下发任务"
        cancelText="取消"
        confirmLoading={publishing}
        destroyOnHidden
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={
            pubTargetMode === 'targeted'
              ? `发布后将创建正式补弱作业并物化到已选定的 ${pubTargetIds.length} 名目标学生的「任务与复习」列表，学生后续作答将重新反馈至班级学情。`
              : '发布后将创建正式补弱作业并物化到本班每位学生的「任务与复习」列表，学生后续作答将重新反馈至班级学情。'
          }
        />
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <div>
            <Text strong>作业标题</Text>
            <Input value={pubTitle} onChange={(e) => setPubTitle(e.target.value)} maxLength={80} />
          </div>
          <div>
            <Text strong>派发范围</Text>
            <div style={{ marginTop: 4 }}>
              <Radio.Group
                data-testid="remedial-target-mode"
                value={pubTargetMode}
                onChange={(e) => setPubTargetMode(e.target.value)}
              >
                <Radio value="all">全班统一派发</Radio>
                <Radio value="targeted" disabled={weakCandidates.length === 0}>
                  仅分层派发给失分 / 待补测学生（{weakCandidates.length} 人，不打扰已掌握学生）
                </Radio>
              </Radio.Group>
            </div>
            {pubTargetMode === 'targeted' && weakCandidates.length > 0 && (
              <div
                data-testid="remedial-target-students"
                style={{
                  marginTop: 8,
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--color-bg-subtle)',
                  border: '1px solid var(--color-border)',
                  maxHeight: 160,
                  overflowY: 'auto',
                }}
              >
                <Checkbox.Group
                  value={pubTargetIds}
                  onChange={(vals) => setPubTargetIds(vals as string[])}
                  style={{ width: '100%' }}
                >
                  <Space direction="vertical" size={4} style={{ width: '100%' }}>
                    {weakCandidates.map((stu) => (
                      <Checkbox key={stu.user_id} value={stu.user_id}>
                        <Text strong>{stu.display_name}</Text>
                        {stu.reason && (
                          <Text type="secondary" style={{ fontSize: 12, marginLeft: 6 }}>
                            （{stu.reason}）
                          </Text>
                        )}
                      </Checkbox>
                    ))}
                  </Space>
                </Checkbox.Group>
              </div>
            )}
          </div>
          <div>
            <Text strong>截止日期（可选）</Text>
            <div><DatePicker style={{ width: '100%' }} value={pubDue} onChange={(d) => setPubDue(d)} /></div>
          </div>
          <div>
            <Text strong>预计用时（分钟）</Text>
            <div><InputNumber min={5} max={180} value={pubMinutes} onChange={(v) => setPubMinutes(Number(v || 20))} /></div>
          </div>
        </Space>
      </Modal>

      <TextbookPageDrawer
        open={Boolean(previewTextbook) && Boolean(subjectId)}
        subjectId={subjectId}
        source={previewTextbook}
        onClose={() => setPreviewTextbook(null)}
      />
    </div>
  );
};

export default ReviewPlanPanel;
