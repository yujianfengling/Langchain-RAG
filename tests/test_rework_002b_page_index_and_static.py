"""Rework Batch 002-B TDD regression tests.

Covers:
1. P1-02: page_index 1-based contract + additive snippet/has_image fields,
   question_bank_service.list_course_page_index_pages (1-based -> 0-based page + 1-based display_page),
   review_plan_service.find_textbook_sources (reads 'page' and 'page_image_url', converts cleanly).
2. P2-13: api/app.py _spa_fallback serves real static files inside frontend/dist (e.g. /vite.svg)
   with proper MIME types, rejects path traversal and escaping symlinks, and preserves SPA fallback + /api/* 404.
3. 002-A.1 Extra A: review_plan_service.publish_review_plan_as_assignment never silently ignores
   changed parameters when reusing an existing draft assignment:
   - identical params -> safely reuse draft and retry publish
   - changed params + leftover > 0 in learning.db -> refuse with TeachingError('conflict')
   - changed params + leftover == 0 -> atomically update draft via td.update_assignment_atomic then publish
"""

from __future__ import annotations

import asyncio
import inspect
import os
import uuid
from pathlib import Path

import fitz
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from api import app as app_module
from api.app import app
from config import path_config
from services import (
    agent_runtime,
    assignment_service,
    auth_service,
    conversation_service,
    learning_data,
    learning_memory,
    learning_service,
    mastery_service,
    page_index,
    plan_adjustment,
    question_bank_service,
    quiz_service,
    review_plan_service,
    subject_service,
    teaching_data as td,
    teaching_service,
    user_profiler,
)
from services.teaching_data import TeachingError


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    """Isolate all SQLite DBs and subject/page_index directories to tmp_path."""
    data_dir = str(tmp_path)
    subjects_dir = tmp_path / "subjects"
    subjects_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setenv("EDU_DATA_DIR", data_dir)
    monkeypatch.setattr(path_config, "get_data_dir", lambda: tmp_path)
    monkeypatch.setattr(path_config, "get_subjects_dir", lambda: subjects_dir)
    monkeypatch.setattr(page_index, "get_data_dir", lambda: tmp_path)
    monkeypatch.setattr(page_index, "get_subjects_dir", lambda: subjects_dir)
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


def _make_two_page_pdf(subject_id: str, filename: str = "algebra_guide.pdf") -> Path:
    subject_dir = page_index.get_subjects_dir() / subject_id
    subject_dir.mkdir(parents=True, exist_ok=True)
    pdf_path = subject_dir / filename
    doc = fitz.open()
    p1 = doc.new_page()
    p1.insert_text((72, 72), "UNIQUE_P1_ALPHA linear equation basics " + ("A" * 240))
    p2 = doc.new_page()
    p2.insert_text((72, 72), "UNIQUE_P2_BETA bracket expansion rule")
    doc.save(str(pdf_path))
    doc.close()
    return pdf_path


def _setup_course_with_review_plan():
    sfx = uuid.uuid4().hex[:8]
    teacher = auth_service.register_user(f"r002b_t_{sfx}", "Pass12345!", display_name="陈老师")
    t_id = teacher["id"]
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    tok_t = auth_service.create_session(t_id)["token"]

    students = []
    for idx in range(1, 4):
        u = auth_service.register_user(f"r002b_s{idx}_{sfx}", "Pass12345!", display_name=f"学生{idx}")
        students.append(u["id"])
    s1, s2, s3 = students

    course = teaching_service.create_course(t_id, f"002B课程_{sfx}")
    course_id, subject_id = course["id"], course["subject_id"]
    klass = teaching_service.create_class(t_id, course_id, "一班")
    class_id = klass["id"]
    for sid in students:
        teaching_service.join_class_by_code(sid, klass["join_code"])

    qs = quiz_service.persist_questions(
        subject_id=subject_id,
        knowledge_point_name="去括号法则",
        source="knowledge_base",
        questions=[
            {
                "type": "single_choice",
                "question": f"-(a-b) = ? [{sfx}]",
                "options": ["-a+b", "-a-b", "a-b", "a+b"],
                "answer": "A",
                "explanation": "去括号变号",
                "full_score": 2.0,
            },
            {
                "type": "single_choice",
                "question": f"-(x+y) = ? [{sfx}]",
                "options": ["-x-y", "-x+y", "x-y", "x+y"],
                "answer": "A",
                "explanation": "去括号变号",
                "full_score": 2.0,
            },
        ],
    )

    diag_asg = assignment_service.create_assignment(
        t_id,
        course_id,
        class_id=class_id,
        title="诊断测",
        question_ids=[qs[0]["id"], qs[1]["id"]],
    )
    assignment_service.publish(t_id, diag_asg["id"])
    t1 = learning_service.find_teacher_tasks(s1, diag_asg["id"])[0]["id"]
    quiz_service.submit_attempt(s1, qs[0]["id"], "B", source_task_id=t1, client_token=f"b1_{sfx}")
    quiz_service.submit_attempt(s1, qs[1]["id"], "B", source_task_id=t1, client_token=f"b2_{sfx}")

    # budget=1 -> q1 is in priority_items, q2 is in deferred_items
    rp = review_plan_service.generate_review_plan(
        t_id, class_id, assignment_id=diag_asg["id"], strategy="common", budget=1
    )
    priority_qids = [it["question_id"] for it in rp["plan"]["priority_items"]]
    deferred_qids = [it["question_id"] for it in rp["plan"]["deferred_items"]]
    assert len(priority_qids) == 1 and len(deferred_qids) == 1

    return {
        "sfx": sfx,
        "t_id": t_id,
        "tok_t": tok_t,
        "s1": s1,
        "s2": s2,
        "s3": s3,
        "course_id": course_id,
        "subject_id": subject_id,
        "class_id": class_id,
        "rp": rp,
        "priority_qids": priority_qids,
        "deferred_qids": deferred_qids,
    }


