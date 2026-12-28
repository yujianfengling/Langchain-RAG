"""
班级学情分析（2026-09-26）

原则（对应本轮要求）：
- **统计一律由程序依据真实记录计算**（quiz_attempts / learning_tasks / class_members），
  不依赖模型；AI 只用于"解释与教学建议"，且必须在程序给出的数字范围内说话。
- 每个结论都带上 **班级、时间范围、参与人数、样本量、数据来源**。
- 样本过少或没有数据时明确返回 `enough_data=false` 与原因，**不给看似精确的班级结论**。
- 只使用汇总数据：**不读取学生个人聊天记录原文**，不返回单个学生的私聊内容。

**统计口径（2026-09-27 明确，避免重复提交导致重复计数）**：
- 参与情况（participation）：按**原始作答记录**计数（attempt_count），
  同时给出「去重作答数」distinct_question_count = 不重复的 (学生, 题目) 组合数，
  以及 average_attempts_per_question，便于识别"反复重做"。
- 知识点作答 / 常见错题：按**每个学生每题的最新一次作答**统计
  （教学上看"最终是否答对"），同时保留原始计数 raw_attempt_count / raw_wrong_count
  以便核对，避免"同一题连错三次"被算成三个错题样本。
"""

from datetime import date, datetime, timedelta
import json
from typing import Any, Dict, List, Optional

from utils.logger import logger

from services import teaching_access as access
from services import teaching_data as td
from services.teaching_data import TeachingError

# 样本量下限（低于此值不下结论）
MIN_ATTEMPTS_FOR_CONCLUSION = 5
MIN_STUDENTS_FOR_CONCLUSION = 2

DATA_SOURCE_QUIZ = "quiz_attempts（学生作答与后端判分记录）"
DATA_SOURCE_TASK = "learning_tasks（学习任务与完成状态）"


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _range(days: Optional[int], start: Optional[str], end: Optional[str]) -> Dict[str, str]:
    today = date.today()
    if start and end:
        try:
            s, e = date.fromisoformat(start), date.fromisoformat(end)
            if s > e:
                raise TeachingError("开始日期不能晚于结束日期", "invalid_request")
            return {"start": s.isoformat(), "end": e.isoformat()}
        except ValueError:
            raise TeachingError("日期格式应为 YYYY-MM-DD", "invalid_request")
    d = int(days or 30)
    if d <= 0 or d > 365:
        raise TeachingError("时间范围应在 1-365 天之间", "invalid_request")
    return {"start": (today - timedelta(days=d - 1)).isoformat(), "end": today.isoformat()}


def _safe_float(v: Any, default: float = 0.0) -> float:
    try:
        return float(v) if v is not None else default
    except (TypeError, ValueError):
        return default


def _status_label_for_kp(valid_count: int, score_sum: float, full_sum: float,
                         in_scope: bool = True) -> str:
    """知识点五状态/四态中文口径（与比赛版口径一致，绝不把缺记录当 0 分）。"""
    if not in_scope:
        return "本次未测"
    if valid_count <= 0 or full_sum <= 0:
        return "记录不足"
    if valid_count < 2:
        return "记录不足"
    if score_sum <= 0:
        return "真实零分"
    return "正常"


def _load_assignment_target_raw_map(assignment_ids: List[str]) -> Optional[Dict[str, Dict[str, Any]]]:
    """直读 teaching.db 中作业原始 target_student_ids_json 与状态（避免损坏 JSON 被提前折叠为 None）。"""
    clean = list({str(a).strip() for a in (assignment_ids or []) if str(a or "").strip()})
    if not clean:
        return {}
    try:
        conn = td._get_db()
        try:
            marks = ",".join("?" for _ in clean)
            rows = conn.execute(
                f"SELECT id, status, target_student_ids_json FROM assignments WHERE id IN ({marks})",
                clean,
            ).fetchall()
            return {
                str(r["id"]): {
                    "status": r["status"],
                    "raw_target_json": r["target_student_ids_json"],
                }
                for r in rows
            }
        finally:
            conn.close()
    except Exception as e:
        logger.warning(f"读取作业原始定向名单失败（fail-closed）: {e}")
        return None


def _resolve_assignment_scope(
    assignment: Dict[str, Any],
    raw_map: Optional[Dict[str, Dict[str, Any]]],
) -> tuple[Optional[List[str]], bool]:
    """严格区分整班（NULL）、合法定向（非空字符串列表）、异常名单（fail-closed）；委派至单一权威解析模块。"""
    from services.assignment_scope import parse_target_scope_raw
    if raw_map is None:
        return [], True
    aid = str(assignment.get("id") or "")
    raw_info = raw_map.get(aid)
    if raw_info is not None:
        return parse_target_scope_raw(
            raw_info["raw_target_json"],
            has_raw=True,
            parsed_fallback=assignment.get("target_student_ids"),
        )
    return parse_target_scope_raw(
        None,
        has_raw=False,
        parsed_fallback=assignment.get("target_student_ids"),
    )


def _targets_student(targets: Optional[List[str]], user_id: str) -> bool:
    from services.assignment_scope import is_student_in_scope
    return is_student_in_scope(targets, user_id)


def _assignment_scope_context(class_id: str, student_ids: List[str],
                              assignment_id: str) -> Dict[str, Any]:
    """严格按 source_task_id 归属获取单次作业的题目与任务映射（含已归档任务，防并发丢失有效成绩）。"""
    from services import learning_service
    assignment = td.get_assignment(assignment_id)
    if not assignment:
        raise TeachingError("作业不存在", "not_found")
    if assignment["class_id"] != class_id:
        raise TeachingError("该作业不属于当前班级", "forbidden")
    qids = list(assignment.get("question_ids") or [])
    raw_map = _load_assignment_target_raw_map([assignment_id])
    target_ids, is_targeted = _resolve_assignment_scope(assignment, raw_map)
    scoped_students = [uid for uid in student_ids if _targets_student(target_ids, uid)]
    tasks_multi = learning_service.find_teacher_tasks_multi(
        scoped_students, [assignment_id], include_archived=True
    ) if scoped_students else {}
    task_ids = [t["id"] for ts in tasks_multi.values() for t in ts]
    return {
        "assignment": assignment,
        "question_ids": qids,
        "task_ids": task_ids,
        "scoped_student_ids": scoped_students,
        "target_student_ids": target_ids,
        "targeted": is_targeted,
    }


