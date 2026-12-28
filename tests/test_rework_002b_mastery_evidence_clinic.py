"""Rework Batch 002-B TDD tests: P1-01, P2-02, P2-03, P2-08.

Covers:
- P1-01: unified excluded_count across latest_view, effective_learning_metrics,
         student_feedback, student/teacher graph links & nodes, and student/teacher evidence.
- P2-02: after_reveal / unadopted self_evaluated right must not drop wrong questions
         or claim recovery; same-second rowid ordering must be zero-padded.
- P2-03: _attempt_result exposes used_hint; _sync_node_from_attempt reads attempt_kind
         & used_hint, preserves prev_status when is_correct is None, and never falls back
         to cumulative mastery_level when latest_view has source rows with None level.
- P2-08: error clinic and student_feedback error_causes align on _truthy_correct and
         active wrong attempts (excluding teacher-regraded-correct & pending);
         _load_kp_attempt_rows / evidence endpoints support limit > 10 and offset.
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

from fastapi.testclient import TestClient

from api.app import app
from api.routes import tutor as tutor_routes
from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import (
    auth_service,
    graph_bridge,
    knowledge_map,
    learning_data,
    learning_evidence,
    mastery_service,
    quiz_service,
    student_feedback,
    teacher_grading,
)


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps({"subject_id": subject, "nodes": nodes, "edges": edges or []}, ensure_ascii=False),
        encoding="utf-8",
    )


def _register_and_token(client: TestClient, username: str, display_name: str) -> tuple[str, str]:
    reg = client.post(
        "/api/auth/register",
        json={"username": username, "password": "Password123!", "display_name": display_name},
    )
    assert reg.status_code == 200, reg.text
    uid = reg.json()["data"]["id"]
    login = client.post(
        "/api/auth/login",
        json={"username": username, "password": "Password123!"},
    )
    assert login.status_code == 200, login.text
    return uid, login.json()["data"]["token"]


def _setup_course_class(client: TestClient):
    sfx = uuid.uuid4().hex[:8]
    t_id, t_tok = _register_and_token(client, f"rb_t_{sfx}", "周老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    s_id, s_tok = _register_and_token(client, f"rb_s_{sfx}", "吴同学")
    c_res = client.post(
        "/api/teacher/courses",
        headers={"X-User-Token": t_tok},
        json={"title": f"002B测试课_{sfx}", "description": "rework 002b"},
    )
    assert c_res.status_code == 200, c_res.text
    course = c_res.json()["data"]
    cls_res = client.post(
        f"/api/teacher/courses/{course['id']}/classes",
        headers={"X-User-Token": t_tok},
        json={"name": "一班"},
    )
    assert cls_res.status_code == 200, cls_res.text
    klass = cls_res.json()["data"]
    join_res = client.post(
        "/api/student/courses/join",
        headers={"X-User-Token": s_tok},
        json={"code": klass["join_code"]},
    )
    assert join_res.status_code == 200, join_res.text
    return {
        "sfx": sfx,
        "t_id": t_id,
        "t_tok": t_tok,
        "s_id": s_id,
        "s_tok": s_tok,
        "course_id": course["id"],
        "subject_id": course["subject_id"],
        "class_id": klass["id"],
    }


def _persist_single(subject_id: str, kp_name: str, kp_id: str, stem: str) -> dict:
    return quiz_service.persist_questions(
        subject_id,
        kp_name,
        [{
            "type": "single_choice",
            "question": stem,
            "options": ["正确项", "错误项", "干扰1", "干扰2"],
            "answer": "A",
            "explanation": "解析说明",
        }],
        kp_id=kp_id,
    )[0]


def _persist_short_pending(subject_id: str, kp_name: str, kp_id: str, stem: str) -> dict:
    return quiz_service.persist_questions(
        subject_id,
        kp_name,
        [{
            "type": "short_answer",
            "question": stem,
            "answer": "",
            "explanation": "",
        }],
        kp_id=kp_id,
    )[0]


# ==================== P1-01 ====================

def test_p1_01_effective_metrics_and_latest_view_excluded_count():
    rows = [
        {"id": "a1", "question_id": "q1", "attempt_no": 1, "attempt_kind": "independent",
         "is_correct": 0, "grade_status": "graded", "created_at": "2026-12-20T10:00:00", "_rowid": 1},
        {"id": "a2", "question_id": "q1", "attempt_no": 2, "attempt_kind": "review",
         "is_correct": 1, "grade_status": "graded", "created_at": "2026-12-20T10:01:00", "_rowid": 2},
        {"id": "a3", "question_id": "q2", "attempt_no": 1, "attempt_kind": "after_reveal",
         "is_correct": 1, "grade_status": "graded", "created_at": "2026-12-20T10:02:00", "_rowid": 3},
        {"id": "a4", "question_id": "q3", "attempt_no": 1, "attempt_kind": "independent",
         "is_correct": 1, "grade_status": "self_evaluated", "created_at": "2026-12-20T10:03:00", "_rowid": 4},
        {"id": "a5", "question_id": "q4", "attempt_no": 1, "attempt_kind": "independent",
         "is_correct": 0, "grade_status": "self_evaluated", "created_at": "2026-12-20T10:04:00", "_rowid": 5},
        {"id": "a6", "question_id": "q5", "attempt_no": 1, "attempt_kind": "independent",
         "is_correct": None, "grade_status": "pending_self_eval", "created_at": "2026-12-20T10:05:00", "_rowid": 6},
        {"id": "a7", "question_id": "q6", "attempt_no": 1, "attempt_kind": "independent",
         "is_correct": "", "grade_status": "pending_grade", "created_at": "2026-12-20T10:06:00", "_rowid": 7},
    ]
    lv = mastery_service.build_latest_view_from_rows(rows)
    assert lv["latest_excluded_count"] == 2

    eff_latest = mastery_service.effective_learning_metrics({"latest_view": lv, "excluded_count": 99})
    assert eff_latest["source"] == "latest_view"
    assert eff_latest["excluded_count"] == 2

    eff_legacy_latest = mastery_service.effective_learning_metrics({
        "latest_view": {"latest_mastery_level": 0.5, "source_attempt_count": 1},
        "excluded_count": 7,
    })
    assert eff_legacy_latest["source"] == "latest_view"
    assert eff_legacy_latest["excluded_count"] == 0

    eff_cum = mastery_service.effective_learning_metrics({"mastery_level": 0.6, "evidence_count": 2, "excluded_count": 3})
    assert eff_cum["source"] == "cumulative"
    assert eff_cum["excluded_count"] == 3

    eff_cum_default = mastery_service.effective_learning_metrics({"mastery_level": 0.6, "evidence_count": 2})
    assert eff_cum_default["source"] == "cumulative"
    assert eff_cum_default["excluded_count"] == 0


def test_p1_01_five_views_excluded_count_agree_assessed_and_unassessed_kp():
    client = TestClient(app)
    ctx = _setup_course_class(client)
    subject_id, s_id, t_id, class_id, t_tok = (
        ctx["subject_id"], ctx["s_id"], ctx["t_id"], ctx["class_id"], ctx["t_tok"]
    )
    kp_mixed_id = learning_data.ensure_knowledge_point(subject_id, "整式合并", source="test")
    kp_only_excl_id = learning_data.ensure_knowledge_point(subject_id, "幂的运算", source="test")
    kp_norow_id = learning_data.ensure_knowledge_point(subject_id, "科学记数法", source="test")
    _write_graph(
        subject_id,
        [
            {"id": "gn_mixed", "label": "整式合并"},
            {"id": "gn_only_excl", "label": "幂的运算"},
            {"id": "gn_norow", "label": "科学记数法"},
        ],
    )

    q_ind = _persist_single(subject_id, "整式合并", kp_mixed_id, f"独立题 {ctx['sfx']}")
    q_ar = _persist_single(subject_id, "整式合并", kp_mixed_id, f"解析题 {ctx['sfx']}")
    q_sa = _persist_short_pending(subject_id, "整式合并", kp_mixed_id, f"自评题 {ctx['sfx']}")
    q_pure = _persist_single(subject_id, "幂的运算", kp_only_excl_id, f"纯看解析题 {ctx['sfx']}")
    q_norow = _persist_single(subject_id, "科学记数法", kp_norow_id, f"无行看解析题 {ctx['sfx']}")

    quiz_service.submit_attempt(s_id, q_ind["id"], "B", f"t1-{ctx['sfx']}", subject_id)
    quiz_service.reveal_answer(q_ar["id"], s_id)
    quiz_service.submit_attempt(s_id, q_ar["id"], "A", f"t2-{ctx['sfx']}", subject_id)
    sa_att = quiz_service.submit_attempt(s_id, q_sa["id"], "我的步骤", f"t3-{ctx['sfx']}", subject_id)
    quiz_service.self_evaluate(sa_att["attempt_id"], s_id, True)  # 未采信自评对 -> excluded

    # 纯 unassessed KP（仅 after_reveal，保留正常 knowledge_mastery 行）
    quiz_service.reveal_answer(q_pure["id"], s_id)
    quiz_service.submit_attempt(s_id, q_pure["id"], "A", f"t4-{ctx['sfx']}", subject_id)

    # 纯 unassessed KP（仅 after_reveal，且移除 knowledge_mastery 行验证 Group B 无行补算）
    quiz_service.reveal_answer(q_norow["id"], s_id)
    quiz_service.submit_attempt(s_id, q_norow["id"], "A", f"t5-{ctx['sfx']}", subject_id)
    with mastery_service._get_db() as conn:
        conn.execute(
            "DELETE FROM knowledge_mastery WHERE user_id=? AND subject_id=? AND knowledge_point_id=?",
            (s_id, subject_id, kp_norow_id),
        )
        conn.commit()

    fb = student_feedback.get_student_feedback_summary(s_id, subject_id, days=30)
    fb_mixed = next(p for p in fb["knowledge_points"] if p["knowledge_point_id"] == kp_mixed_id)
    fb_pure = next(p for p in fb["knowledge_points"] if p["knowledge_point_id"] == kp_only_excl_id)
    fb_norow = next(p for p in fb["knowledge_points"] if p["knowledge_point_id"] == kp_norow_id)

    stu_graph = graph_bridge.build_student_graph_overlay(s_id, subject_id)
    stu_mixed = next(n for n in stu_graph["graph"]["nodes"] if n["id"] == "gn_mixed")
    stu_pure = next(n for n in stu_graph["graph"]["nodes"] if n["id"] == "gn_only_excl")

    stu_ev_mixed = learning_evidence.get_student_knowledge_point_evidence(s_id, subject_id, kp_mixed_id)
    stu_ev_pure = learning_evidence.get_student_knowledge_point_evidence(s_id, subject_id, kp_only_excl_id)
    stu_ev_norow = learning_evidence.get_student_knowledge_point_evidence(s_id, subject_id, kp_norow_id)
    tea_ev_mixed = learning_evidence.get_teacher_knowledge_point_evidence(t_id, class_id, s_id, kp_mixed_id)
    tea_ev_pure = learning_evidence.get_teacher_knowledge_point_evidence(t_id, class_id, s_id, kp_only_excl_id)
    tea_ev_norow = learning_evidence.get_teacher_knowledge_point_evidence(t_id, class_id, s_id, kp_norow_id)

    tea_graph_res = client.get(
        f"/api/teacher/classes/{class_id}/students/{s_id}/graph",
        headers={"X-User-Token": t_tok},
    )
    assert tea_graph_res.status_code == 200, tea_graph_res.text
    tea_nodes = {n["id"]: n for n in tea_graph_res.json()["data"]["graph"]["nodes"]}
    tea_mixed = tea_nodes["gn_mixed"]
    tea_pure = tea_nodes["gn_only_excl"]

    # 1) 混合（已评估 + after_reveal + 自评对）：五处视图节点/详情 excluded_count 均为 2
    assert [
        fb_mixed["excluded_count"],
        stu_mixed["learning_state"]["excluded_count"],
        stu_ev_mixed["learning_state"]["excluded_count"],
        tea_mixed["learning_state"]["excluded_count"],
        tea_ev_mixed["learning_state"]["excluded_count"],
    ] == [2, 2, 2, 2, 2]
    assert stu_mixed["learning_state"]["knowledge_point_links"][0]["excluded_count"] == 2
    assert tea_mixed["learning_state"]["knowledge_point_links"][0]["excluded_count"] == 2

    # 2) 纯未评估 KP（仅 after_reveal，有 mastery 行）：五处视图均为 1
    assert fb_pure["display_status"] == "unassessed"
    assert [
        fb_pure["excluded_count"],
        stu_pure["learning_state"]["excluded_count"],
        stu_ev_pure["learning_state"]["excluded_count"],
        tea_pure["learning_state"]["excluded_count"],
        tea_ev_pure["learning_state"]["excluded_count"],
    ] == [1, 1, 1, 1, 1]
    assert stu_pure["learning_state"]["knowledge_point_links"][0]["excluded_count"] == 1
    assert tea_pure["learning_state"]["knowledge_point_links"][0]["excluded_count"] == 1

    # 3) 无 mastery 行但有 after_reveal 的历史点：Group B 负责的 feedback / evidence / snapshot 均为 1
    #    （注：graph_bridge.py:1450 仍只判断 latest_mastery_level is not None，需 Group C 同步补齐）
    norow_snap = learning_evidence.build_learning_snapshot(
        s_id, subject_id, focus_kp_id=kp_norow_id, focus_kp_name="科学记数法"
    )
    norow_state = learning_evidence.build_knowledge_point_state(
        kp_norow_id, "科学记数法", snapshot=norow_snap, subject_id=subject_id
    )["learning_state"]
    assert fb_norow["display_status"] == "unassessed"
    assert [
        fb_norow["excluded_count"],
        norow_state["excluded_count"],
        stu_ev_norow["learning_state"]["excluded_count"],
        tea_ev_norow["learning_state"]["excluded_count"],
    ] == [1, 1, 1, 1]


# ==================== P2-02 ====================

def test_p2_02_after_reveal_and_self_eval_right_keep_wrong_question_and_block_recovery():
    subject_id = f"sub_p202_{uuid.uuid4().hex[:6]}"
    user_id = f"stu_p202_{uuid.uuid4().hex[:6]}"
    kp_id = learning_data.ensure_knowledge_point(subject_id, "移项", source="test")

    q_ar = _persist_single(subject_id, "移项", kp_id, "看解析后答对题")
    q_rev = _persist_single(subject_id, "移项", kp_id, "独立重做答对题")
    q_se = _persist_short_pending(subject_id, "移项", kp_id, "自评错后自评对题")

    # q_ar: 独立错 -> 看解析 -> after_reveal 对 => 仍留在错题本，不算恢复
    quiz_service.submit_attempt(user_id, q_ar["id"], "B", f"ar1-{uuid.uuid4().hex}", subject_id)
    quiz_service.reveal_answer(q_ar["id"], user_id)
    ar_att = quiz_service.submit_attempt(user_id, q_ar["id"], "A", f"ar2-{uuid.uuid4().hex}", subject_id)
    assert ar_att["attempt_kind"] == "after_reveal" and ar_att["is_correct"] is True

    # q_se: 独立自评错（采信）-> 复习自评对（不采信）=> 仍留在错题本，不算恢复
    se1 = quiz_service.submit_attempt(user_id, q_se["id"], "错答", f"se1-{uuid.uuid4().hex}", subject_id)
    quiz_service.self_evaluate(se1["attempt_id"], user_id, False)
    se2 = quiz_service.submit_attempt(user_id, q_se["id"], "声称对", f"se2-{uuid.uuid4().hex}", subject_id)
    quiz_service.self_evaluate(se2["attempt_id"], user_id, True)

    # q_rev: 独立错 -> 未看答案 review 对 => 移出错题本，计入 recovered
    quiz_service.submit_attempt(user_id, q_rev["id"], "B", f"rv1-{uuid.uuid4().hex}", subject_id)
    rv2 = quiz_service.submit_attempt(user_id, q_rev["id"], "A", f"rv2-{uuid.uuid4().hex}", subject_id)
    assert rv2["attempt_kind"] == "review" and rv2["is_correct"] is True

    wrongs = quiz_service.list_wrong_questions(user_id, subject_id)
    wrong_ids = {w["question_id"] for w in wrongs}
    assert q_ar["id"] in wrong_ids
    assert q_se["id"] in wrong_ids
    assert q_rev["id"] not in wrong_ids

    fb = student_feedback.get_student_feedback_summary(user_id, subject_id, days=30)
    assert fb["progress"]["recovered_questions"] == 1
    assert fb["progress"]["recovered_kps"] == ["移项"]


def test_p2_02_same_second_rowid_zero_padded_ordering():
    subject_id = f"sub_p202pad_{uuid.uuid4().hex[:6]}"
    user_id = f"stu_p202pad_{uuid.uuid4().hex[:6]}"
    kp_id = learning_data.ensure_knowledge_point(subject_id, "同类项", source="test")
    q_fix = _persist_single(subject_id, "同类项", kp_id, "同秒最后答对题")
    q_drop = _persist_single(subject_id, "同类项", kp_id, "同秒最后答错题")

    ts = "2026-12-27T10:00:00"
    with learning_data._get_db() as conn:
        learning_data.ensure_columns(conn, "quiz_attempts")
        # 插入 12 条（跨越 rowid 9 -> 10+）验证字典序补零
        for i in range(1, 13):
            is_c = 1 if i == 12 else 0
            conn.execute(
                """INSERT INTO quiz_attempts
                   (id, user_id, subject_id, question_id, knowledge_point_id, knowledge_point_name,
                    attempt_no, attempt_kind, is_correct, grade_status, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (f"pad_fix_{i}_{uuid.uuid4().hex[:4]}", user_id, subject_id, q_fix["id"],
                 kp_id, "同类项", i, "independent" if i == 1 else "review", is_c, "graded", ts),
            )
            is_c2 = 0 if i == 12 else 1
            conn.execute(
                """INSERT INTO quiz_attempts
                   (id, user_id, subject_id, question_id, knowledge_point_id, knowledge_point_name,
                    attempt_no, attempt_kind, is_correct, grade_status, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (f"pad_drop_{i}_{uuid.uuid4().hex[:4]}", user_id, subject_id, q_drop["id"],
                 kp_id, "同类项", i, "independent" if i == 1 else "review", is_c2, "graded", ts),
            )
        conn.commit()

    wrong_ids = {w["question_id"] for w in quiz_service.list_wrong_questions(user_id, subject_id)}
    assert q_fix["id"] not in wrong_ids
    assert q_drop["id"] in wrong_ids


# ==================== P2-03 ====================

def test_p2_03_attempt_result_exposes_used_hint():
    subject_id = f"sub_p203h_{uuid.uuid4().hex[:6]}"
    user_id = f"stu_p203h_{uuid.uuid4().hex[:6]}"
    kp_id = learning_data.ensure_knowledge_point(subject_id, "方程求解", source="test")
    q1 = _persist_single(subject_id, "方程求解", kp_id, "提示题1")
    q2 = _persist_single(subject_id, "方程求解", kp_id, "提示题2")

    r_hint = quiz_service.submit_attempt(
        user_id, q1["id"], "A", f"h1-{uuid.uuid4().hex}", subject_id, used_hint=True
    )
    r_no_hint = quiz_service.submit_attempt(
        user_id, q2["id"], "A", f"h2-{uuid.uuid4().hex}", subject_id, used_hint=False
    )
    assert r_hint["used_hint"] is True
    assert r_no_hint["used_hint"] is False


def test_p2_03_sync_node_from_attempt_after_reveal_hint_pending_and_no_cumulative_fallback(monkeypatch):
    subject_id = f"sub_p203s_{uuid.uuid4().hex[:6]}"
    user_id = f"stu_p203s_{uuid.uuid4().hex[:6]}"
    node_id = "node_eq"
    kp_label = "一元一次方程"

    status_holder = {"status": knowledge_map.STATUS_NEW}
    mastery_holder = {
        "data": {
            "mastery_level": 0.95,
            "latest_view": {"latest_mastery_level": 0.95, "source_attempt_count": 5},
        }
    }
    monkeypatch.setattr(knowledge_map, "get_node", lambda s, n: {"id": n, "label": kp_label})
    monkeypatch.setattr(
        knowledge_map, "list_progress",
        lambda u, s: {node_id: {"status": status_holder["status"]}},
    )
    monkeypatch.setattr(
        knowledge_map, "set_node_status",
        lambda u, s, n, st: status_holder.__setitem__("status", st),
    )
    monkeypatch.setattr(
        mastery_service, "get_mastery",
        lambda u, s, kp: mastery_holder["data"],
    )

    # 1) after_reveal 答对即使 mastery>=0.9 也不能推进为 passed
    status_holder["status"] = knowledge_map.STATUS_NEW
    res_ar = tutor_routes._sync_node_from_attempt(
        user_id, subject_id, node_id,
        {"is_correct": True, "attempt_kind": "after_reveal", "used_hint": False},
    )
    assert res_ar["status"] != knowledge_map.STATUS_PASSED
    assert status_holder["status"] == knowledge_map.STATUS_PRACTICING

    # 2) used_hint=True 答对也不能推进为 passed
    status_holder["status"] = knowledge_map.STATUS_NEW
    res_hint = tutor_routes._sync_node_from_attempt(
        user_id, subject_id, node_id,
        {"is_correct": True, "attempt_kind": "independent", "used_hint": True},
    )
    assert res_hint["status"] != knowledge_map.STATUS_PASSED
    assert status_holder["status"] == knowledge_map.STATUS_PRACTICING

    # 3) pending (is_correct=None)：必须保留 prev_status（passed 不降级，new 不改 practicing）
    status_holder["status"] = knowledge_map.STATUS_PASSED
    res_p1 = tutor_routes._sync_node_from_attempt(
        user_id, subject_id, node_id,
        {"is_correct": None, "attempt_kind": "independent", "used_hint": False},
    )
    assert res_p1["status"] == knowledge_map.STATUS_PASSED
    assert status_holder["status"] == knowledge_map.STATUS_PASSED

    status_holder["status"] = knowledge_map.STATUS_NEW
    res_p2 = tutor_routes._sync_node_from_attempt(
        user_id, subject_id, node_id,
        {"is_correct": None, "attempt_kind": "independent", "used_hint": False},
    )
    assert res_p2["status"] == knowledge_map.STATUS_NEW
    assert status_holder["status"] == knowledge_map.STATUS_NEW

    # 4) latest_view 有源记录但 latest_mastery_level=None 时，绝不回退累计 mastery_level=0.95
    mastery_holder["data"] = {
        "mastery_level": 0.95,
        "latest_view": {"latest_mastery_level": None, "source_attempt_count": 2},
    }
    status_holder["status"] = knowledge_map.STATUS_NEW
    res_none = tutor_routes._sync_node_from_attempt(
        user_id, subject_id, node_id,
        {"is_correct": True, "attempt_kind": "independent", "used_hint": False},
    )
    assert res_none["mastery_level"] is None
    assert res_none["status"] != knowledge_map.STATUS_PASSED
    assert status_holder["status"] == knowledge_map.STATUS_PRACTICING


def test_p2_03_practice_answer_post_diagnosis_no_cumulative_fallback(monkeypatch):
    client = TestClient(app)
    ctx = _setup_course_class(client)
    subject_id, s_id, s_tok = ctx["subject_id"], ctx["s_id"], ctx["s_tok"]
    kp_id = learning_data.ensure_knowledge_point(subject_id, "不等式", source="test")
    q = _persist_single(subject_id, "不等式", kp_id, f"不等式诊断题 {ctx['sfx']}")

    captured = {}

    monkeypatch.setattr(
        mastery_service, "list_mastery",
        lambda u, s: [{
            "knowledge_point": "不等式",
            "mastery_level": 0.92,
            "evidence_count": 9,
            "independent_wrong_count": 4,
            "latest_view": {
                "latest_mastery_level": None,
                "latest_evidence_count": 0,
                "latest_independent_wrong": 0,
                "source_attempt_count": 1,
            },
        }],
    )

    def _fake_diag(kp_label, metrics, **kwargs):
        captured.update(metrics)
        return {"has_graph_links": True, "root_cause_type": "self_gap"}

    monkeypatch.setattr(graph_bridge, "diagnose_prerequisites", _fake_diag)
    res = client.post(
        "/api/tutor/practice/answer",
        headers={"X-User-Token": s_tok},
        json={
            "subject_id": subject_id,
            "question_id": q["id"],
            "answer": "B",
            "client_token": f"pd-{ctx['sfx']}",
        },
    )
    assert res.status_code == 200, res.text
    assert captured["不等式"]["mastery_level"] is None
    assert captured["不等式"]["evidence_count"] == 0
    assert captured["不等式"]["wrong_count"] == 0


# ==================== P2-08 ====================

def test_p2_08_error_clinic_and_student_feedback_truthy_and_regrade_consistency():
    # 纯函数：字符串 "0"/"false" 判错、""/None 判 pending、未知 code 算 untagged
    mixed_rows = [
        {"is_correct": "0", "error_code": "calculation"},
        {"is_correct": "false", "error_code": "unknown_legacy"},
        {"is_correct": "1", "error_code": "misread"},
        {"is_correct": "true", "error_code": "expression"},
        {"is_correct": None, "error_code": "formula_recall"},
        {"is_correct": "", "error_code": "step_omission"},
    ]
    clinic = learning_evidence.summarize_kp_error_clinic(mixed_rows)
    assert clinic["total_wrong_attempts"] == 2
    assert clinic["tagged_wrong_attempts"] == 1
    assert clinic["untagged_wrong_attempts"] == 1
    assert clinic["top_cause"]["code"] == "calculation"

    bd = learning_evidence.summarize_kp_attempt_breakdown(mixed_rows, {})
    assert bd["pending_count"] == 2
    assert bd["excluded_count"] == 0

    # 真实流程：教师改判答对后，旧 error_code 不再计入 error_clinic 与 student_feedback.error_causes
    client = TestClient(app)
    ctx = _setup_course_class(client)
    subject_id, s_id, t_id, class_id = ctx["subject_id"], ctx["s_id"], ctx["t_id"], ctx["class_id"]
    kp_id = learning_data.ensure_knowledge_point(subject_id, "因式分解", source="test")
    q_stay_wrong = _persist_single(subject_id, "因式分解", kp_id, f"保持错题 {ctx['sfx']}")
    q_regraded = _persist_single(subject_id, "因式分解", kp_id, f"改判对题 {ctx['sfx']}")

    a1 = quiz_service.submit_attempt(s_id, q_stay_wrong["id"], "B", f"e1-{ctx['sfx']}", subject_id)
    a2 = quiz_service.submit_attempt(s_id, q_regraded["id"], "B", f"e2-{ctx['sfx']}", subject_id)
    quiz_service.report_error_cause(a1["attempt_id"], s_id, "misread", "漏看负号")
    quiz_service.report_error_cause(a2["attempt_id"], s_id, "calculation", "原判错后改判对")

    teacher_grading.regrade_attempt(t_id, class_id, a2["attempt_id"], True, "复核正确")

    ev = learning_evidence.get_student_knowledge_point_evidence(s_id, subject_id, kp_id)
    fb = student_feedback.get_student_feedback_summary(s_id, subject_id, days=30)
    assert ev["error_clinic"]["total_wrong_attempts"] == 1
    assert ev["error_clinic"]["tagged_wrong_attempts"] == 1
    assert [c["code"] for c in ev["error_clinic"]["causes"]] == ["misread"]
    assert fb["error_cause_total"] == 1
    assert [c["code"] for c in fb["error_causes"]] == ["misread"]

    directive = student_feedback.build_profile_generation_directive(s_id, subject_id, "因式分解", mode="quiz")
    assert directive["adaptation"]["targeted_error_causes"] == ["审题偏差"]


def test_p2_08_load_kp_attempt_rows_supports_limit_and_offset():
    subject_id = f"sub_p208pg_{uuid.uuid4().hex[:6]}"
    user_id = f"stu_p208pg_{uuid.uuid4().hex[:6]}"
    kp_id = learning_data.ensure_knowledge_point(subject_id, "函数单调性", source="test")

    for i in range(15):
        q = _persist_single(subject_id, "函数单调性", kp_id, f"分页题 {i}")
        quiz_service.submit_attempt(
            user_id, q["id"], "B" if i < 12 else "A", f"pg-{i}-{uuid.uuid4().hex}", subject_id
        )

    rows_20 = learning_evidence._load_kp_attempt_rows(user_id, subject_id, kp_id, "函数单调性", limit=20)
    assert len(rows_20) == 15

    rows_slice = learning_evidence._load_kp_attempt_rows(
        user_id, subject_id, kp_id, "函数单调性", limit=5, offset=10
    )
    assert len(rows_slice) == 5
    assert [r["id"] for r in rows_slice] == [r["id"] for r in rows_20[10:15]]

    ev_all = learning_evidence.get_student_knowledge_point_evidence(user_id, subject_id, kp_id, limit=15)
    assert ev_all["attempts_total"] == 15
    assert len(ev_all["attempts"]) == 15
    assert ev_all["error_clinic"]["total_wrong_attempts"] == 12

    ev_page = learning_evidence.get_student_knowledge_point_evidence(
        user_id, subject_id, kp_id, limit=5, offset=10
    )
    assert ev_page["attempts_total"] == 15
    assert len(ev_page["attempts"]) == 5
    assert [a["attempt_id"] for a in ev_page["attempts"]] == [
        a["attempt_id"] for a in ev_all["attempts"][10:15]
    ]
    assert ev_page["error_clinic"]["total_wrong_attempts"] == 12
