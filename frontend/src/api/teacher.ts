import apiClient from './axios';
import { dedupRequest } from '../utils/dedup';
import { ApiResponse } from '../types';
import type {
  KnowledgeLearningState,
  KnowledgeMatchCandidate,
  KnowledgePointEvidence,
} from './student';

/**
 * 教师端接口封装（2026-09-26）
 *
 * 说明：
 * - 权限**全部由后端判定**，前端这里的任何判断只影响展示，不构成安全边界。
 * - 后端失败返回非 2xx，`error.response.data.message` 是可直接展示的中文原因，
 *   `error.response.data.error_type` 为机器可读类型（forbidden / not_found / conflict 等）。
 * - axios 拦截器已把 `response.data` 拆出来，因此这里的返回值就是
 *   `{ success, data, message }` 结构。
 */

/** ==================== 通用 ==================== */

export type MaterialVisibility = 'students' | 'teacher_only';
export type AssignmentType = 'quiz' | 'task';
export type PlanStatus = 'draft' | 'published';

/** 统一的错误描述（不吞掉后端给的中文原因） */
export interface ApiFailure {
  status: number | null;
  message: string;
  errorType: string | null;
}

export const describeTeacherError = (e: unknown, fallback = '请求失败，请稍后重试'): ApiFailure => {
  const err = e as {
    response?: { status?: number; data?: { message?: string; error_type?: string } };
    message?: string;
  };
  return {
    status: err?.response?.status ?? null,
    message: err?.response?.data?.message || err?.message || fallback,
    errorType: err?.response?.data?.error_type ?? null,
  };
};

/** 是否为权限不足（403，例如"你不是该课程的授课教师"） */
export const isForbiddenError = (e: unknown): boolean => describeTeacherError(e).status === 403;

/**
 * 下载类接口（responseType: 'blob'）失败时，错误体也是 Blob，
 * 需要先读文本再解析，才能拿到后端的中文原因（而不是笼统的 status code）。
 */
export const describeBlobError = async (e: unknown, fallback = '请求失败，请稍后重试'): Promise<string> => {
  const data = (e as { response?: { data?: unknown } })?.response?.data;
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    try {
      const parsed = JSON.parse(await data.text()) as { message?: string };
      if (parsed?.message) return parsed.message;
    } catch {
      /* 非 JSON：退回通用描述 */
    }
  }
  return describeTeacherError(e, fallback).message;
};

/** ==================== 工作台 ==================== */

export type DashboardCourse = TeacherCourse;

export interface PendingLessonPlan {
  plan_id: string;
  title: string;
  course_id: string;
  course_title: string;
  updated_at: string;
}

export interface PublishedAssignmentBrief {
  assignment_id: string;
  title: string;
  course_id: string;
  course_title: string;
  class_name: string | null;
  due_date: string | null;
  published_at: string | null;
}

export interface FocusKnowledgePoint {
  class_id: string;
  class_name: string;
  course_id: string;
  course_title: string;
  knowledge_point_id: string | null;
  knowledge_point: string | null;
  wrong_count: number | null;
  attempt_count: number | null;
  wrong_rate: number | null;
  enough_data: boolean | null;
  range?: { start: string; end: string };
}

export interface TeacherDashboard {
  role: string;
  courses: DashboardCourse[];
  pending_lesson_plans: PendingLessonPlan[];
  published_assignments: PublishedAssignmentBrief[];
  focus_knowledge_points: FocusKnowledgePoint[];
}

export const getTeacherDashboard = async (): Promise<ApiResponse<TeacherDashboard>> =>
  apiClient.get('/teacher/dashboard');

/** ==================== 课程 ==================== */

export interface TeacherCourse {
  id: string;
  title: string;
  description?: string | null;
  subject_id: string;
  status?: string;
  owner_user_id?: string;
  created_at?: string;
  updated_at?: string;
  class_count?: number;
  student_count?: number;
  material_count?: number;
  draft_plan_count?: number;
  published_plan_count?: number;
  draft_assignment_count?: number;
  published_assignment_count?: number;
}

export interface KnowledgeBaseStatus {
  subject_id: string;
  /** false 时表示知识库不可用，界面必须展示 error 原因 */
  available: boolean;
  stats?: Record<string, unknown> | null;
  document_count: number;
  error?: string | null;
}

