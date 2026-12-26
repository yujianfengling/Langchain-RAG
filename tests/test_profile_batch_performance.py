"""P1-5 返工回归：6→60→150 个无作答知识点下，档案/图谱/单点证据的连接与 SELECT 常数化。

同时锁定：
- 批量 latest 视图与逐点 compute_latest_evidence_mastery 逐字段一致（单点证据不漂移）；
- 保留全部未评估点（feedback total_points / unassessed_points）；
- 单点证据只算「目标 + 必要先修子集」：新增无作答点后 payload 完全相同；
- 不跨人缓存、教师改判后下一次读取立即刷新。
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from pathlib import Path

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
    student_feedback,
    teacher_grading,
    teaching_data,
    teaching_service,
    user_profiler,
)


@pytest.fixture(scope="module", autouse=True)
def _ensure_test_schemas():
    """全新 EDU_DATA_DIR 单独跑本文件时也先建表。"""
    learning_data._init_db()
    learning_service._init_db()
    conversation_service._init_db()
    auth_service._init_db()
    user_profiler._init_db()
    teaching_data._init_db()
    yield


def _bind_subject(prefix: str, student_count: int = 1) -> dict:
    sfx = uuid.uuid4().hex[:8]
    teacher = auth_service.register_user(f"{prefix}_t_{sfx}", "Pass12345!", "Perf Teacher")["id"]
    auth_service.grant_role(teacher, auth_service.ROLE_TEACHER, reason="p15_test")
    students = [
        auth_service.register_user(f"{prefix}_s{i}_{sfx}", "Pass12345!", f"Perf Student {i}")["id"]
        for i in range(student_count)
    ]
    course = teaching_service.create_course(
        teacher, f"P15 Perf {sfx}", subject_name=f"P15 Perf Subject {sfx}")
    klass = teaching_service.create_class(teacher, course["id"], "Perf Class")
    for sid in students:
        teaching_service.join_class_by_code(sid, klass["join_code"])
    return {
        "teacher_id": teacher, "students": students, "subject": course["subject_id"],
        "course_id": course["id"], "class_id": klass["id"],
    }


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps({"subject_id": subject, "nodes": nodes, "edges": edges or []},
                   ensure_ascii=False), encoding="utf-8")


def _question(subject: str, kp: str) -> dict:
    tag = uuid.uuid4().hex[:8]
    return quiz_service.persist_questions(subject, kp, [{
        "type": "single_choice",
        "question": f"【{tag}】{kp}：正确选项是？",
        "options": ["A. 正确", "B. 错误"],
        "answer": "A",
        "explanation": f"解析 {tag}",
    }], source="quiz")[0]


def _submit(user: str, subject: str, q: dict, answer: str) -> dict:
    return quiz_service.submit_attempt(
        user, q["id"], answer, "p15-" + uuid.uuid4().hex, subject)


def _setup_scenario(prefix: str, student_count: int = 1) -> dict:
    """6 个初始 KP（3 个有证据 + 3 个未评估）+ 固定 6 节点图 + 真实课程/班级。"""
    ctx = _bind_subject(prefix, student_count=student_count)
    subject = ctx["subject"]
    student = ctx["students"][0]
    assessed = ["整式化简", "去括号", "合并同类项"]
    initial_empty = ["整式加减", "幂的运算", "因式分解"]
    initial = assessed + initial_empty
    for name in initial:
        learning_data.ensure_knowledge_point(subject, name, source="p15_test")
    nodes = [{"id": f"g_{i}", "label": name, "type": "概念"}
             for i, name in enumerate(initial)]
    edges = [{"source": "g_0", "target": "g_1", "relation": "前置条件"}]
    _write_graph(subject, nodes, edges)

    kp_ids = {}
    questions = {}
    answers = {"整式化简": "B", "去括号": "B", "合并同类项": "A"}
    for i, name in enumerate(assessed):
        q = _question(subject, name)
        kp_ids[name] = q["knowledge_point_id"]
        questions[name] = q
        _submit(student, subject, q, answers[name])
    return {
        **ctx, "subject": subject, "student": student,
        "target_kp": "整式化简", "target_kp_id": kp_ids["整式化简"],
        "questions": questions,
        "initial_count": len(initial), "assessed_count": len(assessed),
    }


def _instrument(monkeypatch):
    """统计被测调用内的 sqlite3.connect 次数与 SELECT 条数。"""
    orig_connect = sqlite3.connect
    stats = [0, 0]

    def _record(statement: str) -> None:
        if statement.lstrip().upper().startswith("SELECT"):
            stats[1] += 1

    def _counter(*args, **kwargs):
        conn = orig_connect(*args, **kwargs)
        stats[0] += 1
        conn.set_trace_callback(_record)
        return conn

    monkeypatch.setattr(sqlite3, "connect", _counter)
    return stats


def _measure(stats, call):
    call()  # warm
    stats[:] = [0, 0]
    res = call()
    return (stats[0], stats[1]), res


# ==================== 1. 6→60→150 连接/SELECT 常数化 ====================

def test_unassessed_points_do_not_increase_connections_or_selects(monkeypatch):
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    ctx = _setup_scenario("p15_perf")
    subject, user = ctx["subject"], ctx["student"]
    target_id = ctx["target_kp_id"]
    stats = _instrument(monkeypatch)

    measured = {}
    ev6 = None
    overlay6 = None
    for count in (6, 60, 150):
        existing = len(learning_data.list_knowledge_points(subject) or [])
        for k in range(existing, count):
            learning_data.ensure_knowledge_point(subject, f"测试概念{k:03d}", source="p15_test")
        assert len(learning_data.list_knowledge_points(subject) or []) == count

        fb_metric, fb = _measure(
            stats, lambda: student_feedback.get_student_feedback_summary(user, subject))
        gc_metric, gc = _measure(
            stats, lambda: graph_bridge.build_student_graph_overlay(user, subject))
        ev_metric, ev = _measure(
            stats, lambda: learning_evidence.get_student_knowledge_point_evidence(
                user, subject, target_id))
        measured[count] = {"feedback": fb_metric, "graph": gc_metric, "evidence": ev_metric}

        # 全部知识点（含所有新加未评估点）都保留，计数正确
        assert fb["display_summary"]["total_points"] == count
        assert fb["display_summary"]["unassessed_points"] == count - ctx["assessed_count"]
        names = {p["knowledge_point"] for p in fb["knowledge_points"]}
        if count > 6:
            assert f"测试概念{count - 1:03d}" in names
        # 固定 6 节点图 + 未评估子点仍在 overlay
        assert gc["summary"]["total_nodes"] == 6
        assert any(n["id"] == "g_3" and n["learning_state"]["display_status"] == "unassessed"
                   for n in gc["graph"]["nodes"])

        if count == 6:
            ev6, overlay6 = ev, gc
        else:
            # 单点证据不随全课未评估点漂移（payload 完全相同）
            assert ev == ev6, f"count={count} 时单点证据内容发生变化"
            assert overlay6 is not None
            assert gc["summary"] == overlay6["summary"]
            for nid in ("g_0", "g_1", "g_2", "g_3"):
                n_now = next(n for n in gc["graph"]["nodes"] if n["id"] == nid)
                n_old = next(n for n in overlay6["graph"]["nodes"] if n["id"] == nid)
                assert n_now["learning_state"] == n_old["learning_state"]

    # 6 → 60 → 150：新增 144 个无作答点，三个接口的连接/SELECT 必须常数（不随未评估点增长）
    for api in ("feedback", "graph", "evidence"):
        for count in (60, 150):
            assert measured[count][api][0] == measured[6][api][0], (
                api, count, measured[6][api][0], measured[count][api][0])
            assert measured[count][api][1] == measured[6][api][1], (
                api, count, measured[6][api][1], measured[count][api][1])
    # 数量级护栏：远低于未评估点数（150）
    assert measured[150]["feedback"][0] < 40
    assert measured[150]["graph"][0] < 40
    assert measured[150]["evidence"][0] < 40


# ==================== 2. 批量 latest 与逐点完全一致 ====================

def test_batch_latest_view_matches_single_point_and_legacy_fallback(monkeypatch):
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    ctx = _setup_scenario("p15_parity")
    subject, user = ctx["subject"], ctx["student"]
    # 给其中一题加一次 review 重做，覆盖独立/复习与最新选择
    target_id = ctx["target_kp_id"]
    q_target = ctx["questions"]["整式化简"]
    _submit(user, subject, q_target, "A")  # review correct

    row = next(r for r in learning_data.list_knowledge_points(subject) if r["name"] == "整式化简")
    # 旧行无 kp_id：只在完整名称相等时回退；批量与单点必须同口径
    conn = learning_data._get_db()
    try:
        conn.execute(
            """INSERT INTO quiz_attempts
               (id, user_id, subject_id, question_id, knowledge_point_id, knowledge_point_name,
                attempt_no, attempt_kind, is_correct, grade_status, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            ("att_legacy_" + uuid.uuid4().hex, user, subject, q_target["id"], "",
             "整式化简", 1, "independent", 0, "graded", "2026-12-26T08:00:00"))
        conn.commit()
    finally:
        conn.close()

    specs = [{"kp_id": r["id"], "kp_name": r["name"]}
             for r in learning_data.list_knowledge_points(subject)]
    batch = mastery_service.compute_latest_evidence_mastery_batch(user, subject, specs)
    assert len(batch) == len(specs)
    for spec, got in zip(specs, batch):
        single = mastery_service.compute_latest_evidence_mastery(
            user, subject, spec["kp_name"], kp_id=spec["kp_id"])
        assert got == single, spec

    # list_mastery 的 latest_view 也必须是同一批量结果
    points = mastery_service.list_mastery(user, subject)
    assert points
    for p in points:
        single = mastery_service.compute_latest_evidence_mastery(
            user, subject, p["knowledge_point"], kp_id=p["knowledge_point_id"])
        assert p["latest_view"] == single, p["knowledge_point"]


