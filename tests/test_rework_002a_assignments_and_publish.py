"""Rework Batch 002-A TDD regression tests.

Covers:
- P1-07: Student assignment detail allowlist (no target_student_ids / source_review_plan_id / created_by leak)
- P1-08: Empty target_student_ids rejected with 400 instead of silently broadcasting; PUT omitted vs null vs []
- P1-09: Atomic draft assignment update (validation upfront + single-transaction update)
- P2-01: Review plan scoping to assignment target students, full-score students excluded from pretest recommended targets, safe textbook_source JSON allowlist
- P2-06: Partial UNIQUE index & deduplication on learning_tasks for teacher assignments + IntegrityError recovery
- P2-07: Publish validation (no empty active target / no all-failed publish), review plan publish pre-validation + orphan draft compensation, honest API message
"""

from __future__ import annotations

import json
import sqlite3
import uuid
from unittest import mock

import pytest
from fastapi.testclient import TestClient

from api.app import app
from services import (
    assignment_service,
    auth_service,
    learning_data,
    learning_service,
    quiz_service,
    review_plan_service,
    teaching_data as td,
    teaching_service,
)
from services.teaching_data import TeachingError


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


def _setup_course_env(client: TestClient):
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t = _register_and_login(client, f"r002a_t_{sfx}", "张老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    s1_id, h_s1 = _register_and_login(client, f"r002a_s1_{sfx}", "学生一")
    s2_id, h_s2 = _register_and_login(client, f"r002a_s2_{sfx}", "学生二")
    s3_id, h_s3 = _register_and_login(client, f"r002a_s3_{sfx}", "学生三")

    course = client.post("/api/teacher/courses", headers=h_t, json={"title": f"回归课_{sfx}"}).json()["data"]
    course_id, subject_id = course["id"], course["subject_id"]
    klass = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
    class_id = klass["id"]
    for h in (h_s1, h_s2, h_s3):
        assert client.post("/api/student/courses/join", headers=h, json={"code": klass["join_code"]}).status_code == 200

    qs = quiz_service.persist_questions(
        subject_id=subject_id,
        knowledge_point_name="方程求解",
        source="knowledge_base",
        questions=[
            {
                "type": "single_choice",
                "question": f"x + 1 = 3 的解是？[{sfx}]",
                "options": ["2", "3", "4", "1"],
                "answer": "2",
                "explanation": "x = 3 - 1 = 2",
                "full_score": 2.0,
            },
            {
                "type": "single_choice",
                "question": f"2x = 8 的解是？[{sfx}]",
                "options": ["4", "2", "6", "16"],
                "answer": "4",
                "explanation": "x = 8 / 2 = 4",
                "full_score": 2.0,
            },
        ],
    )
    return {
        "sfx": sfx,
        "t_id": t_id,
        "h_t": h_t,
        "s1_id": s1_id,
        "h_s1": h_s1,
        "s2_id": s2_id,
        "h_s2": h_s2,
        "s3_id": s3_id,
        "h_s3": h_s3,
        "course_id": course_id,
        "subject_id": subject_id,
        "class_id": class_id,
        "q1": qs[0],
        "q2": qs[1],
    }


def test_p1_07_student_assignment_detail_hides_private_fields():
    """P1-07: 定向作业详情不得向学生泄露其他目标学生 ID、讲评方案 ID、创建者 ID。"""
    client = TestClient(app)
    env = _setup_course_env(client)

    # 先造一条作答并生成讲评方案，发布给 [s1, s2]
    rp = review_plan_service.generate_review_plan(
        env["t_id"], env["class_id"], strategy="common", budget=2
    )
    asg = td.create_assignment(
        env["course_id"],
        env["class_id"],
        env["subject_id"],
        created_by=env["t_id"],
        title="定向补弱",
        question_ids=[env["q1"]["id"]],
        source_review_plan_id=rp["id"],
        purpose="remedial",
        target_student_ids=[env["s1_id"], env["s2_id"]],
    )
    assignment_service.publish(env["t_id"], asg["id"])

    resp = client.get(f"/api/student/assignments/{asg['id']}", headers=env["h_s1"])
    assert resp.status_code == 200, resp.text
    detail = resp.json()["data"]
    assert detail["targeted"] is True
    assert "target_student_ids" not in detail
    assert "source_review_plan_id" not in detail
    assert "created_by" not in detail
    assert env["s2_id"] not in json.dumps(detail, ensure_ascii=False)
    assert env["t_id"] not in json.dumps(detail, ensure_ascii=False)

    # 非目标生仍然 403
    assert client.get(f"/api/student/assignments/{asg['id']}", headers=env["h_s3"]).status_code == 403

    # 历史整班作业（NULL target_student_ids_json）兼容
    whole = td.create_assignment(
        env["course_id"],
        env["class_id"],
        env["subject_id"],
        created_by=env["t_id"],
        title="整班作业",
        question_ids=[env["q2"]["id"]],
        target_student_ids=None,
    )
    assignment_service.publish(env["t_id"], whole["id"])
    w_resp = client.get(f"/api/student/assignments/{whole['id']}", headers=env["h_s3"])
    assert w_resp.status_code == 200
    w_detail = w_resp.json()["data"]
    assert w_detail["targeted"] is False
    assert "target_student_ids" not in w_detail
    assert "created_by" not in w_detail
    assert "source_review_plan_id" not in w_detail


def test_p1_08_empty_target_student_ids_rejected_and_put_semantics():
    """P1-08: 空名单/空白名单必须 400 拒绝而非静默整班群发；PUT 区分省略、null 与 []。"""
    client = TestClient(app)
    env = _setup_course_env(client)

    # 1) validate_target_students
    assert assignment_service.validate_target_students(env["class_id"], None) is None
    for bad in ([], ["", "   "]):
        with pytest.raises(TeachingError) as exc:
            assignment_service.validate_target_students(env["class_id"], bad)
        assert exc.value.error_type == "invalid_request"

    # 2) td.create_assignment 不得把显式 [] 静默折叠为 None
    for bad in ([], ["   "]):
        with pytest.raises(TeachingError) as exc:
            td.create_assignment(
                env["course_id"],
                env["class_id"],
                env["subject_id"],
                created_by=env["t_id"],
                title="非法空目标",
                question_ids=[env["q1"]["id"]],
                target_student_ids=bad,
            )
        assert exc.value.error_type == "invalid_request"

    # 3) 存量 JSON 字段行为：NULL -> 全班可见；显式 "[]" -> fail-closed 不可群发
    assert td.assignment_targets_student({"target_student_ids_json": None}, env["s1_id"]) is True
    assert td.assignment_targets_student({"target_student_ids_json": "[]"}, env["s1_id"]) is False

    # 4) HTTP POST /assignments 传 [] / ["  "] -> 400
    for bad in ([], ["", "  "]):
        r = client.post(
            f"/api/teacher/courses/{env['course_id']}/assignments",
            headers=env["h_t"],
            json={
                "class_id": env["class_id"],
                "title": "空名单作业",
                "question_ids": [env["q1"]["id"]],
                "target_student_ids": bad,
            },
        )
        assert r.status_code == 400, f"expected 400 for {bad}, got {r.status_code}: {r.text}"

    # 5) HTTP PUT /assignments/{id}: 省略保留、[] 返回 400、显式 null 改回整班
    created = client.post(
        f"/api/teacher/courses/{env['course_id']}/assignments",
        headers=env["h_t"],
        json={
            "class_id": env["class_id"],
            "title": "初始定向",
            "question_ids": [env["q1"]["id"]],
            "target_student_ids": [env["s1_id"]],
        },
    ).json()["data"]
    aid = created["id"]
    assert created["target_student_ids"] == [env["s1_id"]]

    r_omit = client.put(
        f"/api/teacher/assignments/{aid}",
        headers=env["h_t"],
        json={"title": "改名不改目标"},
    )
    assert r_omit.status_code == 200, r_omit.text
    assert r_omit.json()["data"]["target_student_ids"] == [env["s1_id"]]

    for bad in ([], ["  "]):
        r_empty = client.put(
            f"/api/teacher/assignments/{aid}",
            headers=env["h_t"],
            json={"target_student_ids": bad},
        )
        assert r_empty.status_code == 400, f"expected 400 for {bad}, got {r_empty.status_code}: {r_empty.text}"
        assert td.get_assignment(aid)["target_student_ids"] == [env["s1_id"]]

    r_null = client.put(
        f"/api/teacher/assignments/{aid}",
        headers=env["h_t"],
        json={"target_student_ids": None},
    )
    assert r_null.status_code == 200, r_null.text
    assert r_null.json()["data"]["target_student_ids"] is None

    # 6) 讲评方案发布传 [] -> 400
    rp = review_plan_service.generate_review_plan(env["t_id"], env["class_id"])
    r_rp = client.post(
        f"/api/teacher/review-plans/{rp['id']}/publish",
        headers=env["h_t"],
        json={"title": "空目标补弱", "target_student_ids": []},
    )
    assert r_rp.status_code == 400, r_rp.text


def test_p1_09_update_assignment_atomic_on_validation_and_db_failure():
    """P1-09: 草稿更新必须先全量校验、单事务提交；任意校验失败或 DB 异常不得半改题目。"""
    client = TestClient(app)
    env = _setup_course_env(client)

    asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="原标题",
        question_ids=[env["q1"]["id"]],
        target_student_ids=[env["s1_id"]],
    )
    aid = asg["id"]

    # title 非法但 question_ids 合法 → 题目必须保持 [q1]
    with pytest.raises(TeachingError) as exc:
        assignment_service.update_assignment(
            env["t_id"], aid, title="   ", question_ids=[env["q2"]["id"]]
        )
    assert exc.value.error_type == "invalid_request"
    after_bad_title = td.get_assignment(aid)
    assert after_bad_title["title"] == "原标题"
    assert after_bad_title["question_ids"] == [env["q1"]["id"]]

    # target_student_ids 非法但 question_ids 合法 → 题目必须保持 [q1]
    r_bad_target = client.put(
        f"/api/teacher/assignments/{aid}",
        headers=env["h_t"],
        json={"question_ids": [env["q2"]["id"]], "target_student_ids": []},
    )
    assert r_bad_target.status_code == 400
    assert td.get_assignment(aid)["question_ids"] == [env["q1"]["id"]]

    # 模拟单事务内 UPDATE assignments 抛错 → assignment_questions 也必须回滚为 [q1]
    assert hasattr(td, "update_assignment_atomic"), "缺少单事务更新 helper update_assignment_atomic"
    real_get_db = td._get_db

    class _FailingConn:
        def __init__(self, real):
            self._real = real

        def execute(self, sql, *args, **kwargs):
            if sql.lstrip().upper().startswith("UPDATE ASSIGNMENTS"):
                raise sqlite3.OperationalError("simulated update failure")
            return self._real.execute(sql, *args, **kwargs)

        def commit(self):
            return self._real.commit()

        def rollback(self):
            return self._real.rollback()

        def close(self):
            return self._real.close()

    with mock.patch.object(td, "_get_db", side_effect=lambda: _FailingConn(real_get_db())):
        with pytest.raises(sqlite3.OperationalError):
            td.update_assignment_atomic(
                aid,
                fields={"title": "失败更新"},
                question_ids=[env["q2"]["id"]],
            )

    after_fail = td.get_assignment(aid)
    assert after_fail["title"] == "原标题"
    assert after_fail["question_ids"] == [env["q1"]["id"]]


