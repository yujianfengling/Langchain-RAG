"""
教师作业/练习服务（2026-09-26）

关键约束（对应本轮要求）：
- **复用既有题库与判分**：题目一律走 `quiz_service.persist_questions`（答案服务端保存、
  下发不含答案），学生作答走 `quiz_service.submit_attempt`（后端权威判分、幂等、答案隔离），
  不再新建一套题库。
- **教师固定截止时间**：发布作业时把 `due_date` 写入学生 `plan_constraints.teacher_deadline`，
  学生的个人计划与 Agent 调整**只能更早、不能推后**（该规则已在 plan_adjustment 中实现）。
- 发布是幂等的：同一次作业不会给学生重复堆任务。
- 草稿状态学生完全不可见（学生接口只返回 published/closed）。
- **作答归属**：作业只统计 source_task_id 属于本作业任务的作答；自主练习/聊天/复习重做
  不计入作业（同一题被多次作业复用、或多班共用时不会串）。迟入班学生在入班时补建任务。
"""

import json
from datetime import date
from typing import Any, Dict, List, Optional

from utils.logger import logger

from services import teaching_access as access
from services import teaching_data as td
from services.teaching_data import TeachingError

QUESTION_PROMPT = """你是一名命题老师，请依据下面的课程资料出 {count} 道**可判对错的练习题**。

## 知识点
{knowledge_points}

## 课程资料（只能依据这些内容命题，不要编造）
{context}

## 输出要求（严格 JSON，不要输出任何其他内容）
{{
  "questions": [
    {{
      "type": "single_choice",
      "question": "题干",
      "options": ["选项A内容", "选项B内容", "选项C内容", "选项D内容"],
      "answer": "正确选项的内容（必须与某个选项完全一致）",
      "explanation": "为什么选它，并指出依据",
      "knowledge_point": "这道题**实际考查**的知识点，必须从上方的知识点中选一个"
    }}
  ]
}}

## 规则
1. type 只用 `single_choice`（4 个互斥且有区分度的选项，干扰项尽量反映真实易错点）或 `judgement`（options 固定 `["正确","错误"]`）。
2. 每题必须自洽且有唯一正确答案，答案可在上方课程资料中找到依据；题干与解析面向学生，禁止出现“知识库/检索片段/证据”等系统词。
3. **每题的知识点必须与该题实际考查内容一致**：不要把同一批题机械套用同一个知识点；无法归入上方任一知识点则不要出这道题。
4. 若上方给出多个知识点，请均衡覆盖，不要全部集中在同一点。
5. 若资料不足则如实少出题（可少于 {count} 道），严禁编造知识点。
"""


def _parse_questions(raw: str) -> List[Dict[str, Any]]:
    text = (raw or "").strip()
    if text.startswith("```"):
        text = text.split("```")[1] if "```" in text[3:] else text[3:]
        if text.lstrip().lower().startswith("json"):
            text = text.lstrip()[4:]
    start, end = text.find("{"), text.rfind("}")
    if start >= 0 and end > start:
        text = text[start:end + 1]
    data = json.loads(text)
    items = data.get("questions") if isinstance(data, dict) else data
    return [q for q in (items or []) if isinstance(q, dict)]


# ==================== 教师侧 ====================

_UNSET = object()


def validate_target_students(class_id: str,
                             target_student_ids: Optional[List[str]]) -> Optional[List[str]]:
    """校验分层指派目标学生：None 表示整班；显式空列表/空白项/非字符串直接 400；非空须全部为在读本班学生。"""
    from services.assignment_scope import validate_target_student_ids_input
    try:
        cleaned = validate_target_student_ids_input(target_student_ids)
    except ValueError as e:
        raise TeachingError(str(e), "invalid_request")
    if cleaned is None:
        return None
    active_ids = {m["user_id"] for m in td.list_members(class_id, status="active")}
    invalid = [sid for sid in cleaned if sid not in active_ids]
    if invalid:
        raise TeachingError("分层指派包含非本班在读学生，请刷新名单后重试", "invalid_request")
    return cleaned


def create_assignment(user_id: str, course_id: str, *, class_id: str, title: str,
                      description: Optional[str] = None,
                      assign_type: str = "quiz",
                      knowledge_points: Optional[List[str]] = None,
                      due_date: Optional[str] = None,
                      estimated_minutes: int = 30,
                      question_ids: Optional[List[str]] = None,
                      target_student_ids: Optional[List[str]] = None) -> Dict[str, Any]:
    course = access.require_course_teacher(user_id, course_id)
    klass = access.require_class_teacher(user_id, class_id)
    if klass["course_id"] != course_id:
        raise TeachingError("班级不属于该课程", "invalid_request")
    _validate_due(due_date)
    valid_targets = validate_target_students(class_id, target_student_ids)

    # 手工指定的题目必须属于本课程学科（防止挂载别的课程/学科的题）
    if question_ids:
        _assert_questions_belong(course["subject_id"], question_ids)

    assignment = td.create_assignment(
        course_id, class_id, course["subject_id"], created_by=user_id, title=title,
        description=description, assign_type=assign_type,
        knowledge_points=knowledge_points, due_date=due_date,
        estimated_minutes=estimated_minutes, question_ids=question_ids,
        target_student_ids=valid_targets)
    td.audit(course_id, user_id, "assignment.create", "assignment", assignment["id"],
             {"class_id": class_id, "due_date": due_date,
              "targeted_count": len(valid_targets) if valid_targets else None})
    return assignment


