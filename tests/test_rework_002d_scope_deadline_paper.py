"""002-D targeted regression tests:
- N-04: Unified fail-closed assignment target scope parsing across all modules
- N-05: Legacy plan_constraints.teacher_deadline compatible migration & idempotency
- Paper builder preview & DOCX export server-side authorization
"""

import json
import sqlite3
import uuid
from io import BytesIO
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from api.app import app
from services import (
    assignment_service as asg_svc,
    auth_service,
    class_analytics,
    learning_data,
    learning_service,
    paper_builder,
    plan_adjustment,
    quiz_service,
    review_plan_service,
    subject_service,
    teaching_data as td,
    teaching_service,
)
from services.teaching_data import TeachingError


def _make_user(prefix: str, role: str = "student"):
    sfx = uuid.uuid4().hex[:8]
    u = auth_service.register_user(f"{prefix}_{sfx}", "Pass12345!", display_name=f"{prefix}_{sfx}")
    uid = u["id"]
    if role == "teacher":
        auth_service.grant_role(uid, auth_service.ROLE_TEACHER, reason="test")
    tok = auth_service.create_session(uid)["token"]
    return uid, tok


def _seed_course_with_students(n_students: int = 3):
    t_id, t_tok = _make_user("d002_t", role="teacher")
    course = teaching_service.create_course(t_id, f"002D测试课_{uuid.uuid4().hex[:6]}")
    cid, sid = course["id"], course["subject_id"]
    klass = teaching_service.create_class(t_id, cid, "一班")
    clid = klass["id"]
    students = []
    for i in range(n_students):
        uid, tok = _make_user(f"d002_s{i}")
        td.add_member(clid, cid, uid)
        students.append((uid, tok))
    q = quiz_service.persist_questions(
        subject_id=sid,
        knowledge_point_name="KP_D1",
        questions=[{
            "stem": f"002D测试题_{uuid.uuid4().hex[:6]}",
            "question_type": "single_choice",
            "options": [{"id": "A", "text": "选项A"}, {"id": "B", "text": "选项B"}],
            "correct_option_id": "A",
            "explanation": "EXP_SECRET_002D",
            "textbook_source": {"doc_id": "doc_priv", "file_name": "secret.pdf", "page": 0, "display_page": 1, "snippet": "SECRET_SNIP"},
        }],
        source="knowledge_base",
    )[0]
    return {
        "t_id": t_id, "t_tok": t_tok,
        "cid": cid, "sid": sid, "clid": clid,
        "students": students,
        "qid": q["id"],
    }


def _raw_set_target(aid: str, raw_val):
    conn = td._get_db()
    try:
        conn.execute("UPDATE assignments SET target_student_ids_json=? WHERE id=?", (raw_val, aid))
        conn.commit()
    finally:
        conn.close()


def _raw_set_status(aid: str, status: str, published_at="2026-12-28T09:00:00"):
    conn = td._get_db()
    try:
        conn.execute("UPDATE assignments SET status=?, published_at=? WHERE id=?", (status, published_at, aid))
        conn.commit()
    finally:
        conn.close()


def _reset_learning_for_subject(sid: str):
    lconn = learning_service._get_db()
    try:
        lconn.execute("DELETE FROM learning_tasks WHERE subject_id=?", (sid,))
        lconn.commit()
    finally:
        lconn.close()
    pconn = plan_adjustment._get_db()
    try:
        pconn.execute("DELETE FROM plan_constraints WHERE subject_id=?", (sid,))
        pconn.commit()
    finally:
        pconn.close()


# ==================== N-04 ====================


