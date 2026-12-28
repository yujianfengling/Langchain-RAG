import apiClient from './axios';
import { ApiResponse } from '../types';

// ============ 类型定义（与后端阶段一接口一致） ============

export type TaskType = 'READ' | 'REVIEW' | 'QUIZ' | 'PRACTICE';
export type TaskStatus = 'TODO' | 'IN_PROGRESS' | 'COMPLETED';
export type TaskBucket = 'today' | 'todo' | 'completed' | 'overdue';

export interface StudentTask {
  id: string;
  plan_id: string;
  user_id?: string | null;
  subject_id?: string | null;
  knowledge_point: string | null;
  knowledge_point_id?: string | null;
  task_type: TaskType;
  title: string;
  description: string | null;
  priority: number;
  estimated_minutes: number;
  status: TaskStatus;
  planned_date?: string | null;
  original_planned_date?: string | null;
  defer_count?: number;
  source?: string | null;
  source_attempt_id?: string | null;
  assignment_id?: string | null;
  completed_at: string | null;
  actual_minutes: number | null;
  created_at: string;
  /** 后端计算：是否已逾期（只读，前端不自行判断） */
  overdue?: boolean;
  /** 测验任务是否已有真实作答（区分"完成"与"通过"） */
  has_attempt?: boolean;
  attempt_count?: number;
  correct_count?: number;
}

export interface TaskBuckets {
  today: StudentTask[];
  todo: StudentTask[];
  completed: StudentTask[];
  overdue: StudentTask[];
  counts: { today: number; todo: number; completed: number; overdue: number };
}

export interface QuizOption {
  id: string;
  text: string;
}

export interface ScoringPointLabel {
  id: string;
  label: string;
  full_score: number;
}

export interface QuestionTextbookSource {
  doc_id?: string;
  file_name?: string;
  page?: number;
  display_page?: number;
  printed_page?: string;
  snippet?: string;
}

/** 公开题目：不含标准答案（答案只能通过提交作答或显式查看答案获得） */
export interface PublicQuestion {
  id: string;
  question: string;
  type: 'single_choice' | 'judgement' | 'short_answer';
  options: QuizOption[];
  knowledge_point?: string | null;
  knowledge_point_id?: string | null;
  server_persisted?: boolean;
  /** 题目来源：knowledge_base|note|quiz(你的资料) / web_search(网络资料) / general_knowledge(AI 通用知识) */
  source?: string | null;
  /** 融合扩展（非答案元数据） */
  full_score?: number;
  scoring_point_labels?: ScoringPointLabel[];
  has_reference_steps?: boolean;
  hints?: string[];
  textbook_source?: QuestionTextbookSource | null;
}

export const ERROR_CAUSE_LABELS: Record<string, string> = {
  concept_confusion: '概念混淆',
  misread: '审题偏差',
  formula_recall: '公式记错',
  calculation: '计算失误',
  step_omission: '步骤遗漏',
  expression: '表达不规范',
};

export const ERROR_CAUSE_ADVICE: Record<string, string> = {
  concept_confusion: '容易混淆相近概念，建议回到知识图谱对比前置与易混概念的定义边界。',
  misread: '审题阶段容易漏条件或看反问法，建议作答前先划出已知量与限定词。',
  formula_recall: '公式记忆或适用条件不够稳固，建议结合推导过程和单位量纲做间隔复测。',
  calculation: '推导思路基本正确但代入计算易错，建议关键中间量分步书写并做量级验算。',
  step_omission: '容易漏写关键推导或边界讨论步骤，建议对照标准解析补齐检查清单。',
  expression: '理解要点但专业表述不够规范，建议用教材标准术语重述核心结论。',
};

export interface AttemptResult {
  attempt_id: string;
  question_id: string;
  knowledge_point?: string | null;
  knowledge_point_id?: string | null;
  is_correct: boolean | null;
  grade_status: 'graded' | 'ai_graded' | 'pending_self_eval' | 'self_evaluated' | string;
  /** AI 判分简答题的评判理由（grade_status=ai_graded 时有值） */
  ai_feedback?: string | null;
  user_answer?: string | null;
  user_answer_text?: string | null;
  correct_option_id?: string | null;
  correct_option_text?: string | null;
  reference_answer?: string | null;
  explanation?: string | null;
  attempt_no: number;
  attempt_kind?: 'independent' | 'review' | 'after_reveal';
  error_code?: string | null;
  error_label?: string | null;
  error_note?: string | null;
  created_at?: string;
  linkage?: any;
}

