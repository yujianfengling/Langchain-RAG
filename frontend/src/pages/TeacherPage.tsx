import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert, Badge, Button, Card, Col, Form, Input, Modal, Row, Segmented, Select, Space,
  Statistic, Tabs, Tag, Tooltip, Typography, message,
} from 'antd';
import {
  BarChartOutlined, BookOutlined, DatabaseOutlined, FileTextOutlined, FolderOpenOutlined, FormOutlined,
  PlusOutlined, ReloadOutlined, RobotOutlined, SettingOutlined, SolutionOutlined,
  TeamOutlined, ThunderboltOutlined, UserOutlined,
} from '@ant-design/icons';
import {
  TeacherCourse, createCourse, describeTeacherError, isForbiddenError, listTeacherCourses,
} from '../api/teacher';
import { isLoggedIn } from '../api/auth';
import { AUTH_CHANGED_EVENT } from '../components/UserAuth';
import { ErrorAlert, LoadingBlock, PermissionAlert } from '../components/Teacher/common';
import ClassesPanel from '../components/Teacher/ClassesPanel';
import MaterialsPanel from '../components/Teacher/MaterialsPanel';
import LessonPlansPanel, { type RemedialLessonPlanDraft } from '../components/Teacher/LessonPlansPanel';
import QuestionBankPanel from '../components/Teacher/QuestionBankPanel';
import AssignmentsPanel, { type RemedialAssignmentDraft } from '../components/Teacher/AssignmentsPanel';
import AnalyticsPanel from '../components/Teacher/AnalyticsPanel';
import StudentsPanel from '../components/Teacher/StudentsPanel';
import TutorAssistantPanel from '../components/Teacher/TutorAssistantPanel';
import ReviewPlanPanel from '../components/Teacher/fusion/ReviewPlanPanel';

const { Title, Text } = Typography;
const { TextArea } = Input;

/**
 * 教师工作台六步清晰主流程：
 * 1. classes     : ① 班级与邀请码（建班、发 6 位班级邀请码、管理在班学生名单）
 * 2. prep        : ② 资料与教案备课（上传/发布课程资料、维护课程知识库、编写 AI 教案、课程题库与评分点）
 * 3. assignments : ③ 作业布置与批改（AI/题库组卷发布作业、查看完成情况与批改）
 * 4. analytics   : ④ 班级学情与学生情况（班级整体错误率/知识图谱热力 + 学生个体画像/逐题改判）
 * 5. review      : ⑤ 讲评方案与补测（三段论讲评方案生成与补弱任务发布）
 * 6. assistant   : ⑥ AI 备课助教（基于当前课程资料库的对话式备课与命题辅助）
 */
type SectionKey = 'classes' | 'prep' | 'assignments' | 'analytics' | 'review' | 'assistant';
type PrepSubTab = 'materials' | 'plans' | 'bank';
type AnalyticsSubTab = 'class' | 'students';

const SECTION_MAP: Record<string, SectionKey> = {
  classes: 'classes',
  prep: 'prep',
  materials: 'prep',
  plans: 'prep',
  bank: 'prep',
  assignments: 'assignments',
  analytics: 'analytics',
  students: 'analytics',
  review: 'review',
  assistant: 'assistant',
};

export interface TeacherPageProps {
  onNavigate?: (path: string) => void;
}