@pytest.mark.parametrize("case_name,raw_val", [
    ("corrupted_json", "{not_valid_json"),
    ("json_null_str", "null"),
    ("non_array_obj", '{"stu_a": true}'),
    ("non_array_num", "123"),
    ("non_array_str", '"stu_a"'),
    ("whitespace_str", "   "),
    ("empty_array", "[]"),
    ("mixed_invalid_int", '["{SA}", 123, null, ""]'),
    ("mixed_invalid_bool", '["{SA}", true]'),
    ("only_invalid_int", '[123, null, ""]'),
])
def test_n04_abnormal_target_lists_fail_closed_across_all_modules(case_name, raw_val):
    env = _seed_course_with_students(3)
    cid, sid, clid, t_id, qid = env["cid"], env["sid"], env["clid"], env["t_id"], env["qid"]
    (sa, sa_tok), (sb, sb_tok), (sc, sc_tok) = env["students"]
    raw_val = raw_val.replace("{SA}", sa)

    a = td.create_assignment(
        cid, clid, sid, t_id,
        title=f"N04_{case_name}",
        due_date="2026-12-30",
        question_ids=[qid],
        target_student_ids=[sa],
    )
    aid = a["id"]
    _raw_set_target(aid, raw_val)

    # 1) teaching_data parse & assignment_targets_student
    assert td._parse_target_student_ids(raw_val) == []
    assert learning_service.resolve_assignment_target_scope(raw_val, has_raw=True) == ([], True)
    loaded = td.get_assignment(aid)
    assert loaded["target_student_ids"] == []
    for uid in (sa, sb, sc):
        assert td.assignment_targets_student(loaded, uid) is False

    # 2) teacher publish must reject (no task / deadline side effects)
    with pytest.raises(TeachingError) as exc:
        asg_svc.publish(t_id, aid)
    assert exc.value.error_type == "invalid_request"
    for uid in (sa, sb, sc):
        assert learning_service.find_teacher_tasks(uid, aid) == []
        assert plan_adjustment.get_constraints(uid, sid)["teacher_deadline"] is None

    # 3) force published to verify all read / materialize / sync / stats / analytics paths
    _raw_set_status(aid, "published")
    for uid in (sa, sb, sc):
        assert all(x["id"] != aid for x in asg_svc.list_student_assignments(uid, course_id=cid))
        with pytest.raises(TeachingError) as dexc:
            asg_svc.assignment_for_student(uid, aid)
        assert dexc.value.error_type == "forbidden"
        assert learning_service.find_teacher_tasks(uid, aid) == []
        assert plan_adjustment.get_constraints(uid, sid)["teacher_deadline"] is None
        with pytest.raises(quiz_service.QuizServiceError) as qexc:
            quiz_service.check_question_access(uid, qid, subject_id=sid, action="reveal")
        assert qexc.value.error_type == "forbidden"
        assert plan_adjustment.sync_teacher_deadline_from_assignments(uid, sid)["teacher_deadline"] is None
        assert asg_svc.materialize_published_tasks(uid, clid) == 0
        assert learning_service.find_teacher_tasks(uid, aid) == []
        with pytest.raises(TeachingError) as cexc:
            asg_svc.complete_assignment_task(uid, aid)
        assert cexc.value.error_type == "forbidden"

    # 4) teacher publish_stats vs class_analytics scope & completion must agree
    t_item = next(x for x in asg_svc.list_teacher_assignments(t_id, cid, clid) if x["id"] == aid)
    assert t_item["publish_stats"]["targeted"] is True
    assert t_item["publish_stats"]["student_count"] == 0

    learning_service.create_teacher_task(
        sb, sid, title="seed_b", description="", task_type="QUIZ",
        planned_date="2026-12-30", estimated_minutes=30, source_id=aid,
    )
    scope_ctx = class_analytics._assignment_scope_context(clid, [sa, sb, sc], aid)
    assert scope_ctx["targeted"] is True
    assert scope_ctx["scoped_student_ids"] == []
    assert class_analytics._task_completion(
        [sa, sb, sc], sid, rng={"start": "2026-12-01", "end": "2026-12-31"},
        class_id=clid, assignment_id=aid,
    ) == (0, 0)

    # 5) student/tasks all buckets hide seeded task for abnormal assignment
    assert all(t.get("assignment_id") != aid for t in learning_service.list_tasks(sb, sid))
    buckets = learning_service.get_task_buckets(sb, sid)
    for bkey in ("today", "todo", "overdue", "completed"):
        assert all(t.get("assignment_id") != aid for t in buckets[bkey])