export interface WrongQuestion {
  question_id: string;
  subject_id?: string | null;
  question_type?: string | null;
  deleted?: boolean;
  source_channel?: 'teacher_assignment' | 'self_practice' | string;
  source_assignment_id?: string | null;
  stem: string;
  options: QuizOption[];
  knowledge_point?: string | null;
  knowledge_point_id?: string | null;
  user_answer?: string | null;
  user_answer_text?: string | null;
  correct_option_id?: string | null;
  correct_option_text?: string | null;
  explanation?: string | null;
  reference_answer?: string | null;
  last_attempt_at?: string;
  attempt_count?: number;
  /** 该题答案此前是否已被显式查看过（查看后后端会直接带上答案） */
  revealed?: boolean;
  /** 本次响应是否已包含答案与解析 */
  answers_included?: boolean;
  /** AI 判分简答题的评判理由（不泄露标准答案，可随列表下发） */
  ai_feedback?: string | null;
  /** 学生自报的错因（仅答错的题有值） */
  error_code?: string | null;
  error_label?: string | null;
  error_note?: string | null;
  /** 教师改判与评语（存在时展示给学生） */
  teacher_regraded?: boolean;
  teacher_reason?: string | null;
  teacher_graded_at?: string | null;
  textbook_source?: QuestionTextbookSource | null;
}

export interface ReviewTask {
  id: string;
  subject_id: string;
  knowledge_point_id: string;
  knowledge_point_name: string;
  due_date: string;
  status: string;
  reason?: string | null;
  merged_count?: number;
  created_at?: string;
  completed_at?: string | null;
}

/**
 * 读取侧「最新有效作答」视图（Design C）：
 * 当前掌握 = 独立作答锚点 + 每题最新一次有效复习；历史错误另计，用于复习与趋势。
 * 与 `mastery_level`（累计证据口径）并列下发，界面必须分别标注，不能混用。
 */
export interface MasteryLatestView {
  /** 无有效作答时为 null —— 必须显示"暂无有效作答"，不得显示 0 */
  latest_mastery_level: number | null;
  latest_evidence_count?: number;
  latest_independent_correct?: number;
  latest_independent_wrong?: number;
  /** 历史累计（用于复习与趋势，不计入当前掌握） */
  history_attempt_count?: number;
  history_wrong_count?: number;
  history_correct_count?: number;
  basis?: string;
  error?: string;
}

export interface MasteryPoint {
  knowledge_point: string;
  knowledge_point_id?: string | null;
  mastery_status: 'pending' | 'estimated' | string;
  /** 累计证据口径；待评估时为 null —— 前端必须显示"待评估"而不是 0 */
  mastery_level: number | null;
  evidence_count: number;
  independent_correct_count: number;
  independent_wrong_count: number;
  behavior_count: number;
  reason?: string | null;
  last_evidence_at?: string | null;
  last_behavior_at?: string | null;
  /** 读取侧最新证据视图；后端未提供（旧版本）时为 undefined */
  latest_view?: MasteryLatestView | null;
}

export interface LearningHome {
  today_tasks: StudentTask[];
  overdue_tasks: StudentTask[];
  todo_count: number;
  pending_reviews: ReviewTask[];
  wrong_questions: WrongQuestion[];
  wrong_count: number;
  recent_attempts: any[];
  quiz_stats: {
    total_attempts: number;
    correct: number;
    wrong: number;
    pending_self_eval: number;
    accuracy: number | null;
  };
  last_position: {
    knowledge_point?: string | null;
    knowledge_point_id?: string | null;
    subject_id?: string | null;
    question_id?: string | null;
    at?: string | null;
  } | null;
}

export interface LearningEvent {
  event_id: string;
  event_type: string;
  subject_id?: string | null;
  status: 'PENDING' | 'DONE' | 'FAILED';
  attempts: number;
  last_error?: string | null;
  payload: any;
  created_at: string;
  updated_at: string;
}

