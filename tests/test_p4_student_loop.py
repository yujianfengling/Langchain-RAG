"""P4-01 Pillar 1 regression & contract tests:
- GET /api/quiz/wrong 补充 subject_id / question_type / deleted / source_channel / source_assignment_id
- GET /api/quiz/questions/{question_id} 单题非揭晓只读获取（零答案泄露、零 quiz_answer_revealed 副作用、脱敏历史）
- 原题重做清除错题（未看解析）vs 查看解析后重做保持 after_reveal 语义且不冲掉错题
- 重做教师作业来源错题不改写正式作业成绩
- 两门课同名知识点隔离、已软删除题目 404、跨学科/草稿/非目标生 403
- GET /api/student/assignments 补充 subject_id / purpose / targeted / source_review_plan_id 且定向隔离
"""

from __future__ import annotations

import uuid

from fastapi.testclient import TestClient

from api.app import app
from services import (
    auth_service,
    mastery_service,
    quiz_service,
    teaching_data as td,
)


def _register_and_login(client: TestClient, username: str, display_name: str = "测试用户") -> tuple[str, dict]:
    reg = client.post(
        "/api/auth/register",
        json={"username": username, "password": "Password123!", "display_name": display_name},
    )
    assert reg.status_code == 200, reg.text
    uid = reg.json()["data"]["id"]
    lg = client.post("/api/auth/login", json={"username": username, "password": "Password123!"})
    assert lg.status_code == 200, lg.text
    return uid, {"X-User-Token": lg.json()["data"]["token"]}


def _persist_mcq(subject_id: str, kp_name: str, stem: str, *, textbook_source=None) -> str:
    q = {
        "question": stem,
        "type": "single_choice",
        "options": ["正确项", "干扰项"],
        "answer": "A",
        "explanation": "标准解析：选 A",
        "knowledge_point": kp_name,
    }
    if textbook_source is not None:
        q["textbook_source"] = textbook_source
    items = quiz_service.persist_questions(subject_id, kp_name, [q])
    assert len(items) == 1
    return items[0]["id"]


