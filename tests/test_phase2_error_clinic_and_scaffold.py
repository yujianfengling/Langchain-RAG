"""第二阶段测试：错因诊所 × 阶梯引导 × 看答案隔离 × 证据复习分列一致性。"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

from fastapi.testclient import TestClient

from api.app import app
from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import (
    auth_service,
    graph_bridge,
    learning_data,
    learning_evidence,
    quiz_service,
    student_feedback,
    teaching_data,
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


def test_scaffold_hints_zero_answer_leak_and_preserve_teacher_hints():
    """未录提示的题自动生成苏格拉底引导且绝不泄露答案；已录提示的题原样保留教师提示。"""
    subject_id = f"sub_p2_hints_{uuid.uuid4().hex[:6]}"
    qs = quiz_service.persist_questions(
        subject_id,
        "去括号",
        [
            {
                "type": "single_choice",
                "question": "化简 -(2x - 3y) 的结果是？",
                "options": ["-2x + 3y", "-2x - 3y", "2x - 3y", "2x + 3y"],
                "answer": "A",
                "explanation": "括号前是负号，括号内各项都变号，得到 -2x + 3y。",
            },
            {
                "type": "short_answer",
                "question": "化简 3(a - b) - 2(a + b)",
                "answer": "a - 5b",
                "explanation": "先展开得 3a - 3b - 2a - 2b，再合并得 a - 5b。",
                "full_score": 2,
                "scoring_points": [
                    {"id": "P1", "label": "正确去括号变号", "full_score": 1},
                    {"id": "P2", "label": "合并同类项", "full_score": 1},
                ],
                "hints": ["先处理 -2(a + b) 的负号分配"],
            },
        ],
    )
    assert len(qs) == 2
    q_no_hint, q_with_hint = qs[0], qs[1]

    # 1) 无预设 hints：必须有 scaffold_hints，且不得包含正确答案文本/选项 ID/解析
    assert "hints" not in q_no_hint
    scaffold = q_no_hint.get("scaffold_hints") or []
    assert len(scaffold) == 2
    joined = " ".join(scaffold)
    assert "去括号" in joined
    assert "-2x + 3y" not in joined
    assert "括号内各项都变号" not in joined
    assert "correct_option_id" not in q_no_hint
    assert "reference_answer" not in q_no_hint

    # 2) 有预设教师 hints：保留原 hints，不覆盖成 scaffold_hints
    assert q_with_hint.get("hints") == ["先处理 -2(a + b) 的负号分配"]
    assert "scaffold_hints" not in q_with_hint


def test_reveal_permission_and_practice_used_hint_after_reveal_five_view_breakdown():
    """跨班无权限学生禁止偷看 reveal；本人看解析重做不虚增掌握度；独立/复习/看答案与错因诊所五处一致。"""
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    t_id, t_tok = _register_and_token(client, f"p2_teacher_{sfx}", "林老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    s_in_id, s_in_tok = _register_and_token(client, f"p2_stu_in_{sfx}", "陈同学")
    _, s_out_tok = _register_and_token(client, f"p2_stu_out_{sfx}", "外班同学")

    # 教师建课与班级，陈同学入班，外班同学未入班
    c_res = client.post(
        "/api/teacher/courses",
        headers={"X-User-Token": t_tok},
        json={"title": f"阶段二错因与引导课_{sfx}", "description": "验证权限与分列口径"},
    )
    assert c_res.status_code == 200, c_res.text
    course = c_res.json()["data"]
    course_id = course["id"]
    subject_id = course["subject_id"]

    cls_res = client.post(
        f"/api/teacher/courses/{course_id}/classes",
        headers={"X-User-Token": t_tok},
        json={"name": "实验一班"},
    )
    assert cls_res.status_code == 200
    klass = cls_res.json()["data"]
    class_id = klass["id"]

    join_res = client.post(
        "/api/student/courses/join",
        headers={"X-User-Token": s_in_tok},
        json={"code": klass["join_code"]},
    )
    assert join_res.status_code == 200, join_res.text

    # 写入真实课程知识图谱，保证去括号映射到 gn_p2_bracket
    _write_graph(
        subject_id,
        [
            {"id": "gn_p2_bracket", "label": "去括号", "type": "concept", "weight": 3},
            {"id": "gn_p2_simplify", "label": "整式化简", "type": "skill", "weight": 4},
        ],
        [
            {"source": "gn_p2_simplify", "target": "gn_p2_bracket", "relation": "前置条件"},
        ],
    )

    kp_id = learning_data.ensure_knowledge_point(subject_id, "去括号", source="teacher")
    qs = quiz_service.persist_questions(
        subject_id,
        "去括号",
        [
            {
                "type": "single_choice",
                "question": "去括号：-(a - 2b) 等于？",
                "options": ["-a + 2b", "-a - 2b", "a - 2b", "a + 2b"],
                "answer": "A",
                "explanation": "负号乘进括号，a 变 -a，-2b 变 +2b。",
                "hints": ["留意括号前的负号要分配给每一项"],
            },
            {
                "type": "single_choice",
                "question": "去括号：-2(x - 3) 等于？",
                "options": ["-2x - 6", "-2x + 6", "2x - 6", "-2x + 3"],
                "answer": "B",
                "explanation": "-2 乘以 -3 得 +6。",
            },
            {
                "type": "single_choice",
                "question": "去括号：3 - (y - 1) 等于？",
                "options": ["2 - y", "4 - y", "4 + y", "2 + y"],
                "answer": "B",
                "explanation": "3 - y + 1 = 4 - y。",
            },
        ],
        kp_id=kp_id,
    )
    q1, q2, q3 = qs[0], qs[1], qs[2]

    # 1) 外班无权限学生调用 reveal → 必须 403 拒绝
    out_rev = client.post(
        f"/api/quiz/reveal/{q2['id']}",
        headers={"X-User-Token": s_out_tok},
    )
    assert out_rev.status_code == 403, out_rev.text

    # 2) 陈同学在 q1 开启提示后答错，并归档错因 calculation
    a1 = client.post(
        "/api/tutor/practice/answer",
        headers={"X-User-Token": s_in_tok},
        json={
            "subject_id": subject_id,
            "question_id": q1["id"],
            "answer": "B",
            "client_token": "p2-tok-q1-wrong",
            "used_hint": True,
        },
    )
    assert a1.status_code == 200, a1.text
    att1 = a1.json()["data"]["attempt"]
    assert att1["is_correct"] is False
    assert att1["attempt_kind"] == "independent"

    tag_res = client.post(
        f"/api/quiz/attempts/{att1['attempt_id']}/error-cause",
        headers={"X-User-Token": s_in_tok},
        json={"code": "calculation", "note": "括号内第二项忘记变号"},
    )
    assert tag_res.status_code == 200, tag_res.text

    # 3) 陈同学在 q2 先看解析再提交正确答案 → 必须记 after_reveal，不虚增掌握度（仍为 1/3 = 0.3333）
    rev_res = client.post(
        f"/api/quiz/reveal/{q2['id']}",
        headers={"X-User-Token": s_in_tok},
    )
    assert rev_res.status_code == 200, rev_res.text
    rev_data = rev_res.json()["data"]
    assert rev_data["correct_option_id"] == "B"
    assert rev_data["correct_option_text"] == "-2x + 6"

    a2 = client.post(
        "/api/tutor/practice/answer",
        headers={"X-User-Token": s_in_tok},
        json={
            "subject_id": subject_id,
            "question_id": q2["id"],
            "answer": "B",
            "client_token": "p2-tok-q2-after-reveal",
            "used_hint": True,
        },
    )
    assert a2.status_code == 200, a2.text
    att2 = a2.json()["data"]["attempt"]
    assert att2["attempt_kind"] == "after_reveal"

    ev_mid = learning_evidence.get_student_knowledge_point_evidence(s_in_id, subject_id, kp_id)
    assert ev_mid["learning_state"]["evidence_count"] == 1
    assert ev_mid["learning_state"]["mastery_level"] == 0.3333
    assert ev_mid["attempt_breakdown"]["after_reveal_count"] == 1
    assert ev_mid["attempt_breakdown"]["excluded_count"] == 1

    # 4) 陈同学独立答对同考点巩固题 q3（独立 1 对 1 错 = 50%），再对 q3 做一次有效复测答对（(1+1+0.5)/(2+2+0.5)=0.5556）
    a3 = client.post(
        "/api/tutor/practice/answer",
        headers={"X-User-Token": s_in_tok},
        json={
            "subject_id": subject_id,
            "question_id": q3["id"],
            "answer": "B",
            "client_token": "p2-tok-q3-indep",
        },
    )
    assert a3.status_code == 200
    assert a3.json()["data"]["attempt"]["attempt_kind"] == "independent"

    a4 = client.post(
        "/api/tutor/practice/answer",
        headers={"X-User-Token": s_in_tok},
        json={
            "subject_id": subject_id,
            "question_id": q3["id"],
            "answer": "B",
            "client_token": "p2-tok-q3-review",
        },
    )
    assert a4.status_code == 200
    assert a4.json()["data"]["attempt"]["attempt_kind"] == "review"

    # 5) 核对五处视图一致：学生反馈、学生图谱、学生证据、教师图谱、教师证据
    fb = student_feedback.get_student_feedback_summary(s_in_id, subject_id, days=30)
    fb_kp = next(p for p in fb["knowledge_points"] if p["knowledge_point_id"] == kp_id)
    stu_graph = graph_bridge.build_student_graph_overlay(s_in_id, subject_id)
    stu_node = next(n for n in stu_graph["graph"]["nodes"] if n["id"] == "gn_p2_bracket")
    stu_ev = learning_evidence.get_student_knowledge_point_evidence(s_in_id, subject_id, kp_id)
    tea_ev = learning_evidence.get_teacher_knowledge_point_evidence(t_id, class_id, s_in_id, kp_id)
    tea_graph_res = client.get(
        f"/api/teacher/classes/{class_id}/students/{s_in_id}/graph",
        headers={"X-User-Token": t_tok},
    )
    assert tea_graph_res.status_code == 200
    tea_node = next(
        n for n in tea_graph_res.json()["data"]["graph"]["nodes"]
        if n["id"] == "gn_p2_bracket"
    )

    for view_state in (
        fb_kp,
        stu_node["learning_state"],
        stu_node["learning_state"]["knowledge_point_links"][0],
        stu_ev["learning_state"],
        tea_node["learning_state"],
        tea_node["learning_state"]["knowledge_point_links"][0],
        tea_ev["learning_state"],
    ):
        assert view_state["mastery_level"] == 0.5556
        assert view_state["evidence_count"] == 2
        assert view_state["review_count"] == 1
        assert view_state["review_correct_count"] == 1
        assert view_state["review_wrong_count"] == 0

    for ev_payload in (stu_ev, tea_ev):
        bd = ev_payload["attempt_breakdown"]
        assert bd == {
            "independent_count": 2,
            "independent_correct": 1,
            "independent_wrong": 1,
            "effective_review_count": 1,
            "review_correct": 1,
            "review_wrong": 0,
            "after_reveal_count": 1,
            "excluded_count": 1,
            "pending_count": 0,
            "total_attempts": 4,
        }
        clinic = ev_payload["error_clinic"]
        assert clinic["total_wrong_attempts"] == 1
        assert clinic["tagged_wrong_attempts"] == 1
        assert clinic["untagged_wrong_attempts"] == 0
        assert clinic["top_cause"]["code"] == "calculation"
        assert clinic["top_cause"]["label"] == "计算失误"
        assert "分步书写" in (clinic["top_cause"]["advice"] or "")

    # 验证 used_hint 序列化且学生证据绝不泄露标准答案
    q1_ev_attempt = next(a for a in stu_ev["attempts"] if a["attempt_id"] == att1["attempt_id"])
    assert q1_ev_attempt["used_hint"] is True
    assert "correct_option_id" not in q1_ev_attempt
    assert "reference_answer" not in q1_ev_attempt
    assert teaching_data.get_course(course_id) is not None
