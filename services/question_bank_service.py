"""教师端结构化题库管理服务（2026-12-20）

职责：
- 提供课程级题目 CRUD（列表分页/搜索/筛选、教师详情、新建、编辑、删除）
- 统一严格校验：评分点 ID 唯一、标签非空、分值 > 0、合计 == full_score（误差 ≤ 1e-4）
- 诚实不可变约束：已被已发布/已关闭作业引用或已有学生作答的题目，
  禁止修改题干/知识点/题型/选项/答案/满分/评分点（409 conflict），
  避免静默改写历史判分与统计；仅允许补充解析/分步提示/教材出处/参考步骤。
- 删除策略明确：
  - 被任意作业引用（draft/published/closed）→ 409 拒绝并列出作业名；
  - 未被作业引用但已有历史作答 → 软删除（置 deleted_at），保留历史作答/错题本/掌握度；
  - 未引用且无作答 → 物理删除。
- 答案隔离：列表接口不含标准答案/参考步骤/解析；学生端继续走 quiz_service.to_public()。
- 教材出处选项从 services.page_index 读取真实页面索引（0 基页码 + 1 基 display_page），不硬编码。
"""

from __future__ import annotations

import json
import sqlite3
from typing import Any, Dict, List, Optional, Tuple

from services import learning_data
from services import quiz_service
from services import teaching_access as access
from services import teaching_data as td
from services.teaching_data import TeachingError
from utils.logger import logger

_SUM_EPS = 1e-4
_LOCKED_GRADING_FIELDS = (
    "question",
    "stem",
    "knowledge_point",
    "type",
    "question_type",
    "options",
    "answer",
    "full_score",
    "scoring_points",
)


def _json_load(raw: Any, default: Any) -> Any:
    if raw is None or raw == "":
        return default
    if isinstance(raw, (list, dict)):
        return raw
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return default


def _normalize_text_list(raw: Any) -> Optional[List[str]]:
    if raw is None:
        return None
    if not isinstance(raw, list):
        raise TeachingError("步骤或提示必须是字符串数组", "invalid_request")
    out = [str(item).strip() for item in raw if str(item).strip()]
    return out or None


def _normalize_textbook_source(raw: Any) -> Optional[Dict[str, Any]]:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise TeachingError("教材出处格式不正确", "invalid_request")
    if not raw:
        return None
    out: Dict[str, Any] = {}
    if raw.get("doc_id"):
        out["doc_id"] = str(raw["doc_id"]).strip()
    if raw.get("file_name"):
        out["file_name"] = str(raw["file_name"]).strip()
    if raw.get("page") is not None and raw.get("page") != "":
        try:
            page_no = int(raw["page"])
        except (TypeError, ValueError):
            raise TeachingError("教材页码必须是整数（0 基）", "invalid_request")
        if page_no < 0:
            raise TeachingError("教材页码不能为负数", "invalid_request")
        out["page"] = page_no
        out["display_page"] = int(raw.get("display_page")) if raw.get("display_page") is not None else page_no + 1
    elif raw.get("display_page") is not None and raw.get("display_page") != "":
        try:
            dp = int(raw["display_page"])
        except (TypeError, ValueError):
            raise TeachingError("教材展示页码必须是整数", "invalid_request")
        if dp < 1:
            raise TeachingError("教材展示页码必须 ≥ 1", "invalid_request")
        out["display_page"] = dp
        out["page"] = dp - 1
    if raw.get("printed_page"):
        out["printed_page"] = str(raw["printed_page"]).strip()
    if raw.get("snippet"):
        out["snippet"] = str(raw["snippet"]).strip()[:200]
    return out or None