def test_p4_single_question_redo_no_premature_reveal_and_same_kp_two_courses():
    mastery_service._get_db().close()
    sfx = uuid.uuid4().hex[:8]
    with TestClient(app) as client:
        t_id, h_t = _register_and_login(client, f"p4s_t_{sfx}", "李老师")
        auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="p4_test")
        s1_id, h_s1 = _register_and_login(client, f"p4s_s1_{sfx}", "学生甲")
        s2_id, h_s2 = _register_and_login(client, f"p4s_s2_{sfx}", "学生乙")

        # 两门不同课程包含同名知识点「合并同类项」
        c_a = client.post("/api/teacher/courses", headers=h_t, json={"title": f"七上数学_{sfx}"}).json()["data"]
        c_b = client.post("/api/teacher/courses", headers=h_t, json={"title": f"强化班数学_{sfx}"}).json()["data"]
        cls_a = client.post(f"/api/teacher/courses/{c_a['id']}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
        cls_b = client.post(f"/api/teacher/courses/{c_b['id']}/classes", headers=h_t, json={"name": "强化班"}).json()["data"]
        assert client.post("/api/student/courses/join", headers=h_s1, json={"code": cls_a["join_code"]}).status_code == 200
        assert client.post("/api/student/courses/join", headers=h_s1, json={"code": cls_b["join_code"]}).status_code == 200
        assert client.post("/api/student/courses/join", headers=h_s2, json={"code": cls_a["join_code"]}).status_code == 200

        sub_a = c_a["subject_id"]
        sub_b = c_b["subject_id"]

        # 挂一份 teacher_only 资料确认单题接口 fail-closed 剥离
        mat_priv = td.upsert_material(c_a["id"], sub_a, f"priv_{sfx}.pdf", visibility="teacher_only", uploaded_by=t_id)
        q_a = _persist_mcq(
            sub_a, "合并同类项", f"课程A题目_{sfx}: 2x + 3x = ?",
            textbook_source={"doc_id": f"m:{mat_priv['id']}", "file_name": f"priv_{sfx}.pdf", "page": 0, "display_page": 1},
        )
        q_b = _persist_mcq(sub_b, "合并同类项", f"课程B题目_{sfx}: 4y - y = ?")

        # 学生甲在两门课都答错一次
        r1 = client.post("/api/tutor/practice/answer", headers=h_s1, json={
            "subject_id": sub_a, "question_id": q_a, "answer": "B", "client_token": f"tok-a1-{sfx}",
        })
        assert r1.status_code == 200 and r1.json()["data"]["attempt"]["is_correct"] is False
        r2 = client.post("/api/tutor/practice/answer", headers=h_s1, json={
            "subject_id": sub_b, "question_id": q_b, "answer": "B", "client_token": f"tok-b1-{sfx}",
        })
        assert r2.status_code == 200 and r2.json()["data"]["attempt"]["is_correct"] is False

        # 1) GET /api/quiz/wrong（全部学科视角）返回精确 subject_id，且不混同
        w_all = client.get("/api/quiz/wrong", headers=h_s1).json()["data"]
        by_qid = {w["question_id"]: w for w in w_all}
        assert by_qid[q_a]["subject_id"] == sub_a
        assert by_qid[q_b]["subject_id"] == sub_b
        assert by_qid[q_a]["deleted"] is False
        assert by_qid[q_a]["answers_included"] is False
        assert "correct_option_id" not in by_qid[q_a]
        assert by_qid[q_a]["textbook_source"] is None  # teacher_only 被剥离

        # 2) GET /api/quiz/questions/{q_a}?subject_id=sub_a 单题获取：绝不泄露答案，绝不登记 revealed
        q_resp = client.get(f"/api/quiz/questions/{q_a}", headers=h_s1, params={"subject_id": sub_a})
        assert q_resp.status_code == 200, q_resp.text
        q_data = q_resp.json()["data"]
        assert q_data["subject_id"] == sub_a
        assert q_data["revealed"] is False
        assert q_data["in_wrong_book"] is True
        assert q_data["attempt_count"] == 1
        assert len(q_data["attempt_history"]) == 1
        assert len(q_data["question"]["options"]) == 2
        assert q_data["question"]["options"][0]["id"] == "A"
        # 严格检查公开题面与历史摘要均无答案字段
        for forbidden_key in ("correct_option_id", "reference_answer", "explanation", "reference_steps"):
            assert forbidden_key not in q_data["question"]
            assert forbidden_key not in q_data["attempt_history"][0]
        assert q_data["question"].get("textbook_source") is None
        assert quiz_service.has_revealed(s1_id, q_a) is False

        # 跨学科访问（拿 sub_b 访问 q_a）→ 403
        cross_resp = client.get(f"/api/quiz/questions/{q_a}", headers=h_s1, params={"subject_id": sub_b})
        assert cross_resp.status_code == 403

        # 跨课程无权学生（s2 不在 c_b）→ 403
        unauth_resp = client.get(f"/api/quiz/questions/{q_b}", headers=h_s2)
        assert unauth_resp.status_code == 403

        # 3) 学生甲未看解析直接原题重做答对 → attempt_kind='review'，移出错题本，历史保留 2 条
        r3 = client.post("/api/tutor/practice/answer", headers=h_s1, json={
            "subject_id": sub_a, "question_id": q_a, "answer": "A", "client_token": f"tok-a2-{sfx}",
        })
        assert r3.status_code == 200
        att3 = r3.json()["data"]["attempt"]
        assert att3["is_correct"] is True
        assert att3["attempt_kind"] == "review"

        q_after = client.get(f"/api/quiz/questions/{q_a}", headers=h_s1, params={"subject_id": sub_a}).json()["data"]
        assert q_after["in_wrong_book"] is False
        assert q_after["attempt_count"] == 2
        assert len(q_after["attempt_history"]) == 2

        w_after_a = client.get("/api/quiz/wrong", headers=h_s1, params={"subject_id": sub_a}).json()["data"]
        assert all(w["question_id"] != q_a for w in w_after_a)

        # 4) 对 q_b 主动「查看解析」（GET /api/quiz/wrong/{q_b}）→ 登记 revealed=True
        exp_resp = client.get(f"/api/quiz/wrong/{q_b}", headers=h_s1)
        assert exp_resp.status_code == 200
        assert exp_resp.json()["data"]["correct_option_id"] == "A"
        assert quiz_service.has_revealed(s1_id, q_b) is True

        # 再通过单题只读接口加载 q_b：明确告知 revealed=True，仍不下发答案
        qb_resp = client.get(f"/api/quiz/questions/{q_b}", headers=h_s1, params={"subject_id": sub_b}).json()["data"]
        assert qb_resp["revealed"] is True
        assert "correct_option_id" not in qb_resp["question"]

        # 看解析后重做答对 → attempt_kind='after_reveal'，不冲掉原错题
        r4 = client.post("/api/tutor/practice/answer", headers=h_s1, json={
            "subject_id": sub_b, "question_id": q_b, "answer": "A", "client_token": f"tok-b2-{sfx}",
        })
        assert r4.status_code == 200
        assert r4.json()["data"]["attempt"]["attempt_kind"] == "after_reveal"
        w_after_b = client.get("/api/quiz/wrong", headers=h_s1, params={"subject_id": sub_b}).json()["data"]
        assert any(w["question_id"] == q_b and w["revealed"] is True for w in w_after_b)


def test_p4_redo_does_not_overwrite_formal_assignment_and_deleted_question_404():
    mastery_service._get_db().close()
    sfx = uuid.uuid4().hex[:8]
    with TestClient(app) as client:
        t_id, h_t = _register_and_login(client, f"p4a_t_{sfx}", "王老师")
        auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="p4_test")
        s1_id, h_s1 = _register_and_login(client, f"p4a_s1_{sfx}", "定向生甲")
        s2_id, h_s2 = _register_and_login(client, f"p4a_s2_{sfx}", "非目标生乙")

        course = client.post("/api/teacher/courses", headers=h_t, json={"title": f"物理_{sfx}"}).json()["data"]
        cls = client.post(f"/api/teacher/courses/{course['id']}/classes", headers=h_t, json={"name": "1班"}).json()["data"]
        assert client.post("/api/student/courses/join", headers=h_s1, json={"code": cls["join_code"]}).status_code == 200
        assert client.post("/api/student/courses/join", headers=h_s2, json={"code": cls["join_code"]}).status_code == 200

        sub_id = course["subject_id"]
        q_asg = _persist_mcq(sub_id, "牛顿定律", f"作业题_{sfx}: F = ma ?")
        q_del = _persist_mcq(sub_id, "牛顿定律", f"待删题_{sfx}: 惯性大小由什么决定？")

        # 创建并发布仅面向 s1 的定向作业
        created = client.post(f"/api/teacher/courses/{course['id']}/assignments", headers=h_t, json={
            "class_id": cls["id"],
            "title": f"定向巩固_{sfx}",
            "question_ids": [q_asg],
            "target_student_ids": [s1_id],
        })
        assert created.status_code == 200, created.text
        asg_id = created.json()["data"]["id"]
        pub = client.post(f"/api/teacher/assignments/{asg_id}/publish", headers=h_t)
        assert pub.status_code == 200, pub.text

        # s1 可见该作业且含 subject_id/targeted/purpose；s2 不可见且无权通过单题接口读取该绑定题
        s1_asgs = client.get("/api/student/assignments", headers=h_s1).json()["data"]["assignments"]
        hit = next((a for a in s1_asgs if a["id"] == asg_id), None)
        assert hit is not None
        assert hit["subject_id"] == sub_id
        assert hit["targeted"] is True
        assert hit["purpose"] == "regular"

        s2_asgs = client.get("/api/student/assignments", headers=h_s2).json()["data"]["assignments"]
        assert all(a["id"] != asg_id for a in s2_asgs)
        assert client.get(f"/api/quiz/questions/{q_asg}", headers=h_s2).status_code == 403

        # s1 在正式作业中答错（携带 source_task_id）
        detail = client.get(f"/api/student/assignments/{asg_id}", headers=h_s1).json()["data"]
        task_id = detail["my_tasks"][0]["id"]
        formal_sub = client.post("/api/quiz/answer", headers=h_s1, json={
            "subject_id": sub_id,
            "question_id": q_asg,
            "user_answer": "B",
            "source_task_id": task_id,
            "client_token": f"formal-wrong-{sfx}",
        })
        assert formal_sub.status_code == 200 and formal_sub.json()["data"]["is_correct"] is False

        # 错题列表标注来自教师作业
        wrongs = client.get("/api/quiz/wrong", headers=h_s1, params={"subject_id": sub_id}).json()["data"]
        w_item = next(w for w in wrongs if w["question_id"] == q_asg)
        assert w_item["source_channel"] == "teacher_assignment"
        assert w_item["source_assignment_id"] == asg_id

        # s1 通过自主原题重做答对（/api/tutor/practice/answer, source_task_id=None）
        redo_sub = client.post("/api/tutor/practice/answer", headers=h_s1, json={
            "subject_id": sub_id, "question_id": q_asg, "answer": "A", "client_token": f"redo-ok-{sfx}",
        })
        assert redo_sub.status_code == 200 and redo_sub.json()["data"]["attempt"]["is_correct"] is True

        # 正式作业成绩绝不被重做改写（仍是 is_correct=False）
        detail_after = client.get(f"/api/student/assignments/{asg_id}", headers=h_s1).json()["data"]
        assert detail_after["results"][q_asg]["is_correct"] is False

        # 软删除题：先答错再软删 → 错题列表标记 deleted=True，单题重做接口返回 404，历史解析仍可读
        assert client.post("/api/tutor/practice/answer", headers=h_s1, json={
            "subject_id": sub_id, "question_id": q_del, "answer": "B", "client_token": f"del-wrong-{sfx}",
        }).status_code == 200
        del_resp = client.delete(f"/api/teacher/questions/{q_del}", headers=h_t)
        assert del_resp.status_code == 200

        wrongs_del = client.get("/api/quiz/wrong", headers=h_s1, params={"subject_id": sub_id}).json()["data"]
        w_del = next(w for w in wrongs_del if w["question_id"] == q_del)
        assert w_del["deleted"] is True

        assert client.get(f"/api/quiz/questions/{q_del}", headers=h_s1, params={"subject_id": sub_id}).status_code == 404
        assert client.get("/api/quiz/questions/nonexistent_qid_xyz", headers=h_s1).status_code == 404
        # 历史解析仍可查看
        assert client.get(f"/api/quiz/wrong/{q_del}", headers=h_s1).status_code == 200