// ============ 学生首页与任务 ============

export const getHome = async (subjectId?: string): Promise<ApiResponse<LearningHome>> => {
  return apiClient.get('/student/home', { params: subjectId ? { subject_id: subjectId } : {} });
};

/** 任务视图：不传 bucket 返回四类聚合 */
export const getTasks = async (params?: { subject_id?: string; bucket?: TaskBucket })
  : Promise<ApiResponse<TaskBuckets | StudentTask[]>> => {
  return apiClient.get('/student/tasks', { params: params || {} });
};

/** 完成任务（幂等）；测验任务需先有真实作答 */
export const completeTask = async (taskId: string, actualMinutes?: number)
  : Promise<ApiResponse<any>> => {
  return apiClient.post(`/student/tasks/${taskId}/complete`,
    { actual_minutes: actualMinutes ?? null });
};

/** 调整任务计划日期（保留原日期与调整记录） */
export const rescheduleTask = async (taskId: string, newDate: string, reason?: string)
  : Promise<ApiResponse<StudentTask>> => {
  return apiClient.put(`/student/tasks/${taskId}/schedule`,
    { new_date: newDate, reason: reason || undefined });
};

export const getTaskAdjustments = async (taskId: string): Promise<ApiResponse<any[]>> => {
  return apiClient.get(`/student/tasks/${taskId}/adjustments`);
};

export interface KnowledgeTracingPoint {
  knowledge_point: string;
  p_known: number;
  attempts: number;
  correct_count: number;
  confidence: number;
  last_attempt_at?: string | null;
}

/** BKT 影子估计：只读，不改变现有掌握度 */
export const getKnowledgeTracing = async (subjectId: string, knowledgePoint?: string)
  : Promise<ApiResponse<{ points: KnowledgeTracingPoint[] }>> => {
  return apiClient.get('/student/knowledge-tracing', {
    params: { subject_id: subjectId, knowledge_point: knowledgePoint || undefined },
  });
};

/** 掌握情况（无证据的知识点为"待评估"，mastery_level 为 null） */
export const getMastery = async (subjectId: string)
  : Promise<ApiResponse<{ summary: any; points: MasteryPoint[] }>> => {
  return apiClient.get('/student/mastery', { params: { subject_id: subjectId } });
};

// ============ 统一学情反馈与个人知识图谱 ============

export interface PrerequisiteEntry {
  concept: string;
  depth: number;
  relation: string;
  relation_label: string;
  path: string[];
  mastery_level?: number | null;
  evidence_count?: number;
  wrong_count?: number;
  wrong_rate?: number | null;
  attempt_count?: number;
  enough_data?: boolean;
  kp_id?: string | null;
}

export interface PrerequisiteDiagnosis {
  target: string;
  matched_concept?: string | null;
  has_graph_links: boolean;
  root_cause_type: 'prerequisite_gap' | 'application_or_error' | 'unverified_prerequisite' | 'no_graph_link' | string;
  weak_prerequisites: PrerequisiteEntry[];
  unassessed_prerequisites: PrerequisiteEntry[];
  solid_prerequisites: PrerequisiteEntry[];
  downstream_concepts: string[];
  summary: string | null;
}

export type LearningDisplayStatus = 'unassessed' | 'weak' | 'forgetting' | 'developing' | 'mastered';

/** 知识点 → 图谱/学习路线的映射等级。ambiguous 必须让用户选择，不能静默取第一个。 */
export interface KnowledgeMatchCandidate {
  graph_node_id?: string | null;
  graph_node_label?: string;
  map_node_id?: string | null;
  label?: string;
  match_status?: string;
  score?: number;
}

export interface RecommendedLearningAction {
  type: 'explain' | 'practice' | 'prereq' | 'review' | 'adaptive_quiz' | 'plan' | string;
  label: string;
  concept: string;
  reason: string;
  knowledge_point_id?: string | null;
  graph_node_id?: string | null;
  map_node_id?: string | null;
  match_status?: string | null;
}

