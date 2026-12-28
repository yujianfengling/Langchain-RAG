import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert, Button, Checkbox, Collapse, Drawer, Dropdown, Input, Popover, Segmented, Select, Space, Spin,
  Tag, Tooltip, Typography, message as antdMessage,
} from 'antd';
import {
  ApiOutlined, ArrowLeftOutlined, AudioOutlined, BookOutlined, BulbOutlined, CheckCircleOutlined, CloseOutlined, DatabaseOutlined,
  DownOutlined, FileTextOutlined, FormOutlined, HighlightOutlined, HistoryOutlined,
  MenuFoldOutlined, MenuOutlined, MenuUnfoldOutlined, MoreOutlined,
  PartitionOutlined, PlusOutlined, ReloadOutlined, RightOutlined, SendOutlined,
  StopOutlined,
  ReadOutlined, AimOutlined,
} from '@ant-design/icons';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useCourse } from '../../context/CourseContext';
import { useIsNarrow } from '../../hooks/useIsNarrow';
import {
  deleteArtifact, generateKnowledgeMap, getKnowledgeMap, getMapNode,
  setNodeStatus, cancelTurn,
  getTurn, getTutorSession, getTutorResume, listArtifacts, listTutorConversations, listTurns, streamTutorTurn, updateArtifact, updateTutorSession,
  type GuidanceMode, type TutorSource,
} from '../../api/tutor';
import { useAuth } from '../../context/AuthContext';
import { getHome } from '../../api/student';
import { getModelStatus } from '../../api/models';
import { MarkdownText } from './markdown';
import MapTree, { type MapNode } from './MapTree';
import PracticeCard, { type PracticeQuestion } from './PracticeCard';
import SourcePanel from './SourcePanel';
import WhiteboardModal from './WhiteboardModal';
import LectureNotesModal from './LectureNotesModal';
import QuietNotice from '../QuietNotice';
import type { KnowledgeGraphAction } from '../KnowledgeGraph';

const KnowledgeGraph = React.lazy(() => import('../KnowledgeGraph'));

/** 第2章排在第10章前面。pad 后的字符串比较即可，不必拆成数字数组。 */
const naturalFileKey = (name: string): string =>
  (name || '').replace(/\d+/g, (digits) => digits.padStart(8, '0')).toLowerCase();
import './tutor.css';

const { Text, Title } = Typography;
const { TextArea } = Input;

// 2026-11-14：白板入口按要求移到「正在学」工具条（开始学习/做练习右侧），
// 白板弹窗与历史轮次的「用这轮资料打开白板」随之恢复；顶部动作栏不再重复放，
// 此开关仅留作后续恢复顶部入口时使用。引导模式入口维持隐藏。
const WHITEBOARD_VISIBLE = false;
const GUIDANCE_VISIBLE = false;

/**
 * 路线状态的中文兜底。
 * 后端 capabilities/知识地图会给 status_labels，但缺失时界面绝不能回落到英文键
 * （实测截图里出现过 new/learning/practicing/passed/needs_review 的英文图例）。
 * 状态含义保持真实业务口径：一次"检测通过"不等于永久掌握，复习后仍会回到待复习。
 */
const STATUS_FALLBACK: Record<string, string> = {
  new: '未开始',
  learning: '学习中',
  practicing: '待检测',
  passed: '检测通过',
  needs_review: '待复习',
};

export interface TutorWorkspaceProps {
  initialSubjectId?: string;
  initialDocIds?: string[];
  initialNodeId?: string;
  initialPrompt?: string;
  initialAbility?: string;
  role?: 'student' | 'teacher';
  greeting?: string;
  /** 从学情档案/图谱带 action 进入时的针对性练习状态机视图（loading/error/empty/exhausted/ready/review…） */
  targetedPractice?: TargetedPracticeView | null;
  /** 返回来源页的站内地址；仅接受白名单路径，其余忽略 */
  returnTo?: string | null;
  /** 返回按钮文案（默认「返回学情档案」） */
  returnLabel?: string | null;
  /** 从个人档案点击某条学习成果进入时，自动展开右栏并聚焦该成果 */
  initialArtifactId?: string | null;
  /** 路线节点不可信/未找到等提示（如实呈现，不假装已定位） */
  initialNotice?: string | null;
}

export type TargetedPracticeState =
  | 'idle' | 'loading' | 'error' | 'empty' | 'exhausted' | 'ready' | 'review'
  | 'invalid_kp' | 'ambiguous_kp' | 'not_found' | 'forbidden';

export interface TargetedPracticeView {
  state: TargetedPracticeState;
  action: string | null;
  actionLabel?: string | null;
  kpName?: string | null;
  kpId?: string | null;
  mode: 'answerable' | 'review';
  questions: PracticeQuestion[];
  history: PracticeQuestion[];
  counts: { total: number; answerable: number; history: number };
  warnings: string[];
  error?: string | null;
  errorStatus?: number | null;
  /** 单题原题重做模式标识（区别于整知识点练习） */
  singleQuestion?: boolean;
  /** 单题模式下服务端当前状态：是否仍在错题本、此前是否查看过解析 */
  inWrongBook?: boolean;
  questionRevealed?: boolean;
  /** 单题模式下切换到同考点新题练习（离线题库优先，不触发 LLM） */
  onSwitchSameKp?: () => void;
  /** 仅用户显式点击“生成变式练习（AI）”时使用 */
  generatePrompt: string;
  onRetry: () => void;
  onStartReview: () => void;
  onBackAnswerable: () => void;
}

function toCorrectFlag(value: unknown): boolean | null {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return null;
}

/** returnTo 白名单：只允许站内学生学习闭环路径（防开放重定向）。 */
const ALLOWED_RETURN_PATHS = new Set(['/me', '/student', '/student/tasks', '/student/assignments']);

function sanitizeReturnTo(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
    const url = new URL(raw, base);
    if (url.origin !== base) return null;
    if (!ALLOWED_RETURN_PATHS.has(url.pathname)) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  streaming?: boolean;
  error?: string;
  sources?: TutorSource[];
  citedIds?: number[];
  trace?: { tool: string; label: string; summary: string; ok: boolean }[];
  messageType?: string;
  payload?: any;
  askUser?: { question: string; options: string[] } | null;
  notices?: { level: string; message: string }[];
}

/** 把历史轮次转成消息气泡。
 *
 *  接口按时间**倒序**返回，这里翻回正序；一问一答各占一条，
 *  这样点知识点时看到的就是"当时的对话"，而不是一堆摘要。
 */
const historyToMessages = (rows: any[]): ChatMessage[] => {
  const out: ChatMessage[] = [];
  [...(rows || [])].reverse().forEach((t) => {
    if (t.user_message) {
      out.push({ id: 'hist-u-' + t.id, role: 'user', content: t.user_message });
    }
    if (t.answer) {
      out.push({ id: 'hist-a-' + t.id, role: 'assistant', content: t.answer, error: t.status === 'CANCELLED' ? '本轮已中断' : t.status === 'FAILED' ? '本轮未完成' : undefined });
    }
    if (!t.answer && ['CANCELLED', 'FAILED'].includes(t.status)) {
      out.push({ id: 'hist-a-' + t.id, role: 'assistant', content: '',
        error: t.status === 'CANCELLED' ? '本轮已中断' : '本轮未完成' });
    }
    // 这一轮出的题挂在**同一条历史**下面：题目属于那次出题，
    // 删掉这条历史时它们一起消失（后端软删），不再另起一块。
    if (Array.isArray(t.questions) && t.questions.length > 0) {
      out.push({
        id: 'hist-q-' + t.id,
        role: 'assistant',
        content: '',
        messageType: 'quiz',
        payload: { quiz: t.questions },
      });
    }
  });
  return out;
};

