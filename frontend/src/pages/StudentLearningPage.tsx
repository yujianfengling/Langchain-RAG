import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Spin } from 'antd';
import TutorWorkspace, { type TargetedPracticeView, type TargetedPracticeState } from '../components/TutorWorkspace';
import type { PracticeQuestion } from '../components/TutorWorkspace/PracticeCard';
import { useAuth } from '../context/AuthContext';
import {
  getKnowledgeMap, getQuestionForPractice, listPracticeQuestions,
  type PracticeQuestionDetail, type PracticeQuestionSet,
} from '../api/tutor';
import { getStudentKnowledgeGraph } from '../api/student';

/**
 * AI 伴学（学生默认入口）——阶段一返工 P1-2b / P1-3 / P1-4
 *
 * URL 规范与校验：
 *   subject + kpId 是权威；kp 名称若与 kpId 矛盾，以 kpId 为准并提示。
 *   graphNode / node / map 参数必须属于同一 KP 链：不属于当前知识点链的链接参数会被忽略并提示、自动重新定位。
 *   旧链接只有 kp 名称时，仅当名称在本学科唯一精确/归一化匹配时才恢复对应 KP；不唯一/无 → ambiguous_kp，绝不按错名取题。
 *
 * 针对性练习状态机（loading / ready / review / exhausted / empty / error / invalid_kp / ambiguous_kp）：
 *   - 只有 ready / review 才渲染可提交的 PracticeCard；历史作答单列只读；
 *   - 查询失败（403/503/超时/断网）明确报错+重试，绝不当空题、绝不自动发起 /api/tutor/stream；
 *   - 题已耗尽/空库时给出明确说明和用户显式按钮（重练 view=review / 生成变式 AI），模型只在用户点击后调用。
 * 一次性 action 进入即 replace 移除，刷新/返回/重复挂载不重复出题或提交。
 */

const TARGETED_ACTIONS = new Set(['practice', 'adaptive_quiz', 'review', 'prereq']);
const TARGETED_ACTION_LABEL: Record<string, string> = {
  practice: '针对性练习',
  adaptive_quiz: '基础检测',
  review: '间隔复测',
  prereq: '先修补强',
  redo: '原题重做',
};
const EMPTY_COUNTS = { total: 0, answerable: 0, history: 0 };
const ALLOWED_FROM_PATHS = new Set(['/me', '/student', '/student/tasks', '/student/assignments']);

function sanitizeFromPath(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
    const url = new URL(raw, base);
    if (url.origin !== base) return null;
    if (!ALLOWED_FROM_PATHS.has(url.pathname)) return null;
    return url.pathname + url.search + url.hash;
  } catch {
    return null;
  }
}

function labelForReturnPath(path?: string | null): string {
  if (!path) return '返回学情档案';
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
    const url = new URL(path, base);
    if (url.pathname === '/student/tasks') return '返回任务与复习';
    if (url.pathname === '/student/assignments') return '返回我的作业';
    if (url.pathname === '/me' && url.searchParams.get('tab') === 'assets') return '返回错题与成果';
    return '返回学情档案';
  } catch {
    return '返回学情档案';
  }
}

type PracticePhase = TargetedPracticeState;

interface ResolvedContext {
  loading: boolean;
  kpId: string | null;
  kpName: string | null;
  nodeId: string | undefined;
  graphNodeId: string | null;
  hints: string[];
}

interface PracticeUi {
  state: PracticePhase;
  mode: 'answerable' | 'review';
  questions: PracticeQuestion[];
  history: PracticeQuestion[];
  counts: { total: number; answerable: number; history: number };
  warnings: string[];
  error: string | null;
  errorStatus: number | null;
  kpName: string | null;
  kpId: string | null;
  subjectId: string | null;
  inWrongBook?: boolean;
  questionRevealed?: boolean;
}

/** 知识点名归一化：仅用于『唯一精确/归一化』匹配，绝不做子串回退。 */
function normalizeKpName(value?: string | null): string {
  return (value || '')
    .replace(/\s+/g, '')
    .replace(/[（）()【】[\]「」《》·\-—_、,，.。:：;；/\\]/g, '')
    .toLowerCase();
}

