"""Rework Batch 002-A (P1-06 & P2-06): 定向补弱个人档案隔离、题级/趋势/对比作用域与未来截止任务完成率口径。"""

from __future__ import annotations

from datetime import date, timedelta
import uuid

from fastapi.testclient import TestClient

from api.app import app
from services import auth_service, class_analytics, learning_service


def _register_and_login(client: TestClient, username: str, display_name: str) -> tuple[str, dict]:
    reg = client.post(
        "/api/auth/register",
        json={"username": username, "password": "Pass12345!", "display_name": display_name},
    )
    assert reg.status_code == 200, reg.text
    uid = reg.json()["data"]["id"]
    lg = client.post("/api/auth/login", json={"username": username, "password": "Pass12345!"})
    assert lg.status_code == 200, lg.text
    return uid, {"X-User-Token": lg.json()["data"]["token"]}


def _setup_course_and_3_students(client: TestClient, prefix: str):
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t = _register_and_login(client, f"{prefix}_t_{sfx}", "张老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    s_a, h_a = _register_and_login(client, f"{prefix}_a_{sfx}", "薄弱甲")
    s_b, h_b = _register_and_login(client, f"{prefix}_b_{sfx}", "掌握乙")
    s_c, h_c = _register_and_login(client, f"{prefix}_c_{sfx}", "未作答丙")

    course = client.post("/api/teacher/courses", headers=h_t, json={"title": f"批改复核课_{sfx}"}).json()["data"]
    course_id, subject_id = course["id"], course["subject_id"]
    cls = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
    class_id = cls["id"]
    for h in (h_a, h_b, h_c):
        assert client.post("/api/student/courses/join", headers=h, json={"code": cls["join_code"]}).status_code == 200

    q = client.post(
        f"/api/teacher/courses/{course_id}/questions",
        headers=h_t,
        json={
            "knowledge_point": "去括号法则",
            "type": "single_choice",
            "question": "-(x - 2) 等于？",
            "options": ["-x + 2", "-x - 2", "x - 2", "x + 2"],
            "answer": "A",
            "full_score": 2,
        },
    ).json()["data"]
    return {
        "sfx": sfx,
        "t_id": t_id,
        "h_t": h_t,
        "students": [(s_a, h_a), (s_b, h_b), (s_c, h_c)],
        "s_a": s_a,
        "h_a": h_a,
        "s_b": s_b,
        "h_b": h_b,
        "s_c": s_c,
        "h_c": h_c,
        "course_id": course_id,
        "subject_id": subject_id,
        "class_id": class_id,
        "q": q,
    }


def test_p1_06_student_profile_detail_excludes_non_target_targeted_assignments_and_scopes_class_rate():
    """P1-06: 非目标学生的个人档案 history 绝不出现定向补弱作业，也不计入缺交；目标生的 class_rate 按定向成员计算。"""
    client = TestClient(app)
    env = _setup_course_and_3_students(client, "p106")
    course_id, class_id, q = env["course_id"], env["class_id"], env["q"]
    t_id, h_t = env["t_id"], env["h_t"]
    s_a, h_a, s_b, h_b, s_c = env["s_a"], env["h_a"], env["s_b"], env["h_b"], env["s_c"]

    # 全班首次测验：甲错、乙对、丙未答
    asg_full = client.post(
        f"/api/teacher/courses/{course_id}/assignments",
        headers=h_t,
        json={"class_id": class_id, "title": "全班随堂测", "question_ids": [q["id"]]},
    ).json()["data"]
    assert client.post(f"/api/teacher/assignments/{asg_full['id']}/publish", headers=h_t).status_code == 200

    ta = client.get(f"/api/student/assignments/{asg_full['id']}", headers=h_a).json()["data"]["my_tasks"][0]["id"]
    tb = client.get(f"/api/student/assignments/{asg_full['id']}", headers=h_b).json()["data"]["my_tasks"][0]["id"]
    client.post(
        "/api/quiz/answer",
        headers=h_a,
        json={"question_id": q["id"], "user_answer": "B", "source_task_id": ta, "client_token": f"p106-a-{env['sfx']}"},
    )
    client.post(
        "/api/quiz/answer",
        headers=h_b,
        json={"question_id": q["id"], "user_answer": "A", "source_task_id": tb, "client_token": f"p106-b-{env['sfx']}"},
    )

    # 发布仅定向给薄弱甲（s_a）的补弱作业
    asg_rem = client.post(
        f"/api/teacher/courses/{course_id}/assignments",
        headers=h_t,
        json={
            "class_id": class_id,
            "title": "甲专属补弱",
            "purpose": "remedial",
            "question_ids": [q["id"]],
            "target_student_ids": [s_a],
        },
    ).json()["data"]
    assert client.post(f"/api/teacher/assignments/{asg_rem['id']}/publish", headers=h_t).status_code == 200

    # 甲完成补弱答对（满分 2/2）
    rem_task_a = client.get(f"/api/student/assignments/{asg_rem['id']}", headers=h_a).json()["data"]["my_tasks"][0]["id"]
    client.post(
        "/api/quiz/answer",
        headers=h_a,
        json={"question_id": q["id"], "user_answer": "A", "source_task_id": rem_task_a, "client_token": f"p106-ra-{env['sfx']}"},
    )

    # 非目标生乙、丙的个人档案 history 绝不能包含 asg_rem，也不得产生假缺交
    for non_target_id in (s_b, s_c):
        prof = class_analytics.student_profile_detail(t_id, class_id, non_target_id)
        hist_ids = {h["assignment_id"] for h in prof["history"]}
        assert asg_full["id"] in hist_ids
        assert asg_rem["id"] not in hist_ids, f"非目标生 {non_target_id} 不应看到定向作业 {asg_rem['id']}"

    # 目标生甲的档案 history 包含 asg_rem，且 class_rate 基于定向范围 [s_a] 计算为 1.0
    prof_a = class_analytics.student_profile_detail(t_id, class_id, s_a)
    rem_hist = next((h for h in prof_a["history"] if h["assignment_id"] == asg_rem["id"]), None)
    assert rem_hist is not None
    assert rem_hist["student_rate"] == 1.0
    assert rem_hist["unanswered_count"] == 0
    assert rem_hist["class_rate"] == 1.0


def test_p2_06_question_wrong_students_assignment_list_trends_and_compare_classes_scoped():
    """P2-06: question_wrong_students、assignment_list/trends、compare_classes 均严格按 target_student_ids 限定分母与列表。"""
    client = TestClient(app)
    env = _setup_course_and_3_students(client, "p206s")
    course_id, class_id, q = env["course_id"], env["class_id"], env["q"]
    t_id, h_t = env["t_id"], env["h_t"]
    s_a, h_a = env["s_a"], env["h_a"]

    # 发布仅定向给薄弱甲的补弱作业（甲未作答，乙丙非目标）
    asg_rem = client.post(
        f"/api/teacher/courses/{course_id}/assignments",
        headers=h_t,
        json={
            "class_id": class_id,
            "title": "定向下钻测验",
            "purpose": "remedial",
            "question_ids": [q["id"]],
            "target_student_ids": [s_a],
        },
    ).json()["data"]
    assert client.post(f"/api/teacher/assignments/{asg_rem['id']}/publish", headers=h_t).status_code == 200

    # 1) question_wrong_students 在指定定向 assignment_id 时只能返回目标学生 [s_a]
    qws = class_analytics.question_wrong_students(t_id, class_id, q["id"], assignment_id=asg_rem["id"])
    assert [s["user_id"] for s in qws["students"]] == [s_a]

    # 2) assignment_list 必须透传 target_student_ids 与 targeted 标记
    ov = class_analytics.class_overview(t_id, class_id)
    item = next(x for x in ov["assignment_list"] if x["id"] == asg_rem["id"])
    assert item["target_student_ids"] == [s_a]
    assert item["targeted"] is True

    # 3) compare_classes 指定定向 assignment_id 时 student_count 为目标人数 1 而非全班 3 人
    cmp_res = class_analytics.compare_classes(t_id, course_id, class_id, class_id, assignment_id=asg_rem["id"])
    assert cmp_res["class_a"]["student_count"] == 1
    assert cmp_res["class_b"]["student_count"] == 1

    # 4) 甲作答后，assignment_trends 中定向作业 score_rate 与 answered_students 准确
    rem_task_a = client.get(f"/api/student/assignments/{asg_rem['id']}", headers=h_a).json()["data"]["my_tasks"][0]["id"]
    client.post(
        "/api/quiz/answer",
        headers=h_a,
        json={"question_id": q["id"], "user_answer": "A", "source_task_id": rem_task_a, "client_token": f"p206-a-{env['sfx']}"},
    )
    ov_after = class_analytics.class_overview(t_id, class_id)
    tr = next(x for x in ov_after["assignment_trends"] if x["assignment_id"] == asg_rem["id"])
    assert tr["score_rate"] == 1.0
    assert tr["answered_students"] == 1


def test_p2_06_task_completion_future_due_date_and_past_window():
    """P2-06: assignment_id=None 时，未来截止的在期已发布作业不被时间窗丢弃；过期范围外的历史作业不混入当前窗口。"""
    client = TestClient(app)
    env = _setup_course_and_3_students(client, "p206w")
    course_id, class_id, q = env["course_id"], env["class_id"], env["q"]
    t_id, h_t = env["t_id"], env["h_t"]
    s_a, h_a = env["s_a"], env["h_a"]

    future_due = (date.today() + timedelta(days=7)).isoformat()
    asg_future = client.post(
        f"/api/teacher/courses/{course_id}/assignments",
        headers=h_t,
        json={
            "class_id": class_id,
            "title": "下周截止全班作业",
            "due_date": future_due,
            "question_ids": [q["id"]],
        },
    ).json()["data"]
    assert client.post(f"/api/teacher/assignments/{asg_future['id']}/publish", headers=h_t).status_code == 200

    # 甲完成这门未来截止作业（乙、丙未完成 -> total=3, completed=1）
    ta = client.get(f"/api/student/assignments/{asg_future['id']}", headers=h_a).json()["data"]["my_tasks"][0]["id"]
    client.post(
        "/api/quiz/answer",
        headers=h_a,
        json={"question_id": q["id"], "user_answer": "A", "source_task_id": ta, "client_token": f"p206w-a-{env['sfx']}"},
    )
    assert client.post(f"/api/student/assignments/{asg_future['id']}/complete", headers=h_a).status_code == 200

    # 另建一份历史作业并将任务 planned_date/created_at 回拨至 2025-01-05（落在当前 30 天窗外）
    asg_past = client.post(
        f"/api/teacher/courses/{course_id}/assignments",
        headers=h_t,
        json={
            "class_id": class_id,
            "title": "去年历史作业",
            "due_date": "2025-01-05",
            "question_ids": [q["id"]],
        },
    ).json()["data"]
    assert client.post(f"/api/teacher/assignments/{asg_past['id']}/publish", headers=h_t).status_code == 200
    conn = learning_service._get_db()
    try:
        conn.execute(
            "UPDATE learning_tasks SET created_at='2025-01-05T10:00:00' WHERE assignment_id=?",
            (asg_past["id"],),
        )
        conn.commit()
    finally:
        conn.close()

    # 当前 30 天窗：包含未来截止的 asg_future（3 条任务，完成 1 条），不包含 2025-01-05 的历史作业
    ov_now = class_analytics.class_overview(t_id, class_id, days=30)
    assert ov_now["task_completion"]["total"] == 3
    assert ov_now["task_completion"]["completed"] == 1

    # 查询历史窗口 2025-01-01 ~ 2025-01-31：包含 asg_past（3 条任务，完成 0 条），不混入今天新建的未来截止作业
    ov_past = class_analytics.class_overview(t_id, class_id, start="2025-01-01", end="2025-01-31")
    assert ov_past["task_completion"]["total"] == 3
    assert ov_past["task_completion"]["completed"] == 0
