import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Button, Card, Drawer, Empty, List, Segmented, Space, Spin, Table, Tag, Tooltip,
  Typography, message,
} from 'antd';
import {
  ExperimentOutlined, NodeIndexOutlined, QuestionCircleOutlined, ReloadOutlined,
  SolutionOutlined, UnorderedListOutlined,
} from '@ant-design/icons';
import {
  describeTeacherError,
  getStudentProfile,
  getTeacherStudentGraph,
  type StudentProfileDetail,
  type TeacherPracticeSummary,
} from '../../../api/teacher';
import type { KnowledgeMatchCandidate, RecommendedLearningAction } from '../../../api/student';
import type { GraphNode, KnowledgeGraphAction } from '../../KnowledgeGraph';
import LearningEvidence, { type EvidenceNode } from '../../LearningEvidence';
import { displayStatusMeta, matchStatusLabel } from '../../KnowledgeGraph/learningState';
import { formatTime } from '../common';
import LivePretestModal, { type LivePretestIdentity } from './LivePretestModal';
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
  /** 父级在改判/补测后 +1：刷新档案与图谱，但保留当前节点/KP/视图 */
  refreshToken?: string | number;
  onClose: () => void;
  /** 第三参是稳定知识点 ID；第四参是名称（仅旧行回退/展示，不可当 ID 用） */
  onOpenAttempts: (
    studentId: string,
    studentName: string,
    kpId?: string | null,
    kpName?: string | null,
  ) => void;
  /** 补测保存后通知父级刷新班级学情（档案与图谱由本抽屉自行刷新） */
  onDataChanged?: () => void;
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

const LONG_TERM_TAG: Record<string, string> = {
  weak: 'error',
  forgetting: 'warning',
  developing: 'processing',
  mastered: 'success',
  unassessed: 'default',
};

const DEFAULT_PRACTICE_SCOPE = '累计：全部历史现场补测（与正式成绩分离）';

type ProfileKnowledgePoint = StudentProfileDetail['knowledge_points'][number];

type PrereqLike = {
  concept?: string;
  kp_id?: string | null;
  knowledge_point_id?: string | null;
};

type PendingLocate = {
  graphNodeId: string;
  kpId: string | null;
  kpName: string;
};

type ProfileFailureKind = 'forbidden' | 'not_found' | 'network' | 'server' | 'invalid' | 'mismatch';

interface ProfileFailure {
  kind: ProfileFailureKind;
  status?: number | null;
  message: string;
  detail: string;
}

type ProfileLoadState =
  | { key: string; status: 'loading' }
  | { key: string; status: 'ready' }
  | { key: string; status: 'error' | 'mismatch'; failure: ProfileFailure };

interface ProfileSnapshot {
  key: string;
  classId: string;
  studentId: string;
  assignmentId: string | null;
  days: number;
  name: string;
  data: StudentProfileDetail;
}

/** 身份 key：班级 + 学生 + 作业范围 + 时间范围。任何一项变化都视为新对象，旧详情/旧操作立即失效。 */
function makeProfileKey(classId: string, studentId: string, assignmentId: string | null, days: number): string {
  return JSON.stringify([classId, studentId, assignmentId, days]);
}