function errorText(error: unknown, fallback: string): string {
  const e = error as { response?: { status?: number; data?: { detail?: string; message?: string } }; message?: string };
  return e?.response?.data?.detail || e?.response?.data?.message || e?.message || fallback;
}

function buildGeneratePrompt(action: string | null, topic: string): string {
  if (action === 'prereq') {
    return `知识图谱提示我的前置概念「${topic}」存在薄弱，请先用通俗例子帮我补齐「${topic}」，再给 2 道变式检查题。`;
  }
  if (action === 'review') {
    return `我到了「${topic}」的遗忘复测节点，请结合我的学情档案与薄弱错因给我出 2–3 道变式复测题，我作答后由系统判分。`;
  }
  if (action === 'practice') {
    return `请围绕「${topic}」结合我的个人学情档案与错因倾向，给我出 3 道变式练习题（与已做过的题不同），我作答后由系统判分。`;
  }
  return `请围绕「${topic}」结合我的个人学情档案与错因倾向，给我出 3 道针对性变式巩固检测题（与已做过的题不同），我作答后由系统判分。`;
}

/**
 * 统一校验 node / graphNode / kp 的链路归属（P1-2b）。
 * 信任顺序：kpId 对应的图谱节点（learning_state.knowledge_point_links）→ 学习地图中与规范知识点名唯一精确/归一化的路线节点。
 * 链接里的 node / graphNode 只有属于该链才被采用；否则忽略、重新定位并返回提示文案。
 */
function selectTrustedNode(input: {
  kpId: string | null;
  kpName: string | null;
  graphNodes: any[];
  rawMapNodes: any[];
  graphNodeParam?: string;
  nodeParam?: string;
}): { nodeId: string | undefined; graphNodeId: string | null; hints: string[] } {
  const hints: string[] = [];
  const routeNodes = input.rawMapNodes.filter((n) => n && n.node_id && n.level !== 'chapter');
  const graphLinks: { kpId: string; nodeId: string; mapNodeId: string | null }[] = [];
  input.graphNodes.forEach((n) => {
    (n?.learning_state?.knowledge_point_links || []).forEach((l: any) => {
      if (l?.knowledge_point_id) {
        graphLinks.push({
          kpId: String(l.knowledge_point_id),
          nodeId: String(n.id),
          mapNodeId: n?.learning_state?.map_node_id || null,
        });
      }
    });
  });
  const kpLinks = input.kpId ? graphLinks.filter((l) => l.kpId === input.kpId) : [];
  const kpNodeIds = Array.from(new Set(kpLinks.map((l) => l.nodeId)));
  const kpGraphNodeId: string | null = kpNodeIds.length === 1 ? kpNodeIds[0] : null;
  let mapNodeFromGraph: string | null = null;
  if (kpGraphNodeId) {
    const gn = input.graphNodes.find((n) => n.id === kpGraphNodeId);
    mapNodeFromGraph = gn?.learning_state?.map_node_id || null;
    if (kpLinks.length > 1 && kpLinks.some((l) => l.mapNodeId && l.mapNodeId !== mapNodeFromGraph)) {
      // 同一 KP 映射到多个图谱节点时不在路线层做猜测
      mapNodeFromGraph = null;
    }
  }
  let routeByKpName: string | null = null;
  if (input.kpName) {
    const exact = routeNodes.filter((n) => String(n.label || '') === input.kpName);
    if (exact.length === 1) {
      routeByKpName = String(exact[0].node_id);
    } else if (exact.length === 0) {
      const norm = normalizeKpName(input.kpName);
      const normalized = norm ? routeNodes.filter((n) => normalizeKpName(n.label) === norm) : [];
      if (normalized.length === 1) routeByKpName = String(normalized[0].node_id);
    }
  }
  const allowedNodes = new Set<string>();
  if (mapNodeFromGraph && routeNodes.some((n) => n.node_id === mapNodeFromGraph)) allowedNodes.add(mapNodeFromGraph);
  if (routeByKpName) allowedNodes.add(routeByKpName);

  let graphNodeId: string | null = null;
  if (input.graphNodeParam) {
    const gn = input.graphNodes.find((n) => n.id === input.graphNodeParam);
    if (!input.graphNodes.length) {
      hints.push('链接中的图谱节点无法校验（图谱未加载或暂无可用图谱），已忽略该定位并重新按知识点定位。');
    } else if (!gn) {
      hints.push('链接中的图谱节点不存在或已失效，已忽略该定位并重新按知识点定位。');
    } else if (input.kpId && !kpNodeIds.includes(gn.id)) {
      hints.push('链接中的图谱节点与当前知识点不属于同一链路，已忽略并重新定位到当前知识点。');
    } else {
      graphNodeId = gn.id;
      const m = gn?.learning_state?.map_node_id;
      if (m && routeNodes.some((n) => n.node_id === m)) allowedNodes.add(m);
    }
  }
  if (!graphNodeId && kpGraphNodeId) graphNodeId = kpGraphNodeId;

  if (input.nodeParam) {
    const rn = routeNodes.find((n) => n.node_id === input.nodeParam);
    if (!rn) {
      const isChapter = input.rawMapNodes.some((n) => n.node_id === input.nodeParam && n.level === 'chapter');
      hints.push(isChapter
        ? '链接中的学习路线参数是章级节点，已忽略（不会用章节点冒充知识点）。'
        : '链接中的学习路线节点不可信（不在当前知识地图中），已忽略该定位。');
    } else if (allowedNodes.size > 0 && !allowedNodes.has(input.nodeParam)) {
      hints.push('链接中的学习路线节点与当前知识点不属于同一链路，已忽略并重新定位。');
    } else {
      return { nodeId: input.nodeParam, graphNodeId, hints };
    }
  }
  let nodeId: string | undefined;
  if (mapNodeFromGraph && routeNodes.some((n) => n.node_id === mapNodeFromGraph)) nodeId = mapNodeFromGraph;
  else if (routeByKpName) nodeId = routeByKpName;
  else if (graphNodeId) {
    const m = input.graphNodes.find((n) => n.id === graphNodeId)?.learning_state?.map_node_id;
    if (m && routeNodes.some((n) => n.node_id === m)) nodeId = m;
  }
  return { nodeId, graphNodeId, hints };
}