def validate_scoring_points(raw_points: Any, full_score: float) -> Optional[List[Dict[str, Any]]]:
    """严格校验评分点：非空、id 唯一、分值 > 0、合计 == full_score。"""
    if raw_points is None:
        return None
    if not isinstance(raw_points, list):
        raise TeachingError("评分点必须是数组", "invalid_request")
    if len(raw_points) == 0:
        return None

    seen_ids = set()
    cleaned: List[Dict[str, Any]] = []
    total = 0.0
    for idx, item in enumerate(raw_points, start=1):
        if not isinstance(item, dict):
            raise TeachingError(f"第 {idx} 个评分点格式不正确", "invalid_request")
        pid = str(item.get("id") or "").strip()
        if not pid:
            raise TeachingError(f"第 {idx} 个评分点缺少唯一编号（id）", "invalid_request")
        if pid in seen_ids:
            raise TeachingError(f"评分点编号重复：{pid}", "invalid_request")
        seen_ids.add(pid)

        label = str(item.get("label") or "").strip()
        if not label:
            raise TeachingError(f"评分点 {pid} 缺少说明文本（label）", "invalid_request")

        raw_fs = item.get("full_score") if item.get("full_score") is not None else item.get("fullScore")
        try:
            fs = float(raw_fs)
        except (TypeError, ValueError):
            raise TeachingError(f"评分点 {pid} 的分值必须是数字", "invalid_request")
        if fs <= 0:
            raise TeachingError(f"评分点 {pid} 的分值必须大于 0", "invalid_request")
        total += fs
        cleaned.append({"id": pid, "label": label, "full_score": round(fs, 4)})

    if abs(total - full_score) > _SUM_EPS:
        raise TeachingError(
            f"评分点分值合计（{round(total, 4)}）必须等于题目满分（{round(full_score, 4)}）",
            "invalid_request",
        )
    return cleaned


def validate_question_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    """统一校验新建/编辑题目参数（绝不编造评分点或参考步骤）。"""
    kp = str(payload.get("knowledge_point") or "").strip()
    if not kp:
        raise TeachingError("知识点不能为空", "invalid_request")

    stem = str(payload.get("question") or payload.get("stem") or "").strip()
    if not stem:
        raise TeachingError("题干不能为空", "invalid_request")

    qtype = str(payload.get("type") or payload.get("question_type") or "short_answer").strip()
    if qtype not in learning_data.QUESTION_TYPES:
        raise TeachingError(
            f"不支持的题型：{qtype}（可选：{' / '.join(learning_data.QUESTION_TYPES)}）",
            "invalid_request",
        )

    try:
        full_score = float(payload.get("full_score") if payload.get("full_score") is not None else 1.0)
    except (TypeError, ValueError):
        raise TeachingError("题目满分必须是数字", "invalid_request")
    if full_score <= 0:
        raise TeachingError("题目满分必须大于 0", "invalid_request")
    full_score = round(full_score, 4)

    raw_options = payload.get("options")
    options = quiz_service.build_options(qtype, raw_options)
    if qtype == "single_choice" and len(options) < 2:
        raise TeachingError("单选题至少需要 2 个非空选项", "invalid_request")

    raw_answer = str(payload.get("answer") or "").strip()
    mapping = quiz_service.map_answer_to_option(qtype, options, raw_answer)
    if qtype in ("single_choice", "judgement"):
        if not raw_answer or mapping["ambiguous"] or mapping["correct_option_id"] is None:
            raise TeachingError("请为客观题指定可唯一匹配的正确答案（选项 ID 或完整选项文本）", "invalid_request")

    scoring_points = validate_scoring_points(payload.get("scoring_points"), full_score)
    reference_steps = _normalize_text_list(payload.get("reference_steps"))
    hints = _normalize_text_list(payload.get("hints"))
    textbook_source = _normalize_textbook_source(payload.get("textbook_source"))
    explanation = str(payload.get("explanation") or "").strip()

    return {
        "knowledge_point": kp,
        "type": qtype,
        "question": stem,
        "options": options,
        "correct_option_id": mapping["correct_option_id"],
        "reference_answer": mapping["reference_answer"],
        "explanation": explanation,
        "full_score": full_score,
        "scoring_points": scoring_points,
        "reference_steps": reference_steps,
        "hints": hints,
        "textbook_source": textbook_source,
    }


def _require_question_course(user_id: str, question_id: str) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """校验题目存在且当前教师拥有该题所属课程。"""
    q = quiz_service.get_question_admin(question_id)
    if not q or q.get("deleted_at"):
        raise TeachingError("题目不存在", "not_found")
    owner = td.subject_owner(q["subject_id"])
    if not owner:
        raise TeachingError("该题目不属于你名下的任何课程", "forbidden")
    course = access.require_course_teacher(user_id, owner["course_id"])
    return q, course