def _load_attempt_rows(student_ids: List[str], subject_id: str,
                       rng: Optional[Dict[str, str]] = None,
                       assignment_scope: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    """统一读取本班作答行（自动兼容老库缺列并附带题目 full_score）。"""
    if not student_ids or not subject_id:
        return []
    from services import learning_data, quiz_service
    conn = quiz_service._get_db()
    try:
        learning_data.ensure_columns(conn, "quiz_attempts")
        learning_data.ensure_columns(conn, "quiz_questions")
        marks = ",".join("?" for _ in student_ids)
        if assignment_scope is not None:
            qids = assignment_scope["question_ids"]
            tids = assignment_scope["task_ids"]
            if not qids or not tids:
                return []
            qmarks = ",".join("?" for _ in qids)
            tmarks = ",".join("?" for _ in tids)
            rows = conn.execute(
                f"""SELECT a.*, COALESCE(q.full_score, 1.0) AS q_full_score,
                           q.scoring_points_json AS q_scoring_points_json,
                           q.reference_steps_json AS q_reference_steps_json
                    FROM quiz_attempts a
                    LEFT JOIN quiz_questions q ON q.id = a.question_id
                    WHERE a.user_id IN ({marks}) AND a.subject_id=?
                      AND a.question_id IN ({qmarks})
                      AND a.source_task_id IN ({tmarks})""",
                [*student_ids, subject_id, *qids, *tids]).fetchall()
        else:
            rows = conn.execute(
                f"""SELECT a.*, COALESCE(q.full_score, 1.0) AS q_full_score,
                           q.scoring_points_json AS q_scoring_points_json,
                           q.reference_steps_json AS q_reference_steps_json
                    FROM quiz_attempts a
                    LEFT JOIN quiz_questions q ON q.id = a.question_id
                    WHERE a.user_id IN ({marks}) AND a.subject_id=?
                      AND date(a.created_at) BETWEEN ? AND ?""",
                [*student_ids, subject_id, rng["start"], rng["end"]]).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def _enrich_attempts(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    from services import learning_data
    out = []
    for r in rows:
        d = learning_data.derive_attempt_score_and_status(r, _safe_float(r.get("q_full_score"), 1.0))
        out.append({
            **r,
            "_score": d["score"],
            "_full_score": d["full_score"],
            "_result_status": r.get("result_status") or d["result_status"],
        })
    return out


def _score_summary_and_bands(
    student_ids: List[str],
    latest_all: List[Dict[str, Any]],
    expected_qids: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """合并口径得分率（得分和÷满分和）+ 五状态计数 + 学生得分率分段分布。"""
    from services import learning_data
    by_pair: Dict[tuple, Dict[str, Any]] = {}
    for a in latest_all:
        by_pair[(a["user_id"], a["question_id"])] = a

    valid_score_cnt = 0
    valid_zero_cnt = 0
    pending_cnt = 0
    unanswered_cnt = 0
    earned_sum = 0.0
    full_sum = 0.0
    by_student: Dict[str, Dict[str, float]] = {
        uid: {"earned": 0.0, "full": 0.0, "valid": 0, "zero": 0, "pending": 0, "unanswered": 0}
        for uid in student_ids
    }

    if expected_qids is not None:
        for uid in student_ids:
            slot = by_student[uid]
            for qid in expected_qids:
                a = by_pair.get((uid, qid))
                if a is None:
                    unanswered_cnt += 1
                    slot["unanswered"] += 1
                    continue
                st = a["_result_status"]
                if st == learning_data.RESULT_VALID_SCORE:
                    valid_score_cnt += 1
                    slot["valid"] += 1
                    earned_sum += a["_score"] or 0.0
                    full_sum += a["_full_score"]
                    slot["earned"] += a["_score"] or 0.0
                    slot["full"] += a["_full_score"]
                elif st == learning_data.RESULT_VALID_ZERO:
                    valid_zero_cnt += 1
                    slot["valid"] += 1
                    slot["zero"] += 1
                    full_sum += a["_full_score"]
                    slot["full"] += a["_full_score"]
                else:
                    pending_cnt += 1
                    slot["pending"] += 1
    else:
        for a in latest_all:
            slot = by_student.setdefault(
                a["user_id"],
                {"earned": 0.0, "full": 0.0, "valid": 0, "zero": 0, "pending": 0, "unanswered": 0})
            st = a["_result_status"]
            if st == learning_data.RESULT_VALID_SCORE:
                valid_score_cnt += 1
                slot["valid"] += 1
                earned_sum += a["_score"] or 0.0
                full_sum += a["_full_score"]
                slot["earned"] += a["_score"] or 0.0
                slot["full"] += a["_full_score"]
            elif st == learning_data.RESULT_VALID_ZERO:
                valid_zero_cnt += 1
                slot["valid"] += 1
                slot["zero"] += 1
                full_sum += a["_full_score"]
                slot["full"] += a["_full_score"]
            else:
                pending_cnt += 1
                slot["pending"] += 1

    bands = [
        {"band": "0–24%", "count": 0},
        {"band": "25–49%", "count": 0},
        {"band": "50–74%", "count": 0},
        {"band": "75–100%", "count": 0},
    ]
    for s in by_student.values():
        if s["full"] <= 0:
            continue
        pct = (s["earned"] / s["full"]) * 100.0
        idx = min(3, max(0, int(pct // 25)))
        bands[idx]["count"] += 1

    return {
        "score_summary": {
            "earned_score": round(earned_sum, 4),
            "full_score": round(full_sum, 4),
            "score_rate": round(earned_sum / full_sum, 4) if full_sum > 0 else None,
            "valid_score_count": valid_score_cnt,
            "valid_zero_count": valid_zero_cnt,
            "pending_count": pending_cnt,
            "unanswered_count": unanswered_cnt,
            "not_in_scope_count": 0,
            "basis": "得分和 ÷ 满分和（仅有效得分与有效零分计入；待评分/未作答/本次未测绝不按 0 分处理）",
        },
        "score_bands": bands,
        "by_student": by_student,
    }


def _build_ranking(student_ids: List[str], by_student: Dict[str, Dict[str, float]],
                   latest_all: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """按个人得分率从高到低排名（并列同名次；无有效记录者不参与排名）。"""
    from services import auth_service
    first_ref: Dict[str, Dict[str, Any]] = {}
    for a in sorted(latest_all, key=lambda x: str(x.get("created_at") or ""), reverse=True):
        if a["user_id"] not in first_ref:
            first_ref[a["user_id"]] = {
                "attempt_id": a.get("id"),
                "question_id": a.get("question_id"),
            }
    rows: List[Dict[str, Any]] = []
    for uid in student_ids:
        slot = by_student.get(uid) or {"earned": 0.0, "full": 0.0, "valid": 0, "zero": 0, "pending": 0, "unanswered": 0}
        try:
            u = auth_service.get_user(uid) or {}
            dname = u.get("display_name") or u.get("username") or uid
        except Exception:
            dname = uid
        rate = round(slot["earned"] / slot["full"], 4) if slot["full"] > 0 else None
        ref = first_ref.get(uid) or {}
        if rate is None:
            status = "待评分" if slot["pending"] > 0 else "无记录"
        elif slot["earned"] <= 0:
            status = "真实零分"
        else:
            status = "正常"
        rows.append({
            "rank": None,
            "user_id": uid,
            "display_name": dname,
            "score": round(slot["earned"], 4),
            "full_score": round(slot["full"], 4),
            "score_rate": rate,
            "valid_count": int(slot["valid"]),
            "zero_count": int(slot["zero"]),
            "pending_count": int(slot["pending"]),
            "unanswered_count": int(slot["unanswered"]),
            "first_attempt_id": ref.get("attempt_id"),
            "first_question_id": ref.get("question_id"),
            "status": status,
        })
    rows.sort(key=lambda r: (r["score_rate"] is None, -(r["score_rate"] or 0.0), r["display_name"]))
    rank = 0
    prev_rate: Optional[float] = None
    for i, r in enumerate(rows):
        if r["score_rate"] is None:
            r["rank"] = None
            continue
        if prev_rate is None or r["score_rate"] < prev_rate:
            rank = i + 1
            prev_rate = r["score_rate"]
        r["rank"] = rank
    return rows


def _class_assignment_list_and_trends(class_id: str, student_ids: List[str],
                                      subject_id: str) -> tuple:
    """返回该班已发布/已关闭作业清单 + 历次作业得分率趋势（严格按任务归属）。"""
    assigns = [a for a in td.list_assignments(class_id=class_id)
               if a.get("status") in ("published", "closed")]
    assign_ids = [a["id"] for a in assigns]
    qmap = td.assignment_questions_map(assign_ids) if assigns else {}
    raw_map = _load_assignment_target_raw_map(assign_ids) if assigns else {}
    scopes = {a["id"]: _resolve_assignment_scope(a, raw_map) for a in assigns}
    assignment_list = [
        {
            "id": a["id"],
            "title": a["title"],
            "status": a["status"],
            "purpose": a.get("purpose") or "regular",
            "due_date": a.get("due_date"),
            "published_at": a.get("published_at"),
            "question_count": len(qmap.get(a["id"], [])),
            "knowledge_points": a.get("knowledge_points") or [],
            "target_student_ids": scopes[a["id"]][0],
            "targeted": scopes[a["id"]][1],
        }
        for a in assigns
    ]
    trends: List[Dict[str, Any]] = []
    if student_ids and subject_id:
        trend_assigns = [a for a in reversed(assigns[:12]) if qmap.get(a["id"])]
        if trend_assigns:
            from services import learning_service
            tmap_all = learning_service.find_teacher_tasks_multi(
                student_ids, [a["id"] for a in trend_assigns], include_archived=True)
            for a in trend_assigns:  # 从旧到新，最多最近 12 次
                qids = qmap.get(a["id"], [])
                aid = a["id"]
                targets, _is_targeted = scopes[aid]
                scoped_ids = [uid for uid in student_ids if _targets_student(targets, uid)]
                tids = [t["id"] for uid in scoped_ids for t in tmap_all.get((uid, aid), [])]
                raw = _load_attempt_rows(
                    scoped_ids, subject_id,
                    assignment_scope={"assignment": a, "question_ids": qids, "task_ids": tids})
                enriched = _enrich_attempts(raw)
                latest_any = _latest_attempts_per_question(enriched)
                ss = _score_summary_and_bands(scoped_ids, latest_any, expected_qids=qids)["score_summary"]
                trends.append({
                    "assignment_id": aid,
                    "title": a["title"],
                    "purpose": a.get("purpose") or "regular",
                    "date": str(a.get("published_at") or a.get("created_at") or "")[:10],
                    "score_rate": ss["score_rate"],
                    "earned_score": ss["earned_score"],
                    "full_score": ss["full_score"],
                    "answered_students": len({r["user_id"] for r in enriched}),
                    "question_count": len(qids),
                })
    return assignment_list, trends


def class_overview(user_id: str, class_id: str, days: int = 30,
                   start: Optional[str] = None, end: Optional[str] = None,
                   assignment_id: Optional[str] = None) -> Dict[str, Any]:
    """
    班级学情总览：参与情况、任务完成、知识点作答、常见错题、变化趋势
    + 融合扩展：合并口径得分率（得分和÷满分和）、五状态统计、分数段分布、
      并列同名次排名、按单次作业独立统计、历次作业趋势。

    全部指标由程序计算；`enough_data` 为 false 时前端应显示"数据不足"。
    """
    klass = access.require_class_teacher(user_id, class_id)
    course = td.get_course(klass["course_id"]) or {}
    subject_id = course.get("subject_id")
    rng = _range(days, start, end)

    members = td.list_members(class_id, status="active")
    student_ids = [m["user_id"] for m in members]
    meta = {
        "class_id": class_id,
        "class_name": klass["name"],
        "course_id": klass["course_id"],
        "course_title": course.get("title"),
        "subject_id": subject_id,
        "assignment_id": assignment_id,
        "range": rng,
        "generated_at": _now(),
        "sources": [DATA_SOURCE_QUIZ, DATA_SOURCE_TASK],
    }

    assignment_scope = (
        _assignment_scope_context(class_id, student_ids, assignment_id)
        if assignment_id else None
    )
    selected_assignment = None
    if assignment_scope:
        a = assignment_scope["assignment"]
        selected_assignment = {
            "id": a["id"], "title": a["title"], "status": a["status"],
            "purpose": a.get("purpose") or "regular",
            "due_date": a.get("due_date"), "published_at": a.get("published_at"),
            "question_count": len(assignment_scope["question_ids"]),
            "knowledge_points": a.get("knowledge_points") or [],
            "target_student_ids": assignment_scope["target_student_ids"],
            "targeted": assignment_scope["targeted"],
        }

    assignment_list, assignment_trends = _class_assignment_list_and_trends(
        class_id, student_ids, subject_id or "")

    if not student_ids or not subject_id:
        return {**meta, "enough_data": False,
                "insufficient_reason": "班级还没有学生，或课程还没有知识库",
                "selected_assignment": selected_assignment,
                "assignment_list": assignment_list,
                "assignment_trends": assignment_trends,
                "score_summary": {"earned_score": 0.0, "full_score": 0.0, "score_rate": None,
                                  "valid_score_count": 0, "valid_zero_count": 0,
                                  "pending_count": 0, "unanswered_count": 0, "not_in_scope_count": 0},
                "score_bands": [], "ranking": [],
                "participation": {"student_count": len(student_ids),
                                  "answered_student_count": 0,
                                  "attempt_count": 0, "attempt_student_ratio": None},
                "task_completion": None, "knowledge_points": [],
                "weak_knowledge_points": [], "trend": []}

    effective_student_ids = (
        assignment_scope["scoped_student_ids"]
        if assignment_scope is not None else student_ids
    )
    raw_rows = _load_attempt_rows(
        effective_student_ids, subject_id, rng=rng, assignment_scope=assignment_scope)
    attempt_rows = _enrich_attempts(raw_rows)
    # 修复 B1（2026-10-03）：此前只把 `grade_status == "graded"`（客观题自动判分）
    # 计入统计，把**简答题 AI 判分**（ai_graded）与**学生自评**（self_evaluated）
    # 整类排除 → 教师会看到"有作答、但薄弱知识点为空"的自相矛盾页面。
    # 掌握度口径（`mastery_service.rebuild_point_from_attempts`）本来就是
    # "所有 is_correct 非空的作答都算证据"，这里与之对齐；
    # `pending_self_eval` 没有结论（is_correct 为 None），仍然不计入。
    # 2026-10-04：教师改判（teacher_regraded）同样是**有结论的有效证据**，一并计入。
    counted_statuses = ("graded", "ai_graded", "self_evaluated", "teacher_regraded")
    graded = [a for a in attempt_rows if a.get("grade_status") in counted_statuses
              and a.get("is_correct") is not None]
    answered_students = {a["user_id"] for a in attempt_rows}

    # 参与情况（分层作业仅以目标指派学生为分母，不把未指派学生算成缺交）
    distinct_pairs = {(a["user_id"], a["question_id"]) for a in attempt_rows}
    participation = {
        "student_count": len(effective_student_ids),
        "class_total_student_count": len(student_ids),
        "answered_student_count": len(answered_students),
        # 原始作答次数（含重复提交/重做）
        "attempt_count": len(attempt_rows),
        # 去重作答数：不重复的 (学生, 题目) 组合 —— 与"作业题量×作答人数"对得上
        "distinct_question_count": len(distinct_pairs),
        "average_attempts_per_question": (round(len(attempt_rows) / len(distinct_pairs), 2)
                                          if distinct_pairs else None),
        "graded_count": len(graded),
        "attempt_student_ratio": (round(len(answered_students) / len(effective_student_ids), 3)
                                  if effective_student_ids else None),
        "source": DATA_SOURCE_QUIZ,
        "note": "attempt_count 含重做；判定掌握情况时以每题最新一次为准",
    }

    # 任务完成情况（严格按本班已发布/已关闭作业任务统计，不再混入学生私人计划或其他班任务）
    completed, total = _task_completion(
        effective_student_ids, subject_id, rng,
        class_id=class_id, assignment_id=assignment_id,
    )
    task_completion = {
        "total": total, "completed": completed,
        "ratio": round(completed / total, 3) if total else None,
        "scope": "selected_assignment" if assignment_id else "class_assignments",
        "source": DATA_SOURCE_TASK,
    }

    # 去重口径：每个学生每题的最新一次作答（教学上关心"最终答对没有"）
    latest = _latest_attempts_per_question(graded)
    latest_all = _latest_attempts_per_question(attempt_rows)
    expected_qids = assignment_scope["question_ids"] if assignment_scope else None
    score_pack = _score_summary_and_bands(effective_student_ids, latest_all, expected_qids=expected_qids)
    ranking = _build_ranking(effective_student_ids, score_pack["by_student"], latest_all)

    # 知识点作答情况（最新口径 + 原始计数 + 合并口径得分率/五状态）
    kp_stats = _knowledge_point_stats(graded, latest, latest_all=latest_all)
    # 常见错题（最新口径，附客观题选项分布与得分率，不含标准答案）
    wrong_questions = _wrong_questions(latest, graded)
    # 时间趋势（按天，原始计数）
    trend = _trend(attempt_rows, rng)
    # 全班错因分布（聚合学生自报的 ERROR_CAUSES）
    error_causes = _error_causes(attempt_rows)
    # 班级学生分层与预警（严格依据真实作答证据）
    student_tiers = _student_tiers(effective_student_ids, latest)
    # 知识图谱前置溯因预警（仅对班级薄弱知识点）
    weak_kps = [
        k for k in kp_stats
        if k["enough_data"] and k["wrong_rate"] is not None and k["wrong_count"] > 0
    ][:8]
    prerequisite_alerts = _class_prerequisite_alerts(subject_id, kp_stats, weak_kps)

    sample_enough = (len(graded) >= MIN_ATTEMPTS_FOR_CONCLUSION
                     and len(answered_students) >= MIN_STUDENTS_FOR_CONCLUSION)
    reasons = []
    if len(graded) < MIN_ATTEMPTS_FOR_CONCLUSION:
        reasons.append(f"已判分作答仅 {len(graded)} 次（少于 {MIN_ATTEMPTS_FOR_CONCLUSION} 次）")
    if len(answered_students) < MIN_STUDENTS_FOR_CONCLUSION:
        reasons.append(f"参与作答的学生仅 {len(answered_students)} 人"
                       f"（少于 {MIN_STUDENTS_FOR_CONCLUSION} 人）")

    headline = _class_headline(
        sample_enough, participation, weak_kps, error_causes, prerequisite_alerts,
        "；".join(reasons) if reasons else None,
    )

    return {
        **meta,
        "enough_data": sample_enough,
        "insufficient_reason": "；".join(reasons) if reasons else None,
        "headline": headline,
        "selected_assignment": selected_assignment,
        "assignment_list": assignment_list,
        "assignment_trends": assignment_trends,
        "score_summary": score_pack["score_summary"],
        "score_bands": score_pack["score_bands"],
        "ranking": ranking,
        "participation": participation,
        "task_completion": task_completion,
        "knowledge_points": kp_stats,
        "weak_knowledge_points": weak_kps,
        "wrong_questions": wrong_questions[:10],
        "error_causes": error_causes,
        "student_tiers": student_tiers,
        "prerequisite_alerts": prerequisite_alerts,
        "trend": trend,
        "thresholds": {"min_attempts": MIN_ATTEMPTS_FOR_CONCLUSION,
                       "min_students": MIN_STUDENTS_FOR_CONCLUSION},
    }


def _task_completion(student_ids: List[str], subject_id: str,
                     rng: Dict[str, str], *,
                     class_id: Optional[str] = None,
                     assignment_id: Optional[str] = None) -> tuple:
    """严格按当前班级已发布/已关闭作业物化的任务计算完成率（与 publish_stats 同口径）。

    去重与完成口径：
    - 分母按去重后的 (student_id, assignment_id) 计数，绝不按任务物理行数重复计数；
    - 仅纳入符合目标名单（fail-closed）且状态为 published/closed 的作业；
    - 存在活跃任务（archived_at IS NULL）时，仅以活跃任务判定 `all(status == 'COMPLETED')`
      （与 assignment_service._publish_stats_batch 完全一致）；
    - 无活跃任务但存在被真实 quiz_attempts 引用的已归档任务时，仍计为 1 个 (student_id, assignment_id)
      并以这些被引用已归档任务判定完成状态；无引用的已归档任务一律忽略。
    """
    if not student_ids:
        return 0, 0
    if assignment_id:
        a = td.get_assignment(assignment_id)
        if not a or a.get("status") not in ("published", "closed"):
            return 0, 0
        scoped_assigns = [a]
    elif class_id:
        scoped_assigns = [
            a for a in td.list_assignments(class_id=class_id)
            if a.get("status") in ("published", "closed")
        ]
    else:
        scoped_assigns = []
    if not scoped_assigns:
        return 0, 0

    scoped_aids = [a["id"] for a in scoped_assigns]
    raw_map = _load_assignment_target_raw_map(scoped_aids)
    targets_by_aid = {
        a["id"]: _resolve_assignment_scope(a, raw_map)[0]
        for a in scoped_assigns
    }

    from services import learning_data, learning_service
    td._ensure_business_columns()
    conn = learning_service._get_db()
    try:
        umarks = ",".join("?" for _ in student_ids)
        amarks = ",".join("?" for _ in scoped_aids)
        if assignment_id:
            rows = conn.execute(
                f"""SELECT id, user_id, assignment_id, status, archived_at
                    FROM learning_tasks
                    WHERE source='teacher_assignment'
                      AND user_id IN ({umarks}) AND subject_id=?
                      AND assignment_id IN ({amarks})""",
                [*student_ids, subject_id, *scoped_aids]).fetchall()
        else:
            rows = conn.execute(
                f"""SELECT id, user_id, assignment_id, status, archived_at
                    FROM learning_tasks
                    WHERE source='teacher_assignment'
                      AND user_id IN ({umarks}) AND subject_id=?
                      AND assignment_id IN ({amarks})
                      AND (
                          COALESCE(planned_date, substr(created_at,1,10)) BETWEEN ? AND ?
                          OR (planned_date > ? AND COALESCE(substr(created_at,1,10), '') <= ?)
                      )""",
                [*student_ids, subject_id, *scoped_aids,
                 rng["start"], rng["end"], rng["end"], rng["end"]]).fetchall()
    finally:
        conn.close()

    grouped: Dict[tuple, Dict[str, List[Dict[str, Any]]]] = {}
    for r in rows:
        uid = str(r["user_id"])
        aid = str(r["assignment_id"])
        if not _targets_student(targets_by_aid.get(aid), uid):
            continue
        slot = grouped.setdefault((uid, aid), {"active": [], "archived": []})
        item = {"id": str(r["id"]), "status": r["status"]}
        if r["archived_at"]:
            slot["archived"].append(item)
        else:
            slot["active"].append(item)

    candidate_archived_ids = [
        t["id"]
        for slot in grouped.values()
        if not slot["active"]
        for t in slot["archived"]
    ]
    referenced_archived_ids: set = set()
    if candidate_archived_ids:
        loop_conn = None
        try:
            loop_conn = learning_data._get_db()
            if loop_conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='quiz_attempts'"
            ).fetchone():
                cmarks = ",".join("?" for _ in candidate_archived_ids)
                ref_rows = loop_conn.execute(
                    f"SELECT DISTINCT source_task_id FROM quiz_attempts WHERE source_task_id IN ({cmarks})",
                    candidate_archived_ids,
                ).fetchall()
                referenced_archived_ids = {str(x[0]) for x in ref_rows if x[0]}
        except Exception as e:
            logger.warning(f"核查已归档任务作答引用失败（忽略无确认引用归档行）: {e}")
        finally:
            if loop_conn is not None:
                loop_conn.close()

    completed = 0
    total = 0
    for slot in grouped.values():
        if slot["active"]:
            total += 1
            if all(t["status"] == "COMPLETED" for t in slot["active"]):
                completed += 1
        else:
            ref_arch = [t for t in slot["archived"] if t["id"] in referenced_archived_ids]
            if ref_arch:
                total += 1
                if all(t["status"] == "COMPLETED" for t in ref_arch):
                    completed += 1
    return completed, total


def _latest_attempts_per_question(graded: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    每个 (学生, 题目) 只保留**时间上最后一次**作答

    教学口径：学生重做后最终答对了，就不应再算作"这道题不会"。
    没有 created_at 的记录按原顺序保留（退化处理，不影响计数正确性）。
    """
    latest: Dict[tuple, Dict[str, Any]] = {}
    for a in graded:
        key = (a.get("user_id"), a.get("question_id"))
        prev = latest.get(key)
        if prev is None or str(a.get("created_at") or "") >= str(prev.get("created_at") or ""):
            latest[key] = a
    return list(latest.values())


def _knowledge_point_stats(graded: List[Dict[str, Any]],
                           latest: Optional[List[Dict[str, Any]]] = None,
                           latest_all: Optional[List[Dict[str, Any]]] = None
                           ) -> List[Dict[str, Any]]:
    """
    知识点作答情况

    - 结论用的数字（attempt_count/wrong_count/wrong_rate）按**每题最新一次**统计
    - 同时给出 raw_attempt_count/raw_wrong_count（原始记录计数），便于与原始数据核对
    - 融合扩展：补齐 earned_score/full_score/score_rate（合并口径）与 status_label
    """
    from services import learning_data
    sample = latest if latest is not None else graded
    raw_by_kp: Dict[str, Dict[str, int]] = {}
    for a in graded:
        key = a.get("knowledge_point_id") or a.get("knowledge_point_name") or "未标注知识点"
        slot = raw_by_kp.setdefault(key, {"attempts": 0, "wrong": 0})
        slot["attempts"] += 1
        if _is_wrong(a.get("is_correct")):
            slot["wrong"] += 1

    pending_by_kp: Dict[str, int] = {}
    for a in (latest_all or []):
        if a.get("_result_status") == learning_data.RESULT_PENDING_GRADE:
            key = a.get("knowledge_point_id") or a.get("knowledge_point_name") or "未标注知识点"
            pending_by_kp[key] = pending_by_kp.get(key, 0) + 1

    by_kp: Dict[str, Dict[str, Any]] = {}
    for a in sample:
        key = a.get("knowledge_point_id") or a.get("knowledge_point_name") or "未标注知识点"
        item = by_kp.setdefault(key, {
            "knowledge_point_id": a.get("knowledge_point_id"),
            "knowledge_point": a.get("knowledge_point_name") or "未标注知识点",
            "attempt_count": 0, "wrong_count": 0, "students": set(),
            "earned_score": 0.0, "full_score": 0.0, "valid_zero_count": 0,
        })
        item["attempt_count"] += 1
        earned = a.get("_score")
        full = a.get("_full_score") or 1.0
        if earned is None:
            earned = 0.0 if _is_wrong(a.get("is_correct")) else full
        item["earned_score"] += float(earned)
        item["full_score"] += float(full)
        if float(earned) <= 0:
            item["valid_zero_count"] += 1
        if _is_wrong(a.get("is_correct")):
            item["wrong_count"] += 1
        item["students"].add(a["user_id"])
    out = []
    for item in by_kp.values():
        key = item.get("knowledge_point_id") or item["knowledge_point"]
        students = item.pop("students")
        item["student_count"] = len(students)
        item["wrong_rate"] = round(item["wrong_count"] / item["attempt_count"], 3) \
            if item["attempt_count"] else None
        item["earned_score"] = round(item["earned_score"], 4)
        item["full_score"] = round(item["full_score"], 4)
        item["score_rate"] = round(item["earned_score"] / item["full_score"], 4) \
            if item["full_score"] > 0 else None
        item["pending_count"] = pending_by_kp.get(key, 0)
        item["status_label"] = _status_label_for_kp(
            item["attempt_count"], item["earned_score"], item["full_score"])
        item["enough_data"] = item["attempt_count"] >= MIN_ATTEMPTS_FOR_CONCLUSION
        item["source"] = DATA_SOURCE_QUIZ
        # 原始计数（含重做），用于与原始记录核对
        raw = raw_by_kp.get(key, {})
        item["raw_attempt_count"] = raw.get("attempts", item["attempt_count"])
        item["raw_wrong_count"] = raw.get("wrong", item["wrong_count"])
        item["basis"] = "每题最新一次作答"
        out.append(item)
    # 错得多的排前面；样本不足的排后面（避免用 1 次作答得出"最难知识点"）
    out.sort(key=lambda x: (not x["enough_data"], -(x["wrong_rate"] or 0),
                            -x["wrong_count"], x["knowledge_point"]))
    return out


def _wrong_questions(latest: List[Dict[str, Any]],
                     graded: Optional[List[Dict[str, Any]]] = None) -> List[Dict[str, Any]]:
    """
    常见错题（按**每题最新一次作答**统计：重做答对后不再算错）

    raw_wrong_count 为原始记录里的错误次数，用于核对。
    """
    from services import quiz_service
    raw_by_q: Dict[str, int] = {}
    for a in (graded if graded is not None else latest):
        if not a.get("is_correct"):
            raw_by_q[a["question_id"]] = raw_by_q.get(a["question_id"], 0) + 1
    by_q: Dict[str, Dict[str, Any]] = {}
    for a in latest:
        item = by_q.setdefault(a["question_id"], {"question_id": a["question_id"],
                                                  "attempt_count": 0, "wrong_count": 0,
                                                  "earned_score": 0.0, "full_score": 0.0,
                                                  "students": set(),
                                                  "answer_counts": {},
                                                  "knowledge_point": a.get("knowledge_point_name")})
        item["attempt_count"] += 1
        full = float(a.get("_full_score") or 1.0)
        earned = a.get("_score")
        if earned is None:
            earned = 0.0 if _is_wrong(a.get("is_correct")) else full
        item["earned_score"] += float(earned)
        item["full_score"] += full
        if not a.get("is_correct"):
            item["wrong_count"] += 1
        item["students"].add(a["user_id"])
        ans = str(a.get("user_answer") or "").strip()
        if ans:
            item["answer_counts"][ans] = item["answer_counts"].get(ans, 0) + 1
    out = []
    for qid, item in by_q.items():
        if item["wrong_count"] == 0 and item["earned_score"] >= item["full_score"]:
            continue
        students = item.pop("students")
        ans_counts = item.pop("answer_counts")
        item["student_count"] = len(students)
        item["wrong_rate"] = round(item["wrong_count"] / item["attempt_count"], 3)
        item["earned_score"] = round(item["earned_score"], 4)
        item["full_score"] = round(item["full_score"], 4)
        item["score_rate"] = round(item["earned_score"] / item["full_score"], 4) \
            if item["full_score"] > 0 else None
        item["raw_wrong_count"] = raw_by_q.get(qid, item["wrong_count"])
        item["basis"] = "每题最新一次作答"
        q = quiz_service.get_question_public(qid)
        if q:
            item["stem"] = q.get("stem") or q.get("question")
            item["question_type"] = q.get("question_type") or q.get("type")
            item["options"] = q.get("options")  # 不含答案
            item["option_distribution"] = _option_distribution(
                q.get("options"), ans_counts, item["attempt_count"])
        out.append(item)
    out.sort(key=lambda x: (-x["wrong_count"], -x["wrong_rate"]))
    return out


def _option_distribution(options: Any, answer_counts: Dict[str, int],
                         total_attempts: int) -> List[Dict[str, Any]]:
    """客观题选项分布（不泄露标准答案，帮助教师识别共性干扰项）。"""
    if not isinstance(options, list) or not options or total_attempts <= 0:
        return []
    dist: List[Dict[str, Any]] = []
    for opt in options:
        if not isinstance(opt, dict):
            continue
        oid = str(opt.get("id") or "").strip()
        if not oid:
            continue
        cnt = int(answer_counts.get(oid, 0))
        dist.append({
            "option_id": oid,
            "text": str(opt.get("text") or ""),
            "count": cnt,
            "ratio": round(cnt / total_attempts, 3),
        })
    return dist


def _error_causes(attempt_rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """聚合全班学生自报的错因分布（来自 quiz_attempts.error_code）。"""
    from services import quiz_service
    counts: Dict[str, int] = {}
    for a in attempt_rows:
        code = str(a.get("error_code") or "").strip()
        if code and code in quiz_service.ERROR_CAUSES:
            counts[code] = counts.get(code, 0) + 1
    total = sum(counts.values())
    return [
        {
            "code": code,
            "label": quiz_service.ERROR_CAUSES[code],
            "count": cnt,
            "ratio": round(cnt / total, 3) if total else 0.0,
        }
        for code, cnt in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]


def _student_tiers(student_ids: List[str],
                   latest: List[Dict[str, Any]]) -> Dict[str, Any]:
    """按本班最新作答证据将学生分层：需重点干预 / 巩固中 / 稳步掌握 / 待评估。"""
    from services import auth_service
    by_user: Dict[str, Dict[str, Any]] = {
        uid: {"attempts": 0, "wrong": 0, "wrong_kps": set()} for uid in student_ids
    }
    for a in latest:
        slot = by_user.get(a["user_id"])
        if slot is None:
            continue
        slot["attempts"] += 1
        if _is_wrong(a.get("is_correct")):
            slot["wrong"] += 1
            kp_n = str(a.get("knowledge_point_name") or "").strip()
            if kp_n and kp_n != "待确认":
                slot["wrong_kps"].add(kp_n)

    tier_labels = {
        "needs_attention": "需重点干预",
        "consolidating": "波动巩固中",
        "on_track": "稳步掌握",
        "inactive": "暂无足够证据",
    }
    counts = {k: 0 for k in tier_labels}
    students: List[Dict[str, Any]] = []
    for uid in student_ids:
        slot = by_user[uid]
        att = slot["attempts"]
        w = slot["wrong"]
        wrate = round(w / att, 3) if att else None
        weak_kp_count = len(slot["wrong_kps"])
        if att < 2:
            tier = "inactive"
        elif (wrate is not None and wrate >= 0.5) or weak_kp_count >= 3:
            tier = "needs_attention"
        elif wrate is not None and wrate < 0.25 and att >= 3:
            tier = "on_track"
        else:
            tier = "consolidating"
        counts[tier] += 1
        try:
            u = auth_service.get_user(uid) or {}
            dname = u.get("display_name") or u.get("username") or uid
        except Exception:
            dname = uid
        students.append({
            "user_id": uid,
            "display_name": dname,
            "attempt_count": att,
            "wrong_count": w,
            "wrong_rate": wrate,
            "weak_kp_count": weak_kp_count,
            "tier": tier,
            "tier_label": tier_labels[tier],
        })

    order = {"needs_attention": 0, "consolidating": 1, "on_track": 2, "inactive": 3}
    students.sort(key=lambda s: (
        order.get(s["tier"], 9),
        -(s["wrong_rate"] or 0),
        -s["wrong_count"],
        s["display_name"],
    ))
    return {"counts": counts, "labels": tier_labels, "students": students}


def _class_prerequisite_alerts(
    subject_id: str,
    kp_stats: List[Dict[str, Any]],
    weak_kps: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """基于知识图谱/学习路线，对班级薄弱知识点排查前置概念薄弱根因。"""
    if not subject_id or not weak_kps:
        return []
    try:
        from services import graph_bridge, knowledge_map
        graph = graph_bridge.load_subject_graph(subject_id)
        lmap = knowledge_map.get_map(subject_id)
        if not graph and not lmap:
            return []
        metrics = {
            str(k.get("knowledge_point") or "").strip(): {
                "kp_id": k.get("knowledge_point_id"),
                "wrong_rate": k.get("wrong_rate"),
                "attempt_count": k.get("attempt_count"),
                "wrong_count": k.get("wrong_count"),
                "enough_data": k.get("enough_data"),
            }
            for k in kp_stats
            if k.get("knowledge_point")
        }
        alerts: List[Dict[str, Any]] = []
        for wk in weak_kps[:5]:
            kp_name = str(wk.get("knowledge_point") or "").strip()
            if not kp_name or kp_name in ("未标注知识点", "待确认"):
                continue
            diag = graph_bridge.diagnose_prerequisites(
                kp_name, metrics, graph=graph, learning_map=lmap, mode="class",
            )
            if diag.get("root_cause_type") == "prerequisite_gap":
                alerts.append({
                    "knowledge_point": kp_name,
                    "knowledge_point_id": wk.get("knowledge_point_id"),
                    "wrong_rate": wk.get("wrong_rate"),
                    "wrong_count": wk.get("wrong_count"),
                    "weak_prerequisites": diag["weak_prerequisites"],
                    "summary": diag["summary"],
                })
        return alerts[:4]
    except Exception as e:
        logger.debug(f"班级前置溯因跳过: {e}")
        return []


def _class_headline(
    enough_data: bool,
    participation: Dict[str, Any],
    weak_kps: List[Dict[str, Any]],
    error_causes: List[Dict[str, Any]],
    prereq_alerts: List[Dict[str, Any]],
    insufficient_reason: Optional[str],
) -> str:
    """程序生成的班级学情一句话结论（严格引用真实统计，不下无依据结论）。"""
    if not enough_data:
        return f"当前样本量不足（{insufficient_reason or '数据不足'}），暂不下班级掌握结论，建议先完成一次课堂测验。"
    parts: List[str] = []
    answered = participation.get("answered_student_count") or 0
    total = participation.get("student_count") or 0
    parts.append(f"统计期内 {answered}/{total} 名学生参与作答（有效判分 {participation.get('graded_count') or 0} 次）。")
    if weak_kps:
        top = weak_kps[0]
        parts.append(
            f"最突出薄弱点为「{top['knowledge_point']}」（错误率 {round((top['wrong_rate'] or 0) * 100)}%，"
            f"错 {top['wrong_count']}/{top['attempt_count']}）。"
        )
    if prereq_alerts:
        pre_names = "、".join(
            f"「{p['concept']}」" for p in (prereq_alerts[0].get("weak_prerequisites") or [])[:2]
        )
        if pre_names:
            parts.append(f"图谱溯因提示前置概念 {pre_names} 同样薄弱，建议讲评先补前置。")
    elif error_causes:
        top_c = error_causes[0]
        parts.append(f"学生自报最高频错因为「{top_c['label']}」（占已标注错因 {round(top_c['ratio'] * 100)}%）。")
    return "".join(parts)


def _is_wrong(value: Any) -> bool:
    """
    判定一次作答是否**确定答错**。

    注意：SQLite 里 is_correct 是整数 0/1，不是 Python 的 False/True，
    所以不能用 `value is False`（实测踩过：趋势里的错误次数恒为 0）。
    None / 空串表示"未判分"，既不算对也不算错。
    """
    if value is None or value == "":
        return False
    if isinstance(value, str):
        return value.strip().lower() in ("0", "false", "no")
    return not value


def _trend(attempt_rows: List[Dict[str, Any]], rng: Dict[str, str]) -> List[Dict[str, Any]]:
    """
    按天的作答趋势（只统计**已判分**的作答，未判分的不计入分母）
    """
    by_day: Dict[str, Dict[str, int]] = {}
    for a in attempt_rows:
        day = str(a.get("created_at") or "")[:10]
        if not day:
            continue
        if a.get("is_correct") is None or a.get("is_correct") == "":
            continue                      # 未判分：不进趋势，避免错误率被稀释
        item = by_day.setdefault(day, {"attempt_count": 0, "wrong_count": 0, "students": set()})
        item["attempt_count"] += 1
        if _is_wrong(a.get("is_correct")):
            item["wrong_count"] += 1
        item["students"].add(a["user_id"])
    out = []
    for day in sorted(by_day):
        item = by_day[day]
        students = item.pop("students")
        graded = item["attempt_count"]
        out.append({"date": day, "attempt_count": graded, "wrong_count": item["wrong_count"],
                    "student_count": len(students),
                    "wrong_rate": round(item["wrong_count"] / graded, 3) if graded else None})
    return out


def knowledge_point_detail(user_id: str, class_id: str, knowledge_point_id: str,
                           days: int = 30) -> Dict[str, Any]:
    """
    某个知识点的下钻：错得多的题目 → 相关课程资料 → 建议动作

    只返回**匿名汇总**（不返回学生姓名与个人对话）
    """
    overview = class_overview(user_id, class_id, days=days)
    kp = next((k for k in overview["knowledge_points"]
               if k.get("knowledge_point_id") == knowledge_point_id), None)
    if not kp:
        raise TeachingError("该知识点在选定时间范围内没有作答记录", "not_found")

    from services import quiz_service

    # 修复 B2（2026-10-03）：下钻此前既**没有按本班学生过滤**（同一门课有多个班时，
    # A 班的下钻会把 B 班学生的作答统计进来），也**没有"每题最新一次作答"去重**
    # （同一学生连错 3 次会被算成 3 个错误样本），与 class_overview 的口径都矛盾。
    # 现在与总览**完全同口径**：本班在班学生 + 计入的判分状态 + is_correct 非空
    # + 每个 (学生, 题目) 只取时间上最后一次作答。
    student_ids = [m["user_id"] for m in td.list_members(class_id, status="active")]
    rows = []
    if student_ids:
        from services import learning_data
        marks = ",".join("?" for _ in student_ids)
        conn = quiz_service._get_db()
        try:
            learning_data.ensure_columns(conn, "quiz_attempts")
            rows = conn.execute(
                f"""SELECT user_id, question_id, user_answer, error_code, is_correct, created_at
                    FROM quiz_attempts
                    WHERE user_id IN ({marks}) AND subject_id=? AND knowledge_point_id=?
                      AND date(created_at) BETWEEN ? AND ?
                      AND is_correct IS NOT NULL
                      AND grade_status IN ('graded', 'ai_graded', 'self_evaluated', 'teacher_regraded')""",
                [*student_ids, overview["subject_id"], knowledge_point_id,
                 overview["range"]["start"], overview["range"]["end"]]).fetchall()
        finally:
            conn.close()

    row_dicts = [dict(r) for r in rows]
    latest = _latest_attempts_per_question(row_dicts)
    agg: Dict[str, Dict[str, Any]] = {}
    for a in latest:
        slot = agg.setdefault(a["question_id"], {"c": 0, "wrong": 0, "ans": {}})
        slot["c"] += 1
        if not a["is_correct"]:
            slot["wrong"] += 1
        ans = str(a.get("user_answer") or "").strip()
        if ans:
            slot["ans"][ans] = slot["ans"].get(ans, 0) + 1
    ordered = sorted(((qid, v) for qid, v in agg.items() if v["wrong"] > 0),
                     key=lambda kv: -kv[1]["wrong"])[:20]

    questions = []
    for qid, v in ordered:
        q = quiz_service.get_question_public(qid) or {}
        questions.append({
            "question_id": qid,
            "stem": q.get("stem") or q.get("question"),
            "options": q.get("options"),
            "option_distribution": _option_distribution(q.get("options"), v["ans"], v["c"]),
            "knowledge_point_name": q.get("knowledge_point_name") or q.get("knowledge_point"),
            "attempt_count": v["c"],
            "wrong_count": v["wrong"],
        })

    # 该知识点的错因分布与前置溯因
    kp_error_causes = _error_causes(row_dicts)
    prereq_diag = None
    try:
        from services import graph_bridge
        metrics = {
            str(k.get("knowledge_point") or "").strip(): {
                "kp_id": k.get("knowledge_point_id"),
                "wrong_rate": k.get("wrong_rate"),
                "attempt_count": k.get("attempt_count"),
                "wrong_count": k.get("wrong_count"),
                "enough_data": k.get("enough_data"),
            }
            for k in overview["knowledge_points"]
            if k.get("knowledge_point")
        }
        diag = graph_bridge.diagnose_prerequisites(
            kp.get("knowledge_point") or "", metrics,
            subject_id=overview.get("subject_id"), mode="class",
        )
        if diag.get("has_graph_links"):
            prereq_diag = diag
    except Exception as e:
        logger.debug(f"知识点下钻前置溯因跳过: {e}")

    materials = _related_materials(overview["course_id"], kp.get("knowledge_point") or "")
    return {
        "class_id": class_id,
        "course_id": overview["course_id"],
        "range": overview["range"],
        "knowledge_point": kp,
        "questions": questions,
        "error_causes": kp_error_causes,
        "prerequisite_diagnosis": prereq_diag,
        "materials": materials,
        "enough_data": kp.get("enough_data", False),
        "sources": [DATA_SOURCE_QUIZ],
        "next_actions": _next_actions(kp),
    }


def _related_materials(course_id: str, keyword: str) -> List[Dict[str, Any]]:
    """相关课程资料（供教师"回看资料/调整教案"）"""
    out = []
    for m in td.list_materials(course_id, include_teacher_only=True):
        if m["status"] != "ready":
            continue
        out.append({"material_id": m["id"], "filename": m["filename"],
                    "visibility": m["visibility"], "matched": bool(keyword and keyword in m["filename"])})
    out.sort(key=lambda x: not x["matched"])
    return out[:10]


def _next_actions(kp: Dict[str, Any]) -> List[str]:
    """可执行建议（由程序基于数字给出，不夸大）"""
    actions = []
    if not kp.get("enough_data"):
        actions.append("样本量不足，建议先让学生完成练习再判断该知识点的掌握情况")
    if kp.get("wrong_count"):
        actions.append("可针对该知识点发布一次补充练习（题目可沿用错得最多的题干变式）")
        actions.append("可回看对应课程资料，若资料没有覆盖该知识点，先补充资料再重建知识库")
    return actions


def explain_with_ai(user_id: str, class_id: str, days: int = 30,
                    model: Optional[str] = None) -> Dict[str, Any]:
    """
    AI 解释学情并给教学建议。

    - 输入只有**程序算出来的汇总数字**（不含任何学生个人聊天内容）
    - 样本不足时**不调用模型**，直接返回"数据不足"，避免生成看似精确的结论
    """
    overview = class_overview(user_id, class_id, days=days)
    if not overview.get("enough_data"):
        return {"enough_data": False,
                "reason": overview.get("insufficient_reason") or "数据不足",
                "overview": overview, "explanation": None, "suggestions": [],
                "note": "样本量不足，未调用模型；请以参与情况与完成情况为准"}

    from services import ai_service
    payload = {
        "班级": overview["class_name"],
        "课程": overview["course_title"],
        "时间范围": f"{overview['range']['start']} ~ {overview['range']['end']}",
        "参与情况": overview["participation"],
        "任务完成": overview["task_completion"],
        "知识点作答": [{k: v for k, v in kp.items() if k != "source"}
                       for kp in overview["knowledge_points"][:10]],
        "错得最多的题目": [{"题干": w.get("stem"), "错误次数": w.get("wrong_count"),
                            "作答次数": w.get("attempt_count")}
                           for w in overview.get("wrong_questions", [])[:5]],
        "全班错因分布": overview.get("error_causes") or [],
        "知识图谱前置薄弱预警": [
            {"知识点": a.get("knowledge_point"), "结论": a.get("summary")}
            for a in (overview.get("prerequisite_alerts") or [])[:4]
        ],
    }
    prompt = (
        "下面是一个班级的真实学情统计（由程序从作答记录算出，未包含任何学生个人聊天内容）。\n"
        f"{json.dumps(payload, ensure_ascii=False)}\n\n"
        "请输出严格 JSON：{\"explanation\": \"用 3-5 句话说明当前学情\", "
        "\"suggestions\": [\"下一次课可以怎么做（具体、可执行，2-4 条）\"], "
        "\"cautions\": [\"需要提醒教师注意的数据局限（例如样本量、只看了一部分学生）\"]}\n"
        "要求：只能引用上面出现过的数字；不要编造学生姓名或个体表现；"
        "不要夸大结论。"
    )
    try:
        raw = ai_service.call_llm(prompt, system_message="你是一名教研员，基于数据说话，不夸大。",
                                  model=model, temperature=0.3, max_tokens=1200)
        text = raw.strip()
        if text.startswith("```"):
            text = text.split("```")[1] if "```" in text[3:] else text[3:]
            if text.lstrip().lower().startswith("json"):
                text = text.lstrip()[4:]
        s, e = text.find("{"), text.rfind("}")
        data = json.loads(text[s:e + 1] if s >= 0 and e > s else text)
    except Exception as e:
        raise TeachingError(f"AI 解读失败：{e}", "llm_error")

    model_info = ai_service.resolve_model_info(model)
    return {
        "enough_data": True,
        "overview": overview,
        "explanation": data.get("explanation"),
        "suggestions": data.get("suggestions") or [],
        "cautions": data.get("cautions") or [],
        "model": f"{model_info.get('provider')}:{model_info.get('model')}",
        "note": "解释由 AI 生成，数字来自程序统计；请结合教学实际判断",
    }


def teacher_dashboard(user_id: str) -> Dict[str, Any]:
    """
    教师工作台：我的课程 / 待完成的教案 / 已发布任务 / 需要关注的知识点
    """
    from services import teaching_service

    courses = teaching_service.list_teacher_courses(user_id)
    pending_plans, published_assignments, focus_points = [], [], []
    for course in courses:
        for plan in td.list_lesson_plans(course["id"], status="draft"):
            pending_plans.append({"plan_id": plan["id"], "title": plan["title"],
                                  "course_id": course["id"], "course_title": course["title"],
                                  "updated_at": plan["updated_at"]})
        for a in td.list_assignments(course_id=course["id"], status="published"):
            klass = td.get_class(a["class_id"]) or {}
            bucket = (a.get("published_at") or "")[:10]
            published_assignments.append({
                "assignment_id": a["id"], "title": a["title"], "course_id": course["id"],
                "course_title": course["title"], "class_name": klass.get("name"),
                "due_date": a.get("due_date"), "published_at": a.get("published_at"),
                "_sort": bucket,
            })
        for klass in td.list_classes(course["id"]):
            try:
                overview = class_overview(user_id, klass["id"])
            except Exception as e:
                logger.warning(f"学情统计失败 class={klass['id']}: {e}")
                continue
            for kp in overview.get("weak_knowledge_points", [])[:3]:
                focus_points.append({
                    "class_id": klass["id"], "class_name": klass["name"],
                    "course_id": course["id"], "course_title": course["title"],
                    "knowledge_point_id": kp.get("knowledge_point_id"),
                    "knowledge_point": kp.get("knowledge_point"),
                    "wrong_count": kp.get("wrong_count"),
                    "attempt_count": kp.get("attempt_count"),
                    "wrong_rate": kp.get("wrong_rate"),
                    "enough_data": kp.get("enough_data"),
                    "range": overview["range"],
                })
    published_assignments.sort(key=lambda x: x.pop("_sort") or "", reverse=True)
    focus_points.sort(key=lambda x: -(x.get("wrong_rate") or 0))
    return {
        "role": "teacher",
        "courses": courses,
        "pending_lesson_plans": sorted(pending_plans, key=lambda x: x["updated_at"], reverse=True),
        "published_assignments": published_assignments[:20],
        "focus_knowledge_points": focus_points[:10],
    }


def question_wrong_students(user_id: str, class_id: str, question_id: str,
                            days: int = 30,
                            assignment_id: Optional[str] = None) -> Dict[str, Any]:
    """授权教师按题目下钻到本班学生与具体答卷（用于知识点 → 题目 → 学生 → 步骤 diff / 改判）。"""
    from services import auth_service, learning_data, quiz_service
    klass = access.require_class_teacher(user_id, class_id)
    course = td.get_course(klass["course_id"]) or {}
    subject_id = course.get("subject_id") or ""
    members = td.list_members(class_id, status="active")
    student_ids = [m["user_id"] for m in members]
    rng = _range(days, None, None)
    assignment_scope = (
        _assignment_scope_context(class_id, student_ids, assignment_id)
        if assignment_id else None
    )
    effective_student_ids = (
        assignment_scope["scoped_student_ids"]
        if assignment_scope is not None else student_ids
    )
    rows = _enrich_attempts(_load_attempt_rows(
        effective_student_ids, subject_id, rng=rng, assignment_scope=assignment_scope))
    latest = _latest_attempts_per_question([r for r in rows if r["question_id"] == question_id])
    by_user = {r["user_id"]: r for r in latest}
    q = quiz_service.get_question_admin(question_id) or {}
    if q and q.get("subject_id") and subject_id and q["subject_id"] != subject_id:
        raise TeachingError("该题目不属于当前课程", "forbidden")

    items: List[Dict[str, Any]] = []
    for uid in effective_student_ids:
        r = by_user.get(uid)
        try:
            u = auth_service.get_user(uid) or {}
            dname = u.get("display_name") or u.get("username") or uid
        except Exception:
            dname = uid
        if r is None:
            items.append({
                "user_id": uid, "display_name": dname,
                "attempt_id": None, "result_status": learning_data.RESULT_UNANSWERED,
                "result_status_label": learning_data.RESULT_STATUS_LABELS[learning_data.RESULT_UNANSWERED],
                "score": None, "full_score": _safe_float(q.get("full_score"), 1.0),
                "effective_is_correct": None, "user_answer": None,
                "has_steps": False, "has_scoring_detail": False,
                "created_at": None,
            })
            continue
        st = r["_result_status"]
        items.append({
            "user_id": uid, "display_name": dname,
            "attempt_id": r["id"],
            "result_status": st,
            "result_status_label": learning_data.RESULT_STATUS_LABELS.get(st, st),
            "score": r["_score"],
            "full_score": r["_full_score"],
            "effective_is_correct": None if r.get("is_correct") is None else bool(r["is_correct"]),
            "grade_status": r.get("grade_status"),
            "user_answer": r.get("user_answer"),
            "has_steps": bool(r.get("student_steps_json")),
            "has_scoring_detail": bool(r.get("scoring_detail_json")),
            "teacher_regraded": r.get("teacher_is_correct") is not None,
            "created_at": r.get("created_at"),
        })
    order = {
        learning_data.RESULT_VALID_ZERO: 0,
        learning_data.RESULT_VALID_SCORE: 1,
        learning_data.RESULT_PENDING_GRADE: 2,
        learning_data.RESULT_UNANSWERED: 3,
    }
    items.sort(key=lambda x: (order.get(x["result_status"], 9), (x["score"] or 0.0), x["display_name"]))
    return {
        "class_id": class_id, "question_id": question_id,
        "stem": q.get("stem"),
        "question_type": q.get("question_type"),
        "knowledge_point_name": q.get("knowledge_point_name"),
        "full_score": _safe_float(q.get("full_score"), 1.0),
        "students": items,
        "sources": [DATA_SOURCE_QUIZ],
    }


def compare_classes(user_id: str, course_id: str, class_a_id: str, class_b_id: str,
                    scope: str = "all", days: int = 30,
                    assignment_id: Optional[str] = None) -> Dict[str, Any]:
    """同课程两班对比（全部有效作答 vs 仅共同题目口径）。

    严格校验：教师拥有课程，且两班均属该课程；无共同题时诚实标 `cannot_compare=True`。
    """
    course = access.require_course_teacher(user_id, course_id)
    ka = access.require_class_teacher(user_id, class_a_id)
    kb = access.require_class_teacher(user_id, class_b_id)
    if ka["course_id"] != course_id or kb["course_id"] != course_id:
        raise TeachingError("只能对比同一课程下的两个班级", "forbidden")
    subject_id = course.get("subject_id") or ""
    rng = _range(days, None, None)

    def _class_latest(cid: str):
        sids = [m["user_id"] for m in td.list_members(cid, status="active")]
        a_scope = (
            _assignment_scope_context(cid, sids, assignment_id)
            if assignment_id else None
        )
        effective_student_ids = (
            a_scope["scoped_student_ids"]
            if a_scope is not None else sids
        )
        raw = _enrich_attempts(_load_attempt_rows(
            effective_student_ids, subject_id, rng=rng, assignment_scope=a_scope))
        counted = [r for r in raw if r.get("grade_status") in ("graded", "ai_graded", "self_evaluated", "teacher_regraded")
                   and r.get("is_correct") is not None]
        return _latest_attempts_per_question(counted), len(effective_student_ids)

    lat_a, size_a = _class_latest(class_a_id)
    lat_b, size_b = _class_latest(class_b_id)
    qids_a = {r["question_id"] for r in lat_a}
    qids_b = {r["question_id"] for r in lat_b}
    common_qids = qids_a & qids_b

    def _agg_kp(rows: List[Dict[str, Any]], filter_qids: Optional[set] = None) -> Dict[str, Dict[str, Any]]:
        out: Dict[str, Dict[str, Any]] = {}
        for r in rows:
            if filter_qids is not None and r["question_id"] not in filter_qids:
                continue
            kp_key = r.get("knowledge_point_id") or r.get("knowledge_point_name") or "未标注知识点"
            kp_name = r.get("knowledge_point_name") or "未标注知识点"
            slot = out.setdefault(kp_key, {
                "knowledge_point_id": r.get("knowledge_point_id"),
                "knowledge_point": kp_name,
                "score": 0.0, "full_score": 0.0, "valid_count": 0, "items": set(),
            })
            slot["score"] += float(r["_score"] or 0.0)
            slot["full_score"] += float(r["_full_score"] or 1.0)
            slot["valid_count"] += 1
            slot["items"].add(r["question_id"])
        return out

    all_a, all_b = _agg_kp(lat_a), _agg_kp(lat_b)
    com_a, com_b = _agg_kp(lat_a, common_qids), _agg_kp(lat_b, common_qids)
    all_keys = sorted(set(all_a.keys()) | set(all_b.keys()))

    def _cell(slot_all: Optional[Dict[str, Any]], slot_com: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        if not slot_all:
            return {"rate": None, "status": "本次未测", "valid_attempts": 0,
                    "score": 0.0, "max_score": 0.0, "common": None}
        st = _status_label_for_kp(slot_all["valid_count"], slot_all["score"], slot_all["full_score"])
        rate = round(slot_all["score"] / slot_all["full_score"], 4) if slot_all["full_score"] > 0 else None
        common = None
        if slot_com and slot_com["full_score"] > 0:
            common = {
                "rate": round(slot_com["score"] / slot_com["full_score"], 4),
                "score": round(slot_com["score"], 4),
                "full": round(slot_com["full_score"], 4),
                "events": slot_com["valid_count"],
                "items": len(slot_com["items"]),
            }
        return {
            "rate": rate,
            "status": st,
            "valid_attempts": slot_all["valid_count"],
            "score": round(slot_all["score"], 4),
            "max_score": round(slot_all["full_score"], 4),
            "common": common,
        }

    rows = []
    for k in all_keys:
        name = (all_a.get(k) or all_b.get(k) or {}).get("knowledge_point") or k
        kp_id = (all_a.get(k) or all_b.get(k) or {}).get("knowledge_point_id")
        rows.append({
            "id": kp_id or k,
            "name": name,
            "cells": {
                class_a_id: _cell(all_a.get(k), com_a.get(k)),
                class_b_id: _cell(all_b.get(k), com_b.get(k)),
            },
        })

    return {
        "course_id": course_id,
        "scope": "common" if scope == "common" else "all",
        "range": rng,
        "class_a": {"id": class_a_id, "name": ka["name"], "student_count": size_a},
        "class_b": {"id": class_b_id, "name": kb["name"], "student_count": size_b},
        "common_question_count": len(common_qids),
        "rows": rows,
        "sources": [DATA_SOURCE_QUIZ],
    }


def student_profile_detail(user_id: str, class_id: str, student_id: str,
                           days: int = 30,
                           assignment_id: Optional[str] = None) -> Dict[str, Any]:
    """四分区真实数据个人学情档案（严格分离正式作业成绩与现场练习记录）。"""
    from services import auth_service, learning_data, learning_service, teacher_grading
    klass = access.require_class_teacher(user_id, class_id)
    teacher_grading._require_student_in_class(class_id, student_id)
    course = td.get_course(klass["course_id"]) or {}
    subject_id = course.get("subject_id") or ""
    rng = _range(days, None, None)

    try:
        u = auth_service.get_user(student_id) or {}
        dname = u.get("display_name") or u.get("username") or student_id
    except Exception:
        dname = student_id

    a_scope = (
        _assignment_scope_context(class_id, [student_id], assignment_id)
        if assignment_id else None
    )
    raw = _enrich_attempts(_load_attempt_rows([student_id], subject_id, rng=rng, assignment_scope=a_scope))
    latest_all = _latest_attempts_per_question(raw)
    counted_statuses = set(learning_data.COUNTED_GRADE_STATUSES)

    # 1) 分区一：当前范围知识点表现 + 可直达原答卷的发现列表
    kp_map: Dict[str, Dict[str, Any]] = {}
    findings: List[Dict[str, Any]] = []
    earned_total, full_total, pending_total = 0.0, 0.0, 0
    for r in latest_all:
        kp_key = r.get("knowledge_point_id") or r.get("knowledge_point_name") or "未标注知识点"
        slot = kp_map.setdefault(kp_key, {
            "knowledge_point_id": r.get("knowledge_point_id"),
            "knowledge_point": r.get("knowledge_point_name") or "未标注知识点",
            "earned_score": 0.0, "full_score": 0.0,
            "valid_count": 0, "zero_count": 0, "pending_count": 0,
            "attempts": [],
        })
        st = r["_result_status"]
        if st in (learning_data.RESULT_VALID_SCORE, learning_data.RESULT_VALID_ZERO):
            slot["valid_count"] += 1
            slot["earned_score"] += float(r["_score"] or 0.0)
            slot["full_score"] += float(r["_full_score"] or 1.0)
            earned_total += float(r["_score"] or 0.0)
            full_total += float(r["_full_score"] or 1.0)
            if st == learning_data.RESULT_VALID_ZERO:
                slot["zero_count"] += 1
            if (r["_score"] or 0.0) < (r["_full_score"] or 1.0):
                findings.append({
                    "attempt_id": r["id"],
                    "question_id": r["question_id"],
                    "knowledge_point": slot["knowledge_point"],
                    "score": r["_score"],
                    "full_score": r["_full_score"],
                    "result_status": st,
                    "has_steps": bool(r.get("student_steps_json")),
                    "created_at": r.get("created_at"),
                })
        else:
            slot["pending_count"] += 1
            pending_total += 1
        slot["attempts"].append(r["id"])

    kp_rows = []
    for slot in kp_map.values():
        fs = slot["full_score"]
        es = slot["earned_score"]
        rate = round(es / fs, 4) if fs > 0 else None
        if slot["valid_count"] == 0:
            status = "待评分" if slot["pending_count"] > 0 else "无记录"
        elif es <= 0:
            status = "真实零分"
        elif es < fs:
            status = "部分失分"
        else:
            status = "满分掌握"
        kp_rows.append({
            "knowledge_point_id": slot["knowledge_point_id"],
            "knowledge_point": slot["knowledge_point"],
            "earned_score": round(es, 4),
            "full_score": round(fs, 4),
            "score_rate": rate,
            "valid_count": slot["valid_count"],
            "zero_count": slot["zero_count"],
            "pending_count": slot["pending_count"],
            "status": status,
            "first_attempt_id": slot["attempts"][0] if slot["attempts"] else None,
        })
    kp_rows.sort(key=lambda x: (x["score_rate"] is None, x["score_rate"] if x["score_rate"] is not None else 9, x["knowledge_point"]))

    # 1.5) 阶段一：全历史长期掌握 + 严格映射（与「本次作业/时间范围正式成绩」口径严格分离）
    try:
        from services import graph_bridge, learning_evidence
        snapshot = (learning_evidence.build_learning_snapshot(student_id, subject_id)
                    if subject_id else None)
    except Exception as e:
        logger.debug(f"读取学科长期掌握快照跳过: {e}")
        snapshot = None
    if snapshot:
        for row in kp_rows:
            kname = row.get("knowledge_point") or ""
            kpid = row.get("knowledge_point_id")
            mapping = graph_bridge.resolve_knowledge_point_mapping(
                subject_id, kpid, label=kname,
                graph=snapshot.get("graph"), learning_map=snapshot.get("learning_map"),
            )
            kpid = kpid or mapping.get("knowledge_point_id")
            state_pack = learning_evidence.build_knowledge_point_state(
                kpid, kname, snapshot=snapshot, subject_id=subject_id,
            )
            ls = state_pack["learning_state"]
            row.update({
                "knowledge_point_id": kpid,
                "graph_node_id": mapping.get("graph_node_id"),
                "graph_node_label": mapping.get("graph_node_label"),
                "match_status": mapping.get("match_status"),
                "graph_match_candidates": mapping.get("graph_match_candidates") or [],
                "map_node_id": mapping.get("map_node_id"),
                "map_match_status": mapping.get("map_match_status"),
                "map_match_candidates": mapping.get("map_match_candidates") or [],
                "display_status": ls.get("display_status"),
                "display_status_label": ls.get("display_status_label"),
                "status_reason": ls.get("status_reason"),
                "learning_state": ls,
                "recommended_action": state_pack.get("recommended_action"),
            })
    else:
        for row in kp_rows:
            row.setdefault("graph_node_id", None)
            row.setdefault("graph_node_label", None)
            row.setdefault("match_status", "unmatched")
            row.setdefault("graph_match_candidates", [])
            row.setdefault("map_node_id", None)
            row.setdefault("map_match_status", "unmatched")
            row.setdefault("learning_state", None)

    # 2) 分区二：历次正式作业成绩（诚实标注不同作业范围不直接宣称进退步）
    class_members = [m["user_id"] for m in td.list_members(class_id, status="active")]
    assigns = [a for a in td.list_assignments(class_id=class_id)
               if a.get("status") in ("published", "closed")]
    history: List[Dict[str, Any]] = []
    qmap = td.assignment_questions_map([a["id"] for a in assigns]) if assigns else {}
    raw_map = _load_assignment_target_raw_map([a["id"] for a in assigns]) if assigns else {}
    hist_scopes = {a["id"]: _resolve_assignment_scope(a, raw_map) for a in assigns}
    valid_assigns = [
        a for a in assigns
        if qmap.get(a["id"]) and _targets_student(hist_scopes[a["id"]][0], student_id)
    ]
    tmap_batch = (
        learning_service.find_teacher_tasks_multi(
            class_members, [a["id"] for a in valid_assigns], include_archived=True
        )
        if (valid_assigns and class_members) else {}
    )
    for a in valid_assigns:
        qids = qmap.get(a["id"], [])
        aid = a["id"]
        targets, _is_targeted = hist_scopes[aid]
        scoped_members = [uid for uid in class_members if _targets_student(targets, uid)]
        all_tids = [t["id"] for uid in scoped_members for t in tmap_batch.get((uid, aid), [])]
        arows = _enrich_attempts(_load_attempt_rows(
            scoped_members, subject_id,
            assignment_scope={"assignment": a, "question_ids": qids, "task_ids": all_tids}))
        lat_cls = _latest_attempts_per_question(
            [r for r in arows if r.get("grade_status") in counted_statuses and r.get("is_correct") is not None])
        lat_stu = _latest_attempts_per_question([r for r in arows if r["user_id"] == student_id])
        stu_pack = _score_summary_and_bands([student_id], lat_stu, expected_qids=qids)["score_summary"]
        cls_pack = _score_summary_and_bands(scoped_members, lat_cls, expected_qids=qids)["score_summary"]
        history.append({
            "assignment_id": a["id"],
            "title": a["title"],
            "purpose": a.get("purpose") or "regular",
            "date": str(a.get("published_at") or a.get("created_at") or "")[:10],
            "question_count": len(qids),
            "student_score": stu_pack["earned_score"],
            "student_full": stu_pack["full_score"],
            "student_rate": stu_pack["score_rate"],
            "unanswered_count": stu_pack["unanswered_count"],
            "pending_count": stu_pack["pending_count"],
            "class_rate": cls_pack["score_rate"],
            "knowledge_points": a.get("knowledge_points") or [],
        })

    # 3) 分区三：下一步建议（基于真实证据，数据不足如实说明）
    next_actions: List[str] = []
    weak_names = [k["knowledge_point"] for k in kp_rows if k["status"] in ("真实零分", "部分失分")][:3]
    if weak_names:
        next_actions.append(f"优先回看失分知识点：{'、'.join(weak_names)}，点开原答卷核对步骤分歧。")
    if pending_total > 0:
        next_actions.append(f"有 {pending_total} 条作答处于「待评分/待自评」，请教师完成复核或改判。")
    if not kp_rows:
        next_actions.append("当前范围内暂无有效作答记录，建议先安排一次课堂测验或现场补测（不按 0 分处理）。")
    elif len({h["assignment_id"] for h in history}) > 1:
        next_actions.append("不同作业/测验覆盖题目范围可能不同，历次记录仅作各自范围内参考，不直接得出进退步结论。")

    # 4) 分区四：练习记录（现场补测记录，明确与正式成绩分离）
    practice_records = td.list_live_pretest_records(class_id, student_id=student_id, limit=50)

    return {
        "class": {"id": class_id, "name": klass["name"]},
        "course": {"id": course.get("id"), "title": course.get("title"), "subject_id": subject_id},
        "student": {"user_id": student_id, "display_name": dname},
        "range": rng,
        "assignment_id": assignment_id,
        "summary": {
            "earned_score": round(earned_total, 4),
            "full_score": round(full_total, 4),
            "score_rate": round(earned_total / full_total, 4) if full_total > 0 else None,
            "pending_count": pending_total,
            "finding_count": len(findings),
            "practice_count": len(practice_records),
            "separation_note": "练习记录（现场补测/同类题）与正式作业成绩严格分离，不写回正式成绩。",
        },
        "knowledge_points": kp_rows,
        "findings": findings[:20],
        "history": history,
        "next_actions": next_actions,
        "practice_records": practice_records,
        "statistics_scope": {
            "formal_assignment": {
                "assignment_id": assignment_id,
                "days": days,
                "label": "本次作业/时间范围正式成绩",
            },
            "mastery": {
                "scope": "all_history",
                "label": "长期知识掌握（全部历史有效作答）",
                "note": "不受本次作业/时间范围限制；独立锚点与每题最新有效复习，跨天独立复现才算长期巩固。",
                "assignment_independent": True,
            },
            "note": ("knowledge_points 的得分与五状态仅统计当前时间范围（或指定作业）的正式成绩；"
                     "learning_state 为全历史长期掌握，两者口径不同，不能直接互相替代。"),
        },
        "sources": [DATA_SOURCE_QUIZ, "live_pretest_records（现场补测记录，独立于正式成绩）"],
    }


__all__ = [
    "class_overview",
    "knowledge_point_detail",
    "explain_with_ai",
    "teacher_dashboard",
    "question_wrong_students",
    "compare_classes",
    "student_profile_detail",
]