# =====================================================================
# P1-02: page_index contract, question_bank_service, review_plan_service
# =====================================================================


def test_p1_02_page_index_1based_contract_and_additive_fields():
    subject_id = f"pg002b_{uuid.uuid4().hex[:8]}"
    pdf_path = _make_two_page_pdf(subject_id)
    built = page_index.build_document_page_index(subject_id, pdf_path)
    assert built["ok"] is True and built["indexed"] == 2

    # Docstring must accurately state 1-based page numbers
    doc = inspect.getdoc(page_index.list_page_texts) or ""
    assert "1 基页码" in doc and "0 基页码" not in doc

    listing = page_index.list_document_pages(subject_id, f"f:{pdf_path.name}")
    pages = listing["pages"]
    assert [p["page"] for p in pages] == [1, 2]
    # Non-breaking additive fields required by TextbookPageDrawer fallback
    assert "snippet" in pages[0] and "UNIQUE_P1_ALPHA" in pages[0]["snippet"]
    assert len(pages[0]["snippet"]) <= 200
    assert pages[0]["has_image"] is False
    assert "snippet" in pages[1] and "UNIQUE_P2_BETA" in pages[1]["snippet"]
    assert pages[1]["has_image"] is False

    # Rendering page 1 on demand sets image_path -> has_image becomes True
    img_path = page_index.get_page_image(subject_id, f"f:{pdf_path.name}", 1)
    assert img_path and Path(img_path).is_file()
    assert page_index.get_page_image(subject_id, f"f:{pdf_path.name}", 0) is None
    listing_after = page_index.list_document_pages(subject_id, f"f:{pdf_path.name}")
    assert listing_after["pages"][0]["has_image"] is True
    assert listing_after["pages"][1]["has_image"] is False


def test_p1_02_question_bank_page_index_pages_conversion():
    sfx = uuid.uuid4().hex[:8]
    teacher = auth_service.register_user(f"qb002b_t_{sfx}", "Pass12345!", display_name="赵老师")
    t_id = teacher["id"]
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    tok_t = auth_service.create_session(t_id)["token"]
    course = teaching_service.create_course(t_id, f"页码测试课_{sfx}")
    course_id, subject_id = course["id"], course["subject_id"]

    pdf_path = _make_two_page_pdf(subject_id)
    page_index.build_document_page_index(subject_id, pdf_path)

    res = question_bank_service.list_course_page_index_pages(t_id, course_id)
    assert len(res["documents"]) == 1
    pages = res["documents"][0]["pages"]
    assert [(p["page"], p["display_page"]) for p in pages] == [(0, 1), (1, 2)]
    assert "UNIQUE_P1_ALPHA" in pages[0]["snippet"]
    assert "UNIQUE_P2_BETA" in pages[1]["snippet"]

    client = TestClient(app)
    http_res = client.get(
        f"/api/teacher/courses/{course_id}/page-index-pages",
        headers={"X-User-Token": tok_t},
    )
    assert http_res.status_code == 200
    http_pages = http_res.json()["data"]["documents"][0]["pages"]
    assert [(p["page"], p["display_page"]) for p in http_pages] == [(0, 1), (1, 2)]


