"""Rework Batch 002-C (Module B) TDD regression tests: N-02 & N-05.

Covers:
- N-02: Private teacher material `textbook_source` leaks
  1. Student assignments list & detail (`GET /api/student/assignments`, `/{id}`) hide `teacher_only`
     materials referenced by `m:<id>`, `f:<name>`, bare `doc_id` filename, and bare material id,
     while keeping clean whitelisted metadata for public materials and teacher management views.
  2. `learning_data.sanitize_textbook_source` covers bare `doc_id`, `f:`/`m:` prefixes,
     case/path/basename variants, legacy fields (`filename`/`source`/`material_id`/`storage_path`/
     `image_url`/`page_image_url`), `course_materials.storage_path`, deleted `m:<id>`,
     `check_visibility=True` without `subject_id` (fail-closed), malformed JSON, and nested secrets.
  3. All student-facing `quiz_service` & `paper_builder` paths (`get_question_public`,
     `get_questions_public_map`, `questions_by_turns` including `user_id=None`,
     `list_questions_for_point`, `list_practice_questions`, `list_wrong_questions`,
     `get_wrong_question_detail`, `paper_builder.build_preview` / `POST /api/quiz/paper/preview`).

- N-05: Teacher deadlines interfering across assignments & partial publish failures
  1. Early-then-late assignments in same subject both publish; tightest deadline preserved.
  2. Late-then-early assignments in same subject both publish; deadline tightens to earliest.
  3. Student direct `set_constraints(..., teacher_deadline=later)` (and `PUT /api/plan/constraints`)
     is still rejected with 400 / `invalid_request`.
  4. Targeted publish `[A, B]` failing on B does not leave polluted `teacher_deadline` on A
     (with no prior row, with personal settings only, and with an existing later active assignment).
  5. Recovery retry after partial failure or `mark_assignment_published` failure creates no duplicate
     tasks and leaves `teacher_deadline` accurately synchronized; re-publish is idempotent.
  6. Closing or completing earlier assignments releases `teacher_deadline` to the next active
     assignment (or `None` when none remain) while preserving `deadline`, `daily_minutes`, and
     `auto_adjust`; manual `teacher_deadline` set via `set_constraints` is never loosened by a
     later assignment publish.
"""

from __future__ import annotations

import json
import uuid
from datetime import date, timedelta
from unittest import mock

import pytest
from fastapi.testclient import TestClient

from api.app import app
from services import (
    agent_runtime,
    assignment_service,
    auth_service,
    conversation_service,
    learning_data,
    learning_memory,
    learning_service,
    mastery_service,
    paper_builder,
    plan_adjustment,
    quiz_service,
    subject_service,
    teaching_data as td,
    user_profiler,
)
from services.plan_adjustment import PlanAdjustmentError
from services.teaching_data import TeachingError