def test_p2_01_review_plan_scopes_targets_and_excludes_full_score_students():
    """P2-01: 定向作业讲评方案只看目标生；pretest 策略不把满分生拉入补弱推荐；损坏 textbook_source_json 安全降级。"""
    client = TestClient(app)
    env = _setup_course_env(client)

    # 写入损坏的 textbook_source_json 验证不会崩溃
    conn = quiz_service._get_db()
    try:
        conn.execute(
            "UPDATE quiz_questions SET textbook_source_json=? WHERE id=?",
            ("{bad json", env["q1"]["id"]),
        )
        # 写入含额外字段的合法 JSON 验证 dict 白名单
        conn.execute(
            "UPDATE quiz_questions SET textbook_source_json=? WHERE id=?",
            (
                json.dumps(
                    {
                        "doc_id": "d1",
                        "file_name": "代数.pdf",
                        "page": 1,
                        "display_page": 2,
                        "printed_page": "P2",
                        "snippet": "摘录",
                        "unexpected_secret": "SHOULD_DROP",
                    },
                    ensure_ascii=False,
                ),
                env["q2"]["id"],
            ),
        )
        conn.commit()
    finally:
        conn.close()

    # 1) 定向作业只指派给 [s1, s2]，s3 不是目标生
    targeted_asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="定向诊断",
        question_ids=[env["q1"]["id"]],
        target_student_ids=[env["s1_id"], env["s2_id"]],
    )
    assignment_service.publish(env["t_id"], targeted_asg["id"])
    t_s1 = learning_service.find_teacher_tasks(env["s1_id"], targeted_asg["id"])[0]["id"]
    t_s2 = learning_service.find_teacher_tasks(env["s2_id"], targeted_asg["id"])[0]["id"]

    # s1 答错 q1；s2 满分答对 q1；s3 完全是非目标生
    quiz_service.submit_attempt(
        env["s1_id"], env["q1"]["id"], "B", source_task_id=t_s1, client_token=f"p201-s1-{env['sfx']}"
    )
    quiz_service.submit_attempt(
        env["s2_id"], env["q1"]["id"], "A", source_task_id=t_s2, client_token=f"p201-s2-{env['sfx']}"
    )

    rp_pretest = review_plan_service.generate_review_plan(
        env["t_id"], env["class_id"], assignment_id=targeted_asg["id"], strategy="pretest", budget=2
    )
    body = rp_pretest["plan"]
    obs_ids = {x["user_id"] for x in body["observation_pretests"]}
    rec_ids = {x["user_id"] for x in body["recommended_target_students"]}
    unobs_ids = {
        stu["user_id"]
        for it in body["priority_items"]
        for stu in (it.get("unobserved_students") or [])
    }

    assert env["s3_id"] not in obs_ids, f"非目标生 s3 不应进入 observation_pretests: {obs_ids}"
    assert env["s3_id"] not in unobs_ids, f"非目标生 s3 不应进入 unobserved_students: {unobs_ids}"
    assert env["s3_id"] not in rec_ids, f"非目标生 s3 不应进入 recommended_target_students: {rec_ids}"
    assert env["s2_id"] not in rec_ids, f"满分生 s2 不应因 valid_question_count<2 被拉入推荐补弱: {rec_ids}"
    assert env["s1_id"] in rec_ids

    # 校验 q2 的 textbook_source allowlist（用全班作业生成以包含 q2）
    whole_asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="全班二题",
        question_ids=[env["q1"]["id"], env["q2"]["id"]],
    )
    assignment_service.publish(env["t_id"], whole_asg["id"])
    t_w1 = learning_service.find_teacher_tasks(env["s1_id"], whole_asg["id"])[0]["id"]
    quiz_service.submit_attempt(
        env["s1_id"], env["q2"]["id"], "B", source_task_id=t_w1, client_token=f"p201-w1-{env['sfx']}"
    )
    rp_q2 = review_plan_service.generate_review_plan(
        env["t_id"], env["class_id"], assignment_id=whole_asg["id"], strategy="common", budget=2
    )
    q2_item = next(
        it for it in (rp_q2["plan"]["priority_items"] + rp_q2["plan"]["deferred_items"])
        if it["question_id"] == env["q2"]["id"]
    )
    assert q2_item["textbook_source"] is not None
    assert "unexpected_secret" not in q2_item["textbook_source"]
    assert q2_item["textbook_source"]["file_name"] == "代数.pdf"


