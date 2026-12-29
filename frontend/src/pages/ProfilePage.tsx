import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert, Badge, Button, Card, Col, Input, List, Progress, Row, Segmented, Select, Space,
  Table, Tabs, Tag, Tooltip, Typography, message,
} from 'antd';
import {
  ApiOutlined, BookOutlined, BulbOutlined, ClockCircleOutlined, EditOutlined,
  ExperimentOutlined, EyeOutlined, FileTextOutlined, FormOutlined, MessageOutlined,
  PlayCircleOutlined, PrinterOutlined, ReloadOutlined, RightOutlined, RobotOutlined,
  SettingOutlined, UnorderedListOutlined, UserOutlined, WarningOutlined,
} from '@ant-design/icons';
import type { EChartsOption } from 'echarts';
import { AuthUser, isLoggedIn, me, updateProfile, uploadAvatar } from '../api/auth';
import {
  StudentFeedbackPoint, StudentFeedbackSummary, WrongQuestion,
  getQuizStats, getStudentFeedback, getWrongQuestions,
} from '../api/student';
import type { RecommendedLearningAction } from '../api/student';
import { listArtifacts } from '../api/tutor';
import { MemoryItem, getEffectiveMemory } from '../api/planAgent';
import { useCourse } from '../context/CourseContext';
import { useAuth } from '../context/AuthContext';
import UserAvatar from '../components/UserAvatar';
import { EmptyBlock, ErrorAlert, LoadingBlock, formatTime } from '../components/Teacher/common';
import PersonalizationSettings from '../components/PersonalizationSettings';
import SystemStatusPanel from '../components/SystemStatusPanel';
import EChart from '../components/EChart';
import LearningEvidence from '../components/LearningEvidence';
import WrongQuestionExplainModal from '../components/WrongQuestionExplainModal';
import ArtifactViewModal, { type ViewableArtifact } from '../components/ArtifactViewModal';
import DiagnosticBriefModal from '../components/StudentDiagnosticBrief/DiagnosticBriefModal';
import {
  buildDiagnosticBriefModel,
  type DiagnosticBriefModel,
} from '../components/StudentDiagnosticBrief/briefModel';
import type { GraphNode, KnowledgeGraphAction } from '../components/KnowledgeGraph';
import {
  getKnowledgePointLinks, pickPrimaryKnowledgePointLink,
} from '../components/KnowledgeGraph/learningState';

const KnowledgeGraph = React.lazy(() => import('../components/KnowledgeGraph'));

const { Text, Title } = Typography;

interface QuizStats {
  total_attempts: number;
  correct: number;
  wrong: number;
  pending_self_eval: number;
  accuracy: number | null;
}