const StudentLearningPage: React.FC = () => {
  const [params, setParams] = useSearchParams();
  const { user } = useAuth();
  const subjectIdParam = params.get('subject') || undefined;
  const nodeParam = params.get('node') || undefined;
  const kp = params.get('kp') || undefined;
  const actionParam = params.get('action') || undefined;
  const questionIdParam = params.get('questionId') || undefined;
  const artifactParam = params.get('artifact') || undefined;
  const fromParam = useMemo(() => sanitizeFromPath(params.get('from')), [params]);
  // 从学情档案跳转时附带的图谱定位信息（返回档案时保留 node=<graphNodeId>&kp=<kpId>）
  const graphNodeParam = params.get('graphNode') || undefined;
  const kpIdParam = params.get('kpId') || undefined;
  const daysParam = useMemo(() => {
    const n = Number(params.get('days'));
    return [7, 30, 90].includes(n) ? n : 30;
  }, [params]);
  const docIds = useMemo(() => {
    const raw = params.get('docs');
    if (!raw) return undefined;
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }, [params]);

  const singleQuestionEligible = Boolean(questionIdParam);
  // 题库直达模式（单题重做或指定知识点题库练习）：刷新 F5 保留 URL 参数、不触发大模型，
  // 仅从后端重新加载当前权威题面/历史状态；仅对自动触发 LLM 的 action 执行一次性消费移除。
  const isBankOnlyUrlAction = Boolean(
    singleQuestionEligible
    || (subjectIdParam && actionParam && TARGETED_ACTIONS.has(actionParam) && (kpIdParam || kp)),
  );

  // ==================== 一次性 LLM action：进入即消费，URL replace 移除 ====================
  const [action, setAction] = useState<string | null>(actionParam || null);
  const consumedSigRef = useRef<string | null>(
    actionParam ? `${actionParam}|${subjectIdParam || ''}|${questionIdParam || ''}|${kpIdParam || ''}|${kp || ''}|${nodeParam || ''}` : null,
  );
  useEffect(() => {
    if (!actionParam) {
      if (isBankOnlyUrlAction) return;
      return;
    }
    const sig = `${actionParam}|${subjectIdParam || ''}|${questionIdParam || ''}|${kpIdParam || ''}|${kp || ''}|${nodeParam || ''}`;
    if (consumedSigRef.current !== sig) {
      consumedSigRef.current = sig;
      setAction(actionParam);
    }
    if (!isBankOnlyUrlAction) {
      setParams((prev) => {
        if (!prev.get('action')) return prev;
        const next = new URLSearchParams(prev);
        next.delete('action');
        return next;
      }, { replace: true });
    }
  }, [actionParam, isBankOnlyUrlAction, subjectIdParam, questionIdParam, kpIdParam, kp, nodeParam, setParams]);

  const effectiveAction = isBankOnlyUrlAction ? (actionParam || (singleQuestionEligible ? 'redo' : action)) : action;
  const targetedEligible = Boolean(
    !singleQuestionEligible
    && subjectIdParam
    && effectiveAction
    && TARGETED_ACTIONS.has(effectiveAction)
    && (kpIdParam || kp),
  );
  const practiceActive = singleQuestionEligible || targetedEligible;
  const needsResolve = Boolean(singleQuestionEligible || (subjectIdParam && (kpIdParam || kp || nodeParam || graphNodeParam)));
  const [practiceView, setPracticeView] = useState<'answerable' | 'review'>('answerable');
  const [retryNonce, setRetryNonce] = useState(0);
  const [resolved, setResolved] = useState<ResolvedContext>(() => ({
    loading: needsResolve,
    kpId: kpIdParam || null,
    kpName: kp || null,
    nodeId: undefined,
    graphNodeId: graphNodeParam || null,
    hints: [],
  }));
  const [practice, setPractice] = useState<PracticeUi>(() => ({
    state: practiceActive ? 'loading' : 'idle',
    mode: singleQuestionEligible ? 'review' : 'answerable',
    questions: [],
    history: [],
    counts: EMPTY_COUNTS,
    warnings: [],
    error: null,
    errorStatus: null,
    kpName: kpIdParam ? null : (kp || null),
    kpId: kpIdParam || null,
    subjectId: subjectIdParam || null,
  }));
  const resolveSeq = useRef(0);
  const idlePractice = (): PracticeUi => ({
    state: 'idle', mode: 'answerable', questions: [], history: [], counts: EMPTY_COUNTS,
    warnings: [], error: null, errorStatus: null, kpName: null, kpId: null, subjectId: null,
  });

  // 学科 / 知识点 / 题号 / 动作变化时重置子视图状态
  useEffect(() => {
    setPracticeView(singleQuestionEligible ? 'review' : 'answerable');
    setRetryNonce(0);
  }, [subjectIdParam, questionIdParam, kpIdParam, kp, nodeParam, graphNodeParam, effectiveAction, singleQuestionEligible]);

  // ==================== 统一解析：单题原题重做优先；否则 kpId 权威 → 校验节点链 → 按状态取题 ====================
  useEffect(() => {
    if (!singleQuestionEligible && !subjectIdParam) {
      resolveSeq.current += 1;
      setResolved({ loading: false, kpId: null, kpName: null, nodeId: undefined, graphNodeId: null, hints: [] });
      setPractice(idlePractice());
      return () => undefined;
    }
    if (!needsResolve) {
      resolveSeq.current += 1;
      setResolved({ loading: false, kpId: null, kpName: null, nodeId: undefined, graphNodeId: null, hints: [] });
      setPractice((prev) => (prev.state === 'idle' ? prev : idlePractice()));
      return () => undefined;
    }
    let cancelled = false;
    const seq = ++resolveSeq.current;
    setResolved((prev) => ({ ...prev, loading: true }));
    if (practiceActive) {
      setPractice((prev) => ({
        ...prev,
        state: 'loading',
        mode: singleQuestionEligible ? 'review' : practiceView,
        error: null,
        errorStatus: null,
        kpName: kpIdParam ? prev.kpName : (kp || null),
      }));
    }
    (async () => {
      // ---- 分支 A：单题原题重做（不登记已看答案，绝不回落触发 LLM）----
      if (singleQuestionEligible && questionIdParam) {
        let detail: PracticeQuestionDetail | null = null;
        let qErr: unknown = null;
        try {
          detail = await getQuestionForPractice(questionIdParam, subjectIdParam || null);
        } catch (e) {
          qErr = e;
        }
        if (cancelled || seq !== resolveSeq.current) return;

        if (qErr || !detail?.question) {
          const status = (qErr as { response?: { status?: number } })?.response?.status ?? null;
          const phase: PracticePhase = status === 404 ? 'not_found' : status === 403 ? 'forbidden' : 'error';
          setResolved({
            loading: false,
            kpId: kpIdParam || null,
            kpName: kp || null,
            nodeId: undefined,
            graphNodeId: graphNodeParam || null,
            hints: [],
          });
          setPractice({
            state: phase,
            mode: 'review',
            questions: [],
            history: [],
            counts: EMPTY_COUNTS,
            warnings: [],
            error: errorText(qErr, '题目读取失败，请稍后重试'),
            errorStatus: status,
            kpName: kp || null,
            kpId: kpIdParam || null,
            subjectId: subjectIdParam || null,
          });
          return;
        }

        const resolvedSubj = detail.subject_id || subjectIdParam || null;
        const resolvedKpId = detail.kp?.knowledge_point_id || detail.question.knowledge_point_id || kpIdParam || null;
        const resolvedKpName = detail.kp?.knowledge_point || detail.question.knowledge_point || kp || null;

        // 可选同步知识地图/图谱节点用于返回档案定位（失败不阻断单题重做）
        let nodeId: string | undefined;
        let graphNodeId: string | null = graphNodeParam || null;
        if (resolvedSubj) {
          const [mapR, graphR] = await Promise.allSettled([
            getKnowledgeMap(resolvedSubj),
            getStudentKnowledgeGraph(resolvedSubj),
          ]);
          if (cancelled || seq !== resolveSeq.current) return;
          const rawMapNodes: any[] = mapR.status === 'fulfilled'
            ? ((mapR.value as any)?.map?.nodes || (mapR.value as any)?.nodes || [])
            : [];
          const overlay: any = graphR.status === 'fulfilled' ? ((graphR.value as any)?.data ?? graphR.value) : null;
          const graphNodes: any[] = overlay?.exists ? (overlay.graph?.nodes || []) : [];
          const sel = selectTrustedNode({
            kpId: resolvedKpId,
            kpName: resolvedKpName,
            graphNodes,
            rawMapNodes,
            graphNodeParam,
            nodeParam,
          });
          nodeId = sel.nodeId;
          graphNodeId = sel.graphNodeId;
        }

        const qItem: PracticeQuestion = {
          ...(detail.question as PracticeQuestion),
          attempt: null,
          latest_attempt: detail.latest_attempt,
          attempt_history: detail.attempt_history,
          attempt_count: detail.attempt_count,
          revealed: detail.revealed,
        };
        setResolved({
          loading: false,
          kpId: resolvedKpId,
          kpName: resolvedKpName,
          nodeId,
          graphNodeId,
          hints: [],
        });
        setPractice({
          state: 'review',
          mode: 'review',
          questions: [qItem],
          history: [],
          counts: { total: 1, answerable: 0, history: detail.attempt_count > 0 ? 1 : 0 },
          warnings: [],
          error: null,
          errorStatus: null,
          kpName: resolvedKpName,
          kpId: resolvedKpId,
          subjectId: resolvedSubj,
          inWrongBook: detail.in_wrong_book,
          questionRevealed: detail.revealed,
        });
        return;
      }

      // ---- 分支 B：按学科 + 知识点解析与题库练习 ----
      const subjectId = subjectIdParam!;
      const [mapR, graphR] = await Promise.allSettled([
        getKnowledgeMap(subjectId),
        getStudentKnowledgeGraph(subjectId),
      ]);
      if (cancelled || seq !== resolveSeq.current) return;
      const rawMapNodes: any[] = mapR.status === 'fulfilled'
        ? ((mapR.value as any)?.map?.nodes || (mapR.value as any)?.nodes || [])
        : [];
      const overlay: any = graphR.status === 'fulfilled' ? ((graphR.value as any)?.data ?? graphR.value) : null;
      const graphNodes: any[] = overlay?.exists ? (overlay.graph?.nodes || []) : [];
      const hints: string[] = [];
      const graphLinks: { kpId: string; name: string; nodeId: string }[] = [];
      graphNodes.forEach((n) => {
        (n?.learning_state?.knowledge_point_links || []).forEach((l: any) => {
          if (l?.knowledge_point_id) graphLinks.push({ kpId: String(l.knowledge_point_id), name: String(l.knowledge_point || ''), nodeId: String(n.id) });
        });
      });

      // ---- kpId 权威；无 kpId 的旧链接仅唯一精确/归一化名称恢复 ----
      let kpIdLocal: string | null = kpIdParam || null;
      let kpNameLocal: string | null = null;
      if (kpIdLocal) {
        const link = graphLinks.find((l) => l.kpId === kpIdLocal);
        if (link?.name) kpNameLocal = link.name;
      } else if (kp) {
        const exact = graphLinks.filter((l) => l.name === kp);
        const norm = normalizeKpName(kp);
        const candidates = exact.length ? exact : graphLinks.filter((l) => normalizeKpName(l.name) === norm);
        const uniq = Array.from(new Map(candidates.map((l) => [l.kpId, l])).values());
        if (uniq.length === 1) {
          kpIdLocal = uniq[0].kpId;
          kpNameLocal = uniq[0].name;
        }
      }
      if (!kpNameLocal && kpIdParam && kp && !kpIdLocal) kpNameLocal = null;
      if (kpIdParam && kp && kpNameLocal && normalizeKpName(kp) !== normalizeKpName(kpNameLocal)) {
        hints.push(`链接中的知识点名称与所选知识点不一致，已按知识点 ID 使用「${kpNameLocal}」。`);
      }

      let qset: PracticeQuestionSet | null = null;
      let qErr: unknown = null;
      if (targetedEligible) {
        try {
          qset = await listPracticeQuestions({
            subjectId,
            kpId: kpIdLocal,
            knowledgePoint: kpIdLocal ? undefined : (kp || undefined),
            view: practiceView,
            limit: 20,
          });
        } catch (e) {
          qErr = e;
        }
        if (cancelled || seq !== resolveSeq.current) return;
      }

      let phase: PracticePhase = targetedEligible ? 'ready' : 'idle';
      let kpIdFinal: string | null = kpIdLocal;
      let kpNameFinal: string | null = kpNameLocal;
      let warnings: string[] = [];
      let errorMsg: string | null = null;
      let errorStatus: number | null = null;
      if (targetedEligible && qErr) {
        phase = 'error';
        errorMsg = errorText(qErr, '题目查询失败，请稍后重试');
        errorStatus = (qErr as { response?: { status?: number } })?.response?.status ?? null;
        // 查询失败时保留本地已能确定的权威知识点（用于返回档案），绝不改用 URL 里的错误名称。
        kpNameFinal = kpNameLocal || (kpIdLocal ? null : (kp || null));
      } else if (qset) {
        warnings = qset.warnings || [];
        if (qset.kp?.knowledge_point_id) {
          kpIdFinal = qset.kp.knowledge_point_id;
          kpNameFinal = qset.kp.knowledge_point || kpNameFinal;
        }
        if (qset.state === 'invalid_kp') {
          phase = 'invalid_kp';
          kpIdFinal = null; kpNameFinal = null;
          hints.push('链接中的知识点 ID 不存在或不属于当前学科，已忽略该定位（不会按名称改取其他知识点）。');
        } else if (qset.state === 'ambiguous_kp') {
          phase = 'ambiguous_kp';
          kpIdFinal = null; kpNameFinal = null;
          hints.push('旧链接缺少知识点 ID，且知识点名称不能唯一匹配，无法确定知识点；已忽略该定位。');
        } else {
          phase = qset.state === 'ready' ? (qset.mode === 'review' ? 'review' : 'ready') : qset.state;
        }
        if (kpIdParam && kp && kpNameFinal && normalizeKpName(kp) !== normalizeKpName(kpNameFinal)
          && !hints.some((h) => h.includes('名称与所选知识点不一致'))) {
          hints.push(`链接中的知识点名称与所选知识点不一致，已按知识点 ID 使用「${kpNameFinal}」。`);
        }
      } else if (targetedEligible) {
        phase = 'empty';
      }

      // ---- node / graphNode 链路校验（invalid_kp / ambiguous_kp 时一律不信任节点的归属）----
      const invalidIdentity = phase === 'invalid_kp' || phase === 'ambiguous_kp';
      let nodeId: string | undefined;
      let graphNodeId: string | null = null;
      if (!invalidIdentity) {
        const sel = selectTrustedNode({
          kpId: kpIdFinal,
          kpName: kpNameFinal,
          graphNodes,
          rawMapNodes,
          graphNodeParam,
          nodeParam,
        });
        nodeId = sel.nodeId;
        graphNodeId = sel.graphNodeId;
        hints.push(...sel.hints);
        if (mapR.status === 'rejected') {
          hints.push('知识地图加载失败，无法校验学习路线节点，本次不自动选择路线节点。');
        }
        if (graphR.status === 'rejected') {
          hints.push('个人图谱加载失败，无法校验链接中的图谱节点。');
        }
      }
      setResolved({
        loading: false,
        kpId: kpIdFinal,
        kpName: kpNameFinal,
        nodeId,
        graphNodeId,
        hints,
      });
      if (targetedEligible) {
        setPractice({
          state: phase,
          mode: practiceView,
          questions: qset ? (qset.questions as PracticeQuestion[]) : [],
          history: qset ? (qset.history_questions as PracticeQuestion[]) : [],
          counts: qset ? qset.counts : EMPTY_COUNTS,
          warnings,
          error: errorMsg,
          errorStatus,
          kpName: kpNameFinal,
          kpId: kpIdFinal,
          subjectId,
        });
      } else {
        setPractice((prev) => (prev.state === 'idle' ? prev : idlePractice()));
      }
    })().catch((err) => {
      if (cancelled || seq !== resolveSeq.current) return;
      setResolved((prev) => ({ ...prev, loading: false }));
      if (practiceActive) {
        setPractice((prev) => ({
          ...prev, state: 'error', error: errorText(err, '加载学习内容失败，请稍后重试'), errorStatus: null,
        }));
      }
    });
    return () => { cancelled = true; };
  }, [
    subjectIdParam, questionIdParam, kpIdParam, kp, nodeParam, graphNodeParam,
    effectiveAction, practiceView, retryNonce, singleQuestionEligible, targetedEligible,
    practiceActive, needsResolve,
  ]);

  const effectiveSubjectId = practice.subjectId || subjectIdParam || undefined;

  // ==================== 非针对性动作：保留原自动 prompt（explain/plan；绝不在单题/题库练习下触发） ====================
  const initialAction = useMemo(() => {
    if (!effectiveAction || practiceActive) return undefined;
    const topic = resolved.kpName || kp || '';
    if (effectiveAction === 'adaptive_quiz') {
      return {
        prompt: topic
          ? `请围绕「${topic}」结合我的个人学情档案与错因倾向，给我出 3 道针对性巩固检测题。`
          : '请结合我的个人学情档案，围绕当前薄弱点给我出 3 道针对性巩固检测题。',
        ability: 'practice',
      };
    }
    if (effectiveAction === 'plan') {
      return {
        prompt: topic
          ? `请结合我的个人学情档案、错因画像与知识图谱先修攻克链，围绕「${topic}」及关联薄弱项制定一份分天可执行的学习规划并保存。`
          : '请先读取我的个人学情档案（薄弱点、FSRS遗忘预警、错因画像与知识图谱推荐攻克链），为我制定一份分天可执行的学习规划并生成任务清单。',
        ability: 'organize',
      };
    }
    if (effectiveAction === 'practice') {
      return {
        prompt: topic ? `请围绕「${topic}」给我出 2 道巩固检测题。` : '请围绕当前知识点给我出 2 道巩固检测题。',
        ability: 'practice',
      };
    }
    if (effectiveAction === 'review') {
      return {
        prompt: topic ? `我到了「${topic}」的遗忘复测节点，请出 2 道检验题帮我复测巩固。` : '请帮我复测当前知识点。',
        ability: 'practice',
      };
    }
    if (effectiveAction === 'prereq') {
      return {
        prompt: topic ? `知识图谱提示我的前置概念「${topic}」存在薄弱，请先用通俗例子帮我补齐「${topic}」，再给 1 道小检查题。` : '请先帮我补齐当前知识点的前置基础。',
        ability: 'explain',
      };
    }
    if (effectiveAction === 'explain') {
      return {
        prompt: topic ? `请结合课程资料和知识图谱关系，系统讲解「${topic}」的核心概念、公式与易错点。` : '请讲解当前知识点的核心概念与易错点。',
        ability: 'explain',
      };
    }
    return undefined;
  }, [effectiveAction, practiceActive, resolved.kpName, kp]);

  // ==================== 返回来源：优先使用合法 from 参数，其次回到学情档案图谱 ====================
  const returnTo = useMemo(() => {
    if (fromParam) return fromParam;
    if (!effectiveSubjectId) return null;
    const qs = new URLSearchParams();
    qs.set('subject', effectiveSubjectId);
    qs.set('days', String(daysParam));
    qs.set('tab', 'graph');
    if (resolved.graphNodeId) qs.set('node', resolved.graphNodeId);
    if (resolved.kpId) qs.set('kp', resolved.kpId);
    return `/me?${qs.toString()}`;
  }, [fromParam, effectiveSubjectId, daysParam, resolved.graphNodeId, resolved.kpId]);

  const returnLabel = useMemo(() => labelForReturnPath(returnTo), [returnTo]);

  const identityInvalid = practice.state === 'invalid_kp' || practice.state === 'ambiguous_kp';
  const displayKpName = identityInvalid
    ? null
    : (practice.kpName || resolved.kpName || (kpIdParam ? null : kp) || null);
  const effectiveKpId = practice.kpId || resolved.kpId || null;

  const canSwitchSameKp = Boolean(
    singleQuestionEligible
    && effectiveSubjectId
    && (effectiveKpId || (displayKpName && displayKpName !== '待确认')),
  );

  const handleSwitchSameKp = useCallback(() => {
    if (!effectiveSubjectId) return;
    const next = new URLSearchParams();
    next.set('subject', effectiveSubjectId);
    next.set('action', 'practice');
    if (effectiveKpId) next.set('kpId', effectiveKpId);
    if (displayKpName && displayKpName !== '待确认') next.set('kp', displayKpName);
    if (fromParam) next.set('from', fromParam);
    setParams(next);
  }, [effectiveSubjectId, effectiveKpId, displayKpName, fromParam, setParams]);

  const targetedView: TargetedPracticeView | null = practiceActive ? {
    state: practice.state,
    action: effectiveAction,
    actionLabel: effectiveAction ? (TARGETED_ACTION_LABEL[effectiveAction] || effectiveAction) : null,
    kpName: displayKpName,
    kpId: effectiveKpId,
    mode: practice.mode,
    questions: practice.questions,
    history: practice.history,
    counts: practice.counts,
    warnings: practice.warnings,
    error: practice.error,
    errorStatus: practice.errorStatus,
    singleQuestion: singleQuestionEligible,
    inWrongBook: practice.inWrongBook,
    questionRevealed: practice.questionRevealed,
    onSwitchSameKp: canSwitchSameKp ? handleSwitchSameKp : undefined,
    generatePrompt: buildGeneratePrompt(effectiveAction, displayKpName || kp || '当前知识点'),
    onRetry: () => setRetryNonce((n) => n + 1),
    onStartReview: () => setPracticeView('review'),
    onBackAnswerable: () => setPracticeView('answerable'),
  } : null;

  // 未做针对性练习（explain/plan/无 action）时，等待节点/知识点校验完成再挂载，确保初始 node 与提示词准确。
  if (resolved.loading && !practiceActive) {
    return <div style={{ display: 'flex', justifyContent: 'center', padding: 48 }}><Spin tip="正在准备学习内容…" /></div>;
  }

  // 保持 workspaceKey 稳定：异步 resolved(nodeId/kpId/graphNodeId) 到达时不卸载重建 TutorWorkspace，
  // 避免重置作答回执与重复拉取会话。
  const workspaceKey = [
    user?.id || '',
    effectiveSubjectId || '',
    (docIds || []).join(','),
    questionIdParam || '',
    artifactParam || '',
  ].join('|');

  return (
    <TutorWorkspace
      key={workspaceKey}
      initialSubjectId={effectiveSubjectId}
      initialDocIds={docIds}
      initialNodeId={resolved.nodeId}
      initialPrompt={initialAction?.prompt}
      initialAbility={initialAction?.ability}
      initialArtifactId={artifactParam || null}
      targetedPractice={targetedView}
      returnTo={returnTo}
      returnLabel={returnLabel}
      initialNotice={resolved.hints.length ? resolved.hints.join(' ') : null}
      role="student"
    />
  );
};

export default StudentLearningPage;