def test_p1_02_review_plan_find_textbook_sources_conversion(monkeypatch):
    subject_id = f"rp002b_{uuid.uuid4().hex[:8]}"
    pdf_path = _make_two_page_pdf(subject_id)
    page_index.build_document_page_index(subject_id, pdf_path)

    hits_p2 = review_plan_service.find_textbook_sources(subject_id, "bracket expansion", limit=3)
    assert len(hits_p2) == 1
    assert hits_p2[0]["doc_id"] == f"f:{pdf_path.name}"
    assert hits_p2[0]["file_name"] == pdf_path.name
    assert hits_p2[0]["page"] == 1
    assert hits_p2[0]["display_page"] == 2
    assert "bracket expansion" in hits_p2[0]["snippet"].lower()
    assert hits_p2[0]["image_url"] == page_index.page_image_url(subject_id, f"f:{pdf_path.name}", 2)

    hits_p1 = review_plan_service.find_textbook_sources(subject_id, "linear equation", limit=3)
    assert len(hits_p1) == 1
    assert hits_p1[0]["page"] == 0
    assert hits_p1[0]["display_page"] == 1

    # Invalid page values from search_pages are skipped cleanly
    monkeypatch.setattr(
        page_index,
        "search_pages",
        lambda sid, kw, top_k=3: [
            {"doc_id": "f:bad.pdf", "file_name": "bad.pdf", "page": None, "snippet": "x", "page_image_url": "/u0"},
            {"doc_id": "f:bad.pdf", "file_name": "bad.pdf", "page": 0, "snippet": "x", "page_image_url": "/u1"},
            {"doc_id": "f:bad.pdf", "file_name": "bad.pdf", "page": -2, "snippet": "x", "page_image_url": "/u2"},
            {"doc_id": "f:bad.pdf", "file_name": "bad.pdf", "page": True, "snippet": "x", "page_image_url": "/u3"},
            {"doc_id": "f:bad.pdf", "file_name": "bad.pdf", "page": "abc", "snippet": "x", "page_image_url": "/u4"},
            {"doc_id": "f:ok.pdf", "file_name": "ok.pdf", "page": 3, "snippet": "ok", "page_image_url": "/u5"},
        ],
    )
    filtered = review_plan_service.find_textbook_sources(subject_id, "anything", limit=10)
    assert len(filtered) == 1
    assert filtered[0]["page"] == 2 and filtered[0]["display_page"] == 3 and filtered[0]["image_url"] == "/u5"


# =====================================================================
# P2-13: api/app.py _spa_fallback serves dist root static files safely
# =====================================================================


def test_p2_13_spa_fallback_serves_vite_svg_and_preserves_spa_and_404():
    dist_dir = Path(__file__).resolve().parent.parent / "frontend" / "dist"
    vite_svg = dist_dir / "vite.svg"
    index_html = dist_dir / "index.html"
    assert vite_svg.is_file(), "frontend/dist/vite.svg must exist for this check"
    assert index_html.is_file(), "frontend/dist/index.html must exist for this check"

    client = TestClient(app)

    svg_res = client.get("/vite.svg")
    assert svg_res.status_code == 200
    assert svg_res.headers.get("content-type", "").startswith("image/svg+xml"), (
        f"Expected image/svg+xml, got {svg_res.headers.get('content-type')}"
    )
    assert svg_res.content == vite_svg.read_bytes(), (
        f"Expected {len(vite_svg.read_bytes())}B vite.svg, got {len(svg_res.content)}B"
    )

    for spa_route in ("/student", "/teacher", "/teacher/courses/demo-id"):
        r = client.get(spa_route)
        assert r.status_code == 200
        assert "text/html" in r.headers.get("content-type", "")
        assert r.content == index_html.read_bytes()

    assert client.get("/api/definitely-missing-route").status_code == 404