/** 学生/教师证据详情中的一条真实作答；学生响应不含标准答案与内部身份字段。 */
export interface KnowledgeEvidenceAttempt {
  attempt_id: string;
  question_id: string;
  stem: string;
  question_type?: string | null;
  knowledge_point_id?: string | null;
  knowledge_point_name?: string | null;
  created_at: string;
  attempt_no?: number | null;
  attempt_kind?: string | null;
  user_answer?: string | null;
  user_answer_text?: string | null;
  is_correct: boolean | null;
  grade_status?: string | null;
  result_status?: string | null;
  score?: number | null;
  full_score?: number | null;
  teacher_regraded?: boolean;
  original_is_correct?: boolean | null;
  teacher_is_correct?: boolean | null;
  teacher_reason?: string | null;
  teacher_graded_at?: string | null;
  ai_feedback?: string | null;
  student_steps?: string[] | null;
  error_code?: string | null;
  error_label?: string | null;
  error_note?: string | null;
  used_hint?: boolean;
  textbook_source?: {
    doc_id?: string | null;
    file_name?: string | null;
    page?: number | null;
    display_page?: number | null;
    printed_page?: string | number | null;
    snippet?: string | null;
    bbox?: number[] | null;
    image_width?: number | null;
    image_height?: number | null;
  } | null;
  counted_in_mastery?: boolean;
  latest_effective?: boolean;
  /** 仅教师证据接口下发（沿用教师查看原答卷权限）。 */
  correct_option_id?: string | null;
  correct_option_text?: string | null;
  reference_answer?: string | null;
  reference_steps?: string[] | null;
  scoring_points?: { id?: string; label?: string; full_score?: number; earned_score?: number; ok?: boolean }[] | null;
}

export interface KnowledgePointLink {
  knowledge_point_id: string;
  knowledge_point: string;
  mastery_level: number | null;
  evidence_count: number;
  correct_count: number;
  wrong_count: number;
  review_count?: number;
  review_correct_count?: number;
  review_wrong_count?: number;
  excluded_count?: number;
  mistake_count: number;
  display_status: LearningDisplayStatus | string;
  display_status_label: string;
  status_reason?: string;
  match_status?: string;
  is_unassessed: boolean;
}

export interface KnowledgeLearningState {
  display_status: LearningDisplayStatus | string;
  display_status_label: string;
  status_reason: string;
  long_term_confirmed?: boolean;
  mastery_level: number | null;
  evidence_count: number;
  correct_count: number;
  wrong_count: number;
  review_count?: number;
  review_correct_count?: number;
  review_wrong_count?: number;
  excluded_count?: number;
  after_reveal_count?: number;
  mistake_count: number;
  consolidated?: boolean;
  spaced_review?: boolean;
  first_correct_at?: string | null;
  last_correct_at?: string | null;
  last_evidence_at?: string | null;
  bkt_p_known?: number | null;
  bkt_confidence?: number | null;
  retrievability?: number | null;
  due_date?: string | null;
  overdue?: boolean;
  lapses?: number;
  knowledge_point_links?: KnowledgePointLink[];
  unassessed_children_count?: number;
  has_unassessed_children?: boolean;
  evidence_scope?: string;
}

export interface KnowledgeAttemptBreakdown {
  independent_count: number;
  independent_correct: number;
  independent_wrong: number;
  effective_review_count: number;
  review_correct: number;
  review_wrong: number;
  after_reveal_count: number;
  excluded_count: number;
  pending_count: number;
  total_attempts: number;
}

export interface KnowledgeErrorClinicCause {
  code: string;
  label: string;
  count: number;
  ratio: number;
  advice?: string | null;
}

export interface KnowledgeErrorClinic {
  total_wrong_attempts: number;
  tagged_wrong_attempts: number;
  untagged_wrong_attempts: number;
  top_cause?: KnowledgeErrorClinicCause | null;
  causes: KnowledgeErrorClinicCause[];
}

