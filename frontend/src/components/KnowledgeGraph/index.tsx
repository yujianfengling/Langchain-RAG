import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import * as echarts from 'echarts';
import {
  Alert, Button, Card, Empty, Popconfirm, Segmented, Select, Spin, Tag, Tooltip, Space, Typography, message,
} from 'antd';
import {
  AimOutlined, ApiOutlined, BookOutlined, CompressOutlined, ExpandOutlined, FileAddOutlined,
  FormOutlined, NodeExpandOutlined, PlayCircleOutlined, ReloadOutlined, SearchOutlined,
  ThunderboltOutlined, ZoomInOutlined, ZoomOutOutlined,
} from '@ant-design/icons';
import katex from 'katex';
import { SkeletonCard } from '../AnimateMotion';
import { MarkdownText } from '../TutorWorkspace/markdown';
import { getKnowledgeGraph, buildKnowledgeGraph, getKnowledgeGraphStatus } from '../../api/knowledge';
import {
  getStudentKnowledgeGraph, type KnowledgeLearningState, type LearningChainStep,
  type PrerequisiteDiagnosis,
} from '../../api/student';
import { getClassAnalyticsGraph, getTeacherStudentGraph } from '../../api/teacher';
import { isLoggedIn } from '../../api/auth';
import {
  displayStatusLabel, displayStatusMeta, getKnowledgePointLinks, pickPrimaryKnowledgePointLink,
  resolveDisplayStatus,
} from './learningState';

const { Text } = Typography;

export interface GraphExcerpt {
  kind: 'formula' | 'definition' | string;
  text: string;
  file_name?: string;
  page?: number | string | null;
}

export interface StudentLearningState extends KnowledgeLearningState {
  /** 旧字段保留兼容；统一展示以 display_status / display_status_label 为准 */
  status: 'weak' | 'forgetting' | 'developing' | 'mastered' | 'unassessed' | string;
  status_label: string;
  matched_kps?: string[];
  map_node_id?: string | null;
  unlocks_count?: number;
  downstream_concepts?: string[];
  prerequisite_diagnosis?: PrerequisiteDiagnosis | null;
}

export interface ClassLearningState {
  status: 'high_error' | 'medium_error' | 'low_error' | 'insufficient' | 'unassessed' | string;
  status_label: string;
  attempt_count: number;
  wrong_count: number;
  wrong_rate: number | null;
  student_count: number;
  enough_data: boolean;
  kp_id?: string | null;
  kp_name?: string | null;
  matched_kps?: string[];
  prerequisite_diagnosis?: PrerequisiteDiagnosis | null;
}

export interface GraphNode {
  id: string;
  label: string;
  type?: string;
  weight?: number;
  content?: string;
  source?: string;
  excerpts?: GraphExcerpt[];
  learning_state?: StudentLearningState;
  class_state?: ClassLearningState;
}

export interface GraphEdge {
  source: string;
  target: string;
  relation: string;
  weight?: number;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats?: {
    node_count: number;
    edge_count: number;
    created_at?: string;
  };
}

export interface RootCauseItem {
  concept: string;
  summary: string;
  kp_id?: string | null;
  weak_prerequisites?: { concept: string; kp_id?: string | null; knowledge_point_id?: string | null }[];
}

export type KnowledgeGraphActionType =
  | 'explain' | 'practice' | 'prereq' | 'review' | 'adaptive_quiz' | 'plan'
  | 'mistakes' | 'teacher_drill' | 'teacher_assign' | 'teacher_plan';

/** 学生端可执行的图谱动作（导航到 /student?action=...）；教师专属动作不在此列。 */
export type StudentGraphActionType = 'explain' | 'practice' | 'prereq' | 'review' | 'adaptive_quiz' | 'plan';

export interface KnowledgeGraphAction {
  type: KnowledgeGraphActionType;
  /** 展示名；有 KP 时等于 KP 名称（与 kpName 一致），供旧调用方按名称使用 */
  label: string;
  /** 仅传 map_node_id（learning map 的学习路线节点 ID），绝不传 graph_node_id */
  nodeId?: string | null;
  /** 稳定知识点 ID（knowledge_point_id） */
  kpId?: string | null;
  /** 与 kpId 对应的知识点名称；缺失时回退 label */
  kpName?: string | null;
  /** 图谱节点 ID（仅供档案 URL / 参考，不当作路线 node 使用） */
  graphNodeId?: string | null;
}

export interface GraphFallbackNotice {
  kind: 'personal_failed' | 'personal_unavailable' | 'personal_uncovered' | 'class_failed' | 'class_uncovered';
  title: string;
  description: string;
}

export interface KnowledgeGraphProps {
  subjectId: string;
  mode?: 'concept' | 'student' | 'teacher';
  classId?: string;
  /** 教师端个人学情档案查看指定本班学生认知图谱时传入 */
  studentId?: string;
  days?: number;
  compact?: boolean;
  onAction?: (action: KnowledgeGraphAction) => void;
  /** 受控聚焦的图谱节点 ID；异步加载完成后仍会生效（自动展开并高亮，不重置力导布局） */
  focusedGraphNodeId?: string | null;
  /** 隐藏内置节点弹窗（档案/教师证据面板场景，由右侧证据面板承接） */
  hidePopup?: boolean;
  /** 点击/搜索/清除节点时回调；null 表示清空选择 */
  onNodeSelect?: (node: GraphNode | null) => void;
  /** 变化时重新加载图谱（刷新/补测保存后），保留焦点、视图与选中 */
  refreshToken?: string | number;
  /** 图谱加载完成（含回退公共概念图、空图）后回调节点列表，供父级渲染 DOM 选中摘要 */
  onGraphLoaded?: (nodes: GraphNode[]) => void;
}

// 现代协调的节点类型色板
const TYPE_COLORS: Record<string, string> = {
  '概念': '#4f46e5',
  '公式': '#0d9488',
  '定理': '#d97706',
  '例题': '#e11d48',
  '方法': '#0284c7',
  '人物': '#7c3aed',
  '其他': '#64748b',
};

// 学生掌握热力配色（与个人学情四色完全对齐）
const STUDENT_HEAT_META: Record<string, { color: string; label: string; border?: string }> = {
  weak: { color: '#ef4444', label: '优先巩固', border: '#fecaca' },
  forgetting: { color: '#f59e0b', label: '待复习', border: '#fde68a' },
  developing: { color: '#6366f1', label: '巩固中', border: '#c7d2fe' },
  mastered: { color: '#10b981', label: '已巩固', border: '#a7f3d0' },
  unassessed: { color: '#737d8f', label: '未评估', border: '#e3e6eb' },
};

// 教师班级学情热力配色
const TEACHER_HEAT_META: Record<string, { color: string; label: string }> = {
  high_error: { color: '#ef4444', label: '高频薄弱 (≥45%)' },
  medium_error: { color: '#f59e0b', label: '存在分化 (25-44%)' },
  low_error: { color: '#10b981', label: '整体较好 (<25%)' },
  insufficient: { color: '#8b5cf6', label: '样本不足' },
  unassessed: { color: '#94a3b8', label: '暂无作答' },
};

type GraphView = 'force' | 'tree';
type ColorMode = 'heat' | 'type';
type ExpandMode = 'focus' | 'all';

const CORE_THRESHOLD = 24;
const CORE_TARGET = 20;
const CORE_TARGET_COMPACT = 15;

/** 节点直径克制拉开（18..38），视觉有主次但不喧宾夺主。 */
function symbolSizeForWeight(weight: number | undefined, minWeight: number, maxWeight: number, isHub?: boolean): number {
  const span = maxWeight - minWeight || 1;
  const base = 18 + ((weight || 1) - minWeight) / span * 18;
  return isHub ? Math.max(base, 36) : base;
}

/** 优雅折行概念名称，拒绝截断成 “xxx (...” */
function formatNodeLabel(label: string, maxPerLine = 7): string {
  const s = (label || '').trim();
  if (s.length <= maxPerLine) return s;
  if (s.length <= maxPerLine * 2) {
    const mid = Math.ceil(s.length / 2);
    return `${s.slice(0, mid)}\n${s.slice(mid)}`;
  }
  return `${s.slice(0, maxPerLine)}\n${s.slice(maxPerLine, maxPerLine * 2 - 1)}…`;
}

const REL_RANK: Record<string, number> = {
  包含: 0,
  属于: 1,
  前置条件: 2,
  定义: 3,
  推导: 4,
  应用: 5,
  举例: 6,
  相关: 8,
};

/** 构图无向邻接表，用于连通子图采样和按需展开邻域。 */
function buildAdjacency(nodes: GraphNode[], edges: GraphEdge[]): Map<string, Set<string>> {
  const valid = new Set(nodes.map((n) => n.id));
  const adj = new Map<string, Set<string>>();
  for (const n of nodes) adj.set(n.id, new Set());
  for (const e of edges) {
    if (!valid.has(e.source) || !valid.has(e.target) || e.source === e.target) continue;
    adj.get(e.source)!.add(e.target);
    adj.get(e.target)!.add(e.source);
  }
  return adj;
}

/**
 * 聚焦时的有限邻域：目标 + 1–2 跳相关节点。
 * 排序优先高连接度节点，限制总数避免大图聚焦瞬间铺满画布。
 */
function collectFocusNeighborhood(
  focusId: string,
  adjacency: Map<string, Set<string>>,
  limit: number,
): string[] {
  if (!adjacency.has(focusId)) return [focusId];
  const out: string[] = [focusId];
  const seen = new Set<string>(out);
  let frontier: string[] = [focusId];
  for (let hop = 0; hop < 2 && out.length < limit; hop += 1) {
    const next: string[] = [];
    for (const cur of frontier) {
      const neighbors = [...(adjacency.get(cur) || [])]
        .sort((a, b) => (adjacency.get(b)?.size || 0) - (adjacency.get(a)?.size || 0));
      for (const nb of neighbors) {
        if (out.length >= limit) break;
        if (seen.has(nb)) continue;
        seen.add(nb);
        out.push(nb);
        next.push(nb);
      }
      if (out.length >= limit) break;
    }
    frontier = next;
  }
  return out;
}

/** 学习链 action 字符串 → 学生端白名单动作；未知值老实回退 explain（不用 as any 掩盖）。 */
export function toStudentGraphActionType(raw?: string | null): StudentGraphActionType {
  if (raw === 'explain' || raw === 'practice' || raw === 'prereq' || raw === 'review'
    || raw === 'adaptive_quiz' || raw === 'plan') {
    return raw;
  }
  return 'explain';
}