export interface TeacherClass {
  id: string;
  course_id: string;
  name: string;
  join_code: string;
  status: string;
  member_count?: number;
  created_by?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CourseMaterial {
  id: string;
  course_id?: string;
  subject_id?: string;
  filename: string;
  size_bytes: number | null;
  status: string;
  error_message?: string | null;
  visibility: MaterialVisibility | string;
  uploaded_by?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CourseCounts {
  classes: number;
  students: number;
  materials: number;
  draft_plans: number;
  published_plans: number;
  draft_assignments: number;
  published_assignments: number;
}

export interface TeacherCourseDetail extends TeacherCourse {
  my_role: string;
  classes: TeacherClass[];
  materials: CourseMaterial[];
  lesson_plans: LessonPlan[];
  assignments: Assignment[];
  knowledge_base: KnowledgeBaseStatus;
  counts: CourseCounts;
}

export interface CreateCourseRequest {
  title: string;
  description?: string;
  subject_name?: string;
}

export const createCourse = async (data: CreateCourseRequest): Promise<ApiResponse<TeacherCourse>> =>
  apiClient.post('/teacher/courses', data);

// 在途去重：CourseContext 与教师页同拍各拉一次时共享请求
export const listTeacherCourses = async (): Promise<ApiResponse<{ courses: TeacherCourse[] }>> =>
  dedupRequest('teacher-courses', () => apiClient.get('/teacher/courses'));

export const getCourseDetail = async (courseId: string): Promise<ApiResponse<TeacherCourseDetail>> =>
  apiClient.get(`/teacher/courses/${courseId}`);

export const updateCourse = async (
  courseId: string,
  data: { title?: string; description?: string; status?: 'active' | 'archived' },
): Promise<ApiResponse<TeacherCourse>> => apiClient.patch(`/teacher/courses/${courseId}`, data);

/** ==================== 班级与成员 ==================== */

export interface ClassMember {
  member_id: string;
  user_id: string;
  display_name: string;
  username?: string | null;
  status: 'active' | 'left' | 'removed' | string;
  joined_at: string;
  left_at?: string | null;
  removed_at?: string | null;
}

export interface MemberEvent {
  event_type: string;
  user_id: string;
  created_at: string;
  detail?: Record<string, unknown> | null;
}

export interface ClassMembersResult {
  class: TeacherClass;
  members: ClassMember[];
  active_count: number;
  events: MemberEvent[];
}

export const createClass = async (courseId: string, name: string): Promise<ApiResponse<TeacherClass>> =>
  apiClient.post(`/teacher/courses/${courseId}/classes`, { name });

export const listClasses = async (courseId: string): Promise<ApiResponse<{ classes: TeacherClass[] }>> =>
  apiClient.get(`/teacher/courses/${courseId}/classes`);

export const listClassMembers = async (classId: string): Promise<ApiResponse<ClassMembersResult>> =>
  apiClient.get(`/teacher/classes/${classId}/members`);

/** 重置邀请码（旧码立即失效） */
export const resetClassJoinCode = async (classId: string): Promise<ApiResponse<TeacherClass>> =>
  apiClient.post(`/teacher/classes/${classId}/reset-code`);

/** 把学生移出班级（保留历史记录） */
export const removeClassMember = async (
  classId: string,
  memberId: string,
  reason?: string,
): Promise<ApiResponse<ClassMember>> =>
  apiClient.post(`/teacher/classes/${classId}/members/${memberId}/remove`, null, {
    params: reason ? { reason } : {},
  });

/** ==================== 课程资料 ==================== */

export const uploadCourseMaterial = async (
  courseId: string,
  file: File,
  visibility: MaterialVisibility = 'students',
): Promise<ApiResponse<CourseMaterial & {
  kb: KnowledgeBaseStatus;
  /** 上传后自动构建知识库的结果（attempted=false 表示未触发；失败必须如实展示） */
  kb_rebuild?: { attempted: boolean; ok: boolean | null; error: string | null };
}>> => {
  const form = new FormData();
  form.append('file', file);
  return apiClient.post(`/teacher/courses/${courseId}/materials`, form, {
    params: { visibility },
    // 必须显式声明：axios 实例默认 Content-Type 为 application/json，
    // 会把 FormData 序列化成 JSON；声明为 multipart 后由浏览器补 boundary。
    headers: { 'Content-Type': 'multipart/form-data' },
  });
};

export interface MaterialListResult {
  materials: CourseMaterial[];
  knowledge_base: KnowledgeBaseStatus;
}

export const listCourseMaterials = async (courseId: string): Promise<ApiResponse<MaterialListResult>> =>
  apiClient.get(`/teacher/courses/${courseId}/materials`);

export interface DeleteMaterialResult {
  material_id: string;
  deleted_file?: boolean;
  file_error?: string;
  rebuild?: Record<string, unknown> | null;
  rebuild_error?: string;
}

export const deleteCourseMaterial = async (
  materialId: string,
  courseId: string,
): Promise<ApiResponse<DeleteMaterialResult>> =>
  apiClient.delete(`/teacher/materials/${materialId}`, { params: { course_id: courseId } });

export const setMaterialVisibility = async (
  materialId: string,
  courseId: string,
  visibility: MaterialVisibility,
): Promise<ApiResponse<CourseMaterial>> =>
  apiClient.post(`/teacher/materials/${materialId}/visibility`, { visibility }, {
    params: { course_id: courseId },
  });

export interface RebuildKnowledgeResult {
  /** false 表示重建失败，必须把 error 如实展示给教师 */
  ok: boolean;
  result?: Record<string, unknown> | null;
  error?: string | null;
  kb: KnowledgeBaseStatus;
}

export const rebuildCourseKnowledge = async (
  courseId: string,
): Promise<ApiResponse<RebuildKnowledgeResult>> =>
  apiClient.post(`/teacher/courses/${courseId}/knowledge/rebuild`);

export interface PageIndexDocState {
  doc_id: string;
  file_name: string;
  total_pages: number;
  indexed_pages: number;
  covered_to: number;
  truncated: boolean;
  uncovered_from?: number | null;
  uncovered_pages: number;
  updated_at?: string | null;
}

export interface PageIndexActiveTask {
  file_name: string;
  doc_id: string;
  done: number;
  total: number;
  page: number;
  stage?: string;
  updated_at?: string;
}

export interface PageIndexStatus {
  subject_id: string;
  pages: number;
  documents: number;
  updated_at?: string | null;
  document_details: PageIndexDocState[];
  active: PageIndexActiveTask[];
}

export const getSubjectPageIndexStatus = async (
  subjectId: string,
): Promise<ApiResponse<PageIndexStatus>> =>
  apiClient.get(`/knowledge/${encodeURIComponent(subjectId)}/pages/status`);

export const buildSubjectPageIndex = async (
  subjectId: string,
  opts: { force?: boolean; docId?: string; pageFrom?: number; background?: boolean } = {},
): Promise<ApiResponse<Record<string, unknown>>> =>
  apiClient.post(`/knowledge/${encodeURIComponent(subjectId)}/pages/build`, null, {
    params: {
      force: opts.force ?? false,
      doc_id: opts.docId || undefined,
      page_from: opts.pageFrom ?? 1,
      background: opts.background ?? true,
    },
  });

/** ==================== 教案 ==================== */

export interface PlanStep {
  name: string;
  minutes: number | null;
  content: string;
  materials?: string[];
}

export interface PlanQA {
  question: string;
  answer: string;
}

export interface LessonPlanContent {
  title: string;
  objectives: string[];
  key_points: string[];
  difficulties: string[];
  steps: PlanStep[];
  examples: PlanQA[];
  homework: PlanQA[];
  evidence_note: string;
}

export interface PlanEvidence {
  file_name?: string | null;
  page?: number | null;
  type?: string | null;
  source?: string | null;
  /** 真实原文片段（检索命中时由后端给出），用于教师核对依据 */
  snippet?: string | null;
  /** 章节/小节（资料里有才给） */
  section?: string | null;
}

export interface PlanClassSummary {
  available: boolean;
  reason?: string | null;
  used?: boolean;
}

export interface LessonPlan {
  id: string;
  course_id: string;
  class_id?: string | null;
  title: string;
  topic?: string | null;
  hours?: number | null;
  status: PlanStatus | string;
  current_version?: number;
  published_version?: number | null;
  published_at?: string | null;
  /** 当前读取到的版本号 */
  version?: number;
  version_count?: number;
  version_note?: string | null;
  version_created_at?: string | null;
  content: LessonPlanContent;
  evidence?: PlanEvidence[];
  ai_generated?: boolean;
  ai_model?: string | null;
  /** true 表示生成时课程资料不足（界面必须明确提示） */
  insufficient_evidence?: boolean;
  created_at?: string;
  updated_at?: string;
  class_summary?: PlanClassSummary;
}

export interface PlanVersion {
  version: number;
  ai_generated: boolean;
  ai_model?: string | null;
  insufficient_evidence: boolean;
  note?: string | null;
  edited_by?: string | null;
  created_at: string;
  content: LessonPlanContent;
  evidence: PlanEvidence[];
}

export interface GeneratePlanRequest {
  topic: string;
  hours?: number;
  objectives?: string;
  class_id?: string;
  material_ids?: string[];
  model?: string;
  title?: string;
}

export const generateLessonPlan = async (
  courseId: string,
  data: GeneratePlanRequest,
): Promise<ApiResponse<LessonPlan>> =>
  apiClient.post(`/teacher/courses/${courseId}/lesson-plans/generate`, data);

export const createLessonPlan = async (
  courseId: string,
  data: { title: string; topic?: string; hours?: number; class_id?: string; content?: Partial<LessonPlanContent> },
): Promise<ApiResponse<LessonPlan>> => apiClient.post(`/teacher/courses/${courseId}/lesson-plans`, data);

export const listLessonPlans = async (
  courseId: string,
  status?: PlanStatus,
): Promise<ApiResponse<{ lesson_plans: LessonPlan[] }>> =>
  apiClient.get(`/teacher/courses/${courseId}/lesson-plans`, { params: status ? { status } : {} });

export const getLessonPlan = async (
  planId: string,
  version?: number,
): Promise<ApiResponse<LessonPlan>> =>
  apiClient.get(`/teacher/lesson-plans/${planId}`, { params: version ? { version } : {} });

/** 保存为**新版本**（历史版本保留，不会被覆盖） */
export const updateLessonPlan = async (
  planId: string,
  data: {
    content: LessonPlanContent;
    title?: string;
    topic?: string;
    hours?: number;
    class_id?: string;
    note?: string;
  },
): Promise<ApiResponse<LessonPlan>> => apiClient.put(`/teacher/lesson-plans/${planId}`, data);

export const listLessonPlanVersions = async (
  planId: string,
): Promise<ApiResponse<{ plan: LessonPlan; versions: PlanVersion[] }>> =>
  apiClient.get(`/teacher/lesson-plans/${planId}/versions`);

export const publishLessonPlan = async (planId: string): Promise<ApiResponse<LessonPlan>> =>
  apiClient.post(`/teacher/lesson-plans/${planId}/publish`);

export const previewLessonPlan = async (
  planId: string,
  version?: number,
): Promise<ApiResponse<{ markdown: string; plan: LessonPlan }>> =>
  apiClient.get(`/teacher/lesson-plans/${planId}/preview`, {
    params: version ? { version } : {},
  });

/** 导出 Markdown 文件流（拦截器已把 response.data 拆出，这里直接是 Blob） */
export const exportLessonPlan = async (planId: string, version?: number): Promise<Blob> =>
  apiClient.get(`/teacher/lesson-plans/${planId}/export`, {
    params: version ? { version } : {},
    responseType: 'blob',
  }) as unknown as Promise<Blob>;

/** ==================== 作业 / 练习 ==================== */

export interface AssignmentQuestion {
  id: string;
  /** 后端公开题目字段：question（题干）/ type（题型） */
  question?: string;
  type?: string;
  /** 兼容 question_type / stem 命名 */
  question_type?: string;
  stem?: string;
  options?: { id: string; text: string }[];
  knowledge_point?: string | null;
  knowledge_point_id?: string | null;
  /** 题目**依据来源**：knowledge_base / note / quiz / web_search / general_knowledge（2026-10-04） */
  source?: string | null;
  source_label?: string | null;
  /** 题目**渠道**：teacher_assignment（教师作业）等；与"依据来源"分开表达 */
  channel?: string | null;
  channel_label?: string | null;
}

export interface PublishStats {
  published: boolean;
  student_count?: number;
  task_completed_count?: number;
  answered_student_count?: number;
  question_count?: number;
}

export interface Assignment {
  id: string;
  course_id: string;
  class_id: string;
  title: string;
  description?: string | null;
  assign_type: AssignmentType | string;
  status: 'draft' | 'published' | 'closed' | string;
  due_date?: string | null;
  estimated_minutes?: number | null;
  knowledge_points?: string[];
  question_count?: number;
  questions?: AssignmentQuestion[];
  publish_stats?: PublishStats;
  created_at?: string;
  published_at?: string | null;
}

export interface CreateAssignmentRequest {
  class_id: string;
  title: string;
  description?: string;
  assign_type: AssignmentType;
  knowledge_points?: string[];
  due_date?: string;
  estimated_minutes?: number;
  question_ids?: string[];
}

export const createAssignment = async (
  courseId: string,
  data: CreateAssignmentRequest,
): Promise<ApiResponse<Assignment>> => apiClient.post(`/teacher/courses/${courseId}/assignments`, data);

export interface GenerateQuestionsResult {
  /** 渠道（教师作业等）；与「依据」分开下发，2026-10-04 */
  channel?: string | null;
  channel_label?: string | null;
  /** 依据来源：knowledge_base / note / quiz / web_search / general_knowledge */
  source?: string | null;
  source_label?: string | null;

  questions: AssignmentQuestion[];
  question_ids: string[];
  requested: number;
  generated: number;
  /** 知识点归属确定的**有效**题数（"全部待确认"时 valid_count=0，不算定向出题成功） */
  valid_count?: number;
  /** 归属待确认的题数（保留题目与作答，但不计入知识点掌握度） */
  pending_count?: number;
  /** 有效题为 0 或存在待确认时的明确说明（含不足原因与下一步建议） */
  warning?: string | null;
  retryable?: boolean;
  knowledge_points_used?: string[];
  knowledge_point: string | null;
  evidence: PlanEvidence[];
  model: string;
}

/** AI 出题（返回的题目**不含标准答案**，这是刻意的） */
export const generateAssignmentQuestions = async (
  courseId: string,
  data: { assignment_id?: string; knowledge_points?: string[]; count: number; model?: string },
): Promise<ApiResponse<GenerateQuestionsResult>> =>
  apiClient.post(`/teacher/courses/${courseId}/assignments/generate-questions`, data);

export const listAssignments = async (
  courseId: string,
  classId?: string,
): Promise<ApiResponse<{ assignments: Assignment[] }>> =>
  apiClient.get(`/teacher/courses/${courseId}/assignments`, {
    params: classId ? { class_id: classId } : {},
  });

export const updateAssignment = async (
  assignmentId: string,
  data: Partial<Omit<CreateAssignmentRequest, 'class_id' | 'assign_type'>>,
): Promise<ApiResponse<Assignment>> => apiClient.put(`/teacher/assignments/${assignmentId}`, data);

export interface PublishAssignmentResult {
  assignment: Assignment;
  already_published: boolean;
  created: { user_id: string; task_id?: string }[];
  skipped: { user_id: string; task_id?: string }[];
  failed: { user_id: string; reason: string }[];
  student_count?: number;
}

export const publishAssignment = async (
  assignmentId: string,
): Promise<ApiResponse<PublishAssignmentResult>> =>
  apiClient.post(`/teacher/assignments/${assignmentId}/publish`);

export const closeAssignment = async (assignmentId: string): Promise<ApiResponse<Assignment>> =>
  apiClient.post(`/teacher/assignments/${assignmentId}/close`);

/** ==================== 学情分析 ==================== */

export interface AnalyticsRange {
  start: string;
  end: string;
}

export interface ParticipationStats {
  student_count: number;
  answered_student_count: number;
  attempt_count: number;
  graded_count?: number;
  attempt_student_ratio: number | null;
  source?: string;
}

export interface TaskCompletionStats {
  total: number;
  completed: number;
  ratio: number | null;
  source?: string;
}

export interface KnowledgePointStat {
  knowledge_point_id: string | null;
  knowledge_point: string;
  attempt_count: number;
  wrong_count: number;
  student_count: number;
  wrong_rate: number | null;
  earned_score?: number;
  full_score?: number;
  score_rate?: number | null;
  valid_zero_count?: number;
  pending_count?: number;
  status_label?: string;
  enough_data: boolean;
  source?: string;
}

export interface OptionDistributionItem {
  option_id: string;
  text: string;
  count: number;
  ratio: number;
}

export interface ClassErrorCause {
  code: string;
  label: string;
  count: number;
  ratio: number;
}

export interface StudentTierRow {
  user_id: string;
  display_name: string;
  attempt_count: number;
  wrong_count: number;
  wrong_rate: number | null;
  weak_kp_count: number;
  tier: 'needs_attention' | 'consolidating' | 'on_track' | 'inactive' | string;
  tier_label: string;
}

export interface StudentTiersData {
  counts: {
    needs_attention: number;
    consolidating: number;
    on_track: number;
    inactive: number;
  };
  labels?: Record<string, string>;
  students: StudentTierRow[];
}

export interface ClassPrerequisiteAlert {
  knowledge_point: string;
  knowledge_point_id?: string | null;
  wrong_rate: number | null;
  wrong_count: number;
  weak_prerequisites: {
    concept: string;
    depth: number;
    relation: string;
    relation_label: string;
    path: string[];
    wrong_rate?: number | null;
    attempt_count?: number;
    wrong_count?: number;
    kp_id?: string | null;
  }[];
  summary: string;
}

export interface WrongQuestionStat {
  question_id: string;
  stem?: string | null;
  /** 兼容 question 命名 */
  question?: string | null;
  question_type?: string | null;
  type?: string | null;
  options?: { id: string; text: string }[] | null;
  option_distribution?: OptionDistributionItem[];
  attempt_count: number;
  wrong_count: number;
  student_count?: number;
  wrong_rate: number | null;
  earned_score?: number;
  full_score?: number;
  score_rate?: number | null;
  knowledge_point?: string | null;
}

export interface ScoreSummary {
  earned_score: number;
  full_score: number;
  score_rate: number | null;
  valid_score_count: number;
  valid_zero_count: number;
  pending_count: number;
  unanswered_count: number;
  not_in_scope_count: number;
  basis?: string;
}

export interface ScoreBandItem {
  band: string;
  count: number;
}

export interface RankingRow {
  rank: number | null;
  user_id: string;
  display_name: string;
  score: number;
  full_score: number;
  score_rate: number | null;
  valid_count: number;
  zero_count: number;
  pending_count: number;
  unanswered_count: number;
  first_attempt_id?: string | null;
  first_question_id?: string | null;
  status: string;
}

export interface AssignmentBrief {
  id: string;
  title: string;
  status: string;
  purpose?: string;
  due_date?: string | null;
  published_at?: string | null;
  question_count: number;
  knowledge_points?: string[];
}

export interface AssignmentTrendItem {
  assignment_id: string;
  title: string;
  purpose?: string;
  date: string;
  score_rate: number | null;
  earned_score: number;
  full_score: number;
  answered_students: number;
  question_count: number;
}

export interface TrendPoint {
  date: string;
  attempt_count: number;
  wrong_count: number;
  student_count: number;
  wrong_rate: number | null;
}

export interface ClassAnalytics {
  class_id?: string;
  class_name: string;
  course_id?: string;
  course_title: string;
  subject_id?: string;
  assignment_id?: string | null;
  selected_assignment?: AssignmentBrief | null;
  assignment_list?: AssignmentBrief[];
  assignment_trends?: AssignmentTrendItem[];
  score_summary?: ScoreSummary;
  score_bands?: ScoreBandItem[];
  ranking?: RankingRow[];
  range: AnalyticsRange;
  generated_at: string;
  sources?: string[];
  enough_data: boolean;
  insufficient_reason: string | null;
  headline?: string | null;
  participation: ParticipationStats;
  task_completion: TaskCompletionStats | null;
  knowledge_points: KnowledgePointStat[];
  weak_knowledge_points?: KnowledgePointStat[];
  wrong_questions?: WrongQuestionStat[];
  error_causes?: ClassErrorCause[];
  student_tiers?: StudentTiersData;
  prerequisite_alerts?: ClassPrerequisiteAlert[];
  trend: TrendPoint[];
  thresholds?: { min_attempts: number; min_students: number };
}

export const getClassAnalytics = async (
  classId: string,
  days: number,
  assignmentId?: string,
): Promise<ApiResponse<ClassAnalytics>> =>
  apiClient.get(`/teacher/classes/${classId}/analytics`, {
    params: assignmentId ? { days, assignment_id: assignmentId } : { days },
  });

export interface QuestionStudentRow {
  user_id: string;
  display_name: string;
  attempt_id: string | null;
  result_status: string;
  result_status_label: string;
  score: number | null;
  full_score: number;
  effective_is_correct: boolean | null;
  grade_status?: string | null;
  user_answer?: string | null;
  has_steps: boolean;
  has_scoring_detail: boolean;
  teacher_regraded?: boolean;
  created_at?: string | null;
}

export interface QuestionStudentsResult {
  class_id: string;
  question_id: string;
  stem?: string | null;
  question_type?: string | null;
  knowledge_point_name?: string | null;
  full_score: number;
  students: QuestionStudentRow[];
  sources?: string[];
}

export const getQuestionStudents = async (
  classId: string,
  questionId: string,
  days = 30,
  assignmentId?: string,
): Promise<ApiResponse<QuestionStudentsResult>> =>
  apiClient.get(
    `/teacher/classes/${encodeURIComponent(classId)}/analytics/questions/${encodeURIComponent(questionId)}/students`,
    { params: assignmentId ? { days, assignment_id: assignmentId } : { days } },
  );

export interface ClassCompareCell {
  rate: number | null;
  status: string;
  valid_attempts: number;
  score: number;
  max_score: number;
  common: { rate: number; score: number; full: number; events: number; items: number } | null;
}

export interface ClassCompareRow {
  id: string;
  name: string;
  cells: Record<string, ClassCompareCell | undefined>;
}

export interface ClassCompareResult {
  course_id: string;
  scope: 'all' | 'common';
  range: AnalyticsRange;
  class_a: { id: string; name: string; student_count: number };
  class_b: { id: string; name: string; student_count: number };
  common_question_count: number;
  rows: ClassCompareRow[];
  sources?: string[];
}

export const compareClasses = async (
  courseId: string,
  classAId: string,
  classBId: string,
  scope: 'all' | 'common' = 'all',
  days = 30,
  assignmentId?: string,
): Promise<ApiResponse<ClassCompareResult>> =>
  apiClient.get(`/teacher/courses/${encodeURIComponent(courseId)}/analytics/compare`, {
    params: {
      class_a_id: classAId,
      class_b_id: classBId,
      scope,
      days,
      ...(assignmentId ? { assignment_id: assignmentId } : {}),
    },
  });

export interface LivePretestRecord {
  id: string;
  course_id: string;
  class_id: string;
  teacher_id: string;
  student_id: string;
  assignment_id?: string | null;
  knowledge_point_id?: string | null;
  knowledge_point_name?: string | null;
  question_id?: string | null;
  original_question_id?: string | null;
  original_attempt_id?: string | null;
  intermediate_expr?: string | null;
  combined_expr?: string | null;
  final_expr?: string | null;
  judge_kind: string;
  diffs: string[];
  supports?: string | null;
  follow_up?: string | null;
  created_at: string;
}

export interface StudentProfileDetail {
  class: { id: string; name: string };
  course: { id: string; title: string; subject_id: string };
  student: { user_id: string; display_name: string };
  range: AnalyticsRange;
  assignment_id?: string | null;
  summary: {
    earned_score: number;
    full_score: number;
    score_rate: number | null;
    pending_count: number;
    finding_count: number;
    practice_count: number;
    separation_note: string;
  };
  knowledge_points: {
    knowledge_point_id: string | null;
    knowledge_point: string;
    earned_score: number;
    full_score: number;
    score_rate: number | null;
    valid_count: number;
    zero_count: number;
    pending_count: number;
    status: string;
    first_attempt_id?: string | null;
    display_status?: string | null;
    display_status_label?: string | null;
    status_reason?: string | null;
    learning_state?: KnowledgeLearningState | null;
    graph_node_id?: string | null;
    graph_node_label?: string | null;
    match_status?: string | null;
    graph_match_candidates?: KnowledgeMatchCandidate[];
    map_node_id?: string | null;
    map_match_status?: string | null;
  }[];
  findings: {
    attempt_id: string;
    question_id: string;
    knowledge_point: string;
    score: number | null;
    full_score: number;
    result_status: string;
    has_steps: boolean;
    created_at?: string | null;
  }[];
  history: {
    assignment_id: string;
    title: string;
    purpose: string;
    date: string;
    question_count: number;
    student_score: number;
    student_full: number;
    student_rate: number | null;
    unanswered_count: number;
    pending_count: number;
    class_rate: number | null;
    knowledge_points: string[];
  }[];
  next_actions: string[];
  practice_records: LivePretestRecord[];
  sources?: string[];
  statistics_scope?: {
    formal_assignment?: { assignment_id?: string | null; days?: number; label?: string };
    mastery?: { scope?: string; label?: string; note?: string; assignment_independent?: boolean };
    note?: string;
  };
}

export const getStudentProfile = async (
  classId: string,
  studentId: string,
  days = 30,
  assignmentId?: string,
): Promise<ApiResponse<StudentProfileDetail>> =>
  apiClient.get(
    `/teacher/classes/${encodeURIComponent(classId)}/students/${encodeURIComponent(studentId)}/profile`,
    { params: assignmentId ? { days, assignment_id: assignmentId } : { days } },
  );

export interface ReviewPlanItem {
  question_id: string;
  stem: string;
  question_type?: string | null;
  knowledge_point_id?: string | null;
  knowledge_point: string;
  full_score: number;
  lost_student_count: number;
  lost_students: { user_id: string; display_name: string }[];
  lost_point_count: number;
  lost_points_sample?: {
    student_id: string; student_name: string; point_id: string;
    label: string; earned_score: number; full_score: number;
  }[];
  score_rate: number | null;
  pending_student_count: number;
  unobserved_student_count: number;
  live_evidence_count: number;
  live_wrong_count: number;
  rationale?: string;
  defer_reason?: string;
  textbook_source?: {
    doc_id?: string; file_name?: string; page?: number;
    display_page?: number; snippet?: string; printed_page?: string;
  } | null;
}

export interface ReviewPlanRecord {
  id: string;
  course_id: string;
  class_id: string;
  assignment_id?: string | null;
  knowledge_points: string[];
  strategy: 'common' | 'pretest' | string;
  budget: number;
  days?: number;
  status: 'draft' | 'published' | string;
  published_assignment_id?: string | null;
  created_at?: string;
  plan: {
    strategy: string;
    strategy_label: string;
    budget: number;
    range: AnalyticsRange;
    live_evidence_included: boolean;
    live_evidence_count: number;
    priority_items: ReviewPlanItem[];
    deferred_items: ReviewPlanItem[];
    observation_pretests: {
      user_id: string; display_name: string;
      valid_question_count: number; reason: string;
    }[];
    naive_comparison: {
      question_id: string; knowledge_point: string; lost_student_count: number;
    }[];
    workload: {
      priority_questions: number;
      deferred_questions: number;
      lecture_student_tasks: number;
      pretest_observation_students: number;
      note: string;
    };
    enough_data: boolean;
    honest_note: string;
  };
}

export const generateReviewPlan = async (
  classId: string,
  payload: {
    assignment_id?: string;
    knowledge_points?: string[];
    strategy: 'common' | 'pretest';
    budget: number;
    days?: number;
    include_live_evidence?: boolean;
  },
): Promise<ApiResponse<ReviewPlanRecord>> =>
  apiClient.post(`/teacher/classes/${encodeURIComponent(classId)}/review-plans`, payload);

export const listReviewPlans = async (
  classId: string,
  limit = 20,
): Promise<ApiResponse<{ plans: ReviewPlanRecord[] }>> =>
  apiClient.get(`/teacher/classes/${encodeURIComponent(classId)}/review-plans`, { params: { limit } });

export interface CourseKpMappingItem {
  knowledge_point_id: string;
  knowledge_point: string;
  match_status: string;
  graph_node_id: string | null;
  graph_node_label: string | null;
  needs_confirmation: boolean;
  is_bound: boolean;
  is_explicit: boolean;
  stale_mapping?: boolean;
  stale_graph_node_id?: string | null;
  stale_graph_node_label?: string | null;
  candidates: { graph_node_id?: string | null; graph_node_label?: string; label?: string; match_status?: string; score?: number }[];
}

export interface CourseKpMappingOverview {
  subject_id: string;
  has_graph: boolean;
  nodes: { id: string; label: string; type?: string }[];
  items: CourseKpMappingItem[];
  summary: {
    total: number;
    bound: number;
    pending_confirmation: number;
    unmatched: number;
    actionable: number;
  };
}

export const getCourseKpMappings = async (
  courseId: string,
): Promise<ApiResponse<CourseKpMappingOverview>> =>
  apiClient.get(`/teacher/courses/${encodeURIComponent(courseId)}/kp-mappings`);

export const bindCourseKpMapping = async (
  courseId: string,
  payload: { kp_id: string; graph_node_id: string | null },
): Promise<ApiResponse<any>> =>
  apiClient.post(`/teacher/courses/${encodeURIComponent(courseId)}/kp-mappings`, payload);

export const publishReviewPlan = async (
  planId: string,
  payload: {
    title?: string;
    due_date?: string;
    estimated_minutes?: number;
    include_deferred?: boolean;
    target_student_ids?: string[];
  } = {},
): Promise<ApiResponse<{ review_plan: ReviewPlanRecord; assignment: Assignment; already_published: boolean }>> =>
  apiClient.post(`/teacher/review-plans/${encodeURIComponent(planId)}/publish`, payload);

export const recordLivePretest = async (
  classId: string,
  payload: {
    student_id: string;
    judge_kind: string;
    assignment_id?: string;
    knowledge_point_id?: string | null;
    knowledge_point_name?: string | null;
    question_id?: string | null;
    original_question_id?: string | null;
    original_attempt_id?: string | null;
    intermediate_expr?: string;
    combined_expr?: string;
    final_expr?: string;
    diffs?: string[];
    supports?: string;
    follow_up?: string;
  },
): Promise<ApiResponse<LivePretestRecord>> =>
  apiClient.post(`/teacher/classes/${encodeURIComponent(classId)}/live-pretests`, payload);

export const listLivePretests = async (
  classId: string,
  studentId?: string,
  knowledgePointId?: string,
): Promise<ApiResponse<{ records: LivePretestRecord[] }>> =>
  apiClient.get(`/teacher/classes/${encodeURIComponent(classId)}/live-pretests`, {
    params: {
      ...(studentId ? { student_id: studentId } : {}),
      ...(knowledgePointId ? { knowledge_point_id: knowledgePointId } : {}),
    },
  });

/** ==================== 结构化题库管理（2026-12-20） ==================== */

export interface ScoringPointDef {
  id: string;
  label: string;
  full_score: number;
}

export interface TextbookSourceMeta {
  doc_id?: string;
  file_name?: string;
  page?: number;
  display_page?: number;
  printed_page?: string;
  snippet?: string;
}

export interface QuestionBankListItem {
  id: string;
  question: string;
  type: 'single_choice' | 'judgement' | 'short_answer' | string;
  options: { id: string; text: string }[];
  knowledge_point_id?: string | null;
  knowledge_point: string;
  full_score: number;
  scoring_point_count: number;
  has_reference_steps: boolean;
  hint_count: number;
  textbook_source?: TextbookSourceMeta | null;
  source?: string | null;
  version: number;
  created_at: string;
  attempt_count: number;
  assignment_ref_count: number;
  has_published_ref: boolean;
  grading_locked: boolean;
}

export interface QuestionConstraints {
  attempt_count: number;
  has_attempts: boolean;
  referenced_assignments: { id: string; title: string; status: string; class_id: string }[];
  assignment_ref_count: number;
  has_published_ref: boolean;
  grading_locked: boolean;
  lock_reason: string | null;
  locked_fields: string[];
}

export interface QuestionTeacherDetail {
  id: string;
  course_id: string;
  subject_id: string;
  question: string;
  type: 'single_choice' | 'judgement' | 'short_answer' | string;
  options: { id: string; text: string }[];
  knowledge_point_id?: string | null;
  knowledge_point: string;
  correct_option_id?: string | null;
  reference_answer: string;
  explanation: string;
  full_score: number;
  scoring_points: ScoringPointDef[];
  reference_steps: string[];
  hints: string[];
  textbook_source?: TextbookSourceMeta | null;
  source?: string | null;
  version: number;
  created_at?: string;
  constraints: QuestionConstraints;
}

export interface QuestionWritePayload {
  knowledge_point?: string;
  type?: string;
  question?: string;
  options?: string[];
  answer?: string;
  explanation?: string;
  full_score?: number;
  scoring_points?: ScoringPointDef[];
  reference_steps?: string[];
  hints?: string[];
  textbook_source?: TextbookSourceMeta | null;
}

export interface PageIndexDocOption {
  doc_id: string;
  file_name: string;
  total_pages: number;
  pages: { page: number; display_page: number; snippet: string }[];
}

export const listCourseQuestions = async (
  courseId: string,
  params: { search?: string; type?: string; knowledge_point?: string; page?: number; page_size?: number } = {},
): Promise<ApiResponse<{
  course_id: string; subject_id: string; items: QuestionBankListItem[];
  total: number; page: number; page_size: number;
}>> =>
  apiClient.get(`/teacher/courses/${encodeURIComponent(courseId)}/questions`, { params });

export const getTeacherQuestionDetail = async (
  questionId: string,
): Promise<ApiResponse<QuestionTeacherDetail>> =>
  apiClient.get(`/teacher/questions/${encodeURIComponent(questionId)}`);

export const createCourseQuestion = async (
  courseId: string,
  payload: QuestionWritePayload,
): Promise<ApiResponse<AssignmentQuestion>> =>
  apiClient.post(`/teacher/courses/${encodeURIComponent(courseId)}/questions`, payload);

export const updateCourseQuestion = async (
  questionId: string,
  payload: QuestionWritePayload,
): Promise<ApiResponse<QuestionTeacherDetail>> =>
  apiClient.put(`/teacher/questions/${encodeURIComponent(questionId)}`, payload);

export const deleteCourseQuestion = async (
  questionId: string,
): Promise<ApiResponse<{ question_id: string; deleted: boolean; mode: 'soft' | 'hard'; attempt_count: number; message: string }>> =>
  apiClient.delete(`/teacher/questions/${encodeURIComponent(questionId)}`);

export const listCoursePageIndexPages = async (
  courseId: string,
): Promise<ApiResponse<{ course_id: string; subject_id: string; documents: PageIndexDocOption[] }>> =>
  apiClient.get(`/teacher/courses/${encodeURIComponent(courseId)}/page-index-pages`);

export interface ClassGraphOverlay {
  exists: boolean;
  class_id: string;
  subject_id: string;
  enough_data: boolean;
  range?: AnalyticsRange;
  graph: { nodes: any[]; edges: any[]; stats?: any } | null;
  summary: {
    total_nodes: number;
    covered_nodes: number;
    high_error_count: number;
    medium_error_count: number;
    low_error_count: number;
    insufficient_count: number;
    unassessed_count: number;
  };
  root_causes: {
    concept: string;
    kp_id?: string | null;
    wrong_rate: number | null;
    wrong_count: number;
    attempt_count: number;
    weak_prerequisites: ClassPrerequisiteAlert['weak_prerequisites'];
    summary: string;
  }[];
}

export const getClassAnalyticsGraph = async (
  classId: string,
  days: number,
): Promise<ApiResponse<ClassGraphOverlay>> =>
  apiClient.get(`/teacher/classes/${classId}/analytics/graph`, { params: { days } });

export interface TeacherStudentGraphOverlay {
  exists: boolean;
  class_id: string;
  student_id: string;
  subject_id: string;
  graph: { nodes: any[]; edges: any[]; stats?: any } | null;
  summary: {
    total_nodes: number;
    covered_nodes: number;
    weak_count: number;
    developing_count: number;
    mastered_count: number;
    forgetting_count: number;
    unassessed_count: number;
  };
  root_causes?: any[];
  recommended_chain?: any[];
  practice_counts_by_kp?: Record<string, number>;
  practice_summary_by_kp?: Record<string, TeacherPracticeSummary>;
  practice_counts_by_kp_id?: Record<string, number>;
  practice_unlinked_count?: number;
  practice_scope?: {
    basis?: string;
    total_records?: number;
    limited?: boolean;
    note?: string;
  };
}

export interface TeacherPracticeSummary {
  knowledge_point_id?: string | null;
  knowledge_point_name?: string | null;
  count: number;
  latest_at?: string | null;
  latest_judge_kind?: string | null;
  latest_judge_label?: string | null;
  latest_supports?: string | null;
  latest_follow_up?: string | null;
  latest_record_id?: string | null;
}

export interface TeacherKnowledgePointEvidence extends KnowledgePointEvidence {
  class_id: string;
  course_id: string;
  student_id: string;
  practice_records: LivePretestRecord[];
  practice_summary: TeacherPracticeSummary;
  teaching_suggestion?: string | null;
}

export const getTeacherStudentGraph = async (
  classId: string,
  studentId: string,
): Promise<ApiResponse<TeacherStudentGraphOverlay>> =>
  apiClient.get(`/teacher/classes/${encodeURIComponent(classId)}/students/${encodeURIComponent(studentId)}/graph`);

/** 教师授权视角：按稳定知识点 ID 读取该学生完整证据（原答卷/错误步骤/改判/补测）。 */
export const getTeacherStudentKnowledgePointEvidence = async (
  classId: string,
  studentId: string,
  knowledgePointId: string,
  limit = 10,
): Promise<ApiResponse<TeacherKnowledgePointEvidence>> =>
  apiClient.get(
    `/teacher/classes/${encodeURIComponent(classId)}/students/${encodeURIComponent(studentId)}/knowledge-points/${encodeURIComponent(knowledgePointId)}/evidence`,
    { params: { limit } },
  );

export interface KnowledgePointDetail {
  class_id: string;
  course_id: string;
  range: AnalyticsRange;
  knowledge_point: KnowledgePointStat;
  questions: {
    question_id: string;
    stem?: string | null;
    question?: string | null;
    options?: { id: string; text: string }[] | null;
    option_distribution?: OptionDistributionItem[];
    knowledge_point_name?: string | null;
    attempt_count: number;
    wrong_count: number;
  }[];
  error_causes?: ClassErrorCause[];
  prerequisite_diagnosis?: {
    target: string;
    matched_concept?: string | null;
    has_graph_links: boolean;
    root_cause_type: string;
    weak_prerequisites: ClassPrerequisiteAlert['weak_prerequisites'];
    unassessed_prerequisites: ClassPrerequisiteAlert['weak_prerequisites'];
    solid_prerequisites: ClassPrerequisiteAlert['weak_prerequisites'];
    downstream_concepts: string[];
    summary: string | null;
  } | null;
  materials: { material_id: string; filename: string; visibility: string; matched: boolean }[];
  enough_data: boolean;
  sources?: string[];
  next_actions: string[];
}

export const getKnowledgePointDetail = async (
  classId: string,
  kpId: string,
  days: number,
): Promise<ApiResponse<KnowledgePointDetail>> =>
  apiClient.get(`/teacher/classes/${classId}/analytics/knowledge-points/${kpId}`, {
    params: { days },
  });

export interface ExplainResult {
  enough_data: boolean;
  explanation: string | null;
  suggestions: string[];
  cautions: string[];
  model?: string;
  note?: string;
  reason?: string;
  overview?: ClassAnalytics;
}

/** AI 解读（样本不足时后端不会调用模型，explanation 为 null，界面需如实呈现） */
export const explainClassAnalytics = async (
  classId: string,
  days: number,
  model?: string,
): Promise<ApiResponse<ExplainResult>> =>
  apiClient.post(`/teacher/classes/${classId}/analytics/explain`, null, {
    params: model ? { days, model } : { days },
  });

/** ==================== 学生画像（并入组员实现，2026-09-27 合并）==================== */
/*
 * 来源：组员提交的教师端接口。合并时后端已补上鉴权与数据范围（只返回自己名下班级的在班学生），
 * 前端沿用其字段与函数名，便于他原有界面复用。
 */

/** 学生画像摘要 */
export interface StudentSummary {
  /** 内部用户 id（user_xxxxxxxxxxxx）：仅用于 rowKey 与详情请求，不要直接展示 */
  user_id: string;
  /** 展示名（后端按 display_name → username → user_id 回退给出） */
  display_name?: string;
  username?: string;
  class_id?: string;
  class_name?: string;
  course_id?: string;
  course_title?: string;
  learning_style: string;
  interaction_count: number;
  knowledge_point_count: number;
  average_mastery: number;
  strong_count: number;
  weak_count: number;
  last_active: string;
  created_at?: string;
}

/** 单个学生学情总览 */
export interface StudentOverview {
  user_id: string;
  subjects: string[];
  current_subject?: string | null;
  weak_points: Record<string, unknown>[];
  strong_points: Record<string, unknown>[];
  learning_stats: Record<string, unknown>;
  knowledge_gaps: Record<string, unknown>[];
  feedback: Record<string, unknown>;
}

/** 名下学生的整体汇总 */
export interface ClassOverview {
  total_students: number;
  total_interactions: number;
  total_knowledge_points: number;
  total_weak_points: number;
  total_strong_points: number;
  average_mastery: number;
  /** 数据范围说明（后端固定为"自己名下班级的在班学生"） */
  scope?: string;
}

/** 我名下班级的学生画像列表 */
export const getStudents = async (): Promise<ApiResponse<{
  students: StudentSummary[]; scope?: string; total?: number;
}>> => apiClient.get('/teacher/students');

/** 单个学生的画像总览 */
export const getStudentOverview = async (
  userId: string, subjectId?: string,
): Promise<ApiResponse<StudentOverview>> =>
  apiClient.get(`/teacher/students/${encodeURIComponent(userId)}/overview`, {
    params: subjectId ? { subject_id: subjectId } : {},
  });

/** 我名下学生的整体汇总 */
export const getClassOverview = async (): Promise<ApiResponse<ClassOverview>> =>
  apiClient.get('/teacher/class/overview');

/** ==================== 单学生作答明细与教师改判（2026-10-04） ==================== */

/** 一条作答记录：原判定 / 教师判定 / 生效判定 三者并列 */
export interface StudentAttempt {
  attempt_id: string;
  question_id: string;
  stem?: string | null;
  question_type?: string | null;
  knowledge_point_name?: string | null;
  user_answer?: string | null;
  user_answer_text?: string | null;
  attempt_no: number;
  attempt_kind: string;
  created_at: string;
  /** 生效判定：学情 / 错题本 / 掌握度都按它计算（教师改判后即为教师结论） */
  effective_is_correct: boolean | null;
  effective_grade_status: string;
  /** 融合扩展：得分/满分/五状态/评分点/解题步骤（无则为空） */
  score?: number | null;
  full_score?: number;
  result_status?: string | null;
  scoring_detail?: {
    point_id?: string; id?: string; label: string;
    full_score: number; earned_score: number; ok: boolean; evidence?: string;
  }[] | null;
  student_steps?: string[] | null;
  reference_steps?: string[] | null;
  reference_answer?: string | null;
  question_scoring_points?: { id: string; label: string; full_score: number }[] | null;
  textbook_source?: {
    doc_id?: string; file_name?: string; page?: number;
    display_page?: number; printed_page?: string; snippet?: string;
  } | null;
  hints?: string[] | null;
  knowledge_point_id?: string | null;
  /** 原判定：首次改判前的结论（未改判为 null），改判后仍保留可追溯 */
  original: { is_correct: boolean | null; grade_status: string | null } | null;
  /** 教师判定与留痕 */
  teacher: {
    is_correct: boolean;
    reason: string | null;
    teacher_id: string | null;
    graded_at: string | null;
  } | null;
  ai_feedback?: string | null;
  used_hint: boolean;
  revealed_answer: boolean;
  duration_sec?: number | null;
}

export interface StudentAttemptsResult {
  class: { id: string; name?: string };
  subject_id: string;
  student: { user_id: string; display_name: string };
  member?: { joined_at?: string | null; status?: string | null };
  summary: {
    attempt_count: number; graded_count: number; correct_count: number;
    wrong_count: number; ungraded_count: number; regraded_count: number;
    range_days: number;
  };
  attempts: StudentAttempt[];
  sources?: string[];
}

/** 单学生作答明细（教师级入口：后端自动解析该学生在你名下班级） */
export const listStudentAttempts = async (
  studentId: string, days = 30, limit = 200,
): Promise<ApiResponse<StudentAttemptsResult>> =>
  apiClient.get(`/teacher/students/${encodeURIComponent(studentId)}/attempts`, {
    params: { days, limit },
  });

/** 教师改判：保留原判定，写入教师判定与理由（可选部分得分与评分点明细），并同步掌握度 / 错题本 / 复习 */
export const regradeAttempt = async (
  attemptId: string,
  isCorrect: boolean,
  reason: string,
  score?: number,
  scoringDetail?: { point_id: string; label: string; full_score: number; earned_score: number; ok: boolean; evidence?: string }[],
): Promise<ApiResponse<{ attempt: StudentAttempt; linkage: Record<string, unknown> }>> =>
  apiClient.post(`/teacher/attempts/${encodeURIComponent(attemptId)}/regrade`, {
    is_correct: isCorrect,
    reason,
    ...(score !== undefined ? { score } : {}),
    ...(scoringDetail ? { scoring_detail: scoringDetail } : {}),
  });