_ALLOWED_TB_KEYS = {"doc_id", "file_name", "page", "display_page", "printed_page", "snippet"}


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    """Isolate every SQLite DB and data file to tmp_path so repo data/ is never touched."""
    from config import path_config

    data_dir = str(tmp_path)
    monkeypatch.setenv("EDU_DATA_DIR", data_dir)
    monkeypatch.setattr(path_config, "get_data_dir", lambda: tmp_path)
    monkeypatch.setattr(subject_service, "SUBJECTS_FILE", tmp_path / "subjects.json")

    loop_db = str(tmp_path / "learning_loop.db")
    learn_db = str(tmp_path / "learning.db")
    teach_db = str(tmp_path / "teaching.db")
    auth_db = str(tmp_path / "auth.db")
    agent_db = str(tmp_path / "user_agent.db")
    chat_db = str(tmp_path / "chat.db")

    monkeypatch.setattr(learning_data, "_DATA_DIR", data_dir)
    monkeypatch.setattr(learning_data, "DB_PATH", loop_db)
    monkeypatch.setattr(learning_data, "BACKUP_DIR", str(tmp_path / "backups"))
    monkeypatch.setattr(learning_data, "_BUSINESS_DBS", (learn_db, agent_db, chat_db))

    monkeypatch.setattr(learning_service, "_DATA_DIR", data_dir)
    monkeypatch.setattr(learning_service, "DB_PATH", learn_db)

    monkeypatch.setattr(plan_adjustment, "_DATA_DIR", data_dir)
    monkeypatch.setattr(plan_adjustment, "DB_PATH", learn_db)

    monkeypatch.setattr(agent_runtime, "_DATA_DIR", data_dir)
    monkeypatch.setattr(agent_runtime, "DB_PATH", learn_db)

    monkeypatch.setattr(td, "_DATA_DIR", data_dir)
    monkeypatch.setattr(td, "DB_PATH", teach_db)

    monkeypatch.setattr(auth_service, "_DATA_DIR", data_dir)
    monkeypatch.setattr(auth_service, "DB_PATH", auth_db)

    monkeypatch.setattr(user_profiler, "_DATA_DIR", data_dir)
    monkeypatch.setattr(user_profiler, "DB_PATH", agent_db)

    monkeypatch.setattr(learning_memory, "_DATA_DIR", data_dir)
    monkeypatch.setattr(learning_memory, "DB_PATH", agent_db)

    monkeypatch.setattr(mastery_service, "_AGENT_DB", agent_db)

    monkeypatch.setattr(conversation_service, "_DATA_DIR", data_dir)
    monkeypatch.setattr(conversation_service, "DB_PATH", chat_db)

    learning_data._init_db()
    learning_service._init_db()
    td._init_db()
    auth_service._init_db()
    user_profiler._init_db()
    conversation_service._init_db()
    pa_conn = plan_adjustment._get_db()
    pa_conn.close()

    return tmp_path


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
    t_id, h_t = _register_and_login(client, f"r002c_t_{sfx}", "张老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="rework002c")
    s1_id, h_s1 = _register_and_login(client, f"r002c_s1_{sfx}", "学生甲")
    s2_id, h_s2 = _register_and_login(client, f"r002c_s2_{sfx}", "学生乙")

    course = client.post("/api/teacher/courses", headers=h_t, json={"title": f"隐私与截止_{sfx}"}).json()["data"]
    course_id, subject_id = course["id"], course["subject_id"]
    klass = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
    class_id = klass["id"]
    for h in (h_s1, h_s2):
        assert client.post("/api/student/courses/join", headers=h, json={"code": klass["join_code"]}).status_code == 200

    return {
        "sfx": sfx,
        "t_id": t_id,
        "h_t": h_t,
        "s1_id": s1_id,
        "h_s1": h_s1,
        "s2_id": s2_id,
        "h_s2": h_s2,
        "course_id": course_id,
        "subject_id": subject_id,
        "class_id": class_id,
    }


def _create_question_raw(
    subject_id: str,
    kp_name: str,
    stem: str,
    tb_raw: dict,
    *,
    turn_id: str | None = None,
) -> dict:
    """Persist question and write raw textbook_source_json directly (simulating legacy/dirty DB rows)."""
    kp_id = learning_data.ensure_knowledge_point(subject_id, kp_name, source="teacher")
    qs = quiz_service.persist_questions(
        subject_id=subject_id,
        knowledge_point_name=kp_name,
        kp_id=kp_id,
        source="knowledge_base",
        turn_id=turn_id,
        questions=[
            {
                "type": "single_choice",
                "question": stem,
                "options": ["A值", "B值", "C值", "D值"],
                "answer": "A",
                "explanation": "解析说明",
                "full_score": 2.0,
            }
        ],
    )
    q = qs[0]
    conn = learning_data._get_db()
    try:
        conn.execute(
            "UPDATE quiz_questions SET textbook_source_json=? WHERE id=?",
            (json.dumps(tb_raw, ensure_ascii=False), q["id"]),
        )
        conn.commit()
    finally:
        conn.close()
    q["knowledge_point_id"] = kp_id
    return q


def _seed_materials_and_questions(env: dict):
    mat_secret = td.upsert_material(
        env["course_id"],
        env["subject_id"],
        "secret_teacher.pdf",
        visibility=td.VISIBILITY_TEACHER,
        uploaded_by=env["t_id"],
    )
    mat_public = td.upsert_material(
        env["course_id"],
        env["subject_id"],
        "public_lesson.pdf",
        visibility=td.VISIBILITY_STUDENTS,
        uploaded_by=env["t_id"],
    )
    kp = "教材隐私考点"
    turn_id = f"turn_{env['sfx']}"
    q_m = _create_question_raw(
        env["subject_id"],
        kp,
        f"按 m: 前缀引用私有资料 [{env['sfx']}]",
        {
            "doc_id": f"m:{mat_secret['id']}",
            "file_name": "alias_safe.pdf",
            "page": 0,
            "display_page": 1,
            "snippet": "TOP_SECRET_M_SNIPPET",
            "answer": "SECRET_ANS",
            "path": "/internal/secret_teacher.pdf",
            "secret": "SECRET_TOKEN",
            "image_url": f"/api/pages/m:{mat_secret['id']}/1.webp",
            "page_image_url": f"/api/pages/m:{mat_secret['id']}/1.webp",
        },
        turn_id=turn_id,
    )
    q_f = _create_question_raw(
        env["subject_id"],
        kp,
        f"按 f: 前缀引用私有资料 [{env['sfx']}]",
        {
            "doc_id": "f:secret_teacher.pdf",
            "file_name": "secret_teacher.pdf",
            "page": 1,
            "display_page": 2,
            "snippet": "TOP_SECRET_F_SNIPPET",
        },
        turn_id=turn_id,
    )
    q_bare = _create_question_raw(
        env["subject_id"],
        kp,
        f"按裸 doc_id 引用私有资料 [{env['sfx']}]",
        {
            "doc_id": "secret_teacher.pdf",
            "page": 2,
            "display_page": 3,
            "snippet": "TOP_SECRET_BARE_SNIPPET",
        },
        turn_id=turn_id,
    )
    q_bare_id = _create_question_raw(
        env["subject_id"],
        kp,
        f"按裸 material_id 引用私有资料 [{env['sfx']}]",
        {
            "doc_id": mat_secret["id"],
            "snippet": "TOP_SECRET_BARE_ID_SNIPPET",
        },
        turn_id=turn_id,
    )
    q_pub = _create_question_raw(
        env["subject_id"],
        kp,
        f"公开教材题目 [{env['sfx']}]",
        {
            "doc_id": f"m:{mat_public['id']}",
            "file_name": "public_lesson.pdf",
            "page": 0,
            "display_page": 1,
            "printed_page": "P1",
            "snippet": "PUBLIC_OK_SNIPPET",
            "answer": "DROP_ME_ANS",
            "path": "/internal/drop_me.pdf",
            "secret": "DROP_ME_SECRET",
            "nested": {"secret": "DROP_NESTED"},
        },
        turn_id=turn_id,
    )
    return {
        "mat_secret": mat_secret,
        "mat_public": mat_public,
        "kp": kp,
        "kp_id": q_pub["knowledge_point_id"],
        "turn_id": turn_id,
        "q_m": q_m,
        "q_f": q_f,
        "q_bare": q_bare,
        "q_bare_id": q_bare_id,
        "q_pub": q_pub,
        "secret_qids": [q_m["id"], q_f["id"], q_bare["id"], q_bare_id["id"]],
        "all_qids": [q_m["id"], q_f["id"], q_bare["id"], q_bare_id["id"], q_pub["id"]],
    }


# =====================================================================
# Part 1: N-02 (textbook_source privacy & visibility)
# =====================================================================


def test_n02_student_assignments_list_and_detail_hide_teacher_only_tb():
    client = TestClient(app)
    env = _setup_course_env(client)
    fx = _seed_materials_and_questions(env)

    asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="隐私核查作业",
        question_ids=fx["all_qids"],
    )
    assignment_service.publish(env["t_id"], asg["id"])

    # Student list endpoint
    r_list = client.get("/api/student/assignments", headers=env["h_s1"])
    assert r_list.status_code == 200, r_list.text
    list_item = next(x for x in r_list.json()["data"]["assignments"] if x["id"] == asg["id"])

    # Student detail endpoint
    r_detail = client.get(f"/api/student/assignments/{asg['id']}", headers=env["h_s1"])
    assert r_detail.status_code == 200, r_detail.text
    detail_item = r_detail.json()["data"]

    for label, payload in (("list", list_item), ("detail", detail_item)):
        by_id = {q["id"]: q for q in payload["questions"]}
        for sqid in fx["secret_qids"]:
            assert by_id[sqid].get("textbook_source") is None, f"{label} leaked tb for {sqid}: {by_id[sqid]}"
        pub_tb = by_id[fx["q_pub"]["id"]].get("textbook_source")
        assert pub_tb is not None, f"{label} dropped public textbook_source"
        assert set(pub_tb.keys()).issubset(_ALLOWED_TB_KEYS)
        assert pub_tb["file_name"] == "public_lesson.pdf"
        assert pub_tb["snippet"] == "PUBLIC_OK_SNIPPET"
        raw_text = json.dumps(payload, ensure_ascii=False)
        for forbidden in (
            "secret_teacher.pdf",
            "TOP_SECRET_",
            "SECRET_ANS",
            "SECRET_TOKEN",
            "DROP_ME_",
            "DROP_NESTED",
            "image_url",
            "page_image_url",
            "/internal/",
        ):
            assert forbidden not in raw_text, f"{label} leaked {forbidden!r}"

    # Teacher view still keeps sanitized teacher_only metadata (check_visibility=False)
    t_asgs = assignment_service.list_teacher_assignments(env["t_id"], env["course_id"], class_id=env["class_id"])
    t_item = next(x for x in t_asgs if x["id"] == asg["id"])
    t_by_id = {q["id"]: q for q in t_item["questions"]}
    t_tb_m = t_by_id[fx["q_m"]["id"]].get("textbook_source")
    assert t_tb_m is not None and t_tb_m["snippet"] == "TOP_SECRET_M_SNIPPET"
    assert set(t_tb_m.keys()).issubset(_ALLOWED_TB_KEYS)
    assert "SECRET_ANS" not in json.dumps(t_tb_m, ensure_ascii=False)


