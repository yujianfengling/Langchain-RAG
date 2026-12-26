"""P1-1 返工回归：每题最新「有效」作答（先过滤可计入资格，再每题最新）。

复现（验收报告 P1-1 / probes.txt）：
同 KP 两题，独立一对一错 → 看错题答案后重答答对（after_reveal 正确）。
修复前：最新视图变为 1 条有效证据、0 个独立错、掌握 66.67%，旧错被 after_reveal 冲掉。
修复后必须：掌握 0.5、独立错 1、有效证据 2、历史 3；after_reveal 只进历史，
不更新 latest_last_evidence_at / 间隔复测时间；档案/图谱/evidence/推荐一致。

覆盖：两题反例（after_reveal 对/错）、自评单向从严（自评错采信 / 自评对不采信，
含 pending 自评对）、待评分、有效零分、review 权重、教师改判、旧行无 kp_id 全名回退、
资格判定函数跨模块统一。
"""

from __future__ import annotations

import json
import uuid
from datetime import date
from pathlib import Path
from unittest.mock import patch

import pytest

from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import (
    auth_service,
    conversation_service,
    fsrs_scheduler,
    graph_bridge,
    learning_data,
    learning_evidence,
    learning_service,
    mastery_service,
    quiz_service,
    review_service,
    student_feedback,
    teacher_grading,
    teaching_data,
    teaching_service,
    user_profiler,
)


@pytest.fixture(scope="module", autouse=True)
def _ensure_test_schemas():
    """使用全新 EDU_DATA_DIR 单独跑本文件时，也先按生产路径建表（不依赖同目录旧数据）。"""
    learning_data._init_db()
    learning_service._init_db()
    conversation_service._init_db()
    auth_service._init_db()
    user_profiler._init_db()
    teaching_data._init_db()
    yield


# ==================== 隔离夹具 ====================