def _attempt_counts_map(question_ids: List[str]) -> Dict[str, int]:
    if not question_ids:
        return {}
    conn = learning_data._get_db()
    try:
        marks = ",".join("?" for _ in question_ids)
        rows = conn.execute(
            f"SELECT question_id, COUNT(*) AS c FROM quiz_attempts "
            f"WHERE question_id IN ({marks}) GROUP BY question_id",
            list(question_ids),
        ).fetchall()
        return {r["question_id"]: int(r["c"]) for r in rows}
    finally:
        conn.close()


def _assignment_refs_map(question_ids: List[str]) -> Dict[str, List[Dict[str, Any]]]:
    if not question_ids:
        return {}
    conn = td._get_db()
    try:
        marks = ",".join("?" for _ in question_ids)
        rows = conn.execute(
            f"""SELECT aq.question_id, a.id, a.title, a.status, a.class_id
                FROM assignment_questions aq
                JOIN assignments a ON a.id = aq.assignment_id
                WHERE aq.question_id IN ({marks})
                ORDER BY a.created_at DESC""",
            list(question_ids),
        ).fetchall()
        out: Dict[str, List[Dict[str, Any]]] = {}
        for r in rows:
            out.setdefault(r["question_id"], []).append({
                "id": r["id"],
                "title": r["title"],
                "status": r["status"],
                "class_id": r["class_id"],
            })
        return out
    finally:
        conn.close()


def get_question_constraints(question_id: str) -> Dict[str, Any]:
    attempt_count = _attempt_counts_map([question_id]).get(question_id, 0)
    refs = _assignment_refs_map([question_id]).get(question_id, [])
    has_published_ref = any(r["status"] in ("published", "closed") for r in refs)
    locked = (attempt_count > 0) or has_published_ref
    reasons: List[str] = []
    if attempt_count > 0:
        reasons.append(f"已有 {attempt_count} 条学生作答记录")
    if has_published_ref:
        pub_titles = [r["title"] for r in refs if r["status"] in ("published", "closed")]
        reasons.append(f"已被已发布/已关闭作业引用（{'、'.join(pub_titles[:3])}）")
    return {
        "attempt_count": attempt_count,
        "has_attempts": attempt_count > 0,
        "referenced_assignments": refs,
        "assignment_ref_count": len(refs),
        "has_published_ref": has_published_ref,
        "grading_locked": locked,
        "lock_reason": "；".join(reasons) if reasons else None,
        "locked_fields": list(_LOCKED_GRADING_FIELDS) if locked else [],
    }