def test_n02_sanitize_textbook_source_covers_bare_legacy_storage_and_malformed():
    client = TestClient(app)
    env = _setup_course_env(client)
    fx = _seed_materials_and_questions(env)
    sid = env["subject_id"]
    mat_secret_id = fx["mat_secret"]["id"]

    # Bare doc_id, case-insensitive, forward/backslash paths, bare material_id
    for raw in (
        {"doc_id": "secret_teacher.pdf", "snippet": "S1"},
        {"doc_id": "SECRET_TEACHER.PDF", "snippet": "S2"},
        {"doc_id": "nested/dir/secret_teacher.pdf", "snippet": "S3"},
        {"doc_id": r"C:\courses\secret_teacher.pdf", "snippet": "S4"},
        {"doc_id": mat_secret_id, "snippet": "S5"},
        {"doc_id": f"m:{mat_secret_id}", "file_name": "safe.pdf", "snippet": "S6"},
        {"doc_id": "f:secret_teacher.pdf", "snippet": "S7"},
        # Legacy fields hiding a teacher_only reference
        {"doc_id": "public_copy.pdf", "source": "secret_teacher.pdf", "snippet": "S8"},
        {"doc_id": "public_copy.pdf", "filename": "secret_teacher.pdf", "snippet": "S9"},
        {"doc_id": "public_copy.pdf", "storage_path": "/srv/data/secret_teacher.pdf", "snippet": "S10"},
        {"doc_id": "public_copy.pdf", "material_id": mat_secret_id, "snippet": "S11"},
        {"doc_id": "public_copy.pdf", "page_image_url": f"/api/pages/m:{mat_secret_id}/page/1.webp", "snippet": "S12"},
        {"doc_id": "public_copy.pdf", "image_url": "/api/pages/secret_teacher.pdf/1.webp", "snippet": "S13"},
        # Deleted material reference (fail-closed)
        {"doc_id": "m:mat_deleted_999", "file_name": "public_lesson.pdf", "snippet": "S14"},
        {"doc_id": "public_lesson.pdf", "material_id": "mat_deleted_999", "snippet": "S15"},
        # Malformed field holding secret id
        {"doc_id": ["secret_teacher.pdf"], "snippet": "S16"},
    ):
        assert (
            learning_data.sanitize_textbook_source(
                raw, subject_id=sid, viewer_user_id=env["s1_id"], check_visibility=True
            )
            is None
        ), f"Should hide {raw!r}"

    # Match against course_materials.storage_path when present
    real_list_materials = td.list_materials

    def _list_with_storage_path(course_id: str, include_teacher_only: bool = True):
        rows = real_list_materials(course_id, include_teacher_only=include_teacher_only)
        for r in rows:
            if r["id"] == mat_secret_id:
                r["storage_path"] = "/vault/teacher_only/hidden_path_009.pdf"
        return rows

    with mock.patch.object(td, "list_materials", side_effect=_list_with_storage_path):
        for raw in (
            {"doc_id": "hidden_path_009.pdf", "snippet": "SP1"},
            {"doc_id": "/vault/teacher_only/hidden_path_009.pdf", "snippet": "SP2"},
            {"file_name": "hidden_path_009.pdf", "snippet": "SP3"},
            {"doc_id": "safe.pdf", "file_path": "/vault/teacher_only/hidden_path_009.pdf", "snippet": "SP4"},
        ):
            assert (
                learning_data.sanitize_textbook_source(
                    raw, subject_id=sid, viewer_user_id=env["s1_id"], check_visibility=True
                )
                is None
            ), f"Should hide storage_path match {raw!r}"

    # check_visibility=True with missing subject_id must fail-closed
    assert (
        learning_data.sanitize_textbook_source(
            {"doc_id": "secret_teacher.pdf", "snippet": "NO_SUBJ"},
            subject_id=None,
            viewer_user_id=env["s1_id"],
            check_visibility=True,
        )
        is None
    )

    # Malformed JSON / non-dict values
    for bad in ("{bad", "[1,2]", '"str"', "123", "null", "", None, 123, ["a"]):
        assert (
            learning_data.sanitize_textbook_source(
                bad, subject_id=sid, viewer_user_id=env["s1_id"], check_visibility=True
            )
            is None
        )

    # Public material stays visible and strips non-whitelisted fields
    pub_clean = learning_data.sanitize_textbook_source(
        {
            "doc_id": f"m:{fx['mat_public']['id']}",
            "file_name": "public_lesson.pdf",
            "page": 0,
            "display_page": 1,
            "snippet": "PUBLIC_OK",
            "answer": "NO",
            "path": "/secret/path",
            "secret": "NO",
            "image_url": "/should/strip.webp",
            "page_image_url": "/should/strip2.webp",
            "nested": {"x": 1},
        },
        subject_id=sid,
        viewer_user_id=env["s1_id"],
        check_visibility=True,
    )
    assert pub_clean == {
        "doc_id": f"m:{fx['mat_public']['id']}",
        "file_name": "public_lesson.pdf",
        "page": 0,
        "display_page": 1,
        "snippet": "PUBLIC_OK",
    }

    # Teacher still sees teacher_only material (sanitized)
    teacher_clean = learning_data.sanitize_textbook_source(
        {
            "doc_id": "secret_teacher.pdf",
            "snippet": "TEACHER_OK",
            "answer": "STRIP_EVEN_FOR_TEACHER",
        },
        subject_id=sid,
        viewer_user_id=env["t_id"],
        check_visibility=True,
    )
    assert teacher_clean == {"doc_id": "secret_teacher.pdf", "snippet": "TEACHER_OK"}