function localDateStr(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/** 与后端 _range(days) 同口径：本地日期，含今天在内共 days 天。 */
function expectedDateRange(days: number): { start: string; end: string } {
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  const start = new Date(end.getTime());
  start.setDate(start.getDate() - (Math.max(1, days) - 1));
  return { start: localDateStr(start), end: localDateStr(end) };
}

function describeProfileFailure(e: unknown): ProfileFailure {
  const f = describeTeacherError(e, '加载学生档案失败');
  if (f.status === 403) {
    return {
      kind: 'forbidden', status: 403,
      message: '无权查看该学生档案（403）',
      detail: (f.message || '当前账号无权查看该学生') + '。请确认该学生仍在本班、当前账号是该班授课教师后，点击“重试加载”。加载成功前不会显示旧档案，也不能补测或查看答卷。',
    };
  }
  if (f.status === 404) {
    return {
      kind: 'not_found', status: 404,
      message: '未找到该学生档案（404）',
      detail: (f.message || '学生或班级不存在') + '。请确认学生 / 班级仍然有效后，点击“重试加载”。',
    };
  }
  if (f.status == null) {
    return {
      kind: 'network', status: null,
      message: '网络异常，未能加载该学生档案',
      detail: '请检查网络连接后点击“重试加载”。加载成功前不会显示旧档案，也不能补测、查看答卷或改判。',
    };
  }
  return {
    kind: 'server', status: f.status,
    message: '加载学生档案失败（' + f.status + '）',
    detail: (f.message || '服务暂时不可用') + '。请稍后点击“重试加载”；若持续失败请联系管理员。',
  };
}

/** 校验响应是否就是当前所选 班级/学生/作业/时间范围 的档案；身份不一致必须拒绝展示。 */
function validateProfileSnapshot(
  data: StudentProfileDetail | null | undefined,
  ctx: { classId: string; studentId: string; assignmentId: string | null; days: number },
): { ok: true } | { ok: false; reason: string } {
  if (!data || typeof data !== 'object') return { ok: false, reason: '响应中没有档案数据' };
  const gotStudent = data.student?.user_id || '';
  if (gotStudent !== ctx.studentId) {
    return { ok: false, reason: '响应中的学生不是当前选择的学生（期望 ' + ctx.studentId + '，收到 ' + (gotStudent || '空') + '）' };
  }
  const gotClass = data.class?.id || '';
  if (gotClass !== ctx.classId) {
    return { ok: false, reason: '响应中的班级不是当前选择的班级（期望 ' + ctx.classId + '，收到 ' + (gotClass || '空') + '）' };
  }
  const gotAssignment = data.assignment_id || null;
  if (gotAssignment !== ctx.assignmentId) {
    return { ok: false, reason: '响应中的作业范围不是当前筛选的作业（期望 ' + (ctx.assignmentId || '全部作业') + '，收到 ' + (gotAssignment || '全部作业') + '）' };
  }
  const exp = expectedDateRange(ctx.days);
  if (data.range?.start !== exp.start || data.range?.end !== exp.end) {
    return { ok: false, reason: '响应中的统计时间范围与当前筛选不一致（期望 ' + exp.start + ' ~ ' + exp.end + '，收到 ' + (data.range?.start || '空') + ' ~ ' + (data.range?.end || '空') + '）' };
  }
  return { ok: true };
}

function linksOf(node: EvidenceNode | null | undefined) {
  const links = node?.learning_state?.knowledge_point_links;
  return Array.isArray(links) ? links : [];
}

/** 列表行 → 证据面板的临时节点（不等图谱回调即可展示当前 KP 证据）；KG 回调后再替换为真实节点。 */
function buildEvidenceNodeFromRow(r: ProfileKnowledgePoint): EvidenceNode {
  const ls = r.learning_state;
  const links = ls?.knowledge_point_links?.length
    ? ls.knowledge_point_links
    : (r.knowledge_point_id ? [{
        knowledge_point_id: r.knowledge_point_id,
        knowledge_point: r.knowledge_point,
        mastery_level: ls?.mastery_level ?? null,
        evidence_count: ls?.evidence_count ?? 0,
        correct_count: ls?.correct_count ?? 0,
        wrong_count: ls?.wrong_count ?? 0,
        mistake_count: ls?.mistake_count ?? 0,
        display_status: ls?.display_status || r.display_status || 'unassessed',
        display_status_label: ls?.display_status_label || r.display_status_label || '未评估',
        status_reason: ls?.status_reason || r.status_reason || '',
        match_status: r.match_status || undefined,
        is_unassessed: (ls?.display_status || r.display_status || 'unassessed') === 'unassessed',
      }] : []);
  const baseState = ls
    ? { ...ls, knowledge_point_links: links }
    : {
        display_status: r.display_status || 'unassessed',
        display_status_label: r.display_status_label || '未评估',
        status_reason: r.status_reason || '',
        knowledge_point_links: links,
      };
  return {
    id: r.graph_node_id || undefined,
    label: r.graph_node_label || r.knowledge_point,
    learning_state: baseState,
  } as unknown as EvidenceNode;
}

/**
 * 四分区真实数据个人学情档案抽屉：
 * ① 当前考点表现与失分发现（直达原答卷 / 步骤 diff / 改判 / 在图谱中查看）
 * ② 历次正式作业成绩（诚实标注不同作业范围不直接宣称进退步）
 * ③ 下一步安排
 * ④ 练习记录（现场补测，与正式成绩严格分离）
 *
 * 认知图谱视图：共用 KnowledgeGraph（classId/studentId、hidePopup、onNodeSelect、refreshToken）
 * + 共用 LearningEvidence 证据面板。列表行「在图谱中查看」只传该行 graph_node_id；
 * 缺失时不跳错误节点，改为明确提示 + 候选。
 */
const StudentProfileDrawer: React.FC<StudentProfileDrawerProps> = ({
  open, classId, studentId, studentName, days = 30, assignmentId, refreshToken, onClose,
  onOpenAttempts, onDataChanged,
}) => {
  const [snapshot, setSnapshot] = useState<ProfileSnapshot | null>(null);
  const [loadState, setLoadState] = useState<ProfileLoadState | null>(null);
  const [pretestOpen, setPretestOpen] = useState(false);
  const [pretestTarget, setPretestTarget] = useState<{
    identityKey: string; kpId: string | null; kpName: string | null; questionId: string | null;
  } | null>(null);
  const [viewMode, setViewMode] = useState<'list' | 'graph'>('list');

  // ===== 图谱视图状态：同一 key 内刷新（保存补测/改判）保留；key 变化立即清空 =====
  const [focusedGraphNodeId, setFocusedGraphNodeId] = useState<string | null>(null);
  const [graphRefreshToken, setGraphRefreshToken] = useState(0);
  const [selectedNode, setSelectedNode] = useState<EvidenceNode | null>(null);
  const [selectedKpId, setSelectedKpId] = useState<string | null>(null);
  const [selectedKpName, setSelectedKpName] = useState<string | null>(null);
  const [focusNotice, setFocusNotice] = useState<{
    kpName: string;
    kpId: string | null;
    reason: string;
    candidates: KnowledgeMatchCandidate[];
  } | null>(null);
  // 教师节点详情补测汇总（graph.practice_summary_by_kp）；null = 未加载（绝不显示 0）
  const [practiceSummaryByKp, setPracticeSummaryByKp] = useState<Record<string, TeacherPracticeSummary> | null>(null);
  const [practiceScopeNote, setPracticeScopeNote] = useState<string>(DEFAULT_PRACTICE_SCOPE);

  const pendingLocateRef = useRef<PendingLocate | null>(null);
  const focusedRef = useRef<string | null>(null);
  const graphNodesRef = useRef<Record<string, EvidenceNode>>({});
  const refreshSeenRef = useRef<string | number | undefined>(refreshToken);
  const loadSeqRef = useRef(0);

  const normalizedAssignmentId = (assignmentId || '').trim() || null;
  const currentKey = makeProfileKey(classId, studentId, normalizedAssignmentId, days);
  const currentKeyRef = useRef(currentKey);
  currentKeyRef.current = currentKey;
  const studentNameRef = useRef(studentName);
  studentNameRef.current = studentName;

  // 只有 key 与当前完全一致、状态为 ready 且通过身份校验的 snapshot 才允许进入 UI/操作。
  const stateForKey = open && loadState && loadState.key === currentKey ? loadState : null;
  const readySnapshot = open && stateForKey?.status === 'ready' && snapshot && snapshot.key === currentKey
    ? snapshot
    : null;
  const failure = open && stateForKey && (stateForKey.status === 'error' || stateForKey.status === 'mismatch')
    ? stateForKey.failure
    : null;
  const loading = Boolean(open && !readySnapshot && !failure);
  const profile = readySnapshot?.data || null;
  const targetName = readySnapshot?.name || studentName || studentId;
  const readyIdentity: LivePretestIdentity | null = readySnapshot ? {
    key: readySnapshot.key,
    classId: readySnapshot.classId,
    studentId: readySnapshot.studentId,
    studentName: readySnapshot.name,
    assignmentId: readySnapshot.assignmentId,
    days: readySnapshot.days,
  } : null;
  const readyIdentityRef = useRef<LivePretestIdentity | null>(readyIdentity);
  readyIdentityRef.current = readyIdentity;

  const setFocusedNode = useCallback((id: string | null) => {
    focusedRef.current = id;
    setFocusedGraphNodeId(id);
  }, []);

  const load = useCallback(async () => {
    const key = currentKeyRef.current;
    const seq = ++loadSeqRef.current;
    setSnapshot(null);
    if (!classId || !studentId) {
      setLoadState({
        key, status: 'error',
        failure: { kind: 'invalid', message: '缺少班级或学生信息，无法加载学情档案', detail: '请关闭档案抽屉，确认班级和学生后重新打开。' },
      });
      return;
    }
    setLoadState({ key, status: 'loading' });
    try {
      const res = await getStudentProfile(classId, studentId, days, normalizedAssignmentId || undefined);
      if (seq !== loadSeqRef.current || currentKeyRef.current !== key) return;
      const data = res?.data || null;
      const check = validateProfileSnapshot(data, {
        classId, studentId, assignmentId: normalizedAssignmentId, days,
      });
      if (!check.ok) {
        setSnapshot(null);
        setLoadState({
          key, status: 'mismatch',
          failure: {
            kind: 'mismatch',
            message: '返回的档案与当前选择的学生不一致，已拒绝展示',
            detail: check.reason + '。为避免把记录写到错的学生，已禁用补测、答卷与改判；请点击“重试加载”，若持续不一致请刷新页面或联系管理员。',
          },
        });
        return;
      }
      const verified = data as StudentProfileDetail;
      setSnapshot({
        key, classId, studentId,
        assignmentId: normalizedAssignmentId,
        days,
        name: verified.student?.display_name || studentNameRef.current || studentId,
        data: verified,
      });
      setLoadState({ key, status: 'ready' });
    } catch (e) {
      if (seq !== loadSeqRef.current || currentKeyRef.current !== key) return;
      setSnapshot(null);
      setLoadState({ key, status: 'error', failure: describeProfileFailure(e) });
    }
  }, [classId, studentId, days, normalizedAssignmentId]);

  // key（班级+学生+作业+时间范围）或开关变化：同步失效旧快照/旧焦点/子弹窗，再按当前 key 重新加载。
  useEffect(() => {
    loadSeqRef.current += 1;
    setPretestOpen(false);
    setPretestTarget(null);
    setFocusedNode(null);
    setSelectedNode(null);
    setSelectedKpId(null);
    setSelectedKpName(null);
    setFocusNotice(null);
    setPracticeSummaryByKp(null);
    setPracticeScopeNote(DEFAULT_PRACTICE_SCOPE);
    pendingLocateRef.current = null;
    graphNodesRef.current = {};
    setViewMode('list');
    setSnapshot(null);
    setLoadState(null);
    if (!open) return;
    void load();
  }, [open, currentKey, load, setFocusedNode]);

  // 父级在改判/补测后 +1：刷新档案 + 图谱（同一 key 内保留当前节点/KP/视图）
  useEffect(() => {
    if (refreshSeenRef.current === refreshToken) return;
    refreshSeenRef.current = refreshToken;
    if (!open || !classId || !studentId) return;
    setGraphRefreshToken((v) => v + 1);
    void load();
  }, [refreshToken, open, classId, studentId, load]);

  const applyOverlayNode = useCallback((node: EvidenceNode) => {
    setSelectedNode(node);
    const pending = pendingLocateRef.current;
    if (pending && pending.graphNodeId === node.id) {
      pendingLocateRef.current = null;
      const links = linksOf(node);
      if (pending.kpId) {
        const link = links.find((l) => l.knowledge_point_id === pending.kpId);
        setSelectedKpId(pending.kpId);
        setSelectedKpName(pending.kpName || link?.knowledge_point || null);
      } else {
        const byName = links.find((l) => (l.knowledge_point || '').trim() === pending.kpName.trim());
        const chosen = byName || links[0];
        setSelectedKpId(chosen?.knowledge_point_id || null);
        setSelectedKpName(chosen?.knowledge_point || pending.kpName || null);
      }
    }
  }, []);

  // 图谱视图：仅当当前档案已就绪（key 一致且校验通过）时才读取 graph.practice_summary_by_kp / practice_scope
  useEffect(() => {
    if (!open || !readySnapshot || viewMode !== 'graph' || !readySnapshot.classId || !readySnapshot.studentId) return;
    let cancelled = false;
    setPracticeSummaryByKp(null);
    setPracticeScopeNote(DEFAULT_PRACTICE_SCOPE);
    (async () => {
      try {
        const res = await getTeacherStudentGraph(readySnapshot.classId, readySnapshot.studentId);
        if (cancelled) return;
        const overlay = res?.data;
        const map: Record<string, EvidenceNode> = {};
        for (const n of (overlay?.graph?.nodes || []) as EvidenceNode[]) {
          if (n && typeof n.id === 'string' && n.id) map[n.id] = n;
        }
        graphNodesRef.current = map;
        // 旧后端可能没有新字段：缺失保持 null = 未加载，不能显示 0
        setPracticeSummaryByKp(overlay?.practice_summary_by_kp ?? null);
        const note = overlay?.practice_scope?.note;
        setPracticeScopeNote(note ? (note.includes('累计') ? note : '累计：' + note) : DEFAULT_PRACTICE_SCOPE);
        const fid = focusedRef.current;
        if (fid && map[fid]) applyOverlayNode(map[fid]);
      } catch {
        if (cancelled) return;
        graphNodesRef.current = {};
        setPracticeSummaryByKp(null);
        setPracticeScopeNote(DEFAULT_PRACTICE_SCOPE);
      }
    })();
    return () => { cancelled = true; };
  }, [open, readySnapshot, viewMode, graphRefreshToken, applyOverlayNode]);


  const openPretest = useCallback((kpId?: string | null, kpName?: string | null) => {
    const id = readyIdentityRef.current;
    if (!id) {
      message.warning('当前学生档案尚未加载完成或未通过身份校验，暂不能发起现场补测。');
      return;
    }
    setPretestTarget({ identityKey: id.key, kpId: kpId || null, kpName: kpName || null, questionId: null });
    setPretestOpen(true);
  }, []);

  // 所有答卷/改判入口都从“已通过校验的当前快照”取 studentId/name；绝不用 props 与旧 profile 拼。
  const openAttemptsFor = useCallback((kpId?: string | null, kpName?: string | null) => {
    const id = readyIdentityRef.current;
    if (!id) {
      message.warning('当前学生档案尚未加载完成或未通过身份校验，暂不能查看答卷或改判。');
      return;
    }
    onOpenAttempts(id.studentId, id.studentName, kpId ?? null, kpName ?? null);
  }, [onOpenAttempts]);

  // 提交前/成功后向父级再次确认：当前就绪快照仍是这个 key（同一学生/班级/作业/时间范围）。
  const validateReadyIdentity = useCallback((identityKey: string) => {
    const cur = readyIdentityRef.current;
    return Boolean(cur && cur.key === identityKey && currentKeyRef.current === identityKey);
  }, []);

  // 列表行「在图谱中查看」：只使用该行的 graph_node_id；缺失时绝不跳到别的节点。
  const handleLocateGraph = useCallback((r: ProfileKnowledgePoint) => {
    const kpId = (r.knowledge_point_id || '').trim() || null;
    const kpName = (r.knowledge_point || '').trim();
    const graphNodeId = (r.graph_node_id || '').trim() || null;
    setViewMode('graph');
    setFocusNotice(null);
    setSelectedKpId(kpId);
    setSelectedKpName(kpName);
    if (graphNodeId) {
      pendingLocateRef.current = { graphNodeId, kpId, kpName };
      setFocusedNode(graphNodeId);
      setSelectedNode(graphNodesRef.current[graphNodeId] || buildEvidenceNodeFromRow(r));
      return;
    }
    pendingLocateRef.current = null;
    setFocusedNode(null);
    setSelectedNode(buildEvidenceNodeFromRow(r));
    const candidates = r.graph_match_candidates || [];
    const statusLabel = r.match_status ? matchStatusLabel(r.match_status) : '未提供映射状态';
    setFocusNotice({
      kpName,
      kpId,
      reason: r.match_status === 'ambiguous'
        ? '图谱匹配存在多个候选（' + statusLabel + '），未自动定位任何节点'
        : r.match_status === 'unmatched'
          ? '未匹配到图谱节点（' + statusLabel + '）'
          : '缺少可用的唯一图谱节点映射（' + statusLabel + '）',
      candidates,
    });
  }, [setFocusedNode]);

  const handleNodeSelect = useCallback((node: GraphNode | null) => {
    if (!node) return; // 刷新重载/清空搜索：保留当前节点与 KP 上下文
    const graphNode = node as unknown as EvidenceNode;
    const pending = pendingLocateRef.current;
    const sameNode = Boolean(node.id) && node.id === focusedRef.current;
    if (pending && pending.graphNodeId === node.id) {
      pendingLocateRef.current = null;
      setFocusedNode(node.id || null);
      setSelectedNode(graphNode);
      const links = linksOf(graphNode);
      if (pending.kpId) {
        setSelectedKpId(pending.kpId);
        setSelectedKpName(pending.kpName || links.find((l) => l.knowledge_point_id === pending.kpId)?.knowledge_point || null);
        return;
      }
      const byName = links.find((l) => (l.knowledge_point || '').trim() === pending.kpName.trim());
      const chosen = byName || links[0];
      setSelectedKpId(chosen?.knowledge_point_id || null);
      setSelectedKpName(chosen?.knowledge_point || pending.kpName || null);
      return;
    }
    setFocusedNode(node.id || null);
    setSelectedNode(graphNode);
    const links = linksOf(graphNode);
    if (sameNode) {
      // 同一节点的重复回调（外部定位/刷新重载）：保留当前 KP，包含列表行带入的 KP
      const link = links.find((l) => l.knowledge_point_id === selectedKpId);
      if (link) setSelectedKpName(link.knowledge_point);
      return;
    }
    if (selectedKpId && links.some((l) => l.knowledge_point_id === selectedKpId)) {
      setSelectedKpName(links.find((l) => l.knowledge_point_id === selectedKpId)?.knowledge_point || selectedKpName);
      return;
    }
    const first = links[0];
    setSelectedKpId(first?.knowledge_point_id || null);
    setSelectedKpName(first?.knowledge_point || null);
  }, [selectedKpId, selectedKpName, setFocusedNode]);

  const handleSelectKp = useCallback((kpId: string, kpName?: string) => {
    const cleanId = (kpId || '').trim() || null;
    setSelectedKpId(cleanId);
    const link = linksOf(selectedNode).find((l) => l.knowledge_point_id === cleanId);
    setSelectedKpName(kpName || link?.knowledge_point || null);
  }, [selectedNode]);

  const resolveKpName = useCallback((kpId: string, fallback?: string | null): string => {
    const link = linksOf(selectedNode).find((l) => l.knowledge_point_id === kpId);
    if (link?.knowledge_point) return link.knowledge_point;
    if (kpId === selectedKpId && selectedKpName) return selectedKpName;
    const row = profile?.knowledge_points.find((k) => k.knowledge_point_id === kpId);
    return row?.knowledge_point || fallback || kpId;
  }, [selectedNode, selectedKpId, selectedKpName, profile]);

  // 先修 kpId 只取“先修自己的”：后端 diagnosis item 的 kp_id/knowledge_point_id，
  // 或选中节点 links 里同名知识点的 ID；绝不回退成当前目标 KP。
  const resolvePrereqKp = useCallback((actionKpId?: string | null, actionName?: string | null) => {
    const name = (actionName || '').trim();
    const diag = selectedNode?.learning_state?.prerequisite_diagnosis;
    const entries: PrereqLike[] = [
      ...((diag?.weak_prerequisites || []) as PrereqLike[]),
      ...((diag?.unassessed_prerequisites || []) as PrereqLike[]),
      ...((diag?.solid_prerequisites || []) as PrereqLike[]),
    ];
    const hit = name ? entries.find((e) => (e.concept || '').trim() === name) : undefined;
    const entryId = ((hit?.kp_id || hit?.knowledge_point_id || '').trim()) || null;
    const linkHit = linksOf(selectedNode).find((l) => name && (l.knowledge_point || '').trim() === name);
    let kpId: string | null = entryId || ((actionKpId || '').trim() || null) || linkHit?.knowledge_point_id || null;
    // 防御：只有“当前 KP”的 ID、没有先修自己的诊断/链接证据时，不把它当先修去补测
    if (!entryId && !linkHit && kpId && kpId === selectedKpId) kpId = null;
    return { kpId, kpName: name || (hit?.concept || '').trim() || null };
  }, [selectedNode, selectedKpId]);

  // 共用 LearningEvidence 的 recommended_action 分派（teacher 模式已隐藏 plan/explain）
  const handleEvidenceAction = useCallback((action: RecommendedLearningAction) => {
    const type = String(action.type || '');
    const actionKpId = (action.knowledge_point_id || '').trim() || null;
    const actionName = (action.concept || action.label || '').trim() || null;
    if (type === 'prereq') {
      const pre = resolvePrereqKp(actionKpId, actionName);
      if (!pre.kpId) {
        message.warning('先修知识点「' + (actionName || '未命名') + '」缺少稳定知识点 ID，未发起补测（不会误用当前知识点）。');
        return;
      }
      openPretest(pre.kpId, pre.kpName || actionName);
      return;
    }
    if (type === 'practice' || type === 'adaptive_quiz' || type === 'review') {
      const kpId = actionKpId || selectedKpId;
      if (!kpId) {
        message.warning('请先在右侧“当前状态/判断依据”中选择具体知识点，再发起现场补测。');
        return;
      }
      openPretest(kpId, resolveKpName(kpId, actionName));
      return;
    }
    // explain / plan 是学生端专属动作（教师图谱已隐藏）；未知类型明确提示，不一律落答卷
    if (type && type !== 'explain' && type !== 'plan') {
      message.info('该建议为学生学习端专属动作，教师端未开放。');
    }
  }, [resolvePrereqKp, resolveKpName, selectedKpId, openPretest]);

  // 兜底处理 KnowledgeGraph.onAction（hidePopup 时由 LearningEvidence 负责操作）：
  // 按类型明确分派，不把未知类型一律当“看答卷”。
  const handleGraphAction = useCallback((action: KnowledgeGraphAction) => {
    const type = String(action.type || '');
    const raw = action as KnowledgeGraphAction & { kpName?: string | null };
    const actionKpId = (raw.kpId || '').trim() || null;
    const actionName = (raw.kpName || raw.label || '').trim() || null;
    if (type === 'prereq') {
      const pre = resolvePrereqKp(actionKpId, actionName);
      if (!pre.kpId) {
        message.warning('先修知识点「' + (actionName || '未命名') + '」缺少稳定知识点 ID，未发起补测（不会误用目标节点的 KP）。');
        return;
      }
      openPretest(pre.kpId, pre.kpName || actionName);
      return;
    }
    if (type === 'practice' || type === 'adaptive_quiz' || type === 'review') {
      const kpId = actionKpId || selectedKpId || linksOf(selectedNode)[0]?.knowledge_point_id || null;
      if (!kpId) {
        message.warning('当前节点没有可用的稳定知识点 ID；请先在右侧证据面板选择具体知识点。');
        return;
      }
      openPretest(kpId, resolveKpName(kpId, actionName));
      return;
    }
    if (type === 'mistakes') {
      // 明确处理：只有拿到稳定 KP ID 才按知识点筛选原答卷；否则提示，不按名称子串/题干乱查
      const kpId = actionKpId || selectedKpId || linksOf(selectedNode)[0]?.knowledge_point_id || null;
      if (!kpId) {
        message.info('当前节点没有可用的稳定知识点 ID，无法按知识点查看原答卷；可使用“查看全部答卷/改判”。');
        return;
      }
      openAttemptsFor(kpId, resolveKpName(kpId, actionName));
      return;
    }
    if (type === 'plan' || type === 'explain') {
      message.info('该操作是学生端专属功能，教师端不提供（请在右侧使用现场补测 / 查看原答卷）。');
      return;
    }
    // 未知类型：明确提示并禁用，不静默落到答卷
    message.info('该操作在当前教师档案视图中未开放。');
  }, [openAttemptsFor, selectedNode, selectedKpId, resolvePrereqKp, resolveKpName, openPretest]);

  const handlePretestSaved = useCallback((identityKey: string) => {
    // 提交成功后再次确认仍是当前对象；若已切走，不刷新当前新对象（旧对象记录已由响应校验确认归属）。
    if (currentKeyRef.current !== identityKey || readyIdentityRef.current?.key !== identityKey) return;
    // 保存补测后保留当前节点/KP/视图：刷新 profile + graph(refreshToken)，并通知父级刷新学情
    setGraphRefreshToken((v) => v + 1);
    void load();
    onDataChanged?.();
  }, [load, onDataChanged]);

  const refreshAll = useCallback(() => {
    setGraphRefreshToken((v) => v + 1);
    void load();
  }, [load]);

  const handleEvidenceOpenAttempts = useCallback((kpId: string, kpName: string) => {
    openAttemptsFor(kpId, resolveKpName(kpId, kpName === '所选知识点' ? null : kpName));
  }, [openAttemptsFor, resolveKpName]);

  const handleEvidencePretest = useCallback((kpId: string, kpName: string) => {
    // 证据面板在极少数未拿到名称时会传占位「所选知识点」：回退到节点 links / 档案行 / kpId 的真实名称
    openPretest(kpId, resolveKpName(kpId, kpName === '所选知识点' ? null : kpName));
  }, [openPretest, resolveKpName]);

  const handleLocateCandidate = useCallback((candidate: KnowledgeMatchCandidate) => {
    const graphNodeId = (candidate.graph_node_id || '').trim() || null;
    if (!graphNodeId || !focusNotice) return;
    pendingLocateRef.current = { graphNodeId, kpId: focusNotice.kpId, kpName: focusNotice.kpName };
    setFocusNotice(null);
    setFocusedNode(graphNodeId);
    const fromOverlay = graphNodesRef.current[graphNodeId];
    if (fromOverlay) setSelectedNode(fromOverlay);
  }, [focusNotice, setFocusedNode]);

  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        width={viewMode === 'graph' ? 'min(1400px, 96vw)' : 'min(1080px, 96vw)'}
        title={
          <Space size={8}>
            <SolutionOutlined />
            <span data-testid="profile-drawer-title">个人学情档案 · {targetName}</span>
            {readySnapshot?.data.class?.name && <Tag color="blue">{readySnapshot.data.class.name}</Tag>}
          </Space>
        }
        extra={
          <Space size={8}>
            <Button
              size="small"
              icon={<ExperimentOutlined />}
              data-testid="profile-open-pretest"
              disabled={!readyIdentity}
              onClick={() => openPretest(null, null)}
            >
              发起现场补测
            </Button>
            <Button
              size="small"
              data-testid="profile-open-attempts"
              disabled={!readyIdentity}
              onClick={() => openAttemptsFor()}
            >
              查看全部答卷/改判
            </Button>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              data-testid="profile-refresh"
              onClick={refreshAll}
              loading={loading}
              disabled={loading}
            >
              刷新
            </Button>
          </Space>
        }
      >
        {!open ? null : readySnapshot && profile ? (
          <div
            data-testid="student-profile-drawer"
            data-student-id={readySnapshot.studentId}
            data-profile-key={readySnapshot.key}
          >
            {/* 学生身份/统计范围在内容容器内也可见（antd 的 title 在 Header 里，不在本 data-testid 容器内） */}
            <div
              data-testid="profile-student-header"
              style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}
            >
              <Text strong data-testid="profile-student-name">学生：{readySnapshot.name}</Text>
              {profile.course?.title && (
                <Text type="secondary" style={{ fontSize: 12 }}>{profile.course.title}</Text>
              )}
              {profile.range?.start && profile.range?.end && (
                <Text type="secondary" style={{ fontSize: 12 }}>
                  统计范围：{profile.range.start} ~ {profile.range.end}
                </Text>
              )}
            </div>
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
                      {profile.summary.score_rate == null ? '—' : (profile.summary.score_rate * 100).toFixed(1) + '%'}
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
                  <strong data-testid="profile-practice-count" data-count={profile.summary.practice_count} style={{ fontSize: 19, fontVariantNumeric: 'tabular-nums', color: 'var(--color-primary)' }}>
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
            <Text type="secondary" style={{ fontSize: 11.5, display: 'block', marginBottom: 10 }}>
              统计口径：知识点得分与五状态只统计本次作业或所选时间范围的正式成绩；长期掌握看全部历史有效作答，两者口径不同，不能直接互相替代。
            </Text>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
              <Segmented
                value={viewMode}
                onChange={(v) => setViewMode(v as 'list' | 'graph')}
                options={[
                  { value: 'list', label: <Space size={6}><UnorderedListOutlined /><span data-testid="profile-tab-list">四分区档案</span></Space> },
                  { value: 'graph', label: <Space size={6}><NodeIndexOutlined /><span data-testid="profile-tab-graph">认知图谱视图</span></Space> },
                ]}
              />
              <Text type="secondary" style={{ fontSize: 12 }}>
                {viewMode === 'graph'
                  ? '单生视角叠加真实掌握度、BKT/FSRS 与前置溯因；点击节点/知识点，右侧查看当前状态、判断依据、可能先修与下一步'
                  : '点击知识点「看原答卷」将按知识点筛选答卷与步骤 diff；「在图谱中查看」只在有唯一图谱节点时定位'}
              </Text>
            </div>

            {viewMode === 'graph' ? (
              <div
                className="tf-profile-section"
                data-testid="student-profile-graph"
                data-focused-node-id={focusedGraphNodeId || ''}
                data-selected-kp-id={selectedKpId || ''}
              >
                {focusNotice && (
                  <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 10 }}
                    message={'未自动定位「' + focusNotice.kpName + '」：' + focusNotice.reason}
                    description={(
                      <div>
                        <div style={{ marginBottom: 6, fontSize: 12 }}>
                          不会跳到近似或错误的节点。{focusNotice.candidates.length > 0
                            ? '请从以下后端返回的候选中手动选择，或直接在图谱中点击目标节点：'
                            : '后端未返回候选；请直接在图谱中点击目标节点，或回到四分区档案查看。'}
                        </div>
                        <Space wrap size={6}>
                          {focusNotice.candidates.map((c, i) => {
                            const cid = (c.graph_node_id || '').trim();
                            const label = c.graph_node_label || c.label || cid || ('候选 ' + (i + 1));
                            return (
                              <Button
                                key={cid || ('candidate-' + i)}
                                size="small"
                                disabled={!cid}
                                onClick={() => handleLocateCandidate(c)}
                              >
                                定位：{label}{cid ? '' : '（无图谱节点 ID）'}
                              </Button>
                            );
                          })}
                          {focusNotice.candidates.length > 0 && (
                            <Button size="small" onClick={() => setFocusNotice(null)}>关闭提示</Button>
                          )}
                        </Space>
                      </div>
                    )}
                  />
                )}
                {profile.course?.subject_id ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' }}>
                    <div style={{ flex: '1 1 560px', minWidth: 0 }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginBottom: 8 }}>
                        <Tag color="blue" data-testid="profile-selected-kp">
                          当前知识点：{selectedKpName || selectedKpId || '未选择（请点击图谱节点或右侧知识点）'}
                        </Tag>
                        {selectedKpId && (
                          <Text type="secondary" style={{ fontSize: 11.5 }}>ID：{selectedKpId}</Text>
                        )}
                        {focusedGraphNodeId && (
                          <Tag data-testid="profile-focused-node" data-node-id={focusedGraphNodeId} data-node-label={selectedNode?.label || ''}>
                            已定位图谱节点{selectedNode?.label ? '：' + selectedNode.label : ''}
                          </Tag>
                        )}
                      </div>
                      <React.Suspense fallback={<Card size="small"><Spin tip="正在加载学生认知图谱…" /></Card>}>
                        <KnowledgeGraph
                          subjectId={profile.course.subject_id}
                          mode="student"
                          classId={readySnapshot.classId}
                          studentId={readySnapshot.studentId}
                          compact
                          hidePopup
                          focusedGraphNodeId={focusedGraphNodeId}
                          refreshToken={graphRefreshToken}
                          onNodeSelect={handleNodeSelect}
                          onAction={handleGraphAction}
                        />
                      </React.Suspense>
                    </div>
                    <div
                      style={{ flex: '1 1 360px', minWidth: 0, maxWidth: 560 }}
                      data-testid="student-profile-evidence"
                    >
                      <LearningEvidence
                        mode="teacher"
                        subjectId={profile.course.subject_id}
                        classId={readySnapshot.classId}
                        studentId={readySnapshot.studentId}
                        node={selectedNode}
                        selectedKpId={selectedKpId}
                        onSelectKp={handleSelectKp}
                        onOpenAttempts={handleEvidenceOpenAttempts}
                        onPretest={handleEvidencePretest}
                        onAction={handleEvidenceAction}
                        onRefresh={refreshAll}
                        refreshToken={graphRefreshToken}
                        practiceSummaryByKp={practiceSummaryByKp}
                        practiceScopeNote={practiceScopeNote}
                      />
                    </div>
                  </div>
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
                  scroll={{ x: 940 }}
                  dataSource={profile.knowledge_points}
                  columns={[
                    {
                      title: '知识点',
                      dataIndex: 'knowledge_point',
                      render: (name: string, r) => (
                        <Space size={4} wrap>
                          <span data-testid={'profile-kp-name-' + (r.knowledge_point_id || r.knowledge_point)}>{name}</span>
                          {!r.graph_node_id && r.match_status && r.match_status !== 'exact' && (
                            <Tooltip title={'图谱映射：' + matchStatusLabel(r.match_status)}>
                              <Tag color={r.match_status === 'ambiguous' ? 'warning' : 'default'} style={{ marginInlineEnd: 0 }}>
                                {matchStatusLabel(r.match_status)}
                              </Tag>
                            </Tooltip>
                          )}
                        </Space>
                      ),
                    },
                    {
                      title: '得分 / 满分',
                      width: 110,
                      render: (_: unknown, r) => (r.full_score > 0 ? r.earned_score + ' / ' + r.full_score : '—'),
                    },
                    {
                      title: '得分率',
                      width: 85,
                      render: (_: unknown, r) => (r.score_rate == null ? '—' : (r.score_rate * 100).toFixed(1) + '%'),
                    },
                    {
                      title: '状态',
                      width: 95,
                      render: (_: unknown, r) => <Tag color={STATUS_TAG[r.status] || 'default'}>{r.status}</Tag>,
                    },
                    {
                      title: '长期掌握（全历史）',
                      width: 140,
                      render: (_: unknown, r) => {
                        const status = r.display_status || r.learning_state?.display_status || '';
                        if (!status) return <Text type="secondary">—</Text>;
                        const meta = displayStatusMeta(status);
                        const label = r.display_status_label || r.learning_state?.display_status_label || meta.label;
                        const reason = r.status_reason || r.learning_state?.status_reason || '';
                        return (
                          <Tooltip title={reason || '全历史长期掌握口径（与本次正式成绩不同）'}>
                            <Tag color={LONG_TERM_TAG[meta.key] || 'default'} style={{ marginInlineEnd: 0 }}>{label}</Tag>
                          </Tooltip>
                        );
                      },
                    },
                    {
                      title: '操作',
                      width: 270,
                      render: (_: unknown, r) => (
                        <Space size={0} wrap>
                          <Button
                            size="small"
                            type="link"
                            style={{ paddingInline: 4 }}
                            data-testid={'profile-kp-attempts-' + (r.knowledge_point_id || r.knowledge_point)}
                            data-kp-id={r.knowledge_point_id || ''}
                            onClick={() => openAttemptsFor(r.knowledge_point_id || null, r.knowledge_point)}
                          >
                            看原答卷
                          </Button>
                          <Button
                            size="small"
                            type="link"
                            style={{ paddingInline: 4 }}
                            data-testid={'profile-kp-pretest-' + (r.knowledge_point_id || r.knowledge_point)}
                            data-kp-id={r.knowledge_point_id || ''}
                            onClick={() => openPretest(r.knowledge_point_id || null, r.knowledge_point)}
                          >
                            现场补测
                          </Button>
                          <Tooltip
                            title={r.graph_node_id
                              ? '切换到认知图谱视图并定位到该行的图谱节点'
                              : '未唯一匹配图谱节点：会明确提示并给出候选，不会跳到错误节点'}
                          >
                            <Button
                              size="small"
                              type="link"
                              icon={<NodeIndexOutlined />}
                              style={{ paddingInline: 4 }}
                              data-testid={'profile-kp-locate-' + (r.knowledge_point_id || r.knowledge_point)}
                              data-kp-id={r.knowledge_point_id || ''}
                              data-graph-node-id={r.graph_node_id || ''}
                              onClick={() => handleLocateGraph(r)}
                            >
                             在图谱中查看
                            </Button>
                          </Tooltip>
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
                          : (r.student_rate * 100).toFixed(1) + '% (' + r.student_score + '/' + r.student_full + ')'
                      ),
                    },
                    {
                      title: '班级得分率',
                      width: 100,
                      render: (_: unknown, r) => (r.class_rate == null ? '—' : (r.class_rate * 100).toFixed(1) + '%'),
                    },
                    {
                      title: '未作答 / 待评',
                      width: 110,
                      render: (_: unknown, r) => r.unanswered_count + ' / ' + r.pending_count,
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
        ) : failure ? (
          <div
            data-testid={failure.kind === 'mismatch' ? 'profile-identity-mismatch' : 'profile-error'}
            data-student-id={studentId}
            data-error-kind={failure.kind}
            data-http-status={failure.status ?? ''}
          >
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
              <Text strong data-testid="profile-student-name">学生：{targetName}</Text>
              {failure.kind === 'forbidden' && <Tag color="red">403 无权限</Tag>}
              {failure.kind === 'mismatch' && <Tag color="orange">身份不匹配</Tag>}
              {failure.kind === 'network' && <Tag color="orange">网络异常</Tag>}
            </div>
            <Alert
              type={failure.kind === 'mismatch' ? 'warning' : 'error'}
              showIcon
              message={failure.message}
              description={failure.detail}
            />
            <Space style={{ marginTop: 12 }} wrap>
              <Button type="primary" data-testid="profile-retry" onClick={refreshAll}>重试加载</Button>
              <Button onClick={onClose}>关闭</Button>
            </Space>
          </div>
        ) : (
          <div
            data-testid="profile-loading"
            data-student-id={studentId}
            data-profile-key={currentKey}
            style={{ padding: '24px 8px' }}
          >
            <div style={{ marginBottom: 10 }}>
              <Text strong data-testid="profile-student-name">学生：{targetName}</Text>
            </div>
            <Space size={10} align="center">
              <Spin size="small" />
              <Text type="secondary">正在加载 {targetName} 的学情档案…</Text>
            </Space>
            <Text type="secondary" style={{ display: 'block', marginTop: 8, fontSize: 12 }}>
              加载完成前不会显示上一位学生的档案，也不能发起补测、查看答卷或改判。
            </Text>
          </div>
        )}
      </Drawer>

      <LivePretestModal
        open={pretestOpen && !!readyIdentity && !!pretestTarget && pretestTarget.identityKey === readyIdentity.key}
        identity={readyIdentity}
        target={pretestTarget}
        validateIdentity={validateReadyIdentity}
        onClose={() => { setPretestOpen(false); setPretestTarget(null); }}
        onSaved={handlePretestSaved}
      />
    </>
  );
};

export default StudentProfileDrawer;