def test_p2_13_spa_fallback_blocks_traversal_and_escaping_symlink(tmp_path):
    # Locate the registered _spa_fallback endpoint function directly
    spa_fn = None
    for route in app.routes:
        if getattr(route, "name", None) == "_spa_fallback":
            spa_fn = route.endpoint
            break
    assert spa_fn is not None, "_spa_fallback route must be registered when frontend/dist exists"

    for bad_path in (
        "../pyproject.toml",
        "..\\pyproject.toml",
        "assets/../../pyproject.toml",
        "/etc/passwd",
        "C:/Windows/win.ini",
        "vite.svg\x00.html",
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(spa_fn(bad_path))
        assert exc.value.status_code == 404, f"Expected 404 for {bad_path!r}, got {exc.value.status_code}"

    # Verify symlink / resolved-path escaping _DIST_DIR is rejected
    fake_dist = tmp_path / "fake_dist"
    fake_dist.mkdir()
    (fake_dist / "index.html").write_text("<html>ok</html>", encoding="utf-8")
    outside_secret = tmp_path / "secret.txt"
    outside_secret.write_text("TOP_SECRET", encoding="utf-8")
    link_path = fake_dist / "escape.txt"
    orig_dist = app_module._DIST_DIR
    try:
        app_module._DIST_DIR = fake_dist
        try:
            os.symlink(str(outside_secret), str(link_path))
        except OSError:
            # Windows without symlink privilege: simulate resolve() escaping fake_dist
            orig_resolve = Path.resolve

            def _escape_resolve(self, strict=False):
                if self == fake_dist / "escape.txt":
                    return orig_resolve(outside_secret, strict=strict)
                return orig_resolve(self, strict=strict)

            with pytest.MonkeyPatch.context() as mp:
                mp.setattr(Path, "resolve", _escape_resolve)
                with pytest.raises(HTTPException) as exc:
                    asyncio.run(spa_fn("escape.txt"))
                assert exc.value.status_code == 404
        else:
            with pytest.raises(HTTPException) as exc:
                asyncio.run(spa_fn("escape.txt"))
            assert exc.value.status_code == 404
    finally:
        app_module._DIST_DIR = orig_dist


# =====================================================================
# 002-A.1 Extra A: review_plan_service draft reuse with changed params
# =====================================================================


def _inject_partial_publish_and_cleanup_failure(monkeypatch, fail_student_id: str):
    orig_create = learning_service.create_teacher_task
    orig_get_db = learning_service._get_db

    monkeypatch.setattr(
        learning_service,
        "create_teacher_task",
        lambda uid, sid, **kw: None if uid == fail_student_id else orig_create(uid, sid, **kw),
    )
    monkeypatch.setattr(
        learning_service,
        "delete_orphan_teacher_tasks",
        lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("cleanup failed")),
    )

    class _FailCleanupConn:
        def __init__(self, real):
            self._real = real

        def execute(self, sql, *args, **kwargs):
            if " ".join(sql.split()).upper().startswith("DELETE FROM LEARNING_TASKS"):
                raise RuntimeError("cleanup failed")
            return self._real.execute(sql, *args, **kwargs)

        def __getattr__(self, name):
            return getattr(self._real, name)

    monkeypatch.setattr(learning_service, "_get_db", lambda: _FailCleanupConn(orig_get_db()))
    return orig_create, orig_get_db


def test_extra_a_retry_same_params_reuses_draft_and_succeeds(monkeypatch):
    env = _setup_course_with_review_plan()
    orig_create, orig_get_db = _inject_partial_publish_and_cleanup_failure(monkeypatch, env["s2"])

    with pytest.raises(TeachingError):
        review_plan_service.publish_review_plan_as_assignment(
            env["t_id"],
            env["rp"]["id"],
            title="同参重试补弱",
            due_date="2026-12-30",
            estimated_minutes=25,
            target_student_ids=[env["s1"], env["s2"]],
        )

    monkeypatch.setattr(learning_service, "create_teacher_task", orig_create)
    monkeypatch.setattr(learning_service, "_get_db", orig_get_db)

    draft_before = td.find_assignment_by_review_plan(env["rp"]["id"])
    assert draft_before is not None and draft_before["status"] == "draft"
    assert learning_service.count_teacher_tasks_for_assignment(draft_before["id"]) == 1

    res = review_plan_service.publish_review_plan_as_assignment(
        env["t_id"],
        env["rp"]["id"],
        title="同参重试补弱",
        due_date="2026-12-30",
        estimated_minutes=25,
        target_student_ids=[env["s1"], env["s2"]],
    )
    assert res["assignment"]["id"] == draft_before["id"]
    assert res["assignment"]["status"] == "published"
    assert res["review_plan"]["status"] == "published"
    assert len(learning_service.find_teacher_tasks(env["s1"], draft_before["id"])) == 1
    assert len(learning_service.find_teacher_tasks(env["s2"], draft_before["id"])) == 1
    assert len(learning_service.find_teacher_tasks(env["s3"], draft_before["id"])) == 0