function prereqOwnKpId(p?: { kp_id?: string | null; knowledge_point_id?: string | null } | null): string | null {
  return p?.knowledge_point_id || p?.kp_id || null;
}

/**
 * 连通聚焦子图算法：
 * 从最大核心枢纽节点（及薄弱/预警节点）出发按连通 BFS 向外生长，
 * 彻底杜绝旧版按全局度数挑点导致的「孤岛浮球、没有连线」问题。
 */
function computeConnectedCoreIds(
  nodes: GraphNode[],
  adj: Map<string, Set<string>>,
  effectiveMode: 'concept' | 'student' | 'teacher',
  limit: number,
): { ids: Set<string>; hubId: string | null } {
  if (!nodes.length) return { ids: new Set(), hubId: null };
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const importance = (id: string) => {
    const n = byId.get(id);
    return (adj.get(id)?.size || 0) * 3 + (n?.weight || 1);
  };

  const sortedByImp = [...nodes].sort((a, b) => importance(b.id) - importance(a.id));
  const hubId = sortedByImp[0]?.id || null;
  if (nodes.length <= limit) {
    return { ids: new Set(nodes.map((n) => n.id)), hubId };
  }

  const picked = new Set<string>();
  const queue: string[] = [];

  // 1) 主核心枢纽先入队，作为整张网的视觉中心
  if (hubId) {
    picked.add(hubId);
    queue.push(hubId);
  }

  // 2) 若有薄弱/遗忘/高错节点，优先纳入（并尽量拉入与主枢纽相连的桥接点）
  const priorityIds: string[] = [];
  for (const n of nodes) {
    if (effectiveMode === 'student' && (n.learning_state?.status === 'weak' || n.learning_state?.status === 'forgetting')) {
      priorityIds.push(n.id);
    } else if (effectiveMode === 'teacher' && (n.class_state?.status === 'high_error' || n.class_state?.status === 'medium_error')) {
      priorityIds.push(n.id);
    }
  }
  for (const pid of priorityIds.slice(0, 6)) {
    if (picked.size >= limit) break;
    if (!picked.has(pid)) {
      picked.add(pid);
      queue.push(pid);
      // 若与主枢纽有共同邻居，拉入 1 个桥接点保持连通
      if (hubId && !adj.get(pid)?.has(hubId)) {
        const hubNbs = adj.get(hubId);
        const bridge = [...(adj.get(pid) || [])].find((nb) => hubNbs?.has(nb));
        if (bridge && picked.size < limit) picked.add(bridge);
      }
    }
  }

  // 3) 从主枢纽出发按重要性 BFS 扩展直接邻居，保证每个节点都有清晰连线
  let head = 0;
  while (head < queue.length && picked.size < limit) {
    const cur = queue[head++];
    const nbs = [...(adj.get(cur) || [])].sort((a, b) => importance(b) - importance(a));
    // 第一轮从主枢纽取较多分支，二级节点每个最多扩 2 个，形成清晰星状骨架
    const branchCap = cur === hubId ? Math.max(8, Math.floor(limit * 0.65)) : 2;
    let added = 0;
    for (const nb of nbs) {
      if (picked.size >= limit || added >= branchCap) break;
      if (!picked.has(nb)) {
        picked.add(nb);
        queue.push(nb);
        added += 1;
      }
    }
  }

  // 4) 若主连通分量节点不足，按重要性补齐其余连通分量的核心节点及其 1 个邻居
  if (picked.size < limit) {
    for (const n of sortedByImp) {
      if (picked.size >= limit) break;
      if (picked.has(n.id)) continue;
      picked.add(n.id);
      const topNb = [...(adj.get(n.id) || [])].sort((a, b) => importance(b) - importance(a))[0];
      if (topNb && picked.size < limit) picked.add(topNb);
    }
  }

  return { ids: picked, hubId };
}

interface NativeTreeNode {
  name: string;
  id?: string;
  node?: GraphNode;
  relation?: string;
  isGroup?: boolean;
  collapsed?: boolean;
  symbol?: string;
  symbolSize?: number;
  itemStyle?: Record<string, any>;
  label?: Record<string, any>;
  children?: NativeTreeNode[];
}

/**
 * 树图聚焦：沿根到目标的路径展开所有祖先（含被折叠的分组节点），并给目标节点
 * 非纯颜色的选中标识（加粗边框 + 光晕 + 更大符号 + 更粗标签）。返回新树，不修改原对象。
 */
function focusTreeOnNode(root: NativeTreeNode, targetId: string): NativeTreeNode {
  const walk = (node: NativeTreeNode): { node: NativeTreeNode; found: boolean } => {
    if (node.id === targetId) {
      return {
        found: true,
        node: {
          ...node,
          collapsed: false,
          symbolSize: (node.symbolSize || 12) + 4,
          itemStyle: {
            ...(node.itemStyle || {}),
            borderColor: '#312e81',
            borderWidth: 4,
            shadowBlur: 16,
            shadowColor: 'rgba(79, 70, 229, 0.55)',
          },
          label: {
            ...(node.label || {}),
            fontWeight: 700,
            color: '#312e81',
            backgroundColor: '#eef2ff',
            borderColor: '#6366f1',
            borderWidth: 1,
            borderRadius: 4,
          },
        },
      };
    }
    if (!node.children?.length) return { node, found: false };
    let found = false;
    const children = node.children.map((child) => {
      const result = walk(child);
      if (result.found) found = true;
      return result.node;
    });
    if (!found) return { node, found: false };
    return { found: true, node: { ...node, collapsed: false, children } };
  };
  return walk(root).node;
}

/** 在 ECharts 树图内部数据里按节点 id 找 dataIndex（用于不重建树数据时的 dispatch highlight）。 */
function findTreeDataIndex(chart: echarts.ECharts, nodeId: string): number | null {
  try {
    const model = (chart as unknown as { getModel?: () => any }).getModel?.();
    const tree = model?.getSeriesByIndex?.(0)?.getData?.()?.tree;
    if (!tree?.root) return null;
    const walk = (node: any): number | null => {
      try {
        const raw = node?.hostTree?.data?.getRawDataItem?.(node.dataIndex);
        if (raw && raw.id === nodeId) return typeof node.dataIndex === 'number' ? node.dataIndex : null;
      } catch { /* 单节点读取失败不影响继续遍历 */ }
      for (const child of node?.children || []) {
        const found = walk(child);
        if (found != null) return found;
      }
      return null;
    };
    return walk(tree.root);
  } catch {
    return null;
  }
}

/**
 * 构建原生 ECharts `type: 'tree'` 所需的真正层级树结构：
 * - 以主枢纽为树根，平滑贝塞尔连线 + 圆形节点（永不变形压扁）
 * - 子节点超过 10 个时，将叶子节点按概念类型自动归组，避免一列塞 40 个字重叠
 * - 原生点击展开 / 收起分支，体验接近专业思维导图
 */
function buildNativeTree(
  nodes: GraphNode[],
  edges: GraphEdge[],
  resolveColor: (n: GraphNode) => { color: string; borderColor?: string; borderWidth?: number },
): NativeTreeNode | null {
  if (!nodes.length) return null;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const adj = buildAdjacency(nodes, edges);

  // 记录边关系方便悬浮显示
  const relMap = new Map<string, string>();
  for (const e of edges) {
    if (!byId.has(e.source) || !byId.has(e.target) || e.source === e.target) continue;
    const key1 = `${e.source}::${e.target}`;
    const key2 = `${e.target}::${e.source}`;
    const prevRank = REL_RANK[relMap.get(key1) || ''] ?? 99;
    const nextRank = REL_RANK[e.relation] ?? 9;
    if (nextRank < prevRank) {
      relMap.set(key1, e.relation);
      relMap.set(key2, e.relation);
    }
  }

  const importance = (id: string) => (adj.get(id)?.size || 0) * 3 + (byId.get(id)?.weight || 1);
  const sortedIds = nodes.map((n) => n.id).sort((a, b) => importance(b) - importance(a));

  const visited = new Set<string>();
  const buildBranch = (rootId: string, depth: number): NativeTreeNode => {
    visited.add(rootId);
    const curNode = byId.get(rootId)!;
    const style = resolveColor(curNode);

    const neighbors = [...(adj.get(rootId) || [])]
      .filter((nb) => !visited.has(nb))
      .sort((a, b) => importance(b) - importance(a));

    // 先占位防止同层互抢
    for (const nb of neighbors) visited.add(nb);

    const rawChildren: NativeTreeNode[] = neighbors.map((nb) => {
      const child = buildBranch(nb, depth + 1);
      child.relation = relMap.get(`${rootId}::${nb}`) || '相关';
      return child;
    });

    // 若某枢纽直接挂了过多节点（如主概念直连 30+ 节点），
    // 保留带子树的「骨干分支」在顶层，把纯叶子按类型折叠到分组节点下，保证一屏舒展整洁。
    let children = rawChildren;
    if (rawChildren.length > 10) {
      const withSub = rawChildren.filter((c) => (c.children?.length || 0) > 0);
      const pureLeaves = rawChildren.filter((c) => !(c.children?.length || 0));
      if (pureLeaves.length >= 5) {
        const grouped = new Map<string, NativeTreeNode[]>();
        for (const leaf of pureLeaves) {
          const t = leaf.node?.type || '相关概念';
          const arr = grouped.get(t) || [];
          arr.push(leaf);
          grouped.set(t, arr);
        }
        const groupNodes: NativeTreeNode[] = [];
        for (const [typeName, items] of grouped.entries()) {
          if (items.length <= 2) {
            groupNodes.push(...items);
          } else {
            groupNodes.push({
              name: `${typeName} (${items.length})`,
              isGroup: true,
              collapsed: true,
              symbol: 'circle',
              symbolSize: 11,
              itemStyle: {
                color: TYPE_COLORS[typeName] || '#64748b',
                borderColor: '#ffffff',
                borderWidth: 2,
              },
              children: items,
            });
          }
        }
        children = [...withSub.slice(0, 8), ...groupNodes, ...withSub.slice(8)];
      }
    }

    const hasChildren = children.length > 0;
    return {
      name: curNode.label,
      id: curNode.id,
      node: curNode,
      collapsed: depth >= 1 && hasChildren,
      symbol: 'circle',
      symbolSize: depth === 0 ? 18 : hasChildren ? 13 : 9,
      itemStyle: {
        color: style.color,
        borderColor: '#ffffff',
        borderWidth: 2,
      },
      children: hasChildren ? children : undefined,
    };
  };

  const components: NativeTreeNode[] = [];
  for (const id of sortedIds) {
    if (visited.has(id)) continue;
    components.push(buildBranch(id, 0));
  }

  if (components.length === 1) return components[0];

  // 多个不连通分量：合并到整洁的根主题下
  const main = components[0];
  const rest = components.slice(1);
  if (rest.length <= 4) {
    return {
      name: main.name,
      id: main.id,
      node: main.node,
      symbol: 'circle',
      symbolSize: 18,
      itemStyle: main.itemStyle,
      children: [
        ...(main.children || []),
        ...rest.map((r) => ({ ...r, collapsed: true })),
      ],
    };
  }
  return {
    name: main.name,
    id: main.id,
    node: main.node,
    symbol: 'circle',
    symbolSize: 18,
    itemStyle: main.itemStyle,
    children: [
      ...(main.children || []),
      {
        name: `其他独立主题 (${rest.length})`,
        isGroup: true,
        collapsed: true,
        symbol: 'circle',
        symbolSize: 11,
        itemStyle: { color: '#64748b', borderColor: '#ffffff', borderWidth: 2 },
        children: rest,
      },
    ],
  };
}