# ==================== 3. 不跨人缓存；教师改判后刷新 ====================

def test_no_cross_user_cache_and_regrade_refreshes_immediately(monkeypatch):
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    ctx = _setup_scenario("p15_cache", student_count=2)
    subject = ctx["subject"]
    teacher, class_id = ctx["teacher_id"], ctx["class_id"]
    user_a, user_b = ctx["students"][0], ctx["students"][1]
    target_id = ctx["target_kp_id"]
    _write_graph(subject, [{"id": "g_target", "label": "整式化简", "type": "概念"}], [])

    # B 对同一 KP 的独立作答正确（与 A 的错证据不同；Graph/evidence 也不能串人）
    q = _question(subject, "整式化简")
    _submit(user_b, subject, q, "A")
    _submit(user_b, subject, q, "A")  # review correct (latest per-question still correct)

    fb_a = student_feedback.get_student_feedback_summary(user_a, subject)
    fb_b = student_feedback.get_student_feedback_summary(user_b, subject)
    pa = next(p for p in fb_a["knowledge_points"] if p["knowledge_point"] == "整式化简")
    pb = next(p for p in fb_b["knowledge_points"] if p["knowledge_point"] == "整式化简")
    assert pa["mastery_level"] == 0.3333 and pa["display_status"] == "weak"
    assert pa["wrong_count"] == 1
    assert pb["mastery_level"] == round(2.5 / 3.5, 4)  # 独立对 + review 对
    assert pb["evidence_count"] == 1 and pb["wrong_count"] == 0
    assert pb["display_status"] == "developing"

    ev_a = learning_evidence.get_student_knowledge_point_evidence(user_a, subject, target_id)
    ev_b = learning_evidence.get_student_knowledge_point_evidence(user_b, subject, target_id)
    assert ev_a["learning_state"]["mastery_level"] == 0.3333
    assert ev_a["learning_state"]["wrong_count"] == 1
    assert ev_b["learning_state"]["mastery_level"] == round(2.5 / 3.5, 4)
    assert ev_b["learning_state"]["wrong_count"] == 0
    over_a = graph_bridge.build_student_graph_overlay(user_a, subject)
    over_b = graph_bridge.build_student_graph_overlay(user_b, subject)
    node_a = next(n for n in over_a["graph"]["nodes"] if n["id"] == "g_target")["learning_state"]
    node_b = next(n for n in over_b["graph"]["nodes"] if n["id"] == "g_target")["learning_state"]
    assert node_a["display_status"] == "weak" and node_b["display_status"] == "developing"

    # 教师把 A 的独立错改判为对 → 下一次读取立即刷新（无跨请求/跨用户缓存）
    a_attempt = next(a for a in quiz_service.list_attempts(user_a, subject)
                     if a["knowledge_point_id"] == target_id)
    teacher_grading.regrade_attempt(
        teacher, class_id, a_attempt["id"], True, "P1-5 改判：答案正确")
    fb_a2 = student_feedback.get_student_feedback_summary(user_a, subject)
    pa2 = next(p for p in fb_a2["knowledge_points"] if p["knowledge_point"] == "整式化简")
    assert pa2["mastery_level"] == round(2.5 / 3.5, 4) or pa2["mastery_level"] == 0.6667
    assert pa2["wrong_count"] == 0 and pa2["correct_count"] == 1
    assert pa2["display_status"] == "developing"
    ev_a2 = learning_evidence.get_student_knowledge_point_evidence(user_a, subject, target_id)
    assert ev_a2["learning_state"]["mastery_level"] == pa2["mastery_level"]
    assert ev_a2["learning_state"]["wrong_count"] == 0
    latest = next(a for a in ev_a2["attempts"] if a["attempt_id"] == a_attempt["id"])
    assert latest["teacher_regraded"] is True and latest["is_correct"] is True
    node_a2 = next(n for n in graph_bridge.build_student_graph_overlay(user_a, subject)["graph"]["nodes"]
                   if n["id"] == "g_target")["learning_state"]
    assert node_a2["display_status"] == "developing"

    # B 不因 A 的改判/缓存受影响
    fb_b2 = student_feedback.get_student_feedback_summary(user_b, subject)
    pb2 = next(p for p in fb_b2["knowledge_points"] if p["knowledge_point"] == "整式化简")
    assert pb2["mastery_level"] == pb["mastery_level"]
    assert pb2["evidence_count"] == pb["evidence_count"] and pb2["wrong_count"] == 0