const TutorWorkspace: React.FC<TutorWorkspaceProps> = ({
  initialSubjectId, initialDocIds, initialNodeId, initialPrompt, initialAbility, role = 'student', greeting,
  targetedPractice, returnTo, returnLabel, initialArtifactId, initialNotice,
}) => {
  const ctx = useCourse();
  const navigate = useNavigate();
  const isNarrow = useIsNarrow();
  const reduceMotion = useReducedMotion();
  /**
   * 右栏（引用原文/学习成果/执行详情）在 1366px 及以下改为**覆盖式抽屉**：
   * 并排展开会把正文挤到难读（实测 1366px 时三栏只剩 ~700px），
   * 抽屉只覆盖、不改变主区宽度，关闭后空间立即归还。
   */
  const isNarrowForPanel = useIsNarrow('(max-width: 1559px)');
  const [subjectId, setSubjectId] = useState<string>(initialSubjectId || '');
  const [sessionLoading, setSessionLoading] = useState(false);
  const [sessionReady, setSessionReady] = useState('');
  const [resumeLoading, setResumeLoading] = useState(!initialSubjectId);
  const [resumeNotice, setResumeNotice] = useState<string | null>(null);
  const manualSubjectRef = useRef(false);
  const conversationRequest = useRef(0);
  const nodeHistoryRequested = useRef(Boolean(initialNodeId));
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [materials, setMaterials] = useState<any[]>([]);
  const [selectedDocs, setSelectedDocs] = useState<string[]>(initialDocIds || []);
  const [scopeLabel, setScopeLabel] = useState('');
  const [scopeInvalid, setScopeInvalid] = useState<any[]>([]);

  // ability 的权威值在后端会话（updateTutorSession）；本地只写不读，保留 setter 兼容各入口
  const [, setAbility] = useState('chat');
  // 讲解方式：direct=直接回答（默认，保持旧行为）；socratic=先问再提示，不直接给答案。
  const [guidanceMode, setGuidanceMode] = useState<GuidanceMode>('direct');
  const [modeSaving, setModeSaving] = useState(false);
  const [boardOpen, setBoardOpen] = useState(false);
  /** 点引用角标进来时要定位的来源 id；nonce 保证连点同一号也能重新定位。 */
  const [boardFocus, setBoardFocus] = useState<{ id: number; nonce: number } | null>(null);
  /** 白板当前要展示的课件依据：直接来自本轮回答，或从历史轮次的事件里恢复 */
  const [boardSources, setBoardSources] = useState<TutorSource[]>([]);
  const [boardCitedIds, setBoardCitedIds] = useState<number[]>([]);
  const [lectureOpen, setLectureOpen] = useState(false);
  const [graphDrawerOpen, setGraphDrawerOpen] = useState(false);
  const initialActionFired = useRef(false);
  const [map, setMap] = useState<any>(null);
  const [mapLoading, setMapLoading] = useState(false);
  const [currentNode, setCurrentNode] = useState<string>(initialNodeId || '');
  const [nodeDetail, setNodeDetail] = useState<any>(null);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const safeReturnTo = useMemo(() => sanitizeReturnTo(returnTo), [returnTo]);
  const tp = targetedPractice || null;
  const hasTargeted = Boolean(tp && tp.state !== 'idle');
  const [targetedAnswered, setTargetedAnswered] = useState(0);
  const [practiceRetryNonce, setPracticeRetryNonce] = useState(0);
  const [reviewConsolidateNotice, setReviewConsolidateNotice] = useState<string | null>(null);
  // 本轮作答回执：只有 answerPractice 成功返回才置位（区分 待判分 / 已判分）；未作答不得声称已记录。
  const [answerReceipt, setAnswerReceipt] = useState<{ pending: boolean; verdict: 'correct' | 'wrong' | 'pending' } | null>(null);
  // 新一轮练习（切到重练/返回可答题/重新查询）时，重置本页“已答计数”。
  useEffect(() => {
    setTargetedAnswered(0);
  }, [tp?.state, tp?.mode, tp?.questions, practiceRetryNonce]);
  useEffect(() => {
    setReviewConsolidateNotice(null);
  }, [subjectId, tp?.kpId]);
  useEffect(() => {
    if (tp?.state && tp.state !== 'review' && tp.state !== 'loading') {
      setReviewConsolidateNotice(null);
    }
  }, [tp?.state]);
  // 历史记录（2026-10-03）：后端一直有 /tutor/turns，但学生端此前没有任何入口，
  // 关掉页面就再也找不回之前的讲解。这里补上列表与回看。
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [history, setHistory] = useState<any[]>([]);
  /** 旧格式散轮（无 conversation_id）：只读可查看，不假装可续聊 */
  const [looseTurns, setLooseTurns] = useState<any[]>([]);
  // 2026-10-31（ui-simplify）：会话化历史。conversationId 为空 = 新对话（首次发送时生成）。
  const { user: authUser } = useAuth();
  const [conversationId, setConversationId] = useState<string | null>(null);
  /** 本次挂载是否已完成自动恢复/用户已显式操作——之后不再自动抢焦点 */
  const resumeSettledRef = React.useRef(false);
  /** 服务端会话上下文（含持久化的 conversation_id），供自动恢复读取 */
  const sessionCtxRef = React.useRef<any>(null);
  /** 当前展开的历史轮次：打开白板时优先用这一轮的 sources */
  const [historyFocusId, setHistoryFocusId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [stages, setStages] = useState<string[]>([]);
  const [artifacts, setArtifacts] = useState<any[]>([]);
  const [focusSource, setFocusSource] = useState<number | null>(null);
  const [panelSources, setPanelSources] = useState<TutorSource[]>([]);
  const [panelCitedIds, setPanelCitedIds] = useState<number[]>([]);
  const [leftOpen, setLeftOpen] = useState(false);
  /** 桌面左栏收起后只留一条展开按钮。窄屏仍走抽屉，不读这个状态。 */
  const [leftDocked, setLeftDocked] = useState(() => {
    try { return window.sessionStorage.getItem('tutor.leftDock') !== '0'; }
    catch { return true; }
  });
  const setDock = useCallback((next: boolean) => {
    setLeftDocked(next);
    try { window.sessionStorage.setItem('tutor.leftDock', next ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
  }, []);
  const [rightOpen, setRightOpen] = useState(Boolean(initialArtifactId));
  const panelPrefKey = useMemo(() => `tutor.rightPanel:${subjectId || 'default'}`, [subjectId]);
  const panelTriggerRef = useRef<HTMLElement | null>(null);
  const leftPanelRef = useRef<HTMLDivElement>(null);
  const rightPanelRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const stickToBottomRef = useRef(true);
  /** 用户是否停在底部：不在底部时显示"回到底部"浮钮 */
  const [atBottom, setAtBottom] = useState(true);

  useEffect(() => {
    if (initialArtifactId) {
      setRightOpen(true);
      return;
    }
    if (typeof window === 'undefined') return;
    setRightOpen(window.sessionStorage.getItem(panelPrefKey) === '1');
  }, [panelPrefKey, initialArtifactId]);

  useEffect(() => {
    if (initialNodeId && !currentNode && !resumeSettledRef.current) {
      setCurrentNode(initialNodeId);
    }
  }, [initialNodeId, currentNode]);
  const toggleRightPanel = useCallback((next: boolean, trigger?: HTMLElement) => {
    if (next && trigger) panelTriggerRef.current = trigger;
    if (next) setLeftOpen(false);
    setRightOpen(next);
    try { window.sessionStorage.setItem(panelPrefKey, next ? '1' : '0'); } catch { /* 隐私模式忽略 */ }
  }, [panelPrefKey]);
  const openLeftPanel = useCallback((trigger: HTMLElement) => {
    panelTriggerRef.current = trigger;
    toggleRightPanel(false);
    setLeftOpen(true);
  }, [toggleRightPanel]);
  const restorePanelFocus = useCallback(() => {
    const trigger = panelTriggerRef.current;
    if (trigger?.isConnected) trigger.focus();
  }, []);

  // 覆盖面板统一处理 Esc、焦点约束与关闭后的焦点归还。
  useEffect(() => {
    if (!leftOpen && !rightOpen) return undefined;
    const overlay = leftOpen || isNarrow || isNarrowForPanel;
    const panel = leftOpen ? leftPanelRef.current : rightPanelRef.current;
    const frame = overlay ? window.requestAnimationFrame(() => {
      panel?.querySelector<HTMLElement>('[data-panel-close], button, [tabindex="0"]')?.focus();
    }) : 0;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (leftOpen) setLeftOpen(false); else toggleRightPanel(false);
        return;
      }
      if (!overlay || event.key !== 'Tab' || !panel) return;
      const focusable = [...panel.querySelectorAll<HTMLElement>(
        'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]',
      )].filter((element) => element.offsetParent !== null);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener('keydown', onKey);
    };
  }, [leftOpen, rightOpen, isNarrow, isNarrowForPanel, toggleRightPanel]);

  const abortRef = useRef<AbortController | null>(null);
  const activeTurnRef = useRef<string | null>(null);
  // 路由切换或页面卸载时中止未完成的流，避免旧请求继续更新已离开的页面。
  useEffect(() => () => { abortRef.current?.abort(); }, []);
  const listRef = useRef<HTMLDivElement>(null);
  const lastNoticeRef = useRef<any[]>([]);
  const turnSourcesRef = useRef<TutorSource[]>([]);
  const turnCitedRef = useRef<number[]>([]);
  const turnTraceRef = useRef<any[]>([]);
  const lastSourcesRef = useRef<TutorSource[]>([]);
  const lastCitedRef = useRef<number[]>([]);
  const lastTraceRef = useRef<any[]>([]);

  /** 首页和登录共用服务端学习记录；深链从不等待/采用最近位置。 */
  useEffect(() => {
    if (initialSubjectId || !authUser?.id || role !== 'student') {
      setResumeLoading(false);
      return;
    }
    let alive = true;
    setResumeLoading(true);
    void getTutorResume().then((data) => {
      if (!alive || manualSubjectRef.current) return;
      setResumeNotice(data.notice || null);
      if (data.subject_id) setSubjectId(data.subject_id);
    }).catch(() => {
      if (alive) setResumeNotice('暂时无法恢复上次位置，请手动选择学科。');
    }).finally(() => { if (alive) setResumeLoading(false); });
    return () => { alive = false; };
  }, [initialSubjectId, authUser?.id, role]);

  useEffect(() => {
    if (role !== 'student' && !subjectId && ctx.currentSubjectId) setSubjectId(ctx.currentSubjectId);
  }, [role, subjectId, ctx.currentSubjectId]);

  const selectionEpoch = useRef(0);
  const activeSubject = useRef(subjectId);
  activeSubject.current = subjectId;
  const nodeRequest = useRef(0);
  const loadSession = useCallback(async (sid: string) => {
    if (!sid) return;
    const epoch = selectionEpoch.current;
    setSessionLoading(true);
    setSessionReady('');
    setSessionError(null);
    try {
      const data = await getTutorSession(sid);
      if (sid !== activeSubject.current || epoch !== selectionEpoch.current) return;
      sessionCtxRef.current = data.context || null;
      if (data.notice) setResumeNotice(data.notice);
      setMaterials(data.materials || []);
      setScopeLabel(data.scope?.label || '');
      setScopeInvalid(data.scope?.invalid || []);
      const stored = (data.context?.material_scope?.selected_doc_ids || []) as string[];
      if (!manualSubjectRef.current && initialDocIds && initialDocIds.length) {
        setSelectedDocs(initialDocIds);
        await updateTutorSession({ subject_id: sid, doc_ids: initialDocIds });
      } else {
        setSelectedDocs(stored);
      }
      if (sid !== activeSubject.current || epoch !== selectionEpoch.current) return;
      if (data.context?.ability) setAbility(data.context.ability);
      setGuidanceMode(GUIDANCE_VISIBLE && data.context?.guidance_mode === 'socratic' ? 'socratic' : 'direct');
      if (initialNodeId && !manualSubjectRef.current) {
        // 深链是明确选择；只保存节点位置，不把旧会话重新归到此节点。
        await updateTutorSession({ subject_id: sid, node_id: initialNodeId });
      } else if (!resumeSettledRef.current) setCurrentNode(data.context?.current_node_id || '');
      if (sid !== activeSubject.current || epoch !== selectionEpoch.current) return;
      const items = await listArtifacts(sid).catch(() => []);
      if (sid === activeSubject.current && epoch === selectionEpoch.current) setArtifacts(items);
    } catch (e: any) {
      const detail = e?.response?.data?.detail || '会话加载失败';
      if (sid === activeSubject.current && epoch === selectionEpoch.current) setSessionError(detail);
    } finally {
      if (sid === activeSubject.current && epoch === selectionEpoch.current) {
        setSessionLoading(false);
        setSessionReady(sid);
      }
    }
  }, [initialDocIds, initialNodeId]);

  const loadMap = useCallback(async (sid: string) => {
    if (!sid) return;
    setMapLoading(true);
    try {
      const data = await getKnowledgeMap(sid);
      if (sid !== activeSubject.current) return;
      setMap(data.map || null);
    } catch {
      if (sid === activeSubject.current) setMap(null);
    } finally {
      if (sid === activeSubject.current) setMapLoading(false);
    }
  }, []);

  // 每天进来的第一入口：上次学到哪（student/home.last_position），一键回到该知识点
  const [lastPosition, setLastPosition] = useState<any>(null);
  const [pendingKp, setPendingKp] = useState<string | null>(null);
  useEffect(() => {
    if (role !== 'student' || !authUser?.id) return;
    let alive = true;
    getHome(subjectId || undefined).then((res: any) => {
      if (alive) setLastPosition(res?.data?.last_position || null);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [role, authUser?.id, subjectId]);
  useEffect(() => {
    if (!pendingKp || mapLoading) return;
    const nodes = map?.nodes || [];
    const hit = nodes.find((n: any) => n.label === pendingKp && n.level !== 'chapter')
      || nodes.find((n: any) => n.label === pendingKp);
    if (hit) {
      setCurrentNode(hit.node_id);
    } else {
      // 地图未生成或名字对不上：如实告知，不假装已跳转
      setResumeNotice(`上次学到「${pendingKp}」，学习地图里暂无对应节点，可直接围绕它提问。`);
    }
    setPendingKp(null);
  }, [pendingKp, map, mapLoading]);
  const continueLast = useCallback(() => {
    if (!lastPosition?.knowledge_point) return;
    if (lastPosition.subject_id && lastPosition.subject_id !== subjectId) {
      setSubjectId(lastPosition.subject_id);
    }
    setPendingKp(lastPosition.knowledge_point);
  }, [lastPosition, subjectId]);

  /** 载入一个历史会话到主聊天区（历史抽屉点击 / 自动恢复共用）。
      当前节点与"建议下一步"保持不变——会话原主题 ≠ 当前学习节点。 */
  const openConversation = useCallback(async (convId: string, persist = true) => {
    if (!subjectId || !convId) return;
    resumeSettledRef.current = true;
    const request = ++conversationRequest.current;
    const epoch = selectionEpoch.current;
    setHistoryLoading(true);
    try {
      const rows = await listTurns(subjectId, 60, undefined, convId);
      if (subjectId !== activeSubject.current || epoch !== selectionEpoch.current || request !== conversationRequest.current) return;
      if (persist) void updateTutorSession({ subject_id: subjectId, conversation_id: convId }).catch(() => antdMessage.warning('会话位置保存失败'));
      setMessages(historyToMessages(Array.isArray(rows) ? rows : []));
      setConversationId(convId);
      setHistoryFocusId(null);
      setHistoryOpen(false);
      stickToBottomRef.current = true;
      // 草稿残留清理：若草稿内容与该会话最后一条已发送消息相同，
      // 说明它是发送前的旧拷贝（键随会话生成而迁移），不是未发送草稿。
      const uid = authUser?.id || 'anon';
      const dk = 'ui.tutor.draft:' + uid + ':' + subjectId + ':' + convId;
      const nk = 'ui.tutor.draft:' + uid + ':' + subjectId + ':new';
      const lastUser = [...(rows || [])].reverse().find((t) => t.user_message);
      const draft = localStorage.getItem(dk) || localStorage.getItem(nk) || '';
      if (draft && lastUser && draft.trim() === String(lastUser.user_message).trim()) {
        localStorage.removeItem(dk);
        localStorage.removeItem(nk);
      }
    } catch {
      if (request === conversationRequest.current && epoch === selectionEpoch.current) antdMessage.error('会话载入失败，请重试');
    } finally {
      if (request === conversationRequest.current) setHistoryLoading(false);
    }
  }, [subjectId, authUser]);

  /** 新对话：清空主区与当前会话指针；旧记录不删除（历史里仍可选回）。 */
  const startNewConversation = useCallback(() => {
    resumeSettledRef.current = true;
    conversationRequest.current++;
    nodeRequest.current++;
    setHistoryLoading(false);
    void updateTutorSession({ subject_id: subjectId, conversation_id: null }).catch(() => antdMessage.warning('新对话位置保存失败'));
    setMessages([]);
    setConversationId(null);
    setHistoryFocusId(null);
    setHistoryOpen(false);
    setStages([]);
    setPanelSources([]);
    setPanelCitedIds([]);
  }, [subjectId]);

  useEffect(() => {
    if (!subjectId) return;
    loadSession(subjectId);
    loadMap(subjectId);
  }, [subjectId, loadSession, loadMap]);

  // 自动恢复该学科上一次会话（仅一次；用户显式操作优先，不被覆盖）。
  // 服务端 tutor_sessions 已持久化 conversation_id，这里只是把它接回界面。
  useEffect(() => {
    if (!subjectId || sessionReady !== subjectId || sessionLoading || sessionError || resumeSettledRef.current) return;
    // 任务深链（带 node/doc 参数）时用户意图明确，不自动恢复会话
    if (!manualSubjectRef.current && (initialNodeId || (initialDocIds && initialDocIds.length))) {
      resumeSettledRef.current = true;
      return;
    }
    const ctx = sessionCtxRef.current;
    const savedConv: string = ctx?.conversation_id || '';
    if (savedConv && !savedConv.startsWith('socratic:')) {
      resumeSettledRef.current = true;
      void openConversation(savedConv, false);
    } else {
      resumeSettledRef.current = true;
    }
  }, [subjectId, sessionReady, sessionLoading, sessionError, openConversation, initialNodeId, initialDocIds]);

  // 草稿隔离（2026-10-31 二版）：onChange 实时写入"用户/学科/会话"专属键
  // （键随 conversationId 即时正确，无 effect 时序竞态）；这里只在
  // 学科/会话变化时**读取**恢复，不代写。
  useEffect(() => {
    const key = 'ui.tutor.draft:' + (authUser?.id || 'anon') + ':' + subjectId + ':' + (conversationId || 'new');
    let saved = '';
    try { saved = localStorage.getItem(key) || ''; } catch { /* 忽略 */ }
    setInput(saved);
  }, [subjectId, conversationId, authUser?.id]);

  const handleInputChange = useCallback((value: string) => {
    setInput(value);
    try {
      const key = 'ui.tutor.draft:' + (authUser?.id || 'anon') + ':' + subjectId + ':' + (conversationId || 'new');
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch { /* 忽略 */ }
  }, [authUser?.id, subjectId, conversationId]);

  const loadNode = useCallback(async (sid: string, nodeId: string, history = false) => {
    const request = ++nodeRequest.current;
    const epoch = selectionEpoch.current;
    const convRequest = conversationRequest.current;
    if (!sid || !nodeId) { setNodeDetail(null); return; }
    try {
      const data = await getMapNode(sid, nodeId);
      if (request !== nodeRequest.current || sid !== activeSubject.current || epoch !== selectionEpoch.current) return;
      setNodeDetail(data.node);
    } catch {
      setNodeDetail(null);
    }
    if (!history) return; // 自动恢复节点详情不覆盖已恢复的整段会话和作答。
    // 顺带把这个知识点最近两轮摆出来：学生点知识点，就是想看它以前讲过什么。
    // 取不到历史不影响节点详情展示，所以失败只吞掉不报错。
    try {
      const rows = await listTurns(sid, 2, nodeId);
      if (request === nodeRequest.current && sid === activeSubject.current && epoch === selectionEpoch.current && convRequest === conversationRequest.current)
        setMessages(historyToMessages(Array.isArray(rows) ? rows : []));
    } catch {
      /* ignore */
    }
  }, []);

  /**
   * 打开白板前先把「这一轮回答」的引用找回来。
   * 实时回答的 sources 在 lastSourcesRef；历史回答只存了文本，
   * 需要按 turn_id 取回 sources 事件，否则历史里明明有 [2][6][7]，白板却是空的。
   * focusSourceId：点回答里的 [x] 角标进来时，白板右栏直接定位到那一号课件页。
   * override：调用方已备好这一轮的资料时直接采用，跳过「取最新一轮」的默认逻辑。
   */
  const openWhiteboard = async (
    explicitTurnId?: string,
    focusSourceId?: number,
    override?: { sources: TutorSource[]; citedIds: number[] },
  ) => {
    let nextSources: TutorSource[];
    let nextCited: number[];
    if (override) {
      nextSources = override.sources;
      nextCited = override.citedIds;
    } else {
      const latest = [...messages].reverse().find((m) => m.role === 'assistant');
      nextSources = latest?.sources || lastSourcesRef.current || [];
      nextCited = latest?.citedIds || lastCitedRef.current || [];
      const historyTurnId = explicitTurnId || historyFocusId
        || (latest?.id?.startsWith('hist-a-') ? latest.id.slice('hist-a-'.length) : '');
      if (historyTurnId) {
        const turnId = historyTurnId;
        try {
          const data = await getTurn(turnId);
          const events = Array.isArray(data?.events) ? data.events : [];
          const sourceEvent = [...events].reverse().find((e: any) => e.type === 'sources');
          const doneEvent = [...events].reverse().find((e: any) => e.type === 'done');
          // Individual sources events may be deltas; done owns the final registry.
          nextSources = doneEvent?.payload?.sources
            ?? sourceEvent?.payload?.sources ?? [];
          nextCited = doneEvent?.payload?.cited_source_ids || [];
        } catch {
          // 历史事件取不到就保留空状态，白板仍可正常使用
        }
      }
    }
    setBoardSources(nextSources);
    setBoardCitedIds(nextCited);
    setBoardFocus((prev) => ({ id: focusSourceId ?? 0, nonce: (prev?.nonce || 0) + 1 }));
    setBoardOpen(true);
  };

  /**
   * 2026-11-14：引用角标 [x] 的点击行为改为直接弹出白板并定位对应课件页。
   * 右栏「引用原文」没有删——「成果与详情」和「更多」菜单仍能打开它。
   */
  const openCitationBoard = async (msg: ChatMessage, sourceId: number) => {
    let nextSources = msg.sources || [];
    let nextCited = msg.citedIds || [];
    if (!nextSources.length && msg.id.startsWith('hist-a-')) {
      try {
        const data = await getTurn(msg.id.slice('hist-a-'.length));
        const events = Array.isArray(data?.events) ? data.events : [];
        const sourceEvent = [...events].reverse().find((event: any) => event.type === 'sources');
        const doneEvent = [...events].reverse().find((event: any) => event.type === 'done');
        nextSources = doneEvent?.payload?.sources ?? sourceEvent?.payload?.sources ?? [];
        nextCited = doneEvent?.payload?.cited_source_ids || [];
      } catch {
        antdMessage.error('引用资料加载失败，请重试');
        return;
      }
    }
    // 这一轮的资料已经到手，直接交给白板（不再按"最新一轮"解析）
    await openWhiteboard(undefined, sourceId, { sources: nextSources, citedIds: nextCited });
  };
  // ref-latest：供缓存的引用回调始终调用最新实现（避免闭包捕获旧状态）
  const openCitationBoardRef = useRef(openCitationBoard);
  openCitationBoardRef.current = openCitationBoard;

  /** 手动把当前知识点标记为「本次检测通过」。
   *
   *  只有**自己上传资料的个人学科**允许这么做（自学场景）；
   *  老师提供的课程资料会被后端拒绝，这里如实把原因显示出来。
   */
  const markPassed = useCallback(async () => {
    if (!subjectId || !currentNode) return;
    try {
      await setNodeStatus(subjectId, currentNode, 'passed');
      antdMessage.success('已标记为「本次检测通过」');
      await loadNode(subjectId, currentNode);
      if (typeof loadMap === 'function') await loadMap(subjectId);
    } catch (e: any) {
      antdMessage.warning(e?.response?.data?.detail || e?.message || '标记失败');
    }
  }, [subjectId, currentNode, loadNode, loadMap]);

  useEffect(() => {
    if (subjectId && currentNode) {
      const history = nodeHistoryRequested.current;
      nodeHistoryRequested.current = false;
      void loadNode(subjectId, currentNode, history);
    } else setNodeDetail(null);
  }, [subjectId, currentNode, loadNode]);

  useEffect(() => {
    const element = listRef.current;
    // 只有原本就在底部（或刚刚明确发送/选节点）时跟随流式内容；上翻后不抢滚动。
    if (element && stickToBottomRef.current) element.scrollTop = element.scrollHeight;
  }, [messages, stages]);

  const scopeMaterialIds = useMemo(
    () => new Set(materials.map((m) => m.doc_id)), [materials]);

  /** 当前所选范围是否缺少该知识点的来源资料（缺了就如实提示，不假装依据充分） */
  const nodeScopeMissing = useMemo(() => {
    if (!nodeDetail?.source_docs?.length || selectedDocs.length === 0) return [] as string[];
    const names = new Set(
      materials.filter((m) => selectedDocs.includes(m.doc_id)).map((m) => m.file_name));
    return (nodeDetail.source_docs as string[]).filter((d) => !names.has(d));
  }, [nodeDetail, selectedDocs, materials]);


  const applyScope = useCallback(async (docs: string[]) => {
    if (!subjectId) return;
    setSelectedDocs(docs);
    try {
      const res = await updateTutorSession({ subject_id: subjectId, doc_ids: docs });
      setScopeLabel(res.scope?.label || '');
      setScopeInvalid(res.scope?.invalid || []);
    } catch {
      antdMessage.error('资料范围更新失败');
    }
  }, [subjectId]);

const includeNodeSources = useCallback(() => {
    if (!nodeDetail?.source_docs?.length) return;
    const wanted = new Set(nodeDetail.source_docs as string[]);
    const add = materials.filter((m) => wanted.has(m.file_name)).map((m) => m.doc_id);
    const next = Array.from(new Set([...selectedDocs, ...add]));
    applyScope(next);
    antdMessage.success('已把该知识点的来源资料加入范围');
  }, [nodeDetail, materials, selectedDocs, applyScope]);

  const pushMessage = useCallback((msg: ChatMessage) => {
    setMessages((prev) => [...prev, msg]);
  }, []);

  const updateLast = useCallback((patch: Partial<ChatMessage>) => {
    setMessages((prev) => {
      const next = [...prev];
      for (let i = next.length - 1; i >= 0; i -= 1) {
        if (next[i].role === 'assistant') { next[i] = { ...next[i], ...patch }; break; }
      }
      return next;
    });
  }, []);

  // ---- 流式 delta 批处理（60ms 合并一次 setState）----
  // 此前每个 token 全量复制 messages 数组并触发整列表重渲染；
  // 长回答上百 token 即上百次全组件 reconciliation。批处理后渲染频率与 token 速率解耦。
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const deltaBufRef = useRef('');
  const deltaTimerRef = useRef<number | null>(null);
  const flushDeltas = useCallback(() => {
    if (deltaTimerRef.current != null) {
      window.clearTimeout(deltaTimerRef.current);
      deltaTimerRef.current = null;
    }
    const buf = deltaBufRef.current;
    if (!buf) return;
    deltaBufRef.current = '';
    setMessages((prev) => {
      const next = [...prev];
      for (let i = next.length - 1; i >= 0; i -= 1) {
        if (next[i].role === 'assistant') {
          next[i] = { ...next[i], content: (next[i].content || '') + buf };
          break;
        }
      }
      return next;
    });
  }, []);
  const cancelPendingDeltas = useCallback(() => {
    if (deltaTimerRef.current != null) {
      window.clearTimeout(deltaTimerRef.current);
      deltaTimerRef.current = null;
    }
    deltaBufRef.current = '';
  }, []);
  useEffect(() => () => {
    if (deltaTimerRef.current != null) window.clearTimeout(deltaTimerRef.current);
  }, []);

  // 引用角标回调按消息 id 缓存并保持稳定：配合 React.memo(MarkdownText)，
  // 流式刷新时旧消息的 Markdown 子树不再重渲染。回调内读最新 messages/实现，无旧闭包。
  const citationHandlersRef = useRef(new Map<string, (id: number) => void>());
  const getCitationHandler = useCallback((msgId: string) => {
    const cache = citationHandlersRef.current;
    let h = cache.get(msgId);
    if (!h) {
      if (cache.size > 500) cache.clear();
      h = (id: number) => {
        const m = messagesRef.current.find((x) => x.id === msgId);
        if (m) void openCitationBoardRef.current(m, id);
      };
      cache.set(msgId, h);
    }
    return h;
  }, []);

  const changeGuidanceMode = useCallback(async (next: GuidanceMode) => {
    if (!subjectId || next === guidanceMode || modeSaving) return;
    const prev = guidanceMode;
    setGuidanceMode(next);
    setModeSaving(true);
    try {
      await updateTutorSession({ subject_id: subjectId, guidance_mode: next });
    } catch {
      setGuidanceMode(prev);
      antdMessage.error('讲解方式保存失败，请重试');
    } finally {
      setModeSaving(false);
    }
  }, [subjectId, guidanceMode, modeSaving]);

  // ==================== 回答模型选择（与 ChatBox 共享 localStorage 'chat_model'） ====================
  const [selectedModel, setSelectedModel] = useState<string>(() => {
    try { return localStorage.getItem('chat_model') || ''; } catch { return ''; }
  });
  const [serverDefaultModel, setServerDefaultModel] = useState<string>('deepseek');
  const [modelOptions, setModelOptions] = useState<{ value: string; label: string }[]>([
    { value: 'deepseek', label: 'DeepSeek' },
    { value: 'mimo', label: '小米MiMo' },
    { value: 'qwen', label: '通义千问' },
  ]);

  // 载入后端可用模型列表（取不到时保留静态列表，不影响问答）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res: any = await getModelStatus();
        const data = res?.data || {};
        const def = data.default_model || 'deepseek';
        const models: { value: string; label: string }[] =
          (data.models || [])
            .filter((m: any) => ['deepseek', 'mimo', 'qwen'].includes(m.name))
            .map((m: any) => ({ value: m.name, label: m.display_name || m.name }));
        if (cancelled) return;
        setServerDefaultModel(def);
        if (models.length) setModelOptions(models);
        if (!localStorage.getItem('chat_model')) setSelectedModel(def);
      } catch { /* 取不到后端模型状态时保持静态列表 */ }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleModelChange = useCallback((value: string) => {
    setSelectedModel(value);
    try {
      localStorage.setItem('chat_model', value);
      localStorage.setItem('chat_model_explicit', '1');
    } catch { /* 忽略 */ }
  }, []);

  const send = useCallback((text?: string, abilityOverride?: string) => {
    const content = (text ?? input).trim();
    if (!content || running || !subjectId) return;
    setHistoryFocusId(null);
    resumeSettledRef.current = true;
    // 自由输入发送（未显式指定动作按钮）默认走 chat，由后端按意图自动识别出题/讲解，
    // 避免此前点过一次「开始学习」后 ability 永久停留在 explain 导致后续要出题时仍先长篇讲解。
    const turnAbility = abilityOverride || 'chat';
    // 2026-10-31：会话化——新对话在首次发送时生成会话 id（此后每轮写回同一会话）；
    // 继续旧会话则沿用 conversationId。后端按它读历史与摘要（现有机制）。
    let convId = conversationId;
    if (!convId) {
      convId = 'conv_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      setConversationId(convId);
    }
    // 清掉该会话的草稿（已发送）：'new' 键（发送前草稿暂存）与会话键都清
    try {
      const uid = authUser?.id || 'anon';
      localStorage.removeItem('ui.tutor.draft:' + uid + ':' + subjectId + ':new');
      localStorage.removeItem('ui.tutor.draft:' + uid + ':' + subjectId + ':' + convId);
    } catch { /* 忽略 */ }
    setInput('');
    stickToBottomRef.current = true;
    setInput('');
    setStages([]);
    setPanelSources([]);
    setPanelCitedIds([]);
    turnSourcesRef.current = [];
    turnCitedRef.current = [];
    turnTraceRef.current = [];
    lastNoticeRef.current = [];
    pushMessage({ id: 'u' + Date.now(), role: 'user', content });
    const assistantId = 'a' + Date.now();
    pushMessage({ id: assistantId, role: 'assistant', content: '', streaming: true });
    setRunning(true);

    activeTurnRef.current = null;
    abortRef.current = streamTutorTurn({
      message: content,
      subject_id: subjectId,
      ability: turnAbility,
      guidance_mode: GUIDANCE_VISIBLE ? guidanceMode : 'direct',
      doc_ids: selectedDocs,
      node_id: currentNode || null,
      conversation_id: convId,
      model: selectedModel || undefined,
    }, {
      onEvent: (ev) => {
        if (subjectId !== activeSubject.current) return;
        switch (ev.type) {
          case 'start':
            activeTurnRef.current = ev.turn_id || null;
            if (ev.scope?.label) setScopeLabel(ev.scope.label);
            break;
          case 'context':
            if (ev.scope?.label) setScopeLabel(ev.scope.label);
            break;
          case 'stage':
            setStages((prev) => [...prev.slice(-4), ev.stage || '处理中']);
            break;
          case 'notice':
            updateLast({
              notices: [
                ...((lastNoticeRef.current || []) as any[]),
                { level: ev.level || 'info', message: ev.message },
              ],
            });
            lastNoticeRef.current = [
              ...((lastNoticeRef.current || []) as any[]),
              { level: ev.level || 'info', message: ev.message },
            ];
            break;
          case 'tool_call':
            turnTraceRef.current = [...turnTraceRef.current,
              { tool: ev.tool, label: ev.label, summary: '执行中…', ok: true }];
            updateLast({ trace: turnTraceRef.current });
            break;
          case 'tool_result':
            turnTraceRef.current = turnTraceRef.current.map((t: any) =>
              t.tool === ev.tool && t.summary === '执行中…'
                ? { ...t, summary: ev.summary || '', ok: ev.ok !== false } : t);
            updateLast({ trace: turnTraceRef.current });
            break;
          case 'sources': {
            const merged = [...turnSourcesRef.current];
            for (const s of ev.sources || []) {
              if (!merged.some((x) => x.id === s.id)) merged.push(s);
            }
            turnSourcesRef.current = merged;
            lastSourcesRef.current = merged;
            setPanelSources(merged);
            updateLast({ sources: merged });
            break;
          }
          case 'delta':
            deltaBufRef.current += ev.content || '';
            if (deltaTimerRef.current == null) {
              deltaTimerRef.current = window.setTimeout(flushDeltas, 60);
            }
            break;
          case 'artifact':
            if (ev.artifact?.id) {
              setArtifacts((prev) => {
                const exists = prev.some((a) => a.id === ev.artifact.id);
                return exists ? prev : [ev.artifact, ...prev];
              });
            }
            break;
          case 'done': {
            // done 携带权威全文：丢弃未 flush 的缓冲，避免重复追加
            cancelPendingDeltas();
            lastSourcesRef.current = ev.sources || turnSourcesRef.current;
            lastCitedRef.current = ev.cited_source_ids || [];
            lastTraceRef.current = ev.tool_trace || turnTraceRef.current;
            setPanelSources(ev.sources || turnSourcesRef.current);
            setPanelCitedIds(ev.cited_source_ids || []);
            updateLast({
              content: ev.answer || '',
              streaming: false,
              error: ev.answer?.trim() ? undefined : '模型返回了空回复，请重试',
              sources: ev.sources || turnSourcesRef.current,
              citedIds: ev.cited_source_ids || [],
              trace: ev.tool_trace || turnTraceRef.current,
              messageType: ev.message_type,
              payload: ev.payload,
              askUser: ev.ask_user || null,
            });
            setRunning(false);
            setStages([]);
            abortRef.current = null;
            listArtifacts(subjectId).then(setArtifacts).catch(() => undefined);
            if (ev.message_type === 'mindmap') loadMap(subjectId);
            if (currentNode) loadNode(subjectId, currentNode);
            if (ev.ask_user) setRightOpen(false);
            break;
          }
          case 'error':
            flushDeltas();
            updateLast({ streaming: false, error: ev.message || '运行失败' });
            setRunning(false);
            setStages([]);
            abortRef.current = null;
            break;
          default:
            break;
        }
      },
      onError: (msg) => {
        flushDeltas();
        updateLast({ streaming: false, error: msg });
        setRunning(false);
        setStages([]);
        abortRef.current = null;
      },
    });
    // ability 不在依赖里：send 内部用的是 turnAbility = abilityOverride || chat（FE-22）
  }, [input, running, subjectId, guidanceMode, selectedDocs, currentNode, conversationId, authUser, selectedModel, pushMessage, updateLast, loadMap, loadNode, flushDeltas, cancelPendingDeltas]);

  const stop = useCallback(() => {
    if (activeTurnRef.current) void cancelTurn(activeTurnRef.current).catch(() => undefined);
    abortRef.current?.abort();
    abortRef.current = null;
    activeTurnRef.current = null;
    setRunning(false);
    setStages([]);
    flushDeltas();
    updateLast({ streaming: false, error: '本轮已停止；已生成内容保留' });
  }, [updateLast, flushDeltas]);

  const startNodeActivity = useCallback((kind: 'learn' | 'practice' | 'note', fallbackTopic?: string | null) => {
    if (!nodeDetail) {
      const topic = (fallbackTopic || '').trim();
      if (!topic) return;
      const presets: Record<'learn' | 'practice' | 'note', { ability: string; text: string }> = {
        learn: { ability: 'explain', text: `请讲解知识点「${topic}」，给出概括、重点、例子与易错点，并标出资料依据。` },
        practice: { ability: 'practice', text: `围绕知识点「${topic}」结合我的错题与薄弱点出 2 道变式练习题，我作答后由系统判分。` },
        note: { ability: 'organize', text: `把知识点「${topic}」整理成一份可保存的复习笔记。` },
      };
      const preset = presets[kind];
      setAbility(preset.ability);
      void send(preset.text, preset.ability);
      return;
    }
    // 2026-10-31：章级节点不做"整章详解"（学生要的是按知识点学）。
    // 章被点击时自动落到它的第一个子知识点；没有子节点才按章名讲解概览。
    if (nodeDetail.level === 'chapter') {
      const children = (map?.nodes || []).filter(
        (n: any) => n.parent_id === nodeDetail.node_id && n.level !== 'chapter');
      const firstChild = children.find((n: any) => n.status !== 'passed') || children[0];
      if (firstChild) {
        setCurrentNode(firstChild.node_id);
        updateTutorSession({ subject_id: subjectId, node_id: firstChild.node_id, ability: kind === 'note' ? 'organize' : kind === 'practice' ? 'practice' : 'explain' });
        // 以子知识点重新执行本活动（label 换成子节点）
        const childLabel = firstChild.label;
        const childPresets: Record<string, { ability: string; text: string }> = {
          learn: { ability: 'explain', text: `请讲解知识点「${childLabel}」，给出概括、重点、例子与易错点，并标出资料依据。` },
          practice: { ability: 'practice', text: `围绕知识点「${childLabel}」出 3 道练习题，我作答后由系统判分。` },
          note: { ability: 'organize', text: `把知识点「${childLabel}」整理成一份可保存的复习笔记。` },
        };
        const cp = childPresets[kind];
        setAbility(cp.ability);
        send(cp.text, cp.ability);
        return;
      }
      // 章下没有可学的子节点：生成简短章概览（明确说明是概览，不是详解）
      const overviewText = `请用不超过 200 字概括「${nodeDetail.label}」讲了什么、包含哪几个部分，并标出资料依据。不要逐节详解。`;
      setAbility('explain');
      send(overviewText, 'explain');
      return;
    }
    const label = nodeDetail.label;
    const presets: Record<string, { ability: string; text: string }> = {
      learn: { ability: 'explain', text: `请讲解知识点「${label}」，给出概括、重点、例子与易错点，并标出资料依据。` },
      practice: { ability: 'practice', text: `围绕知识点「${label}」出 3 道练习题，我作答后由系统判分。` },
      note: { ability: 'organize', text: `把知识点「${label}」整理成一份可保存的复习笔记。` },
    };
    const preset = presets[kind];
    // 同步传 abilityOverride：setAbility 是异步的，直接 send 会用上一轮的能力
    setAbility(preset.ability);
    updateTutorSession({ subject_id: subjectId, ability: preset.ability, node_id: currentNode });
    send(preset.text, preset.ability);
  }, [nodeDetail, send, subjectId, currentNode, map]);

  // 从学情反馈页 / 知识图谱带 action 进入时，待会话就绪自动触发一次对应动作
  useEffect(() => {
    if (!initialPrompt || initialActionFired.current) return;
    if (!subjectId || sessionReady !== subjectId || sessionLoading || sessionError || running) return;
    initialActionFired.current = true;
    const nextAbility = initialAbility || 'chat';
    setAbility(nextAbility);
    void send(initialPrompt, nextAbility);
  }, [initialPrompt, initialAbility, subjectId, sessionReady, sessionLoading, sessionError, running, send]);

  const handleGraphDrawerAction = useCallback((action: KnowledgeGraphAction) => {
    setGraphDrawerOpen(false);
    if (action.nodeId) {
      setCurrentNode(action.nodeId);
      void updateTutorSession({ subject_id: subjectId, node_id: action.nodeId });
    }
    if (action.type === 'practice' || action.type === 'adaptive_quiz') {
      setAbility('practice');
      void send(`请围绕「${action.label}」结合我的学情档案给我出 3 道针对性巩固检测题。`, 'practice');
    } else if (action.type === 'plan') {
      setAbility('organize');
      void send(`请结合我的个人学情档案与知识图谱先修顺序，围绕「${action.label}」及关联薄弱点制定可执行学习规划。`, 'organize');
    } else if (action.type === 'prereq') {
      setAbility('explain');
      void send(`知识图谱显示我的前置概念「${action.label}」薄弱，请先帮我通俗讲清「${action.label}」，再给 1 道检查题。`, 'explain');
    } else if (action.type === 'review') {
      setAbility('practice');
      void send(`我到了「${action.label}」的遗忘复测节点，请结合我的学情档案出 2 道针对性复测题，我作答后由系统判分。`, 'practice');
    } else {
      setAbility('explain');
      void send(`请结合课程资料和知识图谱关系，系统讲解「${action.label}」的核心概念、公式与易错点。`, 'explain');
    }
  }, [send, subjectId]);

  const handleGenerateMap = useCallback(async () => {
    if (!subjectId) return;
    setMapLoading(true);
    try {
      await generateKnowledgeMap({ subject_id: subjectId, doc_ids: selectedDocs, force: Boolean(map) });
      await loadMap(subjectId);
      antdMessage.success('学习路线已更新');
    } catch (e: any) {
      antdMessage.error(e?.response?.data?.detail || '生成失败，请稍后重试');
    } finally {
      setMapLoading(false);
    }
  }, [subjectId, selectedDocs, map, loadMap]);

  const openHistory = useCallback(async () => {
    setHistoryOpen(true);
    setHistoryLoading(true);
    try {
      // 2026-10-31：拉**会话列表**（按 conversation_id 聚合）+ 旧散轮（只读）
      const { conversations: convs, loose_turns: loose } =
        await listTutorConversations(subjectId, 50);
      setHistory(convs);
      setLooseTurns(loose);
    } catch {
      antdMessage.error('历史记录加载失败');
    } finally {
      setHistoryLoading(false);
    }
  }, [subjectId]);

  const subjects = useMemo(() => {
    const groups: any[] = [];
    if (ctx.courses.length > 0) {
      groups.push({
        label: '班级课程资料（教师同步）',
        options: ctx.courses.map((c) => ({
          value: c.subject_id,
          label: `${c.title}${c.class_name ? ` · ${c.class_name}` : ''}`,
        })),
      });
    }
    if (ctx.personalSubjects.length > 0) {
      groups.push({
        label: '我的个人资料（自建私有）',
        options: ctx.personalSubjects.map((s) => ({
          value: s.subject_id,
          label: s.name,
        })),
      });
    }
    return groups;
  }, [ctx.courses, ctx.personalSubjects]);

  const selectSubject = (sid: string) => {
    manualSubjectRef.current = true;
    selectionEpoch.current++;
    nodeRequest.current++;
    conversationRequest.current++;
    resumeSettledRef.current = false;
    sessionCtxRef.current = null;
    setSessionReady('');
    setSessionError(null);
    setConversationId(null);
    setSubjectId(sid);
    setMessages([]);
    setCurrentNode('');
    const course = ctx.courses.find((c) => c.subject_id === sid);
    if (course) ctx.select(course.course_id); else ctx.selectSubject(sid);
    void updateTutorSession({ subject_id: sid }).catch(() => antdMessage.warning('学习位置保存失败'));
  };

  // ---------- 未选择学科 ----------
  if (!subjectId) {
    if (ctx.status === 'loading' || resumeLoading) {
      return <div className="tutor-loading"><Spin tip="正在加载课程…" /></div>;
    }
    if (ctx.status === 'error') {
      return (
        <div className="tutor-center-card">
          <Alert type="error" showIcon message="课程列表加载失败"
                 description={ctx.error || '请检查网络后重试'}
                 action={<Button icon={<ReloadOutlined />} onClick={() => ctx.refresh()}>重试</Button>} />
        </div>
      );
    }
    return (
      <div className="tutor-center-card">
        {resumeNotice && (
          <QuietNotice inline onClose={() => setResumeNotice(null)}>{resumeNotice}</QuietNotice>
        )}
        <Title level={4} style={{ marginTop: 0 }}>选择要学习的内容</Title>
        <Text type="secondary">选定后即可在同一工作区里问答、讲解、练习与整理，不需要反复切换页面。</Text>
        {lastPosition?.knowledge_point && lastPosition.subject_id && (
          <div style={{ marginTop: 16 }}>
            <Button type="primary" size="large" onClick={continueLast}>
              继续学习：{lastPosition.knowledge_point}
            </Button>
          </div>
        )}
        <Space direction="vertical" style={{ width: '100%', marginTop: 12 }} size={8}>
          {ctx.courses.map((c) => (
            <Button key={c.course_id} block size="large" className="tutor-choose-btn"
                    onClick={() => selectSubject(c.subject_id)}>
              <BookOutlined /> {c.title}
              <span className="tutor-choose-sub">{c.class_name || '我的班级'} · {c.teacher_name || '—'}</span>
            </Button>
          ))}
          {ctx.personalSubjects.map((s) => (
            <Button key={s.subject_id} block size="large" className="tutor-choose-btn"
                    onClick={() => selectSubject(s.subject_id)}>
              <DatabaseOutlined /> {s.name}
              <span className="tutor-choose-sub">个人资料</span>
            </Button>
          ))}
          {ctx.courses.length === 0 && ctx.personalSubjects.length === 0 && (
            /* 首次使用空状态：直接给可执行的下一步，不让用户自己去找资料库 */
            <div className="tutor-firstuse">
              <div className="tutor-firstuse-icon"><DatabaseOutlined /></div>
              <div className="tutor-firstuse-title">还没有资料，先建一门学科</div>
              <div className="tutor-firstuse-sub">
                创建学科后把课件、讲义或老师发的资料包拖进去，系统会自动解析并建好知识库，
                然后就能在这里提问、讲解、练习与整理。
              </div>
              <Button type="primary" size="large" icon={<DatabaseOutlined />}
                      onClick={() => navigate('/student/materials?create=1')}>
                创建学科并上传资料
              </Button>
              <Button type="link" onClick={() => navigate('/student/materials?join=1')}>
                已有班级邀请码？加入课程
              </Button>
            </div>
          )}
        </Space>
      </div>
    );
  }

  const readyMaterials = materials
    .filter((m) => (m.status || 'ready') === 'ready')
    .slice()
    .sort((a, b) => naturalFileKey(a.file_name || '').localeCompare(
      naturalFileKey(b.file_name || ''), 'zh'));
  const allSelected = selectedDocs.length === 0;

  const isCurrentCourseSubj = ctx.isCourseSubject(subjectId);

  // ==================== 针对性练习状态机 + 作答回执（P1-3 / P1-4） ====================
  /** 只有 /tutor/practice/answer 成功返回才调用：据此显示“已记录”，并区分待判分/已判分。 */
  const recordAnswerReceipt = (data: any, countTargeted = false) => {
    const attempt = data?.attempt || data || {};
    const ok = toCorrectFlag(attempt.is_correct);
    const gs = String(attempt.grade_status || '');
    const pending = ok == null || gs === 'pending_self_eval' || gs === 'pending_grade' || attempt.result_status === 'pending_grade';
    setAnswerReceipt({ pending, verdict: pending ? 'pending' : (ok ? 'correct' : 'wrong') });
    if (countTargeted) setTargetedAnswered((n) => n + 1);
    if (currentNode) void loadNode(subjectId, currentNode);
    void loadMap(subjectId);
  };

  const generateTargetedAi = () => {
    if (!tp) return;
    // 仅用户显式点击时才会发起 /api/tutor/stream；查询失败/空库/题耗尽绝不自动触发。
    setAbility('practice');
    void send(tp.generatePrompt, 'practice');
  };

  const renderTargetedHistory = (items: PracticeQuestion[], label = '历史作答（只读）') => {
    if (!items.length) return null;
    return (
      <div className="tutor-targeted-history" data-testid="targeted-history">
        <div className="tutor-targeted-subtitle">{label} · {items.length} 题（仅回看，不再提交）</div>
        {items.map((q) => {
          const a: any = (q as any).latest_attempt || q.attempt || {};
          const ok = toCorrectFlag(a.is_correct);
          return (
            <div key={q.id} className="tutor-history-item" data-testid="targeted-history-item" data-question-id={q.id}>
              <div className="tutor-history-stem">{q.question}</div>
              <div className="tutor-history-meta">
                <Tag color={ok === true ? 'success' : ok === false ? 'warning' : 'default'} style={{ marginInlineEnd: 0 }}>
                  {ok === true ? '答对' : ok === false ? '答错' : '待判分'}
                </Tag>
                <span>我的作答：{a.user_answer_text || a.user_answer || '（未作答）'}</span>
                {a.created_at && <span>{String(a.created_at).replace('T', ' ').slice(0, 16)}</span>}
                {a.attempt_kind === 'review' && <Tag style={{ marginInlineEnd: 0 }}>复测</Tag>}
                {a.attempt_kind === 'after_reveal' && <Tag color="orange" style={{ marginInlineEnd: 0 }}>看答案后重练</Tag>}
                {a.error_label && <Tag color="orange" style={{ marginInlineEnd: 0 }}>{a.error_label}</Tag>}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const allTargetedAnswered = Boolean(
    tp && tp.state === 'ready' && tp.questions.length > 0
    && targetedAnswered >= tp.questions.length
    && tp.counts.answerable <= tp.questions.length,
  );

  const leftPanel = (
    <div className="tutor-left">
      <div className="tutor-left-section">
        <div className="tutor-left-title">
          <Space size={6}>
            <span>当前学科</span>
            <Tag color={isCurrentCourseSubj ? 'blue' : 'green'} style={{ margin: 0, fontSize: 11, lineHeight: '18px' }}>
              {isCurrentCourseSubj ? '班级资料' : '个人资料'}
            </Tag>
          </Space>
          {!isNarrow && (
            <button
              type="button"
              className="tutor-left-fold"
              aria-label="收起资料与学习路线"
              title="收起"
              onClick={() => setDock(false)}
            >
              <MenuFoldOutlined />
            </button>
          )}
        </div>
        <Select
          style={{ width: '100%' }}
          value={subjectId}
          options={subjects.length ? subjects : [{ value: subjectId, label: subjectId }]}
          onChange={(v) => selectSubject(String(v))}
        />
      </div>

      {/* 资料范围：收起时只占一行（"资料：全部 8 份"），点开才出现勾选列表。
          2026-10-07 之前这里是常驻复选列表，会把左栏的"学习路线"挤掉大半高度。 */}
      <div className="tutor-left-section tutor-left-scope">
        <Popover
          trigger="click"
          placement="bottomLeft"
          arrow={false}
          title="回答依据的资料"
          overlayClassName="tutor-scope-pop"
          content={sessionLoading ? <Spin size="small" /> : (
            <div className="tutor-scope">
              <Checkbox checked={allSelected} onChange={() => applyScope([])}>使用全部资料</Checkbox>
              <div className="tutor-scope-list">
                {readyMaterials.map((m) => (
                  <Checkbox
                    key={m.doc_id}
                    checked={selectedDocs.includes(m.doc_id)}
                    disabled={!scopeMaterialIds.has(m.doc_id)}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...selectedDocs, m.doc_id]
                        : selectedDocs.filter((x) => x !== m.doc_id);
                      applyScope(next);
                    }}
                  >
                    <Tooltip title={m.file_name}>
                      <span className="tutor-scope-name">
                        {m.file_name}
                        <Tag
                          color={m.source === 'course' || isCurrentCourseSubj ? 'blue' : 'green'}
                          style={{ marginLeft: 6, fontSize: 10, lineHeight: '16px', padding: '0 4px' }}
                        >
                          {m.source === 'course' || isCurrentCourseSubj ? '班级' : '个人'}
                        </Tag>
                      </span>
                    </Tooltip>
                  </Checkbox>
                ))}
                {readyMaterials.length === 0 && (
                  <Text type="secondary" style={{ fontSize: 12 }}>暂无可用资料，先到资料库上传</Text>
                )}
              </div>
              <div className="tutor-scope-hint">
                {scopeLabel || '基于本学科全部资料'}
                {scopeInvalid.length > 0 && `（${scopeInvalid.length} 项已失效）`}
              </div>
            </div>
          )}
        >
          <button type="button" className="tutor-scope-btn" title={scopeLabel || '基于本学科全部资料'}>
            <DatabaseOutlined />
            <span className="tutor-scope-btn-text">
              {allSelected ? `资料：全部 ${readyMaterials.length} 份` : `资料：已选 ${selectedDocs.length} 份`}
            </span>
            {scopeInvalid.length > 0 && <span className="tutor-scope-warn">·{scopeInvalid.length} 失效</span>}
            <DownOutlined className="tutor-scope-btn-caret" />
          </button>
        </Popover>
      </div>

      <div className="tutor-left-section tutor-left-grow">
        <div className="tutor-left-title">
          <span><PartitionOutlined /> 学习路线</span>
        </div>
        <MapTree
          nodes={(map?.nodes || []) as MapNode[]}
          currentNodeId={currentNode}
          nextNode={map?.next_node}
          generating={mapLoading}
          statusLabels={map?.status_labels || {}}
          onSelect={(nodeId) => {
            stickToBottomRef.current = true;
            setPanelSources([]);
            setPanelCitedIds([]);
            setFocusSource(null);
            selectionEpoch.current++;
            resumeSettledRef.current = true;
            conversationRequest.current++;
            nodeHistoryRequested.current = true;
            setCurrentNode(nodeId);
            updateTutorSession({ subject_id: subjectId, node_id: nodeId, ability: 'explain' });
            setLeftOpen(false);
          }}
          onGenerate={handleGenerateMap}
        />
      </div>
    </div>
  );

  /** 右栏内容（引用原文 / 学习成果 / 执行详情）：桌面内嵌与窄屏抽屉共用同一份，
   *  避免两处各写一遍导致行为不一致。 */
  const rightPanelBody = (
    <div className="tutor-right">
      <div className="tutor-right-head">
        <span className="tutor-right-title">引用、成果与详情</span>
        <Button type="text" size="small" icon={<CloseOutlined />} aria-label="收起引用成果与详情"
                data-panel-close onClick={() => toggleRightPanel(false)} />
      </div>
      <SourcePanel
        showSources
        subjectId={subjectId}
        sources={panelSources}
        citedIds={panelCitedIds}
        artifacts={artifacts}
        trace={lastTraceRef.current}
        stages={stages}
        focusSourceId={focusSource}
        focusArtifactId={initialArtifactId}
        onDeleteArtifact={async (a) => {
          await deleteArtifact(a.id);
          setArtifacts((prev) => prev.filter((x) => x.id !== a.id));
        }}
        onUpdateArtifact={async (a, content) => {
          const updated = await updateArtifact(a.id, { subject_id: subjectId, content });
          setArtifacts((prev) => prev.map((x) => (x.id === a.id ? { ...x, ...updated } : x)));
          antdMessage.success('已保存修改');
        }}
      />
    </div>
  );

  return (
    <div className="tutor-workspace">
      {isNarrow ? (
        <>
          <div className="tutor-mobile-bar">
            <Button type="text" icon={<MenuOutlined />} aria-expanded={leftOpen}
                    onClick={(event) => openLeftPanel(event.currentTarget)}>资料与路线</Button>
            <span className="tutor-mobile-title">{nodeDetail ? nodeDetail.label : 'AI 伴学'}</span>
            <Button type="text" icon={<FileTextOutlined />} aria-expanded={rightOpen}
                    onClick={(event) => toggleRightPanel(true, event.currentTarget)}>成果</Button>
          </div>
          <AnimatePresence onExitComplete={restorePanelFocus}>
            {(leftOpen || rightOpen) && (
              <motion.div className="tutor-panel-overlay tutor-mobile-overlay" role="presentation"
                          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                          transition={{ duration: reduceMotion ? 0 : 0.18 }}
                          onMouseDown={(event) => {
                            if (event.target !== event.currentTarget) return;
                            if (leftOpen) setLeftOpen(false); else toggleRightPanel(false);
                          }}>
                <motion.div
                  ref={leftOpen ? leftPanelRef : rightPanelRef}
                  className={'tutor-drawer ' + (leftOpen ? 'tutor-drawer-left' : 'tutor-drawer-right')}
                  role="dialog" aria-modal="true" aria-label={leftOpen ? '资料与学习路线' : '引用、成果与详情'}
                  initial={reduceMotion ? { opacity: 1 } : { opacity: 0, x: leftOpen ? -12 : 12 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, x: leftOpen ? -12 : 12 }}
                  transition={{ duration: reduceMotion ? 0 : 0.22, ease: [0.2, 0, 0, 1] }}
                >
                  {leftOpen ? (
                    <>
                      <Button type="text" icon={<CloseOutlined />} className="tutor-drawer-close"
                              aria-label="关闭资料与学习路线" data-panel-close onClick={() => setLeftOpen(false)} />
                      {leftPanel}
                    </>
                  ) : rightPanelBody}
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>
        </>
      ) : (
        <aside className={'tutor-aside tutor-aside-left' + (leftDocked ? '' : ' is-collapsed')}>
          {leftDocked ? leftPanel : (
            <button
              type="button"
              className="tutor-left-fold"
              aria-label="展开资料与学习路线"
              title="展开资料与学习路线"
              onClick={() => setDock(true)}
            >
              <MenuUnfoldOutlined />
            </button>
          )}
        </aside>
      )}

      <main className={'tutor-main' + (messages.length === 0 && !hasTargeted ? ' is-empty' : '')}>
        <div className="tutor-main-head">
          <div className="tutor-main-title">
            <div className="tutor-main-title-main">AI 伴学</div>
            {/* 2026-10-31 减法：固定副标题"资料问答 · 引导学习"与页面标题重复；
                只有选中知识点时才显示节点名（顶部唯一不重复的信息）。 */}
            {nodeDetail?.label && (
              <div className="tutor-main-title-sub">{nodeDetail.label}</div>
            )}
          </div>
          {/* 2026-10-03：原「资料问答 / 引导讲解 / 练习检测 / 知识地图 / 学习整理」模式栏已移除。
              它和底部「快捷命令：开始学习 / 做练习 / 检测」功能重叠，两处都能切能力只会让人犹豫；
              现在能力统一由快捷命令（以及会话恢复）决定，这里只留右栏开关。 */}
          {/* 范围摘要原先在这里又出现一份（与左栏重复）。现在范围只有左栏一个入口，
              这里放右栏开关：默认收起，点开才占位（窄屏由移动端栏的「引用」承接）。 */}
          {GUIDANCE_VISIBLE && <Tooltip title="引导我：先问你思路，再逐层提示，不直接给答案">
            <Segmented
              size="small"
              value={guidanceMode}
              disabled={!subjectId || modeSaving || running}
              onChange={(v) => changeGuidanceMode(v as GuidanceMode)}
              options={[
                { label: '直接', value: 'direct' },
                { label: '引导', value: 'socratic' },
              ]}
            />
          </Tooltip>}
          <div className="tutor-main-actions">
            {/* 2026-10-30：原「工具」下拉已拆开——白板/录音笔记和「历史」并排成独立按钮。
                收在下拉里时用户必须先点一次才知道有什么，功能等于藏起来了。
                说明走 Tooltip 且 trigger 含 focus：键盘 Tab 过去也能读到一句话简介。 */}
            <Tooltip title="打开本学科知识图谱（叠加掌握热力、前置溯因与概念关系），点击节点可直接提问或出题" trigger={['hover', 'focus']}>
              <Button size="small" type="text" icon={<ApiOutlined />} aria-label="知识图谱"
                      disabled={!subjectId}
                      onClick={() => setGraphDrawerOpen(true)}>
                <span className="tutor-action-label">知识图谱</span>
              </Button>
            </Tooltip>
            <Tooltip title="回看这个学科以前的问答与讲解" trigger={['hover', 'focus']}>
              <Button size="small" type="text" icon={<HistoryOutlined />} aria-label="历史"
                      onClick={() => void openHistory()}>
                <span className="tutor-action-label">历史</span>
              </Button>
            </Tooltip>
            {WHITEBOARD_VISIBLE && <Tooltip title="用这一轮回答的资料生成板书，可逐层展开讲" trigger={['hover', 'focus']}>
              <Button size="small" type="text" icon={<HighlightOutlined />} aria-label="白板"
                      onClick={() => void openWhiteboard()}>
                <span className="tutor-action-label">白板</span>
              </Button>
            </Tooltip>}
            <Tooltip title="录一段课堂讲解，自动转写并整理成可复习的笔记" trigger={['hover', 'focus']}>
              <Button size="small" type="text" icon={<AudioOutlined />} aria-label="录音笔记"
                      onClick={() => setLectureOpen(true)}>
                <span className="tutor-action-label">录音笔记</span>
              </Button>
            </Tooltip>
            <Tooltip title={rightOpen ? '收起引用、成果与详情' : '展开引用、成果与详情'}
                     trigger={['hover', 'focus']}>
              <Button
                size="small" type="text" icon={<FileTextOutlined />} aria-expanded={rightOpen}
                onClick={(event) => toggleRightPanel(!rightOpen, event.currentTarget)}
                className={'tutor-panel-toggle' + (rightOpen ? ' is-active' : '')}
              >
                <span className="tutor-action-label">{isNarrow ? '面板' : '成果与详情'}</span>
              </Button>
            </Tooltip>
          </div>
        </div>

        <div className="tutor-messages" ref={listRef} onScroll={(event) => {
          const element = event.currentTarget;
          const near = element.scrollHeight - element.scrollTop - element.clientHeight < 72;
          stickToBottomRef.current = near;
          setAtBottom(near);
        }}>
          {safeReturnTo && (
            <div
              className="tutor-return-bar"
              data-testid="tutor-return-bar"
              data-record-status={answerReceipt ? (answerReceipt.pending ? 'pending' : 'graded') : 'idle'}
            >
              <Button icon={<ArrowLeftOutlined />} data-testid="tutor-return-profile" onClick={() => navigate(safeReturnTo)}>
                {returnLabel || '返回学情档案'}
              </Button>
              <span className="tutor-return-status" data-testid="tutor-return-record-status">
                {!answerReceipt
                  ? '尚未提交本轮作答；未提交内容不会记入学习证据'
                  : answerReceipt.pending
                    ? '本次作答已记录，待判分；返回后可查看最新状态'
                    : `本次作答已记录（已判分：${answerReceipt.verdict === 'correct' ? '答对' : '答错'}）；返回后可查看更新后的证据`}
              </span>
              {answerReceipt && (
                <Button
                  size="small"
                  type="primary"
                  icon={<ArrowLeftOutlined />}
                  data-testid="tutor-return-profile-after"
                  onClick={() => navigate(safeReturnTo)}
                >
                  返回查看更新
                </Button>
              )}
            </div>
          )}
          {initialNotice && (
            <Alert type="info" showIcon message="学习路线提示" description={initialNotice} style={{ marginBottom: 10 }} data-testid="tutor-route-notice" />
          )}
          {tp && tp.state === 'loading' && (
            <div className="tutor-targeted" data-testid="targeted-loading" data-action={tp.action || ''} data-kp={tp.kpName || ''}>
              <div className="tutor-targeted-state">
                <Spin size="small" />
                <span>{tp.singleQuestion ? '正在读取目标原题与历史作答…' : `正在读取「${tp.kpName || '该知识点'}」的题目…`}</span>
              </div>
            </div>
          )}
          {tp && hasTargeted && tp.state !== 'loading' && (
            <div
              className="tutor-targeted"
              data-testid="targeted-practice"
              data-state={tp.state}
              data-action={tp.action || ''}
              data-kp={tp.kpName || ''}
              data-kp-id={tp.kpId || ''}
              data-mode={tp.mode}
              data-single-question={tp.singleQuestion ? 'true' : 'false'}
            >
              <div className="tutor-targeted-head">
                <Space size={6} wrap>
                  <Tag color="geekblue" style={{ margin: 0 }}>{tp.singleQuestion ? '原题重做' : '针对性练习'}</Tag>
                  {tp.actionLabel && !tp.singleQuestion && <Tag color="blue" style={{ margin: 0 }}>{tp.actionLabel}</Tag>}
                  {tp.kpName && <Text strong>「{tp.kpName}」</Text>}
                  {tp.singleQuestion && tp.inWrongBook === true && (
                    <Tag color="orange" style={{ margin: 0 }}>待清错题</Tag>
                  )}
                  {tp.singleQuestion && tp.inWrongBook === false && tp.state === 'review' && (
                    <Tag color="success" style={{ margin: 0 }}>已移出错题本（历史保留）</Tag>
                  )}
                  {tp.state === 'ready' && !tp.singleQuestion && (
                    <Text type="secondary" style={{ fontSize: 12 }}>
                      优先显示可答题；已做过的题在下方单列（只读）
                    </Text>
                  )}
                </Space>
              </div>
              {!tp.singleQuestion && (tp.state === 'ready' || tp.state === 'exhausted' || tp.state === 'review' || tp.state === 'empty') && (
                <div className="tutor-targeted-counts" data-testid="targeted-counts">
                  可答 {Math.max(0, tp.counts.answerable)} · 历史 {Math.max(0, tp.counts.history)} · 共 {Math.max(0, tp.counts.total)}
                </div>
              )}
              {tp.state === 'not_found' && (
                <Alert
                  data-testid="targeted-not-found"
                  type="warning"
                  showIcon
                  message="题目不存在或已被移除"
                  description={`${tp.error || '该题目已从题库删除或链接无效。'} 历史作答记录仍保留在学情档案中；系统不会自动调用 AI。`}
                  action={(
                    <Space size={6} wrap>
                      {tp.onSwitchSameKp && (
                        <Button size="small" type="primary" onClick={tp.onSwitchSameKp}>去做同考点练习</Button>
                      )}
                      {safeReturnTo && (
                        <Button size="small" onClick={() => navigate(safeReturnTo)}>{returnLabel || '返回来源'}</Button>
                      )}
                    </Space>
                  )}
                />
              )}
              {tp.state === 'forbidden' && (
                <Alert
                  data-testid="targeted-forbidden"
                  type="error"
                  showIcon
                  message="无权访问该题目"
                  description={`${tp.error || '你当前账号或所选学科无权访问本题（可能属于其他课程或未发布的作业）。'} 系统不会自动调用 AI。`}
                  action={safeReturnTo ? (
                    <Button size="small" type="primary" onClick={() => navigate(safeReturnTo)}>
                      {returnLabel || '返回来源'}
                    </Button>
                  ) : undefined}
                />
              )}
              {tp.state === 'error' && (
                <Alert
                  data-testid="targeted-error"
                  type="error"
                  showIcon
                  message="题目查询失败"
                  description={`${tp.error || '题目服务暂时不可用'}。查询失败不等于没有题目，也不会自动调用 AI 生成；请重试。`}
                  action={(
                    <Space size={6}>
                      <Button size="small" type="primary" data-testid="targeted-retry" onClick={tp.onRetry}>重试</Button>
                      {safeReturnTo && (
                        <Button size="small" onClick={() => navigate(safeReturnTo)}>{returnLabel || '返回来源'}</Button>
                      )}
                    </Space>
                  )}
                />
              )}
              {tp.state === 'invalid_kp' && (
                <Alert
                  data-testid="targeted-invalid-kp"
                  type="warning"
                  showIcon
                  message="链接中的知识点已失效"
                  description="该知识点不存在或不属于当前学科；不会按名称改取其他知识点的题。请返回学情档案重新选择知识点。"
                />
              )}
              {tp.state === 'ambiguous_kp' && (
                <Alert
                  data-testid="targeted-ambiguous-kp"
                  type="warning"
                  showIcon
                  message="旧链接缺少知识点 ID，且名称不能唯一匹配"
                  description={`${tp.warnings?.length ? tp.warnings.join(' ') : '请从学情档案重新进入，系统会带上准确的知识点 ID。'} 为避免取错题，本次不加载任何题目，也不会自动调用 AI。`}
                />
              )}
              {tp.state === 'empty' && (
                <div className="tutor-targeted-state-block" data-testid="targeted-empty">
                  <div className="tutor-targeted-title">该知识点暂无可用题目</div>
                  <div className="tutor-targeted-desc">
                    题库里还没有「{tp.kpName || '该知识点'}」的题；系统不会自动调用 AI。你可以明确选择生成一份变式练习，或返回学情档案。
                  </div>
                  <Space size={8} wrap>
                    <Button type="primary" data-testid="targeted-generate-ai" onClick={generateTargetedAi}>
                      生成变式练习（AI）
                    </Button>
                  </Space>
                </div>
              )}
              {tp.state === 'exhausted' && (
                <div className="tutor-targeted-state-block" data-testid="targeted-exhausted">
                  <div className="tutor-targeted-title">「{tp.kpName || '该知识点'}」的题目已全部作答</div>
                  <div className="tutor-targeted-desc">
                    没有未作答的新题了。你可以重练已做过的题（按复测记录，不冒充独立首次作答），或让 AI 生成新的变式练习；系统不会自动调用 AI。
                  </div>
                  <Space size={8} wrap>
                    <Button type="primary" data-testid="targeted-review-start" onClick={tp.onStartReview}>
                      重练已做过的题
                    </Button>
                    <Button data-testid="targeted-generate-ai" onClick={generateTargetedAi}>
                      生成变式练习（AI）
                    </Button>
                  </Space>
                </div>
              )}
              {tp.state === 'ready' && (
                <div data-testid="targeted-ready">
                  <PracticeCard
                    key={`targeted-ready|${subjectId}|${tp.kpId || tp.kpName || ''}|${practiceRetryNonce}`}
                    questions={tp.questions}
                    subjectId={subjectId}
                    nodeId={currentNode || null}
                    onAnswered={(data) => recordAnswerReceipt(data, true)}
                    onAskExplain={() => startNodeActivity('learn', tp.kpName)}
                    onPracticeMore={() => startNodeActivity('practice', tp.kpName)}
                    onConsolidateBank={() => {
                      setPracticeRetryNonce((n) => n + 1);
                      if ((tp.counts?.answerable || 0) > (tp.questions?.length || 0)) tp.onRetry();
                      else tp.onStartReview();
                    }}
                    onFixPrereq={(concept) => {
                      setAbility('explain');
                      void send(`知识图谱提示我的前置概念「${concept}」薄弱，请先用通俗例子帮我补齐「${concept}」，再回到当前题目。`, 'explain');
                    }}
                  />
                  {allTargetedAnswered && (
                    <div className="tutor-targeted-state-block" data-testid="targeted-all-done">
                      <div className="tutor-targeted-title">本页可答题已全部作答</div>
                      <div className="tutor-targeted-desc">可以重练已做过的题（按复测记录，不冒充独立首次作答），或让 AI 生成新的变式练习；系统不会自动调用 AI。</div>
                      <Space size={8} wrap>
                        <Button type="primary" data-testid="targeted-review-start" onClick={tp.onStartReview}>
                          重练已做过的题
                        </Button>
                        <Button data-testid="targeted-generate-ai" onClick={generateTargetedAi}>
                          生成变式练习（AI）
                        </Button>
                      </Space>
                    </div>
                  )}
                </div>
              )}
              {tp.state === 'review' && (
                <div data-testid="targeted-review-ready">
                  <div className="tutor-targeted-review-note" data-testid="targeted-review-note">
                    {tp.singleQuestion
                      ? '原题重做模式：本次提交按自主重练记录，不会改写正式作业成绩，已产生的历史作答完整保留；完成后返回来源可查看最新错题与学情状态。'
                      : '重练模式：本次提交由服务端标记为复测 / 查看答案后的重练，不计为独立首次证据；完成后返回档案可查看更新。'}
                  </div>
                  {reviewConsolidateNotice && (
                    <Alert
                      data-testid="targeted-review-bank-exhausted"
                      type="info"
                      showIcon
                      style={{ marginBottom: 10 }}
                      message={reviewConsolidateNotice}
                      description="系统不会自动调用 AI；你可以继续重练下方原题，或点击按钮讲解 / 生成新变式。"
                      action={(
                        <Space size={6} wrap>
                          <Button size="small" onClick={() => startNodeActivity('learn', tp.kpName)}>换个例子讲解</Button>
                          <Button size="small" type="primary" data-testid="targeted-generate-ai" onClick={generateTargetedAi}>
                            生成变式练习（AI）
                          </Button>
                        </Space>
                      )}
                    />
                  )}
                  {tp.questions.length === 0 ? (
                    <div className="tutor-targeted-state-block" data-testid="targeted-review-empty">
                      <div className="tutor-targeted-title">「{tp.kpName || '该知识点'}」题库暂无可巩固题目</div>
                      <div className="tutor-targeted-desc">
                        当前知识点题库没有更多未作答题或历史复测题；系统不会自动调用 AI。你可以显式生成变式练习，或重试刷新题库。
                      </div>
                      <Space size={8} wrap>
                        <Button type="primary" data-testid="targeted-generate-ai" onClick={generateTargetedAi}>
                          生成变式练习（AI）
                        </Button>
                        <Button onClick={() => {
                          setPracticeRetryNonce((n) => n + 1);
                          tp.onRetry();
                        }}>
                          重新检查题库
                        </Button>
                      </Space>
                    </div>
                  ) : (
                    <PracticeCard
                      key={`targeted-review|${subjectId}|${tp.singleQuestion ? (tp.questions[0]?.id || '') : (tp.kpId || tp.kpName || '')}|${practiceRetryNonce}`}
                      questions={tp.questions}
                      subjectId={subjectId}
                      nodeId={currentNode || null}
                      reviewMode
                      onAnswered={(data) => recordAnswerReceipt(data, false)}
                      onAskExplain={() => startNodeActivity('learn', tp.kpName)}
                      onPracticeMore={() => startNodeActivity('practice', tp.kpName)}
                      onConsolidateBank={() => {
                        if (tp.singleQuestion && tp.onSwitchSameKp) {
                          tp.onSwitchSameKp();
                          return;
                        }
                        setPracticeRetryNonce((n) => n + 1);
                        if ((tp.counts?.answerable || 0) > 0) {
                          setReviewConsolidateNotice(null);
                          tp.onBackAnswerable();
                        } else {
                          setReviewConsolidateNotice(`「${tp.kpName || '该知识点'}」题库暂无未作答新题，已重置本页复测题供再次巩固。`);
                          tp.onRetry();
                        }
                      }}
                      onFixPrereq={(concept) => {
                        setAbility('explain');
                        void send(`知识图谱提示我的前置概念「${concept}」薄弱，请先用通俗例子帮我补齐「${concept}」，再回到当前题目。`, 'explain');
                      }}
                    />
                  )}
                  <div className="tutor-targeted-review-actions">
                    <Space size={8} wrap>
                      {tp.singleQuestion && tp.onSwitchSameKp && (
                        <Button size="small" type="primary" ghost data-testid="targeted-switch-same-kp" onClick={tp.onSwitchSameKp}>
                          去做同考点新题巩固
                        </Button>
                      )}
                      {!tp.singleQuestion && (
                        <Button size="small" data-testid="targeted-back-answerable" onClick={tp.onBackAnswerable}>
                          查看可答题
                        </Button>
                      )}
                    </Space>
                  </div>
                </div>
              )}
              {tp.state !== 'review' && renderTargetedHistory(tp.history, tp.state === 'exhausted' ? '历史作答（只读）' : '已做过的题（只读）')}
            </div>
          )}
          {lastPosition?.knowledge_point && nodeDetail?.label !== lastPosition.knowledge_point && (
            <div style={{ marginBottom: 8 }}>
              <Button size="small" type="primary" ghost onClick={continueLast}>
                继续上次学习：{lastPosition.knowledge_point}
              </Button>
            </div>
          )}
          {resumeNotice && (
            <QuietNotice inline onClose={() => setResumeNotice(null)}>{resumeNotice}</QuietNotice>
          )}
          {sessionError && (
            <Alert type="error" showIcon message="会话加载失败" description={sessionError}
                   style={{ marginBottom: 12 }} />
          )}
          <AnimatePresence initial={false}>
            {messages.length === 0 && !hasTargeted && (
              <motion.div className="tutor-welcome"
                          initial={reduceMotion ? { opacity: 1 } : { opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -6 }}
                          transition={{ duration: reduceMotion ? 0 : 0.18 }}>
                {/* 2026-10-31 学习桌面：按真实状态呈现起点（面包屑/短提示/一个主动作），
                    不再是"今天想学什么"+按钮组的居中卡片。 */}
                {(() => {
                  const subjectLabel = subjects.find((item) => item.value === subjectId)?.label
                    || (role === 'teacher' ? '当前课程' : '当前学科');
                  const crumbNode = nodeDetail?.label || (currentNode
                    ? (map?.nodes || []).find((n: any) => n.node_id === currentNode)?.label : '');
                  const firstMaterial = readyMaterials[0];
                  const hasMap = (map?.nodes || []).length > 0;
                  const startLearning = () => {
                    stickToBottomRef.current = true;
                    if (map?.next_node) {
                      setCurrentNode(map.next_node.node_id);
                      updateTutorSession({ subject_id: subjectId, node_id: map.next_node.node_id, ability: 'explain' });
                    }
                    startNodeActivity('learn');
                  };
                  return (
                    <>
                      <div className="tutor-welcome-crumb">
                        {subjectLabel}{crumbNode ? ' / ' + crumbNode : ' / 课件学习'}
                      </div>
                      {readyMaterials.length === 0 ? (
                        <>
                          <div className="tutor-welcome-eyebrow">还没有资料</div>
                          <div className="tutor-welcome-heading">{greeting || "先上传一份课件"}</div>
                          <div className="tutor-welcome-sub">上传老师的 PPT 或资料包后，这里会给出学习路线。</div>
                        </>
                      ) : !hasMap ? (
                        <>
                          <div className="tutor-welcome-eyebrow">资料已就绪</div>
                          <div className="tutor-welcome-heading">
                            {readyMaterials.length > 1
                              ? readyMaterials.length + ' 份课件都可以学。'
                              : '从这份课件开始。'}
                          </div>
                          <div className="tutor-welcome-sub">
                            {readyMaterials.length > 1
                              ? '学习时会用到全部资料，也可以直接在下方提问。'
                              : '按知识点学习，也可以直接在下方提问。'}
                          </div>
                        </>
                      ) : nodeDetail ? (
                        <>
                          <div className="tutor-welcome-eyebrow">正在学习</div>
                          <div className="tutor-welcome-heading">{nodeDetail.label}</div>
                          {nodeDetail.objective && (
                            <div className="tutor-welcome-sub">{nodeDetail.objective}</div>
                          )}
                        </>
                      ) : (
                        <>
                          <div className="tutor-welcome-eyebrow">学习路线已就绪</div>
                          <div className="tutor-welcome-heading">选一个知识点开始。</div>
                          <div className="tutor-welcome-sub">也可以直接在下方提问，不强制按顺序学。</div>
                        </>
                      )}
                      <div className="tutor-welcome-rule" />
                      {readyMaterials.length === 0 ? (
                        <div className="tutor-welcome-row">
                          <div className="tutor-welcome-row-icon"><DatabaseOutlined /></div>
                          <div className="tutor-welcome-row-main">
                            <div className="tutor-welcome-row-title">去上传课件</div>
                            <div className="tutor-welcome-row-sub">个人资料仅自己可见</div>
                          </div>
                          <Button type="primary" icon={<DatabaseOutlined />}
                                  onClick={() => navigate(role === 'teacher' ? '/teacher?section=prep' : '/student/materials?create=1')}>
                            去上传
                          </Button>
                        </div>
                      ) : !hasMap ? (
                        <div className="tutor-welcome-row">
                          <div className="tutor-welcome-row-icon"><FileTextOutlined /></div>
                          <div className="tutor-welcome-row-main">
                            <div className="tutor-welcome-row-title" title={firstMaterial?.file_name || '课件'}>
                              {firstMaterial?.file_name || '课件'}
                            </div>
                            <div className="tutor-welcome-row-sub">
                              {readyMaterials.length > 1
                                ? '共 ' + readyMaterials.length + ' 份，学习时都会用到'
                                : '已可检索 · 学习路线待生成'}
                            </div>
                          </div>
                          <Button type="primary" loading={mapLoading}
                                  onClick={() => void handleGenerateMap()}>
                            开始学习
                          </Button>
                        </div>
                      ) : nodeDetail ? (
                        <div className="tutor-welcome-row">
                          <div className="tutor-welcome-row-icon"><ReadOutlined /></div>
                          <div className="tutor-welcome-row-main">
                            <div className="tutor-welcome-row-title">{nodeDetail.label}</div>
                            <div className="tutor-welcome-row-sub">结合课件讲解，可随时追问</div>
                          </div>
                          <Space size={6}>
                            <Button type="primary" onClick={() => startNodeActivity('learn')}>开始学习</Button>
                            <Button onClick={() => startNodeActivity('practice')}>做一道练习</Button>
                          </Space>
                        </div>
                      ) : (
                        <div className="tutor-welcome-row">
                          <div className="tutor-welcome-row-icon"><AimOutlined /></div>
                          <div className="tutor-welcome-row-main">
                            <div className="tutor-welcome-row-title">
                              {(map?.next_node || (map?.nodes || [])[0])?.label || '第一个知识点'}
                            </div>
                            <div className="tutor-welcome-row-sub">建议从这里开始</div>
                          </div>
                          <Button type="primary" onClick={startLearning}>开始学习</Button>
                        </div>
                      )}
                      {GUIDANCE_VISIBLE && guidanceMode === 'socratic' && (
                        <div className="tutor-welcome-sub" style={{ marginTop: 10 }}>
                          引导模式：先说说你的思路，我会一层层提示，不直接给答案。
                        </div>
                      )}
                    </>
                  );
                })()}
              </motion.div>
            )}
          </AnimatePresence>
          {messages.map((msg) => (
            <motion.div key={msg.id} className={'tutor-msg tutor-msg-' + msg.role}
                        initial={reduceMotion ? { opacity: 1 } : { opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: reduceMotion ? 0 : 0.16 }}>
              {msg.role === 'user' ? (
                <div className="tutor-bubble tutor-bubble-user">{msg.content}</div>
              ) : (
                <div className="tutor-bubble tutor-bubble-ai">
                  {(msg.notices || []).map((n, i) => (
                    <Alert key={i} type={n.level === 'warning' ? 'warning' : 'info'} showIcon
                           message={n.message} style={{ marginBottom: 8 }} />
                  ))}
                  {msg.trace && msg.trace.length > 0 && (
                    <div className="tutor-inline-trace">
                      {msg.trace.map((t, i) => (
                        <span key={i} className={'tutor-chip' + (t.ok ? '' : ' is-error')}>{t.label}</span>
                      ))}
                    </div>
                  )}
                  {msg.content
                    ? <MarkdownText text={msg.content} onCitation={getCitationHandler(msg.id)} />
                    : (msg.streaming ? (
                      <div className="tutor-stage">
                        <Spin size="small" />
                        <span>{stages.length ? stages[stages.length - 1] : '正在处理…'}</span>
                      </div>
                    ) : null)}
                  {msg.streaming && stages.length > 0 && msg.content && (
                    <div className="tutor-stage tutor-stage-inline">
                      <Spin size="small" /><span>{stages[stages.length - 1]}</span>
                    </div>
                  )}
                  {msg.messageType === 'quiz' && msg.payload?.quiz?.length > 0 && (
                    <PracticeCard key={`msg-quiz|${msg.id}|${subjectId}|${currentNode || ''}`}
                                  questions={msg.payload.quiz as PracticeQuestion[]}
                                  subjectId={subjectId} nodeId={currentNode || null}
                                  adaptation={msg.payload?.profile_adaptation || null}
                                  onAnswered={(data) => recordAnswerReceipt(data, false)}
                                  onAskExplain={() => startNodeActivity('learn')}
                                  onPracticeMore={() => startNodeActivity('practice')}
                                  onFixPrereq={(concept) => {
                                    setAbility('explain');
                                    void send(`知识图谱提示我的前置概念「${concept}」薄弱，请先用通俗例子帮我补齐「${concept}」，再回到当前题目。`, 'explain');
                                  }}
                                  onNextNode={map?.next_node && map.next_node.node_id !== currentNode ? () => {
                                    setCurrentNode(map.next_node!.node_id);
                                    updateTutorSession({ subject_id: subjectId, node_id: map.next_node!.node_id, ability: 'explain' });
                                    loadNode(subjectId, map.next_node!.node_id);
                                    startNodeActivity('learn');
                                  } : undefined}
                                  nextNodeLabel={map?.next_node && map.next_node.node_id !== currentNode
                                    ? map.next_node.label : null} />
                  )}
                  {msg.askUser && (
                    <div className="tutor-ask">
                      <div className="tutor-ask-q">{msg.askUser.question}</div>
                      <Space wrap size={6}>
                        {msg.askUser.options.map((opt) => (
                          <Button key={opt} size="small" onClick={() => send(opt)}>{opt}</Button>
                        ))}
                      </Space>
                    </div>
                  )}
                  {msg.error && (
                    <Alert type="error" showIcon message={msg.error} style={{ marginTop: 8 }} />
                  )}
                </div>
              )}
            </motion.div>
          ))}
        </div>

        {nodeDetail && (
          <div className="tutor-node-bar">
            <div className="tutor-node-info">
              <span className="tutor-node-eyebrow">正在学</span>
              <Tag color="green">
                {nodeDetail.status_label || STATUS_FALLBACK[nodeDetail.status] || '未开始'}
              </Tag>
              <span className="tutor-node-name" title={nodeDetail.label}>{nodeDetail.label}</span>
              {nodeDetail.source_docs?.length > 0 && (
                <Tooltip title={nodeDetail.source_docs.join('、')}>
                  <span className="tutor-node-src">· {nodeDetail.source_docs.length} 份来源</span>
                </Tooltip>
              )}
            </div>
            {nodeScopeMissing.length > 0 && (
              <Tooltip title={'缺少来源资料：' + nodeScopeMissing.join('、')}>
                <Button size="small" style={{ color: '#d97706' }}
                        onClick={includeNodeSources}>
                  范围缺少该知识点资料，点此加入
                </Button>
              </Tooltip>
            )}
            {/* 同一动作只保留一个主要入口：学习/练习/检测是主操作，
                「记笔记」等次级能力收进"更多"，避免与顶部模式栏功能重叠、按钮成排。 */}
            <Space size={6} wrap className="tutor-node-actions">
              {/* 2026-10-31：练习与检测合并——二者实际同一能力（出3题+系统判分），
                  仅文案不同；保留一个「做练习」。 */}
              <Button size="small" type="primary" icon={<BulbOutlined />}
                      onClick={() => startNodeActivity('learn')}>开始学习</Button>
              <Button size="small" icon={<FormOutlined />}
                      onClick={() => startNodeActivity('practice')}>做练习</Button>
              {/* 2026-11-14：白板入口从顶部动作栏移到这里（用户要求放在「开始学习/做练习」右侧）。
                  空会话也能打开：sources 为空时按当前知识点（defaultTopic）生成板书。 */}
              <Tooltip title="把当前知识点或最近一轮回答整理成板书，可逐层展开讲" trigger={['hover', 'focus']}>
                <Button size="small" icon={<HighlightOutlined />} aria-label="白板"
                        onClick={() => void openWhiteboard()}>白板</Button>
              </Tooltip>
              <Dropdown
                trigger={['click']}
                menu={{
                  items: [
                    { key: 'note', icon: <FileTextOutlined />, label: '整理笔记' },
                    { key: 'openPanel', icon: <RightOutlined />, label: '引用与成果' },
                    { type: 'divider' as const },
                    // 自学场景：自己上传的资料可以自己确认"已通过"。
                    // 老师提供的课程资料会被后端拒绝（成绩必须以检测为准）。
                    { key: 'passed', icon: <CheckCircleOutlined />, label: '我已通过' },
                    { type: 'divider' as const },
                    {
                      key: 'model',
                      label: '回答模型',
                      children: modelOptions.map((m) => ({
                        key: 'model:' + m.value,
                        label: m.label + (m.value === serverDefaultModel ? '（默认）' : ''),
                      })),
                    },
                  ],
                  onClick: ({ key }) => {
                    if (key === 'note') startNodeActivity('note');
                    if (key === 'openPanel') toggleRightPanel(true);
                    if (key === 'passed') markPassed();
                    if (key.startsWith('model:')) handleModelChange(key.slice(6));
                  },
                }}
              >
                <Button size="small" icon={<MoreOutlined />}>更多</Button>
              </Dropdown>
            </Space>
          </div>
        )}

        <motion.div className="tutor-composer-wrap" layout={reduceMotion ? false : 'position'}
                    transition={{ duration: reduceMotion ? 0 : 0.22, ease: [0.2, 0, 0, 1] }}>
          <div className="tutor-composer">
            <TextArea
              value={input}
              onChange={(e) => handleInputChange(e.target.value)}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => { composingRef.current = false; }}
              onPressEnter={(e) => {
                if (!e.shiftKey && !composingRef.current && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
              autoSize={{ minRows: 1, maxRows: 5 }}
              placeholder={role === 'teacher'
                ? '例如：基于资料生成这节课的教案初稿'
                : '问课件里的问题，或说说哪里没懂…（Shift + Enter 换行）'}
              disabled={running}
            />
            {GUIDANCE_VISIBLE && guidanceMode === 'socratic' && !running && (
              <Tooltip title="只给下一层提示，不直接给答案">
                <Button icon={<BulbOutlined />} onClick={() => send('先别告诉我答案，给我一点提示。')}>
                  提示
                </Button>
              </Tooltip>
            )}
            {running ? (
              <Button danger icon={<StopOutlined />} onClick={stop}>停止</Button>
            ) : (
              <Button type="primary" icon={<SendOutlined />} onClick={() => send()}
                      disabled={!input.trim()}>发送</Button>
            )}
          </div>
          <div className="tutor-composer-foot">
            <span>
              {nodeDetail?.label
                ? '围绕「' + nodeDetail.label + '」提问'
                : (scopeLabel ? '基于当前课件' : '基于当前资料')}
            </span>
            <span>Shift + Enter 换行</span>
          </div>
        </motion.div>
        {!atBottom && messages.length > 0 && (
          <button type="button" className="tutor-jump-bottom" aria-label="回到最新消息"
                  onClick={() => {
                    stickToBottomRef.current = true;
                    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: reduceMotion ? 'auto' : 'smooth' });
                  }}>
            <DownOutlined />
          </button>
        )}
      </main>

      <WhiteboardModal
        open={boardOpen}
        onClose={() => setBoardOpen(false)}
        subjectId={subjectId}
        nodeId={currentNode}
        defaultTopic={nodeDetail?.label || ''}
        sources={boardSources}
        citedIds={boardCitedIds}
        focusSource={boardFocus}
      />
      <LectureNotesModal
        open={lectureOpen}
        onClose={() => setLectureOpen(false)}
        subjectId={subjectId}
      />

      {/* 历史：可继续的**会话列表**（2026-10-31）。点击载入主聊天区并写回同一会话；
          旧格式散轮（无会话归属）单独列出、明确标只读——可查看不可续聊，不假装支持。 */}
      <Drawer
        title="历史对话"
        width={440}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        styles={{ body: { padding: '12px 16px' } }}
      >
        <Button type="primary" block icon={<PlusOutlined />} style={{ marginBottom: 12 }}
                onClick={startNewConversation}>
          新对话
        </Button>
        {historyLoading ? (
          <div style={{ textAlign: 'center', padding: 24 }}><Spin /></div>
        ) : history.length === 0 && looseTurns.length === 0 ? (
          <Text type="secondary">这个学科还没有会话。提问、出题或做练习之后，这里会留下记录。</Text>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {history.map((c) => (
              <button key={c.conversation_id} type="button"
                      onClick={() => void openConversation(c.conversation_id)}
                      style={{
                        textAlign: 'left', cursor: 'pointer', width: '100%',
                        border: '1px solid var(--color-border-light, #eef1f5)', borderRadius: 10,
                        background: '#fff', padding: '10px 12px',
                      }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                  <div style={{ fontWeight: 550, color: 'var(--color-text)', flex: 1, minWidth: 0,
                                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {c.title}
                  </div>
                  <Text type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>
                    {String(c.last_at || '').replace('T', ' ').slice(5, 16)}
                  </Text>
                </div>
                <div style={{ marginTop: 3, fontSize: 12, color: 'var(--color-text-secondary)',
                              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {c.preview || '（无预览）'}
                </div>
                <div style={{ marginTop: 3, fontSize: 11, color: 'var(--color-text-muted)' }}>
                  {c.turns} 轮对话
                </div>
              </button>
            ))}
            {looseTurns.length > 0 && (
              <>
                <div style={{ marginTop: 8, marginBottom: 2 }}>
                  <Text type="secondary" style={{ fontSize: 12 }}>早期记录（旧格式 · 只读）</Text>
                </div>
                <Collapse
                  ghost size="small"
                  onChange={(key) => setHistoryFocusId(key ? String(key) : null)}
                  items={looseTurns.map((t) => ({
                    key: String(t.id),
                    label: (
                      <div style={{ minWidth: 0, display: 'flex', gap: 8, alignItems: 'baseline' }}>
                        <div style={{ fontWeight: 400, whiteSpace: 'normal', flex: 1, minWidth: 0, fontSize: 13 }}>
                          {t.user_message || '（这一轮没有提问内容）'}
                        </div>
                        <Text type="secondary" style={{ fontSize: 11, flexShrink: 0 }}>
                          {String(t.created_at || '').replace('T', ' ').slice(0, 16)}
                        </Text>
                      </div>
                    ),
                    children: (
                      <div>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          早期记录：只读查看，不支持继续对话（新消息请开新对话或选择上方会话）。
                        </Text>
                        <div style={{ marginTop: 8 }}>
                          {t.answer
                            ? <MarkdownText text={t.answer} onCitation={(id) => {
                              void openWhiteboard(String(t.id), id);
                            }} />
                            : <Text type="secondary">这一轮没有留下回答。</Text>}
                        </div>
                        {t.answer && (
                          <Button
                            size="small" type="primary" ghost icon={<HighlightOutlined />}
                            style={{ marginTop: 12 }}
                            onClick={() => {
                              setHistoryFocusId(String(t.id));
                              void openWhiteboard(String(t.id));
                            }}
                          >
                            用这轮资料打开白板
                          </Button>
                        )}
                      </div>
                    ),
                  }))}
                />
              </>
            )}
          </div>
        )}
      </Drawer>

      <Drawer
        title="学科知识图谱（掌握热力与前置溯因）"
        open={graphDrawerOpen}
        onClose={() => setGraphDrawerOpen(false)}
        width={isNarrow ? '100%' : 780}
        destroyOnHidden
      >
        {subjectId ? (
          <React.Suspense fallback={<div style={{ padding: 24, textAlign: 'center' }}><Spin /></div>}>
            <KnowledgeGraph
              subjectId={subjectId}
              mode="student"
              compact
              onAction={handleGraphDrawerAction}
            />
          </React.Suspense>
        ) : (
          <Text type="secondary">请先选择学科。</Text>
        )}
      </Drawer>

      {/* 右栏默认收起

      {/* 右栏默认收起：关闭后不渲染任何占位列，主区自动占满。
          宽屏才内嵌并排；1366px 及以下改为覆盖式抽屉，避免把正文挤窄。 */}
      <AnimatePresence onExitComplete={restorePanelFocus}>
        {!isNarrow && rightOpen && !isNarrowForPanel && (
          <motion.aside className="tutor-aside tutor-aside-right"
                        initial={reduceMotion ? { opacity: 1 } : { opacity: 0, x: 10 }}
                        animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }}
                        transition={{ duration: reduceMotion ? 0 : 0.18 }}>{rightPanelBody}</motion.aside>
        )}
        {!isNarrow && rightOpen && isNarrowForPanel && (
          <motion.div className="tutor-panel-overlay" role="presentation"
                      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                      transition={{ duration: reduceMotion ? 0 : 0.18 }}
                      onMouseDown={(event) => {
                        if (event.target === event.currentTarget) toggleRightPanel(false);
                      }}>
            <motion.div ref={rightPanelRef} className="tutor-panel-drawer" role="dialog" aria-modal="true"
                        aria-label="引用、成果与详情"
                        initial={reduceMotion ? { opacity: 1 } : { opacity: 0, x: 12 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={reduceMotion ? { opacity: 0 } : { opacity: 0, x: 12 }}
                        transition={{ duration: reduceMotion ? 0 : 0.22, ease: [0.2, 0, 0, 1] }}>
              {rightPanelBody}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default TutorWorkspace;