def _validate_due(due_date: Optional[str]) -> None:
    if not due_date:
        return
    try:
        date.fromisoformat(due_date)
    except ValueError:
        raise TeachingError("截止日期格式应为 YYYY-MM-DD", "invalid_request")


def _assert_questions_belong(subject_id: str, question_ids: List[str]) -> None:
    from services import quiz_service
    for qid in question_ids:
        q = quiz_service.get_question_admin(qid)
        if not q:
            raise TeachingError(f"题目不存在：{qid}", "invalid_request")
        if q["subject_id"] != subject_id:
            raise TeachingError("只能选用本课程知识库中的题目", "forbidden")


def generate_questions(user_id: str, course_id: str, *, assignment_id: Optional[str] = None,
                       knowledge_points: Optional[List[str]] = None, count: int = 3,
                       model: Optional[str] = None) -> Dict[str, Any]:
    """
    AI 依据课程资料出题（可直接挂到草稿作业上）

    资料不足时**少出题**并如实说明，不编造。
    """
    course = access.require_course_teacher(user_id, course_id)
    try:
        # 前端未填数量时会传 null：按默认值处理，而不是抛 422 的原始校验错误
        count = 3 if count is None else int(count)
    except (TypeError, ValueError):
        raise TeachingError("题目数量必须是数字", "invalid_request")
    if not (1 <= count <= 10):
        raise TeachingError("单次生成 1-10 道题", "invalid_request")

    kps = [str(k).strip() for k in (knowledge_points or []) if str(k).strip()]
    from services import ai_service
    query = " ".join(kps) or course["title"]
    try:
        # 教师侧检索：严格阈值为空时放宽一次，避免"分块清洗后课程标题查不到"导致误报资料为空
        rag = ai_service.retrieve_for_teaching(query, course["subject_id"], top_k=5,
                                               viewer_user_id=user_id)
    except Exception as e:
        raise TeachingError(f"课程资料检索失败：{e}", "retrieval_failed")

    context = rag.get("context") or ""
    if not context.strip():
        raise TeachingError(
            "课程资料为空，无法出题（请先上传课程资料并重建知识库）", "insufficient_evidence")
    from services import quiz_service, kp_attribution, learning_data
    # 允许集合：教师指定的知识点；未指定（综合练习）时用本课程已登记的有效知识点。
    course_kp_names = [p.get("name") for p in learning_data.list_knowledge_points(course["subject_id"])
                       if p.get("name")]
    allowed = list(kps) or list(course_kp_names)
    prompt = QUESTION_PROMPT.format(
        count=count, context=context,
        knowledge_points="、".join(kps) or "（未指定，按资料重点出题）")

    # 归属审核（2026-10-05）：模型给出的知识点可能与题干实际考查内容不符
    # （实测"快速排序稳定性判断"名下混入"最坏时间复杂度"题）。逐题确认；
    # 无法可靠归属的记为待确认（不参与精确掌握估计）。
    # 单知识点出题却整批无法归属时重试一次（不编造，仍按同一规则过滤）。
    items: List[Dict[str, Any]] = []
    by_kp: Dict[str, List[Dict[str, Any]]] = {}
    pending: List[Dict[str, Any]] = []
    for attempt in range(2):
        try:
            raw = ai_service.call_llm(
                prompt, system_message="你是严谨的命题老师，只依据给定资料命题。",
                model=model, temperature=0.3 if attempt == 0 else 0.5, max_tokens=2000)
            items = _parse_questions(raw)
        except Exception as e:
            raise TeachingError(f"出题失败：{e}", "llm_error")
        if not items:
            raise TeachingError("模型没有产出可用题目（资料可能不足）", "insufficient_evidence")
        verified = kp_attribution.verify_attribution(
            items, allowed,
            lambda p: ai_service.call_llm(p, system_message="你是严谨的命题审核员。",
                                          model=model, temperature=0.0, max_tokens=800))
        for it, kp in zip(items, verified):
            it["knowledge_point"] = kp
        by_kp, pending = kp_attribution.resolve_items(items, allowed)
        if not (len(allowed) == 1 and pending and not by_kp and attempt == 0):
            break
    public: List[Dict[str, Any]] = []
    for kp_name, group in by_kp.items():
        public += quiz_service.persist_questions(
            subject_id=course["subject_id"], knowledge_point_name=kp_name,
            questions=group,
            # 修复（2026-10-04）：`source` 表示**题目依据来源**，不是渠道。
            source="knowledge_base")
    if pending:
        # 归属无法可靠确定的题目：保留题目本身，但知识点记为 NULL（待确认），
        # 不参与精确知识点掌握估计，也不据此生成该知识点的复习。
        public += quiz_service.persist_questions(
            subject_id=course["subject_id"], knowledge_point_name=None,
            questions=pending, source="knowledge_base")
    question_ids = [q["id"] for q in public if q.get("id")]
    pending_count = len(pending)
    valid_count = sum(len(g) for g in by_kp.values())

    if assignment_id:
        assignment = td.get_assignment(assignment_id)
        if not assignment or assignment["course_id"] != course_id:
            raise TeachingError("作业不存在或不属于本课程", "not_found")
        merged = list(dict.fromkeys(list(assignment.get("question_ids") or []) + question_ids))
        td.set_assignment_questions(assignment_id, merged)

    model_info = ai_service.resolve_model_info(model)
    td.audit(course_id, user_id, "assignment.generate_questions", "assignment",
             assignment_id or course_id,
             {"count": len(question_ids), "knowledge_points": kps,
              "requested": count})
    return {"questions": public, "question_ids": question_ids,
            "requested": count, "generated": len(question_ids),
            "knowledge_point": kps[0] if len(kps) == 1 else None,
            "knowledge_points_used": sorted(by_kp.keys()),
            "valid_count": valid_count,
            "pending_count": pending_count,
            "pending_label": kp_attribution.PENDING_LABEL,
            # 定向出题的诚实反馈：有效题数 + 不足原因（不把"全部待确认"当成功）
            "warning": (
                (f"本次没有生成符合「{'、'.join(kps) or '指定范围'}」的合格题目："
                 f"{pending_count} 道题无法确认知识点归属，已标记为"
                 f"「{kp_attribution.PENDING_LABEL}」且不计入掌握度。"
                 "请补充该知识点的课程资料，或换个更具体的知识点后重新生成。")
                if pending_count and not valid_count else
                (f"有 {pending_count} 道题无法可靠确定知识点归属，已标记为"
                 f"「{kp_attribution.PENDING_LABEL}」，暂不计入知识点掌握度")
                if pending_count else None),
            "retryable": valid_count == 0,
            # 渠道 vs 依据（2026-10-04 分离）：渠道=教师作业；依据=课程知识库（上面已校验命中）
            "channel": "teacher_assignment", "channel_label": "教师作业",
            "source": "knowledge_base", "source_label": "课程知识库",
            "evidence": rag.get("sources") or [],
            "model": f"{model_info.get('provider')}:{model_info.get('model')}"}