def _subject(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    payload = {"subject_id": subject, "nodes": nodes, "edges": edges or []}
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def _single(subject: str, kp: str, count: int = 1) -> list[dict]:
    tag = uuid.uuid4().hex[:8]
    return quiz_service.persist_questions(subject, kp, [{
        "type": "single_choice",
        "question": f"【{tag}】{kp} 第 {i + 1} 题：正确选项是？",
        "options": ["A. 正确", "B. 错误"],
        "answer": "A",
        "explanation": f"解析 {tag}",
    } for i in range(count)], source="quiz")


def _short(subject: str, kp: str, count: int = 1) -> list[dict]:
    tag = uuid.uuid4().hex[:8]
    return quiz_service.persist_questions(subject, kp, [{
        "type": "short_answer",
        "question": f"【{tag}】{kp} 第 {i + 1} 题：请简述要点。",
        "answer": f"标准答案 {tag}-{i}",
        "explanation": f"标准解析 {tag}-{i}",
        "full_score": 2.0,
    } for i in range(count)], source="quiz")


def _point(fb: dict, kp: str) -> dict:
    return next(p for p in fb["knowledge_points"] if p["knowledge_point"] == kp)


def _node(overlay: dict, node_id: str) -> dict:
    return next(n for n in overlay["graph"]["nodes"] if n["id"] == node_id)


def _bind_subject(prefix: str) -> dict:
    """建真实课程/班级/在班学生（供 evidence 权限与教师改判使用）。"""
    sfx = uuid.uuid4().hex[:8]
    teacher = auth_service.register_user(f"{prefix}_t_{sfx}", "Pass12345!", "返工老师")["id"]
    auth_service.grant_role(teacher, auth_service.ROLE_TEACHER, reason="rework_test")
    student = auth_service.register_user(f"{prefix}_s_{sfx}", "Pass12345!", "返工同学")["id"]
    course = teaching_service.create_course(
        teacher, f"返工课_{sfx}", subject_name=f"返工学科_{sfx}")
    klass = teaching_service.create_class(teacher, course["id"], "一班")
    teaching_service.join_class_by_code(student, klass["join_code"])
    return {
        "teacher_id": teacher,
        "student_id": student,
        "course_id": course["id"],
        "subject_id": course["subject_id"],
        "class_id": klass["id"],
    }


def _patch_grade(is_correct, reason: str = "AI 判分"):
    if is_correct is None:
        return patch("services.quiz_service.grade_short_answer_with_ai", return_value=None)
    return patch("services.quiz_service.grade_short_answer_with_ai",
                 return_value={"is_correct": is_correct, "reason": reason})


def _insert_legacy_attempt(*, attempt_id: str, user_id: str, subject_id: str,
                           question_id: str, kp_name: str, is_correct: int,
                           created_at: str, attempt_no: int = 1,
                           attempt_kind: str = "independent") -> None:
    conn = learning_data._get_db()
    try:
        learning_data.ensure_columns(conn, "quiz_attempts")
        conn.execute(
            """INSERT INTO quiz_attempts
               (id, user_id, subject_id, question_id, knowledge_point_id,
                knowledge_point_name, attempt_no, attempt_kind, is_correct,
                grade_status, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (attempt_id, user_id, subject_id, question_id, "", kp_name,
             attempt_no, attempt_kind, is_correct, "graded", created_at))
        conn.commit()
    finally:
        conn.close()


# ==================== 1. 核心反例：after_reveal 不能冲掉旧错证据 ====================

def test_after_reveal_does_not_displace_effective_wrong_in_all_views(monkeypatch):
    ctx = _bind_subject("rw_reveal")
    subject = ctx["subject_id"]
    user = ctx["student_id"]
    kp = "定积分"
    _write_graph(subject, [{"id": "g_calc", "label": kp}], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    clock = ["2026-12-26T09:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])

    q1, q2 = _single(subject, kp, 2)
    a1 = quiz_service.submit_attempt(user, q1["id"], "A", "rw-1-" + uuid.uuid4().hex, subject)
    clock[0] = "2026-12-26T09:00:01"
    a_wrong = quiz_service.submit_attempt(
        user, q2["id"], "B", "rw-2-" + uuid.uuid4().hex, subject)
    assert a1["is_correct"] is True and a_wrong["is_correct"] is False

    clock[0] = "2026-12-26T09:00:02"
    quiz_service.reveal_answer(q2["id"], user)
    clock[0] = "2026-12-26T09:00:03"
    a_reveal = quiz_service.submit_attempt(
        user, q2["id"], "A", "rw-3-" + uuid.uuid4().hex, subject)
    assert a_reveal["attempt_kind"] == "after_reveal"
    assert a_reveal["is_correct"] is True
    kp_id = q1["knowledge_point_id"]
    row_after = mastery_service.get_mastery(user, subject, kp)
    assert row_after["last_evidence_at"] == "2026-12-26T09:00:01", (
        "after_reveal 不得更新掌握度行的最近证据/复习时间")
    assert row_after["evidence_count"] == 2
    assert row_after["independent_wrong_count"] == 1
    pending_after = review_service.get_pending_review_for_point(user, subject, kp_id)
    assert pending_after is not None, "after_reveal 答对不应关闭待办复习"

    # ---- 统一 latest 读取口径 ----
    latest = mastery_service.compute_latest_evidence_mastery(
        user, subject, kp, kp_id=kp_id)
    assert latest["latest_mastery_level"] == 0.5
    assert latest["latest_evidence_count"] == 2
    assert latest["latest_independent_correct"] == 1
    assert latest["latest_independent_wrong"] == 1
    assert latest["latest_review_correct"] == 0 and latest["latest_review_wrong"] == 0
    # 历史仍全量：3 次（含 after_reveal）；历史答对 2、答错 1
    assert latest["history_attempt_count"] == 3
    assert latest["history_wrong_count"] == 1
    assert latest["history_correct_count"] == 2
    # after_reveal 不更新 latest_last_evidence_at / 间隔复测依据的答对时间
    assert latest["latest_last_evidence_at"] == "2026-12-26T09:00:01"
    assert latest["latest_last_evidence_at"] == a_wrong["created_at"]
    assert latest["latest_last_evidence_at"] != a_reveal["created_at"]
    assert latest["latest_first_correct_at"] == "2026-12-26T09:00:00"
    assert latest["latest_last_correct_at"] == "2026-12-26T09:00:00"
    assert latest["latest_consolidated"] is False
    assert latest["latest_spaced_review"] is False

    # ---- 档案 ----
    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, kp)
    assert p["mastery_level"] == 0.5
    assert p["evidence_count"] == 2
    assert p["correct_count"] == 1 and p["wrong_count"] == 1
    assert p["display_status"] == "weak" and p["stage"] == "weak"
    assert p["last_evidence_at"] == "2026-12-26T09:00:01"
    assert p["last_correct_at"] == "2026-12-26T09:00:00"
    assert p["graph_node_id"] == "g_calc"
    assert p["recommended_action"]["type"] == "adaptive_quiz"
    assert p["recommended_action"]["concept"] == kp
    assert p["recommended_action"]["graph_node_id"] == "g_calc"
    assert fb["priority_target"]["knowledge_point"] == kp
    by_attempt = {x["attempt_id"]: x for x in p["recent_evidence"]}
    assert len(by_attempt) == 3
    assert by_attempt[a_reveal["attempt_id"]]["counted_in_mastery"] is False
    assert by_attempt[a_reveal["attempt_id"]]["latest_effective"] is False
    assert by_attempt[a_wrong["attempt_id"]]["counted_in_mastery"] is True
    assert by_attempt[a_wrong["attempt_id"]]["latest_effective"] is True
    assert by_attempt[a1["attempt_id"]]["latest_effective"] is True

    # ---- 图谱 ----
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    st = _node(overlay, "g_calc")["learning_state"]
    assert st["mastery_level"] == 0.5 and st["display_status"] == "weak"
    assert st["evidence_count"] == 2
    assert st["correct_count"] == 1 and st["wrong_count"] == 1
    assert st["last_evidence_at"] == "2026-12-26T09:00:01"
    assert st["last_correct_at"] == "2026-12-26T09:00:00"
    link = st["knowledge_point_links"][0]
    assert link["mastery_level"] == 0.5 and link["wrong_count"] == 1

    # ---- evidence ----
    ev = learning_evidence.get_student_knowledge_point_evidence(
        user, subject, kp_id, limit=10)
    els = ev["learning_state"]
    assert els["mastery_level"] == 0.5
    assert els["evidence_count"] == 2
    assert els["correct_count"] == 1 and els["wrong_count"] == 1
    assert els["display_status"] == "weak"
    assert els["last_evidence_at"] == "2026-12-26T09:00:01"
    assert ev["attempts_total"] == 3
    assert ev["attempts_total"] != els["evidence_count"]
    assert ev["mapping"]["graph_node_id"] == "g_calc"
    assert ev["recommended_action"] == p["recommended_action"]
    ev_by_id = {a["attempt_id"]: a for a in ev["attempts"]}
    assert ev_by_id[a_reveal["attempt_id"]]["attempt_kind"] == "after_reveal"
    assert ev_by_id[a_reveal["attempt_id"]]["counted_in_mastery"] is False
    assert ev_by_id[a_reveal["attempt_id"]]["latest_effective"] is False
    assert ev_by_id[a_wrong["attempt_id"]]["latest_effective"] is True
    assert ev_by_id[a_wrong["attempt_id"]]["counted_in_mastery"] is True
    assert ev_by_id[a1["attempt_id"]]["latest_effective"] is True
    # 档案 / 图谱 / evidence 三者同口径
    assert p["mastery_level"] == st["mastery_level"] == els["mastery_level"] == 0.5
    assert p["evidence_count"] == st["evidence_count"] == els["evidence_count"] == 2
    assert p["wrong_count"] == st["wrong_count"] == els["wrong_count"] == 1
    assert p["display_status"] == st["display_status"] == els["display_status"] == "weak"
    assert p["last_evidence_at"] == st["last_evidence_at"] == els["last_evidence_at"]


def test_after_reveal_wrong_also_only_counts_in_history(monkeypatch):
    subject = _subject("rw_reveal_bad")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    clock = ["2026-12-26T09:10:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])
    q1, q2 = _single(subject, kp, 2)
    quiz_service.submit_attempt(user, q1["id"], "A", "rwb-1-" + uuid.uuid4().hex, subject)
    clock[0] = "2026-12-26T09:10:01"
    a_wrong = quiz_service.submit_attempt(
        user, q2["id"], "B", "rwb-2-" + uuid.uuid4().hex, subject)
    clock[0] = "2026-12-26T09:10:02"
    quiz_service.reveal_answer(q2["id"], user)
    clock[0] = "2026-12-26T09:10:03"
    # 看过答案之后依然答错：after_reveal 错误也不得成为最新有效证据
    a_reveal_wrong = quiz_service.submit_attempt(
        user, q2["id"], "B", "rwb-3-" + uuid.uuid4().hex, subject)
    assert a_reveal_wrong["attempt_kind"] == "after_reveal"
    assert a_reveal_wrong["is_correct"] is False

    latest = mastery_service.compute_latest_evidence_mastery(
        user, subject, kp, kp_id=q1["knowledge_point_id"])
    assert latest["latest_mastery_level"] == 0.5
    assert latest["latest_evidence_count"] == 2
    assert latest["latest_independent_correct"] == 1
    assert latest["latest_independent_wrong"] == 1
    assert latest["latest_last_evidence_at"] == a_wrong["created_at"]
    assert latest["latest_last_evidence_at"] != a_reveal_wrong["created_at"]
    # 历史全量：3 次有效判分（含 after_reveal 错），历史答错 2 / 答对 1
    assert latest["history_attempt_count"] == 3
    assert latest["history_wrong_count"] == 2
    assert latest["history_correct_count"] == 1

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, kp)
    assert p["mastery_level"] == 0.5
    assert p["evidence_count"] == 2 and p["wrong_count"] == 1
    assert p["last_evidence_at"] == a_wrong["created_at"]
    by_attempt = {x["attempt_id"]: x for x in p["recent_evidence"]}
    assert by_attempt[a_reveal_wrong["attempt_id"]]["counted_in_mastery"] is False
    assert by_attempt[a_reveal_wrong["attempt_id"]]["latest_effective"] is False


# ==================== 2. 自评单向从严 + 待评分 / 有效零分 ====================

def test_self_eval_one_way_strict_and_self_evaluated_correct_excluded(monkeypatch):
    # A：AI 判对 → 自评错（采信）；AI 判错 → 自评对（不采信，AI 的错保留）
    subject = _subject("rw_selfeval")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "简答考点"
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    clock = ["2026-12-26T10:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])
    q1 = _short(subject, kp, 1)[0]
    q2 = _single(subject, kp, 1)[0]
    q3 = _short(subject, kp, 1)[0]

    with _patch_grade(True, "AI 判对"):
        a1 = quiz_service.submit_attempt(user, q1["id"], "回答一", "rws-1-" + uuid.uuid4().hex, subject)
    quiz_service.self_evaluate(a1["attempt_id"], user, False)  # 自评答错 → 采信
    clock[0] = "2026-12-26T10:00:01"
    quiz_service.submit_attempt(user, q2["id"], "A", "rws-2-" + uuid.uuid4().hex, subject)
    clock[0] = "2026-12-26T10:00:02"
    with _patch_grade(False, "AI 判错"):
        a3 = quiz_service.submit_attempt(user, q3["id"], "回答三", "rws-3-" + uuid.uuid4().hex, subject)
    quiz_service.self_evaluate(a3["attempt_id"], user, True)   # 自评答对 → 保留 AI 错
    rows_a = quiz_service.list_attempts(user, subject, limit=50)
    r1 = next(r for r in rows_a if r["id"] == a1["attempt_id"])
    r3 = next(r for r in rows_a if r["id"] == a3["attempt_id"])
    assert r1["is_correct"] == 0 and r1["grade_status"] == "self_evaluated"
    assert r3["is_correct"] == 0 and r3["grade_status"] == "ai_graded"
    assert learning_evidence.attempt_counts_in_mastery(r1) is True
    assert learning_evidence.attempt_counts_in_mastery(r3) is True

    latest = mastery_service.compute_latest_evidence_mastery(user, subject, kp)
    # 独立对 1（q2）+ 独立错 2（q1 自评错 + q3 AI 错）→ (1+1)/(3+2)=0.4
    assert latest["latest_mastery_level"] == 0.4
    assert latest["latest_evidence_count"] == 3
    assert latest["latest_independent_correct"] == 1
    assert latest["latest_independent_wrong"] == 2
    assert latest["latest_last_evidence_at"] == "2026-12-26T10:00:02"
    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, kp)
    assert p["mastery_level"] == 0.4 and p["display_status"] == "weak"
    assert p["correct_count"] == 1 and p["wrong_count"] == 2
    by_attempt = {x["attempt_id"]: x for x in p["recent_evidence"]}
    assert by_attempt[a1["attempt_id"]]["is_correct"] is False
    assert by_attempt[a1["attempt_id"]]["counted_in_mastery"] is True
    assert by_attempt[a3["attempt_id"]]["is_correct"] is False
    assert by_attempt[a3["attempt_id"]]["counted_in_mastery"] is True

    # B：先独立答错；之后 pending 自评“答对” → 自评对不采信，旧错仍是该题最新有效证据
    subject2 = _subject("rw_selfeval_ignored")
    user2 = "student_" + uuid.uuid4().hex[:8]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    clock[0] = "2026-12-26T11:00:00"
    qs = _short(subject2, kp, 1)[0]
    qg = _single(subject2, kp, 1)[0]
    with _patch_grade(False, "AI 判错"):
        first = quiz_service.submit_attempt(user2, qs["id"], "回答", "rwi-1-" + uuid.uuid4().hex, subject2)
    clock[0] = "2026-12-26T11:00:01"
    quiz_service.submit_attempt(user2, qg["id"], "A", "rwi-2-" + uuid.uuid4().hex, subject2)
    clock[0] = "2026-12-26T11:00:02"
    with _patch_grade(None):
        second = quiz_service.submit_attempt(user2, qs["id"], "再答", "rwi-3-" + uuid.uuid4().hex, subject2)
    assert second["attempt_kind"] == "review" and second["is_correct"] is None
    quiz_service.self_evaluate(second["attempt_id"], user2, True)  # 自评把 pending 改成“对”
    rows_b = quiz_service.list_attempts(user2, subject2, limit=50)
    second_row = next(r for r in rows_b if r["id"] == second["attempt_id"])
    assert second_row["is_correct"] == 1 and second_row["grade_status"] == "self_evaluated"
    assert learning_evidence.attempt_counts_in_mastery(second_row) is False

    latest2 = mastery_service.compute_latest_evidence_mastery(user2, subject2, kp)
    # 该题最新“可计入”作答仍是第一次独立错；自评对不能把它顶掉，也不能把时间推到 11:00:02
    assert latest2["latest_mastery_level"] == 0.5
    assert latest2["latest_evidence_count"] == 2
    assert latest2["latest_independent_correct"] == 1
    assert latest2["latest_independent_wrong"] == 1
    assert latest2["latest_last_evidence_at"] == "2026-12-26T11:00:01"
    # 历史仍全量（含自评对）
    assert latest2["history_attempt_count"] == 3
    assert latest2["history_wrong_count"] == 1
    assert latest2["history_correct_count"] == 2
    eff_ids = learning_evidence.compute_latest_effective_ids(rows_b)
    assert first["attempt_id"] in eff_ids
    assert second["attempt_id"] not in eff_ids
    fb2 = student_feedback.get_student_feedback_summary(user2, subject2, days=30)
    p2 = _point(fb2, kp)
    assert p2["mastery_level"] == 0.5 and p2["evidence_count"] == 2
    by2 = {x["attempt_id"]: x for x in p2["recent_evidence"]}
    assert by2[second["attempt_id"]]["counted_in_mastery"] is False
    assert by2[second["attempt_id"]]["latest_effective"] is False
    assert by2[first["attempt_id"]]["latest_effective"] is True


def test_pending_not_counted_and_valid_zero_is_effective(monkeypatch):
    subject = _subject("rw_pending")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    clock = ["2026-12-26T12:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])
    q_wrong = _single(subject, kp, 1)[0]
    q_pending = _short(subject, kp, 1)[0]
    a_wrong = quiz_service.submit_attempt(
        user, q_wrong["id"], "B", "rwp-1-" + uuid.uuid4().hex, subject)
    assert a_wrong["is_correct"] is False
    assert a_wrong["result_status"] == "valid_zero" and a_wrong["score"] == 0.0
    clock[0] = "2026-12-26T12:00:01"
    with _patch_grade(None):
        a_pending = quiz_service.submit_attempt(
            user, q_pending["id"], "尚未判定", "rwp-2-" + uuid.uuid4().hex, subject)
    assert a_pending["is_correct"] is None
    assert a_pending["grade_status"] == "pending_self_eval"

    # 有效零分必须计入：独立错 1、有效证据 1、掌握 (0+1)/(1+2)=0.3333，不是未评估
    latest = mastery_service.compute_latest_evidence_mastery(user, subject, kp)
    assert latest["latest_mastery_level"] == round(1 / 3, 4)
    assert latest["latest_evidence_count"] == 1
    assert latest["latest_independent_wrong"] == 1
    assert latest["latest_independent_correct"] == 0
    assert latest["latest_last_evidence_at"] == "2026-12-26T12:00:00"
    # 待评分没有判定，不属于历史有效判分，也不顶掉已错证据
    assert latest["history_attempt_count"] == 1
    assert latest["history_wrong_count"] == 1

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, kp)
    assert p["mastery_level"] == round(1 / 3, 4)
    assert p["evidence_count"] == 1 and p["wrong_count"] == 1
    assert p["display_status"] == "weak" and p["stage"] == "weak"
    assert p["last_evidence_at"] == "2026-12-26T12:00:00"
    by_attempt = {x["attempt_id"]: x for x in p["recent_evidence"]}
    assert by_attempt[a_wrong["attempt_id"]]["result_status"] == "valid_zero"
    assert by_attempt[a_wrong["attempt_id"]]["counted_in_mastery"] is True
    assert by_attempt[a_wrong["attempt_id"]]["latest_effective"] is True
    assert by_attempt[a_pending["attempt_id"]]["is_correct"] is None
    assert by_attempt[a_pending["attempt_id"]]["counted_in_mastery"] is False
    assert by_attempt[a_pending["attempt_id"]]["latest_effective"] is False

    # 只有待评分（无任何已判分）→ 未评估；不把 pending 当 0 分
    subject2 = _subject("rw_pending_only")
    user2 = "student_" + uuid.uuid4().hex[:8]
    q_only = _short(subject2, kp, 1)[0]
    with _patch_grade(None):
        quiz_service.submit_attempt(user2, q_only["id"], "未判", "rwpo-" + uuid.uuid4().hex, subject2)
    latest2 = mastery_service.compute_latest_evidence_mastery(user2, subject2, kp)
    assert latest2["latest_mastery_level"] is None
    assert latest2["latest_evidence_count"] == 0
    assert latest2["history_attempt_count"] == 0
    fb2 = student_feedback.get_student_feedback_summary(user2, subject2, days=30)
    p2 = _point(fb2, kp)
    assert p2["display_status"] == "unassessed" and p2["mastery_level"] is None
    assert p2["evidence_count"] == 0


# ==================== 3. review 权重与可计入性 ====================

def test_review_attempt_is_eligible_with_half_weight(monkeypatch):
    subject = _subject("rw_review")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    clock = ["2026-12-26T13:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])
    q1, q2 = _single(subject, kp, 2)
    a1 = quiz_service.submit_attempt(user, q1["id"], "A", "rwr-1-" + uuid.uuid4().hex, subject)
    clock[0] = "2026-12-26T13:00:01"
    a2_wrong = quiz_service.submit_attempt(
        user, q2["id"], "B", "rwr-2-" + uuid.uuid4().hex, subject)
    clock[0] = "2026-12-26T13:00:02"
    a2_review = quiz_service.submit_attempt(
        user, q2["id"], "A", "rwr-3-" + uuid.uuid4().hex, subject)
    assert a2_review["attempt_kind"] == "review" and a2_review["is_correct"] is True

    latest = mastery_service.compute_latest_evidence_mastery(user, subject, kp)
    # q1 独立对 + q2 独立错均保留，另加 q2 最新 review 对(0.5)：2.5 / 4.5。
    assert latest["latest_review_correct"] == 1
    assert latest["latest_review_wrong"] == 0
    assert latest["latest_independent_correct"] == 1
    assert latest["latest_independent_wrong"] == 1
    assert latest["latest_evidence_count"] == 2
    assert round(latest["latest_mastery_level"], 4) == round(2.5 / 4.5, 4)
    assert latest["latest_last_evidence_at"] == "2026-12-26T13:00:02"
    # 首次独立错保留为锚点，最新 review 另计；历史也完整保留。
    assert latest["history_attempt_count"] == 3
    assert latest["history_wrong_count"] == 1
    assert latest["history_correct_count"] == 2

    rows = quiz_service.list_attempts(user, subject, limit=50)
    eff_ids = learning_evidence.compute_latest_effective_ids(rows)
    assert a1["attempt_id"] in eff_ids
    assert a2_review["attempt_id"] in eff_ids
    assert a2_wrong["attempt_id"] in eff_ids

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, kp)
    assert round(p["mastery_level"], 4) == round(2.5 / 4.5, 4)
    assert p["evidence_count"] == 2
    assert p["correct_count"] == 1 and p["wrong_count"] == 1
    assert p["display_status"] == "weak"
    # 独立错仍存在，重练答对只体现有界进步，不能冒充跨天巩固。
    assert p["recommended_action"]["type"] == "adaptive_quiz"
    by_attempt = {x["attempt_id"]: x for x in p["recent_evidence"]}
    assert by_attempt[a2_review["attempt_id"]]["attempt_kind"] == "review"
    assert by_attempt[a2_review["attempt_id"]]["counted_in_mastery"] is True
    assert by_attempt[a2_review["attempt_id"]]["latest_effective"] is True
    assert by_attempt[a2_wrong["attempt_id"]]["latest_effective"] is True


# ==================== 4. 教师改判动态反映到 latest 有效证据 ====================

def test_teacher_regrade_updates_latest_effective_and_all_views(monkeypatch):
    ctx = _bind_subject("rw_regrade")
    subject, user, teacher_id, class_id = (
        ctx["subject_id"], ctx["student_id"], ctx["teacher_id"], ctx["class_id"])
    kp = "定积分"
    _write_graph(subject, [{"id": "g_regrade", "label": kp}], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    q1, q2 = _single(subject, kp, 2)
    a1 = quiz_service.submit_attempt(user, q1["id"], "A", "rwg-1-" + uuid.uuid4().hex, subject)
    a2 = quiz_service.submit_attempt(user, q2["id"], "A", "rwg-2-" + uuid.uuid4().hex, subject)
    assert a1["is_correct"] is True and a2["is_correct"] is True

    fb0 = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p0 = _point(fb0, kp)
    assert p0["mastery_level"] == 0.75
    assert p0["evidence_count"] == 2 and p0["wrong_count"] == 0 and p0["correct_count"] == 2

    teacher_grading.regrade_attempt(
        teacher_id, class_id, a2["attempt_id"], False, "教师改判：答案错误")
    kp_id = q1["knowledge_point_id"]
    latest = mastery_service.compute_latest_evidence_mastery(
        user, subject, kp, kp_id=kp_id)
    assert latest["latest_mastery_level"] == 0.5
    assert latest["latest_evidence_count"] == 2
    assert latest["latest_independent_correct"] == 1
    assert latest["latest_independent_wrong"] == 1

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, kp)
    assert p["mastery_level"] == 0.5
    assert p["evidence_count"] == 2
    assert p["correct_count"] == 1 and p["wrong_count"] == 1
    assert p["display_status"] == "weak" and p["stage"] == "weak"
    st = _node(graph_bridge.build_student_graph_overlay(user, subject), "g_regrade")["learning_state"]
    assert st["mastery_level"] == 0.5 and st["display_status"] == "weak"
    assert st["wrong_count"] == 1 and st["correct_count"] == 1
    ev = learning_evidence.get_student_knowledge_point_evidence(user, subject, kp_id)
    assert ev["learning_state"]["mastery_level"] == 0.5
    assert ev["learning_state"]["display_status"] == "weak"
    assert ev["learning_state"]["wrong_count"] == 1
    ev_a2 = next(a for a in ev["attempts"] if a["attempt_id"] == a2["attempt_id"])
    assert ev_a2["teacher_regraded"] is True
    assert ev_a2["original_is_correct"] is True
    assert ev_a2["teacher_is_correct"] is False
    assert ev_a2["teacher_reason"] == "教师改判：答案错误"
    assert ev_a2["grade_status"] == "teacher_regraded"
    assert ev_a2["is_correct"] is False
    assert ev_a2["counted_in_mastery"] is True and ev_a2["latest_effective"] is True
    assert ev["recommended_action"] == p["recommended_action"]


# ==================== 5. 旧行无 kp_id：只允许完整名称精确回退 ====================

def test_legacy_rows_full_name_fallback_with_effective_latest_and_after_reveal(monkeypatch):
    ctx = _bind_subject("rw_legacy")
    subject, user = ctx["subject_id"], ctx["student_id"]
    kp = "定积分"
    _write_graph(subject, [{"id": "g_legacy", "label": kp}], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    clock = ["2026-12-26T08:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])
    q = _single(subject, kp, 1)[0]
    kp_id = q["knowledge_point_id"]
    uid = uuid.uuid4().hex[:8]
    legacy_id = f"att_legacy_ok_{uid}"
    _insert_legacy_attempt(
        attempt_id=legacy_id, user_id=user, subject_id=subject,
        question_id=q["id"], kp_name=kp, is_correct=0,
        created_at="2026-12-26T08:00:00")
    # 旧行但只是子串相似名称 → 不得进入 latest / 历史 / evidence
    _insert_legacy_attempt(
        attempt_id=f"att_legacy_substr_{uid}", user_id=user, subject_id=subject,
        question_id="q_substr_" + uid, kp_name="定积", is_correct=1,
        created_at="2026-12-26T07:59:00")

    # 看过答案后重答正确（新行有 kp_id，但 after_reveal 不可计入）
    clock[0] = "2026-12-26T08:05:00"
    quiz_service.reveal_answer(q["id"], user)
    clock[0] = "2026-12-26T08:10:00"
    a_reveal = quiz_service.submit_attempt(
        user, q["id"], "A", "rwl-" + uuid.uuid4().hex, subject)
    assert a_reveal["attempt_kind"] == "after_reveal" and a_reveal["is_correct"] is True

    latest = mastery_service.compute_latest_evidence_mastery(
        user, subject, kp, kp_id=kp_id)
    # 旧行独立错仍是最新有效证据；after_reveal 不能顶掉它
    assert latest["latest_mastery_level"] == round(1 / 3, 4)
    assert latest["latest_evidence_count"] == 1
    assert latest["latest_independent_wrong"] == 1
    assert latest["latest_independent_correct"] == 0
    assert latest["latest_last_evidence_at"] == "2026-12-26T08:00:00"
    assert latest["history_attempt_count"] == 2
    assert latest["history_wrong_count"] == 1
    assert latest["history_correct_count"] == 1

    rows = quiz_service.list_attempts(user, subject, limit=50)
    # 归属当前 KP 的参与行（与 evidence 的严格过滤一致）：旧行仅 kp_id 为空 + 全名相等
    kp_rows = [r for r in rows
               if (r.get("knowledge_point_id") or "") == kp_id
               or (not (r.get("knowledge_point_id") or "")
                   and (r.get("knowledge_point_name") or "") == kp)]
    eff_ids = learning_evidence.compute_latest_effective_ids(kp_rows)
    assert legacy_id in eff_ids
    assert a_reveal["attempt_id"] not in eff_ids
    assert f"att_legacy_substr_{uid}" not in eff_ids

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, kp)
    assert p["mastery_level"] == round(1 / 3, 4)
    assert p["evidence_count"] == 1 and p["wrong_count"] == 1
    assert p["last_evidence_at"] == "2026-12-26T08:00:00"
    ev = learning_evidence.get_student_knowledge_point_evidence(user, subject, kp_id, limit=10)
    assert ev["attempts_total"] == 2  # 旧行 + after_reveal；子串行被排除
    ev_by_id = {a["attempt_id"]: a for a in ev["attempts"]}
    assert ev_by_id[legacy_id]["latest_effective"] is True
    assert ev_by_id[legacy_id]["counted_in_mastery"] is True
    assert ev_by_id[legacy_id]["knowledge_point_id"] == kp_id  # 旧行回填当前稳定 ID
    assert ev_by_id[a_reveal["attempt_id"]]["latest_effective"] is False
    assert ev_by_id[a_reveal["attempt_id"]]["counted_in_mastery"] is False
    assert ev["learning_state"]["mastery_level"] == round(1 / 3, 4)
    assert ev["learning_state"]["evidence_count"] == 1
    assert ev["learning_state"]["wrong_count"] == 1
    assert ev["learning_state"]["last_evidence_at"] == "2026-12-26T08:00:00"


# ==================== 6. 资格判定单一来源 ====================

def test_eligibility_helper_is_shared_between_mastery_and_evidence():
    helper = mastery_service.is_countable_mastery_attempt
    cases = [
        # (kind, is_correct, grade, expected)
        ("independent", True, "graded", True),
        ("independent", False, "graded", True),
        ("independent", None, None, False),
        ("independent", 0, "graded", True),             # 有效零分可计入
        ("independent", False, "self_evaluated", True), # 自评答错采信
        ("independent", True, "self_evaluated", False), # 自评答对不采信
        ("independent", True, "ai_graded", True),
        ("independent", True, "teacher_regraded", True),
        ("review", True, "graded", True),
        ("review", False, "graded", True),
        ("after_reveal", True, "graded", False),
        ("after_reveal", False, "graded", False),
        ("unknown_kind", True, "graded", False),
        (None, True, "graded", True),                   # 缺省视为 independent
    ]
    for kind, correct, grade, expected in cases:
        got = helper(kind, correct, grade)
        assert got is expected, (kind, correct, grade, got, expected)
        # learning_evidence 的逐条标记必须与 mastery_service 完全一致
        ev_got = learning_evidence.attempt_counts_in_mastery({
            "attempt_kind": kind, "is_correct": correct, "grade_status": grade})
        assert ev_got is expected, (kind, correct, grade, ev_got, expected)

    rows = [
        {"id": "q1-first", "question_id": "q1", "attempt_no": 1,
         "attempt_kind": "independent", "is_correct": 1, "grade_status": "graded", "_rowid": 1},
        {"id": "q2-first", "question_id": "q2", "attempt_no": 1,
         "attempt_kind": "independent", "is_correct": 0, "grade_status": "graded", "_rowid": 2},
        {"id": "q2-reveal", "question_id": "q2", "attempt_no": 2,
         "attempt_kind": "after_reveal", "is_correct": 1, "grade_status": "graded", "_rowid": 3},
        {"id": "q1-self-correct", "question_id": "q1", "attempt_no": 2,
         "attempt_kind": "review", "is_correct": 1, "grade_status": "self_evaluated", "_rowid": 4},
        {"id": "q2-review", "question_id": "q2", "attempt_no": 3,
         "attempt_kind": "review", "is_correct": 1, "grade_status": "graded", "_rowid": 5},
    ]
    assert learning_evidence.compute_latest_effective_ids(rows) == {"q1-first", "q2-first", "q2-review"}
    selected = mastery_service.latest_countable_attempts(rows)
    assert {r["id"] for r in selected} == {"q1-first", "q2-first", "q2-review"}