def list_course_questions(
    user_id: str,
    course_id: str,
    *,
    search: Optional[str] = None,
    qtype: Optional[str] = None,
    knowledge_point: Optional[str] = None,
    page: int = 1,
    page_size: int = 20,
) -> Dict[str, Any]:
    """分页列出课程题库（**不含标准答案/参考步骤/解析**）。"""
    course = access.require_course_teacher(user_id, course_id)
    subject_id = course["subject_id"]
    page = max(1, int(page or 1))
    page_size = max(1, min(int(page_size or 20), 100))

    conn = learning_data._get_db()
    try:
        learning_data.ensure_columns(conn, "quiz_questions")
        where = ["subject_id = ?", "(deleted_at IS NULL OR deleted_at = '')"]
        params: List[Any] = [subject_id]
        if qtype and qtype in learning_data.QUESTION_TYPES:
            where.append("question_type = ?")
            params.append(qtype)
        if knowledge_point and knowledge_point.strip():
            where.append("knowledge_point_name = ?")
            params.append(knowledge_point.strip())
        if search and search.strip():
            kw = f"%{search.strip()}%"
            where.append("(stem LIKE ? OR knowledge_point_name LIKE ?)")
            params.extend([kw, kw])

        clause = " AND ".join(where)
        total = int(conn.execute(f"SELECT COUNT(*) FROM quiz_questions WHERE {clause}", params).fetchone()[0])
        offset = (page - 1) * page_size
        rows = conn.execute(
            f"""SELECT id, question_type, stem, options_json, knowledge_point_id,
                       knowledge_point_name, full_score, scoring_points_json,
                       reference_steps_json, hints_json, textbook_source_json,
                       source, version, created_at
                FROM quiz_questions
                WHERE {clause}
                ORDER BY created_at DESC, rowid DESC
                LIMIT ? OFFSET ?""",
            [*params, page_size, offset],
        ).fetchall()
    finally:
        conn.close()

    qids = [r["id"] for r in rows]
    att_map = _attempt_counts_map(qids)
    ref_map = _assignment_refs_map(qids)

    items: List[Dict[str, Any]] = []
    for r in rows:
        sp = _json_load(r["scoring_points_json"], []) or []
        rs = _json_load(r["reference_steps_json"], []) or []
        hs = _json_load(r["hints_json"], []) or []
        tb = _json_load(r["textbook_source_json"], None)
        refs = ref_map.get(r["id"], [])
        att_cnt = att_map.get(r["id"], 0)
        has_pub = any(x["status"] in ("published", "closed") for x in refs)
        fs = float(r["full_score"]) if r["full_score"] is not None else 1.0
        items.append({
            "id": r["id"],
            "question": r["stem"],
            "type": r["question_type"],
            "options": _json_load(r["options_json"], []),
            "knowledge_point_id": r["knowledge_point_id"],
            "knowledge_point": r["knowledge_point_name"],
            "full_score": round(fs, 4),
            "scoring_point_count": len(sp) if isinstance(sp, list) else 0,
            "has_reference_steps": bool(rs),
            "hint_count": len(hs) if isinstance(hs, list) else 0,
            "textbook_source": tb,
            "source": r["source"],
            "version": r["version"] or 1,
            "created_at": r["created_at"],
            "attempt_count": att_cnt,
            "assignment_ref_count": len(refs),
            "has_published_ref": has_pub,
            "grading_locked": (att_cnt > 0) or has_pub,
        })

    return {
        "course_id": course_id,
        "subject_id": subject_id,
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
    }


def get_question_teacher_detail(user_id: str, question_id: str) -> Dict[str, Any]:
    """教师视角题目详情（含标准答案、评分点、参考步骤与修改/删除约束）。"""
    q, course = _require_question_course(user_id, question_id)
    constraints = get_question_constraints(question_id)
    options = _json_load(q.get("options_json"), [])
    fs = float(q["full_score"]) if q.get("full_score") is not None else 1.0
    return {
        "id": q["id"],
        "course_id": course["id"],
        "subject_id": q["subject_id"],
        "question": q["stem"],
        "type": q["question_type"],
        "options": options,
        "knowledge_point_id": q["knowledge_point_id"],
        "knowledge_point": q["knowledge_point_name"],
        "correct_option_id": q.get("correct_option_id"),
        "reference_answer": q.get("reference_answer") or "",
        "explanation": q.get("explanation") or "",
        "full_score": round(fs, 4),
        "scoring_points": _json_load(q.get("scoring_points_json"), []) or [],
        "reference_steps": _json_load(q.get("reference_steps_json"), []) or [],
        "hints": _json_load(q.get("hints_json"), []) or [],
        "textbook_source": _json_load(q.get("textbook_source_json"), None),
        "source": q.get("source"),
        "version": q.get("version") or 1,
        "created_at": q.get("created_at"),
        "constraints": constraints,
    }


