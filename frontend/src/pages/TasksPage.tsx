import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Collapse, Dropdown, Empty, List, Modal, Select, Space, Spin,
  Tag, Tooltip, Typography, message,
} from 'antd';
import {
  CalendarOutlined, CheckOutlined, ClockCircleOutlined,
  ExclamationCircleOutlined, EyeOutlined, FormOutlined, PlayCircleOutlined, ReloadOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { useAuth } from '../context/AuthContext';
import { useCourse } from '../context/CourseContext';
import { describeError } from '../utils/errors';
import {
  completeTask, getHome, getReviews, getTasks, getWrongQuestions, rescheduleTask,
} from '../api/student';
import type {
  LearningHome, ReviewTask, StudentTask, TaskBuckets, WrongQuestion,
} from '../api/student';
import { listMyAssignments } from '../api/studentCourses';
import type { StudentAssignment } from '../api/studentCourses';
import type { ApiResponse } from '../types';
import { listAdjustments, applyAdjustment, rejectAdjustment } from '../api/planAgent';
import WrongQuestionExplainModal from '../components/WrongQuestionExplainModal';

const { Title, Text } = Typography;

/**
 * 任务与复习（2026-10-07 统一伴学重构）
 *
 * 把今天的任务、逾期任务、接下来的安排、待交作业、到期复习与错题合并成
 * 一个去重后的清单，并明确分成「逾期 / 今天 / 未来」三段。
 * 每条按钮写明具体动作（开始复习 / 再做一次 / 提交作业…），不写含糊的「开始」。
 */

interface AdjustmentChange {
  change_type?: string;
  task_id?: string;
  title?: string | null;
  knowledge_point?: string | null;
  task_type?: string | null;
  from_date?: string | null;
  to_date?: string | null;
  task_ids?: string[];
  titles?: string[];
  minutes?: number;
  note?: string;
}

interface PlanAdjustment {
  id: string;
  subject_id?: string | null;
  reason?: string | null;
  summary?: string | null;
  status: string;
  major?: boolean;
  requires_confirmation?: boolean;
  created_at?: string;
  changes?: AdjustmentChange[];
}

type ItemKind = 'task' | 'assignment' | 'review' | 'wrong';

interface UnifiedItem {
  key: string;
  kind: ItemKind;
  subjectId: string | null;
  courseTitle: string;
  title: string;
  detail: string;
  due: string | null;
  overdue: boolean;
  task?: StudentTask;
  assignment?: StudentAssignment;
  review?: ReviewTask;
  wrong?: WrongQuestion;
}



/** 单个数据源失败不影响整页，但要把失败告诉用户并提供重试 */
const settle = async <T,>(
  p: Promise<T>, fallback: T, label: string, failed: string[],
): Promise<T> => {
  try {
    return await p;
  } catch {
    failed.push(label);
    return fallback;
  }
};

const taskDetailText = (t: StudentTask): string => {
  const type = t.task_type === 'REVIEW' ? '复习'
    : t.task_type === 'QUIZ' ? '自测'
      : t.task_type === 'PRACTICE' ? '练习' : '阅读';
  const minutes = t.estimated_minutes ? ' · 约 ' + t.estimated_minutes + ' 分钟' : '';
  const source = t.source === 'auto_review' ? ' · 错题自动安排' : '';
  return type + minutes + source;
};

const changesToText = (adj: PlanAdjustment): string[] => {
  const changes = adj.changes || [];
  return changes.map((c) => {
    if (c.task_ids && c.task_ids.length > 0) {
      return '建议缩减 ' + c.task_ids.length + ' 个任务的范围'
        + (c.minutes ? '（约节省 ' + c.minutes + ' 分钟）' : '');
    }
    if (c.titles && c.titles.length > 0) {
      return '建议缩减 ' + c.titles.length + ' 个任务的范围';
    }
    if (c.change_type === 'defer') return (c.title || '任务') + '：顺延安排';
    const from = c.from_date || '未安排';
    const to = c.to_date || '待安排';
    return (c.title || c.knowledge_point || '任务') + '：' + from + ' → ' + to;
  });
};

const TasksPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user: authUser } = useAuth();
  const ctx = useCourse();

  const [home, setHome] = useState<LearningHome | null>(null);
  const [buckets, setBuckets] = useState<TaskBuckets | null>(null);
  const [wrongs, setWrongs] = useState<WrongQuestion[]>([]);
  const [reviews, setReviews] = useState<ReviewTask[]>([]);
  const [assignments, setAssignments] = useState<StudentAssignment[]>([]);
  const [adjustments, setAdjustments] = useState<PlanAdjustment[]>([]);
  const [failed, setFailed] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  /** 任务页自己的学科筛选：默认全部，并支持 URL ?subject= 保持返回来源一致 */
  const urlSubjectParam = searchParams.get('subject') || '';
  const [subjectFilter, setSubjectFilter] = useState(() => urlSubjectParam);
  const [loadedScopeKey, setLoadedScopeKey] = useState<string | null>(null);
  const [explainWrong, setExplainWrong] = useState<WrongQuestion | null>(null);

  const activeUserId = authUser?.id ?? null;
  const currentScopeKey = `${activeUserId || ''}|${subjectFilter}`;
  const loadSeqRef = useRef(0);
  const activeScopeRef = useRef(currentScopeKey);
  activeScopeRef.current = currentScopeKey;
  const lastScopeKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  // 浏览器前进/后退或外部路由切换带入新 ?subject= 时同步筛选器
  useEffect(() => {
    setSubjectFilter((prev) => (prev === urlSubjectParam ? prev : urlSubjectParam));
  }, [urlSubjectParam]);

  const handleSubjectFilterChange = (val: string) => {
    const nextVal = String(val || '');
    setSubjectFilter(nextVal);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (nextVal) next.set('subject', nextVal);
      else next.delete('subject');
      return next;
    }, { replace: true });
  };

  const currentReturnPath = useMemo(() => (
    subjectFilter ? `/student/tasks?subject=${encodeURIComponent(subjectFilter)}` : '/student/tasks'
  ), [subjectFilter]);

  const load = useCallback(async () => {
    const reqScopeKey = `${activeUserId || ''}|${subjectFilter}`;
    // 防止已卸载组件或异步操作（完成/改期/应用调整）持有旧作用域闭包时清空新学科或卡死 loading
    if (!mountedRef.current || activeScopeRef.current !== reqScopeKey) return;
    const seq = ++loadSeqRef.current;
    const isCurrent = () => (
      mountedRef.current
      && seq === loadSeqRef.current
      && activeScopeRef.current === reqScopeKey
    );

    // 切换学科或切换账号时，立即清空上一作用域的所有旧数据，杜绝在途或局部失败时跨科/跨号残留
    if (lastScopeKeyRef.current !== reqScopeKey) {
      lastScopeKeyRef.current = reqScopeKey;
      setHome(null);
      setBuckets(null);
      setWrongs([]);
      setReviews([]);
      setAssignments([]);
      setAdjustments([]);
      setFailed([]);
      setExplainWrong(null);
      setLoadedScopeKey(null);
    }

    setLoading(true);
    const sid = subjectFilter || undefined;
    const params = sid ? { subject_id: sid } : {};
    const failures: string[] = [];
    const adjPromise = listAdjustments(sid) as unknown as Promise<{ data?: PlanAdjustment[] }>;
    try {
      const [homeRes, taskRes, wrongRes, reviewRes, asgRes, adjRes] = await Promise.all([
        settle(getHome(sid), null as ApiResponse<LearningHome> | null, '学习首页', failures),
        settle(getTasks(params), null as ApiResponse<TaskBuckets | StudentTask[]> | null, '任务', failures),
        settle(getWrongQuestions(sid), null as ApiResponse<WrongQuestion[]> | null, '错题', failures),
        settle(getReviews(params), null as ApiResponse<ReviewTask[]> | null, '复习', failures),
        settle(listMyAssignments(), null as ApiResponse<{ assignments: StudentAssignment[] }> | null, '作业', failures),
        settle(adjPromise, null as { data?: PlanAdjustment[] } | null, '计划调整', failures),
      ]);
      // 仅当本次请求仍属于最新代次且学科/账号未变时才写回状态（丢弃乱序晚到的旧响应）
      if (!isCurrent()) return;

      const rawTasks = taskRes?.data;
      let nextBuckets: TaskBuckets | null = null;
      if (rawTasks && !Array.isArray(rawTasks)) {
        nextBuckets = rawTasks;
      } else if (Array.isArray(rawTasks)) {
        nextBuckets = {
          today: rawTasks, todo: [], completed: [], overdue: [],
          counts: { today: rawTasks.length, todo: 0, completed: 0, overdue: 0 },
        };
      }
      setHome(homeRes?.data ?? null);
      setBuckets(nextBuckets);
      setWrongs(wrongRes?.data ?? []);
      setReviews(reviewRes?.data ?? []);
      setAssignments(asgRes?.data?.assignments ?? []);
      setAdjustments(adjRes?.data ?? []);
      setFailed(failures);
      setLoadedScopeKey(reqScopeKey);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [subjectFilter, activeUserId]);

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const onFocus = () => { void load(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  const items = useMemo<UnifiedItem[]>(() => {
    // 作用域未对齐（刚切学科/账号在途）时不展示旧数据
    if (loadedScopeKey !== currentScopeKey) return [];
    const today = dayjs().format('YYYY-MM-DD');
    const subjectName = (sid?: string | null): string => {
      if (!sid) return '个人资料';
      const c = ctx.courses.find((x) => x.subject_id === sid);
      if (c) return c.title;
      const p = ctx.personalSubjects.find((x) => x.subject_id === sid);
      return p ? p.name : '个人学科';
    };
    const courseName = (cid?: string | null): string => {
      const c = cid ? ctx.courses.find((x) => x.course_id === cid) : null;
      return c ? c.title : (cid || '课程');
    };
    const courseSubject = (cid?: string | null): string | null => {
      const c = cid ? ctx.courses.find((x) => x.course_id === cid) : null;
      return c ? c.subject_id : null;
    };

    const out: UnifiedItem[] = [];
    const taskSeen = new Set<string>();
    const coveredKp = new Set<string>();
    // 教师布置的作业（含已发布/已关闭）以 assignments 列表为权威呈现，
    // 避免 learning_tasks 中同步物化的 teacher_assignment 任务重复展示或被误当作自主任务改期。
    const assignmentsLoadedOk = !failed.includes('作业');
    const knownAssignmentIds = new Set(assignments.map((a) => a.id).filter(Boolean));

    const asgSeen = new Set<string>();
    for (const a of assignments) {
      if (!a || a.status !== 'published') continue;
      const asgSubjectId = a.subject_id || courseSubject(a.course_id);
      if (subjectFilter && asgSubjectId !== subjectFilter) continue;
      const total = (a.questions || []).length || a.question_count || 0;
      const done = Object.keys(a.results || {}).length;
      if (total > 0 && done >= total) continue;
      if (asgSeen.has(a.id)) continue;
      asgSeen.add(a.id);
      const due = a.due_date ? String(a.due_date).slice(0, 10) : null;
      const purposeNote = a.purpose === 'remedial'
        ? '教师定向补弱作业'
        : a.targeted
          ? '教师定向作业'
          : '教师布置作业';
      out.push({
        key: 'asg:' + a.id,
        kind: 'assignment',
        subjectId: asgSubjectId,
        courseTitle: a.course_title || courseName(a.course_id),
        title: a.title,
        detail: `${purposeNote} · 已完成 ${done}/${total} 题`,
        due,
        overdue: !!due && due < today,
        assignment: a,
      });
    }

    const addTask = (t: StudentTask) => {
      if (!t || !t.id || t.status === 'COMPLETED') return;
      if (subjectFilter && t.subject_id !== subjectFilter) return;
      if (taskSeen.has(t.id)) return;
      // 教师作业物化行由上方 assignment 卡片统一承接（不重复出现、不允许误点改期/走错路由）
      if (t.source === 'teacher_assignment' && t.assignment_id) {
        if (knownAssignmentIds.has(t.assignment_id) || assignmentsLoadedOk) return;
      }
      taskSeen.add(t.id);
      // 复习去重会丢掉 review 行：FSRS 到期日以 review_tasks 为准，别用计划任务的旧日期
      const rv = t.task_type === 'REVIEW' && t.knowledge_point_id
        ? reviews.find((r) => r.knowledge_point_id === t.knowledge_point_id && r.status === 'PENDING' && (!subjectFilter || r.subject_id === subjectFilter))
        : undefined;
      const dueRaw = rv?.due_date || t.planned_date;
      const due = dueRaw ? String(dueRaw).slice(0, 10) : null;
      if (t.task_type === 'REVIEW' && t.knowledge_point_id) coveredKp.add(t.knowledge_point_id);
      out.push({
        key: 'task:' + t.id,
        kind: 'task',
        subjectId: t.subject_id || null,
        courseTitle: subjectName(t.subject_id),
        title: t.title || t.knowledge_point || '学习任务',
        detail: taskDetailText(t),
        due,
        overdue: !!t.overdue || (!!due && due < today),
        task: t,
      });
    };
    if (buckets) {
      buckets.overdue.forEach(addTask);
      buckets.today.forEach(addTask);
      buckets.todo.forEach(addTask);
    }
    if (home) {
      (home.overdue_tasks || []).forEach(addTask);
      (home.today_tasks || []).forEach(addTask);
    }

    const reviewSeen = new Set<string>();
    for (const r of reviews) {
      if (!r || !r.id) continue;
      if (subjectFilter && r.subject_id !== subjectFilter) continue;
      if (r.knowledge_point_id && coveredKp.has(r.knowledge_point_id)) continue;
      if (reviewSeen.has(r.id)) continue;
      reviewSeen.add(r.id);
      const due = r.due_date ? String(r.due_date).slice(0, 10) : null;
      out.push({
        key: 'review:' + r.id,
        kind: 'review',
        subjectId: r.subject_id,
        courseTitle: subjectName(r.subject_id),
        title: '复习：' + (r.knowledge_point_name || '知识点'),
        detail: [
          r.reason || '到期复习',
          r.merged_count && r.merged_count > 1 ? '已合并 ' + r.merged_count + ' 次安排' : '',
        ].filter(Boolean).join(' · '),
        due,
        overdue: !!due && due < today,
        review: r,
      });
    }

    // 待清错题绝不被 auto_review 任务吞掉：学生需要能直达具体错题做「原题重做 / 同考点练习 / 查看解析」。
    const wrongSeen = new Set<string>();
    for (const w of wrongs) {
      if (!w || !w.question_id) continue;
      if (subjectFilter && w.subject_id !== subjectFilter) continue;
      if (wrongSeen.has(w.question_id)) continue;
      wrongSeen.add(w.question_id);
      const wSid = w.subject_id || null;
      out.push({
        key: 'wrong:' + w.question_id,
        kind: 'wrong',
        subjectId: wSid,
        courseTitle: wSid ? subjectName(wSid) : '错题本',
        title: w.stem || '错题',
        detail: [
          w.knowledge_point ? '知识点：' + w.knowledge_point : '原题重做巩固',
          w.error_label ? '错因：' + w.error_label : '',
          w.attempt_count ? `已作答 ${w.attempt_count} 次` : '',
        ].filter(Boolean).join(' · '),
        due: null,
        overdue: false,
        wrong: w,
      });
    }
    return out;
  }, [loadedScopeKey, currentScopeKey, failed, buckets, home, assignments, reviews, wrongs, subjectFilter, ctx.courses, ctx.personalSubjects]);

  const todayStr = dayjs().format('YYYY-MM-DD');
  const overdueItems = useMemo(() => items.filter((i) => i.overdue), [items]);
  const todayItems = useMemo(
    () => items.filter((i) => !i.overdue && (!i.due || i.due <= todayStr)), [items, todayStr]);
  const futureItems = useMemo(
    () => items.filter((i) => !i.overdue && !!i.due && i.due > todayStr), [items, todayStr]);
  const pendingAdjustments = useMemo(
    () => (loadedScopeKey !== currentScopeKey
      ? []
      : adjustments.filter((a) => a.status === 'PROPOSED' && (!subjectFilter || !a.subject_id || a.subject_id === subjectFilter))),
    [loadedScopeKey, currentScopeKey, adjustments, subjectFilter]);

  const actionLabel = (it: UnifiedItem): string => {
    if (it.kind === 'assignment') {
      const done = Object.keys(it.assignment?.results || {}).length;
      return done > 0 ? '继续作答' : '去做作业';
    }
    if (it.kind === 'review') return '同考点复测';
    if (it.kind === 'wrong') return '原题重做';
    if (it.task?.task_type === 'REVIEW') return '同考点复测';
    if (it.task?.task_type === 'QUIZ' || it.task?.task_type === 'PRACTICE') return '同考点练习';
    return '开始学习';
  };

  const canComplete = (it: UnifiedItem): boolean => (
    it.kind === 'task' && (it.task?.task_type === 'READ' || it.task?.task_type === 'PRACTICE')
  );

  const gotoRedoWrong = (w: WrongQuestion) => {
    const sid = w.subject_id || subjectFilter || '';
    const params = new URLSearchParams();
    if (sid) params.set('subject', sid);
    params.set('questionId', w.question_id);
    params.set('action', 'redo');
    if (w.knowledge_point_id) params.set('kpId', w.knowledge_point_id);
    if (w.knowledge_point && w.knowledge_point !== '待确认') params.set('kp', w.knowledge_point);
    params.set('from', currentReturnPath);
    navigate('/student?' + params.toString());
  };

  const gotoSameKpWrong = (w: WrongQuestion) => {
    const sid = w.subject_id || subjectFilter || '';
    if (!sid) {
      message.warning('缺少学科信息，无法定位该错题的同考点题库');
      return;
    }
    const params = new URLSearchParams();
    params.set('subject', sid);
    params.set('action', 'practice');
    if (w.knowledge_point_id) params.set('kpId', w.knowledge_point_id);
    if (w.knowledge_point && w.knowledge_point !== '待确认') params.set('kp', w.knowledge_point);
    params.set('from', currentReturnPath);
    navigate('/student?' + params.toString());
  };

  const go = (it: UnifiedItem) => {
    if (it.kind === 'assignment' && it.assignment) {
      navigate('/student/assignments?assignment=' + encodeURIComponent(it.assignment.id));
      return;
    }
    if (it.kind === 'wrong' && it.wrong) {
      gotoRedoWrong(it.wrong);
      return;
    }
    const sid = it.subjectId || subjectFilter || ctx.currentSubjectId || '';
    const params = new URLSearchParams();
    if (sid) params.set('subject', sid);
    if (it.kind === 'review' && it.review) {
      if (it.review.knowledge_point_id) params.set('kpId', it.review.knowledge_point_id);
      if (it.review.knowledge_point_name) params.set('kp', it.review.knowledge_point_name);
      params.set('action', 'review');
      params.set('from', currentReturnPath);
      navigate('/student?' + params.toString());
      return;
    }
    if (it.kind === 'task' && it.task) {
      if (it.task.source === 'teacher_assignment' && it.task.assignment_id) {
        navigate('/student/assignments?assignment=' + encodeURIComponent(it.task.assignment_id));
        return;
      }
      const hasKp = Boolean(it.task.knowledge_point_id || it.task.knowledge_point);
      if (it.task.knowledge_point_id) params.set('kpId', it.task.knowledge_point_id);
      if (it.task.knowledge_point) params.set('kp', it.task.knowledge_point);
      if (hasKp && it.task.task_type === 'REVIEW') {
        params.set('action', 'review');
      } else if (hasKp && (it.task.task_type === 'QUIZ' || it.task.task_type === 'PRACTICE')) {
        params.set('action', 'practice');
      }
      params.set('task', it.task.id);
      params.set('from', currentReturnPath);
      navigate('/student?' + params.toString());
    }
  };

  const openTutor = (it: UnifiedItem) => {
    if (!it.assignment) return;
    const params = new URLSearchParams();
    if (it.subjectId) params.set('subject', it.subjectId);
    const kp = it.assignment.knowledge_points?.[0];
    if (kp) params.set('kp', kp);
    params.set('from', currentReturnPath);
    navigate('/student?' + params.toString());
  };

  const onComplete = async (it: UnifiedItem) => {
    if (!it.task) return;
    try {
      await completeTask(it.task.id, it.task.estimated_minutes || undefined);
      message.success('已标记完成');
      await loadRef.current();
    } catch (e) {
      message.error(describeError(e, '完成失败，请重试'));
    }
  };

  const onReschedule = async (it: UnifiedItem, key: string) => {
    if (!it.task) return;
    const addDays = key === 'tomorrow' ? 1 : key === 'in3' ? 3 : 7;
    const newDate = dayjs().add(addDays, 'day').format('YYYY-MM-DD');
    try {
      await rescheduleTask(it.task.id, newDate, '学生手动改期');
      message.success('已改到 ' + newDate);
      await loadRef.current();
    } catch (e) {
      message.error(describeError(e, '改期失败，请重试'));
    }
  };

  const doApply = async (adj: PlanAdjustment) => {
    try {
      await applyAdjustment(adj.id, !!adj.requires_confirmation);
      message.success('调整已应用');
      await loadRef.current();
    } catch (e) {
      message.error(describeError(e, '应用失败，请重试'));
    }
  };

  const onApply = (adj: PlanAdjustment) => {
    if (adj.requires_confirmation) {
      Modal.confirm({
        title: '确认应用这组调整？',
        content: '这是一次较大范围的调整，会改动多个任务的计划日期。应用后可在学习计划里查看。',
        okText: '确认应用',
        cancelText: '再想想',
        onOk: () => doApply(adj),
      });
    } else {
      void doApply(adj);
    }
  };

  const onReject = async (adj: PlanAdjustment) => {
    try {
      await rejectAdjustment(adj.id);
      message.success('已忽略该建议');
      await loadRef.current();
    } catch (e) {
      message.error(describeError(e, '操作失败，请重试'));
    }
  };

  const kindTag = (it: UnifiedItem): React.ReactNode => {
    if (it.kind === 'assignment') {
      if (it.assignment?.purpose === 'remedial') return <Tag color="purple">教师补弱作业</Tag>;
      if (it.assignment?.targeted) return <Tag color="geekblue">教师定向作业</Tag>;
      return <Tag color="blue">教师作业</Tag>;
    }
    if (it.kind === 'task' && it.task?.source === 'teacher_assignment' && it.task.assignment_id) {
      return <Tag color="blue">教师作业</Tag>;
    }
    if (it.kind === 'review') return <Tag color="cyan">自主复习</Tag>;
    if (it.kind === 'wrong') {
      return (
        <>
          <Tag color="orange">待清错题</Tag>
          {it.wrong?.source_channel === 'teacher_assignment' && <Tag color="blue">来自教师作业</Tag>}
          {it.wrong?.revealed && <Tag color="gold">已看解析</Tag>}
          {it.wrong?.deleted && <Tag color="red">题目已移除</Tag>}
        </>
      );
    }
    if (it.task?.task_type === 'QUIZ') return <Tag color="cyan">自主自测</Tag>;
    if (it.task?.task_type === 'REVIEW') return <Tag color="cyan">自主复习</Tag>;
    return <Tag>自主任务</Tag>;
  };

  const avatarOf = (it: UnifiedItem): React.ReactNode => {
    if (it.kind === 'assignment') return <FormOutlined style={{ color: 'var(--color-primary)' }} />;
    if (it.kind === 'wrong') return <ExclamationCircleOutlined style={{ color: '#d97706' }} />;
    return <ClockCircleOutlined style={{ color: 'var(--color-primary)' }} />;
  };

  const deferItems = [
    { key: 'tomorrow', label: '挪到明天' },
    { key: 'in3', label: '挪到三天后' },
    { key: 'nextweek', label: '挪到下周' },
  ];

  const actionsOf = (it: UnifiedItem): React.ReactNode[] => {
    if (it.kind === 'wrong' && it.wrong) {
      const w = it.wrong;
      const hasKp = Boolean(
        (w.subject_id || subjectFilter)
        && (w.knowledge_point_id || (w.knowledge_point && w.knowledge_point !== '待确认')),
      );
      const nodes: React.ReactNode[] = [
        <Tooltip key="redo" title={w.deleted ? '该题已从题库移除，仅可查看历史解析' : undefined}>
          <Button
            type="primary"
            size="small"
            icon={<PlayCircleOutlined />}
            disabled={Boolean(w.deleted)}
            data-testid={`task-wrong-redo-${w.question_id}`}
            onClick={() => gotoRedoWrong(w)}
          >
            原题重做
          </Button>
        </Tooltip>,
      ];
      if (hasKp) {
        nodes.push(
          <Button
            key="same-kp"
            size="small"
            data-testid={`task-wrong-samekp-${w.question_id}`}
            onClick={() => gotoSameKpWrong(w)}
          >
            同考点练习
          </Button>,
        );
      }
      nodes.push(
        <Button
          key="explain"
          size="small"
          type="text"
          icon={<EyeOutlined />}
          data-testid={`task-wrong-explain-${w.question_id}`}
          onClick={() => setExplainWrong(w)}
        >
          查看解析
        </Button>,
      );
      return nodes;
    }

    const nodes: React.ReactNode[] = [
      <Button key="go" type="primary" icon={<PlayCircleOutlined />} onClick={() => go(it)}>
        {actionLabel(it)}
      </Button>,
    ];
    if (canComplete(it) && !(it.task?.source === 'teacher_assignment' && it.task.assignment_id)) {
      nodes.push(<Button key="done" type="text" icon={<CheckOutlined />} onClick={() => onComplete(it)}>标记完成</Button>);
    }
    if (it.kind === 'task' && !(it.task?.source === 'teacher_assignment' && it.task.assignment_id)) {
      nodes.push(
        <Dropdown key="defer" menu={{ items: deferItems, onClick: ({ key }) => onReschedule(it, key) }}>
          <Button type="text" icon={<CalendarOutlined />}>改期</Button>
        </Dropdown>,
      );
    }
    if (it.kind === 'assignment') {
      nodes.push(<Button key="tutor" type="link" onClick={() => openTutor(it)}>去伴学</Button>);
    }
    return nodes;
  };

  const renderGroup = (list: UnifiedItem[], emptyText: string): React.ReactNode => {
    if (list.length === 0) {
      return <Text type="secondary" style={{ fontSize: 13 }}>{emptyText}</Text>;
    }
    return (
      <List
        className="task-list"
        size="small"
        dataSource={list}
        rowKey={(it) => it.key}
        renderItem={(it) => (
          <List.Item
            actions={actionsOf(it)}
            data-testid={it.kind === 'wrong' ? `task-wrong-item-${it.wrong?.question_id}` : it.kind === 'assignment' ? `task-asg-item-${it.assignment?.id}` : undefined}
          >
            <List.Item.Meta
              avatar={avatarOf(it)}
              title={(
                <Space wrap>
                  <Text strong>{it.title}</Text>
                  {it.overdue && <Tag color="red">已逾期</Tag>}
                  {kindTag(it)}
                </Space>
              )}
              description={(
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {it.courseTitle}
                  {it.detail ? ' · ' + it.detail : ''}
                  {it.due ? ' · ' + (it.overdue ? '应于 ' : '截止 ') + it.due : ''}
                </Text>
              )}
            />
          </List.Item>
        )}
      />
    );
  };

  const nowItems = [...overdueItems, ...todayItems];

  return (
    <div className="app-page app-page-narrow">
      <header className="page-header">
        <div className="page-heading">
          <div className="page-eyebrow">学习节奏</div>
          <Title level={1} className="page-title">任务与复习</Title>
          <Text className="page-subtitle">先处理现在要做的事，再查看之后的学习安排。</Text>
        </div>
        <Space className="page-actions" wrap>
          <Select
            allowClear
            data-testid="tasks-subject-select"
            value={subjectFilter || undefined}
            placeholder="全部学科"
            style={{ minWidth: 180 }}
            options={ctx.subjects.map((s) => ({ value: s.subject_id, label: s.name }))}
            onChange={(value) => handleSubjectFilterChange(String(value || ''))}
          />
          <Button type="text" icon={<ReloadOutlined />} aria-label="刷新任务" data-testid="tasks-refresh-btn" onClick={() => load()} />
        </Space>
      </header>

      {failed.length > 0 && (
        <Alert
          data-testid="tasks-partial-error-banner"
          type="warning" showIcon style={{ marginBottom: 12 }}
          message={'部分内容加载失败：' + failed.join('、')}
          description="其余内容已正常显示，可点重试再拉取一次。"
          action={<Button icon={<SyncOutlined />} data-testid="tasks-retry-btn" onClick={() => load()}>重试</Button>}
        />
      )}
      {ctx.forbidden && <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={ctx.forbidden} />}

      {loading || loadedScopeKey !== currentScopeKey ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 64 }}><Spin tip="正在加载任务…" /></div>
      ) : (
        <>
          {pendingAdjustments.length > 0 && (
            <Card
              size="small"
              style={{ marginBottom: 12 }}
              title={(
                <Space wrap>
                  {/* 2026-10-31：草案/过期提案降到次级位置——首屏属于"现在要做"，
                      待确认的调整默认折叠，点开才展示（不删除，仍可逐条处理）。 */}
                  <Tag color="orange">草案未生效</Tag>
                  <Text strong>学习计划调整（{pendingAdjustments.length} 条，默认已折叠）</Text>
                </Space>
              )}
            >
              <Collapse
                ghost
                items={[{
                  key: 'adjustments',
                  label: <Text type="secondary" style={{ fontSize: 13 }}>展开查看与确认（{pendingAdjustments.length} 条）</Text>,
                  children: (
                    <List
                      size="small"
                      dataSource={pendingAdjustments}
                      renderItem={(adj) => (
                        <List.Item actions={[
                          <Button key="apply" type="primary" size="small" onClick={() => onApply(adj)}>确认应用</Button>,
                          <Button key="reject" size="small" onClick={() => onReject(adj)}>忽略</Button>,
                        ]}>
                          <List.Item.Meta
                            title={<Text strong>{adj.summary || adj.reason || '学习计划调整建议'}</Text>}
                            description={(
                              <div>
                                {changesToText(adj).map((line, idx) => (
                                  <div key={idx} style={{ fontSize: 12 }}>· {line}</div>
                                ))}
                              </div>
                            )}
                          />
                        </List.Item>
                      )}
                    />
                  ),
                }]}
              />
            </Card>
          )}

          {items.length === 0 ? (
            <Card>
              <Empty description="现在没有待办。可以去开始学习，或先到资料库准备资料。">
                <Space>
                  <Button type="primary" onClick={() => navigate('/student')}>去开始学习</Button>
                  <Button onClick={() => navigate('/student/materials')}>去资料库</Button>
                </Space>
              </Empty>
            </Card>
          ) : (
            <>
              <section className="task-group" aria-labelledby="task-now-title">
                <div className="task-group-head">
                  <Title level={2} className="section-title" id="task-now-title">现在要做</Title>
                  <span className="task-group-count">{nowItems.length} 项{overdueItems.length > 0 ? ` · ${overdueItems.length} 项已逾期` : ''}</span>
                </div>
                {renderGroup(nowItems, '现在没有待办，可以去「开始学习」自由提问。')}
              </section>
              <section className="task-group task-future" aria-label="之后安排">
                <Collapse
                  ghost
                  defaultActiveKey={futureItems.length > 0 && nowItems.length === 0 ? ['future'] : []}
                  items={[{
                    key: 'future',
                    label: (
                      <span className="task-group-head" style={{ marginBottom: 0 }}>
                        <Text strong>之后安排</Text>
                        <span className="task-group-count">{futureItems.length} 项</span>
                      </span>
                    ),
                    children: renderGroup(futureItems, '之后还没有排期。'),
                  }]}
                />
              </section>
            </>
          )}
        </>
      )}

      <WrongQuestionExplainModal
        open={Boolean(explainWrong) && loadedScopeKey === currentScopeKey}
        wrong={explainWrong}
        subjectId={explainWrong?.subject_id || subjectFilter || undefined}
        onClose={() => setExplainWrong(null)}
        onRevealed={() => { void loadRef.current(); }}
        onRedo={(w) => gotoRedoWrong(w)}
        onSameKpPractice={(w) => gotoSameKpWrong(w)}
      />
    </div>
  );
};

export default TasksPage;