def test_n04_valid_sql_null_and_targeted_and_api_validation():
    env = _seed_course_with_students(2)
    cid, sid, clid, t_id, qid = env["cid"], env["sid"], env["clid"], env["t_id"], env["qid"]
    (sa, _), (sb, _) = env["students"]

    # Legal SQL NULL whole-class
    a_all = td.create_assignment(
        cid, clid, sid, t_id, title="整班合法", due_date="2026-12-30",
        question_ids=[qid], target_student_ids=None,
    )
    pub_all = asg_svc.publish(t_id, a_all["id"])
    assert pub_all["targeted"] is False
    assert pub_all["student_count"] == 2
    assert asg_svc.assignment_for_student(sb, a_all["id"])["targeted"] is False

    # Legal targeted with duplicate valid string IDs normalized
    a_tgt = td.create_assignment(
        cid, clid, sid, t_id, title="定向合法", due_date="2026-12-29",
        question_ids=[qid], target_student_ids=[sa, sa],
    )
    assert a_tgt["target_student_ids"] == [sa]
    pub_tgt = asg_svc.publish(t_id, a_tgt["id"])
    assert pub_tgt["targeted"] is True
    assert pub_tgt["student_count"] == 1
    with pytest.raises(TeachingError) as exc:
        asg_svc.assignment_for_student(sb, a_tgt["id"])
    assert exc.value.error_type == "forbidden"

    # API write rejects mixed invalid types / bool / empty / non-list
    for bad in ([], [sa, 123], [sa, True], [sa, ""], [sa, None], "abc", {"a": 1}):
        with pytest.raises(TeachingError) as iexc:
            asg_svc.validate_target_students(clid, bad)
        assert iexc.value.error_type == "invalid_request"

    # Update draft omitting target_student_ids preserves original targeted list
    d = asg_svc.create_assignment(t_id, cid, class_id=clid, title="原草稿", target_student_ids=[sa])
    u1 = asg_svc.update_assignment(t_id, d["id"], title="改标题")
    assert u1["target_student_ids"] == [sa]
    u2 = asg_svc.update_assignment(t_id, d["id"], target_student_ids=None)
    assert u2["target_student_ids"] is None


# ==================== N-05 ====================


def test_n05_legacy_manual_teacher_deadline_preserved_and_idempotent():
    env = _seed_course_with_students(1)
    cid, sid, clid, t_id, qid = env["cid"], env["sid"], env["clid"], env["t_id"], env["qid"]
    (sa, _) = env["students"][0]

    # Simulate legacy DB row (pre-002-C: no manual_teacher_deadline, or partially migrated 002-C: NULL)
    conn = plan_adjustment._get_db()
    try:
        conn.execute("DELETE FROM plan_constraints WHERE user_id=? AND subject_id=?", (sa, sid))
        conn.execute(
            """INSERT INTO plan_constraints
               (user_id, subject_id, deadline, daily_minutes, teacher_deadline,
                manual_teacher_deadline, auto_adjust, updated_at)
               VALUES (?,?,?,?,?,NULL,0,?)""",
            (sa, sid, "2026-12-31", 45, "2026-12-20", "2026-12-01T10:00:00"),
        )
        conn.commit()
    finally:
        conn.close()

    # 1) Sync with no active assignment must NOT clear legacy manual teacher_deadline
    c1 = plan_adjustment.sync_teacher_deadline_from_assignments(sa, sid)
    assert c1["teacher_deadline"] == "2026-12-20"
    assert c1["deadline"] == "2026-12-31"
    assert c1["daily_minutes"] == 45
    assert "manual_teacher_deadline" not in c1

    # 2) Publishing a later assignment must NOT loosen legacy manual teacher_deadline
    a_later = td.create_assignment(
        cid, clid, sid, t_id, title="较晚作业", due_date="2026-12-29", question_ids=[qid],
    )
    asg_svc.publish(t_id, a_later["id"])
    c2 = plan_adjustment.get_constraints(sa, sid)
    assert c2["teacher_deadline"] == "2026-12-20"

    # 3) Publishing an earlier assignment tightens it, closing releases back to 2026-12-20 (NOT None!)
    a_earlier = td.create_assignment(
        cid, clid, sid, t_id, title="更早作业", due_date="2026-12-15", question_ids=[qid],
    )
    asg_svc.publish(t_id, a_earlier["id"])
    assert plan_adjustment.get_constraints(sa, sid)["teacher_deadline"] == "2026-12-15"
    asg_svc.close_assignment(t_id, a_earlier["id"])
    assert plan_adjustment.get_constraints(sa, sid)["teacher_deadline"] == "2026-12-20"

    # 4) Repeated sync / migration is idempotent
    assert plan_adjustment.sync_teacher_deadline_from_assignments(sa, sid)["teacher_deadline"] == "2026-12-20"