def publish(user_id: str, assignment_id: str) -> Dict[str, Any]:
    """
    发布作业：物化学生任务 + 设定教师固定截止时间

    - 只对**当前在班**学生生效（发布后退班的学生不再新增任务）
    - 幂等：重复发布会跳过已存在的任务
    - 结果里如实报告成功/失败人数（不谎报全部成功）
    """
    assignment = td.get_assignment(assignment_id)
    if not assignment:
        raise TeachingError("作业不存在", "not_found")
    course = access.require_course_teacher(user_id, assignment["course_id"])
    if assignment["status"] == "published":
        return {"assignment": assignment, "already_published": True,
                "created": [], "failed": [], "skipped": []}
    if assignment["status"] == "closed":
        raise TeachingError("已关闭的作业不能再次发布", "invalid_request")
    if assignment["assign_type"] == "quiz" and not assignment["question_ids"]:
        raise TeachingError("作业还没有题目，无法发布", "invalid_request")

    due = assignment.get("due_date")
    _validate_due(due)

    all_members = td.list_members(assignment["class_id"], status="active")
    target_ids = assignment.get("target_student_ids")
    target_set = set(target_ids) if target_ids is not None else None
    scoped_members = [m for m in all_members if target_set is None or m["user_id"] in target_set]
    if target_set is not None and len(scoped_members) == 0:
        raise TeachingError("定向目标学生均已不在当前班级，无法发布", "invalid_request")

    created, skipped, failed = [], [], []
    for member in scoped_members:
        student_id = member["user_id"]
        try:
            # 发布尚未落库 marked published，不提前写入 teacher_deadline，
            # 防止部分失败或发布标记失败污染学生截止日期约束。
            r = _ensure_student_task(student_id, course, assignment, sync_deadline=False)
            if not r["task_id"]:
                failed.append({"user_id": student_id,
                               "reason": r.get("error") or "任务创建失败"})
                continue
            entry = {"user_id": student_id, "task_id": r["task_id"]}
            (skipped if r["existed"] else created).append(entry)
            if r.get("error"):
                failed.append({"user_id": student_id, "reason": r["error"]})
        except Exception as e:
            failed.append({"user_id": student_id, "reason": str(e)})

    newly_created_task_ids = [e["task_id"] for e in created if e.get("task_id")]

    def _cleanup_new_tasks(reason: str) -> str:
        if not newly_created_task_ids:
            return ""
        try:
            from services import learning_service
            cleanup = learning_service.delete_orphan_teacher_tasks(
                assignment_id, task_ids=newly_created_task_ids
            )
            cleaned_n = int(cleanup.get("archived") if cleanup.get("archived") is not None else (cleanup.get("deleted") or 0))
            skipped_n = len(cleanup.get("skipped_referenced") or [])
            if skipped_n:
                return f"（已归档清理 {cleaned_n} 个临时任务，跳过 {skipped_n} 个已有引用任务）"
            return f"（已归档清理 {cleaned_n} 个临时任务）"
        except Exception as cleanup_err:
            logger.warning(
                f"发布作业失败后补偿清理任务失败[{reason}]: "
                f"assignment={assignment_id} task_ids={newly_created_task_ids} err={cleanup_err}"
            )
            return f"（临时任务清理失败，待重试或人工核对：{cleanup_err}）"

    if len(failed) > 0:
        cleanup_note = _cleanup_new_tasks("partial_or_total_task_failure")
        failed_ids = "、".join(f["user_id"] for f in failed[:5])
        raise TeachingError(
            f"作业发布未完成：{len(failed)}/{len(scoped_members)} 名目标学生任务创建或约束写入失败"
            f"（失败：{failed_ids}），作业保持草稿状态{cleanup_note}",
            "database_error",
        )

    try:
        published = td.mark_assignment_published(assignment_id, due_date=due)
    except Exception:
        _cleanup_new_tasks("mark_assignment_published_failed")
        raise

    # 作业已正式发布且任务均已落库后，按有效未完成作业集合同步每位学生的 teacher_deadline
    deadline_sync_failed: List[Dict[str, Any]] = []
    from services import plan_adjustment
    for member in scoped_members:
        student_id = member["user_id"]
        try:
            plan_adjustment.sync_teacher_deadline_from_assignments(student_id, course["subject_id"])
        except Exception as sync_err:
            logger.warning(
                f"作业发布后同步教师截止时间失败: assignment={assignment_id} "
                f"user={student_id} err={sync_err}"
            )
            deadline_sync_failed.append({"user_id": student_id, "reason": str(sync_err)})

    td.audit(course["id"], user_id, "assignment.publish", "assignment", assignment_id,
             {"created": len(created), "failed": len(failed), "due_date": due,
              "targeted_count": len(scoped_members) if target_set is not None else None})
    logger.info(f"发布作业: id={assignment_id} 学生任务 {len(created)} 个, 失败 {len(failed)}")
    return {"assignment": published, "already_published": False,
            "created": created, "skipped": skipped, "failed": failed,
            "deadline_sync_failed": deadline_sync_failed,
            "student_count": len(scoped_members),
            "targeted": target_set is not None}