def test_p2_06_teacher_task_unique_index_dedupe_and_integrity_recovery():
    """P2-06: learning_tasks 对教师作业任务建部分唯一索引（历史重复先去重保留最早完成/创建），并发冲突幂等返回既有任务。"""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_dedup_{sfx}"
    sid = f"subj_dedup_{sfx}"
    aid = f"asg_dedup_{sfx}"
    conn = learning_service._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        # 临时删掉唯一索引以模拟历史重复数据
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")
        rows = [
            (f"task_todo_old_{sfx}", "TODO", None, "2026-10-01T08:00:00"),
            (f"task_done_{sfx}", "COMPLETED", "2026-10-01T09:00:00", "2026-10-01T08:30:00"),
            (f"task_todo_new_{sfx}", "TODO", None, "2026-10-01T10:00:00"),
        ]
        for tid, st, cat, cr in rows:
            conn.execute(
                """INSERT INTO learning_tasks
                   (id, plan_id, subject_id, user_id, task_type, title, status,
                    completed_at, source, assignment_id, created_at)
                   VALUES (?,?,?,?, 'QUIZ', '作业任务', ?, ?, 'teacher_assignment', ?, ?)""",
                (tid, plan_id, sid, uid, st, cat, aid, cr),
            )
        conn.commit()

        assert hasattr(learning_service, "_ensure_teacher_task_unique_index"), (
            "缺少 _ensure_teacher_task_unique_index"
        )
        learning_service._ensure_teacher_task_unique_index(conn)

        kept = conn.execute(
            """SELECT id FROM learning_tasks
               WHERE user_id=? AND subject_id=? AND source='teacher_assignment'
                 AND assignment_id=? AND archived_at IS NULL""",
            (uid, sid, aid),
        ).fetchall()
        assert [r["id"] for r in kept] == [f"task_done_{sfx}"]
        # 002-C (N-01) 新契约：重复无引用任务改为逻辑归档保留行，不再物理 DELETE
        archived = conn.execute(
            """SELECT id, archive_reason FROM learning_tasks
               WHERE user_id=? AND subject_id=? AND source='teacher_assignment'
                 AND assignment_id=? AND archived_at IS NOT NULL
               ORDER BY id""",
            (uid, sid, aid),
        ).fetchall()
        assert len(archived) == 2
        assert all(r["archive_reason"] == "dedupe_duplicate_teacher_task" for r in archived)

        # 唯一索引必须生效
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(
                """INSERT INTO learning_tasks
                   (id, plan_id, subject_id, user_id, task_type, title, status,
                    source, assignment_id, created_at)
                   VALUES (?,?,?,?, 'QUIZ', '重复', 'TODO', 'teacher_assignment', ?, '2026-10-02T00:00:00')""",
                (f"task_dup_fail_{sfx}", plan_id, sid, uid, aid),
            )
    finally:
        conn.close()

    # 模拟并发竞态：初次 SELECT 返回空，INSERT 触发 IntegrityError，重查返回既有任务 ID
    real_get_db = learning_service._get_db

    class _RaceConn:
        def __init__(self, real):
            self._real = real
            self._selects = 0

        def execute(self, sql, params=()):
            norm = " ".join(sql.split()).upper()
            if norm.startswith("SELECT ID FROM LEARNING_TASKS") and "ASSIGNMENT_ID=?" in norm:
                self._selects += 1
                if self._selects == 1:
                    return _EmptyCursor()
            return self._real.execute(sql, params)

        def commit(self):
            return self._real.commit()

        def rollback(self):
            return self._real.rollback()

        def close(self):
            return self._real.close()

    class _EmptyCursor:
        def fetchone(self):
            return None

    with mock.patch.object(learning_service, "_get_db", side_effect=lambda: _RaceConn(real_get_db())):
        got_id = learning_service.create_teacher_task(
            uid, sid, title="并发作业", source_id=aid
        )
    assert got_id == f"task_done_{sfx}"


