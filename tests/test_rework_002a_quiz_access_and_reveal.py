"""Rework Batch 002-A regression & TDD tests:
- P1-03: 题目揭晓权限隔离（check_question_access + reveal/answer/variant/list 一致性）
- P1-04: 跨课程作答与提交权限（quiz/answer & tutor/practice/answer 零副作用拒绝）
- P1-05: 揭晓记录原子落库与 fail-closed（record_event_sync_done / has_revealed / 并发一致性）
- P2-05: 教材出处字段隐私过滤、teacher_only 隐藏与异常 JSON 容错
"""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

import pytest
from fastapi.testclient import TestClient

from api.app import app
from services import (
    auth_service,
    learning_data,
    learning_events,
    learning_evidence,
    learning_service,
    mastery_service,
    quiz_service,
    review_service,
    subject_service,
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


def _setup_course_fixture(client: TestClient):
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t = _register_and_login(client, f"rw2a_t_{sfx}", "张老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    a_id, h_a = _register_and_login(client, f"rw2a_admin_{sfx}", "管理员")
    s1_id, h_s1 = _register_and_login(client, f"rw2a_s1_{sfx}", "一班甲")
    s2_id, h_s2 = _register_and_login(client, f"rw2a_s2_{sfx}", "一班乙")
    s3_id, h_s3 = _register_and_login(client, f"rw2a_s3_{sfx}", "二班丙")
    s_out_id, h_out = _register_and_login(client, f"rw2a_out_{sfx}", "外班丁")

    c1 = client.post("/api/teacher/courses", headers=h_t, json={"title": f"课程A_{sfx}"}).json()["data"]
    c2 = client.post("/api/teacher/courses", headers=h_t, json={"title": f"课程B_{sfx}"}).json()["data"]

    cls1 = client.post(f"/api/teacher/courses/{c1['id']}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
    cls2 = client.post(f"/api/teacher/courses/{c1['id']}/classes", headers=h_t, json={"name": "二班"}).json()["data"]
    cls_b = client.post(f"/api/teacher/courses/{c2['id']}/classes", headers=h_t, json={"name": "B班"}).json()["data"]

    assert client.post("/api/student/courses/join", headers=h_s1, json={"code": cls1["join_code"]}).status_code == 200
    assert client.post("/api/student/courses/join", headers=h_s2, json={"code": cls1["join_code"]}).status_code == 200
    assert client.post("/api/student/courses/join", headers=h_s3, json={"code": cls2["join_code"]}).status_code == 200
    assert client.post("/api/student/courses/join", headers=h_s1, json={"code": cls_b["join_code"]}).status_code == 200

    return {
        "sfx": sfx,
        "admin_username": f"rw2a_admin_{sfx}",
        "t_id": t_id, "h_t": h_t,
        "a_id": a_id, "h_a": h_a,
        "s1_id": s1_id, "h_s1": h_s1,
        "s2_id": s2_id, "h_s2": h_s2,
        "s3_id": s3_id, "h_s3": h_s3,
        "s_out_id": s_out_id, "h_out": h_out,
        "course_a": c1, "subject_a": c1["subject_id"],
        "course_b": c2, "subject_b": c2["subject_id"],
        "cls1": cls1, "cls2": cls2, "cls_b": cls_b,
    }


def _persist_one(subject_id: str, kp_name: str, stem: str, *, textbook_source=None, kp_id=None):
    q = {
        "type": "single_choice",
        "question": stem,
        "options": ["选项1", "选项2", "选项3", "选项4"],
        "answer": "B",
        "explanation": f"解析_{stem}",
    }
    if textbook_source is not None:
        q["textbook_source"] = textbook_source
    return quiz_service.persist_questions(subject_id, kp_name, [q], kp_id=kp_id)[0]


def _attempt_count_for(user_id: str, question_id: str) -> int:
    conn = learning_data._get_db()
    try:
        return conn.execute(
            "SELECT COUNT(*) FROM quiz_attempts WHERE user_id=? AND question_id=?",
            (user_id, question_id),
        ).fetchone()[0]
    finally:
        conn.close()


def _event_count_for(user_id: str, question_id: str, event_type: str | None = None) -> int:
    conn = learning_data._get_db()
    try:
        if event_type:
            rows = conn.execute(
                "SELECT payload_json FROM learning_events WHERE user_id=? AND event_type=?",
                (user_id, event_type),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT payload_json FROM learning_events WHERE user_id=?",
                (user_id,),
            ).fetchall()
        return sum(1 for r in rows if question_id in (r["payload_json"] or ""))
    finally:
        conn.close()


# ==================== P1-03: 题目访问权限隔离 ====================

def test_p103_check_question_access_matrix_and_listings():
    client = TestClient(app)
    fx = _setup_course_fixture(client)
    sid = fx["subject_a"]
    kp_name = "函数连续性"
    kp_id = learning_data.ensure_knowledge_point(sid, kp_name, source="teacher")

    q_unbound = _persist_one(sid, kp_name, f"自由练习题_{fx['sfx']}", kp_id=kp_id)
    q_draft = _persist_one(sid, kp_name, f"草稿作业题_{fx['sfx']}", kp_id=kp_id)
    q_other_cls = _persist_one(sid, kp_name, f"二班作业题_{fx['sfx']}", kp_id=kp_id)
    q_targeted = _persist_one(sid, kp_name, f"定向作业题_{fx['sfx']}", kp_id=kp_id)
    q_multi_valid = _persist_one(sid, kp_name, f"多源有效题_{fx['sfx']}", kp_id=kp_id)
    q_closed = _persist_one(sid, kp_name, f"已截止作业题_{fx['sfx']}", kp_id=kp_id)
    q_deleted = _persist_one(sid, kp_name, f"已删除题_{fx['sfx']}", kp_id=kp_id)

    # 软删除 q_deleted
    conn = learning_data._get_db()
    try:
        conn.execute("UPDATE quiz_questions SET deleted_at=? WHERE id=?", (learning_data._now(), q_deleted["id"]))
        conn.commit()
    finally:
        conn.close()

    # 作业绑定
    td.create_assignment(fx["course_a"]["id"], fx["cls1"]["id"], sid, fx["t_id"],
                         title="草稿", question_ids=[q_draft["id"], q_multi_valid["id"]])
    a_cls2 = td.create_assignment(fx["course_a"]["id"], fx["cls2"]["id"], sid, fx["t_id"],
                                  title="二班作业", question_ids=[q_other_cls["id"]])
    td.mark_assignment_published(a_cls2["id"])

    a_tgt = td.create_assignment(fx["course_a"]["id"], fx["cls1"]["id"], sid, fx["t_id"],
                                 title="定向给乙", question_ids=[q_targeted["id"]],
                                 target_student_ids=[fx["s2_id"]])
    td.mark_assignment_published(a_tgt["id"])

    a_pub = td.create_assignment(fx["course_a"]["id"], fx["cls1"]["id"], sid, fx["t_id"],
                                 title="一班正式作业", question_ids=[q_multi_valid["id"]])
    td.mark_assignment_published(a_pub["id"])

    a_closed = td.create_assignment(fx["course_a"]["id"], fx["cls1"]["id"], sid, fx["t_id"],
                                    title="已截止作业", question_ids=[q_closed["id"]])
    td.mark_assignment_published(a_closed["id"])
    td.close_assignment(a_closed["id"])

    # 直接检查 check_question_access
    assert callable(getattr(quiz_service, "check_question_access", None))

    # 缺失题 -> not_found
    with pytest.raises(quiz_service.QuizServiceError) as ei:
        quiz_service.check_question_access(fx["s1_id"], "q_missing_xyz")
    assert ei.value.error_type == "not_found"

    # subject_id 不匹配 -> forbidden
    with pytest.raises(quiz_service.QuizServiceError) as ei:
        quiz_service.check_question_access(fx["s1_id"], q_unbound["id"], subject_id=fx["subject_b"])
    assert ei.value.error_type == "forbidden"

    # s1（一班）：draft/other_cls/targeted 全部拒绝；unbound/multi_valid/closed 放行
    for denied in (q_draft, q_other_cls, q_targeted):
        r_rev = client.post(f"/api/quiz/reveal/{denied['id']}", headers=fx["h_s1"])
        assert r_rev.status_code == 403, f"不应允许揭晓 {denied['question']}: {r_rev.text}"
        assert "correct_option_id" not in (r_rev.json().get("data") or {})
        assert _event_count_for(fx["s1_id"], denied["id"], "quiz_answer_revealed") == 0

        r_var = client.post("/api/quiz/variant", headers=fx["h_s1"],
                            json={"question_id": denied["id"], "subject_id": sid})
        assert r_var.status_code == 403, f"不应允许生成变式 {denied['question']}: {r_var.text}"

    for allowed in (q_unbound, q_multi_valid, q_closed):
        r_rev = client.post(f"/api/quiz/reveal/{allowed['id']}", headers=fx["h_s1"])
        assert r_rev.status_code == 200, f"应允许揭晓 {allowed['question']}: {r_rev.text}"
        assert r_rev.json()["data"]["correct_option_id"] == "B"

    # s2（定向目标生）可以访问 q_targeted
    assert client.post(f"/api/quiz/reveal/{q_targeted['id']}", headers=fx["h_s2"]).status_code == 200

    # 外班学生全部 403
    assert client.post(f"/api/quiz/reveal/{q_unbound['id']}", headers=fx["h_out"]).status_code == 403

    # 软删除题目：学生 reveal/answer 被拒，历史作答仍可读
    assert client.post(f"/api/quiz/reveal/{q_deleted['id']}", headers=fx["h_s1"]).status_code == 404
    assert client.post(
        "/api/quiz/answer",
        headers=fx["h_s1"],
        json={"question_id": q_deleted["id"], "user_answer": "A", "client_token": f"del-{fx['sfx']}"},
    ).status_code == 404

    # 授课教师与管理员可以访问草稿/二班/定向题；教师 require_not_deleted=False 可读软删除题
    with mock.patch.dict("os.environ", {"ADMIN_USERS": fx["admin_username"]}):
        for qx in (q_draft, q_other_cls, q_targeted):
            assert client.post(f"/api/quiz/reveal/{qx['id']}", headers=fx["h_t"]).status_code == 200
            assert client.post(f"/api/quiz/reveal/{qx['id']}", headers=fx["h_a"]).status_code == 200
        assert quiz_service.check_question_access(
            fx["t_id"], q_deleted["id"], require_not_deleted=False
        )["id"] == q_deleted["id"]

    # 列表过滤一致性：list_questions_for_point & list_practice_questions
    expected_s1 = {q_unbound["id"], q_multi_valid["id"], q_closed["id"]}
    legacy_list = client.get(
        "/api/quiz/questions",
        headers=fx["h_s1"],
        params={"subject_id": sid, "knowledge_point": kp_name, "limit": 50},
    )
    assert legacy_list.status_code == 200, legacy_list.text
    assert {q["id"] for q in legacy_list.json()["data"]["questions"]} == expected_s1

    practice_list = client.get(
        "/api/quiz/questions",
        headers=fx["h_s1"],
        params={"subject_id": sid, "kp_id": kp_id, "practice": 1, "limit": 50},
    )
    assert practice_list.status_code == 200, practice_list.text
    p_data = practice_list.json()["data"]
    assert {q["id"] for q in p_data["questions"]} == expected_s1
    assert p_data["counts"]["total"] == len(expected_s1)

    # 教师能看到全部未软删除题（不含 q_deleted）
    teacher_list = quiz_service.list_questions_for_point(sid, kp_name, fx["t_id"], limit=50)
    assert {q["id"] for q in teacher_list} == {
        q_unbound["id"], q_draft["id"], q_other_cls["id"], q_targeted["id"], q_multi_valid["id"], q_closed["id"],
    }

    # 退班/移除后失去权限
    members = td.list_members(fx["cls1"]["id"], status="active")
    s1_mem = next(m for m in members if m["user_id"] == fx["s1_id"])
    td.set_member_status(s1_mem["id"], "removed", fx["t_id"], reason="test")
    assert client.post(f"/api/quiz/reveal/{q_multi_valid['id']}", headers=fx["h_s1"]).status_code == 403


def test_p103_personal_subject_and_teaching_db_fail_closed():
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    owner_id, h_owner = _register_and_login(client, f"rw2a_po_{sfx}", "拥有者")
    _, h_other = _register_and_login(client, f"rw2a_px_{sfx}", "旁观者")
    psid = f"psub_{sfx}"
    subject_service.create_subject(psid, "个人测试课", owner_user_id=owner_id)
    q_personal = _persist_one(psid, "牛顿定律", f"个人题_{sfx}")

    assert client.post(f"/api/quiz/reveal/{q_personal['id']}", headers=h_owner).status_code == 200
    assert client.post(f"/api/quiz/reveal/{q_personal['id']}", headers=h_other).status_code == 403

    # teaching.db 读取异常时 fail-closed，不放行
    with mock.patch("services.teaching_data._get_db", side_effect=sqlite3.OperationalError("boom")):
        with pytest.raises(quiz_service.QuizServiceError) as ei:
            quiz_service.check_question_access(owner_id, q_personal["id"])
        assert ei.value.error_type == "database_error"


# ==================== P1-04: 跨课程作答与提交权限 ====================

def test_p104_cross_course_and_draft_submit_denied_zero_side_effects():
    client = TestClient(app)
    fx = _setup_course_fixture(client)
    q_a = _persist_one(fx["subject_a"], "矩阵乘法", f"A课程题_{fx['sfx']}")
    q_draft = _persist_one(fx["subject_a"], "矩阵乘法", f"A草稿题_{fx['sfx']}")
    q_other_cls = _persist_one(fx["subject_a"], "矩阵乘法", f"A二班题_{fx['sfx']}")
    td.create_assignment(fx["course_a"]["id"], fx["cls1"]["id"], fx["subject_a"], fx["t_id"],
                         title="草稿", question_ids=[q_draft["id"]])
    a_cls2 = td.create_assignment(fx["course_a"]["id"], fx["cls2"]["id"], fx["subject_a"], fx["t_id"],
                                  title="二班作业", question_ids=[q_other_cls["id"]])
    td.mark_assignment_published(a_cls2["id"])

    task_id = learning_service.create_auto_review_task(
        user_id=fx["s1_id"],
        subject_id=fx["subject_b"],
        knowledge_point_id="kp_fake",
        knowledge_point_name="矩阵乘法",
        planned_date="2099-01-01",
        reason="test",
    )

    # 1) tutor/practice/answer 跨课程提交（s1 同时可读 A 和 B，但 subject_id 传 B 而题属 A）
    r1 = client.post(
        "/api/tutor/practice/answer",
        headers=fx["h_s1"],
        json={
            "subject_id": fx["subject_b"],
            "question_id": q_a["id"],
            "answer": "B",
            "client_token": f"xc-tpa-{fx['sfx']}",
        },
    )
    assert r1.status_code == 403, r1.text

    # 2) quiz/answer 跨课程提交（带错 subject_id）
    r2 = client.post(
        "/api/quiz/answer",
        headers=fx["h_s1"],
        json={
            "subject_id": fx["subject_b"],
            "question_id": q_a["id"],
            "user_answer": "B",
            "source_task_id": task_id,
            "client_token": f"xc-qa-{fx['sfx']}",
        },
    )
    assert r2.status_code == 403, r2.text

    # 3) 外班学生直接提交 quiz/answer（不带 subject_id）
    r3 = client.post(
        "/api/quiz/answer",
        headers=fx["h_out"],
        json={
            "question_id": q_a["id"],
            "user_answer": "B",
            "client_token": f"xc-out-{fx['sfx']}",
        },
    )
    assert r3.status_code == 403, r3.text

    # 4) 草稿题 / 二班题提交（quiz/answer & tutor/practice/answer）均 403
    for qd in (q_draft, q_other_cls):
        assert client.post(
            "/api/quiz/answer",
            headers=fx["h_s1"],
            json={"question_id": qd["id"], "user_answer": "B", "client_token": f"d-qa-{qd['id']}"},
        ).status_code == 403
        assert client.post(
            "/api/tutor/practice/answer",
            headers=fx["h_s1"],
            json={"subject_id": fx["subject_a"], "question_id": qd["id"], "answer": "B",
                  "client_token": f"d-tpa-{qd['id']}"},
        ).status_code == 403

    # 零副作用断言：无 attempt、无 mastery、无 review、无 event、任务未完成
    assert _attempt_count_for(fx["s1_id"], q_a["id"]) == 0
    assert _attempt_count_for(fx["s_out_id"], q_a["id"]) == 0
    assert _attempt_count_for(fx["s1_id"], q_draft["id"]) == 0
    assert _attempt_count_for(fx["s1_id"], q_other_cls["id"]) == 0
    assert _event_count_for(fx["s1_id"], q_a["id"]) == 0
    assert mastery_service.list_mastery(fx["s1_id"], fx["subject_b"]) == []
    assert mastery_service.list_mastery(fx["s1_id"], fx["subject_a"]) == []
    assert review_service.list_review_tasks(fx["s1_id"], fx["subject_a"]) == []
    task_after = learning_service.get_task(task_id)
    assert task_after is not None and not task_after.get("completed")

    # 合法提交依然正常工作，且保持 independent / review 语义
    ok1 = client.post(
        "/api/tutor/practice/answer",
        headers=fx["h_s1"],
        json={"subject_id": fx["subject_a"], "question_id": q_a["id"], "answer": "B",
              "client_token": f"ok1-{fx['sfx']}"},
    )
    assert ok1.status_code == 200, ok1.text
    assert ok1.json()["data"]["attempt"]["attempt_kind"] == "independent"
    ok2 = client.post(
        "/api/quiz/answer",
        headers=fx["h_s1"],
        json={"subject_id": fx["subject_a"], "question_id": q_a["id"], "user_answer": "B",
              "client_token": f"ok2-{fx['sfx']}"},
    )
    assert ok2.status_code == 200, ok2.text
    assert ok2.json()["data"]["attempt_kind"] == "review"


# ==================== P1-05: 揭晓记录写入/读取 fail-closed & 原子 DONE ====================

def test_p105_reveal_atomic_done_idempotency_and_fail_closed():
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    uid, h = _register_and_login(client, f"rw2a_rev_{sfx}", "揭晓测试")
    sid = f"legacy_rev_{sfx}"
    q = _persist_one(sid, "导数定义", f"揭晓题_{sfx}")

    assert callable(getattr(learning_events, "record_event_sync_done", None))

    # 1) 重复揭晓幂等：仅一条 DONE 记录
    r1 = client.post(f"/api/quiz/reveal/{q['id']}", headers=h)
    r2 = client.post(f"/api/quiz/reveal/{q['id']}", headers=h)
    assert r1.status_code == 200 and r2.status_code == 200
    assert r1.json()["data"]["correct_option_id"] == "B"
    assert r2.json()["data"]["correct_option_id"] == "B"
    conn = learning_data._get_db()
    try:
        rows = conn.execute(
            "SELECT status, attempts FROM learning_events WHERE idempotency_key=?",
            (f"reveal:{uid}:{q['id']}",),
        ).fetchall()
        assert len(rows) == 1
        assert rows[0]["status"] == "DONE"
    finally:
        conn.close()

    # 2) 揭晓写入失败 → fail-closed，绝不返回答案或解析，HTTP 500/503
    q2 = _persist_one(sid, "导数定义", f"揭晓失败题_{sfx}")
    with mock.patch("services.learning_events.record_event_sync_done",
                    side_effect=learning_events.LearningEventError("disk full", "database_error")):
        r_fail = client.post(f"/api/quiz/reveal/{q2['id']}", headers=h)
    assert r_fail.status_code in (500, 503), r_fail.text
    assert r_fail.json().get("data") is None
    assert "correct_option_id" not in r_fail.text
    assert f"解析_揭晓失败题_{sfx}" not in r_fail.text

    # 3) PENDING 状态也被 has_revealed 识别为已揭晓
    q3 = _persist_one(sid, "导数定义", f"挂起态揭晓题_{sfx}")
    conn = learning_data._get_db()
    try:
        conn.execute(
            """INSERT INTO learning_events
               (id, event_type, idempotency_key, user_id, subject_id, payload_json,
                status, attempts, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (learning_data._new_id("evt"), "quiz_answer_revealed",
             f"reveal:{uid}:{q3['id']}", uid, sid, json.dumps({"question_id": q3["id"]}),
             "PENDING", 1, learning_data._now(), learning_data._now()),
        )
        conn.commit()
    finally:
        conn.close()
    assert quiz_service.has_revealed(uid, q3["id"]) is True

    # 4) has_revealed 读失败 → 抛 database_error，submit_attempt 不写 independent
    q4 = _persist_one(sid, "导数定义", f"读失败题_{sfx}")
    with mock.patch("services.quiz_service._get_db", side_effect=sqlite3.OperationalError("read err")):
        with pytest.raises(quiz_service.QuizServiceError) as ei:
            quiz_service.has_revealed(uid, q4["id"])
        assert ei.value.error_type == "database_error"

    with mock.patch("services.quiz_service.has_revealed",
                    side_effect=quiz_service.QuizServiceError("read err", "database_error")):
        r_sub = client.post(
            "/api/quiz/answer",
            headers=h,
            json={"question_id": q4["id"], "user_answer": "B", "client_token": f"rf-{sfx}"},
        )
    assert r_sub.status_code in (500, 503), r_sub.text
    assert _attempt_count_for(uid, q4["id"]) == 0

    # 5) list_wrong_questions 在 has_revealed 异常时按行 fail-closed（不崩溃、不泄露答案）
    q5 = _persist_one(sid, "导数定义", f"错题读失败_{sfx}")
    ok_wrong = quiz_service.submit_attempt(uid, q5["id"], "A", client_token=f"w-{sfx}")
    assert ok_wrong["is_correct"] is False
    with mock.patch("services.quiz_service.has_revealed",
                    side_effect=quiz_service.QuizServiceError("read err", "database_error")):
        wrongs = quiz_service.list_wrong_questions(uid, sid, include_answers=True)
    target = next(w for w in wrongs if w["question_id"] == q5["id"])
    assert target["revealed"] is False
    assert target["answers_included"] is False
    assert "correct_option_id" not in target
    assert "explanation" not in target


def test_p105_concurrent_reveal_and_submit_consistency():
    sfx = uuid.uuid4().hex[:8]
    uid = f"conc_u_{sfx}"
    sid = f"legacy_conc_{sfx}"
    for i in range(15):
        q = _persist_one(sid, "极限", f"并发题_{sfx}_{i}")
        barrier = threading.Barrier(2)

        def _do_reveal(qid=q["id"]):
            barrier.wait()
            return quiz_service.reveal_answer(qid, uid)

        def _do_submit(qid=q["id"], idx=i):
            barrier.wait()
            return quiz_service.submit_attempt(uid, qid, "B", client_token=f"c-{sfx}-{idx}")

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_rev = pool.submit(_do_reveal)
            f_sub = pool.submit(_do_submit)
            rev_res = f_rev.result(timeout=10)
            sub_res = f_sub.result(timeout=10)

        assert rev_res["correct_option_id"] == "B"
        # 验证 DB 中绝不会出现：reveal 已先存在而 attempt 仍是 independent（若 reveal rowid < attempt rowid 或 revealed_answer=0 须自洽）
        conn = learning_data._get_db()
        try:
            att = conn.execute(
                "SELECT attempt_kind, revealed_answer FROM quiz_attempts WHERE user_id=? AND question_id=?",
                (uid, q["id"]),
            ).fetchone()
            ev = conn.execute(
                "SELECT status FROM learning_events WHERE idempotency_key=?",
                (f"reveal:{uid}:{q['id']}",),
            ).fetchone()
            assert ev is not None and ev["status"] == "DONE"
            assert att is not None
            if att["attempt_kind"] == "independent":
                assert att["revealed_answer"] == 0
            else:
                assert att["attempt_kind"] == "after_reveal"
                assert att["revealed_answer"] == 1
        finally:
            conn.close()
        assert sub_res["attempt_kind"] in ("independent", "after_reveal")


# ==================== P2-05: textbook_source 脱敏、可见性与异常 JSON ====================

def test_p205_sanitize_textbook_source_and_visibility_and_malformed_json():
    client = TestClient(app)
    fx = _setup_course_fixture(client)
    sid = fx["subject_a"]
    kp_id = learning_data.ensure_knowledge_point(sid, "特征值", source="teacher")

    assert callable(getattr(learning_data, "sanitize_textbook_source", None))

    long_snippet = "甲" * 260
    dirty_tb = {
        "doc_id": "f:讲义.pdf",
        "file_name": "讲义.pdf",
        "page": 0,
        "display_page": 1,
        "printed_page": "第1页",
        "snippet": long_snippet,
        "answer": "SECRET_ANS",
        "explanation": "SECRET_EXP",
        "reference_answer": "SECRET_REF",
        "correct_option_id": "B",
        "reference_steps": ["STEP_SECRET"],
        "extra_nested": {"answer": "NESTED_SECRET"},
    }
    clean = learning_data.sanitize_textbook_source(dirty_tb)
    assert clean == {
        "doc_id": "f:讲义.pdf",
        "file_name": "讲义.pdf",
        "page": 0,
        "display_page": 1,
        "printed_page": "第1页",
        "snippet": "甲" * 200,
    }
    # 坏 JSON / 非 dict
    for bad in ("{bad", "[1,2]", '"str"', "123", [1, 2], "text", None, ""):
        assert learning_data.sanitize_textbook_source(bad) is None

    # persist_questions 入库时剥离嵌套敏感键
    q_dirty = _persist_one(sid, "特征值", f"脏出处题_{fx['sfx']}", textbook_source=dirty_tb, kp_id=kp_id)
    raw_q = quiz_service.get_question_admin(q_dirty["id"])
    stored_tb = json.loads(raw_q["textbook_source_json"])
    assert "answer" not in stored_tb and "explanation" not in stored_tb and "reference_steps" not in stored_tb
    assert len(stored_tb["snippet"]) == 200

    # teacher_only 资料：按文件名与按 m:<material_id> 均对学生隐藏
    secret_mat = td.upsert_material(
        fx["course_a"]["id"], sid, "teacher_draft.pdf", size_bytes=128,
        status="ready", visibility="teacher_only", uploaded_by=fx["t_id"],
    )
    tb_by_name = {
        "doc_id": "f:teacher_draft.pdf",
        "file_name": "teacher_draft.pdf",
        "page": 2,
        "display_page": 3,
        "snippet": "草稿绝密内容",
    }
    tb_by_mid = {
        "doc_id": f"m:{secret_mat['id']}",
        "file_name": "renamed_copy.pdf",
        "page": 1,
        "display_page": 2,
        "snippet": "按material_id引用的草稿内容",
    }
    tb_offline = {
        "doc_id": "f:offline_seed.pdf",
        "file_name": "offline_seed.pdf",
        "page": 2,
        "display_page": 3,
        "snippet": "离线教材摘录",
    }
    q_secret_name = _persist_one(sid, "特征值", f"草稿出处名_{fx['sfx']}", textbook_source=tb_by_name, kp_id=kp_id)
    q_secret_mid = _persist_one(sid, "特征值", f"草稿出处ID_{fx['sfx']}", textbook_source=tb_by_mid, kp_id=kp_id)
    q_offline = _persist_one(sid, "特征值", f"离线出处_{fx['sfx']}", textbook_source=tb_offline, kp_id=kp_id)
    q_malformed = _persist_one(sid, "特征值", f"坏JSON出处_{fx['sfx']}", kp_id=kp_id)

    # 往 DB 写入畸形 JSON，验证 list_wrong_questions & learning_evidence 不崩溃
    conn = learning_data._get_db()
    try:
        conn.execute("UPDATE quiz_questions SET textbook_source_json=? WHERE id=?", ("{bad", q_malformed["id"]))
        conn.commit()
    finally:
        conn.close()

    # 学生分别答错这 4 题
    for idx, qx in enumerate((q_secret_name, q_secret_mid, q_offline, q_malformed)):
        res = quiz_service.submit_attempt(fx["s1_id"], qx["id"], "A", client_token=f"tb-{idx}-{fx['sfx']}")
        assert res["is_correct"] is False

    # 学生错题本
    wrongs = quiz_service.list_wrong_questions(fx["s1_id"], sid)
    by_qid = {w["question_id"]: w for w in wrongs}
    assert by_qid[q_secret_name["id"]]["textbook_source"] is None
    assert by_qid[q_secret_mid["id"]]["textbook_source"] is None
    assert by_qid[q_offline["id"]]["textbook_source"] == tb_offline
    assert by_qid[q_malformed["id"]]["textbook_source"] is None

    # 学生证据详情
    stu_ev = learning_evidence.get_student_knowledge_point_evidence(fx["s1_id"], sid, kp_id)
    stu_att = {a["question_id"]: a for a in stu_ev["attempts"]}
    stu_wq = {w["question_id"]: w for w in stu_ev["wrong_questions"]}
    assert stu_att[q_secret_name["id"]]["textbook_source"] is None
    assert stu_att[q_secret_mid["id"]]["textbook_source"] is None
    assert stu_att[q_offline["id"]]["textbook_source"] == tb_offline
    assert stu_att[q_malformed["id"]]["textbook_source"] is None
    assert stu_wq[q_secret_name["id"]]["textbook_source"] is None
    assert stu_wq[q_secret_mid["id"]]["textbook_source"] is None
    assert stu_wq[q_offline["id"]]["textbook_source"] == tb_offline
    assert stu_wq[q_malformed["id"]]["textbook_source"] is None

    # 教师证据详情：教师本人可见 teacher_only 出处元数据
    tea_ev = learning_evidence.get_teacher_knowledge_point_evidence(fx["t_id"], fx["cls1"]["id"], fx["s1_id"], kp_id)
    tea_att = {a["question_id"]: a for a in tea_ev["attempts"]}
    assert tea_att[q_secret_name["id"]]["textbook_source"] == tb_by_name
    assert tea_att[q_secret_mid["id"]]["textbook_source"] == tb_by_mid
    assert tea_att[q_malformed["id"]]["textbook_source"] is None

    # 题目列表视图（学生看不到 teacher_only 出处，不崩溃）
    s1_qlist = quiz_service.list_questions_for_point(sid, "特征值", fx["s1_id"], limit=50)
    s1_qmap = {q["id"]: q for q in s1_qlist}
    assert s1_qmap[q_secret_name["id"]].get("textbook_source") is None
    assert s1_qmap[q_secret_mid["id"]].get("textbook_source") is None
    assert s1_qmap[q_offline["id"]].get("textbook_source") == tb_offline
    assert s1_qmap[q_malformed["id"]].get("textbook_source") is None
