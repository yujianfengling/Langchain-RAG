import { authHeaders } from './axios';
import apiClient from './axios';

/**
 * 统一伴学 API 客户端（2026-10-07）
 *
 * 与后端 /api/tutor/* 对齐。流式事件是**真实阶段**（stage）、**真实工具调用**
 * （tool_call/tool_result）、真实引用（sources）与最终回答（done）分开的，
 * 前端不要把 tool_call 渲染成回答，也不要假装调用了没发生的工具。
 */

export interface TutorScopeItem {
  doc_id: string;
  file_name: string;
  status?: string;
  source?: string;
}

export type GuidanceMode = 'direct' | 'socratic';

export interface TutorScope {
  mode: 'all' | 'selected' | 'empty';
  label: string;
  signature?: string;
  selected: TutorScopeItem[];
  invalid?: { doc_id?: string; reason?: string }[];
  all_count?: number;
}

export interface TutorMaterial {
  doc_id: string;
  file_name: string;
  status?: string;
  source?: string;
  material_id?: string | null;
}

export interface TutorSessionData {
  notice?: string | null;
  context: Record<string, any>;
  scope: TutorScope;
  materials: TutorMaterial[];
  abilities: { key: string; label: string }[];
  guidance_modes?: { key: GuidanceMode; label: string }[];
}

export interface TutorSource {
  id: number;
  file_name: string;
  page?: number | string | null;
  type?: string;
  snippet?: string;
  section?: string | null;
  score?: number | null;
  retrieval_type?: string | null;
  page_image_url?: string | null;
  bbox?: number[] | null;
  image_width?: number | null;
  image_height?: number | null;
}

export interface ToolTraceItem {
  tool: string;
  label: string;
  summary: string;
  ok: boolean;
}

export interface TutorDoneEvent {
  type: 'done';
  seq?: number;
  turn_id: string;
  answer: string;
  sources: TutorSource[];
  cited_source_ids: number[];
  artifacts: any[];
  tool_trace: ToolTraceItem[];
  message_type?: string;
  payload?: any;
  guidance_mode?: GuidanceMode;
  ask_user?: { question: string; options: string[] } | null;
  scope?: TutorScope;
  elapsed?: number;
  llm_calls?: number;
  tool_calls?: number;
}

export interface TutorStreamHandlers {
  onEvent: (ev: any) => void;
  onDone?: (ev: TutorDoneEvent) => void;
  onError?: (message: string) => void;
}

/** 按"这一页课件"生成一版可编辑思维导图（2026-11-14 白板重做）。
 *  file_name + page（0 基页码）定位当前展示的课件页；后端优先读页面索引逐页文本。 */
export const generateMindMap = async (payload: {
  subject_id: string; file_name?: string | null; page?: number | null; topic?: string | null;
}): Promise<{ root: { text: string; children: any[] }; source: { file_name?: string; page?: number | null; ref?: string } }> => {
  const res: any = await apiClient.post('/tutor/mindmap', payload);
  return (res?.data ?? res) as { root: { text: string; children: any[] }; source: { file_name?: string; page?: number | null; ref?: string } };
};

/** 白板板书存档：按 用户+学科+key 覆盖保存/读取（2026-11-14）。
 *  key 与前端本地 persistKey 的末段一致（知识点 node_id 或名称，退 free）。 */
export const saveMindBoard = async (payload: {
  subject_id: string; key: string; data: Record<string, unknown>;
}): Promise<{ board_key: string; updated_at: string }> => {
  const res: any = await apiClient.put('/tutor/mindboard', payload);
  return (res?.data ?? res) as { board_key: string; updated_at: string };
};

export const loadMindBoard = async (subjectId: string, key: string): Promise<Record<string, any> | null> => {
  const res: any = await apiClient.get('/tutor/mindboard', { params: { subject_id: subjectId, key } });
  return (res?.data ?? res) ?? null;
};

export const getTutorSession = async (subjectId: string): Promise<TutorSessionData> => {
  const res: any = await apiClient.get('/tutor/session', { params: { subject_id: subjectId } });
  return res?.data ?? res;
};

export const getTutorResume = async (): Promise<{ subject_id: string | null; notice?: string | null }> => {
  const res: any = await apiClient.get('/tutor/resume');
  return res?.data ?? res;
};

export const updateTutorSession = async (payload: {
  subject_id: string;
  ability?: string;
  guidance_mode?: GuidanceMode;
  doc_ids?: string[];
  node_id?: string | null;
  conversation_id?: string | null;
  goal?: string;
  deadline?: string;
  daily_minutes?: number;
}): Promise<{ context: Record<string, any>; scope: TutorScope }> => {
  const res: any = await apiClient.put('/tutor/session', payload);
  return res?.data ?? res;
};