def test_n02_quiz_service_and_paper_builder_student_paths_hide_teacher_only_tb():
    client = TestClient(app)
    env = _setup_course_env(client)
    fx = _seed_materials_and_questions(env)
    sid = env["subject_id"]

    # get_question_public defaults to fail-closed check_visibility=True
    for sqid in fx["secret_qids"]:
        assert quiz_service.get_question_public(sqid).get("textbook_source") is None
        assert (
            quiz_service.get_question_public(sqid, viewer_user_id=env["s1_id"], check_visibility=True).get(
                "textbook_source"
            )
            is None
        )
    # Teacher with check_visibility=False keeps sanitized textbook_source
    t_q = quiz_service.get_question_public(fx["q_m"]["id"], viewer_user_id=env["t_id"], check_visibility=False)
    assert t_q.get("textbook_source") is not None and t_q["textbook_source"]["snippet"] == "TOP_SECRET_M_SNIPPET"
    assert set(t_q["textbook_source"].keys()).issubset(_ALLOWED_TB_KEYS)

    # get_questions_public_map defaults to fail-closed check_visibility=True
    qmap_default = quiz_service.get_questions_public_map(fx["all_qids"])
    qmap_stu = quiz_service.get_questions_public_map(fx["all_qids"], viewer_user_id=env["s1_id"], check_visibility=True)
    # Without viewer_user_id on an owned course subject, fail-closed hides ALL course textbook_source
    for qid in fx["all_qids"]:
        assert qmap_default[qid].get("textbook_source") is None
    # Authenticated class member sees public textbook_source, never teacher_only
    for sqid in fx["secret_qids"]:
        assert qmap_stu[sqid].get("textbook_source") is None
    assert qmap_stu[fx["q_pub"]["id"]].get("textbook_source") is not None

    # questions_by_turns fails closed even when user_id is None
    by_turn_anon = quiz_service.questions_by_turns([fx["turn_id"]], user_id=None)
    items_anon = {q["id"]: q for q in by_turn_anon[fx["turn_id"]]}
    for qid in fx["all_qids"]:
        assert items_anon[qid].get("textbook_source") is None
    by_turn_stu = quiz_service.questions_by_turns([fx["turn_id"]], user_id=env["s1_id"])
    items_stu = {q["id"]: q for q in by_turn_stu[fx["turn_id"]]}
    for sqid in fx["secret_qids"]:
        assert items_stu[sqid].get("textbook_source") is None
    assert items_stu[fx["q_pub"]["id"]].get("textbook_source") is not None

    # list_questions_for_point
    pt_items = {q["id"]: q for q in quiz_service.list_questions_for_point(sid, fx["kp"], user_id=env["s1_id"])}
    for sqid in fx["secret_qids"]:
        assert pt_items[sqid].get("textbook_source") is None
    assert pt_items[fx["q_pub"]["id"]].get("textbook_source") is not None

    # list_practice_questions
    prac = quiz_service.list_practice_questions(sid, env["s1_id"], kp_id=fx["kp_id"])
    prac_items = {q["id"]: q for q in prac["questions"]}
    for sqid in fx["secret_qids"]:
        assert prac_items[sqid].get("textbook_source") is None
    assert prac_items[fx["q_pub"]["id"]].get("textbook_source") is not None

    # list_wrong_questions + get_wrong_question_detail
    for idx, qid in enumerate(fx["all_qids"]):
        res = quiz_service.submit_attempt(env["s1_id"], qid, "B", client_token=f"n02-w-{idx}-{env['sfx']}")
        assert res["is_correct"] is False
    wrongs = {w["question_id"]: w for w in quiz_service.list_wrong_questions(env["s1_id"], sid)}
    for sqid in fx["secret_qids"]:
        assert wrongs[sqid].get("textbook_source") is None
    assert wrongs[fx["q_pub"]["id"]].get("textbook_source") is not None

    detail = quiz_service.get_wrong_question_detail(env["s1_id"], fx["q_bare"]["id"])
    assert detail.get("textbook_source") is None
    assert "TOP_SECRET_" not in json.dumps(detail, ensure_ascii=False)
    assert "secret_teacher.pdf" not in json.dumps(detail, ensure_ascii=False)

    # paper_builder.build_preview + HTTP endpoint (accessible to student via require_subject_read)
    preview_anon = paper_builder.build_preview(sid, count=10)
    prev_anon_by_id = {q["id"]: q for q in preview_anon["items"]}
    for qid in fx["all_qids"]:
        assert prev_anon_by_id[qid].get("textbook_source") is None

    preview_stu = paper_builder.build_preview(sid, count=10, viewer_user_id=env["s1_id"])
    prev_stu_by_id = {q["id"]: q for q in preview_stu["items"]}
    for sqid in fx["secret_qids"]:
        assert prev_stu_by_id[sqid].get("textbook_source") is None
    assert prev_stu_by_id[fx["q_pub"]["id"]].get("textbook_source") is not None

    r_prev = client.post(
        "/api/quiz/paper/preview",
        headers=env["h_s1"],
        json={"subject_id": sid, "count": 10},
    )
    assert r_prev.status_code == 200, r_prev.text
    http_prev = {q["id"]: q for q in r_prev.json()["data"]["items"]}
    for sqid in fx["secret_qids"]:
        assert http_prev[sqid].get("textbook_source") is None