interface ArtifactItem extends ViewableArtifact {
  id: string;
  kind: string;
  kind_label?: string;
  title: string;
  content?: any;
  node_id?: string | null;
  subject_id?: string | null;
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

const PROFILE_TABS = ['overview', 'graph', 'assets', 'account'] as const;
type ProfileTab = typeof PROFILE_TABS[number];
type StudentUiAction = 'explain' | 'practice' | 'prereq' | 'review' | 'adaptive_quiz' | 'plan';

function toStudentUiAction(raw?: string | null): StudentUiAction | null {
  if (raw === 'explain' || raw === 'practice' || raw === 'prereq' || raw === 'review' || raw === 'adaptive_quiz' || raw === 'plan') return raw;
  return null;
}

function errorText(error: unknown, fallback: string): string {
  const e = error as { response?: { data?: { detail?: string; message?: string } }; message?: string };
  return e?.response?.data?.detail || e?.response?.data?.message || e?.message || fallback;
}

/** 把后端布尔/0-1 数值统一成 boolean|null（避免 React 把数字 0 直接渲染成文字「0」）。 */
function normalizeIsCorrect(value: unknown): boolean | null {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return null;
}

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
  const { user: authUser, refreshUser } = useAuth();
  const { currentSubjectId, subjects, courses, status: courseStatus, select, selectSubject } = useCourse();
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const updateQuery = useCallback((patch: Record<string, string | null | undefined>, options?: { replace?: boolean }) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      Object.entries(patch).forEach(([key, value]) => {
        if (value == null || value === '') next.delete(key);
        else next.set(key, value);
      });
      return next;
    }, { replace: options?.replace ?? false });
  }, [setSearchParams]);
  // URL 状态：tab=overview|graph|assets|account & subject & days & node=<graphNodeId> & kp=<kpId>
  const tabParam = searchParams.get('tab');
  const activeTab: ProfileTab = (PROFILE_TABS as readonly string[]).includes(tabParam || '') ? (tabParam as ProfileTab) : 'overview';
  const daysParamRaw = Number(searchParams.get('days'));
  const days = [7, 30, 90].includes(daysParamRaw) ? daysParamRaw : 30;
  const urlSubject = searchParams.get('subject') || '';
  const graphNodeId = searchParams.get('node') || null;
  const graphKpId = searchParams.get('kp') || null;
  const setActiveTab = useCallback((next: string) => {
    updateQuery({ tab: next === 'overview' ? null : next });
  }, [updateQuery]);
  const setDays = useCallback((next: number) => updateQuery({ days: String(next) }), [updateQuery]);
  const [feedView, setFeedView] = useState<'focus' | 'kps'>('focus');
  const [chartView, setChartView] = useState<'trend' | 'causes'>('trend');
  const [feedExpanded, setFeedExpanded] = useState(false);
  const [teacherExpanded, setTeacherExpanded] = useState(false);
  const [wrongsExpanded, setWrongsExpanded] = useState(false);
  const [artifactsExpanded, setArtifactsExpanded] = useState(false);
  const [explainWrong, setExplainWrong] = useState<WrongQuestion | null>(null);
  const [viewingArtifact, setViewingArtifact] = useState<ArtifactItem | null>(null);
  const [briefOpen, setBriefOpen] = useState(false);
  const [briefSnapshot, setBriefSnapshot] = useState<DiagnosticBriefModel | null>(null);
  const [kpFilter, setKpFilter] = useState<'all' | 'focus' | 'strong'>('all');

  const [user, setUser] = useState<AuthUser | null>(authUser ?? null);
  const [userLoading, setUserLoading] = useState(!authUser);

  const [feedback, setFeedback] = useState<StudentFeedbackSummary | null>(null);
  const [quizStats, setQuizStats] = useState<QuizStats | null>(null);
  const [wrongs, setWrongs] = useState<WrongQuestion[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [loadedScope, setLoadedScope] = useState<{ userId: string | null; subjectId: string; days: number } | null>(null);
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [wrongsError, setWrongsError] = useState<string | null>(null);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [graphNodes, setGraphNodes] = useState<GraphNode[]>([]);
  // 图谱是否已完成一次加载（含空图/失败回调）：用于区分「正在定位」与「原节点已失效」。
  const [graphLoaded, setGraphLoaded] = useState(false);
  const [graphRefreshTick, setGraphRefreshTick] = useState(0);
  // P1-2b：URL node/kp 矛盾/失效时的纠正提示（node 权威；无节点时校验 kp 归属）
  const [urlNotice, setUrlNotice] = useState<{ kind: 'node-kp-mismatch' | 'kp-invalid'; message: string } | null>(null);
  const evidencePanelRef = useRef<HTMLDivElement>(null);
  // 移动端「查看证据」定位：等证据异步内容撑高后再次 scrollIntoView，避免只滚到加载中的小面板。
  const [evidenceLoaded, setEvidenceLoaded] = useState(false);
  const [evidenceScrollRequest, setEvidenceScrollRequest] = useState(0);
  const evidenceScrollPendingRef = useRef(false);
  const handleEvidenceLoaded = useCallback(() => setEvidenceLoaded(true), []);
  const dataSeqRef = useRef(0);
  const lastLoadedSubjectRef = useRef<string | null>(null);
  const lastAuthUserIdRef = useRef<string | null>(authUser?.id ?? null);
  const subjectInitRef = useRef(false);
  const pendingSubjectRef = useRef<string | null>(null);

  const loggedIn = isLoggedIn();
  // URL 的 subject 是首屏真源；等 CourseContext 就绪后再验证空课表场景，防止旧账号 URL 学科被误用。
  const subjectValid = !urlSubject
    || (subjects.length === 0 ? courseStatus !== 'ready' : subjects.some((s) => s.subject_id === urlSubject));
  const effectiveSubjectId = (urlSubject && subjectValid) ? urlSubject : (currentSubjectId || undefined);

  // 首屏：URL 指定学科则同步到全局课程上下文；无 URL subject 时用当前学科补全 URL。
  useEffect(() => {
    if (courseStatus !== 'ready') return;
    if (subjectInitRef.current) return;
    if (!subjects.length) {
      subjectInitRef.current = true;
      if (urlSubject) updateQuery({ subject: null, node: null, kp: null }, { replace: true });
      return;
    }
    subjectInitRef.current = true;
    if (urlSubject && subjects.some((s) => s.subject_id === urlSubject)) {
      if (urlSubject !== currentSubjectId) {
        pendingSubjectRef.current = urlSubject;
        const course = courses.find((c) => c.subject_id === urlSubject);
        if (course) select(course.course_id); else selectSubject(urlSubject);
      }
    } else if (urlSubject) {
      updateQuery({ subject: currentSubjectId || null, node: null, kp: null }, { replace: true });
    } else if (currentSubjectId) {
      updateQuery({ subject: currentSubjectId }, { replace: true });
    }
  }, [courseStatus, subjects, courses, urlSubject, currentSubjectId, select, selectSubject, updateQuery]);

  // 全局学科（顶栏）被切换时 → 同步 URL 并清空不再属于新学科的 node/kp（首次由 URL 同步上下文时不干扰深链）。
  useEffect(() => {
    if (!subjectInitRef.current) return;
    if (pendingSubjectRef.current) {
      if (currentSubjectId === pendingSubjectRef.current) pendingSubjectRef.current = null;
      return;
    }
    if (!currentSubjectId) return;
    if (urlSubject !== currentSubjectId) {
      updateQuery({ subject: currentSubjectId, node: null, kp: null }, { replace: true });
    }
  }, [currentSubjectId, urlSubject, updateQuery]);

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

  // 账号切换时彻底清零旧账号的所有档案切片、弹窗状态与学科初始化标记，绝不串号。
  useEffect(() => {
    const nextUid = authUser?.id ?? null;
    if (lastAuthUserIdRef.current !== nextUid) {
      lastAuthUserIdRef.current = nextUid;
      dataSeqRef.current += 1;
      subjectInitRef.current = false;
      pendingSubjectRef.current = null;
      lastLoadedSubjectRef.current = null;
      setFeedback(null);
      setQuizStats(null);
      setWrongs([]);
      setArtifacts([]);
      setMemories([]);
      setLoadedScope(null);
      setGraphNodes([]);
      setGraphLoaded(false);
      setExplainWrong(null);
      setViewingArtifact(null);
      setWrongsExpanded(false);
      setArtifactsExpanded(false);
      setDataError(null);
      setFeedbackError(null);
      setStatsError(null);
      setWrongsError(null);
      setArtifactsError(null);
      setMemoryError(null);
    }
    if (authUser) {
      setUser(authUser);
      setUserLoading(false);
    } else {
      void loadUser();
    }
  }, [authUser, loadUser]);

  const loadData = useCallback(async () => {
    const seq = ++dataSeqRef.current;
    const currentUid = authUser?.id ?? user?.id ?? null;
    if (!isLoggedIn() || !effectiveSubjectId) {
      lastLoadedSubjectRef.current = null;
      setFeedback(null); setQuizStats(null);
      setWrongs([]); setArtifacts([]); setMemories([]);
      setLoadedScope(null);
      setDataError(null); setFeedbackError(null);
      setStatsError(null); setWrongsError(null); setArtifactsError(null); setMemoryError(null);
      setDataLoading(false);
      return;
    }
    const sid = effectiveSubjectId;
    // 切换学科时立即清空上一学科的旧切片，避免在途或局部失败时跨科串数。
    if (lastLoadedSubjectRef.current !== sid) {
      lastLoadedSubjectRef.current = sid;
      setFeedback(null);
      setQuizStats(null);
      setWrongs([]);
      setArtifacts([]);
      setMemories([]);
      setLoadedScope(null);
      setExplainWrong(null);
      setViewingArtifact(null);
    }
    setDataLoading(true);
    setDataError(null);
    setFeedbackError(null);
    setStatsError(null);
    setWrongsError(null);
    setArtifactsError(null);
    setMemoryError(null);
    const [fb, q, w, a, mem] = await Promise.allSettled([
      getStudentFeedback(sid, days),
      getQuizStats(sid),
      getWrongQuestions(sid),
      listArtifacts(sid),
      getEffectiveMemory(sid),
    ]);
    if (seq !== dataSeqRef.current) return; // 旧响应不覆盖新学科/新周期/新账号
    if (fb.status === 'fulfilled') setFeedback(fb.value?.data ?? null);
    else {
      // 反馈失败必须明确报错，不能把空反馈当『未评估 / 没有证据』；其他已加载数据保留
      setFeedback(null);
      setFeedbackError(errorText(fb.reason, '学情反馈加载失败，请稍后重试'));
    }
    if (q.status === 'fulfilled') setQuizStats((q.value?.data as QuizStats) ?? null);
    else {
      setQuizStats(null);
      setStatsError(errorText(q.reason, '作答统计加载失败，请稍后重试'));
    }
    if (w.status === 'fulfilled') setWrongs(w.value?.data ?? []);
    else {
      setWrongs([]);
      setWrongsError(errorText(w.reason, '待清错题加载失败，请稍后重试'));
    }
    if (a.status === 'fulfilled') setArtifacts(Array.isArray(a.value) ? a.value as ArtifactItem[] : []);
    else {
      setArtifacts([]);
      setArtifactsError(errorText(a.reason, '学习成果加载失败，请稍后重试'));
    }
    if (mem.status === 'fulfilled') setMemories(mem.value?.data?.items ?? []);
    else {
      setMemories([]);
      setMemoryError(errorText(mem.reason, '学习记忆加载失败，请稍后重试'));
    }
    setLoadedScope({ userId: currentUid, subjectId: sid, days });
    if ([fb, q, w, a, mem].every((r) => r.status === 'rejected')) {
      setDataError('学习数据加载失败，请稍后重试');
    }
    setDataLoading(false);
  }, [effectiveSubjectId, days, authUser?.id, user?.id]);

  const refreshAll = useCallback(() => {
    setGraphRefreshTick((n) => n + 1);
    void loadData();
  }, [loadData]);

  useEffect(() => { loadData(); }, [loadData]);

  // 学科切换时旧图谱节点不可复用（防止把旧学科的节点映射/证据当作新学科结果）。
  useEffect(() => {
    setGraphNodes([]);
    setGraphLoaded(false);
    setWrongsExpanded(false);
    setArtifactsExpanded(false);
  }, [effectiveSubjectId]);

  const handleGraphLoaded = useCallback((nodes: GraphNode[]) => {
    setGraphNodes(nodes);
    setGraphLoaded(true);
  }, []);

  // 切换学科、统计周期或账号时立即关闭并丢弃旧简报快照，杜绝跨科/跨账号混入。
  useEffect(() => {
    setBriefOpen(false);
    setBriefSnapshot(null);
  }, [authUser?.id, effectiveSubjectId, days]);

  // 切换学科或时间周期时折叠回精简重点流，避免一次性摊开过多内容
  useEffect(() => {
    setFeedExpanded(false);
  }, [effectiveSubjectId, days]);

  const assetsReturnPath = useMemo(() => {
    const qs = new URLSearchParams();
    if (effectiveSubjectId) qs.set('subject', effectiveSubjectId);
    qs.set('days', String(days));
    qs.set('tab', 'assets');
    return `/me?${qs.toString()}`;
  }, [effectiveSubjectId, days]);

  const jumpStudy = useCallback((
    kp: string,
    action: 'explain' | 'practice' | 'prereq' | 'review' | 'adaptive_quiz' | 'plan',
    nodeId?: string | null,
    opts?: { graphNodeId?: string | null; kpId?: string | null; from?: string | null },
  ) => {
    if (!effectiveSubjectId) return;
    const qs = new URLSearchParams();
    qs.set('subject', effectiveSubjectId);
    if (kp) qs.set('kp', kp);
    if (nodeId) qs.set('node', nodeId);
    qs.set('action', action);
    qs.set('days', String(days));
    if (opts?.graphNodeId) qs.set('graphNode', opts.graphNodeId);
    if (opts?.kpId) qs.set('kpId', opts.kpId);
    if (opts?.from) qs.set('from', opts.from);
    navigate(`/student?${qs.toString()}`);
  }, [effectiveSubjectId, days, navigate]);

  const jumpRedoWrong = useCallback((w: WrongQuestion) => {
    const sid = w.subject_id || effectiveSubjectId || '';
    const qs = new URLSearchParams();
    if (sid) qs.set('subject', sid);
    qs.set('questionId', w.question_id);
    qs.set('action', 'redo');
    qs.set('days', String(days));
    if (w.knowledge_point_id) qs.set('kpId', w.knowledge_point_id);
    if (w.knowledge_point && w.knowledge_point !== '待确认') qs.set('kp', w.knowledge_point);
    qs.set('from', assetsReturnPath);
    navigate(`/student?${qs.toString()}`);
  }, [effectiveSubjectId, days, assetsReturnPath, navigate]);

  const jumpSameKpWrong = useCallback((w: WrongQuestion) => {
    const sid = w.subject_id || effectiveSubjectId || '';
    if (!sid) return;
    const qs = new URLSearchParams();
    qs.set('subject', sid);
    qs.set('action', 'practice');
    qs.set('days', String(days));
    if (w.knowledge_point_id) qs.set('kpId', w.knowledge_point_id);
    if (w.knowledge_point && w.knowledge_point !== '待确认') qs.set('kp', w.knowledge_point);
    qs.set('from', assetsReturnPath);
    navigate(`/student?${qs.toString()}`);
  }, [effectiveSubjectId, days, assetsReturnPath, navigate]);

  const jumpArtifactInTutor = useCallback((a: ViewableArtifact) => {
    const sid = a.subject_id || effectiveSubjectId || '';
    const qs = new URLSearchParams();
    if (sid) qs.set('subject', sid);
    qs.set('artifact', a.id);
    if (a.node_id) qs.set('node', a.node_id);
    qs.set('from', assetsReturnPath);
    navigate(`/student?${qs.toString()}`);
  }, [effectiveSubjectId, assetsReturnPath, navigate]);

  const handleSubjectChange = (sid: string) => {
    setUrlNotice(null);
    updateQuery({ subject: sid, node: null, kp: null });
    const course = courses.find((c) => c.subject_id === sid);
    if (course) select(course.course_id);
    else selectSubject(sid);
  };

  // ==================== 图谱选中 ↔ URL ↔ 证据面板（同一 selectNode 逻辑） ====================
  const selectedGraphNode = useMemo(
    () => (graphNodeId ? graphNodes.find((n) => n.id === graphNodeId) || null : null),
    [graphNodeId, graphNodes],
  );
  const graphNodeMissing = Boolean(graphLoaded && graphNodeId && !selectedGraphNode && graphNodes.length > 0);
  const selectedGraphLabel = selectedGraphNode?.label
    || (!graphNodeId
      ? '尚未选择节点'
      : !graphLoaded
        ? '正在定位所选节点…'
        : graphNodes.length > 0
          ? '原选中节点已失效'
          : '暂无图谱节点');
  const selectedNodeLinks = getKnowledgePointLinks(selectedGraphNode?.learning_state);
  const selectedNodeHasLinks = selectedNodeLinks.length > 0;
  const primaryNodeKp = pickPrimaryKnowledgePointLink(selectedNodeLinks);
  const graphKpMatchesNode = Boolean(graphKpId && selectedNodeLinks.some((l) => l.knowledge_point_id === graphKpId));
  const nodePending = Boolean(graphNodeId && !graphLoaded);
  // P1-2b：节点存在且带 KP 链路时以节点为准；URL kp 与节点链不一致则用节点主 KP（同时纠正 URL 并提示）。
  // 不再出现“高亮去括号、右侧展示整式化简并标外部选中”。多点节点内的合法 kp 切换继续保留。
  const selectedKpId = nodePending
    ? null
    : selectedGraphNode && selectedNodeHasLinks
      ? (graphKpMatchesNode ? graphKpId : (primaryNodeKp?.knowledge_point_id || null))
      : (graphKpId || primaryNodeKp?.knowledge_point_id || null);
  const selectedKpName = selectedKpId
    ? (selectedNodeLinks.find((l) => l.knowledge_point_id === selectedKpId)?.knowledge_point
       || feedback?.knowledge_points?.find((p) => p.knowledge_point_id === selectedKpId)?.knowledge_point
       || null)
    : null;
  const nodeKpMismatch = Boolean(graphLoaded && selectedGraphNode && selectedNodeHasLinks && graphKpId && !graphKpMatchesNode);

  useEffect(() => { setEvidenceLoaded(false); }, [selectedKpId, selectedGraphNode?.id]);
  useEffect(() => {
    if (!evidenceScrollPendingRef.current || !evidenceLoaded) return;
    const timer = window.setTimeout(() => {
      evidencePanelRef.current?.scrollIntoView({ block: 'start' });
      evidenceScrollPendingRef.current = false;
    }, 60);
    return () => window.clearTimeout(timer);
  }, [evidenceScrollRequest, evidenceLoaded]);

  // 链接纠错：① node↔kp 矛盾（node 权威，自动 replace 纠正 kp 并提示）② 无 node 时 kp 不属于本学科（清除并提示）。
  useEffect(() => {
    if (nodeKpMismatch) {
      const correctedKp = primaryNodeKp?.knowledge_point_id || null;
      const correctedName = primaryNodeKp?.knowledge_point || selectedGraphNode?.label || '';
      updateQuery({ tab: 'graph', kp: correctedKp }, { replace: true });
      setUrlNotice({
        kind: 'node-kp-mismatch',
        message: `链接中的知识点与所选图谱节点不一致，已按所选图谱节点纠正为「${correctedName}」的证据。`,
      });
      return;
    }
    if (graphLoaded && !graphNodeId && graphKpId && feedback && !feedbackError) {
      const known = (feedback.knowledge_points || []).some((p) => p.knowledge_point_id === graphKpId)
        || graphNodes.some((n) => getKnowledgePointLinks(n.learning_state).some((l) => l.knowledge_point_id === graphKpId));
      if (!known) {
        updateQuery({ kp: null }, { replace: true });
        setUrlNotice({ kind: 'kp-invalid', message: '链接中的知识点不存在或不属于当前学科，已清除该定位并保留当前学科。' });
      }
    }
  }, [nodeKpMismatch, primaryNodeKp, selectedGraphNode, graphLoaded, graphNodeId, graphKpId, feedback, feedbackError, graphNodes, updateQuery]);

  const selectGraphNode = useCallback((nodeId: string | null, kpId?: string | null) => {
    setUrlNotice(null);
    if (!nodeId) { updateQuery({ node: null, kp: kpId ?? null }); return; }
    const node = graphNodes.find((n) => n.id === nodeId) || null;
    const primaryKp = pickPrimaryKnowledgePointLink(getKnowledgePointLinks(node?.learning_state))?.knowledge_point_id || null;
    updateQuery({ tab: 'graph', node: nodeId, kp: kpId === undefined ? primaryKp : kpId });
  }, [graphNodes, updateQuery]);

  const handleNodeSelect = useCallback((node: GraphNode | null) => {
    setUrlNotice(null);
    if (!node) { updateQuery({ node: null, kp: null }); return; }
    const primary = pickPrimaryKnowledgePointLink(getKnowledgePointLinks(node.learning_state));
    updateQuery({ tab: 'graph', node: node.id, kp: primary?.knowledge_point_id || null });
  }, [updateQuery]);

  const selectKp = useCallback((kpId: string) => {
    if (!kpId) return;
    setUrlNotice(null);
    const hit = graphNodes.find((n) => getKnowledgePointLinks(n.learning_state).some((l) => l.knowledge_point_id === kpId));
    if (hit) updateQuery({ tab: 'graph', node: hit.id, kp: kpId });
    else updateQuery({ tab: 'graph', kp: kpId });
  }, [graphNodes, updateQuery]);

  const openGraphForPoint = useCallback((point: {
    graphNodeId?: string | null; kpId?: string | null; kpName?: string | null;
  }) => {
    setUrlNotice(null);
    const kpName = point.kpName || null;
    let node = point.graphNodeId ? graphNodes.find((n) => n.id === point.graphNodeId) || null : null;
    if (!node && point.kpId) {
      node = graphNodes.find((n) => getKnowledgePointLinks(n.learning_state).some((l) => l.knowledge_point_id === point.kpId)) || null;
    }
    // 只有完全没有 kpId 的旧入口才允许按名称兜底；有 kpId 但图谱未确认关联（如 contained 候选）
    // 时不再按名称自动高亮节点，避免把待确认候选冒充成已绑定。
    if (!node && !point.kpId && kpName) node = graphNodes.find((n) => n.label === kpName) || null;
    let kp = point.kpId || null;
    if (!kp && node) {
      const links = getKnowledgePointLinks(node.learning_state);
      kp = links.find((l) => l.knowledge_point === kpName)?.knowledge_point_id
        || pickPrimaryKnowledgePointLink(links)?.knowledge_point_id || null;
    }
    updateQuery({ tab: 'graph', node: point.graphNodeId || node?.id || null, kp });
  }, [graphNodes, updateQuery]);

  const handleGraphAction = useCallback((action: KnowledgeGraphAction) => {
    const target = toStudentUiAction(action.type);
    if (!target || !effectiveSubjectId) return;
    const kpName = action.kpName || action.label || '';
    const point = (feedback?.knowledge_points || []).find((p) => p.knowledge_point === kpName);
    jumpStudy(kpName, target, action.nodeId || null, {
      graphNodeId: action.graphNodeId || point?.graph_node_id || null,
      kpId: action.kpId || point?.knowledge_point_id || null,
    });
  }, [effectiveSubjectId, feedback, jumpStudy]);

  const handleEvidenceAction = useCallback((rec: RecommendedLearningAction) => {
    if (!effectiveSubjectId) return;
    const target = toStudentUiAction(rec.type) || 'practice';
    const kpName = rec.concept || '';
    const point = (feedback?.knowledge_points || []).find(
      (p) => (rec.knowledge_point_id && p.knowledge_point_id === rec.knowledge_point_id) || (kpName && p.knowledge_point === kpName),
    );
    const sameAsSelected = Boolean(kpName && selectedKpName && kpName === selectedKpName);
    const graphNodeId = rec.graph_node_id || (sameAsSelected ? selectedGraphNode?.id : null) || point?.graph_node_id || null;
    const kpId = rec.knowledge_point_id || (sameAsSelected ? selectedKpId : null) || point?.knowledge_point_id || null;
    const mapNodeId = rec.map_node_id || (sameAsSelected ? (selectedGraphNode?.learning_state?.map_node_id || null) : null);
    jumpStudy(kpName || selectedKpName || '', target, mapNodeId, { graphNodeId, kpId });
  }, [effectiveSubjectId, feedback, selectedGraphNode, selectedKpId, selectedKpName, jumpStudy]);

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
  const pendingSelfEval = quizStats?.pending_self_eval ?? 0;
  const accuracyText = quizStats?.accuracy != null
    ? `${Math.round(quizStats.accuracy * 100)}%`
    : pendingSelfEval > 0
      ? '待判分'
      : '—';
  const kpList = feedback?.knowledge_points || [];
  const forgettingAlerts = feedback?.forgetting_alerts || [];
  const teacherFeedback = feedback?.teacher_feedback || [];
  const pretestFeedback = feedback?.practice_pretest_feedback || [];
  const errorCauses = feedback?.error_causes || [];
  const progress = feedback?.progress;
  const accDelta = progress?.accuracy_delta;
  const hasLearningData = totalAttempts > 0 || kpList.length > 0 || wrongs.length > 0
    || teacherFeedback.length > 0 || pretestFeedback.length > 0;
  const currentSubjectName = subjects.find((s) => s.subject_id === effectiveSubjectId)?.name || '未选学科';
  const currentCourseTitle = courses.find((c) => c.subject_id === effectiveSubjectId)?.title || null;
  const activeUserId = authUser?.id ?? user?.id ?? null;

  const criticalSliceErrors: Array<{ label: string; detail: string }> = [
    ...(feedbackError ? [{ label: '学情反馈', detail: feedbackError }] : []),
    ...(statsError ? [{ label: '作答统计', detail: statsError }] : []),
    ...(wrongsError ? [{ label: '待清错题', detail: wrongsError }] : []),
  ];
  const allSliceErrors: Array<{ label: string; detail: string }> = [
    ...criticalSliceErrors,
    ...(artifactsError ? [{ label: '学习成果', detail: artifactsError }] : []),
    ...(memoryError ? [{ label: '学习记忆', detail: memoryError }] : []),
  ];
  const hasCriticalSliceError = criticalSliceErrors.length > 0;

  const briefScopeReady = Boolean(
    effectiveSubjectId
    && !dataLoading
    && !userLoading
    && !dataError
    && !hasCriticalSliceError
    && feedback !== null
    && quizStats !== null
    && loadedScope
    && loadedScope.subjectId === effectiveSubjectId
    && loadedScope.days === days
    && loadedScope.userId === activeUserId
    && feedback.subject_id === effectiveSubjectId
    && feedback.days === days,
  );
  const briefDisabledReason = briefScopeReady
    ? ''
    : hasCriticalSliceError
      ? `部分关键数据加载失败（${criticalSliceErrors.map((e) => e.label).join('、')}），暂不可生成简报，请先重试加载`
      : '请先选择学科并等待当前学情加载完成';

  const handleOpenBrief = () => {
    if (!briefScopeReady || !effectiveSubjectId) return;
    const model = buildDiagnosticBriefModel({
      snapshotKey: `${effectiveSubjectId}|${days}`,
      studentName: displayName,
      subjectId: effectiveSubjectId,
      subjectName: currentSubjectName,
      courseTitle: currentCourseTitle,
      days,
      feedback,
      feedbackError,
      quizStats,
      quizStatsError: statsError,
      wrongs: wrongsError ? null : wrongs,
      wrongsError,
      artifacts: artifactsError ? null : artifacts,
      artifactsError,
    });
    setBriefSnapshot(model);
    setBriefOpen(true);
  };

  // 主卡优先目标：后端 priority_target 是唯一权威；缺失时回退 weakest/next_action/首个知识点（不硬编码示例）
  const priorityTarget: StudentFeedbackPoint | null = feedback?.priority_target
    || kpList.find((p) => p.stage === 'weak' || p.stage === 'forgetting')
    || (feedback?.next_action
      ? kpList.find((p) => p.knowledge_point === feedback.next_action?.concept
        || Boolean(feedback.next_action?.knowledge_point_id && p.knowledge_point_id === feedback.next_action?.knowledge_point_id))
      : undefined)
    || kpList[0]
    || null;
  const priorityStatusLabel = priorityTarget ? (priorityTarget.display_status_label || priorityTarget.stage_label || '') : '';
  const priorityStatusTone = priorityTarget ? (priorityTarget.display_status || priorityTarget.stage || '') : '';
  const priorityTagColor = ({ weak: 'error', forgetting: 'warning', developing: 'processing', mastered: 'success' } as Record<string, string>)[priorityStatusTone] || 'default';
  const recentEvidenceSource = (priorityTarget?.recent_evidence?.length ? priorityTarget : kpList.find((p) => (p.recent_evidence?.length || 0) > 0)) || null;
  const recentEvidence = recentEvidenceSource?.recent_evidence || [];

  const openGraphForPriority = () => {
    if (priorityTarget) {
      openGraphForPoint({
        graphNodeId: priorityTarget.graph_node_id,
        kpId: priorityTarget.knowledge_point_id,
        kpName: priorityTarget.knowledge_point,
      });
      return;
    }
    const na = feedback?.next_action;
    if (na) {
      openGraphForPoint({ graphNodeId: na.graph_node_id, kpId: na.knowledge_point_id, kpName: na.concept });
      return;
    }
    setActiveTab('graph');
  };

  // 主 CTA 永远执行 next_action（甲：先补前置：去括号）；主卡标题/优先标签/查看图谱/最近证据用 priority_target（甲：整式化简）
  const runPrimaryAction = () => {
    const na = feedback?.next_action;
    if (!na) return;
    const point = kpList.find((p) => (na.knowledge_point_id && p.knowledge_point_id === na.knowledge_point_id)
      || p.knowledge_point === na.concept);
    jumpStudy(na.concept, toStudentUiAction(na.kind) || 'practice', na.map_node_id || null, {
      graphNodeId: na.graph_node_id || point?.graph_node_id || null,
      kpId: na.knowledge_point_id || point?.knowledge_point_id || null,
    });
  };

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
          <div data-testid="profile-practice-feedback" style={{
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
    graphNodeId?: string | null;
    kpId?: string | null;
    kpName?: string;
  }

  const unifiedFeed: FeedEntry[] = (() => {
    const out: FeedEntry[] = [];
    kpList
      .filter((p) => p.stage === 'weak' || p.stage === 'developing')
      .forEach((p) => {
        const preEntry = p.prerequisite_diagnosis?.weak_prerequisites?.[0];
        const pre = preEntry?.concept;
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
          onPrimary: () => jumpStudy(pre || p.knowledge_point, pre ? 'prereq' : 'explain', undefined, {
            graphNodeId: pre ? null : p.graph_node_id,
            kpId: pre ? (preEntry?.kp_id || null) : p.knowledge_point_id,
          }),
          secondaryLabel: '定制练',
          onSecondary: () => jumpStudy(p.knowledge_point, 'adaptive_quiz', null, {
            graphNodeId: p.graph_node_id,
            kpId: p.knowledge_point_id,
          }),
          graphNodeId: p.graph_node_id,
          kpId: p.knowledge_point_id,
          kpName: p.knowledge_point,
        });
      });

    forgettingAlerts.forEach((a) => {
      const retPct = a.retrievability != null ? Math.round(a.retrievability * 100) : null;
      const alertGraphNodeId = (a as typeof a & { graph_node_id?: string | null }).graph_node_id || null;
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
        onPrimary: () => jumpStudy(a.knowledge_point, 'review', null, { kpId: a.knowledge_point_id || null }),
        graphNodeId: alertGraphNodeId,
        kpId: a.knowledge_point_id || null,
        kpName: a.knowledge_point,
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
              value={effectiveSubjectId || undefined}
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
            <Tooltip title={briefScopeReady ? '基于当前已加载真实记录生成可打印/PDF 简报（不调用大模型）' : briefDisabledReason}>
              <span>
                <Button
                  icon={<PrinterOutlined />}
                  disabled={!briefScopeReady}
                  data-testid="profile-open-brief-btn"
                  data-brief-blocked-reason={briefScopeReady ? '' : hasCriticalSliceError ? 'slice_error' : 'loading'}
                  onClick={handleOpenBrief}
                >
                  导出诊断简报
                </Button>
              </span>
            </Tooltip>
            <Button type="primary" icon={<RobotOutlined />} onClick={() => navigate('/student')}>
              进入 AI 伴学
            </Button>
            <Tooltip title="刷新数据">
              <Button icon={<ReloadOutlined />} onClick={refreshAll} loading={dataLoading} />
            </Tooltip>
            <Tooltip title="系统设置">
              <Button icon={<SettingOutlined />} onClick={() => navigate('/settings')} />
            </Tooltip>
          </Space>
        </div>
      </Card>

      {dataError && <div style={{ marginBottom: 12 }}><ErrorAlert message={dataError} onRetry={refreshAll} /></div>}
      {!dataError && allSliceErrors.length > 0 && (
        <div style={{ marginBottom: 12 }} data-testid="profile-partial-error-banner">
          <Alert
            type={hasCriticalSliceError ? 'error' : 'warning'}
            showIcon
            message={`部分学情数据加载失败：${allSliceErrors.map((e) => e.label).join('、')}`}
            description={
              hasCriticalSliceError
                ? `失败模块已标为「加载失败/数据不可用」，不会按 0 次作答或无记录展示；在重试恢复前已暂停生成诊断简报。详情：${allSliceErrors.map((e) => `${e.label}（${e.detail}）`).join('；')}`
                : `失败模块已标为「加载失败」，其余已成功数据可正常查看。详情：${allSliceErrors.map((e) => `${e.label}（${e.detail}）`).join('；')}`
            }
            action={
              <Button size="small" data-testid="profile-partial-retry-btn" onClick={refreshAll}>
                重试加载
              </Button>
            }
          />
        </div>
      )}

      {/* 仅首次加载 / 切换学科时用整页 loading 占位；同一学科切换 7/30/90 天时保留已挂载的页签与图谱，
          避免无意义卸载重建公共图谱、ECharts 与证据面板（只刷新近期动态相关数据）。 */}
      {dataLoading && !(feedback && feedback.subject_id === effectiveSubjectId) ? (
        <Card><LoadingBlock tip="正在汇总学情反馈…" /></Card>
      ) : !effectiveSubjectId ? (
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
          <div data-testid="profile-priority-card">
          <Card
            size="small"
            style={{ marginBottom: 14 }}
            styles={{ body: { padding: '16px 20px' } }}
          >
            {feedbackError && !feedback ? (
              <div data-testid="profile-feedback-error">
                <Alert
                  type="error"
                  showIcon
                  message="学情反馈加载失败"
                  description={`${feedbackError}（没有把失败当作无证据；其他已加载数据仍保留）`}
                  action={<Button size="small" onClick={refreshAll}>重试</Button>}
                />
              </div>
            ) : !hasLearningData && (statsError || wrongsError) ? (
              <div data-testid="profile-critical-slice-error">
                <Alert
                  type="error"
                  showIcon
                  message="部分关键学情数据加载失败，暂无法确认当前作答与错题记录"
                  description={`${criticalSliceErrors.map((e) => `${e.label}：${e.detail}`).join('；')}（未按 0 次作答或暂无记录处理）`}
                  action={<Button size="small" onClick={refreshAll}>重试</Button>}
                />
              </div>
            ) : !hasLearningData ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
                <div>
                  <Text strong style={{ fontSize: 15 }}>还没有作答记录</Text>
                  <div style={{ marginTop: 4 }}>
                    <Text type="secondary" style={{ fontSize: 13 }}>
                      去「AI 伴学」提一个问题或做 2 道练习题，这里就会按轻重缓急为你整理学习反馈。
                    </Text>
                  </div>
                </div>
                <Space>
                  <Button type="primary" onClick={() => navigate('/student')}>开始学习</Button>
                  <Button icon={<ApiOutlined />} data-testid="profile-open-graph" onClick={() => setActiveTab('graph')}>在图谱中查看</Button>
                </Space>
              </div>
            ) : (
              <Row gutter={[20, 14]} align="middle">
                {/* 左侧主焦点：结论 + 行动 + 攻克顺序 */}
                <Col xs={24} lg={14}>
                  <Space direction="vertical" size={10} style={{ width: '100%' }}>
                    <div>
                      <Space size={8} align="center" style={{ marginBottom: 6 }} wrap>
                        <BulbOutlined style={{ color: 'var(--color-primary)' }} />
                        <Text type="secondary" style={{ fontSize: 12, fontWeight: 600 }}>当前最值得学</Text>
                        {priorityTarget && (
                          <Tag color={priorityTagColor} style={{ margin: 0 }} data-testid="profile-priority-status">
                            {priorityStatusLabel || '待评估'}
                          </Tag>
                        )}
                      </Space>
                      <div data-testid="profile-priority-kp" style={{ fontSize: 19, fontWeight: 700, color: 'var(--color-text)', lineHeight: 1.45 }}>
                        {priorityTarget?.knowledge_point || feedback?.headline || '按当前节奏稳步巩固中'}
                      </div>
                      {feedback?.headline && priorityTarget && (
                        <div style={{ fontSize: 14, color: 'var(--color-text)', marginTop: 2 }}>
                          {feedback.headline}
                        </div>
                      )}
                      {priorityTarget?.status_reason && (
                        <div style={{ fontSize: 12.5, color: 'var(--color-text-secondary)', marginTop: 2 }}>
                          {priorityTarget.status_reason}
                        </div>
                      )}
                    </div>
                    {feedback?.next_action && (
                      <div style={{ fontSize: 13, color: 'var(--color-text-secondary)', lineHeight: 1.55 }}>
                        <Text strong style={{ fontSize: 13 }}>下一步：</Text>
                        {feedback.next_action.label || actionBtnText(feedback.next_action.kind)}
                        {feedback.next_action.reason ? ` — ${feedback.next_action.reason}` : ''}
                      </div>
                    )}

                    <Space size={8} wrap>
                      {feedback?.next_action && (
                        <Button
                          type="primary"
                          data-testid="profile-primary-action"
                          onClick={runPrimaryAction}
                        >
                          {feedback.next_action.label || actionBtnText(feedback.next_action.kind)}
                        </Button>
                      )}
                      <Button
                        icon={<FormOutlined />}
                        data-testid="profile-custom-practice"
                        onClick={() => {
                          const target = priorityTarget || kpList[0];
                          jumpStudy(
                            target?.knowledge_point || feedback?.next_action?.concept || '',
                            'adaptive_quiz',
                            null,
                            { graphNodeId: target?.graph_node_id || null, kpId: target?.knowledge_point_id || null },
                          );
                        }}
                      >
                        定制练题
                      </Button>
                      <Button icon={<ApiOutlined />} data-testid="profile-open-graph" onClick={openGraphForPriority}>
                        在图谱中查看
                      </Button>
                      <Button
                        icon={<RobotOutlined />}
                        data-testid="profile-plan"
                        onClick={() => jumpStudy('', 'plan')}
                      >
                        学习规划
                      </Button>
                    </Space>

                    {recentEvidence.length > 0 && (
                      <div className="profile-recent-evidence" data-testid="profile-recent-evidence">
                        <div className="profile-recent-head">
                          <strong>最近真实作答依据</strong>
                          <span>
                            {recentEvidenceSource?.knowledge_point ? `「${recentEvidenceSource.knowledge_point}」· ` : ''}
                            最近 {Math.min(recentEvidence.length, 3)} 条真实作答
                          </span>
                        </div>
                        {recentEvidence.slice(0, 3).map((ev) => {
                          const evOk = normalizeIsCorrect(ev.is_correct);
                          return (
                          <div
                            key={ev.attempt_id}
                            className="profile-recent-item"
                            data-testid="profile-recent-evidence-item"
                            data-attempt-id={ev.attempt_id}
                          >
                            <span className={`profile-ev-verdict ${evOk === true ? 'is-ok' : evOk === false ? 'is-bad' : 'is-pending'}`}>
                              {evOk === true ? '对' : evOk === false ? '错' : '待判'}
                            </span>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div className="profile-recent-stem" title={ev.stem}>{ev.stem}</div>
                              <div className="profile-recent-meta">
                                <span>本人作答：{ev.user_answer_text || ev.user_answer || '（未作答）'}</span>
                                {ev.teacher_regraded && <Tag color="purple" style={{ marginInlineEnd: 0 }}>教师改判</Tag>}
                                {ev.error_label && <Tag color="orange" style={{ marginInlineEnd: 0 }}>{ev.error_label}</Tag>}
                                <span>{formatTime(ev.created_at)}</span>
                              </div>
                            </div>
                          </div>
                          );
                        })}
                      </div>
                    )}

                    {(feedback?.learning_chain?.length || 0) > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, fontSize: 12, paddingTop: 2 }}>
                        <Text type="secondary">建议顺序：</Text>
                        {feedback!.learning_chain!.map((step, idx) => {
                          const stepAction = toStudentUiAction(step.action) || 'explain';
                          return (
                          <React.Fragment key={step.step_no}>
                            {idx > 0 && <RightOutlined style={{ fontSize: 10, color: 'var(--color-text-faint)' }} />}
                            <span className="profile-chain-step">
                              <Tooltip title={`${step.reason}（点击立即执行：${step.action_label}）`}>
                                <button
                                  type="button"
                                  data-testid="profile-chain-step"
                                  data-kp-id={step.knowledge_point_id || ''}
                                  onClick={() => jumpStudy(step.concept, stepAction, step.map_node_id || step.node_id || null, {
                                    graphNodeId: step.graph_node_id || null,
                                    kpId: step.knowledge_point_id || null,
                                  })}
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
                              <Tooltip title="在图谱中查看这个知识点">
                                <button
                                  type="button"
                                  className="profile-chain-graph"
                                  aria-label={`在图谱中查看 ${step.concept}`}
                                  data-testid="profile-point-graph-button"
                                  data-source="chain"
                                  data-kp-id={step.knowledge_point_id || ''}
                                  onClick={() => openGraphForPoint({
                                    graphNodeId: step.graph_node_id || null,
                                    kpId: step.knowledge_point_id || null,
                                    kpName: step.concept,
                                  })}
                                >
                                  <ApiOutlined />
                                </button>
                              </Tooltip>
                            </span>
                          </React.Fragment>
                          );
                        })}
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
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>累计正确率（全历史）</div>
                        {statsError || !quizStats ? (
                          <div style={{ marginTop: 2 }} data-testid="profile-stats-error">
                            <span style={{ fontSize: 15, fontWeight: 600, color: '#cf1322' }}>加载失败</span>
                            <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>统计数据不可用</div>
                          </div>
                        ) : (
                          <>
                            <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 2 }}>
                              <span style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--color-text)' }}>
                                {accuracyText}
                              </span>
                              <span style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>
                                作答 {totalAttempts} 次{pendingSelfEval > 0 ? `（待判 ${pendingSelfEval}）` : ''}
                              </span>
                            </div>
                            {accDelta != null && (
                              <Tag color={accDelta >= 0 ? 'success' : 'error'} style={{ marginTop: 3, marginInlineEnd: 0, fontSize: 11 }}>
                                近7天 {accDelta >= 0 ? '+' : ''}{Math.round(accDelta * 100)}%
                              </Tag>
                            )}
                          </>
                        )}
                      </Col>
                      <Col span={12} style={{ borderLeft: '1px solid var(--color-border-light)', paddingLeft: 12 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>已评估知识点</div>
                        {feedbackError || !summary ? (
                          <div style={{ marginTop: 2, fontSize: 15, fontWeight: 600, color: '#cf1322' }}>加载失败</div>
                        ) : (
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, marginTop: 2 }}>
                            <span style={{ fontSize: 20, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--color-text)' }}>
                              {evaluated}
                            </span>
                            <span style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
                              / {summary.total_points ?? 0}
                            </span>
                          </div>
                        )}
                      </Col>
                      <Col span={12} style={{ borderTop: '1px solid var(--color-border-light)', paddingTop: 8 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>复测转对</div>
                        {feedbackError || !progress ? (
                          <div style={{ marginTop: 2, fontSize: 15, fontWeight: 600, color: '#cf1322' }}>加载失败</div>
                        ) : (
                          <div style={{ fontSize: 17, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--color-success-text)', marginTop: 1 }}>
                            {progress.recovered_questions ?? 0} <span style={{ fontSize: 12, fontWeight: 400 }}>题</span>
                          </div>
                        )}
                      </Col>
                      <Col
                        span={12}
                        style={{ borderTop: '1px solid var(--color-border-light)', borderLeft: '1px solid var(--color-border-light)', paddingTop: 8, paddingLeft: 12, cursor: 'pointer' }}
                        onClick={() => setActiveTab('assets')}
                      >
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>待清错题</div>
                        {wrongsError ? (
                          <div style={{ marginTop: 1 }} data-testid="profile-wrongs-error">
                            <span style={{ fontSize: 15, fontWeight: 600, color: '#cf1322' }}>加载失败</span>
                            <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>错题数据不可用</div>
                          </div>
                        ) : (
                          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 1 }}>
                            <span style={{ fontSize: 17, fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: wrongs.length > 0 ? '#d97706' : 'var(--color-text)' }}>
                              {wrongs.length} <span style={{ fontSize: 12, fontWeight: 400 }}>道</span>
                            </span>
                            <span style={{ fontSize: 11, color: 'var(--color-primary)' }}>查看 →</span>
                          </div>
                        )}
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
          </div>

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
                    feedbackError && !feedback ? (
                      <div data-testid="profile-overview-error" style={{ padding: '10px 0' }}>
                        <Alert
                          type="error"
                          showIcon
                          message="学情反馈加载失败，暂时无法展示诊断与知识点"
                          description={`${feedbackError}（未把失败当作无证据；错题、成果等其他已加载数据仍保留）`}
                          action={<Button size="small" onClick={refreshAll}>重试</Button>}
                        />
                      </div>
                    ) : (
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
                                      {(item.kpId || item.graphNodeId || item.kpName) && (
                                        <Button
                                          size="small"
                                          type="link"
                                          icon={<ApiOutlined />}
                                          style={{ paddingInline: 6 }}
                                          data-testid="profile-point-graph-button"
                                          data-source="focus"
                                          data-kp-id={item.kpId || ''}
                                          onClick={() => openGraphForPoint({ graphNodeId: item.graphNodeId, kpId: item.kpId, kpName: item.kpName || item.title })}
                                        >
                                          在图谱中查看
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
                                    width: 230,
                                    render: (_: unknown, r: StudentFeedbackPoint) => {
                                      const preEntry = r.prerequisite_diagnosis?.weak_prerequisites?.[0];
                                      const pre = preEntry?.concept;
                                      return (
                                        <Space size={2}>
                                          {pre && (
                                            <Button size="small" type="link" danger style={{ padding: '0 4px' }}
                                                    onClick={() => jumpStudy(pre, 'prereq', null, { kpId: preEntry?.kp_id || null })}>
                                              补前置
                                            </Button>
                                          )}
                                          <Button size="small" type="link" icon={<BookOutlined />} style={{ padding: '0 4px' }}
                                                  onClick={() => jumpStudy(r.knowledge_point, 'explain', null, { graphNodeId: r.graph_node_id, kpId: r.knowledge_point_id })}>
                                            精讲
                                          </Button>
                                          <Button size="small" type="link" icon={<FormOutlined />} style={{ padding: '0 4px' }}
                                                  onClick={() => jumpStudy(r.knowledge_point, 'adaptive_quiz', null, { graphNodeId: r.graph_node_id, kpId: r.knowledge_point_id })}>
                                            定制练
                                          </Button>
                                          <Button
                                            size="small"
                                            type="link"
                                            icon={<ApiOutlined />}
                                            style={{ padding: '0 4px' }}
                                            data-testid="profile-point-graph-button"
                                            data-source="kps"
                                            data-kp-id={r.knowledge_point_id || ''}
                                            onClick={() => openGraphForPoint({ graphNodeId: r.graph_node_id, kpId: r.knowledge_point_id, kpName: r.knowledge_point })}
                                          >
                                            图谱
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
                    )
                  ),
                },
                {
                  key: 'graph',
                  label: (
                    <Space size={6}>
                      <ApiOutlined />
                      <span data-testid="profile-graph-tab">知识图谱热力</span>
                      {(feedback?.root_causes?.length || 0) > 0 && (
                        <Badge count={feedback!.root_causes!.length} size="small" />
                      )}
                    </Space>
                  ),
                  children: (
                    <React.Suspense fallback={<LoadingBlock tip="加载知识图谱…" />}>
                      <div className="profile-graph-layout" data-testid="profile-graph-view">
                        <Row gutter={[16, 16]} align="top">
                          <Col xs={24} lg={15}>
                            <div className="profile-graph-toolbar">
                              <div
                                className="profile-selected-node"
                                data-testid="graph-selected-node"
                                data-node-id={selectedGraphNode?.id || ''}
                              >
                                <span className="profile-selected-label">当前选中节点</span>
                                <strong data-testid="graph-selected-node-label">{selectedGraphLabel}</strong>
                                {selectedKpName && <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>{selectedKpName}</Tag>}
                                {(selectedGraphNode?.learning_state?.display_status_label || selectedGraphNode?.learning_state?.status_label) && (
                                  <Tag style={{ marginInlineEnd: 0 }}>
                                    {selectedGraphNode?.learning_state?.display_status_label || selectedGraphNode?.learning_state?.status_label}
                                  </Tag>
                                )}
                              </div>
                              <div className="profile-graph-toolbar-actions">
                                {(graphNodeId || selectedKpId) && (
                                  <Button
                                    size="small"
                                    type="primary"
                                    ghost
                                    data-testid="profile-view-evidence"
                                    onClick={() => {
                                      evidenceScrollPendingRef.current = true;
                                      evidencePanelRef.current?.scrollIntoView({ block: 'start' });
                                      setEvidenceScrollRequest((n) => n + 1);
                                    }}
                                  >
                                    查看证据
                                  </Button>
                                )}
                                <label className="profile-node-select-label">
                                  <span>切换节点</span>
                                  <select
                                    data-testid="profile-graph-node-select"
                                    aria-label="选择要查看证据的图谱节点"
                                    value={graphNodeId || ''}
                                    onChange={(event) => selectGraphNode(event.target.value || null)}
                                    disabled={graphNodes.length === 0}
                                  >
                                    <option value="">未选择节点</option>
                                    {graphNodes.map((n) => (
                                      <option key={n.id} value={n.id}>{n.label}</option>
                                    ))}
                                  </select>
                                </label>
                              </div>
                            </div>
                            {urlNotice && (
                              <Alert
                                data-testid="profile-url-notice"
                                data-kind={urlNotice.kind}
                                type="warning"
                                showIcon
                                style={{ marginBottom: 10 }}
                                message={urlNotice.kind === 'node-kp-mismatch' ? '链接定位不一致，已自动纠正' : '链接中的知识点已失效'}
                                description={urlNotice.message}
                              />
                            )}
                            {graphNodeMissing && (
                              <Alert
                                data-testid="graph-node-missing"
                                type="warning"
                                showIcon
                                style={{ marginBottom: 10 }}
                                message="原选中的图谱节点已失效（图谱可能已更新）"
                                description="已保留该知识点的证据；请重新选择节点查看新的图谱关系与学习状态。"
                                action={(
                                  <Button
                                    size="small"
                                    data-testid="graph-node-clear-stale"
                                    onClick={() => updateQuery({ node: null })}
                                  >
                                    清除失效定位
                                  </Button>
                                )}
                              />
                            )}
                            <KnowledgeGraph
                              subjectId={effectiveSubjectId}
                              mode="student"
                              focusedGraphNodeId={graphNodeId}
                              hidePopup
                              onNodeSelect={handleNodeSelect}
                              onAction={handleGraphAction}
                              refreshToken={graphRefreshTick}
                              onGraphLoaded={handleGraphLoaded}
                            />
                          </Col>
                          <Col xs={24} lg={9}>
                            <div
                              className="profile-evidence-panel"
                              data-testid="profile-evidence-panel"
                              ref={evidencePanelRef}
                              tabIndex={-1}
                            >
                              <LearningEvidence
                                mode="student"
                                subjectId={effectiveSubjectId}
                                node={selectedGraphNode}
                                selectedKpId={selectedKpId}
                                onSelectKp={selectKp}
                                onAction={handleEvidenceAction}
                                onRefresh={refreshAll}
                                refreshToken={`${graphRefreshTick}|${graphNodeId || ''}|${graphKpId || ''}`}
                                onLoaded={handleEvidenceLoaded}
                              />
                            </div>
                          </Col>
                        </Row>
                      </div>
                    </React.Suspense>
                  ),
                },
                {
                  key: 'assets',
                  label: (
                    <Space size={6}>
                      <FileTextOutlined />
                      <span>错题与成果</span>
                      {!wrongsError && wrongs.length > 0 && <Badge count={wrongs.length} color="#f59e0b" size="small" />}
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
                          {wrongsError ? (
                            <div data-testid="profile-assets-wrongs-error">
                              <ErrorAlert message={`待清错题加载失败：${wrongsError}`} onRetry={refreshAll} />
                            </div>
                          ) : wrongs.length === 0 ? (
                            <EmptyBlock description="暂无待清错题。">
                              <Button size="small" onClick={() => navigate('/student')}>去做几道练习</Button>
                            </EmptyBlock>
                          ) : (
                            <>
                              <List
                                size="small"
                                dataSource={wrongsExpanded ? wrongs : wrongs.slice(0, 6)}
                                rowKey={(w) => w.question_id}
                                renderItem={(w) => {
                                  const hasKp = Boolean(
                                    w.knowledge_point_id
                                    || (w.knowledge_point && w.knowledge_point !== '待确认'),
                                  );
                                  const itemActions: React.ReactNode[] = [
                                    <Tooltip key="redo" title={w.deleted ? '该题已从题库移除，仅可查看历史解析' : undefined}>
                                      <Button
                                        size="small"
                                        type="link"
                                        icon={<PlayCircleOutlined />}
                                        disabled={Boolean(w.deleted)}
                                        style={{ padding: 0 }}
                                        data-testid={`profile-wrong-redo-${w.question_id}`}
                                        onClick={() => jumpRedoWrong(w)}
                                      >
                                        原题重做
                                      </Button>
                                    </Tooltip>,
                                  ];
                                  if (hasKp) {
                                    itemActions.push(
                                      <Button
                                        key="same-kp"
                                        size="small"
                                        type="link"
                                        style={{ padding: 0 }}
                                        data-testid={`profile-wrong-samekp-${w.question_id}`}
                                        onClick={() => jumpSameKpWrong(w)}
                                      >
                                        同考点练
                                      </Button>,
                                    );
                                  }
                                  itemActions.push(
                                    <Button
                                      key="explain"
                                      size="small"
                                      type="link"
                                      icon={<EyeOutlined />}
                                      style={{ padding: 0 }}
                                      data-testid={`profile-wrong-explain-${w.question_id}`}
                                      onClick={() => setExplainWrong(w)}
                                    >
                                      查看解析
                                    </Button>,
                                  );
                                  return (
                                    <List.Item actions={itemActions} data-testid={`profile-wrong-item-${w.question_id}`}>
                                      <List.Item.Meta
                                        title={<Text ellipsis={{ tooltip: w.stem }} style={{ fontSize: 13 }}>{w.stem}</Text>}
                                        description={
                                          <Space size={4} wrap>
                                            {w.knowledge_point && <Tag>{w.knowledge_point}</Tag>}
                                            {w.error_label && <Tag color="orange">{w.error_label}</Tag>}
                                            {w.source_channel === 'teacher_assignment' && <Tag color="blue">来自教师作业</Tag>}
                                            {w.revealed && <Tag color="gold">已看解析</Tag>}
                                            {w.teacher_regraded && <Tag color="blue">含教师评语</Tag>}
                                            {w.deleted && <Tag color="red">题目已移除</Tag>}
                                          </Space>
                                        }
                                      />
                                    </List.Item>
                                  );
                                }}
                              />
                              {wrongs.length > 6 && (
                                <div style={{ textAlign: 'center', marginTop: 8 }}>
                                  <Button
                                    size="small"
                                    type="link"
                                    onClick={() => setWrongsExpanded((v) => !v)}
                                  >
                                    {wrongsExpanded ? '收起部分错题' : `展开全部 ${wrongs.length} 道待清错题`}
                                  </Button>
                                </div>
                              )}
                            </>
                          )}
                        </Card>
                      </Col>

                      <Col xs={24} lg={12}>
                        <Space direction="vertical" size={14} style={{ width: '100%' }}>
                          <Card
                            size="small"
                            type="inner"
                            title={<Space><FileTextOutlined />最近学习成果</Space>}
                            extra={<Text type="secondary" style={{ fontSize: 12 }}>{artifactsError ? '加载失败' : `${artifacts.length} 项`}</Text>}
                          >
                            {artifactsError ? (
                              <div data-testid="profile-assets-artifacts-error">
                                <ErrorAlert message={`学习成果加载失败：${artifactsError}`} onRetry={refreshAll} />
                              </div>
                            ) : artifacts.length === 0 ? (
                              <EmptyBlock description="在 AI 伴学里整理笔记或生成学习路线后会保存在这里。" />
                            ) : (
                              <>
                                <List
                                  size="small"
                                  dataSource={artifactsExpanded ? artifacts : artifacts.slice(0, 5)}
                                  rowKey={(a) => a.id}
                                  renderItem={(a) => (
                                    <List.Item
                                      data-testid={`profile-artifact-item-${a.id}`}
                                      actions={[
                                        <Button
                                          key="view"
                                          size="small"
                                          type="link"
                                          style={{ padding: 0 }}
                                          data-testid={`profile-artifact-view-${a.id}`}
                                          onClick={() => setViewingArtifact(a)}
                                        >
                                          查看
                                        </Button>,
                                        <Button
                                          key="goto"
                                          size="small"
                                          type="link"
                                          style={{ padding: 0 }}
                                          data-testid={`profile-artifact-goto-${a.id}`}
                                          onClick={() => jumpArtifactInTutor(a)}
                                        >
                                          回到伴学
                                        </Button>,
                                      ]}
                                    >
                                      <List.Item.Meta
                                        title={
                                          <Space size={6} wrap>
                                            <Tag color="green">{a.kind_label || a.kind}</Tag>
                                            <Text ellipsis={{ tooltip: a.title }} style={{ maxWidth: 240 }}>{a.title}</Text>
                                            {a.edited && <Tag>已编辑</Tag>}
                                            {a.stale && <Tag color="orange">资料已更新</Tag>}
                                          </Space>
                                        }
                                        description={<Text type="secondary" style={{ fontSize: 11 }}>更新于 {formatTime(a.updated_at)}</Text>}
                                      />
                                    </List.Item>
                                  )}
                                />
                                {artifacts.length > 5 && (
                                  <div style={{ textAlign: 'center', marginTop: 8 }}>
                                    <Button
                                      size="small"
                                      type="link"
                                      onClick={() => setArtifactsExpanded((v) => !v)}
                                    >
                                      {artifactsExpanded ? '收起成果列表' : `展开全部 ${artifacts.length} 项学习成果`}
                                    </Button>
                                  </div>
                                )}
                              </>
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
                            {memoryError ? (
                              <div data-testid="profile-assets-memory-error">
                                <ErrorAlert message={`学习记忆加载失败：${memoryError}`} onRetry={refreshAll} />
                              </div>
                            ) : memories.length === 0 ? (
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

      <WrongQuestionExplainModal
        open={Boolean(explainWrong)}
        wrong={explainWrong}
        subjectId={explainWrong?.subject_id || effectiveSubjectId}
        onClose={() => setExplainWrong(null)}
        onRevealed={() => { void loadData(); }}
        onRedo={(w) => jumpRedoWrong(w)}
        onSameKpPractice={(w) => jumpSameKpWrong(w)}
      />

      <ArtifactViewModal
        open={Boolean(viewingArtifact)}
        artifact={viewingArtifact}
        onClose={() => setViewingArtifact(null)}
        onOpenInTutor={(a) => jumpArtifactInTutor(a)}
      />

      <DiagnosticBriefModal
        open={briefOpen}
        model={briefSnapshot}
        onClose={() => {
          setBriefOpen(false);
          setBriefSnapshot(null);
        }}
      />
    </div>
  );
};

export default ProfilePage;