def test_extra_a_retry_changed_params_with_leftover_tasks_refuses_mutation(monkeypatch):
    env = _setup_course_with_review_plan()
    orig_create, orig_get_db = _inject_partial_publish_and_cleanup_failure(monkeypatch, env["s2"])

    with pytest.raises(TeachingError):
        review_plan_service.publish_review_plan_as_assignment(
            env["t_id"],
            env["rp"]["id"],
            title="原补弱作业",
            due_date="2026-12-30",
            estimated_minutes=20,
            include_deferred=False,
            target_student_ids=[env["s1"], env["s2"]],
        )

    monkeypatch.setattr(learning_service, "create_teacher_task", orig_create)
    monkeypatch.setattr(learning_service, "_get_db", orig_get_db)

    draft = td.find_assignment_by_review_plan(env["rp"]["id"])
    assert draft is not None and draft["status"] == "draft"
    assert learning_service.count_teacher_tasks_for_assignment(draft["id"]) == 1

    changed_cases = [
        dict(title="原补弱作业", due_date="2026-12-30", estimated_minutes=20, include_deferred=False, target_student_ids=[env["s3"]]),
        dict(title="改名补弱作业", due_date="2026-12-30", estimated_minutes=20, include_deferred=False, target_student_ids=[env["s1"], env["s2"]]),
        dict(title="原补弱作业", due_date="2026-12-31", estimated_minutes=20, include_deferred=False, target_student_ids=[env["s1"], env["s2"]]),
        dict(title="原补弱作业", due_date="2026-12-30", estimated_minutes=40, include_deferred=False, target_student_ids=[env["s1"], env["s2"]]),
        dict(title="原补弱作业", due_date="2026-12-30", estimated_minutes=20, include_deferred=True, target_student_ids=[env["s1"], env["s2"]]),
    ]

    for kw in changed_cases:
        with pytest.raises(TeachingError) as exc:
            review_plan_service.publish_review_plan_as_assignment(env["t_id"], env["rp"]["id"], **kw)
        assert exc.value.error_type == "conflict", f"Expected conflict for {kw}, got {exc.value.error_type}: {exc.value}"

    # Draft must remain untouched with original [s1, s2] and s3 must have 0 tasks
    draft_after = td.get_assignment(draft["id"])
    assert draft_after["status"] == "draft"
    assert draft_after["title"] == "原补弱作业"
    assert draft_after["due_date"] == "2026-12-30"
    assert draft_after["estimated_minutes"] == 20
    assert draft_after["target_student_ids"] == [env["s1"], env["s2"]]
    assert draft_after["question_ids"] == env["priority_qids"]
    assert learning_service.find_teacher_tasks(env["s3"], draft["id"]) == []


def test_extra_a_retry_changed_params_without_leftover_tasks_updates_draft_atomically():
    env = _setup_course_with_review_plan()

    # Seed an existing draft linked to this review plan with zero tasks in learning.db
    draft = td.create_assignment(
        env["course_id"],
        env["class_id"],
        env["subject_id"],
        created_by=env["t_id"],
        title="旧补弱草稿",
        description="旧描述",
        assign_type="quiz",
        knowledge_points=["去括号法则"],
        due_date="2026-12-30",
        estimated_minutes=20,
        question_ids=env["priority_qids"],
        source_review_plan_id=env["rp"]["id"],
        purpose="remedial",
        target_student_ids=[env["s1"], env["s2"]],
    )
    assert learning_service.count_teacher_tasks_for_assignment(draft["id"]) == 0

    res = review_plan_service.publish_review_plan_as_assignment(
        env["t_id"],
        env["rp"]["id"],
        title="新补弱作业",
        due_date="2026-12-31",
        estimated_minutes=35,
        include_deferred=True,
        target_student_ids=[env["s3"]],
    )
    published = res["assignment"]
    assert published["id"] == draft["id"]
    assert published["status"] == "published"
    assert published["title"] == "新补弱作业"
    assert published["due_date"] == "2026-12-31"
    assert published["estimated_minutes"] == 35
    assert published["target_student_ids"] == [env["s3"]]
    assert published["question_ids"] == env["priority_qids"] + env["deferred_qids"]
    assert res["review_plan"]["status"] == "published"
    assert res["review_plan"]["published_assignment_id"] == draft["id"]

    # Zero duplicate assignments; task created ONLY for s3
    linked = [
        a for a in td.list_assignments(course_id=env["course_id"])
        if a.get("source_review_plan_id") == env["rp"]["id"]
    ]
    assert len(linked) == 1
    assert len(learning_service.find_teacher_tasks(env["s1"], draft["id"])) == 0
    assert len(learning_service.find_teacher_tasks(env["s2"], draft["id"])) == 0
    assert len(learning_service.find_teacher_tasks(env["s3"], draft["id"])) == 1