# =====================================================================
# Part 2: N-05 (teacher deadline synchronization & rollback)
# =====================================================================


def _make_quiz_q(subject_id: str, tag: str) -> dict:
    return quiz_service.persist_questions(
        subject_id=subject_id,
        knowledge_point_name="截止日考点",
        source="knowledge_base",
        questions=[
            {
                "type": "single_choice",
                "question": f"题 {tag}?",
                "options": ["A", "B", "C", "D"],
                "answer": "A",
                "explanation": "选 A",
            }
        ],
    )[0]


def test_n05_early_then_late_and_late_then_early_assignments():
    client = TestClient(app)
    env = _setup_course_env(client)
    sid = env["subject_id"]
    q1 = _make_quiz_q(sid, f"el1_{env['sfx']}")
    q2 = _make_quiz_q(sid, f"el2_{env['sfx']}")
    d_early = (date.today() + timedelta(days=3)).isoformat()
    d_late = (date.today() + timedelta(days=10)).isoformat()

    # Scenario 1 & 2: early then late
    a1 = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="早截止", question_ids=[q1["id"]], due_date=d_early,
    )
    a2 = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="晚截止", question_ids=[q2["id"]], due_date=d_late,
    )
    assignment_service.publish(env["t_id"], a1["id"])
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_early

    assignment_service.publish(env["t_id"], a2["id"])
    assert td.get_assignment(a2["id"])["status"] == "published"
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_early
    assert len(learning_service.find_teacher_tasks(env["s1_id"], a1["id"])) == 1
    assert len(learning_service.find_teacher_tasks(env["s1_id"], a2["id"])) == 1

    # Scenario 3: late then early on another course
    c2 = client.post("/api/teacher/courses", headers=env["h_t"], json={"title": f"晚到早_{env['sfx']}"}).json()["data"]
    k2 = client.post(f"/api/teacher/courses/{c2['id']}/classes", headers=env["h_t"], json={"name": "二班"}).json()["data"]
    client.post("/api/student/courses/join", headers=env["h_s1"], json={"code": k2["join_code"]})
    q3 = _make_quiz_q(c2["subject_id"], f"le1_{env['sfx']}")
    q4 = _make_quiz_q(c2["subject_id"], f"le2_{env['sfx']}")
    b_late = assignment_service.create_assignment(
        env["t_id"], c2["id"], class_id=k2["id"],
        title="先晚", question_ids=[q3["id"]], due_date=d_late,
    )
    b_early = assignment_service.create_assignment(
        env["t_id"], c2["id"], class_id=k2["id"],
        title="后早", question_ids=[q4["id"]], due_date=d_early,
    )
    assignment_service.publish(env["t_id"], b_late["id"])
    assert plan_adjustment.get_constraints(env["s1_id"], c2["subject_id"])["teacher_deadline"] == d_late
    assignment_service.publish(env["t_id"], b_early["id"])
    assert plan_adjustment.get_constraints(env["s1_id"], c2["subject_id"])["teacher_deadline"] == d_early