export interface KnowledgePointEvidence {
  subject_id: string;
  knowledge_point: { id: string; name: string };
  mapping: {
    graph_node_id?: string | null;
    graph_node_label?: string | null;
    match_status?: string | null;
    needs_confirmation?: boolean;
    graph_match_candidates?: KnowledgeMatchCandidate[];
    map_node_id?: string | null;
    map_match_status?: string | null;
    map_needs_confirmation?: boolean;
    map_match_candidates?: KnowledgeMatchCandidate[];
  };
  learning_state: KnowledgeLearningState;
  recommended_action?: RecommendedLearningAction | null;
  prerequisite_diagnosis?: PrerequisiteDiagnosis | null;
  attempts: KnowledgeEvidenceAttempt[];
  attempts_total: number;
  attempt_breakdown?: KnowledgeAttemptBreakdown | null;
  error_clinic?: KnowledgeErrorClinic | null;
  wrong_questions: {
    question_id: string;
    stem: string;
    error_code?: string | null;
    error_label?: string | null;
    error_note?: string | null;
    last_attempt_at?: string | null;
    textbook_source?: {
      doc_id?: string | null;
      file_name?: string | null;
      page?: number | null;
      display_page?: number | null;
      printed_page?: string | number | null;
      snippet?: string | null;
      bbox?: number[] | null;
    } | null;
  }[];
  practice_feedback?: PracticePretestFeedbackItem[];
  statistics_scope?: Record<string, unknown>;
  sources?: string[];
}

export interface StudentFeedbackPoint {
  knowledge_point_id?: string | null;
  knowledge_point: string;
  stage: 'weak' | 'forgetting' | 'developing' | 'consolidated' | 'pending' | string;
  stage_label: string;
  mastery_level: number | null;
  evidence_count: number;
  correct_count: number;
  wrong_count: number;
  review_count?: number;
  review_correct_count?: number;
  review_wrong_count?: number;
  excluded_count?: number;
  consolidated: boolean;
  spaced_review: boolean;
  bkt_p_known: number | null;
  bkt_confidence: number | null;
  retrievability: number | null;
  due_date: string | null;
  lapses: number;
  prerequisite_diagnosis?: PrerequisiteDiagnosis | null;
  display_status?: LearningDisplayStatus | string;
  display_status_label?: string;
  status_reason?: string;
  long_term_confirmed?: boolean;
  evidence_scope?: string;
  mistake_count?: number;
  first_correct_at?: string | null;
  last_correct_at?: string | null;
  last_evidence_at?: string | null;
  graph_node_id?: string | null;
  graph_node_label?: string | null;
  match_status?: string | null;
  needs_confirmation?: boolean;
  graph_match_candidates?: KnowledgeMatchCandidate[];
  map_node_id?: string | null;
  map_match_status?: string | null;
  map_needs_confirmation?: boolean;
  map_match_candidates?: KnowledgeMatchCandidate[];
  recent_evidence?: KnowledgeEvidenceAttempt[];
  recommended_action?: RecommendedLearningAction | null;
}

export interface ForgettingAlert {
  knowledge_point_id?: string | null;
  knowledge_point: string;
  retrievability: number | null;
  due_date: string | null;
  overdue: boolean;
  lapses: number;
  reps: number;
  stability?: number | null;
}

export interface ErrorCauseStat {
  code: string;
  label: string;
  count: number;
  ratio: number;
  advice?: string;
}

export interface TeacherFeedbackItem {
  attempt_id: string;
  question_id: string;
  stem: string;
  knowledge_point: string;
  user_answer?: string | null;
  user_answer_text?: string | null;
  original_is_correct: boolean | null;
  teacher_is_correct: boolean;
  teacher_reason: string;
  teacher_graded_at?: string | null;
}

export interface LearningChainStep {
  step_no: number;
  phase: 'prereq' | 'weak_core' | 'forgetting_review' | 'next_unlock' | string;
  phase_label: string;
  concept: string;
  node_id?: string | null;
  action: 'prereq' | 'adaptive_quiz' | 'review' | 'explain' | 'practice' | string;
  action_label: string;
  reason: string;
  unlocks_count?: number;
  mastery_level?: number | null;
  target_error_cause?: string | null;
  graph_node_id?: string | null;
  map_node_id?: string | null;
  knowledge_point_id?: string | null;
  match_status?: string | null;
}

export interface ProfileAdaptation {
  applied: boolean;
  difficulty_tier?: string;
  tier_label?: string;
  summary?: string;
  targeted_error_causes?: string[];
  weak_prerequisites?: string[];
  graph_neighbors?: string[];
  mastery_level?: number | null;
}