def _ensure_student_task(student_id: str, course: Dict[str, Any],
                         assignment: Dict[str, Any],
                         *,
                         sync_deadline: bool = True) -> Dict[str, Any]:
    """为单个学生幂等物化作业任务，并按需同步有效教师截止约束。

    发布与迟入班补建共用，保证任务口径一致。
    返回 {"task_id", "existed", "error"?}；任务创建失败时 task_id=None。
    """
    from services import learning_service, plan_adjustment
    existed = bool(learning_service.find_teacher_tasks(student_id, assignment["id"]))
    task_id = learning_service.create_teacher_task(
        student_id, course["subject_id"],
        title=f"【{course['title']}】{assignment['title']}",
        description=assignment.get("description") or "教师布置的作业",
        task_type="QUIZ" if assignment["assign_type"] == "quiz" else "PRACTICE",
        knowledge_point="、".join(assignment.get("knowledge_points") or []) or None,
        planned_date=assignment.get("due_date"),
        estimated_minutes=int(assignment.get("estimated_minutes") or 30),
        source_id=assignment["id"])
    if not task_id:
        return {"task_id": None, "existed": existed, "error": "任务创建失败"}
    result: Dict[str, Any] = {"task_id": task_id, "existed": existed}
    if sync_deadline:
        try:
            plan_adjustment.sync_teacher_deadline_from_assignments(
                student_id, course["subject_id"]
            )
        except Exception as e:
            result["error"] = f"截止时间同步失败：{e}"
    return result


def materialize_published_tasks(user_id: str, class_id: str) -> int:
    """为（迟）入班学生补建该班所有已发布作业的任务（幂等）。

    发布只对当时在班学生生效；之后入班的学生若没有任务，作答将无法归属到作业、
    也永远无法标记完成。入班时调用本函数补齐。返回确保存在的任务数。
    """
    klass = td.get_class(class_id)
    course = td.get_course(klass["course_id"]) if klass else None
    if not klass or not course:
        return 0
    ensured = 0
    for a in td.list_assignments_for_classes([class_id], status="published"):
        if not td.assignment_targets_student(a, user_id):
            continue
        r = _ensure_student_task(user_id, course, a)
        if r["task_id"]:
            ensured += 1
        else:
            logger.warning(f"入班补建作业任务失败: user={user_id} assignment={a['id']}")
    return ensured