def create_course_question(user_id: str, course_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    """教师录入结构化题目（严格评分点校验 + 重复题干检测）。"""
    course = access.require_course_teacher(user_id, course_id)
    validated = validate_question_payload(payload)
    subject_id = course["subject_id"]
    chash = quiz_service._content_hash(subject_id, validated["type"], validated["question"])

    conn = learning_data._get_db()
    try:
        learning_data.ensure_columns(conn, "quiz_questions")
        dup = conn.execute(
            "SELECT id, deleted_at FROM quiz_questions WHERE subject_id=? AND content_hash=?",
            (subject_id, chash),
        ).fetchone()
        if dup and not dup["deleted_at"]:
            raise TeachingError("本课程题库已存在相同题型与题干的题目，请直接编辑原题", "conflict")
    finally:
        conn.close()

    created = quiz_service.persist_questions(
        subject_id=subject_id,
        knowledge_point_name=validated["knowledge_point"],
        questions=[{
            "type": validated["type"],
            "question": validated["question"],
            "options": [o["text"] for o in validated["options"]] if validated["options"] else None,
            "answer": validated["correct_option_id"] or validated["reference_answer"],
            "explanation": validated["explanation"],
            "full_score": validated["full_score"],
            "scoring_points": validated["scoring_points"],
            "reference_steps": validated["reference_steps"],
            "hints": validated["hints"],
            "textbook_source": validated["textbook_source"],
        }],
        source="knowledge_base",
    )
    if not created:
        raise TeachingError("题目保存失败", "database_error")
    td.audit(course_id, user_id, "question.create", "question", created[0]["id"],
             {"type": validated["type"], "full_score": validated["full_score"]})
    return created[0]


def update_course_question(user_id: str, question_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    """编辑题目：已有作答或被已发布/已关闭作业引用时锁定判分相关字段（诚实 409）。"""
    q, course = _require_question_course(user_id, question_id)
    constraints = get_question_constraints(question_id)

    if constraints["grading_locked"]:
        # 检查请求是否试图修改被锁定的判分/结构字段
        changed_locked: List[str] = []
        old_options = _json_load(q.get("options_json"), [])
        old_sp = _json_load(q.get("scoring_points_json"), []) or []
        old_fs = round(float(q["full_score"]) if q.get("full_score") is not None else 1.0, 4)

        if "question" in payload or "stem" in payload:
            new_stem = str(payload.get("question") if "question" in payload else payload.get("stem") or "").strip()
            if new_stem != (q.get("stem") or "").strip():
                changed_locked.append("题干")
        if "knowledge_point" in payload:
            new_kp = str(payload.get("knowledge_point") or "").strip()
            if new_kp != (q.get("knowledge_point_name") or "").strip():
                changed_locked.append("知识点")
        if "type" in payload or "question_type" in payload:
            new_t = str(payload.get("type") if "type" in payload else payload.get("question_type") or "").strip()
            if new_t != q.get("question_type"):
                changed_locked.append("题型")
        if "full_score" in payload and payload["full_score"] is not None:
            try:
                new_fs = round(float(payload["full_score"]), 4)
            except (TypeError, ValueError):
                raise TeachingError("题目满分必须是数字", "invalid_request")
            if abs(new_fs - old_fs) > _SUM_EPS:
                changed_locked.append("满分")
        if "options" in payload and payload["options"] is not None:
            built = quiz_service.build_options(q["question_type"], payload["options"])
            if [o["text"] for o in built] != [o.get("text") for o in old_options]:
                changed_locked.append("选项")
        if "answer" in payload and payload["answer"] is not None:
            new_ans = str(payload["answer"]).strip()
            old_ans = str(q.get("correct_option_id") or q.get("reference_answer") or "").strip()
            if new_ans != old_ans:
                # 客观题允许传选项文本映射到同一 option_id
                mapping = quiz_service.map_answer_to_option(q["question_type"], old_options, new_ans)
                if q["question_type"] == "short_answer" or mapping["correct_option_id"] != q.get("correct_option_id"):
                    changed_locked.append("标准答案")
        if "scoring_points" in payload:
            new_sp = validate_scoring_points(payload["scoring_points"], old_fs) or []
            if new_sp != old_sp:
                changed_locked.append("评分点")

        if changed_locked:
            raise TeachingError(
                f"该题目{constraints['lock_reason']}，为避免静默改写历史判分，不允许修改：{'、'.join(changed_locked)}。"
                "你仍可补充解析、参考步骤、分步提示或教材出处；如需改动题面/分值，请新建题目。",
                "conflict",
            )

        # 仅更新安全的辅助字段
        explanation = str(payload.get("explanation")).strip() if "explanation" in payload and payload["explanation"] is not None else (q.get("explanation") or "")
        ref_steps = _normalize_text_list(payload["reference_steps"]) if "reference_steps" in payload else _json_load(q.get("reference_steps_json"), None)
        hints = _normalize_text_list(payload["hints"]) if "hints" in payload else _json_load(q.get("hints_json"), None)
        tb_src = _normalize_textbook_source(payload["textbook_source"]) if "textbook_source" in payload else _json_load(q.get("textbook_source_json"), None)
        conn = learning_data._get_db()
        try:
            conn.execute(
                """UPDATE quiz_questions
                   SET explanation=?, reference_steps_json=?, hints_json=?, textbook_source_json=?,
                       version=COALESCE(version, 1) + 1
                   WHERE id=?""",
                (
                    explanation,
                    json.dumps(ref_steps, ensure_ascii=False) if ref_steps else None,
                    json.dumps(hints, ensure_ascii=False) if hints else None,
                    json.dumps(tb_src, ensure_ascii=False) if tb_src else None,
                    question_id,
                ),
            )
            conn.commit()
        finally:
            conn.close()
        td.audit(course["id"], user_id, "question.update_notes", "question", question_id, {"locked": True})
        return get_question_teacher_detail(user_id, question_id)

    # 未锁定：允许完整校验后修改
    merged = {
        "knowledge_point": payload.get("knowledge_point") if "knowledge_point" in payload else q["knowledge_point_name"],
        "type": payload.get("type") if "type" in payload else (payload.get("question_type") if "question_type" in payload else q["question_type"]),
        "question": payload.get("question") if "question" in payload else (payload.get("stem") if "stem" in payload else q["stem"]),
        "options": payload.get("options") if "options" in payload else [o["text"] for o in _json_load(q.get("options_json"), [])],
        "answer": payload.get("answer") if "answer" in payload else (q.get("correct_option_id") or q.get("reference_answer") or ""),
        "explanation": payload.get("explanation") if "explanation" in payload else (q.get("explanation") or ""),
        "full_score": payload.get("full_score") if "full_score" in payload and payload["full_score"] is not None else (float(q["full_score"]) if q.get("full_score") is not None else 1.0),
        "scoring_points": payload.get("scoring_points") if "scoring_points" in payload else _json_load(q.get("scoring_points_json"), None),
        "reference_steps": payload.get("reference_steps") if "reference_steps" in payload else _json_load(q.get("reference_steps_json"), None),
        "hints": payload.get("hints") if "hints" in payload else _json_load(q.get("hints_json"), None),
        "textbook_source": payload.get("textbook_source") if "textbook_source" in payload else _json_load(q.get("textbook_source_json"), None),
    }
    validated = validate_question_payload(merged)
    chash = quiz_service._content_hash(q["subject_id"], validated["type"], validated["question"])
    kp_id = learning_data.ensure_knowledge_point(q["subject_id"], validated["knowledge_point"], source="knowledge_base") or ""

    conn = learning_data._get_db()
    try:
        conflict = conn.execute(
            "SELECT id FROM quiz_questions WHERE subject_id=? AND content_hash=? AND id<>?",
            (q["subject_id"], chash, question_id),
        ).fetchone()
        if conflict:
            raise TeachingError("修改后的题型与题干与本课程另一道题目重复", "conflict")
        conn.execute(
            """UPDATE quiz_questions
               SET knowledge_point_id=?, knowledge_point_name=?, question_type=?, stem=?,
                   options_json=?, correct_option_id=?, reference_answer=?, explanation=?,
                   full_score=?, scoring_points_json=?, reference_steps_json=?,
                   hints_json=?, textbook_source_json=?, content_hash=?,
                   version=COALESCE(version, 1) + 1
               WHERE id=?""",
            (
                kp_id,
                validated["knowledge_point"],
                validated["type"],
                validated["question"],
                json.dumps(validated["options"], ensure_ascii=False),
                validated["correct_option_id"],
                validated["reference_answer"],
                validated["explanation"],
                validated["full_score"],
                json.dumps(validated["scoring_points"], ensure_ascii=False) if validated["scoring_points"] else None,
                json.dumps(validated["reference_steps"], ensure_ascii=False) if validated["reference_steps"] else None,
                json.dumps(validated["hints"], ensure_ascii=False) if validated["hints"] else None,
                json.dumps(validated["textbook_source"], ensure_ascii=False) if validated["textbook_source"] else None,
                chash,
                question_id,
            ),
        )
        conn.commit()
    except sqlite3.Error as e:
        logger.error(f"题目更新失败 id={question_id}: {e}", exc_info=True)
        raise TeachingError("题目更新失败", "database_error")
    finally:
        conn.close()

    td.audit(course["id"], user_id, "question.update", "question", question_id,
             {"type": validated["type"], "full_score": validated["full_score"]})
    return get_question_teacher_detail(user_id, question_id)


def delete_course_question(user_id: str, question_id: str) -> Dict[str, Any]:
    """删除题目：作业引用→409 拒绝；仅有作答→软删除；完全未用→物理删除。"""
    q, course = _require_question_course(user_id, question_id)
    constraints = get_question_constraints(question_id)

    if constraints["assignment_ref_count"] > 0:
        titles = "、".join(r["title"] for r in constraints["referenced_assignments"][:3])
        raise TeachingError(
            f"该题目已被 {constraints['assignment_ref_count']} 份作业引用（{titles}），不能删除；"
            "请先从草稿作业中移除（已发布作业不可改）。",
            "conflict",
        )

    conn = learning_data._get_db()
    try:
        if constraints["attempt_count"] > 0:
            conn.execute("UPDATE quiz_questions SET deleted_at=? WHERE id=?", (learning_data._now(), question_id))
            mode = "soft"
        else:
            conn.execute("DELETE FROM quiz_questions WHERE id=?", (question_id,))
            mode = "hard"
        conn.commit()
    finally:
        conn.close()

    td.audit(course["id"], user_id, "question.delete", "question", question_id,
             {"mode": mode, "attempt_count": constraints["attempt_count"]})
    return {
        "question_id": question_id,
        "deleted": True,
        "mode": mode,
        "attempt_count": constraints["attempt_count"],
        "message": (
            f"该题已有 {constraints['attempt_count']} 条作答记录，已执行软删除（从题库隐藏，历史作答与统计完整保留）"
            if mode == "soft" else "题目已从题库删除"
        ),
    }


def list_course_page_index_pages(user_id: str, course_id: str, limit_per_doc: int = 80) -> Dict[str, Any]:
    """返回课程已建页面索引的资料与页码清单（供教材出处下拉选择，绝不硬编码）。"""
    course = access.require_course_teacher(user_id, course_id)
    subject_id = course["subject_id"]
    try:
        from services import page_index
        status = page_index.get_page_index_status(subject_id)
        docs = []
        for d in status.get("document_details") or []:
            doc_id = d["doc_id"]
            pages_raw = page_index.list_page_texts(subject_id, doc_id)
            pages = []
            for p in pages_raw[:limit_per_doc]:
                raw_page = p.get("page")
                if raw_page is None or isinstance(raw_page, bool) or raw_page == "":
                    continue
                try:
                    page_no = int(raw_page)
                except (TypeError, ValueError):
                    continue
                if page_no < 1:
                    continue
                pages.append({
                    "page": page_no - 1,  # 0 基（与 quiz_questions.textbook_source 及 AGENTS.md §12 约定一致）
                    "display_page": page_no,  # 1 基展示页码
                    "snippet": str(p.get("text") or "").replace("\n", " ").strip()[:60],
                })
            docs.append({
                "doc_id": doc_id,
                "file_name": d.get("file_name") or doc_id,
                "total_pages": d.get("total_pages") or len(pages),
                "pages": pages,
            })
        return {"course_id": course_id, "subject_id": subject_id, "documents": docs}
    except Exception as e:
        logger.debug(f"读取课程页面索引失败 course={course_id}: {e}")
        return {"course_id": course_id, "subject_id": subject_id, "documents": []}


__all__ = [
    "validate_scoring_points",
    "validate_question_payload",
    "get_question_constraints",
    "list_course_questions",
    "get_question_teacher_detail",
    "create_course_question",
    "update_course_question",
    "delete_course_question",
    "list_course_page_index_pages",
]