def test_n05_student_set_constraints_still_rejects_extending_teacher_deadline():
    client = TestClient(app)
    env = _setup_course_env(client)
    sid = env["subject_id"]
    q1 = _make_quiz_q(sid, f"prot_{env['sfx']}")
    d1 = (date.today() + timedelta(days=4)).isoformat()
    d_personal = (date.today() + timedelta(days=20)).isoformat()
    d_later = (date.today() + timedelta(days=15)).isoformat()

    asg = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="受保护截止", question_ids=[q1["id"]], due_date=d1,
    )
    assignment_service.publish(env["t_id"], asg["id"])

    plan_adjustment.set_constraints(
        env["s1_id"], sid, deadline=d_personal, daily_minutes=45, auto_adjust=True
    )
    c = plan_adjustment.get_constraints(env["s1_id"], sid)
    assert c["teacher_deadline"] == d1
    assert c["effective_deadline"] == d1
    assert c["deadline"] == d_personal
    assert c["daily_minutes"] == 45
    assert c["auto_adjust"] is True

    with pytest.raises(PlanAdjustmentError) as exc:
        plan_adjustment.set_constraints(env["s1_id"], sid, teacher_deadline=d_later)
    assert exc.value.error_type == "invalid_request"

    r_http = client.put(
        "/api/plan/constraints",
        headers=env["h_s1"],
        json={"subject_id": sid, "teacher_deadline": d_later},
    )
    assert r_http.status_code == 400, r_http.text
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d1