def update_assignment(user_id: str, assignment_id: str, *, title: Optional[str] = None,
                      description: Optional[str] = None, due_date: Optional[str] = None,
                      knowledge_points: Optional[List[str]] = None,
                      estimated_minutes: Optional[int] = None,
                      question_ids: Optional[List[str]] = None,
                      target_student_ids: Any = _UNSET) -> Dict[str, Any]:
    """原子更新草稿作业：先全量校验所有参数，再通过单事务同时更新作业字段与题目列表。

    `target_student_ids` 使用 `_UNSET` 哨兵区分“未传（保留原目标）”与“显式传 None（切回整班）”；
    显式传空列表 `[]` 或仅空白项会被 `validate_target_students` 以 400 拒绝。
    """
    assignment = td.get_assignment(assignment_id)
    if not assignment:
        raise TeachingError("作业不存在", "not_found")
    course = access.require_course_teacher(user_id, assignment["course_id"])
    if assignment["status"] != "draft":
        raise TeachingError("已发布的作业不能修改（如需变更请新建一次作业，"
                            "避免学生的截止时间被静默改动）", "invalid_request")
    _validate_due(due_date)
    if question_ids is not None:
        _assert_questions_belong(course["subject_id"], question_ids)

    fields: Dict[str, Any] = {}
    if title is not None:
        if not title.strip():
            raise TeachingError("作业标题不能为空", "invalid_request")
        fields["title"] = title.strip()
    if description is not None:
        fields["description"] = description
    if due_date is not None:
        fields["due_date"] = due_date
    if knowledge_points is not None:
        fields["knowledge_points_json"] = json.dumps(knowledge_points, ensure_ascii=False)
    if estimated_minutes is not None:
        try:
            est_val = int(estimated_minutes)
        except (TypeError, ValueError):
            raise TeachingError("预计时长必须是正整数分钟数", "invalid_request")
        if est_val <= 0 or est_val > 600:
            raise TeachingError("预计时长应在 1-600 分钟之间", "invalid_request")
        fields["estimated_minutes"] = est_val
    if target_student_ids is not _UNSET:
        if target_student_ids is None:
            fields["target_student_ids_json"] = None
        else:
            valid_targets = validate_target_students(assignment["class_id"], target_student_ids)
            fields["target_student_ids_json"] = json.dumps(valid_targets, ensure_ascii=False)

    updated = td.update_assignment_atomic(
        assignment_id, fields=fields, question_ids=question_ids)
    td.audit(course["id"], user_id, "assignment.update", "assignment", assignment_id, {})
    return updated


def list_teacher_assignments(user_id: str, course_id: str,
                             class_id: Optional[str] = None) -> List[Dict[str, Any]]:
    access.require_course_teacher(user_id, course_id)
    from services import quiz_service
    rows = td.list_assignments(course_id=course_id, class_id=class_id)
    if not rows:
        return []
    # 批量取题目与统计：此前逐作业回查题目、逐题查公开视图、逐学生查任务/作答（N+1）
    qmap = td.assignment_questions_map([a["id"] for a in rows])
    all_qids = list(dict.fromkeys(q for qs in qmap.values() for q in qs))
    qpub = quiz_service.get_questions_public_map(
        all_qids, viewer_user_id=user_id, check_visibility=False
    )
    stats = _publish_stats_batch(rows)
    out = []
    for a in rows:
        questions = [{**qpub[q], "channel": "teacher_assignment", "channel_label": "教师作业"}
                     for q in qmap.get(a["id"], []) if q in qpub]
        out.append({**a, "questions": questions, "publish_stats": stats[a["id"]]})
    return out


def close_assignment(user_id: str, assignment_id: str) -> Dict[str, Any]:
    assignment = td.get_assignment(assignment_id)
    if not assignment:
        raise TeachingError("作业不存在", "not_found")
    access.require_course_teacher(user_id, assignment["course_id"])
    closed = td.close_assignment(assignment_id)
    try:
        from services import plan_adjustment
        members = td.list_members(closed["class_id"], status="active")
        for m in members:
            if not td.assignment_targets_student(closed, m["user_id"]):
                continue
            try:
                plan_adjustment.sync_teacher_deadline_from_assignments(
                    m["user_id"], closed["subject_id"]
                )
            except Exception as sync_err:
                logger.warning(
                    f"关闭作业后同步教师截止时间失败: assignment={assignment_id} "
                    f"user={m['user_id']} err={sync_err}"
                )
    except Exception as e:
        logger.warning(f"关闭作业后批量同步教师截止时间失败: assignment={assignment_id} err={e}")
    td.audit(assignment["course_id"], user_id, "assignment.close", "assignment",
             assignment_id, {})
    return closed