export interface StudentFeedbackSummary {
  subject_id: string;
  days: number;
  generated_at: string;
  headline: string;
  /** 后端确定的当前最优先知识点（按统一展示状态排序后的首个完整档案点）；主卡「在图谱中查看」使用它。 */
  priority_target?: StudentFeedbackPoint | null;
  next_action: {
    kind: string;
    label: string;
    concept: string;
    reason: string;
    knowledge_point_id?: string | null;
    graph_node_id?: string | null;
    map_node_id?: string | null;
    match_status?: string | null;
    focus_knowledge_point_id?: string | null;
    focus_graph_node_id?: string | null;
    focus_map_node_id?: string | null;
  } | null;
  learning_chain?: LearningChainStep[];
  summary: any;
  knowledge_points: StudentFeedbackPoint[];
  root_causes: {
    knowledge_point: string;
    mastery_level: number | null;
    wrong_count: number;
    weak_prerequisites: PrerequisiteEntry[];
    summary: string;
  }[];
  forgetting_alerts: ForgettingAlert[];
  error_causes: ErrorCauseStat[];
  error_cause_total: number;
  progress: {
    recent_7d: { attempts: number; correct: number; wrong: number; accuracy: number | null };
    previous_7d: { attempts: number; correct: number; wrong: number; accuracy: number | null };
    accuracy_delta: number | null;
    recovered_questions: number;
    recovered_kps: string[];
    daily_trend: { date: string; attempts: number; correct: number; wrong: number; accuracy: number | null }[];
  };
  teacher_feedback: TeacherFeedbackItem[];
  practice_pretest_feedback?: PracticePretestFeedbackItem[];
  has_knowledge_graph: boolean;
  display_summary?: {
    total_points: number;
    evaluated_points: number;
    unassessed_points: number;
    distribution: { mastered: number; developing: number; weak: number; forgetting: number; unassessed: number };
  };
  statistics_scope?: {
    mastery: string;
    mastery_label: string;
    recent?: { days: number; label: string };
    note?: string;
  };
}

export interface PracticePretestFeedbackItem {
  id: string;
  course_title?: string | null;
  knowledge_point_name?: string | null;
  judge_kind: string;
  supports?: string | null;
  follow_up?: string | null;
  created_at?: string | null;
  is_formal_score: false;
}

export interface StudentGraphOverlay {
  exists: boolean;
  subject_id: string;
  graph: { nodes: StudentGraphNode[]; edges: any[]; stats?: any } | null;
  summary: {
    total_nodes: number;
    covered_nodes: number;
    weak_count: number;
    developing_count: number;
    mastered_count: number;
    forgetting_count: number;
    unassessed_count: number;
  };
  root_causes: {
    concept: string;
    mastery_level: number;
    wrong_count: number;
    weak_prerequisites: PrerequisiteEntry[];
    summary: string;
  }[];
  recommended_chain?: LearningChainStep[];
}

export interface StudentGraphNode {
  id: string;
  label: string;
  type?: string;
  weight?: number;
  content?: string;
  source?: string;
  excerpts?: any[];
  learning_state?: StudentNodeLearningState;
}

export interface StudentNodeLearningState extends KnowledgeLearningState {
  status: string;
  status_label: string;
  matched_kps?: string[];
  map_node_id?: string | null;
  unlocks_count?: number;
  downstream_concepts?: string[];
  prerequisite_diagnosis?: PrerequisiteDiagnosis | null;
}

export const getStudentFeedback = async (subjectId: string, days = 30)
  : Promise<ApiResponse<StudentFeedbackSummary>> => {
  return apiClient.get('/student/feedback', { params: { subject_id: subjectId, days } });
};

export const getStudentKnowledgeGraph = async (subjectId: string)
  : Promise<ApiResponse<StudentGraphOverlay>> => {
  return apiClient.get('/student/knowledge-graph', { params: { subject_id: subjectId } });
};

/** 选中知识点（图谱节点）时按需读取真实作答证据；学生只能读本人、只读接口。 */
export const getStudentKnowledgePointEvidence = async (
  knowledgePointId: string,
  subjectId: string,
  limit = 10,
): Promise<ApiResponse<KnowledgePointEvidence>> => {
  return apiClient.get(
    `/student/knowledge-points/${encodeURIComponent(knowledgePointId)}/evidence`,
    { params: { subject_id: subjectId, limit } },
  );
};