export const getKnowledgeMap = async (subjectId: string): Promise<any> => {
  const res: any = await apiClient.get('/tutor/map', { params: { subject_id: subjectId } });
  return res?.data ?? res;
};

export const generateKnowledgeMap = async (payload: {
  subject_id: string; doc_ids?: string[]; force?: boolean;
}): Promise<any> => {
  const res: any = await apiClient.post('/tutor/map/generate', payload);
  return res?.data ?? res;
};

export const getMapNode = async (subjectId: string, nodeId: string): Promise<any> => {
  const res: any = await apiClient.get('/tutor/map/node/' + nodeId, {
    params: { subject_id: subjectId },
  });
  return res?.data ?? res;
};

export const setNodeStatus = async (subjectId: string, nodeId: string, status: string) => {
  const res: any = await apiClient.post('/tutor/map/node/status', {
    subject_id: subjectId, node_id: nodeId, status,
  });
  return res?.data ?? res;
};

export const answerPractice = async (payload: {
  subject_id: string; question_id: string; answer?: string;
  node_id?: string | null; client_token?: string;
  used_hint?: boolean; student_steps?: string[];
}): Promise<any> => {
  const res: any = await apiClient.post('/tutor/practice/answer', payload);
  return res?.data ?? res;
};

export const listArtifacts = async (subjectId?: string, kind?: string): Promise<any[]> => {
  const res: any = await apiClient.get('/tutor/artifacts', {
    params: { subject_id: subjectId, kind },
  });
  const data = res?.data ?? res;
  return data?.artifacts ?? [];
};

export const createArtifact = async (payload: {
  subject_id: string; kind: string; title: string;
  content: Record<string, any>; node_id?: string | null; doc_ids?: string[];
}): Promise<any> => {
  const res: any = await apiClient.post('/tutor/artifacts', payload);
  return (res?.data ?? res)?.artifact;
};

export const updateArtifact = async (artifactId: string, payload: {
  subject_id: string; title?: string; content?: Record<string, any>;
}): Promise<any> => {
  const res: any = await apiClient.put('/tutor/artifacts/' + artifactId, payload);
  return (res?.data ?? res)?.artifact;
};

export const deleteArtifact = async (artifactId: string): Promise<boolean> => {
  const res: any = await apiClient.delete('/tutor/artifacts/' + artifactId);
  return Boolean((res?.data ?? res)?.deleted);
};

export const getTurn = async (turnId: string, afterSeq = 0): Promise<any> => {
  const res: any = await apiClient.get('/tutor/turns/' + turnId, { params: { after_seq: afterSeq } });
  return res?.data ?? res;
};

export const listTurns = async (subjectId?: string, limit = 30, nodeId?: string,
                                conversationId?: string): Promise<any[]> => {
  const res: any = await apiClient.get('/tutor/turns', {
    params: {
      subject_id: subjectId, limit, node_id: nodeId,
      conversation_id: conversationId || undefined,
    },
  });
  return (res?.data ?? res)?.turns ?? [];
};

/** 历史抽屉的会话列表（2026-10-31）：按 conversation_id 聚合 + 旧散轮标只读 */
export const listTutorConversations = async (
  subjectId: string, limit = 50,
): Promise<{ conversations: any[]; loose_turns: any[] }> => {
  const res: any = await apiClient.get('/tutor/conversations', {
    params: { subject_id: subjectId, limit },
  });
  const data = (res?.data ?? res) || {};
  return { conversations: data.conversations || [], loose_turns: data.loose_turns || [] };
};

export const listQuestionsForPoint = async (
  subjectId: string,
  knowledgePoint: string,
  limit = 20,
): Promise<any[]> => {
  const res: any = await apiClient.get('/quiz/questions', {
    params: { subject_id: subjectId, knowledge_point: knowledgePoint, limit },
  });
  return (res?.data ?? res)?.questions ?? [];
};

/* ==================== 阶段一返工 P1-2c / P1-3 / P1-4：练习选题扩展契约 ==================== */

export interface PracticeAttemptSummary {
  id?: string;
  attempt_id?: string;
  question_id?: string;
  attempt_no?: number;
  attempt_kind?: string;
  is_correct?: boolean | number | null;
  grade_status?: string;
  result_status?: string;
  user_answer?: string | null;
  user_answer_text?: string | null;
  used_hint?: boolean;
  revealed_answer?: boolean;
  error_code?: string | null;
  error_label?: string | null;
  ai_feedback?: string | null;
  created_at?: string | null;
  [key: string]: unknown;
}