# ==================== 题目与作答 ====================

def _assignment_questions_public(
    assignment_id: str,
    *,
    viewer_user_id: Optional[str] = None,
    check_visibility: bool = True,
) -> List[Dict[str, Any]]:
    """题目（不含标准答案；教师端也不需要下发答案，避免误泄露）

    修复（2026-10-04）：这里补上 **渠道** 字段，与 **依据来源** 分开表达：
      - `source` / `source_label`：题目**依据**（课程知识库 / 笔记 / 联网资料 / AI 通用知识）；
      - `channel` / `channel_label`：题目**渠道**（教师作业 / 学生自测）。
    此前出题时把渠道写进了 `source`（"teacher_assignment"），既覆盖了真实依据，
    又让前端只能显示一个固定标签（且该键在来源标签表里并不存在）。
    """
    from services import quiz_service
    out = []
    assignment = td.get_assignment(assignment_id) or {}
    for qid in assignment.get("question_ids") or []:
        q = quiz_service.get_question_public(
            qid, viewer_user_id=viewer_user_id, check_visibility=check_visibility
        )
        if q:
            out.append({**q, "channel": "teacher_assignment", "channel_label": "教师作业"})
    return out


def _publish_stats(assignment: Dict[str, Any]) -> Dict[str, Any]:
    """发布范围与完成情况（单作业入口；口径与批量版完全一致）"""
    return _publish_stats_batch([assignment])[assignment["id"]]


