import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Button, Card, Drawer, Empty, List, Segmented, Space, Spin, Table, Tag, Tooltip,
  Typography,
} from 'antd';
import {
  ExperimentOutlined, NodeIndexOutlined, QuestionCircleOutlined, ReloadOutlined,
  SolutionOutlined, UnorderedListOutlined,
} from '@ant-design/icons';
import {
  describeTeacherError,
  getStudentProfile,
  type StudentProfileDetail,
} from '../../../api/teacher';
import type { KnowledgeGraphAction } from '../../KnowledgeGraph';
import { formatTime } from '../common';
import LivePretestModal from './LivePretestModal';
import './teacherFusion.css';

const KnowledgeGraph = React.lazy(() => import('../../KnowledgeGraph'));

const { Text, Title } = Typography;

export interface StudentProfileDrawerProps {
  open: boolean;
  classId: string;
  studentId: string;
  studentName?: string;
  days?: number;
  assignmentId?: string;
  onClose: () => void;
  onOpenAttempts: (studentId: string, studentName: string, kpFilter?: string) => void;
}

const STATUS_TAG: Record<string, string> = {
  满分掌握: 'success',
  部分失分: 'warning',
  真实零分: 'error',
  待评分: 'processing',
  无记录: 'default',
};

const JUDGE_LABELS: Record<string, string> = {
  correct: '现场补测通过',
  mid_wrong: '中间步骤/去括号有误',
  combine_wrong: '合并同类项有误',
  transcription_wrong: '抄录/誊写偏差',
  final_wrong: '最终结果有误',
  manual: '待人工核对',
};

/**
 * 四分区真实数据个人学情档案抽屉：
 * ① 当前考点表现与失分发现（直达原答卷 / 步骤 diff / 改判）
 * ② 历次正式作业成绩（诚实标注不同作业范围不直接宣称进退步）
 * ③ 下一步安排
 * ④ 练习记录（现场补测，与正式成绩严格分离）
 */