/** 根据当前可见节点数计算均衡的力导参数与初始缩放比。 */
function chartLayout(nodeCount: number, compact?: boolean): {
  height: number;
  repulsion: number;
  edgeLength: [number, number];
  gravity: number;
  initialZoom: number;
} {
  if (compact) {
    return {
      height: 430,
      repulsion: nodeCount > 30 ? 220 : 250,
      edgeLength: [68, 120],
      gravity: 0.16,
      initialZoom: nodeCount > 35 ? 0.62 : nodeCount > 18 ? 0.8 : 0.94,
    };
  }
  if (nodeCount >= 75) {
    return { height: 560, repulsion: 260, edgeLength: [75, 140], gravity: 0.12, initialZoom: 0.54 };
  }
  if (nodeCount >= 35) {
    return { height: 520, repulsion: 260, edgeLength: [75, 138], gravity: 0.14, initialZoom: 0.7 };
  }
  return { height: 480, repulsion: 290, edgeLength: [82, 145], gravity: 0.14, initialZoom: 0.92 };
}

function excerptSource(item: GraphExcerpt): string {
  const bits: string[] = [];
  if (item.file_name) bits.push(item.file_name);
  if (item.page !== undefined && item.page !== null && item.page !== '') {
    bits.push(`第 ${item.page} 页`);
  }
  return bits.join(' · ');
}

const FORMULA_HEADER_RE = /^20\d{2}[/-]\d{1,2}[/-]\d{1,2}|^《|^Dept\./;
const FORMULA_CODE_RE = /[{};]|->|\+\+|void\b|\w+\.\w+\[/;
const EQUATION_RE = /(?:\\[a-zA-Z]+|[A-Za-zα-ωΑ-Ωπβφσμτγλθ])[A-Za-zα-ωΑ-Ωπβφσμτγλθ0-9\s_^()[\]{}\\.+*/=＝<>≤≥≈°−⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉-]{2,}/g;

function isUnreadableEquation(eq: string): boolean {
  const compact = eq.replace(/\s/g, '');
  if (FORMULA_CODE_RE.test(eq)) return true;
  if (!/[=＝]/.test(compact) && !/\\[a-zA-Z]/.test(eq)) return true;
  if (/[A-Za-zα-ωΑ-Ω0-9]{6,}/.test(compact) && !/\\[a-zA-Z]/.test(eq)) return true;
  return false;
}

function renderEquation(tex: string): string | null {
  const cleaned = tex.trim();
  if (!cleaned || isUnreadableEquation(cleaned)) return null;
  try {
    return katex.renderToString(cleaned, {
      throwOnError: true,
      strict: false,
      displayMode: true,
    });
  } catch {
    return null;
  }
}

function FormulaBlock({ text }: { text: string }) {
  const rows: React.ReactNode[] = [];
  text.split(/\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || FORMULA_HEADER_RE.test(line)) return;
    const pieces: React.ReactNode[] = [];
    let last = 0;
    let rendered = false;
    for (const match of line.matchAll(EQUATION_RE)) {
      const html = renderEquation(match[0]);
      const at = match.index ?? 0;
      if (!html) continue;
      const gap = line.slice(last, at).trim();
      if (gap) pieces.push(<span key={`${index}-t-${last}`}>{gap}</span>);
      pieces.push(
        <span key={`${index}-m-${at}`} className="kg-formula" dangerouslySetInnerHTML={{ __html: html }} />,
      );
      last = at + match[0].length;
      rendered = true;
    }
    const tail = line.slice(last).trim();
    if (tail) pieces.push(<span key={`${index}-tail`}>{tail}</span>);
    if (rendered) {
      rows.push(<div className="kg-formula-line" key={index}>{pieces}</div>);
    } else if ((line.match(/[\u4e00-\u9fff]/g) || []).length >= 2) {
      rows.push(<div className="kg-node-pop-plain" key={index}>{line}</div>);
    }
  });
  if (!rows.length) return <div className="kg-node-pop-plain">{text}</div>;
  return <>{rows}</>;
}

function ExcerptBody({ text, formula }: { text: string; formula?: boolean }) {
  if (text.includes('$') || text.includes('\\(') || text.includes('\\[')) {
    const normalized = text
      .replace(/\\\[/g, '$$')
      .replace(/\\\]/g, '$$')
      .replace(/\\\(/g, '$')
      .replace(/\\\)/g, '$');
    return <MarkdownText text={normalized} className="kg-node-pop-md" />;
  }
  if (formula) return <FormulaBlock text={text} />;
  return <div className="kg-node-pop-plain">{text}</div>;
}