def test_n05_legacy_assignment_generated_deadline_still_releases_on_close():
    env = _seed_course_with_students(1)
    cid, sid, clid, t_id, qid = env["cid"], env["sid"], env["clid"], env["t_id"], env["qid"]
    (sa, _) = env["students"][0]

    # Create a published assignment whose due_date matches the legacy teacher_deadline
    a = td.create_assignment(
        cid, clid, sid, t_id, title="旧作业", due_date="2026-12-25", question_ids=[qid],
    )
    _raw_set_status(a["id"], "published")
    conn = plan_adjustment._get_db()
    try:
        conn.execute("DELETE FROM plan_constraints WHERE user_id=? AND subject_id=?", (sa, sid))
        conn.execute(
            """INSERT INTO plan_constraints
               (user_id, subject_id, deadline, daily_minutes, teacher_deadline,
                manual_teacher_deadline, auto_adjust, updated_at)
               VALUES (?,?,?,?,?,NULL,1,?)""",
            (sa, sid, "2026-12-31", 60, "2026-12-25", "2026-12-01T10:00:00"),
        )
        conn.commit()
    finally:
        conn.close()

    # Sync classifies it as assignment_sync (NOT permanently frozen)
    c1 = plan_adjustment.sync_teacher_deadline_from_assignments(sa, sid)
    assert c1["teacher_deadline"] == "2026-12-25"
    assert c1["auto_adjust"] is True
    assert c1["daily_minutes"] == 60

    # Closing the assignment releases teacher_deadline back to None
    asg_svc.close_assignment(t_id, a["id"])
    c2 = plan_adjustment.get_constraints(sa, sid)
    assert c2["teacher_deadline"] is None
    assert c2["deadline"] == "2026-12-31"
    assert c2["daily_minutes"] == 60
    assert c2["auto_adjust"] is True


# ==================== Paper Preview & Export Auth ====================