def test_p2_07_publish_validation_compensation_and_honest_message():
    """P2-07: 目标生全部离班/任务全失败不置已发布；讲评发布前先校验，失败补偿删除草稿；响应文案如实区分定向与整班。"""
    client = TestClient(app)
    env = _setup_course_env(client)

    # 1) 定向草稿目标生离班后 publish -> 400 且保持 draft
    asg_left = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="目标已离班",
        question_ids=[env["q1"]["id"]],
        target_student_ids=[env["s3_id"]],
    )
    members = td.list_members(env["class_id"], status="active")
    m_s3 = next(m for m in members if m["user_id"] == env["s3_id"])
    td.set_member_status(m_s3["id"], "removed", env["t_id"], "测试移出")
    with pytest.raises(TeachingError) as exc:
        assignment_service.publish(env["t_id"], asg_left["id"])
    assert exc.value.error_type == "invalid_request"
    assert td.get_assignment(asg_left["id"])["status"] == "draft"

    # 2) 所有目标学生任务创建均失败 -> 抛错且保持 draft
    asg_fail = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="全失败作业",
        question_ids=[env["q1"]["id"]],
        target_student_ids=[env["s1_id"]],
    )
    with mock.patch.object(learning_service, "create_teacher_task", return_value=None):
        with pytest.raises(TeachingError):
            assignment_service.publish(env["t_id"], asg_fail["id"])
    assert td.get_assignment(asg_fail["id"])["status"] == "draft"

    # 3) 讲评方案发布前校验 due_date / estimated_minutes（失败不得生成孤儿草稿）
    t_s1 = learning_service.find_teacher_tasks(env["s1_id"], asg_left["id"])
    assert t_s1 == []
    tmp_asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="诊断测",
        question_ids=[env["q1"]["id"]],
    )
    assignment_service.publish(env["t_id"], tmp_asg["id"])
    t1 = learning_service.find_teacher_tasks(env["s1_id"], tmp_asg["id"])[0]["id"]
    quiz_service.submit_attempt(
        env["s1_id"], env["q1"]["id"], "B", source_task_id=t1, client_token=f"p207-{env['sfx']}"
    )
    rp = review_plan_service.generate_review_plan(
        env["t_id"], env["class_id"], assignment_id=tmp_asg["id"], strategy="common", budget=2
    )

    before_count = len(td.list_assignments(course_id=env["course_id"]))
    for kwargs in (
        {"due_date": "bad-date"},
        {"estimated_minutes": 0},
        {"target_student_ids": []},
    ):
        with pytest.raises(TeachingError):
            review_plan_service.publish_review_plan_as_assignment(env["t_id"], rp["id"], **kwargs)
    assert len(td.list_assignments(course_id=env["course_id"])) == before_count

    # 4) publish 失败后补偿删除新建草稿（不留孤儿草稿）
    with mock.patch.object(
        assignment_service, "publish", side_effect=TeachingError("模拟发布失败", "database_error")
    ):
        with pytest.raises(TeachingError):
            review_plan_service.publish_review_plan_as_assignment(
                env["t_id"], rp["id"], title="应被清理的草稿", target_student_ids=[env["s1_id"]]
            )
    assert len(td.list_assignments(course_id=env["course_id"])) == before_count
    assert td.get_review_plan(rp["id"])["status"] == "draft"

    # 5) delete_assignment_draft 拒绝删除已发布作业
    assert td.delete_assignment_draft(tmp_asg["id"]) is False
    assert td.get_assignment(tmp_asg["id"]) is not None

    # 6) 正常定向发布响应文案如实说明“目标学生”
    ok_resp = client.post(
        f"/api/teacher/review-plans/{rp['id']}/publish",
        headers=env["h_t"],
        json={"title": "定向补弱", "target_student_ids": [env["s1_id"]]},
    )
    assert ok_resp.status_code == 200, ok_resp.text
    msg = ok_resp.json()["message"]
    assert "目标学生" in msg and "1" in msg, f"unexpected message: {msg}"
    assert "本班学生" not in msg

    # 7) 整班发布响应文案说明“本班学生”
    rp2 = review_plan_service.generate_review_plan(
        env["t_id"], env["class_id"], assignment_id=tmp_asg["id"], strategy="common", budget=2
    )
    ok_whole = client.post(
        f"/api/teacher/review-plans/{rp2['id']}/publish",
        headers=env["h_t"],
        json={"title": "整班补弱"},
    )
    assert ok_whole.status_code == 200, ok_whole.text
    assert "本班学生" in ok_whole.json()["message"]
