import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert, Badge, Button, Card, Col, Input, List, Progress, Row, Segmented, Select, Space,
  Table, Tabs, Tag, Tooltip, Typography, message,
} from 'antd';
import {
  ApiOutlined, BookOutlined, BulbOutlined, ClockCircleOutlined, EditOutlined,
  ExperimentOutlined, FileTextOutlined, FormOutlined, MessageOutlined, ReloadOutlined,
  RightOutlined, RobotOutlined, SettingOutlined, UnorderedListOutlined, UserOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type { EChartsOption } from 'echarts';
import { AuthUser, isLoggedIn, me, updateProfile, uploadAvatar } from '../api/auth';
import {
  StudentFeedbackPoint, StudentFeedbackSummary, WrongQuestion,
  getQuizStats, getStudentFeedback, getWrongQuestions,
} from '../api/student';
import { listArtifacts } from '../api/tutor';
import { MemoryItem, getEffectiveMemory } from '../api/planAgent';
import { useCourse } from '../context/CourseContext';
import { useAuth } from '../context/AuthContext';
import UserAvatar from '../components/UserAvatar';
import { EmptyBlock, ErrorAlert, LoadingBlock, formatTime } from '../components/Teacher/common';
import PersonalizationSettings from '../components/PersonalizationSettings';
import SystemStatusPanel from '../components/SystemStatusPanel';
import EChart from '../components/EChart';

const KnowledgeGraph = React.lazy(() => import('../components/KnowledgeGraph'));

const { Text, Title } = Typography;

interface QuizStats {
  total_attempts: number;
  correct: number;
  wrong: number;
  pending_self_eval: number;
  accuracy: number | null;
}

interface ArtifactItem {
  id: string;
  kind: string;
  kind_label?: string;
  title: string;
  updated_at?: string;
  edited?: boolean;
  stale?: boolean;
}

const ROLE_LABEL: Record<string, string> = { student: '学生', teacher: '教师', admin: '管理员' };

const MEMORY_SOURCE: Record<string, string> = {
  explicit_user: '我明确设置',
  inferred: '系统推断',
  teacher: '教师设定',
  curriculum: '课程资料确认',
};

const STAGE_COLOR: Record<string, string> = {
  weak: 'error',
  forgetting: 'warning',
  developing: 'processing',
  consolidated: 'success',
  pending: 'default',
};

/**
 * 个人学情首页（登录默认首屏）
 *
 * 宽屏模块化布局：
 * - 顶部轻量工具条：身份 + 学科切换 + 时间范围 + 直达 AI 伴学/设置
 * - 首屏总览带：左（一句话诊断与首要行动）+ 右（4 项核心学情指标）
 * - 4 个清晰模块标签：学情诊断 / 知识图谱 / 错题与成果 / 账号与偏好，避免无止境纵向堆叠
 */
const ProfilePage: React.FC = () => {
  const navigate = useNavigate();
  const { refreshUser } = useAuth();
  const { currentSubjectId, subjects, courses, select, selectSubject } = useCourse();
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [days, setDays] = useState(30);
  const [activeTab, setActiveTab] = useState('overview');
  const [feedView, setFeedView] = useState<'focus' | 'kps'>('focus');
  const [chartView, setChartView] = useState<'trend' | 'causes'>('trend');
  const [feedExpanded, setFeedExpanded] = useState(false);
  const [teacherExpanded, setTeacherExpanded] = useState(false);
  const [kpFilter, setKpFilter] = useState<'all' | 'focus' | 'strong'>('all');

  const [user, setUser] = useState<AuthUser | null>(null);
  const [userLoading, setUserLoading] = useState(true);

  const [feedback, setFeedback] = useState<StudentFeedbackSummary | null>(null);
  const [quizStats, setQuizStats] = useState<QuizStats | null>(null);
  const [wrongs, setWrongs] = useState<WrongQuestion[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);

  const loggedIn = isLoggedIn();

  const loadUser = useCallback(async () => {
    if (!isLoggedIn()) { setUser(null); setUserLoading(false); return; }
    setUserLoading(true);
    try {
      const res = await me();
      setUser(res?.data ?? null);
    } catch {
      setUser(null);
    } finally {
      setUserLoading(false);
    }
  }, []);

  const loadData = useCallback(async () => {
    if (!isLoggedIn() || !currentSubjectId) {
      setFeedback(null); setQuizStats(null);
      setWrongs([]); setArtifacts([]); setMemories([]);
      setDataError(null); setDataLoading(false);
      return;
    }
    setDataLoading(true);
    setDataError(null);
    const [fb, q, w, a, mem] = await Promise.allSettled([
      getStudentFeedback(currentSubjectId, days),
      getQuizStats(currentSubjectId),
      getWrongQuestions(currentSubjectId),
      listArtifacts(currentSubjectId),
      getEffectiveMemory(currentSubjectId),
    ]);
    if (fb.status === 'fulfilled') setFeedback(fb.value?.data ?? null);
    if (q.status === 'fulfilled') setQuizStats((q.value?.data as QuizStats) ?? null);
    if (w.status === 'fulfilled') setWrongs(w.value?.data ?? []);
    if (a.status === 'fulfilled') setArtifacts(Array.isArray(a.value) ? a.value as ArtifactItem[] : []);
    if (mem.status === 'fulfilled') setMemories(mem.value?.data?.items ?? []);
    if ([fb, q, w, a, mem].every((r) => r.status === 'rejected')) {
      setDataError('学习数据加载失败，请稍后重试');
    }
    setDataLoading(false);
  }, [currentSubjectId, days]);

  useEffect(() => { loadUser(); }, [loadUser]);
  useEffect(() => { loadData(); }, [loadData]);

  // 切换学科或时间周期时折叠回精简重点流，避免一次性摊开过多内容
  useEffect(() => {
    setFeedExpanded(false);
  }, [currentSubjectId, days]);

  const jumpStudy = useCallback((
    kp: string,
    action: 'explain' | 'practice' | 'prereq' | 'review' | 'adaptive_quiz' | 'plan',
    nodeId?: string | null,
  ) => {
    if (!currentSubjectId) return;
    const qs = new URLSearchParams();
    qs.set('subject', currentSubjectId);
    if (kp) qs.set('kp', kp);
    if (nodeId) qs.set('node', nodeId);
    qs.set('action', action);
    navigate(`/student?${qs.toString()}`);
  }, [currentSubjectId, navigate]);

  const handleSubjectChange = (sid: string) => {
    const course = courses.find((c) => c.subject_id === sid);
    if (course) select(course.course_id);
    else selectSubject(sid);
  };

  const trendOption = useMemo<EChartsOption>(() => {
    const rows = feedback?.progress?.daily_trend || [];
    return {
      tooltip: { trigger: 'axis' },
      legend: { bottom: 0, textStyle: { fontSize: 11 } },
      grid: { left: 36, right: 40, top: 20, bottom: 32 },
      xAxis: { type: 'category', data: rows.map((r) => r.date.slice(5)), axisLabel: { fontSize: 11 } },
      yAxis: [
        { type: 'value', name: '题次', minInterval: 1, nameTextStyle: { fontSize: 11 } },
        { type: 'value', name: '正确率', min: 0, max: 100, nameTextStyle: { fontSize: 11 }, axisLabel: { formatter: '{value}%', fontSize: 11 } },
      ],
      series: [
        {
          name: '作答次数',
          type: 'bar',
          barMaxWidth: 20,
          itemStyle: { color: '#93c5fd', borderRadius: [3, 3, 0, 0] },
          data: rows.map((r) => r.attempts),
        },
        {
          name: '正确率%',
          type: 'line',
          yAxisIndex: 1,
          smooth: true,
          symbolSize: 6,
          itemStyle: { color: '#059669' },
          lineStyle: { width: 2.2, color: '#059669' },
          data: rows.map((r) => (r.accuracy == null ? null : Math.round(r.accuracy * 100))),
        },
      ],
    };
  }, [feedback?.progress?.daily_trend]);

  const errorCauseOption = useMemo<EChartsOption>(() => {
    const causes = feedback?.error_causes || [];
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      grid: { left: 78, right: 36, top: 8, bottom: 16 },
      xAxis: { type: 'value', minInterval: 1 },
      yAxis: { type: 'category', data: causes.map((c) => c.label).reverse(), axisLabel: { fontSize: 12 } },
      series: [{
        type: 'bar',
        barMaxWidth: 18,
        itemStyle: { color: '#f97316', borderRadius: [0, 4, 4, 0] },
        label: {
          show: true,
          position: 'right',
          formatter: (p: any) => {
            const c = causes[causes.length - 1 - p.dataIndex];
            return c ? `${c.count}次 (${Math.round(c.ratio * 100)}%)` : '';
          },
          fontSize: 11,
        },
        data: causes.map((c) => c.count).reverse(),
      }],
    };
  }, [feedback?.error_causes]);

  const filteredKps = useMemo(() => {
    const list = feedback?.knowledge_points || [];
    if (kpFilter === 'focus') {
      return list.filter((p) => p.stage === 'weak' || p.stage === 'forgetting' || p.stage === 'developing');
    }
    if (kpFilter === 'strong') {
      return list.filter((p) => p.stage === 'consolidated');
    }
    return list;
  }, [feedback?.knowledge_points, kpFilter]);

  if (!loggedIn) {
    return (
      <div className="app-page app-page-wide">
        <Card title={<Space><UserOutlined />个人学情</Space>}>
          <EmptyBlock description="登录后即可查看个人学情反馈、知识图谱热力、遗忘预警与学习成果。">
            <Text type="secondary">请通过顶栏头像菜单登录。</Text>
          </EmptyBlock>
        </Card>
      </div>
    );
  }

  if (userLoading) {
    return (
      <div className="app-page app-page-wide">
        <LoadingBlock tip="正在读取账号信息…" />
      </div>
    );
  }

  const displayName = user?.display_name || user?.username || '未登录';

  const saveName = async () => {
    const name = nameDraft.trim();
    if (!name) {
      message.warning('姓名不能为空');
      return;
    }
    setSavingProfile(true);
    try {
      await updateProfile(name);
      await loadUser();
      await refreshUser();
      setEditingName(false);
      message.success('姓名已更新');
    } catch (e) {
      const err = e as { response?: { data?: { message?: string } }; message?: string };
      message.error(err?.response?.data?.message || err?.message || '姓名更新失败');
    } finally {
      setSavingProfile(false);
    }
  };

  const changeAvatar = async (file: File) => {
    setSavingProfile(true);
    try {
      await uploadAvatar(file);
      await loadUser();
      await refreshUser();
      message.success('头像已更新');
    } catch (e) {
      const err = e as { message?: string };
      message.error(err?.message || '头像上传失败');
    } finally {
      setSavingProfile(false);
    }
  };

  const summary = feedback?.summary;
  const distribution = summary?.distribution;
  const evaluated = (summary?.total_points ?? 0) - (distribution?.pending ?? 0);
  const totalAttempts = quizStats?.total_attempts ?? 0;
  const accuracyText = quizStats?.accuracy == null ? '—' : Math.round(quizStats.accuracy * 100) + '%';
  const kpList = feedback?.knowledge_points || [];
  const forgettingAlerts = feedback?.forgetting_alerts || [];
  const teacherFeedback = feedback?.teacher_feedback || [];
  const pretestFeedback = feedback?.practice_pretest_feedback || [];
  const errorCauses = feedback?.error_causes || [];
  const progress = feedback?.progress;
  const accDelta = progress?.accuracy_delta;
  const hasLearningData = totalAttempts > 0 || kpList.length > 0 || wrongs.length > 0
    || teacherFeedback.length > 0 || pretestFeedback.length > 0;
  const currentSubjectName = subjects.find((s) => s.subject_id === currentSubjectId)?.name || '未选学科';

  const pretestJudgeLabel = (kind: string): string => ({
    correct: '补测通过',
    mid_wrong: '中间步骤待巩固',
    combine_wrong: '合并同类项待巩固',
    transcription_wrong: '誊写符号待留心',
    final_wrong: '最终结果待巩固',
    manual: '待继续跟进',
  }[kind] || kind);

  const renderTeacherFeedbackSection = () => {
    if (teacherFeedback.length === 0 && pretestFeedback.length === 0) {
      return (
        <div style={{ padding: '12px 4px', color: 'var(--color-text-secondary)', fontSize: 13 }}>
          暂无教师批改或现场补测建议，作业批改与课堂补测后的观察建议会自动同步到这里。
        </div>
      );
    }
    const visibleTeacher = teacherExpanded ? teacherFeedback : teacherFeedback.slice(0, 3);
    const visiblePretest = teacherExpanded ? pretestFeedback : pretestFeedback.slice(0, 2);
    const hiddenCount = Math.max(0, teacherFeedback.length - visibleTeacher.length)
      + Math.max(0, pretestFeedback.length - visiblePretest.length);
    return (
      <Space direction="vertical" size={10} style={{ width: '100%' }}>
        {visibleTeacher.length > 0 && (
          <List
            size="small"
            dataSource={visibleTeacher}
            renderItem={(item) => (
              <List.Item
                style={{ paddingInline: 2, paddingBlock: 8 }}
                actions={[
                  !item.teacher_is_correct ? (
                    <Button key="fix" size="small" type="link" style={{ padding: 0 }}
                            onClick={() => jumpStudy(item.knowledge_point, 'explain')}>
                      按评语补课
                    </Button>
                  ) : null,
                ].filter(Boolean)}
              >
                <List.Item.Meta
                  title={
                    <Space size={6} wrap>
                      <Tag color={item.teacher_is_correct ? 'success' : 'error'} style={{ margin: 0 }}>
                        教师判{item.teacher_is_correct ? '对' : '错'}
                      </Tag>
                      <Text strong style={{ fontSize: 13 }}>{item.knowledge_point}</Text>
                      {item.teacher_graded_at && (
                        <Text type="secondary" style={{ fontSize: 11 }}>{formatTime(item.teacher_graded_at)}</Text>
                      )}
                    </Space>
                  }
                  description={
                    <Text style={{ fontSize: 12.5, color: 'var(--color-text-secondary)' }}>
                      {item.teacher_reason || item.stem || '（无附加说明）'}
                    </Text>
                  }
                />
              </List.Item>
            )}
          />
        )}
        {visiblePretest.length > 0 && (
          <div style={{
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--color-bg-subtle)',
            border: '1px solid var(--color-border-light)',
          }}>
            <Space size={6} style={{ marginBottom: 4 }} wrap>
              <Text strong style={{ fontSize: 12.5 }}>现场补测观察建议</Text>
              <Tag color="cyan" style={{ margin: 0, fontSize: 11 }}>练习记录 · 不计入正式成绩</Tag>
            </Space>
            <List
              size="small"
              dataSource={visiblePretest}
              renderItem={(rec) => (
                <List.Item style={{ paddingInline: 0, paddingBlock: 6 }}>
                  <List.Item.Meta
                    title={
                      <Space size={6} wrap>
                        <Tag color={rec.judge_kind === 'correct' ? 'success' : 'warning'} style={{ margin: 0 }}>
                          {pretestJudgeLabel(rec.judge_kind)}
                        </Tag>
                        {rec.knowledge_point_name && (
                          <Tag color="geekblue" style={{ margin: 0 }}>{rec.knowledge_point_name}</Tag>
                        )}
                        {rec.created_at && (
                          <Text type="secondary" style={{ fontSize: 11 }}>{formatTime(rec.created_at)}</Text>
                        )}
                      </Space>
                    }
                    description={
                      <div style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
                        {rec.follow_up || rec.supports || '教师已记录本次课堂观察'}
                      </div>
                    }
                  />
                </List.Item>
              )}
            />
          </div>
        )}
        {(hiddenCount > 0 || teacherExpanded) && (teacherFeedback.length > 3 || pretestFeedback.length > 2) && (
          <div style={{ textAlign: 'center' }}>
            <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setTeacherExpanded((v) => !v)}>
              {teacherExpanded ? '收起部分评语' : `查看其余 ${hiddenCount} 条评语与建议`}
            </Button>
          </div>
        )}
      </Space>
    );
  };

  // 主线行动流：聚焦知识点攻坚、遗忘预警与高频错因（教师评语与趋势图表独立呈现在右侧伴随栏，职责清晰不重复）
  interface FeedEntry {
    key: string;
    tag: string;
    tagColor: string;
    accentColor: string;
    title: string;
    detail: string;
    meta?: string;
    masteryPct?: number | null;
    statLine?: string;
    retrievabilityPct?: number | null;
    primaryLabel?: string;
    onPrimary?: () => void;
    secondaryLabel?: string;
    onSecondary?: () => void;
  }

  const unifiedFeed: FeedEntry[] = (() => {
    const out: FeedEntry[] = [];
    kpList
      .filter((p) => p.stage === 'weak' || p.stage === 'developing')
      .forEach((p) => {
        const pre = p.prerequisite_diagnosis?.weak_prerequisites?.[0]?.concept;
        const pct = p.mastery_level == null ? null : Math.round(p.mastery_level * 100);
        const isWeak = p.stage === 'weak';
        out.push({
          key: `kp-${p.knowledge_point_id || p.knowledge_point}`,
          tag: isWeak ? '薄弱攻坚' : '巩固中',
          tagColor: isWeak ? 'error' : 'geekblue',
          accentColor: isWeak ? '#ef4444' : '#6366f1',
          title: p.knowledge_point,
          meta: pre ? `前置缺口：${pre}` : undefined,
          detail: pre
            ? `前置概念「${pre}」尚不稳固，建议先补前置再攻克本题型`
            : isWeak
              ? '当前掌握度偏低，建议先精讲关键步骤再做 2 道变式题巩固'
              : '已有基础但尚未完全稳固，适合通过针对性练习拉高稳定度',
          masteryPct: pct,
          statLine: `独立对 ${p.correct_count} · 错 ${p.wrong_count}`,
          retrievabilityPct: p.retrievability != null ? Math.round(p.retrievability * 100) : null,
          primaryLabel: pre ? `先补「${pre}」` : 'AI 精讲',
          onPrimary: () => jumpStudy(pre || p.knowledge_point, pre ? 'prereq' : 'explain'),
          secondaryLabel: '定制练',
          onSecondary: () => jumpStudy(p.knowledge_point, 'adaptive_quiz'),
        });
      });

    forgettingAlerts.forEach((a) => {
      const retPct = a.retrievability != null ? Math.round(a.retrievability * 100) : null;
      out.push({
        key: `fg-${a.knowledge_point}`,
        tag: a.overdue ? '已到期复测' : '遗忘预警',
        tagColor: 'warning',
        accentColor: '#f59e0b',
        title: a.knowledge_point,
        meta: a.due_date ? `复测日 ${a.due_date}` : undefined,
        detail: '已接近艾宾浩斯遗忘临界点，趁还记得住花 3 分钟做 1–2 题复测即可大幅拉长记忆间隔',
        retrievabilityPct: retPct,
        primaryLabel: '立即复测',
        onPrimary: () => jumpStudy(a.knowledge_point, 'review'),
      });
    });

    if (errorCauses.length > 0) {
      const topCause = errorCauses[0];
      out.push({
        key: `ec-${topCause.code}`,
        tag: `高频错因 · ${topCause.label}`,
        tagColor: 'orange',
        accentColor: '#f97316',
        title: `近期占比 ${Math.round(topCause.ratio * 100)}%（共 ${topCause.count} 次）`,
        detail: topCause.advice || '建议结合错题本重点复盘这一类失误。',
        primaryLabel: '查看错因分布',
        onPrimary: () => setChartView('causes'),
      });
    }
    return out;
  })();

  const visibleFeed = feedExpanded ? unifiedFeed : unifiedFeed.slice(0, 5);
  const teacherNoticeCount = teacherFeedback.length + pretestFeedback.length;

  const actionBtnText = (kind?: string): string => {
    if (kind === 'prereq') return '先补前置';
    if (kind === 'review') return '立即复测';
    if (kind === 'explain') return 'AI 精讲';
    return '立即巩固练习';
  };

  // 与知识图谱热力及知识点明细完全一致的四色体系（统一复用知学设计令牌）
  const distItems = distribution ? [
    { key: 'strong', label: '掌握较好', count: distribution.strong, dot: '#10b981', bg: '#ecfdf5', border: '#a7f3d0', text: '#047857', filter: 'strong' as const },
    { key: 'medium', label: '巩固中', count: distribution.medium, dot: '#6366f1', bg: '#eef2ff', border: '#c7d2fe', text: '#4338ca', filter: 'focus' as const },
    { key: 'weak', label: '薄弱', count: distribution.weak, dot: '#ef4444', bg: '#fef2f2', border: '#fecaca', text: '#b91c1c', filter: 'focus' as const },
    { key: 'pending', label: '待评估', count: distribution.pending, dot: '#737d8f', bg: '#f7f8fa', border: '#e3e6eb', text: '#556074', filter: 'all' as const },
  ] : [];

  const diagTone = (() => {
    if ((feedback?.root_causes?.length || 0) > 0 || (distribution?.weak || 0) > 0) {
      return { bg: '#fef2f2', border: '#fecaca', accent: '#ef4444', text: '#991b1b', sub: '#b91c1c', badge: '需优先巩固' };
    }
    if (forgettingAlerts.length > 0) {
      return { bg: '#fffbeb', border: '#fde68a', accent: '#f59e0b', text: '#92400e', sub: '#b45309', badge: '遗忘预警' };
    }
    if ((distribution?.strong || 0) > 0) {
      return { bg: '#ecfdf5', border: '#a7f3d0', accent: '#10b981', text: '#065f46', sub: '#047857', badge: '状态良好' };
    }
    return { bg: '#eef2ff', border: '#c7d2fe', accent: '#4f46e5', text: '#3730a3', sub: '#4338ca', badge: '巩固推进中' };
  })();

  return (
    <div className="app-page app-page-wide">
      {/* 顶部紧凑工具条：身份 + 学科选择 + 周期 + 一键跳转 */}
      <Card size="small" styles={{ body: { padding: '12px 16px' } }} style={{ marginBottom: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <Space size={12} align="center" wrap>
            <Tooltip title="点击更换头像">
              <span>
                <UserAvatar user={user} size={42} onClick={() => avatarInputRef.current?.click()} />
              </span>
            </Tooltip>
            <input
              ref={avatarInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void changeAvatar(file);
              }}
            />
            <div>
              <Space size={6} align="center" wrap>
                <Title level={4} style={{ margin: 0, fontSize: 17, lineHeight: 1.3 }}>
                  {displayName} 的个人学情
                </Title>
                <Tag
                  color={user?.role === 'admin' ? 'gold' : undefined}
                  style={user?.role === 'admin' ? { margin: 0 } : {
                    margin: 0,
                    background: 'var(--color-primary-50)',
                    borderColor: 'var(--color-primary-200)',
                    color: 'var(--color-primary)',
                  }}
                >
                  {ROLE_LABEL[user?.role || 'student'] || '学生'}
                </Tag>
              </Space>
              <div>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  当前学科：{currentSubjectName} · 真实作答、图谱溯因与遗忘曲线统一汇总
                </Text>
              </div>
            </div>
          </Space>

          <Space size={8} wrap>
            <Select
              style={{ width: 200 }}
              placeholder={subjects.length ? '选择学科' : '还没有学科'}
              value={currentSubjectId || undefined}
              onChange={handleSubjectChange}
              options={subjects.map((s) => ({ value: s.subject_id, label: s.name }))}
              notFoundContent="先加入或创建课程"
            />
            <Segmented
              size="middle"
              value={days}
              onChange={(v) => setDays(v as number)}
              options={[
                { label: '7天', value: 7 },
                { label: '30天', value: 30 },
                { label: '90天', value: 90 },
              ]}
            />
            <Button type="primary" icon={<RobotOutlined />} onClick={() => navigate('/student')}>
              进入 AI 伴学
            </Button>
            <Tooltip title="刷新数据">
              <Button icon={<ReloadOutlined />} onClick={loadData} loading={dataLoading} />
            </Tooltip>
            <Tooltip title="系统设置">
              <Button icon={<SettingOutlined />} onClick={() => navigate('/settings')} />
            </Tooltip>
          </Space>
        </div>
      </Card>

      {dataError && <div style={{ marginBottom: 12 }}><ErrorAlert message={dataError} onRetry={loadData} /></div>}

      {dataLoading ? (
        <Card><LoadingBlock tip="正在汇总学情反馈…" /></Card>
      ) : !currentSubjectId ? (
        <Card>
          <EmptyBlock description="还没有选择学科。先加入课程或上传个人资料，学情反馈与知识图谱会自动生效。">
            <Space>
              <Button type="primary" onClick={() => navigate('/student/materials')}>去资料库 / 课程</Button>
              <Button onClick={() => navigate('/student')}>去 AI 伴学</Button>
            </Space>
          </EmptyBlock>
        </Card>
      ) : (
        <>
          {/* 第 1 层：统一首屏主卡（左：此刻最值得先做与攻克顺序｜右：紧凑 2×2 掌握快照与占比条，不散成多块也不留空） */}
          <Card
            size="small"
            style={{ marginBottom: 14 }}
            styles={{ body: { padding: '16px 20px' } }}
          >
            {!hasLearningData ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
                <div>
                  <Text strong style={{ fontSize: 15 }}>还没有作答记录</Text>
                  <div style={{ marginTop: 4 }}>
                    <Text type="secondary" style={{ fontSize: 13 }}>
                      去「AI 伴学」提一个问题或做 2 道练习题，这里就会按轻重缓急为你整理学习反馈。
                    </Text>
                  </div>
                </div>
                <Button type="primary" onClick={() => navigate('/student')}>开始学习</Button>
              </div>
            ) : (
              <Row gutter={[20, 14]} align="middle">
                {/* 左侧主焦点：结论 + 行动 + 攻克顺序 */}
                <Col xs={24} lg={14}>
                  <Space direction="vertical" size={10} style={{ width: '100%' }}>
                    <div>
                      <Space size={8} align="center" style={{ marginBottom: 6 }} wrap>
                        <BulbOutlined style={{ color: 'var(--color-primary)' }} />
                        <Text type="secondary" style={{ fontSize: 12, fontWeight: 600 }}>此刻最值得先做</Text>
                        <span style={{
                          fontSize: 11, fontWeight: 600, padding: '1px 8px', borderRadius: 99,
                          background: diagTone.bg, color: diagTone.sub, border: `1px solid ${diagTone.border}`,
                        }}>
                          {diagTone.badge}
                        </span>
                      </Space>
                      <div style={{ fontSize: 16.5, fontWeight: 650, color: 'var(--color-text)', lineHeight: 1.45 }}>
                        {feedback?.headline || '按当前节奏稳步巩固中'}
                      </div>
                      {feedback?.next_action?.reason && (
                        <div style={{ fontSize: 13, color: 'var(--color-text-secondary)', marginTop: 4 }}>
                          {feedback.next_action.reason}
                        </div>
                      )}
                    </div>

                    <Space size={8} wrap>
                      {feedback?.next_action && (
                        <Button
                          type="primary"
                          onClick={() => jumpStudy(
                            feedback.next_action!.concept,
                            (feedback.next_action!.kind as 'explain' | 'practice' | 'prereq' | 'review') || 'practice',
                          )}
                        >
                          {actionBtnText(feedback.next_action.kind)}
                        </Button>
                      )}
                      <Button
                        icon={<FormOutlined />}
                        onClick={() => jumpStudy(
                          feedback?.learning_chain?.[0]?.concept
                          || feedback?.next_action?.concept
                          || kpList[0]?.knowledge_point
                          || '',
                          'adaptive_quiz',
                        )}
                      >
                        定制练题
                      </Button>
                      <Button
                        icon={<RobotOutlined />}
                        onClick={() => jumpStudy('', 'plan')}
                      >
                        学习规划
                      </Button>
                    </Space>

                    {(feedback?.learning_chain?.length || 0) > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: 12, paddingTop: 2 }}>
                        <Text type="secondary">建议顺序：</Text>
                        {feedback!.learning_chain!.map((step, idx) => (
                          <React.Fragment key={step.step_no}>
                            {idx > 0 && <RightOutlined style={{ fontSize: 10, color: 'var(--color-text-faint)' }} />}
                            <Tooltip title={`${step.reason}（点击立即执行：${step.action_label}）`}>
                              <button
                                type="button"
                                onClick={() => jumpStudy(step.concept, (step.action as any) || 'explain', step.node_id)}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 5,
                                  padding: '2px 10px',
                                  borderRadius: 99,
                                  border: '1px solid var(--color-border)',
                                  background: 'var(--color-bg-subtle)',
                                  color: 'var(--color-text)',
                                  cursor: 'pointer',
                                  fontSize: 12,
                                }}
                              >
                                <span style={{ color: 'var(--color-primary)', fontWeight: 600 }}>{step.step_no}.</span>
                                <span>{step.concept}</span>
                              </button>
                            </Tooltip>
                          </React.Fragment>
                        ))}
                      </div>
                    )}
                  </Space>
                </Col>

                {/* 右侧统一快照面板（一个整体面板内含 2×2 核心数字 + 掌握分布进度条） */}
                <Col xs={24} lg={10}>
                  <div
                    style={{
                      padding: '12px 14px',
                      borderRadius: 10,
                      background: 'var(--color-bg-subtle)',
                      border: '1px solid var(--color-border-light)',
                    }}
                  >
                    <Row gutter={[12, 10]}>
                      <Col span={12}>
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>近 {days} 天正确率</div>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 2 }}>
                          <span style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--color-text)' }}>
                            {accuracyText}
                          </span>
                          <span style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>
                            作答 {totalAttempts} 次
                          </span>
                        </div>
                        {accDelta != null && (
                          <Tag color={accDelta >= 0 ? 'success' : 'error'} style={{ marginTop: 3, marginInlineEnd: 0, fontSize: 11 }}>
                            近7天 {accDelta >= 0 ? '+' : ''}{Math.round(accDelta * 100)}%
                          </Tag>
                        )}
                      </Col>
                      <Col span={12} style={{ borderLeft: '1px solid var(--color-border-light)', paddingLeft: 12 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>已评估知识点</div>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, marginTop: 2 }}>
                          <span style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--color-text)' }}>
                            {evaluated}
                          </span>
                          <span style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
                            / {summary?.total_points ?? 0}
                          </span>
                        </div>
                      </Col>
                      <Col span={12} style={{ borderTop: '1px solid var(--color-border-light)', paddingTop: 8 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>复测转对</div>
                        <div style={{ fontSize: 17, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--color-success-text)', marginTop: 1 }}>
                          {progress?.recovered_questions ?? 0} <span style={{ fontSize: 12, fontWeight: 400 }}>题</span>
                        </div>
                      </Col>
                      <Col
                        span={12}
                        style={{ borderTop: '1px solid var(--color-border-light)', borderLeft: '1px solid var(--color-border-light)', paddingTop: 8, paddingLeft: 12, cursor: 'pointer' }}
                        onClick={() => setActiveTab('assets')}
                      >
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>待清错题</div>
                        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 1 }}>
                          <span style={{ fontSize: 17, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: wrongs.length > 0 ? '#d97706' : 'var(--color-text)' }}>
                            {wrongs.length} <span style={{ fontSize: 12, fontWeight: 400 }}>道</span>
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--color-primary)' }}>查看 →</span>
                        </div>
                      </Col>
                    </Row>

                    {distItems.length > 0 && (() => {
                      const totalDist = distItems.reduce((acc, it) => acc + it.count, 0) || 1;
                      return (
                        <div style={{ marginTop: 10, paddingTop: 9, borderTop: '1px solid var(--color-border-light)' }}>
                          <div
                            style={{
                              display: 'flex',
                              height: 6,
                              borderRadius: 99,
                              overflow: 'hidden',
                              background: 'var(--color-border-light)',
                              marginBottom: 8,
                            }}
                          >
                            {distItems.filter((it) => it.count > 0).map((it) => (
                              <div
                                key={it.key}
                                title={`${it.label} ${it.count}`}
                                style={{
                                  width: `${(it.count / totalDist) * 100}%`,
                                  background: it.dot,
                                  transition: 'width 0.3s ease',
                                }}
                              />
                            ))}
                          </div>
                          <Space size={5} wrap>
                            {distItems.map((item) => (
                              <button
                                key={item.key}
                                type="button"
                                onClick={() => { setActiveTab('overview'); setFeedView('kps'); setKpFilter(item.filter); }}
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                  padding: '1px 7px',
                                  borderRadius: 99,
                                  background: item.bg,
                                  border: `1px solid ${item.border}`,
                                  color: item.text,
                                  fontSize: 11.5,
                                  fontWeight: item.count > 0 ? 600 : 400,
                                  opacity: item.count > 0 ? 1 : 0.65,
                                  cursor: 'pointer',
                                }}
                              >
                                <span style={{ width: 6, height: 6, borderRadius: '50%', background: item.dot }} />
                                <span>{item.label} {item.count}</span>
                              </button>
                            ))}
                          </Space>
                        </div>
                      );
                    })()}
                  </div>
                </Col>
              </Row>
            )}
          </Card>

          {/* 第 2 层：清晰 4 视角（学情反馈 = 左主线行动流 + 右伴随动态/走势栏，有节奏不稀疏也不拼盘） */}
          <Card size="small" styles={{ body: { padding: '8px 18px 18px' } }}>
            <Tabs
              activeKey={activeTab}
              onChange={setActiveTab}
              items={[
                {
                  key: 'overview',
                  label: (
                    <Space size={6}>
                      <ExperimentOutlined />
                      <span>学情反馈</span>
                    </Space>
                  ),
                  children: (
                    <Row gutter={[18, 16]} align="top">
                      {/* 左侧主线（15/24）：重点反馈流 / 全部知识点 */}
                      <Col xs={24} lg={15}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
                          <Segmented
                            value={feedView}
                            onChange={(v) => setFeedView(v as 'focus' | 'kps')}
                            options={[
                              {
                                value: 'focus',
                                label: (
                                  <Space size={5}>
                                    <BulbOutlined />
                                    <span>重点反馈</span>
                                    {unifiedFeed.length > 0 && <Badge count={unifiedFeed.length} color="#4f46e5" size="small" />}
                                  </Space>
                                ),
                              },
                              {
                                value: 'kps',
                                label: (
                                  <Space size={5}>
                                    <UnorderedListOutlined />
                                    <span>全部知识点 ({kpList.length})</span>
                                  </Space>
                                ),
                              },
                            ]}
                          />
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            {feedView === 'focus'
                              ? '按轻重缓急排序，逐项攻克'
                              : '完整知识点掌握度与记忆保持率'}
                          </Text>
                        </div>

                        {feedView === 'focus' && (
                          unifiedFeed.length === 0 ? (
                            <EmptyBlock description="当前没有需要紧急处理的薄弱项或预警，保持正常学习节奏即可。" />
                          ) : (
                            <Space direction="vertical" size={10} style={{ width: '100%' }}>
                              {visibleFeed.map((item) => (
                                <div
                                  key={item.key}
                                  style={{
                                    padding: '12px 15px',
                                    borderRadius: 10,
                                    border: '1px solid var(--color-border-light)',
                                    borderLeft: `3px solid ${item.accentColor}`,
                                    background: 'var(--color-bg-card)',
                                  }}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                                    <Space size={8} wrap>
                                      <Tag color={item.tagColor} style={{ margin: 0 }}>{item.tag}</Tag>
                                      <Text strong style={{ fontSize: 14.5 }}>{item.title}</Text>
                                      {item.meta && (
                                        <Text type="secondary" style={{ fontSize: 11.5 }}>{item.meta}</Text>
                                      )}
                                    </Space>
                                    <Space size={4} wrap>
                                      {item.primaryLabel && item.onPrimary && (
                                        <Button size="small" type="primary" ghost onClick={item.onPrimary}>
                                          {item.primaryLabel}
                                        </Button>
                                      )}
                                      {item.secondaryLabel && item.onSecondary && (
                                        <Button size="small" type="link" style={{ paddingInline: 6 }} onClick={item.onSecondary}>
                                          {item.secondaryLabel}
                                        </Button>
                                      )}
                                    </Space>
                                  </div>

                                  <div style={{ fontSize: 13, color: 'var(--color-text-secondary)', marginTop: 6, lineHeight: 1.5 }}>
                                    {item.detail}
                                  </div>

                                  {(item.masteryPct != null || item.statLine || item.retrievabilityPct != null) && (
                                    <div
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        flexWrap: 'wrap',
                                        gap: 14,
                                        marginTop: 9,
                                        paddingTop: 8,
                                        borderTop: '1px dashed var(--color-border-light)',
                                        fontSize: 12,
                                        color: 'var(--color-text-secondary)',
                                      }}
                                    >
                                      {item.masteryPct != null && (
                                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                                          <span>掌握度</span>
                                          <Progress
                                            percent={item.masteryPct}
                                            size="small"
                                            style={{ width: 96, marginBottom: 0 }}
                                            showInfo={false}
                                            strokeColor={item.masteryPct >= 70 ? '#10b981' : item.masteryPct >= 50 ? '#6366f1' : '#ef4444'}
                                          />
                                          <strong style={{ color: 'var(--color-text)', fontVariantNumeric: 'tabular-nums' }}>
                                            {item.masteryPct}%
                                          </strong>
                                        </span>
                                      )}
                                      {item.statLine && <span>{item.statLine}</span>}
                                      {item.retrievabilityPct != null && (
                                        <span style={{ color: item.retrievabilityPct < 78 ? 'var(--color-warning-text)' : 'var(--color-text-secondary)' }}>
                                          记忆保持率 <strong>{item.retrievabilityPct}%</strong>
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>
                              ))}
                              {unifiedFeed.length > 5 && (
                                <div style={{ textAlign: 'center', paddingTop: 2 }}>
                                  <Button size="small" type="link" onClick={() => setFeedExpanded((v) => !v)}>
                                    {feedExpanded ? '收起多余反馈' : `展开其余 ${unifiedFeed.length - 5} 条反馈`}
                                  </Button>
                                </div>
                              )}
                            </Space>
                          )
                        )}

                        {feedView === 'kps' && (
                          <div>
                            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
                              <Segmented
                                size="small"
                                value={kpFilter}
                                onChange={(v) => setKpFilter(v as 'all' | 'focus' | 'strong')}
                                options={[
                                  { label: `全部 (${kpList.length})`, value: 'all' },
                                  { label: '优先巩固', value: 'focus' },
                                  { label: '已巩固', value: 'strong' },
                                ]}
                              />
                            </div>
                            {filteredKps.length === 0 ? (
                              <EmptyBlock description="当前筛选下暂无知识点数据。" />
                            ) : (
                              <Table<StudentFeedbackPoint>
                                rowKey={(r) => r.knowledge_point_id || r.knowledge_point}
                                size="small"
                                dataSource={filteredKps}
                                pagination={{ pageSize: 8, hideOnSinglePage: true }}
                                scroll={{ x: 640 }}
                                columns={[
                                  {
                                    title: '知识点',
                                    dataIndex: 'knowledge_point',
                                    render: (name: string, r: StudentFeedbackPoint) => (
                                      <div>
                                        <Text strong style={{ fontSize: 13 }}>{name}</Text>
                                        {r.prerequisite_diagnosis?.root_cause_type === 'prerequisite_gap' && (
                                          <div style={{ fontSize: 11, color: 'var(--color-warning-text)' }}>
                                            前置薄弱：{(r.prerequisite_diagnosis.weak_prerequisites || []).map((p) => p.concept).slice(0, 2).join('、')}
                                          </div>
                                        )}
                                      </div>
                                    ),
                                  },
                                  {
                                    title: '状态',
                                    dataIndex: 'stage',
                                    width: 90,
                                    render: (s: string, r: StudentFeedbackPoint) => (
                                      <Tag color={STAGE_COLOR[s] || 'default'}>{r.stage_label}</Tag>
                                    ),
                                  },
                                  {
                                    title: '掌握 / 记忆',
                                    dataIndex: 'mastery_level',
                                    width: 155,
                                    render: (v: number | null, r: StudentFeedbackPoint) => (
                                      v == null ? (
                                        <Text type="secondary" style={{ fontSize: 12 }}>待评估</Text>
                                      ) : (
                                        <Space size={6}>
                                          <Progress
                                            percent={Math.round(v * 100)}
                                            size="small"
                                            style={{ width: 60, marginBottom: 0 }}
                                            showInfo={false}
                                            strokeColor={v >= 0.7 ? '#10b981' : v >= 0.5 ? '#f59e0b' : '#ef4444'}
                                          />
                                          <Text style={{ fontSize: 12 }}>{Math.round(v * 100)}%</Text>
                                          {r.retrievability != null && (
                                            <Text type={r.retrievability < 0.78 ? 'warning' : 'secondary'} style={{ fontSize: 11 }} title="FSRS 记忆保持率">
                                              忆{Math.round(r.retrievability * 100)}%
                                            </Text>
                                          )}
                                        </Space>
                                      )
                                    ),
                                  },
                                  {
                                    title: '对/错',
                                    width: 66,
                                    render: (_: unknown, r: StudentFeedbackPoint) => (
                                      <Text style={{ fontSize: 12 }}>{r.correct_count}/{r.wrong_count}</Text>
                                    ),
                                  },
                                  {
                                    title: '行动',
                                    width: 165,
                                    render: (_: unknown, r: StudentFeedbackPoint) => {
                                      const pre = r.prerequisite_diagnosis?.weak_prerequisites?.[0]?.concept;
                                      return (
                                        <Space size={2}>
                                          {pre && (
                                            <Button size="small" type="link" danger style={{ padding: '0 4px' }}
                                                    onClick={() => jumpStudy(pre, 'prereq')}>
                                              补前置
                                            </Button>
                                          )}
                                          <Button size="small" type="link" icon={<BookOutlined />} style={{ padding: '0 4px' }}
                                                  onClick={() => jumpStudy(r.knowledge_point, 'explain')}>
                                            精讲
                                          </Button>
                                          <Button size="small" type="link" icon={<FormOutlined />} style={{ padding: '0 4px' }}
                                                  onClick={() => jumpStudy(r.knowledge_point, 'adaptive_quiz')}>
                                            定制练
                                          </Button>
                                        </Space>
                                      );
                                    },
                                  },
                                ]}
                              />
                            )}
                          </div>
                        )}
                      </Col>

                      {/* 右侧伴随栏（9/24）：教师评语与补测建议 + 近期走势与错因（无嵌套 Tab） */}
                      <Col xs={24} lg={9}>
                        <Space direction="vertical" size={14} style={{ width: '100%' }}>
                          <Card
                            size="small"
                            type="inner"
                            title={
                              <Space size={6}>
                                <MessageOutlined style={{ color: 'var(--color-primary)' }} />
                                <span>教师评语</span>
                                {teacherNoticeCount > 0 && <Badge count={teacherNoticeCount} color="#4f46e5" size="small" />}
                              </Space>
                            }
                            extra={<Text type="secondary" style={{ fontSize: 11 }}>正式批改与补测分离</Text>}
                          >
                            {renderTeacherFeedbackSection()}
                          </Card>

                          <Card
                            size="small"
                            type="inner"
                            title={
                              <Space size={6}>
                                <ClockCircleOutlined style={{ color: 'var(--color-primary)' }} />
                                <span>近期走势与错因</span>
                              </Space>
                            }
                            extra={
                              <Segmented
                                size="small"
                                value={chartView}
                                onChange={(v) => setChartView(v as 'trend' | 'causes')}
                                options={[
                                  { label: '趋势', value: 'trend' },
                                  { label: '错因', value: 'causes' },
                                ]}
                              />
                            }
                          >
                            {chartView === 'trend' ? (
                              (progress?.daily_trend?.length || 0) > 0 ? (
                                <EChart option={trendOption} height={195} ariaLabel="个人每日作答量与正确率趋势图" />
                              ) : (
                                <div style={{ padding: '14px 4px', color: 'var(--color-text-secondary)', fontSize: 12.5 }}>
                                  近 {days} 天暂无每日作答趋势，完成几次练习后会自动绘制曲线。
                                </div>
                              )
                            ) : errorCauses.length === 0 ? (
                              <div style={{ padding: '14px 4px', color: 'var(--color-text-secondary)', fontSize: 12.5 }}>
                                答错后勾选「概念混淆 / 公式记错 / 计算失误」等错因，这里会自动生成错因画像与改进建议。
                              </div>
                            ) : (
                              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                                <EChart option={errorCauseOption} height={165} ariaLabel="个人错因分布条形图" />
                                {errorCauses[0]?.advice && (
                                  <Alert
                                    type="info"
                                    showIcon
                                    message={`高频错因：${errorCauses[0].label}（${Math.round(errorCauses[0].ratio * 100)}%）`}
                                    description={errorCauses[0].advice}
                                  />
                                )}
                              </Space>
                            )}
                          </Card>
                        </Space>
                      </Col>
                    </Row>
                  ),
                },
                {
                  key: 'graph',
                  label: (
                    <Space size={6}>
                      <ApiOutlined />
                      <span>知识图谱热力</span>
                      {(feedback?.root_causes?.length || 0) > 0 && (
                        <Badge count={feedback!.root_causes!.length} size="small" />
                      )}
                    </Space>
                  ),
                  children: (
                    <React.Suspense fallback={<LoadingBlock tip="加载知识图谱…" />}>
                      <KnowledgeGraph subjectId={currentSubjectId} mode="student" />
                    </React.Suspense>
                  ),
                },
                {
                  key: 'assets',
                  label: (
                    <Space size={6}>
                      <FileTextOutlined />
                      <span>错题与成果</span>
                      {wrongs.length > 0 && <Badge count={wrongs.length} color="#f59e0b" size="small" />}
                    </Space>
                  ),
                  children: (
                    <Row gutter={[16, 16]}>
                      <Col xs={24} lg={12}>
                        <Card
                          size="small"
                          type="inner"
                          title={<Space><WarningOutlined />待清错题</Space>}
                          extra={
                            <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate('/student/tasks')}>
                              全部错题与复习 <RightOutlined />
                            </Button>
                          }
                          style={{ height: '100%' }}
                        >
                          {wrongs.length === 0 ? (
                            <EmptyBlock description="暂无待清错题。">
                              <Button size="small" onClick={() => navigate('/student')}>去做几道练习</Button>
                            </EmptyBlock>
                          ) : (
                            <List
                              size="small"
                              dataSource={wrongs.slice(0, 6)}
                              renderItem={(w) => (
                                <List.Item
                                  actions={w.knowledge_point ? [
                                    <Button key="ex" size="small" type="link" style={{ padding: 0 }}
                                            onClick={() => jumpStudy(w.knowledge_point!, 'explain')}>
                                      精讲
                                    </Button>,
                                    <Button key="qz" size="small" type="link" style={{ padding: 0 }}
                                            onClick={() => jumpStudy(w.knowledge_point!, 'adaptive_quiz')}>
                                      定制练
                                    </Button>,
                                  ] : undefined}
                                >
                                  <List.Item.Meta
                                    title={<Text ellipsis={{ tooltip: w.stem }} style={{ fontSize: 13 }}>{w.stem}</Text>}
                                    description={
                                      <Space size={4} wrap>
                                        {w.knowledge_point && <Tag>{w.knowledge_point}</Tag>}
                                        {w.error_label && <Tag color="orange">{w.error_label}</Tag>}
                                        {w.teacher_regraded && <Tag color="blue">含教师评语</Tag>}
                                      </Space>
                                    }
                                  />
                                </List.Item>
                              )}
                            />
                          )}
                        </Card>
                      </Col>

                      <Col xs={24} lg={12}>
                        <Space direction="vertical" size={14} style={{ width: '100%' }}>
                          <Card
                            size="small"
                            type="inner"
                            title={<Space><FileTextOutlined />最近学习成果</Space>}
                            extra={<Text type="secondary" style={{ fontSize: 12 }}>{artifacts.length} 项</Text>}
                          >
                            {artifacts.length === 0 ? (
                              <EmptyBlock description="在 AI 伴学里整理笔记或生成学习路线后会保存在这里。" />
                            ) : (
                              <List
                                size="small"
                                dataSource={artifacts.slice(0, 5)}
                                renderItem={(a) => (
                                  <List.Item>
                                    <List.Item.Meta
                                      title={
                                        <Space size={6} wrap>
                                          <Tag color="green">{a.kind_label || a.kind}</Tag>
                                          <Text ellipsis={{ tooltip: a.title }} style={{ maxWidth: 280 }}>{a.title}</Text>
                                          {a.edited && <Tag>已编辑</Tag>}
                                          {a.stale && <Tag color="orange">资料已更新</Tag>}
                                        </Space>
                                      }
                                      description={<Text type="secondary" style={{ fontSize: 11 }}>更新于 {formatTime(a.updated_at)}</Text>}
                                    />
                                  </List.Item>
                                )}
                              />
                            )}
                          </Card>

                          <Card
                            size="small"
                            type="inner"
                            title={<Space><ExperimentOutlined />学习记忆</Space>}
                            extra={
                              <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setActiveTab('account')}>
                                调整偏好
                              </Button>
                            }
                          >
                            {memories.length === 0 ? (
                              <EmptyBlock description="助手还没有形成学习记忆，多提问或设置讲解偏好后会出现在这里。" />
                            ) : (
                              <List
                                size="small"
                                dataSource={memories.slice(0, 5)}
                                renderItem={(m) => (
                                  <List.Item>
                                    <List.Item.Meta
                                      title={
                                        <Space size={6} wrap>
                                          <Tag>{m.type_label || m.memory_type}</Tag>
                                          <Text strong>{m.key}</Text>
                                          <Text type="secondary" style={{ fontSize: 11 }}>
                                            {MEMORY_SOURCE[m.source] || m.source}
                                          </Text>
                                        </Space>
                                      }
                                      description={<Text style={{ fontSize: 12 }}>{m.value}</Text>}
                                    />
                                  </List.Item>
                                )}
                              />
                            )}
                          </Card>
                        </Space>
                      </Col>
                    </Row>
                  ),
                },
                {
                  key: 'account',
                  label: (
                    <Space size={6}>
                      <UserOutlined />
                      <span>账号与偏好</span>
                    </Space>
                  ),
                  children: (
                    <Row gutter={[16, 16]}>
                      <Col xs={24} lg={12}>
                        <Space direction="vertical" size={14} style={{ width: '100%' }}>
                          <Card size="small" type="inner" title="个人资料">
                            <Space align="center" size={16} wrap>
                              <UserAvatar user={user} size={56} onClick={() => avatarInputRef.current?.click()} />
                              <Space direction="vertical" size={4}>
                                <Space size={8} wrap>
                                  {editingName ? (
                                    <>
                                      <Input
                                        size="small"
                                        value={nameDraft}
                                        maxLength={40}
                                        autoFocus
                                        style={{ width: 180 }}
                                        onChange={(e) => setNameDraft(e.target.value)}
                                        onPressEnter={() => void saveName()}
                                      />
                                      <Button size="small" type="primary" loading={savingProfile} onClick={() => void saveName()}>保存</Button>
                                      <Button size="small" disabled={savingProfile} onClick={() => setEditingName(false)}>取消</Button>
                                    </>
                                  ) : (
                                    <>
                                      <Text strong style={{ fontSize: 16 }}>{displayName}</Text>
                                      <Button
                                        type="link"
                                        size="small"
                                        icon={<EditOutlined />}
                                        style={{ padding: 0 }}
                                        onClick={() => { setNameDraft(displayName); setEditingName(true); }}
                                      >
                                        改名
                                      </Button>
                                    </>
                                  )}
                                </Space>
                                <Text type="secondary" style={{ fontSize: 12 }}>
                                  账号：{user?.username || '—'} · 身份：{ROLE_LABEL[user?.role || 'student'] || '学生'}
                                </Text>
                                <Button
                                  size="small"
                                  disabled={savingProfile}
                                  onClick={() => avatarInputRef.current?.click()}
                                >
                                  更换头像
                                </Button>
                              </Space>
                            </Space>
                          </Card>
                          <PersonalizationSettings />
                        </Space>
                      </Col>

                      <Col xs={24} lg={12}>
                        <Space direction="vertical" size={14} style={{ width: '100%' }}>
                          <Card size="small" type="inner" title="更多设置">
                            <Space direction="vertical" size={10} style={{ width: '100%' }}>
                              <Text type="secondary" style={{ fontSize: 13 }}>
                                导航风格（顶栏 / 左轮）、语音输入与系统运行状态集中在「设置」页管理。
                              </Text>
                              <Button icon={<SettingOutlined />} onClick={() => navigate('/settings')}>
                                打开系统设置
                              </Button>
                            </Space>
                          </Card>
                          <SystemStatusPanel />
                        </Space>
                      </Col>
                    </Row>
                  ),
                },
              ]}
            />
          </Card>
        </>
      )}
    </div>
  );
};

export default ProfilePage;