def test_paper_preview_and_export_authorization():
    from docx import Document

    env = _seed_course_with_students(2)
    cid, sid, clid, t_id, t_tok = env["cid"], env["sid"], env["clid"], env["t_id"], env["t_tok"]
    (sa, sa_tok), (sb, sb_tok) = env["students"]
    other_t_id, other_t_tok = _make_user("d002_ot", role="teacher")

    # Add teacher_only material so we also verify textbook metadata isolation in preview
    td.upsert_material(
        cid, sid, "secret.pdf",
        size_bytes=100, visibility=td.VISIBILITY_TEACHER, uploaded_by=t_id,
    )

    def _add_q(stem: str, ans: str, deleted: bool = False):
        q = quiz_service.persist_questions(
            subject_id=sid,
            knowledge_point_name="KP_PAPER",
            questions=[{
                "stem": stem,
                "question_type": "single_choice",
                "options": [{"id": "A", "text": "对"}, {"id": "B", "text": "错"}],
                "correct_option_id": ans,
                "explanation": f"EXPL_{ans}_{stem}",
                "textbook_source": {"doc_id": "secret.pdf", "file_name": "secret.pdf", "page": 0, "display_page": 1, "snippet": "TEACHER_ONLY_SNIP"},
            }],
            source="knowledge_base",
        )[0]
        if deleted:
            conn = learning_data._get_db()
            try:
                conn.execute("UPDATE quiz_questions SET deleted_at=? WHERE id=?", (learning_data._now(), q["id"]))
                conn.commit()
            finally:
                conn.close()
        return q["id"]

    q_pub_free = _add_q("公开自由练习题", "A")
    q_draft = _add_q("草稿作业题", "B")
    q_targeted_a = _add_q("定向给A的题", "A")
    q_del = _add_q("已删除题", "B", deleted=True)

    # Draft assignment binds q_draft
    td.create_assignment(cid, clid, sid, t_id, title="草稿", due_date="2026-12-30", question_ids=[q_draft])
    # Published targeted assignment binds q_targeted_a -> only sa
    a_t = td.create_assignment(cid, clid, sid, t_id, title="定向A", due_date="2026-12-30", question_ids=[q_targeted_a], target_student_ids=[sa])
    asg_svc.publish(t_id, a_t["id"])

    client = TestClient(app)
    hdr = lambda tok: {"Authorization": f"Bearer {tok}"}

    # 1) Normal teacher preview & export -> sees all non-deleted (not q_del), export contains answer key
    r_tp = client.post("/api/quiz/paper/preview", json={"subject_id": sid, "knowledge_points": ["KP_PAPER"], "count": 10}, headers=hdr(t_tok))
    assert r_tp.status_code == 200
    t_ids = {it["id"] for it in r_tp.json()["data"]["items"]}
    assert {q_pub_free, q_draft, q_targeted_a}.issubset(t_ids)
    assert q_del not in t_ids

    r_te = client.post("/api/quiz/paper/export", json={"subject_id": sid, "knowledge_points": ["KP_PAPER"], "count": 10, "title": "教师试卷"}, headers=hdr(t_tok))
    assert r_te.status_code == 200
    doc = Document(BytesIO(r_te.content))
    txt = "\n".join(p.text for p in doc.paragraphs)
    assert "参考答案" in txt and "EXPL_" in txt

    # 2) Non-course teacher denied on both preview and export
    assert client.post("/api/quiz/paper/preview", json={"subject_id": sid, "count": 5}, headers=hdr(other_t_tok)).status_code == 403
    assert client.post("/api/quiz/paper/export", json={"subject_id": sid, "count": 5}, headers=hdr(other_t_tok)).status_code == 403

    # 3) Student B preview excludes draft, targeted-to-A, deleted, and teacher_only textbook metadata
    r_sb = client.post("/api/quiz/paper/preview", json={"subject_id": sid, "knowledge_points": ["KP_PAPER"], "count": 10}, headers=hdr(sb_tok))
    assert r_sb.status_code == 200
    sb_items = r_sb.json()["data"]["items"]
    sb_ids = {it["id"] for it in sb_items}
    assert q_pub_free in sb_ids
    assert q_draft not in sb_ids
    assert q_targeted_a not in sb_ids
    assert q_del not in sb_ids
    assert "TEACHER_ONLY_SNIP" not in json.dumps(sb_items, ensure_ascii=False)
    assert "EXPL_" not in json.dumps(sb_items, ensure_ascii=False)
    assert "correct_option_id" not in json.dumps(sb_items, ensure_ascii=False)

    # 4) Student A preview sees q_pub_free + q_targeted_a, NOT q_draft / q_del
    r_sa = client.post("/api/quiz/paper/preview", json={"subject_id": sid, "knowledge_points": ["KP_PAPER"], "count": 10}, headers=hdr(sa_tok))
    assert r_sa.status_code == 200
    sa_ids = {it["id"] for it in r_sa.json()["data"]["items"]}
    assert q_pub_free in sa_ids
    assert q_targeted_a in sa_ids
    assert q_draft not in sa_ids
    assert q_del not in sa_ids

    # 5) Students MUST NOT export DOCX with teacher reference answers (HTTP & service layer)
    assert client.post("/api/quiz/paper/export", json={"subject_id": sid, "count": 5}, headers=hdr(sa_tok)).status_code == 403
    assert client.post("/api/quiz/paper/export", json={"subject_id": sid, "count": 5}, headers=hdr(sb_tok)).status_code == 403
    with pytest.raises(PermissionError):
        paper_builder.export_docx(sid, count=5, viewer_user_id=sa)

    # 6) Legacy global subject: student denied export, teacher allowed
    leg_sid = f"leg_paper_{uuid.uuid4().hex[:6]}"
    quiz_service.persist_questions(
        subject_id=leg_sid,
        knowledge_point_name="KP_LEG",
        questions=[{
            "stem": "历史公共题",
            "question_type": "single_choice",
            "options": [{"id": "A", "text": "1"}, {"id": "B", "text": "2"}],
            "correct_option_id": "A",
            "explanation": "LEG_EXP",
        }],
        source="knowledge_base",
    )
    assert client.post("/api/quiz/paper/export", json={"subject_id": leg_sid, "count": 5}, headers=hdr(sa_tok)).status_code == 403
    assert client.post("/api/quiz/paper/export", json={"subject_id": leg_sid, "count": 5}, headers=hdr(t_tok)).status_code == 200
