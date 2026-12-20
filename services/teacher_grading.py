"""教师端：单学生作答明细与教师改判（2026-10-04）

负责人明确要求：
  - 教师能看**某个学生的逐题作答明细**（此前只有班级聚合，没有个人明细）；
  - 教师能对 AI 判分（尤其简答题）**改判**，并保留**原判定、教师判定、理由和时间**；
  - 改判后**同步**学情、错题本、掌握度、复习状态；跨班级/越权必须被拒。

设计取舍（为什么这样存）：
  - `quiz_attempts.is_correct` / `grade_status` 始终保存**生效判定**：教师改判后即教师结论。
    这样学情（class_analytics）、错题本（list_wrong_questions）、掌握度重放、复习联动等
    **既有读取方无需改动**就反映改判，避免"改了但别处仍按旧结论算"的口径分裂。
  - **原判定**另存 `orig_is_correct` / `orig_grade_status`（首次改判时写入，此后不覆盖），
    教师判定、理由、改判人、改判时间另存 `teacher_*`。三者都保留、都可查看。
  - 改判**必须给理由**（留痕），空理由直接拒绝。
  - 改判后立即同步：掌握度按作答记录重算；错题本/学情随生效判定自动更新；
    改判为"错"→ 建/保留该知识点待复习任务；改判为"对"→ 关闭该知识点待复习任务。
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

from utils.logger import logger

from services import teaching_access as access
from services import teaching_data as td
from services.learning_data import (
    _get_db,
    derive_attempt_score_and_status,
    ensure_columns,
    _new_id,
    RESULT_VALID_SCORE,
    RESULT_VALID_ZERO,
)
from services.teaching_data import TeachingError

# 教师改判后的判分状态（学情统计把它计入有效证据，见 class_analytics）
GRADE_TEACHER_REGRADED = "teacher_regraded"
MAX_REASON_LEN = 500


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _conn():
    conn = _get_db()
    # 兼容老库：补齐改判与融合扩展相关列（幂等、无副作用）
    ensure_columns(conn, "quiz_attempts")
    ensure_columns(conn, "quiz_questions")
    return conn


def _class_subject(klass: Dict[str, Any]) -> str:
    course = td.get_course(klass.get("course_id")) or {}
    return course.get("subject_id") or ""


def _require_student_in_class(class_id: str, student_id: str) -> Dict[str, Any]:
    for m in td.list_members(class_id, status=None):
        if m["user_id"] == student_id:
            if m.get("status") != "active":
                raise TeachingError("该学生已不在本班（已退出或被移出）", "forbidden")
            return m
    raise TeachingError("该学生不在本班，无法查看或改判其作答", "forbidden")


def _load_json_safe(raw: Any, default: Any):
    if not raw:
        return default
    if isinstance(raw, (list, dict)):
        return raw
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return default


def _row_view(row, question: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """把作答行转成教师可读视图（原判定 / 教师判定 / 生效判定 + 评分点/步骤/五状态 并列）"""
    keys = set(row.keys())
    orig_present = row["orig_is_correct"] is not None or row["orig_grade_status"] is not None
    teacher_present = row["teacher_is_correct"] is not None
    q = question if question is not None else {}
    q_full = float(q.get("full_score") or 1.0) if q else 1.0
    derived = derive_attempt_score_and_status(dict(row), q_full)
    raw_steps = row["student_steps_json"] if "student_steps_json" in keys else None
    raw_detail = row["scoring_detail_json"] if "scoring_detail_json" in keys else None
    raw_status = row["result_status"] if "result_status" in keys else None
    q_ref_steps = _load_json_safe(q.get("reference_steps_json"), []) if q else []
    q_sp = _load_json_safe(q.get("scoring_points_json"), []) if q else []
    q_tb = _load_json_safe(q.get("textbook_source_json"), None) if q else None
    q_hints = _load_json_safe(q.get("hints_json"), []) if q else []
    return {
        "attempt_id": row["id"],
        "question_id": row["question_id"],
        "stem": q.get("stem") or q.get("question"),
        "question_type": q.get("question_type") or q.get("type"),
        "knowledge_point_id": row["knowledge_point_id"],
        "knowledge_point_name": row["knowledge_point_name"],
        "user_answer": row["user_answer"],
        "user_answer_text": row["user_answer_text"],
        "attempt_no": row["attempt_no"],
        "attempt_kind": row["attempt_kind"],
        "created_at": row["created_at"],
        # ---- 生效判定（学情/错题/掌握度都按它算）----
        "effective_is_correct": None if row["is_correct"] is None else bool(row["is_correct"]),
        "effective_grade_status": row["grade_status"],
        # ---- 融合扩展：得分/满分/五状态/评分点/解题步骤（无则为空，绝不编造）----
        "score": derived["score"],
        "full_score": derived["full_score"],
        "result_status": raw_status or derived["result_status"],
        "scoring_detail": _load_json_safe(raw_detail, None),
        "student_steps": _load_json_safe(raw_steps, None),
        "reference_steps": q_ref_steps or None,
        "reference_answer": q.get("reference_answer") if q else None,
        "question_scoring_points": q_sp or None,
        "textbook_source": q_tb,
        "hints": q_hints or None,
        # ---- 原判定（首次改判前的结论；未改判为 None）----
        "original": ({"is_correct": None if row["orig_is_correct"] is None
                      else bool(row["orig_is_correct"]),
                      "grade_status": row["orig_grade_status"]} if orig_present else None),
        # ---- 教师判定 ----
        "teacher": ({"is_correct": bool(row["teacher_is_correct"]),
                     "reason": row["teacher_reason"],
                     "teacher_id": row["teacher_id"],
                     "graded_at": row["teacher_graded_at"]} if teacher_present else None),
        "ai_feedback": row["ai_feedback"],
        "used_hint": bool(row["used_hint"]),
        "revealed_answer": bool(row["revealed_answer"]),
        "duration_sec": row["duration_sec"],
    }


def list_student_attempts(teacher_id: str, class_id: str, student_id: str,
                          days: int = 30, limit: int = 200) -> Dict[str, Any]:
    """某个学生在**本班**的逐题作答明细（含原判定/教师判定/生效判定）"""
    klass = access.require_class_teacher(teacher_id, class_id)
    member = _require_student_in_class(class_id, student_id)
    subject_id = _class_subject(klass)
    if not subject_id:
        raise TeachingError("该班级未关联课程学科", "not_found")

    try:
        days = max(1, min(int(days), 365))
    except (TypeError, ValueError):
        days = 30
    limit = max(1, min(int(limit or 200), 500))
    start = (datetime.now() - timedelta(days=days)).date().isoformat()

    from services import quiz_service
    conn = _conn()
    try:
        rows = conn.execute(
            """SELECT * FROM quiz_attempts
               WHERE user_id=? AND subject_id=? AND date(created_at) >= date(?)
               ORDER BY created_at DESC, rowid DESC LIMIT ?""",
            (student_id, subject_id, start, limit)).fetchall()
    finally:
        conn.close()

    attempts: List[Dict[str, Any]] = []
    for r in rows:
        # 教师端已校验班级归属，允许读取参考步骤/参考答案以支持步骤 diff 对齐
        q = quiz_service.get_question_admin(r["question_id"]) or {}
        attempts.append(_row_view(r, q))

    graded = [a for a in attempts if a["effective_is_correct"] is not None]
    summary = {
        "attempt_count": len(attempts),
        "graded_count": len(graded),
        "correct_count": sum(1 for a in graded if a["effective_is_correct"]),
        "wrong_count": sum(1 for a in graded if not a["effective_is_correct"]),
        "ungraded_count": len(attempts) - len(graded),
        "regraded_count": sum(1 for a in attempts if a["teacher"]),
        "range_days": days,
    }
    user = None
    try:
        from services import auth_service
        u = auth_service.get_user(student_id) or {}
        user = {"user_id": student_id,
                "display_name": u.get("display_name") or u.get("username") or student_id}
    except Exception as e:      # 显示名取不到不影响明细
        logger.debug(f"取学生显示名失败: {e}")
        user = {"user_id": student_id, "display_name": student_id}

    return {"class": {"id": klass["id"], "name": klass.get("name")},
            "subject_id": subject_id,
            "student": user,
            "member": {"joined_at": member.get("joined_at"), "status": member.get("status")},
            "summary": summary,
            "attempts": attempts,
            "sources": ["quiz_attempts（学生作答与判分记录）"]}


def _teacher_classes(teacher_id: str) -> List[Dict[str, Any]]:
    """教师名下所有班级（用于把"教师级"入口解析到具体班级）"""
    from services import teaching_service
    out: List[Dict[str, Any]] = []
    for course in teaching_service.list_teacher_courses(teacher_id) or []:
        try:
            for k in teaching_service.list_classes(teacher_id, course["id"]) or []:
                out.append(k)
        except Exception as e:      # 单个课程异常不影响其它课程
            logger.debug(f"列出课程 {course.get('id')} 的班级失败: {e}")
    return out


def _resolve_class_for_student(teacher_id: str, student_id: str) -> str:
    """学生所在、且属于该教师的班级；找不到则拒绝（避免跨教师越权）"""
    for k in _teacher_classes(teacher_id):
        for m in td.list_members(k["id"], status=None):
            if m["user_id"] == student_id and m.get("status") == "active":
                return k["id"]
    raise TeachingError("该学生不在你名下任何班级中，无法查看其作答", "forbidden")


def _resolve_class_for_attempt(teacher_id: str, attempt_id: str) -> str:
    """该作答对应的学生所在、且属于该教师的班级"""
    conn = _conn()
    try:
        row = conn.execute("SELECT user_id FROM quiz_attempts WHERE id=?", (attempt_id,)).fetchone()
    finally:
        conn.close()
    if not row:
        raise TeachingError("作答记录不存在", "not_found")
    return _resolve_class_for_student(teacher_id, row["user_id"])


def list_student_attempts_for_teacher(teacher_id: str, student_id: str,
                                      days: int = 30, limit: int = 200) -> Dict[str, Any]:
    """教师级入口：自动解析该学生所在（且属于本教师的）班级"""
    return list_student_attempts(teacher_id, _resolve_class_for_student(teacher_id, student_id),
                                 student_id, days=days, limit=limit)


def regrade_attempt_for_teacher(teacher_id: str, attempt_id: str,
                                is_correct: bool, reason: str,
                                score: Optional[float] = None,
                                scoring_detail: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """教师级入口：自动解析该作答所属（且属于本教师的）班级"""
    return regrade_attempt(teacher_id, _resolve_class_for_attempt(teacher_id, attempt_id),
                           attempt_id, is_correct, reason,
                           score=score, scoring_detail=scoring_detail)


def regrade_attempt(teacher_id: str, class_id: str, attempt_id: str,
                    is_correct: bool, reason: str,
                    score: Optional[float] = None,
                    scoring_detail: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """教师改判：保留原判定，写入教师判定/理由/人/时间/可选分值与评分点，并同步掌握度与复习"""
    reason = (reason or "").strip()
    if not reason:
        raise TeachingError("改判必须填写理由（会随记录保留，便于追溯）", "invalid_request")
    if len(reason) > MAX_REASON_LEN:
        raise TeachingError(f"理由过长（最多 {MAX_REASON_LEN} 字）", "invalid_request")

    klass = access.require_class_teacher(teacher_id, class_id)
    subject_id = _class_subject(klass)
    from services import quiz_service
    conn = _conn()
    try:
        row = conn.execute("SELECT * FROM quiz_attempts WHERE id=?", (attempt_id,)).fetchone()
        if not row:
            raise TeachingError("作答记录不存在", "not_found")
        # 越权边界：该作答必须属于**本班**学生、且学科与班级课程一致
        _require_student_in_class(class_id, row["user_id"])
        if subject_id and row["subject_id"] != subject_id:
            raise TeachingError("该作答不属于本班课程", "forbidden")

        q_admin = quiz_service.get_question_admin(row["question_id"]) or {}
        try:
            full_score = float(row["full_score"] or q_admin.get("full_score") or 1.0)
            if full_score <= 0:
                full_score = 1.0
        except (TypeError, ValueError):
            full_score = 1.0

        clean_detail: Optional[List[Dict[str, Any]]] = None
        if isinstance(scoring_detail, list) and scoring_detail:
            clean_detail = []
            detail_earned = 0.0
            for i, item in enumerate(scoring_detail):
                if not isinstance(item, dict):
                    continue
                pid = str(item.get("point_id") or item.get("id") or f"P{i + 1}").strip()
                label = str(item.get("label") or pid).strip()
                fs = max(0.0, float(item.get("full_score") or item.get("fullScore") or 1.0))
                es = max(0.0, min(float(item.get("earned_score") if item.get("earned_score") is not None
                                        else item.get("earnedScore", 0.0)), fs))
                ok = bool(item.get("ok")) if "ok" in item else (es >= fs and fs > 0)
                clean_detail.append({
                    "point_id": pid, "label": label,
                    "full_score": round(fs, 4), "earned_score": round(es, 4),
                    "ok": ok, "evidence": str(item.get("evidence") or "").strip(),
                })
                detail_earned += es
            if score is None and clean_detail:
                score = detail_earned

        if score is not None:
            try:
                eff_score = float(score)
            except (TypeError, ValueError):
                raise TeachingError("分值必须是数字", "invalid_request")
            if eff_score < 0 or eff_score > full_score:
                raise TeachingError(f"分值必须在 0 ~ {full_score} 之间", "invalid_request")
            eff_score = round(eff_score, 4)
        else:
            eff_score = round(full_score if is_correct else 0.0, 4)

        result_status = RESULT_VALID_SCORE if eff_score > 0 else RESULT_VALID_ZERO
        verdict = 1 if is_correct else 0
        orig_is_correct = row["orig_is_correct"]
        orig_grade_status = row["orig_grade_status"]
        if orig_is_correct is None and orig_grade_status is None:
            # 首次改判：把当时的结论固化为"原判定"（此后不再覆盖）
            orig_is_correct = row["is_correct"]
            orig_grade_status = row["grade_status"]

        now_ts = _now()
        conn.execute(
            """UPDATE quiz_attempts
               SET is_correct=?, grade_status=?,
                   orig_is_correct=?, orig_grade_status=?,
                   teacher_is_correct=?, teacher_id=?, teacher_reason=?, teacher_graded_at=?,
                   score=?, full_score=?, scoring_detail_json=?, result_status=?
               WHERE id=?""",
            (verdict, GRADE_TEACHER_REGRADED, orig_is_correct, orig_grade_status,
             verdict, teacher_id, reason, now_ts,
             eff_score, round(full_score, 4),
             json.dumps(clean_detail, ensure_ascii=False) if clean_detail else row["scoring_detail_json"],
             result_status, attempt_id))
        if clean_detail:
            conn.execute("DELETE FROM attempt_scoring_points WHERE attempt_id=?", (attempt_id,))
            for sp in clean_detail:
                conn.execute(
                    """INSERT OR REPLACE INTO attempt_scoring_points
                       (id, attempt_id, question_id, point_id, label, full_score, earned_score, ok, evidence, created_at)
                       VALUES (?,?,?,?,?,?,?,?,?,?)""",
                    (_new_id("asp"), attempt_id, row["question_id"], sp["point_id"], sp["label"],
                     sp["full_score"], sp["earned_score"], 1 if sp["ok"] else 0, sp["evidence"], now_ts))
        conn.commit()
        updated = conn.execute("SELECT * FROM quiz_attempts WHERE id=?", (attempt_id,)).fetchone()
    finally:
        conn.close()

    linkage: Dict[str, Any] = {"mastery": None, "review": None}
    # ---- 掌握度：按作答记录重算（生效判定已写入）----
    try:
        from services import mastery_service
        rebuilt = mastery_service.rebuild_point_from_attempts(
            updated["user_id"], updated["subject_id"], updated["knowledge_point_name"] or "")
        linkage["mastery"] = {"rebuilt": bool(rebuilt.get("rebuilt")),
                              "mastery_level": rebuilt.get("mastery_level"),
                              "mastery_status": rebuilt.get("mastery_status")}
    except Exception as e:
        logger.warning(f"教师改判后的掌握度重算失败（改判已保存）: {e}")
        linkage["mastery"] = {"rebuilt": False, "error": str(e)[:200]}

    # ---- 复习任务：改错→确保有待复习；改对→关闭该知识点待复习 ----
    try:
        from services import review_service
        if not is_correct:
            # 修复（2026-10-04）：这里**不传** source_attempt_id。
            # 原因：`ensure_review_task` 以 `(user, source_attempt_id, due)` 作为
            # **步骤级幂等键**，而该作答在最初答错时可能已经建过复习任务；教师改判
            # 再次 ensure 会被幂等挡下（返回 already_processed），结果是"改判为错，却
            # 没有任何待复习任务"。改判是教师的显式决定，语义是"**确保**存在待复习"，
            # 因此这里不加步骤键；重复改判也不会堆叠（ensure 会对同知识点待办做合并）。
            # 溯源信息保留在 reason 里。
            task = review_service.ensure_review_task(
                updated["user_id"], updated["subject_id"],
                updated["knowledge_point_id"] or "", updated["knowledge_point_name"] or "",
                reason=f"教师改判为错误，需重做（来源作答 {attempt_id}）")
            linkage["review"] = {
                "action": "ensured",
                "review_task_id": (task or {}).get("task_id") or (task or {}).get("id"),
                "created": bool((task or {}).get("created")),
                "merged": bool((task or {}).get("merged")),
                "already_processed": bool((task or {}).get("already_processed")),
            }
        else:
            closed = review_service.complete_review_tasks(
                updated["user_id"], updated["subject_id"],
                updated["knowledge_point_id"] or "",
                reason="教师改判为正确", source_attempt_id=attempt_id)
            linkage["review"] = {"action": "completed", "closed_count": closed}
    except Exception as e:
        logger.warning(f"教师改判后的复习联动失败（改判已保存）: {e}")
        linkage["review"] = {"action": "failed", "error": str(e)[:200]}

    from services import quiz_service
    q = quiz_service.get_question_admin(updated["question_id"]) or {}
    logger.info(f"教师改判: attempt={attempt_id} teacher={teacher_id} "
                f"verdict={'正确' if is_correct else '错误'}")
    return {"attempt": _row_view(updated, q), "linkage": linkage,
            "wrong_book_updated": True}