function NodePopup({
  node,
  left,
  top,
  effectiveMode,
  teacherViewStudent,
  showExpandBtn,
  hiddenNeighborCount,
  onExpandNeighbors,
  onAction,
  onClose,
}: {
  node: GraphNode;
  left: number;
  top: number;
  effectiveMode: 'concept' | 'student' | 'teacher';
  teacherViewStudent?: boolean;
  showExpandBtn: boolean;
  hiddenNeighborCount: number;
  onExpandNeighbors: (nodeId: string) => void;
  onAction: (action: KnowledgeGraphAction) => void;
  onClose: () => void;
}) {
  const excerpts = node.excerpts || [];
  const formulas = excerpts.filter((item) => item.kind === 'formula' && item.text);
  const definitions = excerpts.filter((item) => item.kind === 'definition' && item.text);
  const passages = excerpts.filter((item) => item.kind === 'passage' && item.text);
  const st = node.learning_state;
  const cs = node.class_state;
  const diag = effectiveMode === 'teacher' ? cs?.prerequisite_diagnosis : st?.prerequisite_diagnosis;
  const firstWeakPre = diag?.weak_prerequisites?.[0]?.concept;
  const firstWeakPreEntry = diag?.weak_prerequisites?.[0] || null;
  const primaryLink = pickPrimaryKnowledgePointLink(getKnowledgePointLinks(st));
  const primaryKpId = primaryLink?.knowledge_point_id || cs?.kp_id || null;
  const primaryKpName = primaryLink?.knowledge_point || cs?.kp_name || null;
  // label 与 kpName 对齐为知识点名（无 KP 时是节点名），旧调用方按 label 当 kpName 也不会错
  const actionLabel = primaryKpName || node.label;
  const nodeActionBase = {
    label: actionLabel,
    nodeId: st?.map_node_id || null,
    kpId: primaryKpId,
    kpName: primaryKpName || actionLabel,
    graphNodeId: node.id,
  };
  const stStatus = st ? resolveDisplayStatus(st) : 'unassessed';
  const stMeta = displayStatusMeta(stStatus);
  const stStatusLabel = st ? (displayStatusLabel(st) || st.status_label) : '未评估';
  const stMastery = st && stStatus !== 'unassessed' && st.mastery_level != null
    ? Math.round(st.mastery_level * 100) : null;
  const needsReview = Boolean(st && (stStatus === 'forgetting' || st.overdue));

  const renderGroup = (title: string, items: GraphExcerpt[]) => (
    items.length ? (
      <div>
        <div className="kg-node-pop-kicker">{title}</div>
        {items.map((item, index) => (
          <div className="kg-node-pop-item" key={title + index}>
            <ExcerptBody text={item.text} formula={title === '公式'} />
            {excerptSource(item) && <div className="kg-node-pop-source">{excerptSource(item)}</div>}
          </div>
        ))}
      </div>
    ) : null
  );

  return (
    <div className="kg-node-pop" style={{ left, top, width: 350, maxHeight: 380, overflowY: 'auto' }} role="dialog" aria-label={node.label}>
      <div className="kg-node-pop-head">
        <Space size={6} wrap>
          <strong>{node.label}</strong>
          {node.type && <Tag style={{ marginInlineEnd: 0 }}>{node.type}</Tag>}
          {effectiveMode === 'student' && st && (
            <Tag color={stMeta.color || '#94a3b8'} style={{ marginInlineEnd: 0 }}>
              {stStatusLabel}
            </Tag>
          )}
          {effectiveMode === 'teacher' && cs && (
            <Tag color={TEACHER_HEAT_META[cs.status]?.color || '#94a3b8'} style={{ marginInlineEnd: 0 }}>
              {cs.status_label}
            </Tag>
          )}
        </Space>
        <button type="button" className="kg-node-pop-close" onClick={onClose} aria-label="关闭">×</button>
      </div>

      {/* 学情状态与前置知识溯因 */}
      {effectiveMode === 'student' && st && (
        <div style={{ padding: '6px 0 8px', borderBottom: '1px solid #f0f0f0', fontSize: 12 }}>
          {stMastery != null ? (
            <Space size={8} wrap>
              <span>掌握估计 <strong>{stMastery}%</strong></span>
              <span>证据 {st.evidence_count} 次</span>
              {(st.review_count || 0) > 0 && <span>有效复习 {st.review_count} 题</span>}
              <span>独立对 {st.correct_count ?? '—'} · 错 {st.wrong_count ?? '—'}</span>
              {st.mistake_count != null && <span>错题本 {st.mistake_count} 题</span>}
              {st.bkt_p_known != null && <Text type="secondary">预测 {Math.round(st.bkt_p_known * 100)}%</Text>}
              {st.retrievability != null && (
                <Text type={st.retrievability < 0.78 ? 'warning' : 'secondary'}>
                  记忆保持 {Math.round(st.retrievability * 100)}%
                </Text>
              )}
              {(st.unlocks_count || 0) > 0 && (
                <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>支撑后续 {st.unlocks_count} 项</Tag>
              )}
            </Space>
          ) : (
            <Space size={6} wrap>
              <Text type="secondary">尚无有效作答证据（未评估，不显示掌握百分比）；可先做基础检测。</Text>
              {(st.unlocks_count || 0) > 0 && (
                <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>支撑后续 {st.unlocks_count} 项</Tag>
              )}
            </Space>
          )}
          {diag?.summary && (
            <div style={{ marginTop: 6, padding: '6px 8px', background: '#fff7ed', borderRadius: 6, color: '#9a3412' }}>
              {diag.summary}
            </div>
          )}
        </div>
      )}

      {effectiveMode === 'teacher' && cs && (
        <div style={{ padding: '6px 0 8px', borderBottom: '1px solid #f0f0f0', fontSize: 12 }}>
          {cs.attempt_count > 0 ? (
            <Space size={8} wrap>
              <span>错误率 <strong>{cs.wrong_rate != null ? `${Math.round(cs.wrong_rate * 100)}%` : '—'}</strong></span>
              <span>错 {cs.wrong_count} / {cs.attempt_count} 次</span>
              <span>涉及 {cs.student_count} 人</span>
              {!cs.enough_data && <Tag color="purple">样本不足</Tag>}
            </Space>
          ) : (
            <Text type="secondary">本时间范围内暂无关联作答记录。</Text>
          )}
          {diag?.summary && (
            <div style={{ marginTop: 6, padding: '6px 8px', background: '#fef2f2', borderRadius: 6, color: '#991b1b' }}>
              {diag.summary}
            </div>
          )}
        </div>
      )}

      {/* 行动入口 + 按需展开关联节点 */}
      <div style={{ padding: '8px 0', borderBottom: '1px solid #f0f0f0' }}>
        <Space size={6} wrap>
          {showExpandBtn && hiddenNeighborCount > 0 && (
            <Button
              size="small"
              icon={<NodeExpandOutlined />}
              onClick={() => onExpandNeighbors(node.id)}
            >
              展开关联 (+{hiddenNeighborCount})
            </Button>
          )}
          {effectiveMode === 'teacher' ? (
            <>
              {cs?.kp_id && (
                <Button
                  size="small"
                  type="primary"
                  icon={<SearchOutlined />}
                  onClick={() => onAction({
                    type: 'teacher_drill', label: cs.kp_name || node.label,
                    kpId: cs.kp_id, kpName: cs.kp_name || node.label,
                  })}
                >
                  下钻错题
                </Button>
              )}
              <Button
                size="small"
                icon={<ThunderboltOutlined />}
                onClick={() => onAction({
                  type: 'teacher_assign', label: cs?.kp_name || node.label,
                  kpId: cs?.kp_id, kpName: cs?.kp_name || node.label,
                })}
              >
                布置补练
              </Button>
              <Button
                size="small"
                icon={<FileAddOutlined />}
                onClick={() => onAction({
                  type: 'teacher_plan', label: cs?.kp_name || node.label,
                  kpId: cs?.kp_id, kpName: cs?.kp_name || node.label,
                })}
              >
                带入教案
              </Button>
            </>
          ) : teacherViewStudent ? (
            <>
              {firstWeakPre && (
                <Button
                  size="small"
                  type="primary"
                  danger
                  icon={<BookOutlined />}
                  onClick={() => onAction({
                    type: 'prereq', label: firstWeakPre, kpName: firstWeakPre,
                    kpId: prereqOwnKpId(firstWeakPreEntry),
                  })}
                >
                  补测先修：{firstWeakPre}
                </Button>
              )}
              <Button
                size="small"
                type={firstWeakPre ? 'default' : 'primary'}
                icon={<SearchOutlined />}
                onClick={() => onAction({ type: 'mistakes', ...nodeActionBase })}
              >
                看原答卷 / 步骤
              </Button>
              <Button
                size="small"
                icon={<ThunderboltOutlined />}
                onClick={() => onAction({ type: 'practice', ...nodeActionBase })}
              >
                发起现场补测
              </Button>
            </>
          ) : (
            <>
              {firstWeakPre && (
                <Button
                  size="small"
                  type="primary"
                  danger
                  icon={<BookOutlined />}
                  onClick={() => onAction({
                    type: 'prereq', label: firstWeakPre, kpName: firstWeakPre,
                    kpId: prereqOwnKpId(firstWeakPreEntry),
                  })}
                >
                  先补前置：{firstWeakPre}
                </Button>
              )}
              <Button
                size="small"
                type={firstWeakPre ? 'default' : 'primary'}
                icon={<BookOutlined />}
                onClick={() => onAction({ type: 'explain', ...nodeActionBase })}
              >
                AI 精讲
              </Button>
              {needsReview && (
                <Button
                  size="small"
                  icon={<ReloadOutlined />}
                  onClick={() => onAction({ type: 'review', ...nodeActionBase })}
                >
                  立即复测
                </Button>
              )}
              <Button
                size="small"
                icon={<FormOutlined />}
                onClick={() => onAction({ type: 'adaptive_quiz', ...nodeActionBase })}
              >
                定制练题
              </Button>
              <Button
                size="small"
                icon={<AimOutlined />}
                onClick={() => onAction({ type: 'plan', ...nodeActionBase })}
              >
                纳入规划
              </Button>
            </>
          )}
        </Space>
      </div>

      {/* 原文公式与定义摘录 */}
      <div style={{ marginTop: 6 }}>
        {formulas.length || definitions.length || passages.length ? (
          <>
            {renderGroup('公式', formulas)}
            {renderGroup('定义', definitions)}
            {renderGroup('原文', passages)}
          </>
        ) : (
          <div className="kg-node-pop-empty">原文里没有直接出现该概念的独立摘录。</div>
        )}
      </div>
    </div>
  );
}