const StudentProfileDrawer: React.FC<StudentProfileDrawerProps> = ({
  open, classId, studentId, studentName, days = 30, assignmentId, onClose, onOpenAttempts,
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfile] = useState<StudentProfileDetail | null>(null);
  const [pretestOpen, setPretestOpen] = useState(false);
  const [viewMode, setViewMode] = useState<'list' | 'graph'>('list');
  const [pretestTarget, setPretestTarget] = useState<{
    kpId?: string | null; kpName?: string | null; questionId?: string | null;
  }>({});

  const load = useCallback(async () => {
    if (!classId || !studentId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await getStudentProfile(classId, studentId, days, assignmentId);
      setProfile(res?.data || null);
    } catch (e) {
      setProfile(null);
      setError(describeTeacherError(e, '加载学生档案失败').message);
    } finally {
      setLoading(false);
    }
  }, [classId, studentId, days, assignmentId]);

  useEffect(() => {
    if (open) {
      setViewMode('list');
      void load();
    }
  }, [open, load]);

  const dname = profile?.student?.display_name || studentName || studentId;

  const handleGraphAction = useCallback((action: KnowledgeGraphAction) => {
    if (action.type === 'prereq' || action.type === 'practice' || action.type === 'adaptive_quiz') {
      setPretestTarget({ kpId: action.kpId, kpName: action.label });
      setPretestOpen(true);
      return;
    }
    onOpenAttempts(studentId, dname, action.label);
  }, [dname, onOpenAttempts, studentId]);

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        width={920}
        title={
          <Space size={8}>
            <SolutionOutlined />
            <span>个人学情档案 · {dname}</span>
            {profile?.class?.name && <Tag color="blue">{profile.class.name}</Tag>}
          </Space>
        }
        extra={
          <Space size={8}>
            <Button size="small" icon={<ExperimentOutlined />} onClick={() => {
              setPretestTarget({});
              setPretestOpen(true);
            }}>
              发起现场补测
            </Button>
            <Button size="small" onClick={() => onOpenAttempts(studentId, dname)}>
              查看全部答卷/改判
            </Button>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} loading={loading}>
              刷新
            </Button>
          </Space>
        }
      >
        {loading && !profile ? (
          <Spin />
        ) : error ? (
          <Alert type="error" showIcon message={error} />
        ) : !profile ? (
          <Empty description="暂无档案数据" />
        ) : (
          <div data-testid="student-profile-drawer">
            {/* 单行清爽核心摘要条（把原 4 张独立大卡 + 蓝色警告条收进一条柔和摘要，让考点与图谱直接进入第一视野） */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 10,
                padding: '10px 14px',
                marginBottom: 12,
                background: 'var(--color-bg-subtle)',
                border: '1px solid var(--color-border)',
                borderRadius: 10,
                fontSize: 13,
              }}
            >
              <Space size={24} wrap align="center">
                <div>
                  <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>合并得分率</div>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 5 }}>
                    <strong style={{ fontSize: 19, fontVariantNumeric: 'tabular-nums', color: 'var(--color-text)' }}>
                      {profile.summary.score_rate == null ? '—' : `${(profile.summary.score_rate * 100).toFixed(1)}%`}
                    </strong>
                    {profile.summary.full_score > 0 && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {profile.summary.earned_score}/{profile.summary.full_score} 分
                      </Text>
                    )}
                  </div>
                </div>
                <div style={{ borderLeft: '1px solid var(--color-border-light)', paddingLeft: 18 }}>
                  <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>失分发现</div>
                  <strong style={{ fontSize: 19, fontVariantNumeric: 'tabular-nums', color: profile.summary.finding_count > 0 ? '#d97706' : 'var(--color-text)' }}>
                    {profile.summary.finding_count} <span style={{ fontSize: 12, fontWeight: 400 }}>条</span>
                  </strong>
                </div>
                <div style={{ borderLeft: '1px solid var(--color-border-light)', paddingLeft: 18 }}>
                  <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>现场补测（非正式）</div>
                  <strong style={{ fontSize: 19, fontVariantNumeric: 'tabular-nums', color: 'var(--color-primary)' }}>
                    {profile.summary.practice_count} <span style={{ fontSize: 12, fontWeight: 400 }}>条</span>
                  </strong>
                </div>
              </Space>
              <Tooltip title={profile.summary.separation_note}>
                <Text type="secondary" style={{ fontSize: 12, cursor: 'help' }}>
                  <QuestionCircleOutlined /> 正式成绩与练习分离
                </Text>
              </Tooltip>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
              <Segmented
                value={viewMode}
                onChange={(v) => setViewMode(v as 'list' | 'graph')}
                options={[
                  { value: 'list', label: <Space size={6}><UnorderedListOutlined />四分区档案</Space> },
                  { value: 'graph', label: <Space size={6}><NodeIndexOutlined />认知图谱视图</Space> },
                ]}
              />
              <Text type="secondary" style={{ fontSize: 12 }}>
                {viewMode === 'graph'
                  ? '单生视角叠加真实掌握度、BKT/FSRS 与前置溯因；点击节点可直达原答卷或发起现场补测'
                  : '点击知识点「看原答卷」将按知识点筛选答卷与步骤 diff'}
              </Text>
            </div>

            {viewMode === 'graph' ? (
              <div className="tf-profile-section" data-testid="student-profile-graph">
                {profile.course?.subject_id ? (
                  <React.Suspense fallback={<Card size="small"><Spin tip="正在加载学生认知图谱…" /></Card>}>
                    <KnowledgeGraph
                      subjectId={profile.course.subject_id}
                      mode="student"
                      classId={classId}
                      studentId={studentId}
                      compact
                      onAction={handleGraphAction}
                    />
                  </React.Suspense>
                ) : (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前课程尚未绑定学科知识库" />
                )}
              </div>
            ) : (
              <>
            {/* 分区一：当前考点表现 */}
            <Card size="small" title="① 当前考点表现" className="tf-profile-section">
              {profile.knowledge_points.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前范围内暂无作答记录（不按 0 分处理）" />
              ) : (
                <Table
                  rowKey={(r) => r.knowledge_point_id || r.knowledge_point}
                  size="small"
                  pagination={false}
                  dataSource={profile.knowledge_points}
                  columns={[
                    { title: '知识点', dataIndex: 'knowledge_point' },
                    {
                      title: '得分 / 满分',
                      width: 120,
                      render: (_: unknown, r) => (r.full_score > 0 ? `${r.earned_score} / ${r.full_score}` : '—'),
                    },
                    {
                      title: '得分率',
                      width: 90,
                      render: (_: unknown, r) => (r.score_rate == null ? '—' : `${(r.score_rate * 100).toFixed(1)}%`),
                    },
                    {
                      title: '状态',
                      width: 100,
                      render: (_: unknown, r) => <Tag color={STATUS_TAG[r.status] || 'default'}>{r.status}</Tag>,
                    },
                    {
                      title: '操作',
                      width: 160,
                      render: (_: unknown, r) => (
                        <Space size={0}>
                          <Button size="small" type="link" onClick={() => onOpenAttempts(studentId, dname, r.knowledge_point)}>
                            看原答卷
                          </Button>
                          <Button
                            size="small"
                            type="link"
                            onClick={() => {
                              setPretestTarget({ kpId: r.knowledge_point_id, kpName: r.knowledge_point });
                              setPretestOpen(true);
                            }}
                          >
                            现场补测
                          </Button>
                        </Space>
                      ),
                    },
                  ]}
                />
              )}
            </Card>

            {/* 分区二：历次正式作业成绩 */}
            <Card size="small" title="② 历次正式作业成绩" className="tf-profile-section">
              {profile.history.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无已发布的班级作业" />
              ) : (
                <Table
                  rowKey="assignment_id"
                  size="small"
                  pagination={false}
                  dataSource={profile.history}
                  columns={[
                    {
                      title: '作业 / 测验',
                      render: (_: unknown, r) => (
                        <Space size={6}>
                          <span>{r.title}</span>
                          {r.purpose === 'remedial' && <Tag color="purple">补弱任务</Tag>}
                        </Space>
                      ),
                    },
                    { title: '发布日期', dataIndex: 'date', width: 110 },
                    {
                      title: '本人得分率',
                      width: 120,
                      render: (_: unknown, r) => (
                        r.student_rate == null
                          ? <Tag>无有效记录</Tag>
                          : `${(r.student_rate * 100).toFixed(1)}% (${r.student_score}/${r.student_full})`
                      ),
                    },
                    {
                      title: '班级得分率',
                      width: 100,
                      render: (_: unknown, r) => (r.class_rate == null ? '—' : `${(r.class_rate * 100).toFixed(1)}%`),
                    },
                    {
                      title: '未作答 / 待评',
                      width: 110,
                      render: (_: unknown, r) => `${r.unanswered_count} / ${r.pending_count}`,
                    },
                  ]}
                />
              )}
              {profile.history.length > 1 && (
                <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 6 }}>
                  注：不同作业覆盖题目范围可能不同，不直接跨作业得出进退步结论。
                </Text>
              )}
            </Card>

            {/* 分区三：下一步安排 */}
            <Card size="small" title="③ 下一步安排" className="tf-profile-section">
              <List
                size="small"
                dataSource={profile.next_actions}
                renderItem={(item) => <List.Item>{item}</List.Item>}
              />
            </Card>

            {/* 分区四：练习记录（与正式成绩分离） */}
            <Card
              size="small"
              title={<Space><Title level={5} style={{ margin: 0 }}>④ 练习记录（现场补测）</Title><Tag color="cyan">不计入正式成绩</Tag></Space>}
              data-testid="student-profile-practice"
            >
              {profile.practice_records.length === 0 ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无现场补测练习记录" />
              ) : (
                <List
                  size="small"
                  dataSource={profile.practice_records}
                  renderItem={(rec) => (
                    <List.Item>
                      <List.Item.Meta
                        title={
                          <Space size={6} wrap>
                            <Tag color={rec.judge_kind === 'correct' ? 'success' : rec.judge_kind === 'manual' ? 'warning' : 'error'}>
                              {JUDGE_LABELS[rec.judge_kind] || rec.judge_kind}
                            </Tag>
                            {rec.knowledge_point_name && <Tag color="blue">{rec.knowledge_point_name}</Tag>}
                            <Text type="secondary" style={{ fontSize: 12 }}>{formatTime(rec.created_at)}</Text>
                          </Space>
                        }
                        description={
                          <div style={{ fontSize: 12 }}>
                            {rec.supports && <div>{rec.supports}</div>}
                            {rec.follow_up && <div style={{ color: 'var(--color-text-secondary)' }}>建议：{rec.follow_up}</div>}
                          </div>
                        }
                      />
                    </List.Item>
                  )}
                />
              )}
            </Card>
              </>
            )}
          </div>
        )}
      </Drawer>

      <LivePretestModal
        open={pretestOpen}
        classId={classId}
        studentId={studentId}
        studentName={dname}
        assignmentId={assignmentId}
        knowledgePointId={pretestTarget.kpId}
        knowledgePointName={pretestTarget.kpName}
        questionId={pretestTarget.questionId}
        onClose={() => setPretestOpen(false)}
        onSaved={() => void load()}
      />
    </>
  );
};

export default StudentProfileDrawer;
