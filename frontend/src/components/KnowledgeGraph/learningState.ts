import type {
  KnowledgeLearningState,
  KnowledgePointLink,
  LearningDisplayStatus,
} from '../../api/student';

/**
 * 学情展示状态的共享呈现层（唯一业务判定仍在后端 mastery_service，本文件不计算阈值）。
 * 这里只做三件事：
 * 1) 把后端 display_status / 旧 stage / 旧 status 归一为同一套展示键；
 * 2) 提供与个人学情档案、知识图谱热力一致的颜色/文案；
 * 3) 为知识图谱节点选择『主知识点』时给出稳定、可解释的顺序。
 */

export interface DisplayStatusMeta {
  key: LearningDisplayStatus;
  label: string;
  color: string;
  bg: string;
  border: string;
  text: string;
}

export const DISPLAY_STATUS_META: Record<LearningDisplayStatus, DisplayStatusMeta> = {
  weak: { key: 'weak', label: '优先巩固', color: '#ef4444', bg: '#fef2f2', border: '#fecaca', text: '#b91c1c' },
  forgetting: { key: 'forgetting', label: '待复习', color: '#f59e0b', bg: '#fffbeb', border: '#fde68a', text: '#92400e' },
  developing: { key: 'developing', label: '巩固中', color: '#6366f1', bg: '#eef2ff', border: '#c7d2fe', text: '#4338ca' },
  mastered: { key: 'mastered', label: '已巩固', color: '#10b981', bg: '#ecfdf5', border: '#a7f3d0', text: '#047857' },
  unassessed: { key: 'unassessed', label: '未评估', color: '#737d8f', bg: '#f7f8fa', border: '#e3e6eb', text: '#556074' },
};

/** 档案 stage（pending|weak|forgetting|developing|consolidated）→ 统一展示键 */
const STAGE_TO_DISPLAY: Record<string, LearningDisplayStatus> = {
  pending: 'unassessed',
  consolidated: 'mastered',
  weak: 'weak',
  forgetting: 'forgetting',
  developing: 'developing',
  unassessed: 'unassessed',
  mastered: 'mastered',
};

export type DisplayStatusSource = {
  display_status?: string | null;
  display_status_label?: string | null;
  stage?: string | null;
  status?: string | null;
} | null | undefined;

/** 优先使用后端 display_status；旧数据才回退 stage/status。未知值一律按未评估，绝不伪装已掌握。 */
export function normalizeDisplayStatus(status?: string | null): LearningDisplayStatus {
  if (!status) return 'unassessed';
  if (status in DISPLAY_STATUS_META) return status as LearningDisplayStatus;
  return STAGE_TO_DISPLAY[status] || 'unassessed';
}

export function resolveDisplayStatus(source?: DisplayStatusSource): LearningDisplayStatus {
  if (!source) return 'unassessed';
  return normalizeDisplayStatus(source.display_status || source.stage || source.status);
}

export function displayStatusMeta(status?: string | null): DisplayStatusMeta {
  return DISPLAY_STATUS_META[normalizeDisplayStatus(status)];
}

export function displayStatusLabel(source?: DisplayStatusSource): string {
  if (source?.display_status_label) return source.display_status_label;
  return displayStatusMeta(resolveDisplayStatus(source)).label;
}

export function linkDisplayStatus(link?: KnowledgePointLink | null): LearningDisplayStatus {
  if (!link) return 'unassessed';
  if (link.is_unassessed) return 'unassessed';
  return normalizeDisplayStatus(link.display_status);
}

export function linkStatusMeta(link?: KnowledgePointLink | null): DisplayStatusMeta {
  return displayStatusMeta(linkDisplayStatus(link));
}

/** 节点上真实贡献的知识点链路（后端 learning_state.knowledge_point_links）；缺失时回退空数组 */
export function getKnowledgePointLinks(
  state?: Pick<KnowledgeLearningState, 'knowledge_point_links'> | null,
): KnowledgePointLink[] {
  return Array.isArray(state?.knowledge_point_links) ? state.knowledge_point_links : [];
}

/**
 * 节点的『主知识点』：仅用于图谱节点级动作与默认证据面板选择。
 * 顺序：优先已评估且最需要先处理的（weak → forgetting → developing → mastered），
 * 全未评估时取第一个；不改变后端返回的 links 顺序本身。
 */
export function pickPrimaryKnowledgePointLink(links?: KnowledgePointLink[] | null): KnowledgePointLink | null {
  const list = links || [];
  if (!list.length) return null;
  const rank: Record<string, number> = { weak: 0, forgetting: 1, developing: 2, mastered: 3, unassessed: 4 };
  let best = list[0];
  let bestRank = rank[linkDisplayStatus(best)] ?? 9;
  for (const item of list.slice(1)) {
    const r = rank[linkDisplayStatus(item)] ?? 9;
    if (r < bestRank) { best = item; bestRank = r; }
  }
  return best;
}

export function formatMasteryPercent(value?: number | null): string | null {
  if (value == null || Number.isNaN(value)) return null;
  return `${Math.round(value * 100)}%`;
}

/** 严格映射等级（match_status）→ 给用户看的诚实说明；contained 仅是候选，待确认，不视为已覆盖。 */
export const MATCH_STATUS_LABEL: Record<string, string> = {
  explicit: '显式匹配',
  exact: '精确匹配',
  normalized: '归一化匹配',
  alias: '别名匹配',
  contained: '包含匹配（候选，待确认）',
  ambiguous: '存在歧义',
  stale_mapping: '原绑定节点已失效',
  unmatched: '未匹配',
};

export function matchStatusLabel(status?: string | null): string {
  if (!status) return '未提供';
  return MATCH_STATUS_LABEL[status] || status;
}

/** 只有这些已确认等级才视为『图已覆盖该知识点』；contained 仅为弱候选，不自动绑定。 */
export function isGraphCoveredStatus(status?: string | null): boolean {
  return status === 'explicit' || status === 'exact' || status === 'normalized' || status === 'alias';
}

export function isGraphCandidateStatus(status?: string | null): boolean {
  return status === 'contained';
}

export default DISPLAY_STATUS_META;