export interface PracticeQuestionItem {
  id: string;
  question: string;
  type?: string;
  options?: any[];
  knowledge_point?: string | null;
  knowledge_point_id?: string | null;
  node_id?: string | null;
  /** answerable: null；history: 最新作答；review: null（刻意不锁提交） */
  attempt?: PracticeAttemptSummary | null;
  /** review/history 均带最新作答摘要（脱敏，无标准答案） */
  latest_attempt?: PracticeAttemptSummary | null;
  /** 单题重做视图返回的脱敏历史作答列表（最新在前，不含标准答案） */
  attempt_history?: PracticeAttemptSummary[];
  /** 服务端已记录该生是否查看过本题答案（fail-closed） */
  revealed?: boolean;
  attempt_count?: number;
  [key: string]: any;
}

export interface PracticeQuestionDetail {
  question: PracticeQuestionItem;
  subject_id: string;
  kp: { knowledge_point_id?: string | null; knowledge_point?: string | null } | null;
  revealed: boolean;
  in_wrong_book: boolean;
  attempt_count: number;
  latest_attempt: PracticeAttemptSummary | null;
  attempt_history: PracticeAttemptSummary[];
}

/** 单题只读获取（原题重做入口）：不下发标准答案，不登记已查看答案。 */
export const getQuestionForPractice = async (
  questionId: string,
  subjectId?: string | null,
): Promise<PracticeQuestionDetail> => {
  const params: Record<string, string> = {};
  if (subjectId) params.subject_id = subjectId;
  const res: any = await apiClient.get(`/quiz/questions/${encodeURIComponent(questionId)}`, { params });
  return (res?.data ?? res) as PracticeQuestionDetail;
};

export type PracticeQuestionState = 'ready' | 'exhausted' | 'empty' | 'invalid_kp' | 'ambiguous_kp';

export interface PracticeQuestionSet {
  mode: 'answerable' | 'review';
  state: PracticeQuestionState;
  kp: { knowledge_point_id?: string | null; knowledge_point?: string | null } | null;
  requested: { kp_id?: string | null; knowledge_point?: string | null };
  questions: PracticeQuestionItem[];
  history_questions: PracticeQuestionItem[];
  counts: { total: number; answerable: number; history: number };
  warnings: string[];
  /** true 表示后端尚未部署扩展契约，由前端按旧 {questions} 响应做只读兼容；不影响查询失败语义 */
  legacy?: boolean;
}

export interface ListPracticeQuestionsParams {
  subjectId: string;
  /** 权威：规范 KP ID。提供后不再用名称查询（名称仅用于旧链接唯一匹配后的恢复） */
  kpId?: string | null;
  knowledgePoint?: string | null;
  view?: 'answerable' | 'review';
  limit?: number;
}

function asPracticeAttempt(raw: any): PracticeAttemptSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  return raw as PracticeAttemptSummary;
}