const TeacherPage: React.FC<TeacherPageProps> = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawSection = searchParams.get('section') || 'classes';
  const rawView = searchParams.get('view');
  const rawPrep = searchParams.get('prep');

  const activeSection: SectionKey = SECTION_MAP[rawSection] || 'classes';
  const [section, setSection] = useState<SectionKey>(activeSection);
  const [prepTab, setPrepTab] = useState<PrepSubTab>(
    rawSection === 'plans' || rawPrep === 'plans'
      ? 'plans'
      : rawSection === 'bank' || rawPrep === 'bank'
        ? 'bank'
        : 'materials',
  );
  const [analyticsTab, setAnalyticsTab] = useState<AnalyticsSubTab>(
    rawSection === 'students' || rawView === 'students' ? 'students' : 'class',
  );
  const [loggedIn, setLoggedIn] = useState(isLoggedIn());

  const [courses, setCourses] = useState<TeacherCourse[]>([]);
  const [coursesLoading, setCoursesLoading] = useState(false);
  const [coursesError, setCoursesError] = useState<string | null>(null);
  const [coursesForbidden, setCoursesForbidden] = useState<string | null>(null);
  const rawCourseId = searchParams.get('courseId') || undefined;
  const rawClassId = searchParams.get('classId') || undefined;
  const rawAssignmentId = searchParams.get('assignmentId') || undefined;
  const rawDays = Number(searchParams.get('days') || '30');

  const [courseId, setCourseId] = useState<string | undefined>(rawCourseId);
  const [focusClassId, setFocusClassId] = useState<string | undefined>(rawClassId);
  const [focusAssignmentId, setFocusAssignmentId] = useState<string | undefined>(rawAssignmentId);
  const [focusDays, setFocusDays] = useState<number>([7, 30, 90].includes(rawDays) ? rawDays : 30);
  const [reviewKps, setReviewKps] = useState<string[] | undefined>();

  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [assignDraft, setAssignDraft] = useState<RemedialAssignmentDraft | null>(null);
  const [planDraft, setPlanDraft] = useState<RemedialLessonPlanDraft | null>(null);
  const [form] = Form.useForm<{ title: string; description?: string; subject_name?: string }>();

  useEffect(() => {
    const sync = () => setLoggedIn(isLoggedIn());
    window.addEventListener('storage', sync);
    window.addEventListener(AUTH_CHANGED_EVENT, sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener(AUTH_CHANGED_EVENT, sync);
    };
  }, []);

  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;

  const prevCourseIdRef = useRef<string | undefined>(courseId);
  useEffect(() => {
    if (prevCourseIdRef.current !== courseId) {
      prevCourseIdRef.current = courseId;
      setReviewKps(undefined);
      setAssignDraft(null);
      setPlanDraft(null);
    }
  }, [courseId]);

  useEffect(() => {
    const nextSection = SECTION_MAP[rawSection] || 'classes';
    setSection(nextSection);
    if (rawSection === 'plans' || rawPrep === 'plans') setPrepTab('plans');
    else if (rawSection === 'bank' || rawPrep === 'bank') setPrepTab('bank');
    else if (rawSection === 'materials' || rawPrep === 'materials') setPrepTab('materials');
    else if (nextSection === 'prep') setPrepTab('materials');

    if (rawSection === 'students' || rawView === 'students') setAnalyticsTab('students');
    else if (nextSection === 'analytics') setAnalyticsTab('class');
  }, [rawSection, rawView, rawPrep]);

  useEffect(() => {
    if (rawCourseId && (courses.length === 0 || courses.some((c) => c.id === rawCourseId))) {
      setCourseId(rawCourseId);
    }
    setFocusClassId(rawClassId);
    setFocusAssignmentId(rawAssignmentId);
    setFocusDays([7, 30, 90].includes(rawDays) ? rawDays : 30);
  }, [rawCourseId, rawClassId, rawAssignmentId, rawDays, courses]);

  const loadCourses = useCallback(async () => {
    if (!isLoggedIn()) {
      setCourses([]);
      return;
    }
    setCoursesLoading(true);
    setCoursesError(null);
    setCoursesForbidden(null);
    try {
      const res = await listTeacherCourses();
      const list = res?.data?.courses || [];
      setCourses(list);
      const urlCourseId = typeof window !== 'undefined'
        ? (new URLSearchParams(window.location.search).get('courseId') || undefined)
        : undefined;
      setCourseId((prev) => {
        if (urlCourseId && list.some((c) => c.id === urlCourseId)) return urlCourseId;
        if (prev && list.some((c) => c.id === prev)) return prev;
        return list[0]?.id;
      });
    } catch (e) {
      const f = describeTeacherError(e, '加载课程失败');
      if (isForbiddenError(e)) setCoursesForbidden(f.message);
      else setCoursesError(f.message);
    } finally {
      setCoursesLoading(false);
    }
  }, []);

  useEffect(() => { void loadCourses(); }, [loadCourses, loggedIn]);

  // 基于实时 window.location.search 原子更新查询参数，并保持引用稳定，避免并发/子组件回写覆盖 section 等已有参数
  const updateUrlParams = useCallback((
    patch: Record<string, string | undefined>,
    options?: { replace?: boolean },
  ) => {
    const rawCurrent = typeof window !== 'undefined'
      ? window.location.search
      : searchParamsRef.current.toString();
    const current = new URLSearchParams(rawCurrent);
    const next = new URLSearchParams(rawCurrent);
    Object.entries(patch).forEach(([k, v]) => {
      if (v) next.set(k, v);
      else next.delete(k);
    });
    if (next.toString() === current.toString()) return;
    setSearchParamsRef.current(next, { replace: options?.replace ?? true });
  }, []);

  const handleAnalyticsContext = useCallback((ctx: { classId?: string; assignmentId?: string; days?: number }) => {
    setFocusClassId(ctx.classId);
    setFocusAssignmentId(ctx.assignmentId);
    if (ctx.days) setFocusDays(ctx.days);
    updateUrlParams({
      classId: ctx.classId,
      assignmentId: ctx.assignmentId,
      days: ctx.days ? String(ctx.days) : undefined,
    }, { replace: true });
  }, [updateUrlParams]);

  const switchSection = useCallback((next: SectionKey, extra?: { prep?: PrepSubTab; analytics?: AnalyticsSubTab }) => {
    setSection(next);
    if (extra?.prep) setPrepTab(extra.prep);
    if (extra?.analytics) setAnalyticsTab(extra.analytics);
    const patch: Record<string, string | undefined> = { section: next };
    if (next === 'prep') {
      patch.prep = extra?.prep || prepTab;
    } else {
      patch.prep = undefined;
    }
    if (next === 'analytics') {
      patch.view = (extra?.analytics || analyticsTab) === 'students' ? 'students' : undefined;
    } else {
      patch.view = undefined;
    }
    updateUrlParams(patch, { replace: false });
  }, [analyticsTab, prepTab, updateUrlParams]);

  const handleBankFilterChange = useCallback((f: { qSearch?: string; qType?: string; qPage?: number }) => {
    updateUrlParams({
      qSearch: f.qSearch,
      qType: f.qType,
      qPage: f.qPage && f.qPage > 1 ? String(f.qPage) : undefined,
    }, { replace: true });
  }, [updateUrlParams]);

  const handleCreateCourse = async (values: {
    title: string; description?: string; subject_name?: string;
  }) => {
    setCreating(true);
    try {
      const res = await createCourse({
        title: values.title.trim(),
        description: values.description,
        subject_name: values.subject_name?.trim() || undefined,
      });
      const created = res?.data;
      message.success(`课程《${created?.title || values.title}》已创建！下一步：新建授课班级获取学生入班邀请码`);
      setCreateOpen(false);
      form.resetFields();
      await loadCourses();
      if (created?.id) {
        setCourseId(created.id);
        switchSection('classes');
      }
    } catch (e) {
      message.error(describeTeacherError(e, '创建课程失败').message);
    } finally {
      setCreating(false);
    }
  };

  const currentCourse = useMemo(
    () => courses.find((c) => c.id === courseId) || null,
    [courses, courseId],
  );

  // 根据当前课程真实状态给出清晰的一句话下一步操作提示
  const nextStepBanner = useMemo(() => {
    if (!currentCourse) return null;
    if ((currentCourse.class_count ?? 0) === 0) {
      return {
        tone: 'warning' as const,
        text: '第 1 步待完成：当前课程还没有班级。先新建一个班级，把生成的 6 位班级邀请码发给学生入班。',
        cta: '去新建班级',
        onClick: () => switchSection('classes'),
      };
    }
    if ((currentCourse.material_count ?? 0) === 0) {
      return {
        tone: 'info' as const,
        text: '第 2 步建议：班级已就绪，请上传课程课件（PDF/PPT/Word 等），系统将自动建立课程知识库同步给本班学生。',
        cta: '去上传课件',
        onClick: () => switchSection('prep', { prep: 'materials' }),
      };
    }
    return null;
  }, [currentCourse, switchSection]);

  if (!loggedIn) {
    return (
      <div className="app-page app-page-wide">
        <Card>
          <Alert type="info" showIcon message="请先登录教师账号" />
        </Card>
      </div>
    );
  }

  return (
    <div className="app-page app-page-wide">
      {/* 1) 顶部紧凑全局课程控制条 */}
      <Card size="small" styles={{ body: { padding: '12px 18px' } }} style={{ marginBottom: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          <Space size={10} align="center" wrap>
            <div style={{
              width: 36, height: 36, borderRadius: 10, background: 'var(--color-primary-50)', color: 'var(--color-primary)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18,
            }}>
              <SolutionOutlined />
            </div>
            <div>
              <Space size={8} align="center">
                <Title level={4} style={{ margin: 0, fontSize: 17 }}>教师授课工作台</Title>
                <Tag
                  style={{
                    margin: 0,
                    background: 'var(--color-primary-50)',
                    borderColor: 'var(--color-primary-200)',
                    color: 'var(--color-primary)',
                  }}
                >
                  教师端
                </Tag>
              </Space>
              <div>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  按「建课建班 → 上传课件备课 → 布置作业 → 查看班级与学生学情」全流程管理教学
                </Text>
              </div>
            </div>
          </Space>

          <Space size={8} wrap>
            <Select
              aria-label="当前课程"
              style={{ width: 250 }}
              placeholder={courses.length ? '切换授课课程' : '暂无课程，请先新建'}
              value={courseId}
              onChange={(v) => {
                setCourseId(v);
                setFocusClassId(undefined);
                setFocusAssignmentId(undefined);
                setReviewKps(undefined);
                setAssignDraft(null);
                setPlanDraft(null);
                updateUrlParams({
                  courseId: v,
                  classId: undefined,
                  assignmentId: undefined,
                  qSearch: undefined,
                  qType: undefined,
                  qPage: undefined,
                }, { replace: false });
              }}
              loading={coursesLoading}
              options={courses.map((c) => ({
                value: c.id,
                label: `${c.title}（${c.class_count ?? 0}班 · ${c.student_count ?? 0}人）`,
              }))}
              notFoundContent="还没有课程，请点击右侧新建课程"
            />
            <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
              新建课程
            </Button>
            <Tooltip title="刷新课程数据">
              <Button icon={<ReloadOutlined />} onClick={loadCourses} loading={coursesLoading} />
            </Tooltip>
            <Tooltip title="教师资料与同事注册码">
              <Button icon={<SettingOutlined />} onClick={() => navigate('/settings')} />
            </Tooltip>
          </Space>
        </div>
      </Card>

      {coursesForbidden && (
        <div style={{ marginBottom: 12 }}>
          <PermissionAlert message={coursesForbidden} />
        </div>
      )}
      {coursesError && (
        <div style={{ marginBottom: 12 }}>
          <ErrorAlert message={coursesError} onRetry={loadCourses} />
        </div>
      )}

      {/* 2) 无课程时的清晰三步开课向导；有课程时展示 4 格快捷数据卡 + 5 步工作流主工作区 */}
      {coursesLoading && courses.length === 0 ? (
        <Card><LoadingBlock tip="正在加载授课课程…" /></Card>
      ) : !currentCourse ? (
        <Card styles={{ body: { padding: '32px 28px' } }}>
          <div style={{ maxWidth: 720, margin: '0 auto', textAlign: 'center' }}>
            <Title level={4} style={{ marginTop: 0 }}>欢迎进入教师工作台，3 步开启智慧授课</Title>
            <Text type="secondary" style={{ display: 'block', marginBottom: 24 }}>
              每门课程拥有独立的课程知识库、班级入班码、作业题库与班级学情看板
            </Text>
            <Row gutter={[16, 16]} style={{ textAlign: 'left', marginBottom: 24 }}>
              <Col xs={24} md={8}>
                <Card size="small" type="inner" title="① 新建课程与班级" style={{ height: '100%' }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    创建课程并建立授课班级，系统自动生成 6 位班级邀请码，发给学生即可一键入班。
                  </Text>
                </Card>
              </Col>
              <Col xs={24} md={8}>
                <Card size="small" type="inner" title="② 上传课件与备课" style={{ height: '100%' }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    上传教材与课件自动构建 RAG 知识库与知识图谱，支持草稿/发布权限控制与 AI 教案生成。
                  </Text>
                </Card>
              </Col>
              <Col xs={24} md={8}>
                <Card size="small" type="inner" title="③ 布置作业与看学情" style={{ height: '100%' }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    AI 组卷下发班级作业，实时查看全班高频错题、图谱薄弱溯因与每位学生的掌握画像。
                  </Text>
                </Card>
              </Col>
            </Row>
            <Button type="primary" size="large" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>
              立即新建第一门课程
            </Button>
          </div>
        </Card>
      ) : (
        <>
          {/* 仅在「① 班级与邀请码」概览页展开 4 张快捷大卡；进入学情/备课/作业/讲评等专注视图时收成紧凑单行条，释放首屏空间 */}
          {section === 'classes' ? (
            <Row gutter={[12, 12]} style={{ marginBottom: 14 }}>
              <Col xs={12} md={6}>
                <Card
                  size="small"
                  hoverable
                  onClick={() => switchSection('classes')}
                  style={{
                    borderColor: 'var(--color-primary-light)',
                    background: 'var(--color-primary-soft-bg)',
                  }}
                  styles={{ body: { padding: '12px 16px' } }}
                >
                  <Statistic
                    title="① 授课班级"
                    value={currentCourse.class_count ?? 0}
                    suffix="个班"
                    prefix={<TeamOutlined style={{ color: 'var(--color-primary)' }} />}
                  />
                  <Text type={(currentCourse.class_count ?? 0) === 0 ? 'warning' : 'secondary'} style={{ fontSize: 11 }}>
                    {(currentCourse.class_count ?? 0) === 0 ? '点击新建班级获取入班码 →' : '管理班级邀请码与成员名单'}
                  </Text>
                </Card>
              </Col>

              <Col xs={12} md={6}>
                <Card
                  size="small"
                  hoverable
                  onClick={() => switchSection('prep', { prep: 'materials' })}
                  styles={{ body: { padding: '12px 16px' } }}
                >
                  <Statistic
                    title="② 课程课件与教案"
                    value={currentCourse.material_count ?? 0}
                    suffix="份课件"
                    prefix={<BookOutlined style={{ color: 'var(--color-success)' }} />}
                  />
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    教案草稿 {currentCourse.draft_plan_count ?? 0} 份 · 上传与备课
                  </Text>
                </Card>
              </Col>

              <Col xs={12} md={6}>
                <Card
                  size="small"
                  hoverable
                  onClick={() => switchSection('assignments')}
                  styles={{ body: { padding: '12px 16px' } }}
                >
                  <Statistic
                    title="③ 作业与练习"
                    value="组卷与批改"
                    valueStyle={{ fontSize: 18, fontWeight: 600 }}
                    prefix={<FormOutlined style={{ color: 'var(--color-warning)' }} />}
                  />
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    AI 定向出题、发布截止与简答批改
                  </Text>
                </Card>
              </Col>

              <Col xs={12} md={6}>
                <Card
                  size="small"
                  hoverable
                  onClick={() => switchSection('analytics', { analytics: 'class' })}
                  styles={{ body: { padding: '12px 16px' } }}
                >
                  <Statistic
                    title="④ 在班学生与学情"
                    value={currentCourse.student_count ?? 0}
                    suffix="名学生"
                    prefix={<BarChartOutlined style={{ color: 'var(--color-primary-light)' }} />}
                  />
                  <Text type="secondary" style={{ fontSize: 11 }}>
                    查看班级热力、薄弱点与单个学生情况
                  </Text>
                </Card>
              </Col>
            </Row>
          ) : (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
                padding: '7px 14px',
                marginBottom: 12,
                background: '#fff',
                border: '1px solid var(--color-border)',
                borderRadius: 10,
                fontSize: 12,
              }}
            >
              <Space size={14} wrap>
                <Button size="small" type="text" icon={<TeamOutlined style={{ color: 'var(--color-primary)' }} />} onClick={() => switchSection('classes')}>
                  <strong>{currentCourse.class_count ?? 0}</strong> 个班
                </Button>
                <Button size="small" type="text" icon={<BookOutlined style={{ color: 'var(--color-success)' }} />} onClick={() => switchSection('prep', { prep: 'materials' })}>
                  <strong>{currentCourse.material_count ?? 0}</strong> 份课件 · 教案草稿 {currentCourse.draft_plan_count ?? 0}
                </Button>
                <Button size="small" type="text" icon={<BarChartOutlined style={{ color: 'var(--color-primary-light)' }} />} onClick={() => switchSection('analytics', { analytics: 'class' })}>
                  <strong>{currentCourse.student_count ?? 0}</strong> 名在班学生
                </Button>
              </Space>
              {nextStepBanner && (
                <Space size={8}>
                  <Text type="secondary" style={{ fontSize: 12 }}>{nextStepBanner.text}</Text>
                  <Button size="small" type="link" style={{ padding: 0 }} onClick={nextStepBanner.onClick}>
                    {nextStepBanner.cta} →
                  </Button>
                </Space>
              )}
            </div>
          )}

          {section === 'classes' && nextStepBanner && (
            <Alert
              type={nextStepBanner.tone}
              showIcon
              style={{ marginBottom: 14 }}
              message={nextStepBanner.text}
              action={
                <Button size="small" type="primary" onClick={nextStepBanner.onClick}>
                  {nextStepBanner.cta}
                </Button>
              }
            />
          )}

          {/* 主模块工作区：五步横向清晰标签，不套娃、不迷路 */}
          <Card size="small" styles={{ body: { padding: '8px 18px 18px' } }}>
            <Tabs
              activeKey={section}
              onChange={(k) => switchSection(k as SectionKey)}
              items={[
                {
                  key: 'classes',
                  label: (
                    <Space size={6}>
                      <TeamOutlined />
                      <span>① 班级与邀请码</span>
                      {(currentCourse.class_count ?? 0) === 0 && <Badge dot />}
                    </Space>
                  ),
                  children: (
                    <ClassesPanel
                      key={'classes-' + currentCourse.id}
                      courseId={currentCourse.id}
                      courseTitle={currentCourse.title}
                      onChanged={loadCourses}
                    />
                  ),
                },
                {
                  key: 'prep',
                  label: (
                    <Space size={6}>
                      <BookOutlined />
                      <span>② 资料与教案备课</span>
                    </Space>
                  ),
                  children: (
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
                        <Segmented
                          value={prepTab}
                          onChange={(v) => {
                            const next = v as PrepSubTab;
                            setPrepTab(next);
                            updateUrlParams({ section: 'prep', prep: next }, { replace: false });
                          }}
                          options={[
                            {
                              value: 'materials',
                              label: (
                                <Space size={6}>
                                  <FolderOpenOutlined />
                                  <span>课程资料与知识库（{currentCourse.material_count ?? 0}）</span>
                                </Space>
                              ),
                            },
                            {
                              value: 'plans',
                              label: (
                                <Space size={6}>
                                  <FileTextOutlined />
                                  <span>AI 教案编写与发布</span>
                                </Space>
                              ),
                            },
                            {
                              value: 'bank',
                              label: (
                                <Space size={6}>
                                  <DatabaseOutlined />
                                  <span>课程题库与评分点</span>
                                </Space>
                              ),
                            },
                          ]}
                        />
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {prepTab === 'bank'
                            ? '维护结构化题目、评分点、参考步骤与教材出处；已发布或已有作答的题目自动锁定判分字段'
                            : '上传并设为「已发布」的课程资料将自动同步到本课程所有班级的学生资料库'}
                        </Text>
                      </div>

                      {prepTab === 'materials' ? (
                        <MaterialsPanel
                          key={'materials-' + currentCourse.id}
                          courseId={currentCourse.id}
                          courseTitle={currentCourse.title}
                          subjectId={currentCourse.subject_id}
                          onChanged={loadCourses}
                        />
                      ) : prepTab === 'plans' ? (
                        <LessonPlansPanel
                          key={'plans-' + currentCourse.id}
                          courseId={currentCourse.id}
                          courseTitle={currentCourse.title}
                          prefillDraft={planDraft}
                        />
                      ) : (
                        <QuestionBankPanel
                          key={'bank-' + currentCourse.id}
                          courseId={currentCourse.id}
                          courseTitle={currentCourse.title}
                          subjectId={currentCourse.subject_id}
                          initialSearch={searchParams.get('qSearch') || ''}
                          initialType={searchParams.get('qType') || undefined}
                          initialPage={Number(searchParams.get('qPage') || '1') || 1}
                          onFilterChange={handleBankFilterChange}
                        />
                      )}
                    </div>
                  ),
                },
                {
                  key: 'assignments',
                  label: (
                    <Space size={6}>
                      <FormOutlined />
                      <span>③ 作业布置与批改</span>
                    </Space>
                  ),
                  children: (
                    <AssignmentsPanel
                      key={'assignments-' + currentCourse.id}
                      courseId={currentCourse.id}
                      courseTitle={currentCourse.title}
                      subjectId={currentCourse.subject_id}
                      prefillDraft={assignDraft}
                      onOpenMaterials={() => switchSection('prep', { prep: 'materials' })}
                    />
                  ),
                },
                {
                  key: 'analytics',
                  label: (
                    <Space size={6}>
                      <BarChartOutlined />
                      <span>④ 班级学情与学生情况</span>
                    </Space>
                  ),
                  children: (
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
                        <Segmented
                          value={analyticsTab}
                          onChange={(v) => {
                            const next = v as AnalyticsSubTab;
                            setAnalyticsTab(next);
                            updateUrlParams({
                              section: 'analytics',
                              view: next === 'students' ? 'students' : undefined,
                            }, { replace: false });
                          }}
                          options={[
                            {
                              value: 'class',
                              label: (
                                <Space size={6}>
                                  <BarChartOutlined />
                                  <span>班级整体学情与图谱溯因</span>
                                </Space>
                              ),
                            },
                            {
                              value: 'students',
                              label: (
                                <Space size={6}>
                                  <UserOutlined />
                                  <span>学生个体画像与逐题改判（{currentCourse.student_count ?? 0}人）</span>
                                </Space>
                              ),
                            },
                          ]}
                        />
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {analyticsTab === 'class'
                            ? '定位全班共性高频薄弱点与前置缺口，可一键转成补练作业或专题教案'
                            : '按个体查看每位在班学生的掌握度、强弱项，支持点开逐题作答改判并回流评语'}
                        </Text>
                      </div>

                      {analyticsTab === 'class' ? (
                        <AnalyticsPanel
                          key={'analytics-' + currentCourse.id}
                          courseId={currentCourse.id}
                          courseTitle={currentCourse.title}
                          subjectId={currentCourse.subject_id}
                          focusClassId={focusClassId}
                          focusAssignmentId={focusAssignmentId}
                          focusDays={focusDays}
                          onContextChange={handleAnalyticsContext}
                          onOpenReviewPlan={(draft) => {
                            if (draft.classId) setFocusClassId(draft.classId);
                            if (draft.assignmentId !== undefined) setFocusAssignmentId(draft.assignmentId);
                            setReviewKps(draft.knowledgePoints);
                            switchSection('review');
                          }}
                          onCreateRemedialAssignment={(draft) => {
                            setAssignDraft({ ...draft, nonce: Date.now() });
                            switchSection('assignments');
                          }}
                          onCreateRemedialLessonPlan={(draft) => {
                            setPlanDraft({ ...draft, nonce: Date.now() });
                            switchSection('prep', { prep: 'plans' });
                          }}
                        />
                      ) : (
                        <StudentsPanel key={'students-' + currentCourse.id} />
                      )}
                    </div>
                  ),
                },
                {
                  key: 'review',
                  label: (
                    <Space size={6}>
                      <ThunderboltOutlined />
                      <span>⑤ 讲评方案与补测</span>
                    </Space>
                  ),
                  children: (
                    <ReviewPlanPanel
                      key={'review-' + currentCourse.id}
                      courseId={currentCourse.id}
                      subjectId={currentCourse.subject_id}
                      classId={focusClassId}
                      assignmentId={focusAssignmentId}
                      days={focusDays}
                      initialKnowledgePoints={reviewKps}
                      onClassChange={(cid) => {
                        setFocusClassId(cid);
                        updateUrlParams({ classId: cid });
                      }}
                      onPublished={() => {
                        void loadCourses();
                        switchSection('assignments');
                      }}
                    />
                  ),
                },
                {
                  key: 'assistant',
                  label: (
                    <Space size={6}>
                      <RobotOutlined />
                      <span>⑥ AI 备课助教</span>
                    </Space>
                  ),
                  children: (
                    <TutorAssistantPanel
                      key={'assistant-' + currentCourse.id}
                      subjectId={currentCourse.subject_id}
                      courseId={currentCourse.id}
                      courseTitle={currentCourse.title}
                      onGoPrep={() => switchSection('prep', { prep: 'materials' })}
                    />
                  ),
                },
              ]}
            />
          </Card>
        </>
      )}

      <Modal
        title="新建授课课程"
        open={createOpen}
        onCancel={() => { setCreateOpen(false); form.resetFields(); }}
        onOk={() => form.submit()}
        okText="创建课程"
        cancelText="取消"
        confirmLoading={creating}
        destroyOnHidden
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="创建课程会同步建立该课程专属知识库；创建完成后即可新建班级并把 6 位班级邀请码发给学生。"
        />
        <Form form={form} layout="vertical" onFinish={handleCreateCourse}>
          <Form.Item
            label="课程名称"
            name="title"
            rules={[{ required: true, message: '请输入课程名称' }]}
          >
            <Input placeholder="例如：岩石力学（2026秋）" maxLength={80} autoFocus />
          </Form.Item>
          <Form.Item label="课程简介（可选）" name="description">
            <TextArea rows={3} placeholder="简要说明课程教学目标与适用班级" maxLength={500} />
          </Form.Item>
          <Form.Item
            label="关联知识库名称（可选）"
            name="subject_name"
            extra="不填则默认与课程名称一致。"
          >
            <Input placeholder="例如：岩石力学" maxLength={60} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
};

export default TeacherPage;