// ============ 自测作答 ============

/**
 * 提交作答：只提交所选项 ID，对错由后端依据题库标准答案判定。
 * client_token 用于幂等（同一题同一次提交重复请求只计一次）。
 */
export const submitAnswer = async (payload: {
  question_id: string;
  user_answer?: string | null;
  subject_id?: string;
  client_token?: string;
  source_task_id?: string;
  conversation_id?: string;
  duration_sec?: number;
  used_hint?: boolean;
  student_steps?: string[];
}): Promise<ApiResponse<AttemptResult>> => {
  return apiClient.post('/quiz/answer', payload);
};

/** 查看答案（此后该题的作答不计入独立掌握证据） */
export const revealAnswer = async (questionId: string)
  : Promise<ApiResponse<{
    question_id: string;
    correct_option_id?: string | null;
    correct_option_text?: string | null;
    reference_answer?: string | null;
    explanation?: string | null;
  }>> => {
  return apiClient.post(`/quiz/reveal/${questionId}`);
};

/** 记录学生自报的错因（只允许自己的、答错的作答；不改变判分与掌握度） */
export const reportErrorCause = async (attemptId: string, code: string, note?: string)
  : Promise<ApiResponse<{ attempt_id: string; error_code: string; error_label: string; error_note?: string | null }>> => {
  return apiClient.post(`/quiz/attempts/${attemptId}/error-cause`, { code, note });
};

/** 基于原题生成一道同知识点的变式题（答案不下发） */
export const generateVariant = async (questionId: string, subjectId?: string)
  : Promise<ApiResponse<{ question: PublicQuestion; source?: string; evidence_count?: number; variant_of?: string }>> => {
  return apiClient.post('/quiz/variant', { question_id: questionId, subject_id: subjectId });
};

/** 简答题自评（明确标记为自评，不伪装客观判分） */
export const selfEvaluate = async (attemptId: string, isCorrect: boolean)
  : Promise<ApiResponse<any>> => {
  return apiClient.post('/quiz/self-evaluate', { attempt_id: attemptId, is_correct: isCorrect });
};

export const getAttempts = async (params?: { subject_id?: string; question_id?: string; limit?: number })
  : Promise<ApiResponse<any[]>> => {
  return apiClient.get('/quiz/attempts', { params: params || {} });
};

export const getWrongQuestions = async (subjectId?: string): Promise<ApiResponse<WrongQuestion[]>> => {
  return apiClient.get('/quiz/wrong', { params: subjectId ? { subject_id: subjectId } : {} });
};

/** 错题答案与解析。注意：后端会登记"已查看答案"，
 *  该题之后的作答将记为 after_reveal、不计入独立掌握证据。 */
export const getWrongQuestionDetail = async (questionId: string)
  : Promise<ApiResponse<{
    question_id: string;
    stem: string;
    question_type?: string;
    options?: QuizOption[];
    knowledge_point?: string | null;
    user_answer?: string | null;
    user_answer_text?: string | null;
    correct_option_id?: string | null;
    correct_option_text?: string | null;
    reference_answer?: string | null;
    explanation?: string | null;
    revealed: boolean;
    reveal_recorded: boolean;
    note?: string;
  }>> => {
  return apiClient.get(`/quiz/wrong/${questionId}`);
};

export const getQuizStats = async (subjectId?: string): Promise<ApiResponse<any>> => {
  return apiClient.get('/quiz/stats', { params: subjectId ? { subject_id: subjectId } : {} });
};

export const getReviews = async (params?: { subject_id?: string; status?: string })
  : Promise<ApiResponse<ReviewTask[]>> => {
  return apiClient.get('/quiz/reviews', { params: params || {} });
};

// ============ 联动事件（可追溯 / 失败重试） ============

export const getLearningEvents = async (params?: { subject_id?: string; status?: string; limit?: number })
  : Promise<ApiResponse<LearningEvent[]>> => {
  return apiClient.get('/student/learning-events', { params: params || {} });
};

export const retryLearningEvents = async (limit = 50): Promise<ApiResponse<any>> => {
  return apiClient.post('/student/learning-events/retry', null, { params: { limit } });
};