def test_n05_targeted_publish_failure_does_not_pollute_teacher_deadline():
    client = TestClient(app)
    env = _setup_course_env(client)
    sid = env["subject_id"]
    q1 = _make_quiz_q(sid, f"pf_{env['sfx']}")
    d_fail = (date.today() + timedelta(days=2)).isoformat()
    d_existing = (date.today() + timedelta(days=10)).isoformat()
    d_personal = (date.today() + timedelta(days=30)).isoformat()

    # Sub-case 4a: Student s1 has personal settings only, s2 has no constraints row at all
    plan_adjustment.set_constraints(
        env["s1_id"], sid, deadline=d_personal, daily_minutes=50, auto_adjust=True
    )
    asg_fail = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="部分失败无残留", question_ids=[q1["id"]], due_date=d_fail,
        target_student_ids=[env["s1_id"], env["s2_id"]],
    )
    real_create = learning_service.create_teacher_task

    def _fail_s2(user_id, *args, **kwargs):
        if user_id == env["s2_id"]:
            return None
        return real_create(user_id, *args, **kwargs)

    with mock.patch.object(learning_service, "create_teacher_task", side_effect=_fail_s2):
        with pytest.raises(TeachingError):
            assignment_service.publish(env["t_id"], asg_fail["id"])

    assert td.get_assignment(asg_fail["id"])["status"] == "draft"
    assert learning_service.find_teacher_tasks(env["s1_id"], asg_fail["id"]) == []
    c1 = plan_adjustment.get_constraints(env["s1_id"], sid)
    assert c1["teacher_deadline"] is None
    assert c1["deadline"] == d_personal
    assert c1["daily_minutes"] == 50
    assert c1["auto_adjust"] is True
    c2 = plan_adjustment.get_constraints(env["s2_id"], sid)
    assert c2["teacher_deadline"] is None
    assert c2["configured"] is False

    # Sub-case 4b: Existing active assignment (+10d), failing tighter assignment (+2d) must not override
    asg_base = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="既有作业", question_ids=[q1["id"]], due_date=d_existing,
        target_student_ids=[env["s1_id"], env["s2_id"]],
    )
    assignment_service.publish(env["t_id"], asg_base["id"])
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_existing

    with mock.patch.object(learning_service, "create_teacher_task", side_effect=_fail_s2):
        with pytest.raises(TeachingError):
            assignment_service.publish(env["t_id"], asg_fail["id"])

    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_existing
    assert plan_adjustment.get_constraints(env["s2_id"], sid)["teacher_deadline"] == d_existing

    # Scenario 5: Recovery retry succeeds with zero duplicates & accurate deadline
    res = assignment_service.publish(env["t_id"], asg_fail["id"])
    assert res["assignment"]["status"] == "published"
    assert len(res["created"]) == 2
    assert res["failed"] == []
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_fail
    assert plan_adjustment.get_constraints(env["s2_id"], sid)["teacher_deadline"] == d_fail

    # Re-publish is idempotent
    res_again = assignment_service.publish(env["t_id"], asg_fail["id"])
    assert res_again["already_published"] is True
    assert len(learning_service.find_teacher_tasks(env["s1_id"], asg_fail["id"])) == 1
    assert len(learning_service.find_teacher_tasks(env["s2_id"], asg_fail["id"])) == 1

    # mark_assignment_published failure also does not pollute teacher_deadline
    d_tightest = (date.today() + timedelta(days=1)).isoformat()
    asg_mark_fail = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="发布标记失败", question_ids=[q1["id"]], due_date=d_tightest,
        target_student_ids=[env["s1_id"], env["s2_id"]],
    )
    with mock.patch.object(td, "mark_assignment_published", side_effect=RuntimeError("db write fail")):
        with pytest.raises(RuntimeError, match="db write fail"):
            assignment_service.publish(env["t_id"], asg_mark_fail["id"])

    assert td.get_assignment(asg_mark_fail["id"])["status"] == "draft"
    assert learning_service.find_teacher_tasks(env["s1_id"], asg_mark_fail["id"]) == []
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_fail

    assignment_service.publish(env["t_id"], asg_mark_fail["id"])
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_tightest
    assert len(learning_service.find_teacher_tasks(env["s1_id"], asg_mark_fail["id"])) == 1


