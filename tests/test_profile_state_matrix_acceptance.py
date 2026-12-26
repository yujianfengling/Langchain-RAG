"""阶段一验收：档案与图谱展示状态、时间夹具、未评估与多点聚合的独立黑盒测试。"""

from __future__ import annotations

import json
import sqlite3
import uuid
from datetime import date, timedelta
from pathlib import Path

from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import fsrs_scheduler, graph_bridge, learning_data, learning_handlers, mastery_service, quiz_service, student_feedback

learning_handlers.register_all()


def _subject(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def _seed_graph(subject: str, nodes: list[dict], edges: list[dict]) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    payload = {"subject_id": subject, "nodes": nodes, "edges": edges}
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def _make_questions(subject: str, kp: str, count: int = 3) -> list[dict]:
    tag = uuid.uuid4().hex[:8]
    payload = []
    for n in range(count):
        payload.append({
            "question": f"【{tag}】第 {n + 1} 题：关于「{kp}」的正误判断？",
            "type": "single_choice",
            "options": ["A. 正确", "B. 错误"],
            "answer": "A",
            "explanation": "用于隔离状态测试。",
        })
    return quiz_service.persist_questions(subject, kp, payload, source="quiz")


def _point(feedback: dict, kp: str) -> dict:
    return next(p for p in feedback["knowledge_points"] if p["knowledge_point"] == kp)


def _node(overlay: dict, node_id: str) -> dict:
    return next(n for n in overlay["graph"]["nodes"] if n["id"] == node_id)


def test_cross_day_repeat_is_mastered_in_both_views(
    pytestconfig, monkeypatch
):
    from config.path_config import get_data_dir as gd

    assert str(gd()) == getattr(pytestconfig, "_edu_isolated_dir", None)
    subject = _subject("accept_spaced")
    user = f"student_{uuid.uuid4().hex[:10]}"
    _seed_graph(subject,
                [{"id": "g_n1", "label": "正应力", "type": "概念", "weight": 4}], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    clock = ["2026-12-20T09:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])
    qs = _make_questions(subject, "正应力", 2)
    r1 = quiz_service.submit_attempt(user, qs[0]["id"], "A", "day1-" + uuid.uuid4().hex, subject)
    assert r1["is_correct"] is True
    clock[0] = "2026-12-21T09:00:00"
    r2 = quiz_service.submit_attempt(user, qs[1]["id"], "A", "day2-" + uuid.uuid4().hex, subject)
    assert r2["is_correct"] is True

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    p = _point(fb, "正应力")
    st = _node(overlay, "g_n1")["learning_state"]
    assert p["evidence_count"] == st["evidence_count"] == 2
    assert p["spaced_review"] is True and st["spaced_review"] is True
    assert p["stage"] == "consolidated" and st["status"] == "mastered"
    assert p["display_status"] == st["display_status"] == "mastered"
    assert p["mastery_level"] == st["mastery_level"] == 0.75
    assert p["correct_count"] == st["correct_count"] == 2
    assert p["wrong_count"] == st["wrong_count"] == 0
    assert p["graph_node_id"] == "g_n1"


def test_forgetting_overrides_developing_in_both_views(monkeypatch):
    subject = _subject("accept_forgetting")
    user = f"student_{uuid.uuid4().hex[:10]}"
    _seed_graph(subject,
                [{"id": "g_n2", "label": "去括号", "type": "概念", "weight": 4}], [])
    qs = _make_questions(subject, "去括号", 2)
    for i, q in enumerate(qs):
        quiz_service.submit_attempt(user, q["id"], "A", f"ok-{i}-{uuid.uuid4().hex}", subject)
    kp_id = qs[0]["knowledge_point_id"]
    fake_card = {
        "knowledge_point_id": kp_id,
        "retrievability": 0.6,
        "due": (date.today() + timedelta(days=1)).isoformat(),
        "lapses": 1,
        "reps": 2,
        "stability": 1.0,
    }
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [fake_card])
    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    p = _point(fb, "去括号")
    st = _node(overlay, "g_n2")["learning_state"]
    assert p["stage"] == "forgetting" and st["status"] == "forgetting"
    assert p["display_status"] == st["display_status"] == "forgetting"
    assert p["mastery_level"] is not None and st["mastery_level"] is not None
    assert any(a["knowledge_point"] == "去括号" for a in fb["forgetting_alerts"])


def test_unassessed_points_never_become_zero(monkeypatch):
    subject = _subject("accept_unassessed")
    user = f"student_{uuid.uuid4().hex[:10]}"
    _seed_graph(subject, [
        {"id": "g_u1", "label": "符号规则", "type": "概念", "weight": 3},
        {"id": "g_u2", "label": "去括号", "type": "概念", "weight": 3},
    ], [{"source": "g_u1", "target": "g_u2", "relation": "前置条件", "weight": 2}])
    learning_data.ensure_knowledge_point(subject, "符号规则", source="test")
    learning_data.ensure_knowledge_point(subject, "去括号", source="test")
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    p = _point(fb, "符号规则")
    st = _node(overlay, "g_u1")["learning_state"]
    assert p["stage"] == "pending" and p["mastery_level"] is None
    assert st["status"] == "unassessed" and st["mastery_level"] is None
    assert p["display_status"] == st["display_status"] == "unassessed"
    assert p["evidence_count"] == st["evidence_count"] == 0
    assert p["correct_count"] == st["correct_count"] == 0
    assert p["wrong_count"] == st["wrong_count"] == 0
    assert any(k in (p.get("status_reason") or "") for k in ("暂无", "尚未", "尚无"))
    # 只存在先修关系、没有个人证据：不能把先修节点当作已确认薄弱
    assert st.get("prerequisite_diagnosis") is None or st["prerequisite_diagnosis"].get("root_cause_type") != "prerequisite_gap"
    ds = fb.get("display_summary") or {}
    assert ds.get("total_points", 0) >= 2
    assert ds.get("distribution", {}).get("unassessed", 0) >= 2


def test_priority_and_next_action_are_deterministic_regardless_of_mastery_row_order(monkeypatch):
    """回归：root_causes 曾按 mastery.updated_at 顺序取首项，导致「先补前置」在
    去括号 / 整式化简之间漂移；优先级必须按掌握度最低确定，而不受写入时间影响。
    """
    subject = _subject("accept_order")
    user = f"student_{uuid.uuid4().hex[:10]}"
    _seed_graph(subject, [
        {"id": "g_symbol", "label": "符号规则", "type": "概念", "weight": 2},
        {"id": "g_bracket", "label": "去括号", "type": "概念", "weight": 4},
        {"id": "g_simplify", "label": "整式化简", "type": "概念", "weight": 5},
        {"id": "g_transpose", "label": "移项", "type": "概念", "weight": 2},
        {"id": "g_equation", "label": "解一元方程", "type": "概念", "weight": 4},
    ], [
        {"source": "g_symbol", "target": "g_bracket", "relation": "推导", "weight": 2},
        {"source": "g_bracket", "target": "g_simplify", "relation": "推导", "weight": 3},
        {"source": "g_simplify", "target": "g_equation", "relation": "推导", "weight": 3},
        {"source": "g_transpose", "target": "g_equation", "relation": "推导", "weight": 2},
    ])
    clock = ["2026-12-20T09:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])
    q_bracket = _make_questions(subject, "去括号", 1)[0]
    q_simplify = _make_questions(subject, "整式化简", 2)
    q_eq = _make_questions(subject, "解一元方程", 2)
    # 甲：去括号 1 错；整式化简 2 错；解一元方程跨日 2 对（放入 FSRS 遗忘卡 → 待复习）
    assert quiz_service.submit_attempt(user, q_bracket["id"], "B", "ord-b-" + uuid.uuid4().hex, subject)["is_correct"] is False
    for q in q_simplify:
        assert quiz_service.submit_attempt(user, q["id"], "B", "ord-s-" + uuid.uuid4().hex, subject)["is_correct"] is False
    assert quiz_service.submit_attempt(user, q_eq[0]["id"], "A", "ord-e1-" + uuid.uuid4().hex, subject)["is_correct"] is True
    clock[0] = "2026-12-21T09:00:00"
    assert quiz_service.submit_attempt(user, q_eq[1]["id"], "A", "ord-e2-" + uuid.uuid4().hex, subject)["is_correct"] is True
    eq_kp_id = q_eq[0]["knowledge_point_id"]
    fake_card = {"knowledge_point_id": eq_kp_id, "retrievability": 0.6,
                 "due": (date.today() + timedelta(days=1)).isoformat(), "lapses": 1,
                 "reps": 2, "stability": 1.0}
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [fake_card])
    # 人为把待复习的「解一元方程」行写在最新，放大旧实现的顺序依赖
    db = sqlite3.connect(str(Path(get_data_dir()) / "user_agent.db"))
    try:
        db.execute("UPDATE knowledge_mastery SET updated_at='2026-12-30T00:00:00' WHERE user_id=? AND knowledge_point='解一元方程'", (user,))
        db.execute("UPDATE knowledge_mastery SET updated_at='2026-12-20T00:00:00' WHERE user_id=? AND knowledge_point='整式化简'", (user,))
        db.execute("UPDATE knowledge_mastery SET updated_at='2026-12-20T00:00:01' WHERE user_id=? AND knowledge_point='去括号'", (user,))
        db.commit()
    finally:
        db.close()
    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    assert fb["root_causes"], fb
    assert fb["root_causes"][0]["knowledge_point"] == "整式化简"
    assert fb["root_causes"][0]["mastery_level"] == 0.25
    assert fb["priority_target"]["knowledge_point"] == "整式化简"
    assert fb["next_action"]["kind"] == "prereq"
    assert fb["next_action"]["concept"] == "去括号", fb["next_action"]
    assert fb["next_action"]["map_node_id"] is None  # 本 fixture 无学习路线，不编造路线 ID
    assert fb["next_action"]["focus_graph_node_id"] == "g_simplify"