def _publish_stats_batch(assignments: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """批量计算发布统计（按作业 id 键控）。

    题目/任务/作答各一次批量查询，替代逐作业×逐学生的 N+1；
    作答归属口径不变：只认 source_task_id 属于该生本作业任务的作答。
    """
    from services import learning_service
    out: Dict[str, Dict[str, Any]] = {}
    published = []
    for a in assignments:
        if a["status"] == "draft":
            out[a["id"]] = {"published": False}
        else:
            published.append(a)
    if not published:
        return out
    aids = [a["id"] for a in published]
    qmap = td.assignment_questions_map(aids)
    members_by_class: Dict[str, List[Dict[str, Any]]] = {}
    for a in published:
        if a["class_id"] not in members_by_class:
            members_by_class[a["class_id"]] = td.list_members(a["class_id"], status="active")
    all_uids = list({m["user_id"] for ms in members_by_class.values() for m in ms})
    tasks_multi = learning_service.find_teacher_tasks_multi(all_uids, aids)
    all_qids = list({q for qs in qmap.values() for q in qs})
    all_tids = [t["id"] for ts in tasks_multi.values() for t in ts]
    answered = _answered_user_task_pairs(all_uids, all_qids, all_tids)
    for a in published:
        qids = qmap.get(a["id"], [])
        target_ids = a.get("target_student_ids")
        target_set = set(target_ids) if target_ids is not None else None
        members = [
            m for m in members_by_class[a["class_id"]]
            if target_set is None or m["user_id"] in target_set
        ]
        attempted_students, completed = set(), 0
        for member in members:
            uid = member["user_id"]
            tasks = tasks_multi.get((uid, a["id"]), [])
            if tasks and all(t.get("status") == "COMPLETED" for t in tasks):
                completed += 1
            if qids and any((uid, t["id"]) in answered for t in tasks):
                attempted_students.add(uid)
        out[a["id"]] = {
            "published": True,
            "targeted": target_set is not None,
            "student_count": len(members),
            "task_completed_count": completed,
            "answered_student_count": len(attempted_students),
            "question_count": len(qids),
        }
    return out


def _answered_user_task_pairs(user_ids: List[str], question_ids: List[str],
                              task_ids: List[str]) -> set:
    """(user_id, source_task_id) 集合：存在归属作答的学生-任务对（单查询）。"""
    from services import quiz_service
    if not user_ids or not question_ids or not task_ids:
        return set()
    conn = quiz_service._get_db()
    try:
        umarks = ",".join("?" for _ in user_ids)
        qmarks = ",".join("?" for _ in question_ids)
        tmarks = ",".join("?" for _ in task_ids)
        rows = conn.execute(
            f"""SELECT DISTINCT user_id, source_task_id FROM quiz_attempts
               WHERE user_id IN ({umarks}) AND question_id IN ({qmarks})
                 AND source_task_id IN ({tmarks})""",
            [*user_ids, *question_ids, *task_ids]).fetchall()
        return {(r["user_id"], r["source_task_id"]) for r in rows}
    finally:
        conn.close()


# ==================== 学生侧 ====================

def list_student_assignments(user_id: str, course_id: Optional[str] = None,
                             class_id: Optional[str] = None) -> List[Dict[str, Any]]:
    """
    学生可见的作业：只返回已发布/已关闭的**自己班级**的作业，且不含标准答案。
    """
    class_ids = [class_id] if class_id else access.student_class_ids(user_id)
    if class_id:
        access.require_class_member(user_id, class_id)
    rows = [a for a in td.list_assignments_for_classes(class_ids, status=None)
            if a["status"] != "draft"  # 草稿对学生完全不可见
            and td.assignment_targets_student(a, user_id)
            and (not course_id or a["course_id"] == course_id)]
    if not rows:
        return []
    from services import learning_service, quiz_service
    # 批量查询替代逐作业 N+1（题目/任务/作答各一次）；归属口径与详情接口一致。
    # 题目列表以 assignment_questions 表为权威（列表接口返回不含 question_ids，
    # 历史 B4 缺陷即由此而来）。
    aids = [a["id"] for a in rows]
    qmap = td.assignment_questions_map(aids)
    all_qids = list(dict.fromkeys(q for qs in qmap.values() for q in qs))
    qpub = quiz_service.get_questions_public_map(
        all_qids, viewer_user_id=user_id, check_visibility=True
    )
    tasks_map = learning_service.find_teacher_tasks_map(user_id, aids)
    all_tids = [t["id"] for ts in tasks_map.values() for t in ts]
    grouped = _student_attempts_grouped(user_id, all_qids, all_tids)
    klass_cache: Dict[str, Dict[str, Any]] = {}
    course_cache: Dict[str, Dict[str, Any]] = {}
    out = []
    for a in rows:
        qids = qmap.get(a["id"], [])
        tids = {t["id"] for t in tasks_map.get(a["id"], [])}
        attempts = {qid: item for (tid, qid), item in grouped.items() if tid in tids}
        if a["class_id"] not in klass_cache:
            klass_cache[a["class_id"]] = td.get_class(a["class_id"]) or {}
        if a["course_id"] not in course_cache:
            course_cache[a["course_id"]] = td.get_course(a["course_id"]) or {}
        questions = [{**qpub[q], "channel": "teacher_assignment", "channel_label": "教师作业"}
                     for q in qids if q in qpub]
        out.append({
            "id": a["id"],
            "title": a["title"],
            "description": a["description"],
            "due_date": a["due_date"],
            "status": a["status"],
            "course_id": a["course_id"],
            "course_title": course_cache[a["course_id"]].get("title"),
            "subject_id": course_cache[a["course_id"]].get("subject_id"),
            "class_id": a["class_id"],
            "class_name": klass_cache[a["class_id"]].get("name"),
            "purpose": a.get("purpose") or "regular",
            "targeted": a.get("target_student_ids") is not None,
            "source_review_plan_id": a.get("source_review_plan_id"),
            "knowledge_points": a.get("knowledge_points") or [],
            "questions": questions,
            "submitted": len(attempts),
            "question_count": len(qids),
            "results": attempts,
            "published_at": a.get("published_at"),
        })
    return out


def _attempt_row_item(r: Any) -> Dict[str, Any]:
    """作答行 → 前端结果项（含教师改判回流）；列表/详情共用同一投影。"""
    item: Dict[str, Any] = {
        "is_correct": None if r["is_correct"] is None else bool(r["is_correct"]),
        "attempt_no": r["attempt_no"],
        "grade_status": r["grade_status"],
        "created_at": r["created_at"],
        "ai_feedback": r["ai_feedback"],
    }
    if r["teacher_is_correct"] is not None:
        item["teacher_regraded"] = True
        item["teacher_is_correct"] = bool(r["teacher_is_correct"])
        item["teacher_reason"] = r["teacher_reason"]
        item["teacher_graded_at"] = r["teacher_graded_at"]
        item["orig_is_correct"] = (
            None if r["orig_is_correct"] is None else bool(r["orig_is_correct"])
        )
    return item


def _student_attempts_grouped(user_id: str, question_ids: List[str],
                              task_ids: List[str]) -> Dict[tuple, Dict[str, Any]]:
    """(source_task_id, question_id) → 归属范围内最新一次作答（单查询）。

    归属口径：只统计 source_task_id 属于给定任务的作答。自主练习/聊天/复习重做
    （无任务或属于其它任务）不计入——同一题被两次作业复用、或学生自主练习时，
    不会把别处的答案串进本作业；错题重做也不会改写历史作业结果。
    """
    from services import learning_data, quiz_service
    if not question_ids or not task_ids:
        return {}
    conn = quiz_service._get_db()
    try:
        learning_data.ensure_columns(conn, "quiz_attempts")
        marks = ",".join("?" for _ in question_ids)
        tmarks = ",".join("?" for _ in task_ids)
        rows = conn.execute(
            f"""SELECT question_id, source_task_id, is_correct, attempt_no, created_at,
                       grade_status, orig_is_correct, teacher_is_correct, teacher_reason,
                       teacher_graded_at, ai_feedback
                FROM quiz_attempts WHERE user_id=? AND question_id IN ({marks})
                  AND source_task_id IN ({tmarks})
                ORDER BY attempt_no ASC""",
            [user_id, *question_ids, *task_ids]).fetchall()
    finally:
        conn.close()
    out: Dict[tuple, Dict[str, Any]] = {}
    for r in rows:
        out[(r["source_task_id"], r["question_id"])] = _attempt_row_item(r)
    return out


def _student_attempt_map(user_id: str, question_ids: List[str],
                         task_ids: List[str]) -> Dict[str, Dict[str, Any]]:
    """学生对本次作业各题的作答结果（已判分；含教师改判与评语回流）。

    每题取归属范围内 attempt_no 最大的一次；归属口径见 _student_attempts_grouped。
    """
    grouped = _student_attempts_grouped(user_id, question_ids, task_ids)
    return {qid: item for (_tid, qid), item in grouped.items()}


def assignment_for_student(user_id: str, assignment_id: str) -> Dict[str, Any]:
    """学生打开一次作业（含题目，不含答案）；必须是自己班级已发布的作业"""
    assignment = td.get_assignment(assignment_id)
    if not assignment:
        raise TeachingError("作业不存在", "not_found")
    if assignment["status"] == "draft":
        raise TeachingError("作业不存在", "not_found")  # 草稿对外一律"不存在"
    access.require_class_member(user_id, assignment["class_id"])
    if not td.assignment_targets_student(assignment, user_id):
        raise TeachingError("该定向练习未指派给你", "forbidden")
    course = td.get_course(assignment["course_id"]) or {}
    tasks = _student_tasks(user_id, assignment_id)
    if not tasks and assignment["status"] == "published" and course:
        # 自愈：入班补建上线前的存量迟入班学生没有任务，打开作业时补建（幂等），
        # 否则其作答永远无法归属到本作业。
        _ensure_student_task(user_id, course, assignment)
        tasks = _student_tasks(user_id, assignment_id)
    klass = td.get_class(assignment["class_id"]) or {}
    qids = assignment.get("question_ids") or []
    results = _student_attempt_map(user_id, qids, [t["id"] for t in tasks])
    # 显式学生安全白名单：严禁回传 target_student_ids / source_review_plan_id / created_by
    return {
        "id": assignment["id"],
        "title": assignment["title"],
        "description": assignment["description"],
        "assign_type": assignment.get("assign_type"),
        "due_date": assignment["due_date"],
        "status": assignment["status"],
        "estimated_minutes": assignment.get("estimated_minutes"),
        "course_id": assignment["course_id"],
        "course_title": course.get("title"),
        "class_id": assignment["class_id"],
        "class_name": klass.get("name"),
        "subject_id": assignment.get("subject_id"),
        "knowledge_points": assignment.get("knowledge_points") or [],
        "purpose": assignment.get("purpose"),
        "targeted": assignment.get("target_student_ids") is not None,
        "questions": _assignment_questions_public(
            assignment_id, viewer_user_id=user_id, check_visibility=True
        ),
        "question_count": len(qids),
        "submitted": len(results),
        "my_tasks": tasks,
        "results": results,
        "published_at": assignment.get("published_at"),
        "closed_at": assignment.get("closed_at"),
    }


def _student_tasks(user_id: str, assignment_id: str) -> List[Dict[str, Any]]:
    from services import learning_service
    return learning_service.find_teacher_tasks(user_id, assignment_id)


def complete_assignment_task(user_id: str, assignment_id: str) -> Dict[str, Any]:
    """
    学生完成作业任务（在作业页点"完成"时调用）。

    只在**题目都作答过**时才置为完成，避免"没做题就算完成"。
    """
    assignment = td.get_assignment(assignment_id)
    if not assignment:
        raise TeachingError("作业不存在", "not_found")
    access.require_class_member(user_id, assignment["class_id"])
    if not td.assignment_targets_student(assignment, user_id):
        raise TeachingError("该定向练习未指派给你", "forbidden")
    qids = assignment.get("question_ids") or []
    tasks = _student_tasks(user_id, assignment_id)
    answered = _student_attempt_map(user_id, qids, [t["id"] for t in tasks])
    if qids and len(answered) < len(qids):
        raise TeachingError(
            f"还有 {len(qids) - len(answered)} 道题没有作答，完成后才能标记完成",
            "invalid_request")
    from services import learning_service
    updated = []
    for task in tasks:
        if task.get("status") == "COMPLETED":
            continue
        result = learning_service.complete_task(user_id, task["id"])
        updated.append(result)
    try:
        from services import plan_adjustment
        plan_adjustment.sync_teacher_deadline_from_assignments(user_id, assignment["subject_id"])
    except Exception as sync_err:
        logger.warning(
            f"完成作业后同步教师截止时间失败: assignment={assignment_id} "
            f"user={user_id} err={sync_err}"
        )
    return {"assignment_id": assignment_id, "completed_tasks": len(updated)}


__all__ = [
    "create_assignment", "generate_questions", "publish", "update_assignment",
    "list_teacher_assignments", "close_assignment",
    "list_student_assignments", "assignment_for_student", "complete_assignment_task",
    "materialize_published_tasks",
]