def test_n05_closed_and_completed_assignments_release_deadline_and_preserve_personal():
    client = TestClient(app)
    env = _setup_course_env(client)
    sid = env["subject_id"]
    q1 = _make_quiz_q(sid, f"rel1_{env['sfx']}")
    d1 = (date.today() + timedelta(days=2)).isoformat()
    d2 = (date.today() + timedelta(days=7)).isoformat()
    d3 = (date.today() + timedelta(days=14)).isoformat()
    d_personal = (date.today() + timedelta(days=30)).isoformat()

    plan_adjustment.set_constraints(
        env["s1_id"], sid, deadline=d_personal, daily_minutes=45, auto_adjust=True
    )
    a1 = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="作业1", question_ids=[q1["id"]], due_date=d1,
        target_student_ids=[env["s1_id"]],
    )
    a2 = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="作业2", question_ids=[q1["id"]], due_date=d2,
        target_student_ids=[env["s1_id"]],
    )
    a3 = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="作业3", question_ids=[q1["id"]], due_date=d3,
        target_student_ids=[env["s1_id"]],
    )
    assignment_service.publish(env["t_id"], a1["id"])
    assignment_service.publish(env["t_id"], a2["id"])
    assignment_service.publish(env["t_id"], a3["id"])
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d1

    # Close a1 -> relaxes to a2 (d2)
    assignment_service.close_assignment(env["t_id"], a1["id"])
    c = plan_adjustment.get_constraints(env["s1_id"], sid)
    assert c["teacher_deadline"] == d2
    assert c["deadline"] == d_personal and c["daily_minutes"] == 45 and c["auto_adjust"] is True

    # Complete a2 via assignment_service.complete_assignment_task -> relaxes to a3 (d3)
    t2 = learning_service.find_teacher_tasks(env["s1_id"], a2["id"])[0]["id"]
    quiz_service.submit_attempt(env["s1_id"], q1["id"], "A", source_task_id=t2, client_token=f"c2-{env['sfx']}")
    assignment_service.complete_assignment_task(env["s1_id"], a2["id"])
    c = plan_adjustment.get_constraints(env["s1_id"], sid)
    assert c["teacher_deadline"] == d3
    assert c["deadline"] == d_personal and c["daily_minutes"] == 45 and c["auto_adjust"] is True

    # Complete a3 directly via learning_service.complete_task + sync helper -> releases to None
    t3 = learning_service.find_teacher_tasks(env["s1_id"], a3["id"])[0]["id"]
    quiz_service.submit_attempt(env["s1_id"], q1["id"], "A", source_task_id=t3, client_token=f"c3-{env['sfx']}")
    learning_service.complete_task(env["s1_id"], t3)
    plan_adjustment.sync_teacher_deadline_from_assignments(env["s1_id"], sid)
    c = plan_adjustment.get_constraints(env["s1_id"], sid)
    assert c["teacher_deadline"] is None
    assert c["effective_deadline"] == d_personal
    assert c["deadline"] == d_personal and c["daily_minutes"] == 45 and c["auto_adjust"] is True


def test_n05_manual_teacher_deadline_not_loosened_by_later_assignment():
    client = TestClient(app)
    env = _setup_course_env(client)
    sid = env["subject_id"]
    q1 = _make_quiz_q(sid, f"man_{env['sfx']}")
    d_manual = (date.today() + timedelta(days=4)).isoformat()
    d_later = (date.today() + timedelta(days=18)).isoformat()

    plan_adjustment.set_constraints(env["s1_id"], sid, teacher_deadline=d_manual)
    asg = assignment_service.create_assignment(
        env["t_id"], env["course_id"], class_id=env["class_id"],
        title="较晚作业", question_ids=[q1["id"]], due_date=d_later,
        target_student_ids=[env["s1_id"]],
    )
    assignment_service.publish(env["t_id"], asg["id"])
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_manual

    # Even after closing the later assignment, the manual teacher_deadline remains
    assignment_service.close_assignment(env["t_id"], asg["id"])
    assert plan_adjustment.get_constraints(env["s1_id"], sid)["teacher_deadline"] == d_manual