const KnowledgeGraph: React.FC<KnowledgeGraphProps> = ({
  subjectId,
  mode = 'concept',
  classId,
  studentId,
  days = 30,
  compact = false,
  onAction,
  focusedGraphNodeId,
  hidePopup = false,
  onNodeSelect,
  refreshToken,
  onGraphLoaded,
}) => {
  const teacherViewStudent = mode === 'student' && Boolean(classId && studentId);
  const navigate = useNavigate();
  const chartWrapRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstance = useRef<echarts.ECharts | null>(null);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const currentZoomRef = useRef<number>(0.9);

  const effectiveMode: 'concept' | 'student' | 'teacher' =
    mode === 'teacher' ? 'teacher' : (mode === 'student' || isLoggedIn() ? 'student' : 'concept');

  const [loading, setLoading] = useState(true);
  const [building, setBuilding] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);
  const [graph, setGraph] = useState<GraphData | null>(null);
  const [rootCauses, setRootCauses] = useState<RootCauseItem[]>([]);
  const [recommendedChain, setRecommendedChain] = useState<LearningChainStep[]>([]);
  const [hasHeatData, setHasHeatData] = useState(false);
  const [view, setView] = useState<GraphView>('force');
  const [colorMode, setColorMode] = useState<ColorMode>('heat');
  const [expandMode, setExpandMode] = useState<ExpandMode>('focus');
  const [extraVisibleIds, setExtraVisibleIds] = useState<string[]>([]);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(focusedGraphNodeId ?? null);
  /** 树图只在外部定位/搜索/切到树视图时展开路径；树内点击不重建数据（不破坏用户折叠状态） */
  const [treeExpandTargetId, setTreeExpandTargetId] = useState<string | null>(focusedGraphNodeId ?? null);
  const [popup, setPopup] = useState<{ node: GraphNode; left: number; top: number } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<GraphFallbackNotice | null>(null);
  const chartReady = useRef(false);
  const graphRequestSeq = useRef(0);
  const hidePopupRef = useRef(hidePopup);
  hidePopupRef.current = hidePopup;
  const onNodeSelectRef = useRef(onNodeSelect);
  onNodeSelectRef.current = onNodeSelect;
  const onGraphLoadedRef = useRef(onGraphLoaded);
  onGraphLoadedRef.current = onGraphLoaded;
  const daysRef = useRef(days);
  daysRef.current = days;
  const focusedPropRef = useRef<string | null>(focusedGraphNodeId ?? null);
  focusedPropRef.current = focusedGraphNodeId ?? null;
  const scopeRef = useRef(`${subjectId}|${mode}|${classId || ''}|${studentId || ''}`);

  // 外部受控 focus 同步到内部选中（异步加载完成后仍生效）；清空时一并关闭弹窗。
  useEffect(() => {
    if (focusedGraphNodeId === undefined) return;
    const next = focusedGraphNodeId || null;
    setFocusedNodeId((prev) => (prev === next ? prev : next));
    setTreeExpandTargetId(next);
    if (!next) setPopup(null);
  }, [focusedGraphNodeId]);

  // 学科 / 模式 / 班级 / 学生变化：清空局部展开与旧弹窗；受控 focus 交给父级同步。
  useEffect(() => {
    const key = `${subjectId}|${mode}|${classId || ''}|${studentId || ''}`;
    if (scopeRef.current === key) return;
    scopeRef.current = key;
    setExtraVisibleIds([]);
    setExpandMode('focus');
    setPopup(null);
    setLoadError(null);
    setFallbackNotice(null);
    if (focusedPropRef.current === null && focusedGraphNodeId === undefined) {
      setFocusedNodeId(null);
      setTreeExpandTargetId(null);
    } else {
      setTreeExpandTargetId(focusedPropRef.current);
    }
  }, [subjectId, mode, classId, studentId, focusedGraphNodeId]);

  const adjacency = useMemo(
    () => (graph?.nodes?.length ? buildAdjacency(graph.nodes, graph.edges || []) : new Map<string, Set<string>>()),
    [graph],
  );

  const isLargeGraph = (graph?.nodes?.length || 0) > CORE_THRESHOLD;

  const { visibleNodes, visibleEdges, visibleIdSet, hubId } = useMemo(() => {
    const allNodes = graph?.nodes || [];
    const allEdges = graph?.edges || [];
    if (!allNodes.length) {
      return {
        visibleNodes: [] as GraphNode[],
        visibleEdges: [] as GraphEdge[],
        visibleIdSet: new Set<string>(),
        hubId: null as string | null,
      };
    }
    const core = computeConnectedCoreIds(
      allNodes, adjacency, effectiveMode, compact ? CORE_TARGET_COMPACT : CORE_TARGET,
    );
    if (!isLargeGraph || expandMode === 'all') {
      return {
        visibleNodes: allNodes,
        visibleEdges: allEdges,
        visibleIdSet: new Set(allNodes.map((n) => n.id)),
        hubId: core.hubId,
      };
    }
    const ids = new Set(core.ids);
    for (const id of extraVisibleIds) ids.add(id);
    const vNodes = allNodes.filter((n) => ids.has(n.id));
    const vEdges = allEdges.filter((e) => ids.has(e.source) && ids.has(e.target));
    return { visibleNodes: vNodes, visibleEdges: vEdges, visibleIdSet: ids, hubId: core.hubId };
  }, [graph, isLargeGraph, expandMode, adjacency, effectiveMode, compact, extraVisibleIds]);

  const hiddenCountOf = useCallback((nodeId: string): number => {
    const neighbors = adjacency.get(nodeId);
    if (!neighbors) return 0;
    let hidden = 0;
    neighbors.forEach((nb) => {
      if (!visibleIdSet.has(nb)) hidden += 1;
    });
    return hidden;
  }, [adjacency, visibleIdSet]);

  const expandNodeNeighbors = useCallback((nodeId: string) => {
    const neighbors = [...(adjacency.get(nodeId) || [])];
    const newlyAdded = neighbors.filter((nb) => !visibleIdSet.has(nb));
    if (!newlyAdded.length) {
      message.info('该概念的关联节点已全部展开');
      return;
    }
    // 单次展开最多增加 12 个最高关联邻点，避免点一次主枢纽把画布瞬间撑爆
    const sorted = newlyAdded.sort((a, b) => (adjacency.get(b)?.size || 0) - (adjacency.get(a)?.size || 0));
    const batch = sorted.slice(0, 12);
    setExtraVisibleIds((prev) => Array.from(new Set([...prev, nodeId, ...batch])));
    const label = graph?.nodes?.find((n) => n.id === nodeId)?.label || '';
    const remain = newlyAdded.length - batch.length;
    message.success(
      remain > 0
        ? `已展开「${label}」的 ${batch.length} 个核心关联（还有 ${remain} 个，可再次双击继续展开）`
        : `已展开「${label}」的 ${batch.length} 个关联概念`,
    );
  }, [adjacency, visibleIdSet, graph]);

  // 大图 focus：自动把目标 + 有限 1–2 跳相关节点加入可见集（异步加载完成后依然生效）
  useEffect(() => {
    if (!focusedNodeId || !graph?.nodes?.length) return;
    if (view !== 'force' || !isLargeGraph || expandMode === 'all') return;
    if (!adjacency.has(focusedNodeId)) return;
    const ids = collectFocusNeighborhood(focusedNodeId, adjacency, compact ? 12 : 18);
    setExtraVisibleIds((prev) => {
      const prevSet = new Set(prev);
      const missing = ids.filter((id) => !visibleIdSet.has(id) && !prevSet.has(id));
      if (!missing.length) return prev;
      return Array.from(new Set([...prev, ...missing]));
    });
  }, [focusedNodeId, graph, view, isLargeGraph, expandMode, adjacency, compact, visibleIdSet]);

  // ---- 聚焦高亮：仅对已存在实例 dispatchAction，不 setOption、不重建实例/力导布局 ----
  const visibleNodesRef = useRef<GraphNode[]>([]);
  visibleNodesRef.current = visibleNodes;
  const focusIdRef = useRef<string | null>(null);
  focusIdRef.current = focusedNodeId;
  const viewRef = useRef<GraphView>(view);
  viewRef.current = view;
  const lastHighlightedRef = useRef<number | null>(null);
  const applyFocusHighlight = useCallback(() => {
    const chart = chartInstance.current;
    if (!chart) return;
    const fid = focusIdRef.current;
    let idx: number;
    if (viewRef.current === 'tree') {
      // 树图 dataIndex 是 ECharts 内部树节点序号：用内部 tree 反查，不重建数据/布局
      idx = fid ? (findTreeDataIndex(chart, fid) ?? -1) : -1;
    } else {
      idx = fid ? visibleNodesRef.current.findIndex((n) => n.id === fid) : -1;
    }
    const prev = lastHighlightedRef.current;
    if (prev != null && prev !== idx) {
      try { chart.dispatchAction({ type: 'downplay', seriesIndex: 0, dataIndex: prev }); } catch { /* 图表重建后旧索引失效，忽略 */ }
    }
    if (idx >= 0) {
      try { chart.dispatchAction({ type: 'highlight', seriesIndex: 0, dataIndex: idx }); } catch { /* 同上 */ }
      lastHighlightedRef.current = idx;
    } else {
      lastHighlightedRef.current = null;
    }
  }, []);

  useEffect(() => {
    applyFocusHighlight();
  }, [focusedNodeId, visibleNodes, view, applyFocusHighlight]);

  /** 统一的节点选择逻辑：搜索 Select、节点点击、外部受控 focus 后的选中摘要都走这里。 */
  const selectNode = useCallback((
    nodeId: string | null,
    opts?: { openPopup?: boolean; offsetX?: number; offsetY?: number },
  ) => {
    const target = nodeId ? (graph?.nodes || []).find((n) => n.id === nodeId) || null : null;
    setFocusedNodeId(nodeId);
    onNodeSelectRef.current?.(target);
    if (!target) { setPopup(null); return; }
    if (!opts?.openPopup || hidePopupRef.current) { setPopup(null); return; }
    const wrap = chartWrapRef.current;
    const viewW = wrap?.clientWidth || 640;
    const viewH = wrap?.clientHeight || 480;
    const ox = Number(opts.offsetX ?? 24);
    const oy = Number(opts.offsetY ?? 24);
    const boxW = 350;
    const boxH = 300;
    let left = ox + 14;
    let top = oy + 14;
    if (left + boxW > viewW - 8) left = Math.max(8, ox - boxW - 14);
    if (top + boxH > viewH - 8) top = Math.max(8, oy - boxH - 14);
    setPopup({ node: target, left, top });
  }, [graph]);
  const selectNodeRef = useRef(selectNode);
  selectNodeRef.current = selectNode;

  const resolveBaseColor = useCallback((n: GraphNode) => {
    if (colorMode === 'heat') {
      if (effectiveMode === 'teacher' && n.class_state) {
        const meta = TEACHER_HEAT_META[n.class_state.status] || TEACHER_HEAT_META.unassessed;
        return {
          color: meta.color,
          borderColor: n.class_state.status === 'high_error' ? '#991b1b' : '#ffffff',
          borderWidth: n.class_state.status === 'high_error' ? 3 : 2.5,
        };
      }
      if (effectiveMode === 'student' && n.learning_state) {
        const displayStatus = resolveDisplayStatus(n.learning_state);
        const meta = displayStatusMeta(displayStatus);
        const alert = displayStatus === 'forgetting' || displayStatus === 'weak';
        return {
          color: meta.color,
          borderColor: alert ? (meta.border || '#ffffff') : '#ffffff',
          borderWidth: alert ? 3 : 2.5,
        };
      }
    }
    return {
      color: TYPE_COLORS[n.type || '其他'] || TYPE_COLORS['其他'],
      borderColor: '#ffffff',
      borderWidth: 2.5,
    };
  }, [colorMode, effectiveMode]);

  const resolveForceNodeStyle = useCallback((n: GraphNode, hasHidden: boolean) => {
    const base = resolveBaseColor(n);
    return {
      ...base,
      shadowBlur: hasHidden ? 12 : 7,
      shadowColor: hasHidden ? 'rgba(79, 70, 229, 0.28)' : 'rgba(15, 23, 42, 0.12)',
    };
  }, [resolveBaseColor]);

  // 树图只在 tree 视图构建；聚焦时沿路径展开并给目标非颜色选中标识（不重建 ECharts 实例）。
  const treeRootBase = useMemo(
    () => (view === 'tree' && graph?.nodes?.length
      ? buildNativeTree(graph.nodes, graph.edges || [], resolveBaseColor)
      : null),
    [view, graph, resolveBaseColor],
  );
  const nativeTreeRoot = useMemo(
    () => (treeRootBase && treeExpandTargetId ? focusTreeOnNode(treeRootBase, treeExpandTargetId) : treeRootBase),
    [treeRootBase, treeExpandTargetId],
  );

  const stopPolling = useCallback(() => {
    if (pollTimer.current) {
      clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  /**
   * 加载图谱（带请求序号，旧响应绝不覆盖新结果）。
   * 学情/班级叠加失败或未覆盖时回退公共课程概念图，并给出明确 fallback 提示；
   * 学生图谱不读取 days（days 只用于教师班级时间范围），days 变化不会触发重建。
   */
  const loadGraph = useCallback(async () => {
    const seq = ++graphRequestSeq.current;
    const commitNodes = (nodes: GraphNode[] | null) => {
      if (seq !== graphRequestSeq.current) return;
      setLoading(false);
      onGraphLoadedRef.current?.(nodes || []);
    };
    if (!subjectId) {
      setGraph(null);
      setLoading(false);
      setLoadError(null);
      setFallbackNotice(null);
      onGraphLoadedRef.current?.([]);
      return;
    }
    setLoading(true);
    setLoadError(null);
    setPopup(null);
    setFallbackNotice(null);
    const fallbackToPublic = async (notice: GraphFallbackNotice | null) => {
      try {
        const res = await getKnowledgeGraph(subjectId);
        if (seq !== graphRequestSeq.current) return;
        const data = res?.data ?? res;
        setRootCauses([]);
        setRecommendedChain([]);
        setHasHeatData(false);
        setColorMode('type');
        setFallbackNotice(notice);
        if (data?.nodes?.length) {
          setGraph({ nodes: data.nodes, edges: data.edges || [], stats: data.stats });
          commitNodes(data.nodes);
        } else {
          setGraph(null);
          // 没有图谱是合法的空状态（不是加载失败）：交给 graph-empty 明确呈现
          setLoadError(null);
          commitNodes([]);
        }
      } catch (error) {
        if (seq !== graphRequestSeq.current) return;
        const status = (error as { response?: { status?: number } } | null)?.response?.status;
        setGraph(null);
        setRootCauses([]);
        setRecommendedChain([]);
        setHasHeatData(false);
        setColorMode('type');
        setFallbackNotice(notice);
        if (status === 404) {
          // 课程概念图尚未生成（404）是合法空状态，不是加载失败：交给 graph-empty 明示
          setLoadError(null);
        } else {
          setLoadError('知识图谱加载失败：个人学情与课程概念图均无法读取，请检查网络后重试。');
        }
        commitNodes([]);
      }
    };
    try {
      if (effectiveMode === 'teacher' && classId) {
        let overlay: any = null;
        let overlayFailed = false;
        try {
          const res = await getClassAnalyticsGraph(classId, daysRef.current);
          if (seq !== graphRequestSeq.current) return;
          overlay = res?.data;
        } catch {
          overlayFailed = true;
        }
        if (seq !== graphRequestSeq.current) return;
        if (overlay?.exists && overlay.graph?.nodes?.length) {
          setGraph(overlay.graph);
          setRootCauses(overlay.root_causes || []);
          setRecommendedChain([]);
          const covered = (overlay.summary?.covered_nodes || 0) > 0;
          setHasHeatData(covered);
          setColorMode(covered ? 'heat' : 'type');
          setFallbackNotice(covered ? null : {
            kind: 'class_uncovered',
            title: '当前为课程概念图，班级学情暂不可用',
            description: '暂未匹配到带有效作答证据的节点；先按课程概念关系查看。',
          });
          commitNodes(overlay.graph.nodes);
          return;
        }
        await fallbackToPublic({
          kind: overlayFailed ? 'class_failed' : 'class_uncovered',
          title: '当前为课程概念图，班级学情暂不可用',
          description: overlayFailed
            ? '班级学情图谱加载失败，已回退到课程概念图。'
            : '班级学情图谱尚未生成或暂无可用节点，已回退到课程概念图。',
        });
        return;
      }
      if (effectiveMode === 'student') {
        const useTeacherStudentView = Boolean(teacherViewStudent && classId && studentId);
        let overlay: any = null;
        let overlayFailed = false;
        if (useTeacherStudentView || isLoggedIn()) {
          try {
            const res = useTeacherStudentView
              ? await getTeacherStudentGraph(classId as string, studentId as string)
              : await getStudentKnowledgeGraph(subjectId);
            if (seq !== graphRequestSeq.current) return;
            overlay = res?.data;
          } catch {
            overlayFailed = true;
          }
        }
        if (seq !== graphRequestSeq.current) return;
        if (overlay?.exists && overlay.graph?.nodes?.length) {
          setGraph(overlay.graph);
          setRootCauses(overlay.root_causes || []);
          setRecommendedChain(overlay.recommended_chain || []);
          const covered = (overlay.summary?.covered_nodes || 0) > 0;
          setHasHeatData(covered);
          setColorMode(covered ? 'heat' : 'type');
          setFallbackNotice(covered ? null : {
            kind: 'personal_uncovered',
            title: '当前为课程概念图，个人掌握暂不可用',
            description: useTeacherStudentView
              ? '该生暂无与图谱节点匹配的作答证据，先按课程概念关系查看。'
              : '暂无与图谱节点匹配的作答证据，先按课程概念关系查看。',
          });
          commitNodes(overlay.graph.nodes);
          return;
        }
        if (!useTeacherStudentView && !isLoggedIn()) {
          // 未登录访客没有个人学情：按概念图展示，不谎称『个人掌握暂不可用』
          await fallbackToPublic(null);
          return;
        }
        await fallbackToPublic({
          kind: overlayFailed ? 'personal_failed' : 'personal_unavailable',
          title: '当前为课程概念图，个人掌握暂不可用',
          description: overlayFailed
            ? '个人学情图谱加载失败，已回退到课程概念图。'
            : '尚未生成个人学情图谱或暂无可匹配证据，已回退到课程概念图。',
        });
        return;
      }
      // concept 模式：直接公共概念图
      await fallbackToPublic(null);
    } catch {
      if (seq !== graphRequestSeq.current) return;
      setGraph(null);
      setLoadError('知识图谱加载失败，请稍后重试。');
      commitNodes([]);
    }
  }, [subjectId, effectiveMode, classId, studentId, teacherViewStudent]);

  const handleAction = useCallback((action: KnowledgeGraphAction) => {
    setPopup(null);
    if (onAction) {
      onAction(action);
      return;
    }
    if (action.type === 'explain' || action.type === 'practice' || action.type === 'prereq'
      || action.type === 'review' || action.type === 'adaptive_quiz' || action.type === 'plan') {
      const qs = new URLSearchParams();
      qs.set('subject', subjectId);
      const kpName = action.kpName || action.label;
      if (kpName) qs.set('kp', kpName);
      if (action.nodeId) qs.set('node', action.nodeId);
      qs.set('action', action.type);
      navigate(`/student?${qs.toString()}`);
    }
  }, [navigate, onAction, subjectId]);

  const pollBuildStatus = useCallback(async () => {
    try {
      const res: any = await getKnowledgeGraphStatus(subjectId);
      const data = res?.data ?? res;
      const status = data?.status;
      if (status === 'success') {
        stopPolling();
        setBuilding(false);
        setProgress(null);
        message.success('知识图谱生成完成');
        loadGraph();
      } else if (status === 'failed') {
        stopPolling();
        setBuilding(false);
        setProgress(null);
        message.error(data?.message || '知识图谱生成失败，请重试');
      } else {
        const current = data?.processed_chunks;
        const total = data?.total_chunks;
        if (typeof current === 'number' && typeof total === 'number') {
          setProgress({ current, total });
        }
        pollTimer.current = setTimeout(pollBuildStatus, 2500);
      }
    } catch {
      stopPolling();
      setBuilding(false);
      setProgress(null);
      message.error('查询图谱生成状态失败，请刷新后重试');
    }
  }, [subjectId, loadGraph, stopPolling]);

  const handleBuild = async () => {
    setBuilding(true);
    setProgress(null);
    try {
      const res: any = await buildKnowledgeGraph(subjectId);
      const data = res?.data ?? res;
      const status = data?.status;
      if (status === 'queued' || status === 'building') {
        message.info('知识图谱生成任务已提交，正在后台生成...');
        pollTimer.current = setTimeout(pollBuildStatus, 2500);
      } else if (status === 'success') {
        setBuilding(false);
        message.success('知识图谱生成完成');
        loadGraph();
      } else if (status === 'failed') {
        setBuilding(false);
        message.error(data?.message || '知识图谱生成失败');
      } else {
        setBuilding(false);
        message.warning(data?.message || '任务未能提交，请稍后再试');
      }
    } catch (error: any) {
      setBuilding(false);
      const detail = error?.response?.data?.message
        || error?.response?.data?.detail
        || '提交知识图谱生成任务失败';
      if (error?.response?.status === 409) message.warning(detail);
      else message.error(detail);
    }
  };

  // 学生图谱的请求不读取 days：只有教师班级视图的时间范围变化才触发重载。
  const teacherDaysKey = effectiveMode === 'teacher' && classId ? days : null;
  useEffect(() => {
    loadGraph();
    return () => stopPolling();
  }, [loadGraph, refreshToken, teacherDaysKey, stopPolling]);

  const applyZoom = useCallback((factor: number) => {
    if (!chartInstance.current) return;
    const nextZoom = Math.max(0.3, Math.min(3.0, Number((currentZoomRef.current * factor).toFixed(2))));
    currentZoomRef.current = nextZoom;
    chartInstance.current.setOption({ series: [{ zoom: nextZoom }] });
  }, []);

  const resetViewport = useCallback(() => {
    if (!chartInstance.current) return;
    const defaultZoom = view === 'tree' ? 1 : chartLayout(visibleNodes.length, compact).initialZoom;
    currentZoomRef.current = defaultZoom;
    chartInstance.current.setOption({ series: [{ zoom: defaultZoom, center: undefined }] });
  }, [visibleNodes.length, compact, view]);

  const handleSearchLocate = useCallback((nodeId: string | undefined) => {
    if (!nodeId) {
      setFocusedNodeId(null);
      setTreeExpandTargetId(null);
      onNodeSelectRef.current?.(null);
      setPopup(null);
      return;
    }
    setTreeExpandTargetId(nodeId);
    selectNode(nodeId, { openPopup: true, offsetX: 2, offsetY: 2 });
  }, [selectNode]);

  // 实例生命周期与数据更新分离（FE-03）：此前渲染 effect 的 cleanup 会 dispose，
  // 任何展开/聚焦/配色变化都销毁重建整个 ECharts 实例。现在实例只在卸载/容器更换/
  // 数据清空时释放，数据变化只 setOption。
  useEffect(() => () => {
    chartInstance.current?.dispose();
    chartInstance.current = null;
  }, []);

  useEffect(() => {
    const ready = Boolean(chartRef.current && graph?.nodes?.length)
      && (view !== 'force' || visibleNodes.length > 0)
      && (view !== 'tree' || Boolean(nativeTreeRoot));
    if (!ready) {
      chartInstance.current?.dispose();
      chartInstance.current = null;
      return;
    }

    const delay = chartReady.current ? 0 : 120;
    const timer = setTimeout(() => {
      if (!chartRef.current) return;
      chartReady.current = true;

      // 容器 div 重新挂载（视图/学科切换）时旧实例绑定的是已脱离 DOM，必须重建
      if (chartInstance.current && chartInstance.current.getDom() !== chartRef.current) {
        chartInstance.current.dispose();
        chartInstance.current = null;
      }
      if (!chartInstance.current) {
        chartInstance.current = echarts.init(chartRef.current);
      }

      const maxWeight = Math.max(...visibleNodes.map((n) => n.weight || 1), 1);
      const minWeight = Math.min(...visibleNodes.map((n) => n.weight || 1), 1);
      const tooltip = {
        trigger: 'item' as const,
        backgroundColor: 'rgba(255, 255, 255, 0.96)',
        borderColor: '#e3e6eb',
        borderWidth: 1,
        textStyle: { color: '#182033', fontSize: 12 },
        formatter: (params: any) => {
          const dataObj = params.data || {};
          if (dataObj.isGroup) {
            return `<b>${dataObj.name}</b><br/><span style="color:#4f46e5">点击节点可展开 / 收起此分类分支</span>`;
          }
          const node = (dataObj.node || dataObj.value) as GraphNode | undefined;
          if (node?.label) {
            const lines = [`<b>${node.label}</b>${node.type ? ` <span style="color:#64748b">(${node.type})</span>` : ''}`];
            if (effectiveMode === 'student' && node.learning_state) {
              const s = node.learning_state;
              const displayStatus = resolveDisplayStatus(s);
              lines.push(displayStatus !== 'unassessed' && s.mastery_level != null
                ? `掌握：${displayStatusLabel(s)}（约 ${Math.round(s.mastery_level * 100)}%）`
                : `掌握：${displayStatusLabel(s) || '未评估'}（暂无掌握百分比）`);
            } else if (effectiveMode === 'teacher' && node.class_state) {
              const c = node.class_state;
              lines.push(c.attempt_count > 0 && c.wrong_rate != null
                ? `班级：${c.status_label}（错率 ${Math.round(c.wrong_rate * 100)}%，作答 ${c.attempt_count} 次）`
                : '班级：暂无作答');
            }
            if (view === 'force') {
              const hiddenN = hiddenCountOf(node.id);
              if (hiddenN > 0) {
                lines.push(`<span style="color:#4f46e5">还有 ${hiddenN} 个隐藏关联 · 双击逐层展开</span>`);
              }
              lines.push('<span style="color:#64748b">单击查看原文摘录与学习入口</span>');
            } else {
              if (dataObj.relation) {
                lines.push(`关系：${dataObj.relation}`);
              }
              if (dataObj.children?.length) {
                lines.push(`<span style="color:#4f46e5">含 ${dataObj.children.length} 个下级分支 · 单击展开/收起</span>`);
              }
              lines.push('<span style="color:#64748b">双击节点查看诊断与学习入口</span>');
            }
            return lines.join('<br/>');
          }
          if (params.dataType === 'edge') {
            const edge = params.data;
            const sLabel = visibleNodes.find((n) => n.id === edge.source)?.label || edge.source;
            const tLabel = visibleNodes.find((n) => n.id === edge.target)?.label || edge.target;
            return `${sLabel} —[${edge.relation}]→ ${tLabel}`;
          }
          return '';
        },
      };

      const layoutCfg = chartLayout(visibleNodes.length, compact);
      currentZoomRef.current = view === 'tree' ? 1 : layoutCfg.initialZoom;

      const option: echarts.EChartsOption = view === 'tree' && nativeTreeRoot
        ? {
            tooltip,
            animationDuration: 350,
            animationDurationUpdate: 350,
            series: [
              {
                type: 'tree' as const,
                data: [nativeTreeRoot as any],
                orient: 'LR',
                roam: true,
                zoom: 1,
                scaleLimit: { min: 0.4, max: 2.5 },
                top: '6%',
                bottom: '6%',
                left: '9%',
                right: '22%',
                edgeShape: 'curve',
                expandAndCollapse: true,
                initialTreeDepth: 1,
                lineStyle: {
                  color: '#cbd5e1',
                  width: 1.5,
                  curveness: 0.45,
                },
                label: {
                  position: 'top',
                  verticalAlign: 'middle',
                  align: 'center',
                  distance: 8,
                  fontSize: 12,
                  fontWeight: 500,
                  color: '#182033',
                  backgroundColor: 'rgba(255,255,255,0.88)',
                  padding: [2, 6],
                  borderRadius: 4,
                },
                leaves: {
                  label: {
                    position: 'right',
                    verticalAlign: 'middle',
                    align: 'left',
                    distance: 8,
                    fontSize: 12,
                    fontWeight: 400,
                    color: '#556074',
                    backgroundColor: 'rgba(255,255,255,0.88)',
                    padding: [2, 6],
                    borderRadius: 4,
                  },
                },
                emphasis: {
                  focus: 'descendant' as const,
                  itemStyle: {
                    borderColor: '#312e81',
                    borderWidth: 4,
                    shadowBlur: 16,
                    shadowColor: 'rgba(79, 70, 229, 0.55)',
                  },
                  label: { show: true, fontWeight: 700, color: '#312e81', backgroundColor: '#eef2ff' },
                  lineStyle: { color: '#6366f1', width: 2.2 },
                },
              },
            ],
          }
        : {
            tooltip,
            animationDuration: 300,
            series: [
              {
                type: 'graph' as const,
                layout: 'force' as const,
                roam: true,
                draggable: true,
                zoom: layoutCfg.initialZoom,
                scaleLimit: { min: 0.3, max: 3.0 },
                left: 30,
                right: 30,
                top: 24,
                bottom: 24,
                edgeSymbol: ['none', 'arrow'],
                edgeSymbolSize: [0, 6],
                autoCurveness: 0.14,
                data: visibleNodes.map((n) => {
                  const hiddenN = hiddenCountOf(n.id);
                  const isHub = n.id === hubId;
                  return {
                    id: n.id,
                    name: formatNodeLabel(n.label, isHub ? 10 : 7),
                    symbolSize: symbolSizeForWeight(n.weight, minWeight, maxWeight, isHub),
                    itemStyle: resolveForceNodeStyle(n, hiddenN > 0),
                    label: isHub
                      ? { fontSize: 13, fontWeight: 700, color: '#182033' }
                      : undefined,
                    node: n,
                    value: n,
                  };
                }) as any,
                links: visibleEdges.map((e) => ({
                  source: e.source,
                  target: e.target,
                  relation: e.relation,
                  value: e.weight || 1,
                  label: { show: false, formatter: e.relation, fontSize: 11, color: '#556074' },
                  lineStyle: { width: Math.min(2.8, 1.2 + (e.weight || 1) * 0.45) },
                })) as any,
                label: {
                  show: true,
                  position: 'bottom',
                  distance: 6,
                  fontSize: 11.5,
                  fontWeight: 500,
                  color: '#182033',
                  lineHeight: 15,
                  backgroundColor: 'rgba(255, 255, 255, 0.85)',
                  padding: [2, 5],
                  borderRadius: 4,
                },
                labelLayout: visibleNodes.length > 32
                  ? { hideOverlap: true, moveOverlap: 'shiftY' }
                  : { moveOverlap: 'shiftY' },
                edgeLabel: { show: false },
                lineStyle: { color: '#cbd5e1', opacity: 0.85 },
                force: {
                  initLayout: 'circular',
                  repulsion: layoutCfg.repulsion,
                  edgeLength: layoutCfg.edgeLength,
                  gravity: layoutCfg.gravity,
                  friction: 0.4,
                  layoutAnimation: false,
                },
                emphasis: {
                  focus: 'adjacency' as const,
                  scale: 1.26,
                  itemStyle: {
                    borderColor: '#312e81',
                    borderWidth: 4,
                    shadowBlur: 18,
                    shadowColor: 'rgba(79, 70, 229, 0.55)',
                  },
                  label: { show: true, fontWeight: 700, fontSize: 13, color: '#312e81', backgroundColor: '#eef2ff', padding: [3, 6], borderRadius: 4 },
                  edgeLabel: { show: true, fontSize: 11, color: '#4f46e5', backgroundColor: '#ffffff', padding: [1, 4], borderRadius: 3 },
                  lineStyle: { color: '#6366f1', opacity: 1, width: 2.2 },
                },
                blur: {
                  itemStyle: { opacity: 0.2 },
                  label: { opacity: 0.15 },
                  lineStyle: { opacity: 0.08 },
                },
              },
            ],
          };

      chartInstance.current.setOption(option, true);
      chartInstance.current.resize();
      // 新 option 会清空 emphasis 状态：重置索引后仅补一次 highlight（不重新 setOption）
      lastHighlightedRef.current = null;
      applyFocusHighlight();

      chartInstance.current.off('graphroam');
      chartInstance.current.on('graphroam', (params: any) => {
        if (typeof params?.zoom === 'number') {
          currentZoomRef.current = Math.max(0.3, Math.min(3.0, currentZoomRef.current * params.zoom));
        }
      });

      chartInstance.current.off('click');
      chartInstance.current.on('click', (params: any) => {
        const dataObj = params.data || {};
        if (dataObj.isGroup) return;
        const node = (dataObj.node || dataObj.value) as GraphNode | undefined;
        if (!node?.label) {
          setPopup(null);
          return;
        }
        const ev = params.event?.event || params.event;
        const offsetX = Number(ev?.offsetX ?? 24);
        const offsetY = Number(ev?.offsetY ?? 24);
        // 层级树视图里，有子节点的分支单击由 ECharts 原生展开/收起；仍同步选中并回调 onNodeSelect。
        if (view === 'tree' && dataObj.children?.length) {
          const target = graph?.nodes?.find((n) => n.id === node.id) || node;
          setFocusedNodeId(node.id);
          onNodeSelectRef.current?.(target);
          return;
        }
        if (view === 'force') setTreeExpandTargetId(node.id);
        selectNodeRef.current(node.id, {
          openPopup: !hidePopupRef.current,
          offsetX,
          offsetY,
        });
      });

      chartInstance.current.off('dblclick');
      chartInstance.current.on('dblclick', (params: any) => {
        const dataObj = params.data || {};
        if (dataObj.isGroup) return;
        const node = (dataObj.node || dataObj.value) as GraphNode | undefined;
        if (!node?.id) return;
        if (view === 'force') {
          expandNodeNeighbors(node.id);
        } else {
          selectNodeRef.current(node.id, {
            openPopup: !hidePopupRef.current,
            offsetX: Number((params.event?.event || params.event)?.offsetX ?? 24),
            offsetY: Number((params.event?.event || params.event)?.offsetY ?? 24),
          });
        }
      });
    }, delay);

    return () => {
      clearTimeout(timer);
    };
  }, [graph, visibleNodes, visibleEdges, hubId, view, nativeTreeRoot, colorMode, compact, effectiveMode, resolveForceNodeStyle, hiddenCountOf, expandNodeNeighbors, applyFocusHighlight]);

  useEffect(() => {
    const handleResize = () => chartInstance.current?.resize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const totalNodes = graph?.nodes?.length || 0;
  const shownNodes = visibleNodes.length;
  const chartHeight = view === 'tree' ? (compact ? 450 : 540) : chartLayout(visibleNodes.length, compact).height;

  const body = loading ? (
    <div style={{ padding: 24 }}>
      <SkeletonCard height={40} />
      <div style={{ height: 12 }} />
      <SkeletonCard height={260} />
    </div>
  ) : loadError ? (
    <div data-testid="graph-load-error" style={{ padding: '20px 4px' }}>
      <Alert
        type="error"
        showIcon
        message="知识图谱加载失败"
        description={loadError}
        action={(
          <Button size="small" icon={<ReloadOutlined />} onClick={() => void loadGraph()} data-testid="graph-load-retry">
            重试
          </Button>
        )}
      />
    </div>
  ) : !graph?.nodes?.length ? (
    <div data-testid="graph-empty">
      <Empty
        description={
          <div>
            <div>暂无知识图谱</div>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {fallbackNotice
                ? `${fallbackNotice.title}：${fallbackNotice.description}`
                : `点击右上角「生成知识图谱」后，可叠加${effectiveMode === 'teacher' ? '班级错题热力与前置溯因' : '个人掌握度热力、前置溯因与检索增强'}`}
            </Text>
          </div>
        }
        style={{ padding: 36 }}
      />
    </div>
  ) : (
    <>
      {fallbackNotice && (
        <div data-testid="graph-fallback-notice" style={{ marginBottom: 10 }}>
          <Alert type="info" showIcon message={fallbackNotice.title} description={fallbackNotice.description} />
        </div>
      )}
      {rootCauses.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 10 }}
          message={`图谱前置溯因（发现 ${rootCauses.length} 处前置薄弱链）`}
          description={
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              {rootCauses.slice(0, 2).map((rc) => {
                const firstPre = rc.weak_prerequisites?.[0]?.concept;
                const firstPreEntry = rc.weak_prerequisites?.[0];
                return (
                  <Space key={rc.concept} size={6} wrap>
                    <Text style={{ fontSize: 12 }}>{rc.summary}</Text>
                    {firstPre && (
                      <Button
                        size="small"
                        type="link"
                        style={{ padding: 0, height: 'auto' }}
                        onClick={() => handleAction(
                          effectiveMode === 'teacher'
                            ? { type: 'teacher_assign', label: firstPre, kpName: firstPre, kpId: prereqOwnKpId(firstPreEntry) }
                            : { type: 'prereq', label: firstPre, kpName: firstPre, kpId: prereqOwnKpId(firstPreEntry) },
                        )}
                      >
                        {effectiveMode === 'teacher' ? `给全班补练「${firstPre}」` : `先补前置「${firstPre}」`}
                      </Button>
                    )}
                  </Space>
                );
              })}
            </Space>
          }
        />
      )}

      {/* 推荐学习链是学生专属；教师查看学生视角只保留证据面板操作，不显示学生 plan / 学习链 */}
      {effectiveMode === 'student' && !teacherViewStudent && recommendedChain.length > 0 && (
        <div
          style={{
            marginBottom: 10,
            padding: '7px 12px',
            borderRadius: 8,
            background: 'var(--color-bg-subtle)',
            border: '1px solid var(--color-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <Space size={6} wrap>
            <Tag color="geekblue" style={{ margin: 0 }}>推荐攻克顺序</Tag>
            {recommendedChain.map((step, idx) => (
              <React.Fragment key={step.step_no}>
                {idx > 0 && <span style={{ color: '#94a3b8', fontSize: 11 }}>→</span>}
                <Tooltip title={`${step.reason}（点击执行：${step.action_label}）`}>
                  <Button
                    size="small"
                    type="text"
                    style={{ padding: '0 6px', height: 24, fontSize: 12 }}
                    onClick={() => handleAction({
                      type: toStudentGraphActionType(step.action),
                      label: step.concept,
                      kpName: step.concept,
                      kpId: step.knowledge_point_id || null,
                      nodeId: step.map_node_id || step.node_id || null,
                      graphNodeId: step.graph_node_id || null,
                    })}
                  >
                    <strong>{step.step_no}.{step.phase_label}</strong> {step.concept}
                  </Button>
                </Tooltip>
              </React.Fragment>
            ))}
          </Space>
          <Button
            size="small"
            type="link"
            style={{ padding: 0, height: 'auto' }}
            onClick={() => handleAction({
              type: 'plan',
              label: recommendedChain[0]?.concept || '',
              kpName: recommendedChain[0]?.concept || '',
              kpId: recommendedChain[0]?.knowledge_point_id || null,
              nodeId: recommendedChain[0]?.map_node_id || recommendedChain[0]?.node_id || null,
              graphNodeId: recommendedChain[0]?.graph_node_id || null,
            })}
          >
            生成 AI 规划 →
          </Button>
        </div>
      )}

      {/* 顶部控制条：视图 + 热力配色 + 渐进展开切换 + 搜索定位 + 缩放复位 */}
      <div className="kg-view-bar" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
        <Space size={8} wrap>
          <Segmented
            size="small"
            value={view}
            onChange={(next) => {
              setPopup(null);
              const nextView = next as GraphView;
              if (nextView === 'tree') setTreeExpandTargetId(focusedNodeId);
              setView(nextView);
            }}
            options={[
              { label: '关系网', value: 'force' },
              { label: '层级树', value: 'tree' },
            ]}
          />
          {effectiveMode !== 'concept' && (
            <Segmented
              size="small"
              value={colorMode}
              onChange={(next) => setColorMode(next as ColorMode)}
              options={[
                { label: effectiveMode === 'teacher' ? '班级热力' : '掌握热力', value: 'heat' },
                { label: '概念类型', value: 'type' },
              ]}
            />
          )}
          {view === 'force' && isLargeGraph && (
            <Segmented
              size="small"
              value={expandMode}
              onChange={(next) => {
                setPopup(null);
                const modeNext = next as ExpandMode;
                setExpandMode(modeNext);
                if (modeNext === 'focus') setExtraVisibleIds([]);
              }}
              options={[
                { label: <Space size={4}><CompressOutlined /><span>聚焦核心 ({shownNodes}/{totalNodes})</span></Space>, value: 'focus' },
                { label: <Space size={4}><ExpandOutlined /><span>展开全部 ({totalNodes})</span></Space>, value: 'all' },
              ]}
            />
          )}
        </Space>

        <Space size={6} wrap>
          <span data-testid="graph-search-select" style={{ display: 'inline-block' }}>
            <span data-testid="knowledge-graph-search" style={{ display: 'inline-block' }}>
              <Select
              size="small"
              showSearch
              allowClear
              placeholder="搜索定位概念…"
              style={{ width: 175 }}
              value={focusedNodeId || undefined}
              optionFilterProp="label"
              onChange={(val) => handleSearchLocate(val as string | undefined)}
                options={graph.nodes.map((n) => ({ value: n.id, label: n.label }))}
              />
            </span>
          </span>
          <Tooltip title="放大">
            <Button size="small" icon={<ZoomInOutlined />} onClick={() => applyZoom(1.22)} />
          </Tooltip>
          <Tooltip title="缩小">
            <Button size="small" icon={<ZoomOutOutlined />} onClick={() => applyZoom(0.82)} />
          </Tooltip>
          <Tooltip title="居中适配视野">
            <Button size="small" icon={<AimOutlined />} onClick={resetViewport}>适配</Button>
          </Tooltip>
        </Space>
      </div>

      <div className="kg-chart-wrap is-force" ref={chartWrapRef}>
        <div
          ref={chartRef}
          className="kg-chart"
          style={{ height: chartHeight }}
        />
        {popup && !hidePopup && (
          <NodePopup
            node={popup.node}
            left={popup.left}
            top={popup.top}
            effectiveMode={effectiveMode}
            teacherViewStudent={teacherViewStudent}
            showExpandBtn={view === 'force'}
            hiddenNeighborCount={hiddenCountOf(popup.node.id)}
            onExpandNeighbors={expandNodeNeighbors}
            onAction={handleAction}
            onClose={() => setPopup(null)}
          />
        )}
      </div>

      <div style={{ marginTop: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <Space size={6} wrap>
          {colorMode === 'heat' && effectiveMode === 'teacher'
            ? Object.entries(TEACHER_HEAT_META).map(([k, v]) => (
                <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--color-text-secondary)' }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: v.color }} />
                  {v.label}
                </span>
              ))
            : colorMode === 'heat' && effectiveMode === 'student'
              ? Object.entries(STUDENT_HEAT_META).map(([k, v]) => (
                  <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--color-text-secondary)' }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: v.color }} />
                    {v.label}
                  </span>
                ))
              : Object.entries(TYPE_COLORS)
                  .filter(([k]) => graph.nodes.some((n) => (n.type || '其他') === k))
                  .map(([type, color]) => (
                    <span key={type} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--color-text-secondary)' }}>
                      <span style={{ width: 8, height: 8, borderRadius: '50%', background: color }} />
                      {type}
                    </span>
                  ))}
        </Space>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {effectiveMode !== 'concept' && !hasHeatData && colorMode === 'heat'
            ? '尚无匹配到图谱节点的作答记录，完成练习后节点会自动按掌握情况着色'
            : view === 'tree'
              ? '单击分支节点可平滑展开/收起下级；单击叶子或双击分支查看诊断与学习入口'
              : isLargeGraph && expandMode === 'focus'
                ? '默认从核心主题连通展开；双击带光晕节点可逐层扩出关联，单击查看诊断'
                : '滚轮缩放、拖拽平移；单击节点查看诊断与学习入口，点「适配」回中'}
        </Text>
      </div>
    </>
  );

  const actions = (
    <Space>
      {building ? (
        <Button size="small" disabled icon={<Spin size="small" />}>
          {progress && progress.total > 0
            ? `正在抽取知识关系：${progress.current} / ${progress.total}`
            : '知识图谱生成中...'}
        </Button>
      ) : graph?.nodes?.length ? (
        <Popconfirm
          title="重新生成知识图谱会调用大模型，是否继续？"
          onConfirm={handleBuild}
          okText="生成"
          cancelText="取消"
        >
          <Button size="small" icon={<PlayCircleOutlined />}>重新生成</Button>
        </Popconfirm>
      ) : (
        <Popconfirm
          title="生成知识图谱需要调用大模型，是否继续？"
          onConfirm={handleBuild}
          okText="生成"
          cancelText="取消"
        >
          <Button size="small" type="primary" icon={<PlayCircleOutlined />}>生成知识图谱</Button>
        </Popconfirm>
      )}
      <Button size="small" icon={<ReloadOutlined />} onClick={loadGraph} loading={loading}>
        刷新
      </Button>
    </Space>
  );

  if (compact) {
    return (
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
          <Space size={6}>
            <ApiOutlined />
            <Text strong>知识图谱</Text>
            {graph?.stats && (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {view === 'force' && shownNodes < totalNodes ? `当前 ${shownNodes} / 共 ${totalNodes} 节点` : `${totalNodes} 节点`} · {graph.stats.edge_count} 边
              </Text>
            )}
          </Space>
          {actions}
        </div>
        {body}
      </div>
    );
  }

  return (
    <Card
      size="small"
      title={
        <Space>
          <ApiOutlined />
          {effectiveMode === 'teacher' ? '班级知识图谱热力视图' : '知识图谱（学情热力与概念关系）'}
          {graph?.stats && (
            <Text type="secondary" style={{ fontSize: 12 }}>
              {view === 'force' && shownNodes < totalNodes ? `聚焦 ${shownNodes} / 共 ${totalNodes} 节点` : `${totalNodes} 节点`} / {graph.stats.edge_count} 边
            </Text>
          )}
        </Space>
      }
      extra={actions}
    >
      {body}
    </Card>
  );
};

export default KnowledgeGraph;