/** 把后端扩展契约 / 旧版 {questions} 统一成 PracticeQuestionSet（旧版仅用于兼容期，不改变失败语义）。 */
export const listPracticeQuestions = async (params: ListPracticeQuestionsParams): Promise<PracticeQuestionSet> => {
  const view: 'answerable' | 'review' = params.view === 'review' ? 'review' : 'answerable';
  const limit = params.limit ?? 20;
  const query: Record<string, any> = {
    subject_id: params.subjectId,
    practice: 1,
    view,
    limit,
  };
  if (params.kpId) query.kp_id = params.kpId;
  else if (params.knowledgePoint) query.knowledge_point = params.knowledgePoint;
  const res: any = await apiClient.get('/quiz/questions', { params: query });
  const data = res?.data ?? res ?? {};
  const requested = {
    kp_id: params.kpId || (data?.requested?.kp_id ?? null),
    knowledge_point: params.knowledgePoint || (data?.requested?.knowledge_point ?? null),
  };
  if (Array.isArray(data?.questions) && (data?.state || data?.mode)) {
    const questions: PracticeQuestionItem[] = data.questions.map((q: any) => ({
      ...q,
      id: String(q.id),
      question: q.question || q.stem || '',
      attempt: asPracticeAttempt(q.attempt),
      latest_attempt: asPracticeAttempt(q.latest_attempt),
    }));
    const history: PracticeQuestionItem[] = (Array.isArray(data.history_questions) ? data.history_questions : []).map((q: any) => ({
      ...q,
      id: String(q.id),
      question: q.question || q.stem || '',
      attempt: asPracticeAttempt(q.attempt),
      latest_attempt: asPracticeAttempt(q.latest_attempt || q.attempt),
    }));
    const counts = data.counts || {};
    return {
      mode: data.mode === 'review' ? 'review' : 'answerable',
      state: (data.state || 'empty') as PracticeQuestionState,
      kp: data.kp || null,
      requested,
      questions,
      history_questions: history,
      counts: {
        total: Number(counts.total ?? questions.length + history.length),
        answerable: Number(counts.answerable ?? questions.length),
        history: Number(counts.history ?? history.length),
      },
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
    };
  }
  // 兼容期：旧接口只返回 {questions:[...]}（含 attempt 的最新作答，可能带标准答案字段，仅作只读展示不做判分依据）
  const all: PracticeQuestionItem[] = (Array.isArray(data?.questions) ? data.questions : []).map((q: any) => ({
    ...q,
    id: String(q.id),
    question: q.question || q.stem || '',
    attempt: asPracticeAttempt(q.attempt),
    latest_attempt: asPracticeAttempt(q.latest_attempt || q.attempt),
  }));
  const attempted = all.filter((q) => q.attempt || q.latest_attempt || (q.attempt_count || 0) > 0);
  if (view === 'review') {
    const reviewQuestions = attempted.map((q) => ({
      ...q,
      attempt: null,
      latest_attempt: asPracticeAttempt(q.latest_attempt || q.attempt),
      attempt_count: q.attempt_count || 1,
    }));
    return {
      mode: 'review',
      state: reviewQuestions.length ? 'ready' : 'empty',
      kp: null,
      requested,
      questions: reviewQuestions,
      history_questions: attempted,
      counts: { total: all.length, answerable: 0, history: attempted.length },
      warnings: [],
      legacy: true,
    };
  }
  const answerable = all.filter((q) => !q.attempt && !q.latest_attempt && !(q.attempt_count || 0));
  const history = attempted.map((q) => ({
    ...q,
    attempt: asPracticeAttempt(q.attempt || q.latest_attempt),
    latest_attempt: asPracticeAttempt(q.latest_attempt || q.attempt),
  }));
  return {
    mode: 'answerable',
    state: answerable.length ? 'ready' : history.length ? 'exhausted' : 'empty',
    kp: null,
    requested,
    questions: answerable.map((q) => ({ ...q, attempt: null, latest_attempt: null })),
    history_questions: history,
    counts: { total: all.length, answerable: answerable.length, history: history.length },
    warnings: [],
    legacy: true,
  };
};

export const deleteTurn = async (turnId: string): Promise<boolean> => {
  const res: any = await apiClient.delete('/tutor/turns/' + turnId);
  return Boolean((res?.data ?? res)?.deleted);
};

export const cancelTurn = async (turnId: string): Promise<boolean> => {
  const res: any = await apiClient.post('/tutor/turns/' + turnId + '/cancel');
  return Boolean((res?.data ?? res)?.cancelled);
};

/**
 * 发起一轮统一伴学（SSE）。
 * 返回 AbortController：组件卸载或用户点“停止”时中止请求。
 */
export const streamTutorTurn = (
  payload: {
    message: string; subject_id: string; ability?: string;
    guidance_mode?: GuidanceMode;
    doc_ids?: string[]; node_id?: string | null;
    conversation_id?: string | null; model?: string | null;
  },
  handlers: TutorStreamHandlers,
): AbortController => {
  const controller = new AbortController();

  (async () => {
    let response: Response;
    try {
      response = await fetch('/api/tutor/stream', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (error: any) {
      if (error?.name === 'AbortError') return;
      handlers.onError?.('网络请求失败，请检查后端是否启动');
      return;
    }
    if (!response.ok) {
      let detail = '请求失败 (HTTP ' + response.status + ')';
      try {
        const body = await response.json();
        detail = body?.detail || body?.message || detail;
      } catch { /* ignore */ }
      handlers.onError?.(detail);
      return;
    }
    const reader = response.body?.getReader();
    if (!reader) {
      handlers.onError?.('无法获取响应流');
      return;
    }
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr) continue;
          let ev: any;
          try { ev = JSON.parse(dataStr); } catch { continue; }
          if (controller.signal.aborted) return;
          handlers.onEvent(ev);
          if (ev.type === 'done') { handlers.onDone?.(ev); return; }
          if (ev.type === 'error') {
            handlers.onError?.(ev.message || '运行失败');
            return;
          }
        }
      }
      // 响应正常结束但没有 done/error 也属于中断，不能让发送按钮永久保持加载。
      handlers.onError?.('连接提前结束，未收到完整回答，请重试');
    } catch (error: any) {
      if (error?.name === 'AbortError') return;
      handlers.onError?.('连接中断，请稍后重试');
    }
  })();

  return controller;
};

export const ABILITY_LABELS: Record<string, string> = {
  chat: '资料问答',
  explain: '引导讲解',
  practice: '练习检测',
  map: '知识地图',
  organize: '学习整理',
};
