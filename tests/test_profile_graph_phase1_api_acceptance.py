"""阶段一验收：证据接口权限/答案隔离、教师补测计数与正式成绩隔离、改判后档案图谱同步。"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

from fastapi.testclient import TestClient

from api.app import app
from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import auth_service, knowledge_map


def _write_graph(subject_id: str) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    graph = {
        "subject_id": subject_id,
        "nodes": [
            {"id": "g-sign", "label": "符号规则", "type": "概念", "weight": 4},
            {"id": "g-brackets", "label": "去括号", "type": "概念", "weight": 5},
            {"id": "g-simplify", "label": "整式化简", "type": "概念", "weight": 8},
            {"id": "g-equation", "label": "解一元方程", "type": "方法", "weight": 6},
        ],
        "edges": [
            {"source": "g-brackets", "target": "g-sign", "relation": "前置条件", "weight": 2},
            {"source": "g-brackets", "target": "g-simplify", "relation": "推导", "weight": 3},
            {"source": "g-simplify", "target": "g-equation", "relation": "前置条件", "weight": 2},
        ],
    }
    (gdir / f"{_safe_dir_name(subject_id)}.json").write_text(
        json.dumps(graph, ensure_ascii=False), encoding="utf-8")


def _write_map(subject_id: str) -> None:
    knowledge_map._save_map(subject_id, {
        "map_id": "map_phase1_" + uuid.uuid4().hex[:8],
        "title": "阶段一映射测试路线",
        "nodes": [
            {"node_id": "m-sign", "label": "符号规则", "level": "knowledge", "prerequisites": []},
            {"node_id": "m-brackets", "label": "去括号", "level": "knowledge", "prerequisites": ["m-sign"]},
            {"node_id": "m-simplify", "label": "整式化简", "level": "knowledge", "prerequisites": ["m-brackets"]},
            {"node_id": "m-equation", "label": "解一元方程", "level": "knowledge", "prerequisites": ["m-simplify"]},
        ],
    })


def _login(client: TestClient, username: str, password: str) -> dict:
    r = client.post("/api/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return {"X-User-Token": r.json()["data"]["token"]}


def test_evidence_permissions_pretest_isolation_and_regrade_sync():
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    pw = "Pass12345!"
    t1 = auth_service.register_user(f"acpt_t1_{sfx}", pw, "验收教师")
    t2 = auth_service.register_user(f"acpt_t2_{sfx}", pw, "其他教师")
    s1 = auth_service.register_user(f"acpt_s1_{sfx}", pw, "验收学生甲")
    s2 = auth_service.register_user(f"acpt_s2_{sfx}", pw, "验收学生乙")
    auth_service.grant_role(t1["id"], auth_service.ROLE_TEACHER, reason="phase1-accept")
    auth_service.grant_role(t2["id"], auth_service.ROLE_TEACHER, reason="phase1-accept")
    h_t1 = _login(client, f"acpt_t1_{sfx}", pw)
    h_t2 = _login(client, f"acpt_t2_{sfx}", pw)
    h_s1 = _login(client, f"acpt_s1_{sfx}", pw)
    h_s2 = _login(client, f"acpt_s2_{sfx}", pw)

    course = client.post("/api/teacher/courses", headers=h_t1,
                         json={"title": f"阶段一验收课_{sfx}"}).json()["data"]
    course_id, subject_id = course["id"], course["subject_id"]
    other_course = client.post("/api/teacher/courses", headers=h_t1,
                               json={"title": f"阶段一其他课程_{sfx}"}).json()["data"]
    klass = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t1,
                        json={"name": "验收班"}).json()["data"]
    assert client.post("/api/student/courses/join", headers=h_s1,
                       json={"code": klass["join_code"]}).status_code == 200
    # 学生乙加入同一班，用于验证同一课程下不同学生数据隔离
    assert client.post("/api/student/courses/join", headers=h_s2,
                       json={"code": klass["join_code"]}).status_code == 200

    _write_graph(subject_id)
    _write_map(subject_id)
    q1_body = {
        "knowledge_point": "去括号", "type": "single_choice",
        "question": f"化简 -(2a-3b) 的结果是？[{sfx}]",
        "options": ["A. -2a+3b", "B. -2a-3b", "C. 2a-3b"],
        "answer": "A", "explanation": "括号前是负号，去括号各项变号",
        "full_score": 2,
        "scoring_points": [{"id": "P1", "label": "正确变号", "full_score": 2}],
        "reference_steps": ["判断括号前是负号", "各项同时变号：-2a+3b"],
        "hints": ["先看括号前的符号"],
    }
    q2_body = {
        "knowledge_point": "去括号", "type": "single_choice",
        "question": f"化简 +(3a-4b) 的结果是？[{sfx}]",
        "options": ["A. 3a-4b", "B. 3a+4b", "C. -3a+4b"],
        "answer": "A", "explanation": "括号前是正号，去括号不变号", "full_score": 2,
    }
    q1 = client.post(f"/api/teacher/courses/{course_id}/questions", headers=h_t1, json=q1_body)
    q2 = client.post(f"/api/teacher/courses/{course_id}/questions", headers=h_t1, json=q2_body)
    assert q1.status_code == 200 and q2.status_code == 200, (q1.text, q2.text)
    q1_id, q2_id = q1.json()["data"]["id"], q2.json()["data"]["id"]

    # 甲真实作答：q1 负号错误，q2 正确；带解题步骤留痕
    r1 = client.post("/api/quiz/answer", headers=h_s1, json={
        "question_id": q1_id, "user_answer": "B", "subject_id": subject_id,
        "client_token": f"api-q1-{sfx}", "student_steps": ["-2a-3b"],
    })
    r2 = client.post("/api/quiz/answer", headers=h_s1, json={
        "question_id": q2_id, "user_answer": "A", "subject_id": subject_id,
        "client_token": f"api-q2-{sfx}",
    })
    assert r1.status_code == 200 and r2.status_code == 200, (r1.text, r2.text)
    assert r1.json()["data"]["is_correct"] is False
    assert r2.json()["data"]["is_correct"] is True
    wrong_attempt_id = r1.json()["data"]["attempt_id"]

    # 档案：真实证据、三类不同 ID、弱项状态与建议动作
    fb_resp = client.get("/api/student/feedback", headers=h_s1,
                         params={"subject_id": subject_id, "days": 30})
    assert fb_resp.status_code == 200, fb_resp.text
    fb = fb_resp.json()["data"]
    point = next(p for p in fb["knowledge_points"] if p["knowledge_point"] == "去括号")
    kp_id = point["knowledge_point_id"]
    assert kp_id and point["graph_node_id"] == "g-brackets"
    assert point["map_node_id"] == "m-brackets"
    assert len({kp_id, point["graph_node_id"], point["map_node_id"]}) == 3
    assert point["stage"] == "weak" and point["display_status"] == "weak"
    assert point["evidence_count"] == 2 and point["correct_count"] == 1 and point["wrong_count"] == 1
    assert len(point["recent_evidence"]) == 2
    assert point["recent_evidence"][0]["attempt_id"] == wrong_attempt_id or point["recent_evidence"][1]["attempt_id"] == wrong_attempt_id
    assert "reference_answer" not in json.dumps(point["recent_evidence"], ensure_ascii=False)
    # 另一名学生没有证据，不能串到甲的数据
    s2_fp = client.get("/api/student/feedback", headers=h_s2, params={"subject_id": subject_id}).json()["data"]
    s2_point = next(p for p in s2_fp["knowledge_points"] if p["knowledge_point"] == "去括号")
    assert s2_point["display_status"] == "unassessed" and s2_point["mastery_level"] is None
    assert s2_point["evidence_count"] == 0

    # 学生证据接口：本人、脱敏、精确 KP、无答案/步骤泄漏
    ev_resp = client.get(f"/api/student/knowledge-points/{kp_id}/evidence", headers=h_s1,
                         params={"subject_id": subject_id})
    assert ev_resp.status_code == 200, ev_resp.text
    ev = ev_resp.json()["data"]
    assert ev["learning_state"]["display_status"] == "weak"
    assert ev["mapping"]["graph_node_id"] == "g-brackets"
    assert ev["attempts_total"] == 2 and len(ev["attempts"]) == 2
    assert any(a["attempt_id"] == wrong_attempt_id and a["student_steps"] == ["-2a-3b"] for a in ev["attempts"])
    raw_student = json.dumps(ev, ensure_ascii=False)
    for forbidden in ("correct_option_id", "correct_option_text", "reference_answer", "reference_steps", "explanation", "teacher_id"):
        assert forbidden not in raw_student, f"student evidence leaked {forbidden}"
    assert ev.get("recommended_action") and ev["recommended_action"]["type"] in ("adaptive_quiz", "prereq", "review", "explain", "practice", "plan")
    # 另一学生读同一知识点：只返回自己的空证据，不是甲的
    ev_s2 = client.get(f"/api/student/knowledge-points/{kp_id}/evidence", headers=h_s2,
                       params={"subject_id": subject_id})
    assert ev_s2.status_code == 200 and ev_s2.json()["data"]["attempts_total"] == 0
    assert ev_s2.json()["data"]["learning_state"]["display_status"] == "unassessed"
    # 跨学生/跨学科/不存在知识点拒绝
    outsider = auth_service.register_user(f"acpt_out_{sfx}", pw, "校外学生")
    h_out = _login(client, f"acpt_out_{sfx}", pw)
    assert client.get(f"/api/student/knowledge-points/{kp_id}/evidence", headers=h_out,
                      params={"subject_id": subject_id}).status_code == 403
    assert client.get(f"/api/student/knowledge-points/{kp_id}/evidence", headers=h_s1,
                      params={"subject_id": other_course["subject_id"]}).status_code in (403, 404)
    assert client.get("/api/student/knowledge-points/kp_missing/evidence", headers=h_s1,
                      params={"subject_id": subject_id}).status_code == 404
    assert outsider["id"] and not h_out["X-User-Token"] == h_s1["X-User-Token"]

    # 教师证据：权限 + 完整原始作答/参考步骤
    teacher_ev_url = f"/api/teacher/classes/{klass['id']}/students/{s1['id']}/knowledge-points/{kp_id}/evidence"
    assert client.get(teacher_ev_url, headers=h_s1).status_code == 403
    assert client.get(teacher_ev_url, headers=h_t2).status_code == 403
    # 另一个班外的学生（乙在本班，用 outsider）被拒
    assert client.get(f"/api/teacher/classes/{klass['id']}/students/{outsider['id']}/knowledge-points/{kp_id}/evidence",
                      headers=h_t1).status_code in (403, 404)
    te_resp = client.get(teacher_ev_url, headers=h_t1)
    assert te_resp.status_code == 200, te_resp.text
    te = te_resp.json()["data"]
    assert te["class_id"] == klass["id"] and te["student_id"] == s1["id"]
    assert te["practice_summary"]["count"] == 0
    wrong_ev = next(a for a in te["attempts"] if a["attempt_id"] == wrong_attempt_id)
    assert wrong_ev["reference_steps"] == ["判断括号前是负号", "各项同时变号：-2a+3b"]
    assert wrong_ev["reference_answer"] == "A"

    # 教师图谱：无补测时是已加载的真实 0（total_records=0），不是缺字段
    graph_before = client.get(f"/api/teacher/classes/{klass['id']}/students/{s1['id']}/graph",
                              headers=h_t1).json()["data"]
    assert graph_before["exists"] is True
    node = next(n for n in graph_before["graph"]["nodes"] if n["id"] == "g-brackets")
    ls = node["learning_state"]
    assert ls["display_status"] == "weak" and ls["evidence_count"] == 2
    assert ls["wrong_count"] == 1 and ls["mistake_count"] == 1
    assert ls["knowledge_point_links"][0]["knowledge_point_id"] == kp_id
    assert graph_before["practice_counts_by_kp_id"].get(kp_id, 0) == 0
    assert graph_before["practice_scope"]["total_records"] == 0
    assert graph_before["practice_scope"]["limited"] is False

    # 保存现场补测：传有效 kpId + 错名，由后端规范为真实 KP；关联原始错误作答
    before_attempts = client.get("/api/quiz/attempts", headers=h_s1,
                                 params={"subject_id": subject_id}).json()["data"]
    pt_payload = {
        "student_id": s1["id"], "judge_kind": "mid_wrong",
        "knowledge_point_id": kp_id, "knowledge_point_name": "错误别名应被规范",
        "original_attempt_id": wrong_attempt_id,
        "supports": "现场发现去括号时漏了变号", "follow_up": "课后重练两道负号去括号题",
        "intermediate_expr": "-2a-3b", "final_expr": "-2a-3b",
    }
    pt = client.post(f"/api/teacher/classes/{klass['id']}/live-pretests", headers=h_t1, json=pt_payload)
    assert pt.status_code == 200, pt.text
    rec = pt.json()["data"]
    assert rec["knowledge_point_id"] == kp_id and rec["knowledge_point_name"] == "去括号"
    assert rec["student_id"] == s1["id"] and rec["original_attempt_id"] == wrong_attempt_id

    graph_after = client.get(f"/api/teacher/classes/{klass['id']}/students/{s1['id']}/graph",
                             headers=h_t1).json()["data"]
    assert graph_after["practice_counts_by_kp_id"][kp_id] == 1
    assert graph_after["practice_counts_by_kp"]["去括号"] == 1
    ps = graph_after["practice_summary_by_kp"][kp_id]
    assert ps["count"] == 1 and ps["latest_judge_kind"] == "mid_wrong"
    assert ps["latest_supports"] == "现场发现去括号时漏了变号"
    assert ps["latest_follow_up"] == "课后重练两道负号去括号题"
    assert graph_after["practice_scope"]["total_records"] == 1

    # 补测不改变正式作答/成绩/掌握证据
    after_attempts = client.get("/api/quiz/attempts", headers=h_s1,
                                params={"subject_id": subject_id}).json()["data"]
    assert len(after_attempts) == len(before_attempts) == 2
    fb_after_pt = client.get("/api/student/feedback", headers=h_s1,
                             params={"subject_id": subject_id}).json()["data"]
    p_after = next(p for p in fb_after_pt["knowledge_points"] if p["knowledge_point"] == "去括号")
    assert p_after["evidence_count"] == 2 and p_after["wrong_count"] == 1
    assert p_after["mastery_level"] == point["mastery_level"]
    assert p_after["stage"] == "weak"
    assert len(fb_after_pt["practice_pretest_feedback"]) == 1
    pfb = fb_after_pt["practice_pretest_feedback"][0]
    assert pfb["is_formal_score"] is False and pfb["knowledge_point_name"] == "去括号"
    assert "teacher_id" not in pfb and "created_by" not in pfb
    ev_after = client.get(f"/api/student/knowledge-points/{kp_id}/evidence", headers=h_s1,
                          params={"subject_id": subject_id}).json()["data"]
    assert len(ev_after["practice_feedback"]) == 1
    assert ev_after["learning_state"]["evidence_count"] == 2
    te_after = client.get(teacher_ev_url, headers=h_t1).json()["data"]
    assert te_after["practice_summary"]["count"] == 1
    assert len(te_after["practice_records"]) == 1
    assert te_after["teaching_suggestion"]
    # 乙的图谱与证据不受甲的补测影响
    g_s2 = client.get(f"/api/teacher/classes/{klass['id']}/students/{s2['id']}/graph",
                      headers=h_t1).json()["data"]
    assert g_s2["practice_scope"]["total_records"] == 0
    assert kp_id not in g_s2["practice_summary_by_kp"]

    # 无效补测：跨学科知识点/错误 assignment 必须拒绝且不增加
    other_kp = None
    other_kp_row = client.post(f"/api/teacher/courses/{other_course['id']}/questions",
                               headers=h_t1, json={**q2_body, "question": f"其他学科题 {sfx}"})
    if other_kp_row.status_code == 200:
        other_kp = other_kp_row.json()["data"].get("knowledge_point_id")
        if not other_kp:
            from services import learning_data
            from services.learning_data import list_knowledge_points
            rows = list_knowledge_points(other_course["subject_id"])
            other_kp = rows[0]["id"] if rows else None
    if other_kp:
        bad = client.post(f"/api/teacher/classes/{klass['id']}/live-pretests", headers=h_t1,
                          json={**pt_payload, "knowledge_point_id": other_kp, "knowledge_point_name": None})
        assert bad.status_code in (400, 404), bad.text
        g_after_bad = client.get(f"/api/teacher/classes/{klass['id']}/students/{s1['id']}/graph",
                                 headers=h_t1).json()["data"]
        assert g_after_bad["practice_scope"]["total_records"] == 1
    other_class = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t1,
                              json={"name": "他班"}).json()["data"]
    other_asg = client.post(f"/api/teacher/courses/{course_id}/assignments", headers=h_t1, json={
        "class_id": other_class["id"], "title": "他班作业", "question_ids": [q1_id],
    })
    if other_asg.status_code == 200:
        bad_asg = client.post(f"/api/teacher/classes/{klass['id']}/live-pretests", headers=h_t1,
                              json={**pt_payload, "assignment_id": other_asg.json()["data"]["id"]})
        assert bad_asg.status_code == 400, bad_asg.text

    # 教师改判 q1 为正确：档案与图谱同步从 weak → developing，证据仍 2 条，不伪造长期巩固
    regrade = client.post(f"/api/teacher/classes/{klass['id']}/attempts/{wrong_attempt_id}/regrade",
                          headers=h_t1, json={"is_correct": True, "reason": "核对草稿，符号实际正确"})
    assert regrade.status_code == 200, regrade.text
    fb_rg = client.get("/api/student/feedback", headers=h_s1,
                       params={"subject_id": subject_id}).json()["data"]
    p_rg = next(p for p in fb_rg["knowledge_points"] if p["knowledge_point"] == "去括号")
    g_rg = client.get(f"/api/teacher/classes/{klass['id']}/students/{s1['id']}/graph",
                      headers=h_t1).json()["data"]
    st_rg = next(n for n in g_rg["graph"]["nodes"] if n["id"] == "g-brackets")["learning_state"]
    assert p_rg["evidence_count"] == st_rg["evidence_count"] == 2
    assert p_rg["correct_count"] == st_rg["correct_count"] == 2
    assert p_rg["wrong_count"] == st_rg["wrong_count"] == 0
    assert p_rg["stage"] == st_rg["status"] == "developing"
    assert p_rg["display_status"] == st_rg["display_status"] == "developing"
    assert p_rg["spaced_review"] is False and st_rg["spaced_review"] is False
    assert "间隔复测" in (p_rg.get("status_reason") or "") and "间隔复测" in (st_rg.get("status_reason") or "")
    assert p_rg["mistake_count"] == 0 and st_rg["mistake_count"] == 0
    assert len(fb_rg["teacher_feedback"]) >= 1
    assert fb_rg["teacher_feedback"][0]["teacher_reason"] == "核对草稿，符号实际正确"
    assert fb_rg["teacher_feedback"][0]["knowledge_point"] == "去括号"
    # 改判后补测统计仍保持 1 次，未受正式改判影响
    assert g_rg["practice_summary_by_kp"][kp_id]["count"] == 1
