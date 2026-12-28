"""Rework Batch 002-C Module A regression tests (N-01, N-03, N-04, N-06).

Strictly isolated to tmp_path so formal data/ is never touched.
"""

from __future__ import annotations

import sqlite3
import threading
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
    class_analytics,
    conversation_service,
    learning_data,
    learning_memory,
    learning_service,
    mastery_service,
    plan_adjustment,
    quiz_service,
    subject_service,
    teaching_data as td,
    user_profiler,
)


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    """Isolate every SQLite DB and data file to tmp_path."""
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


def _mk_user(tag: str, name: str) -> tuple[str, dict[str, str]]:
    username = f"{name}_{tag}"
    u = auth_service.register_user(username, "TestPass123!", display_name=name)
    sess = auth_service.create_session(u["id"])
    return u["id"], {"Authorization": f"Bearer {sess['token']}"}


def _setup_course(tag: str):
    t_id, t_h = _mk_user(tag, "teacher")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="rework002c")
    a_id, a_h = _mk_user(tag, "stuA")
    b_id, b_h = _mk_user(tag, "stuB")
    c_id, c_h = _mk_user(tag, "stuC")
    course = td.create_course(f"Course_{tag}", t_id, f"subj_{tag}")
    klass = td.create_class(course["id"], "Class1", t_id)
    for sid in (a_id, b_id, c_id):
        td.add_member(klass["id"], course["id"], sid)
    qs = quiz_service.persist_questions(
        subject_id=course["subject_id"],
        knowledge_point_name="方程",
        questions=[
            {
                "type": "single_choice",
                "question": f"Q1_{tag}?",
                "options": ["1", "2", "3", "4"],
                "answer": "A",
                "explanation": "A",
                "full_score": 2.0,
            }
        ],
        source="knowledge_base",
    )
    return {
        "tag": tag,
        "t": t_id,
        "t_h": t_h,
        "a": a_id,
        "a_h": a_h,
        "b": b_id,
        "b_h": b_h,
        "c": c_id,
        "c_h": c_h,
        "course": course,
        "klass": klass,
        "subject_id": course["subject_id"],
        "qid": qs[0]["id"],
    }


def _insert_task(
    conn: sqlite3.Connection,
    *,
    task_id: str,
    plan_id: str,
    user_id: str,
    subject_id: str,
    assignment_id: str | None,
    source: str = "teacher_assignment",
    status: str = "TODO",
    planned_date: str | None = None,
    completed_at: str | None = None,
    created_at: str = "2026-12-01T09:00:00",
    title: str = "任务",
    task_type: str = "QUIZ",
    archived_at: str | None = None,
    archive_reason: str | None = None,
) -> None:
    cols = {r[1] for r in conn.execute("PRAGMA table_info(learning_tasks)").fetchall()}
    pd = planned_date if planned_date is not None else date.today().isoformat()
    if "archived_at" in cols and "archive_reason" in cols:
        conn.execute(
            """INSERT INTO learning_tasks
               (id, plan_id, subject_id, user_id, task_type, title, priority, estimated_minutes,
                status, planned_date, original_planned_date, source, assignment_id, completed_at,
                created_at, archived_at, archive_reason)
               VALUES (?,?,?,?,?,?,1,20,?,?,?,?,?,?,?,?,?)""",
            (
                task_id, plan_id, subject_id, user_id, task_type, title,
                status, pd, pd, source, assignment_id, completed_at,
                created_at, archived_at, archive_reason,
            ),
        )
    else:
        conn.execute(
            """INSERT INTO learning_tasks
               (id, plan_id, subject_id, user_id, task_type, title, priority, estimated_minutes,
                status, planned_date, original_planned_date, source, assignment_id, completed_at,
                created_at)
               VALUES (?,?,?,?,?,?,1,20,?,?,?,?,?,?,?)""",
            (
                task_id, plan_id, subject_id, user_id, task_type, title,
                status, pd, pd, source, assignment_id, completed_at,
                created_at,
            ),
        )


def _insert_attempt(
    *,
    attempt_id: str,
    user_id: str,
    subject_id: str,
    question_id: str,
    source_task_id: str,
    user_answer: str = "A",
    is_correct: int = 1,
    score: float = 2.0,
    full_score: float = 2.0,
    created_at: str | None = None,
) -> None:
    c2 = learning_data._get_db()
    try:
        learning_data.ensure_columns(c2, "quiz_attempts")
        c2.execute(
            """INSERT INTO quiz_attempts
               (id, user_id, question_id, subject_id, knowledge_point_id, knowledge_point_name,
                user_answer, is_correct, grade_status, attempt_no, attempt_kind, source_task_id,
                client_token, score, full_score, result_status, created_at)
               VALUES (?,?,?,?,NULL,'方程',?,?,'graded',1,'independent',?,?,?,?,?,?)""",
            (
                attempt_id, user_id, question_id, subject_id,
                user_answer, is_correct, source_task_id,
                f"tok_{attempt_id}", score, full_score,
                "valid_score" if score > 0 else "valid_zero",
                created_at or learning_data._now(),
            ),
        )
        c2.commit()
    finally:
        c2.close()


# =====================================================================
# N-01: Cross-DB concurrency race -> logical archival, zero dangling refs
# =====================================================================


def test_n01_dedupe_cross_db_race_archives_and_preserves_score():
    env = _setup_course(f"n01a_{uuid.uuid4().hex[:5]}")
    subj = env["subject_id"]
    asg = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="RaceDedupeAsg", question_ids=[env["qid"]],
        due_date=date.today().isoformat(), target_student_ids=[env["a"]],
    )
    td.mark_assignment_published(asg["id"], due_date=date.today().isoformat())
    aid = asg["id"]

    t_keep = f"task_keep_{uuid.uuid4().hex[:6]}"
    t_dup = f"task_dup_{uuid.uuid4().hex[:6]}"
    lconn = learning_service._get_db()
    plan_id = learning_service._ensure_active_plan(lconn, env["a"], subj)
    lconn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")
    _insert_task(
        lconn, task_id=t_keep, plan_id=plan_id, user_id=env["a"], subject_id=subj,
        assignment_id=aid, status="COMPLETED", completed_at="2026-12-01T10:00:00",
        created_at="2026-12-01T09:00:00",
    )
    _insert_task(
        lconn, task_id=t_dup, plan_id=plan_id, user_id=env["a"], subject_id=subj,
        assignment_id=aid, status="TODO", created_at="2026-12-01T09:05:00",
    )
    lconn.commit()
    lconn.close()

    orig_collect = learning_service._collect_referenced_task_ids
    att_id = f"att_race_{uuid.uuid4().hex[:8]}"
    writer_errors: list[str] = []
    fired = False

    def hooked_collect(conn, candidate_ids):
        nonlocal fired
        refs = orig_collect(conn, candidate_ids)
        if not fired and t_dup in candidate_ids:
            fired = True
            def _race():
                try:
                    _insert_attempt(
                        attempt_id=att_id, user_id=env["a"], subject_id=subj,
                        question_id=env["qid"], source_task_id=t_dup,
                        score=2.0, full_score=2.0,
                    )
                except Exception as exc:  # pragma: no cover
                    writer_errors.append(repr(exc))
            th = threading.Thread(target=_race)
            th.start()
            th.join(timeout=5)
        return refs

    mconn = learning_service._get_db()
    try:
        with mock.patch("services.learning_service._collect_referenced_task_ids", side_effect=hooked_collect):
            rep = learning_service._ensure_teacher_task_unique_index(mconn)
    finally:
        mconn.close()

    assert writer_errors == []
    assert rep["removed"] == 0
    assert rep["archived"] == 1
    assert rep["index_created"] is True

    # Zero dangling reference: t_dup still exists in learning_tasks with archive metadata
    row = learning_service.get_task(t_dup)
    assert row is not None, "Dangling source_task_id: t_dup was physically deleted!"
    assert row["archived_at"] is not None
    assert row["archive_reason"] == "dedupe_duplicate_teacher_task"

    # Archived task hidden from student task views
    for bk in ("today", "todo", "overdue", "completed"):
        assert all(t["id"] != t_dup for t in learning_service.list_tasks(env["a"], subj, bk))
    buckets = learning_service.get_task_buckets(env["a"], subj)
    assert all(t["id"] != t_dup for bk in ("today", "todo", "overdue", "completed") for t in buckets[bk])
    assert [t["id"] for t in learning_service.find_teacher_tasks(env["a"], aid)] == [t_keep]

    # Formal score queries in class_analytics MUST still include the attempt referencing archived t_dup
    ov = class_analytics.class_overview(env["t"], env["klass"]["id"], assignment_id=aid)
    assert ov["score_summary"]["earned_score"] == 2.0
    assert ov["score_summary"]["full_score"] == 2.0
    assert ov["score_summary"]["score_rate"] == 1.0
    assert ov["score_summary"]["valid_score_count"] == 1

    prof = class_analytics.student_profile_detail(env["t"], env["klass"]["id"], env["a"])
    hist = next(h for h in prof["history"] if h["assignment_id"] == aid)
    assert hist["student_score"] == 2.0
    assert hist["student_rate"] == 1.0

    # Rerun detects that the archived row is referenced, preserves it, and reports warning
    mconn2 = learning_service._get_db()
    try:
        rep2 = learning_service._ensure_teacher_task_unique_index(mconn2)
    finally:
        mconn2.close()
    assert learning_service.get_task(t_dup) is not None
    assert any(item["task_id"] == t_dup for item in rep2.get("archived_referenced", []))


def test_n01_delete_orphan_cross_db_race_archives_and_allows_republish():
    env = _setup_course(f"n01b_{uuid.uuid4().hex[:5]}")
    subj = env["subject_id"]
    asg = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="RaceOrphanAsg", question_ids=[env["qid"]],
        due_date=date.today().isoformat(), target_student_ids=[env["a"]],
    )
    aid = asg["id"]
    t_orp = f"task_orp_{uuid.uuid4().hex[:6]}"
    lconn = learning_service._get_db()
    plan_id = learning_service._ensure_active_plan(lconn, env["a"], subj)
    _insert_task(
        lconn, task_id=t_orp, plan_id=plan_id, user_id=env["a"], subject_id=subj,
        assignment_id=aid, status="TODO",
    )
    lconn.commit()
    lconn.close()

    orig_collect = learning_service._collect_referenced_task_ids
    att_id = f"att_orp_{uuid.uuid4().hex[:8]}"
    writer_errors: list[str] = []

    def hooked_collect(conn, candidate_ids):
        refs = orig_collect(conn, candidate_ids)
        if t_orp in candidate_ids:
            def _race():
                try:
                    _insert_attempt(
                        attempt_id=att_id, user_id=env["a"], subject_id=subj,
                        question_id=env["qid"], source_task_id=t_orp,
                        score=2.0, full_score=2.0,
                    )
                except Exception as exc:  # pragma: no cover
                    writer_errors.append(repr(exc))
            th = threading.Thread(target=_race)
            th.start()
            th.join(timeout=5)
        return refs

    with mock.patch("services.learning_service._collect_referenced_task_ids", side_effect=hooked_collect):
        res = learning_service.delete_orphan_teacher_tasks(aid, task_ids=[t_orp])

    assert writer_errors == []
    assert res == {"deleted": 0, "archived": 1, "skipped_referenced": [], "rows_preserved": True}

    # Zero dangling ref
    row = learning_service.get_task(t_orp)
    assert row is not None, "Dangling source_task_id: t_orp was physically deleted!"
    assert row["archived_at"] is not None
    assert row["archive_reason"] == "publish_rollback_orphan"

    # Archived orphan does NOT block republish or active task count
    assert learning_service.count_teacher_tasks_for_assignment(aid) == 0
    new_tid = learning_service.create_teacher_task(
        env["a"], subj, title="Redispatched", source_id=aid, planned_date=date.today().isoformat(),
    )
    assert new_tid is not None and new_tid != t_orp
    assert learning_service.count_teacher_tasks_for_assignment(aid) == 1

    # Archived orphan hidden from student task views
    assert all(t["id"] != t_orp for t in learning_service.list_tasks(env["a"], subj, "todo"))
    buckets = learning_service.get_task_buckets(env["a"], subj)
    assert all(t["id"] != t_orp for bk in ("today", "todo", "overdue", "completed") for t in buckets[bk])

    # After assignment published, score from archived t_orp is still counted in class_analytics
    td.mark_assignment_published(aid, due_date=date.today().isoformat())
    ov = class_analytics.class_overview(env["t"], env["klass"]["id"], assignment_id=aid)
    assert ov["score_summary"]["earned_score"] == 2.0
    assert ov["score_summary"]["full_score"] == 2.0
    assert ov["score_summary"]["score_rate"] == 1.0


def test_n01_legacy_index_migration_and_rollback(tmp_path):
    legacy_db = str(tmp_path / "legacy_idx.db")
    c = sqlite3.connect(legacy_db)
    c.row_factory = sqlite3.Row
    try:
        c.executescript(
            """
            CREATE TABLE learning_plans (
                id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, title TEXT NOT NULL,
                goal TEXT, start_date TEXT, end_date TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL, user_id TEXT
            );
            CREATE TABLE learning_tasks (
                id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, subject_id TEXT, user_id TEXT,
                knowledge_point TEXT, knowledge_point_id TEXT, task_type TEXT NOT NULL,
                title TEXT NOT NULL, description TEXT, priority INTEGER DEFAULT 3,
                estimated_minutes INTEGER DEFAULT 30, status TEXT NOT NULL DEFAULT 'TODO',
                planned_date TEXT, source TEXT DEFAULT 'manual', assignment_id TEXT,
                source_attempt_id TEXT, defer_count INTEGER DEFAULT 0,
                original_planned_date TEXT, completed_at TEXT, actual_minutes INTEGER,
                created_at TEXT NOT NULL
            );
            CREATE UNIQUE INDEX idx_unique_teacher_assignment_task
            ON learning_tasks(user_id, subject_id, source, assignment_id)
            WHERE source='teacher_assignment' AND assignment_id IS NOT NULL;
            """
        )
        c.execute(
            "INSERT INTO learning_plans VALUES ('p1','s1','P','','2026-12-01','2026-12-01','ACTIVE','2026-12-01','2026-12-01','u1')"
        )
        c.execute(
            "INSERT INTO learning_tasks (id,plan_id,subject_id,user_id,task_type,title,status,source,assignment_id,created_at) "
            "VALUES ('t_old','p1','s1','u1','QUIZ','Old','TODO','teacher_assignment','a1','2026-12-01T09:00:00')"
        )
        c.execute(
            "INSERT INTO learning_tasks (id,plan_id,subject_id,user_id,task_type,title,status,source,assignment_id,created_at) "
            "VALUES ('t_manual','p1','s1','u1','READ','Manual','TODO','manual',NULL,'2026-12-01T09:00:00')"
        )
        c.commit()

        # Simulate DB error during CREATE UNIQUE INDEX -> full rollback preserves legacy index & rows
        class _FailIdxConn:
            def __init__(self, real):
                self._real = real

            def execute(self, sql, *args, **kwargs):
                if " ".join(sql.split()).upper().startswith("CREATE UNIQUE INDEX"):
                    raise sqlite3.OperationalError("boom idx")
                return self._real.execute(sql, *args, **kwargs)

            def __getattr__(self, name):
                return getattr(self._real, name)

        with pytest.raises(sqlite3.OperationalError, match="boom idx"):
            learning_service._ensure_teacher_task_unique_index(_FailIdxConn(c))
        assert not c.in_transaction
        idx_sql_after_fail = c.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_unique_teacher_assignment_task'"
        ).fetchone()[0]
        assert idx_sql_after_fail is not None

        # Normal migration upgrades columns & rebuilds partial unique index with archived_at IS NULL
        rep1 = learning_service._ensure_teacher_task_unique_index(c)
        assert rep1["index_created"] is True
        assert rep1["index_migrated"] is True
        cols = {r[1] for r in c.execute("PRAGMA table_info(learning_tasks)").fetchall()}
        assert {"archived_at", "archive_reason"}.issubset(cols)
        idx_sql = c.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_unique_teacher_assignment_task'"
        ).fetchone()[0]
        assert "archived_at is null" in " ".join(idx_sql.split()).lower()

        # Personal task untouched; old task has NULL archived_at
        old_row = dict(c.execute("SELECT * FROM learning_tasks WHERE id='t_old'").fetchone())
        manual_row = dict(c.execute("SELECT * FROM learning_tasks WHERE id='t_manual'").fetchone())
        assert old_row["archived_at"] is None and old_row["archive_reason"] is None
        assert manual_row["source"] == "manual" and manual_row["archived_at"] is None

        # Idempotent rerun
        rep2 = learning_service._ensure_teacher_task_unique_index(c)
        assert rep2["index_migrated"] is False
    finally:
        c.close()


# =====================================================================
# N-03: Unified student task visibility filtering across all buckets
# =====================================================================


def test_n03_student_tasks_all_buckets_and_restart_consistent():
    env = _setup_course(f"n03_{uuid.uuid4().hex[:5]}")
    subj = env["subject_id"]
    today = date.today().isoformat()
    yesterday = (date.today() - timedelta(days=1)).isoformat()

    draft_asg = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="DraftAsg", question_ids=[env["qid"]], due_date=today,
    )
    nontarget_asg = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="OnlyB", question_ids=[env["qid"]], due_date=today, target_student_ids=[env["b"]],
    )
    td.mark_assignment_published(nontarget_asg["id"], due_date=today)
    pub_asg = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="PubAsg", question_ids=[env["qid"]], due_date=today,
    )
    td.mark_assignment_published(pub_asg["id"], due_date=today)
    pub_done_asg = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="PubDoneAsg", question_ids=[env["qid"]], due_date=yesterday,
    )
    td.mark_assignment_published(pub_done_asg["id"], due_date=yesterday)

    lconn = learning_service._get_db()
    plan_id = learning_service._ensure_active_plan(lconn, env["a"], subj)
    _insert_task(lconn, task_id="t_draft", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id=draft_asg["id"], status="TODO", planned_date=today)
    _insert_task(lconn, task_id="t_missing_todo", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id="asg_missing_xyz", status="TODO", planned_date=yesterday)
    _insert_task(lconn, task_id="t_missing_done", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id="asg_missing_done", status="COMPLETED", planned_date=yesterday,
                 completed_at=yesterday + "T10:00:00")
    _insert_task(lconn, task_id="t_nontarget", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id=nontarget_asg["id"], status="TODO", planned_date=today)
    _insert_task(lconn, task_id="t_archived", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id=pub_asg["id"], status="TODO", planned_date=today,
                 archived_at="2026-12-01T10:00:00", archive_reason="dedupe_duplicate_teacher_task")
    _insert_task(lconn, task_id="t_valid_today", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id=pub_asg["id"], status="TODO", planned_date=today)
    _insert_task(lconn, task_id="t_valid_done", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id=pub_done_asg["id"], status="COMPLETED", planned_date=yesterday,
                 completed_at=yesterday + "T12:00:00")
    _insert_task(lconn, task_id="t_manual", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id=None, source="manual", task_type="READ", status="TODO", planned_date=today)
    _insert_task(lconn, task_id="t_review", plan_id=plan_id, user_id=env["a"], subject_id=subj,
                 assignment_id=None, source="auto_review", task_type="REVIEW", status="TODO", planned_date=yesterday)
    lconn.commit()
    lconn.close()

    client = TestClient(app)
    hidden = {"t_draft", "t_missing_todo", "t_missing_done", "t_nontarget", "t_archived"}

    def _assert_all_modes():
        r_all = client.get(f"/api/student/tasks?subject_id={subj}", headers=env["a_h"])
        assert r_all.status_code == 200
        agg = r_all.json()["data"]
        assert {t["id"] for t in agg["today"]} == {"t_valid_today", "t_manual"}
        assert {t["id"] for t in agg["overdue"]} == {"t_review"}
        assert {t["id"] for t in agg["todo"]} == {"t_valid_today", "t_manual", "t_review"}
        assert {t["id"] for t in agg["completed"]} == {"t_valid_done"}

        for bk, expected in (
            ("today", {"t_valid_today", "t_manual"}),
            ("overdue", {"t_review"}),
            ("todo", {"t_valid_today", "t_manual", "t_review"}),
            ("completed", {"t_valid_done"}),
        ):
            r = client.get(f"/api/student/tasks?subject_id={subj}&bucket={bk}", headers=env["a_h"])
            assert r.status_code == 200
            ids = {t["id"] for t in r.json()["data"]}
            assert ids == expected, f"HTTP bucket={bk}: got {ids}, expected {expected}"
            assert not (ids & hidden)

            direct_ids = {t["id"] for t in learning_service.list_tasks(env["a"], subj, bk)}
            assert direct_ids == expected, f"list_tasks bucket={bk}: got {direct_ids}, expected {expected}"

    _assert_all_modes()
    # Simulate restart
    learning_service._init_db()
    _assert_all_modes()


# =====================================================================
# N-04: Abnormal target_student_ids fail-closed across class_analytics
# =====================================================================


@pytest.mark.parametrize(
    "bad_raw",
    [
        "[]",
        "{bad json",
        "123",
        "{}",
        '"stuA"',
        "null",
        "",
        '["   "]',
        '["PLACEHOLDER_A", 123]',
        '["PLACEHOLDER_A", null]',
    ],
)
def test_n04_abnormal_target_student_lists_fail_closed(bad_raw):
    env = _setup_course(f"n04_{uuid.uuid4().hex[:5]}")
    subj = env["subject_id"]
    raw_val = bad_raw.replace("PLACEHOLDER_A", env["a"])

    asg = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="BadTargetAsg", question_ids=[env["qid"]],
        due_date=date.today().isoformat(), target_student_ids=[env["a"]],
    )
    tconn = td._get_db()
    tconn.execute(
        "UPDATE assignments SET status='published', target_student_ids_json=? WHERE id=?",
        (raw_val, asg["id"]),
    )
    tconn.commit()
    tconn.close()

    # Plant stray task & attempt for stuA to verify fail-closed excludes it everywhere
    lconn = learning_service._get_db()
    plan_id = learning_service._ensure_active_plan(lconn, env["a"], subj)
    _insert_task(lconn, task_id=f"t_bad_{uuid.uuid4().hex[:6]}", plan_id=plan_id,
                 user_id=env["a"], subject_id=subj, assignment_id=asg["id"], status="TODO")
    lconn.commit()
    lconn.close()

    # 1) _assignment_scope_context
    scope = class_analytics._assignment_scope_context(
        env["klass"]["id"], [env["a"], env["b"], env["c"]], asg["id"]
    )
    assert scope["scoped_student_ids"] == []
    assert scope["targeted"] is True
    assert scope["target_student_ids"] == []

    # 2) class_overview (selected assignment & full list)
    ov_sel = class_analytics.class_overview(env["t"], env["klass"]["id"], assignment_id=asg["id"])
    assert ov_sel["participation"]["student_count"] == 0
    assert ov_sel["task_completion"]["total"] == 0
    assert ov_sel["selected_assignment"]["target_student_ids"] == []

    ov_all = class_analytics.class_overview(env["t"], env["klass"]["id"])
    entry = next(x for x in ov_all["assignment_list"] if x["id"] == asg["id"])
    assert entry["targeted"] is True
    assert entry["target_student_ids"] == []
    assert ov_all["task_completion"]["total"] == 0

    # 3) student_profile_detail excludes abnormal assignment
    for uid in (env["a"], env["b"], env["c"]):
        prof = class_analytics.student_profile_detail(env["t"], env["klass"]["id"], uid)
        assert all(h["assignment_id"] != asg["id"] for h in prof["history"])

    # 4) compare_classes scopes to 0 students
    cmp_res = class_analytics.compare_classes(
        env["t"], env["course"]["id"], env["klass"]["id"], env["klass"]["id"],
        assignment_id=asg["id"],
    )
    assert cmp_res["class_a"]["student_count"] == 0
    assert cmp_res["class_b"]["student_count"] == 0
    assert cmp_res["common_question_count"] == 0


def test_n04_legitimate_null_whole_class_and_valid_targeted():
    env = _setup_course(f"n04ok_{uuid.uuid4().hex[:5]}")
    subj = env["subject_id"]
    whole = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="WholeClass", question_ids=[env["qid"]], due_date=date.today().isoformat(),
        target_student_ids=None,
    )
    td.mark_assignment_published(whole["id"], due_date=date.today().isoformat())
    tgt = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="OnlyA", question_ids=[env["qid"]], due_date=date.today().isoformat(),
        target_student_ids=[env["a"]],
    )
    td.mark_assignment_published(tgt["id"], due_date=date.today().isoformat())

    scope_w = class_analytics._assignment_scope_context(
        env["klass"]["id"], [env["a"], env["b"], env["c"]], whole["id"]
    )
    assert scope_w["scoped_student_ids"] == [env["a"], env["b"], env["c"]]
    assert scope_w["targeted"] is False
    assert scope_w["target_student_ids"] is None

    scope_t = class_analytics._assignment_scope_context(
        env["klass"]["id"], [env["a"], env["b"], env["c"]], tgt["id"]
    )
    assert scope_t["scoped_student_ids"] == [env["a"]]
    assert scope_t["targeted"] is True
    assert scope_t["target_student_ids"] == [env["a"]]


# =====================================================================
# N-06: Duplicate tasks completion rate deduplicated by (student_id, assignment_id)
# =====================================================================


def test_n06_completion_rate_deduplicates_and_matches_publish_stats():
    env = _setup_course(f"n06_{uuid.uuid4().hex[:5]}")
    subj = env["subject_id"]
    today = date.today().isoformat()

    # Assignment 1: Student A has 1 COMPLETED + 1 TODO (both active & referenced) -> (0, 1)
    asg1 = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="OneDoneOneTodo", question_ids=[env["qid"]], due_date=today,
        target_student_ids=[env["a"]],
    )
    td.mark_assignment_published(asg1["id"], due_date=today)

    # Assignment 2: Student A has 2 COMPLETED (both active & referenced) -> (1, 1)
    asg2 = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="BothDone", question_ids=[env["qid"]], due_date=today,
        target_student_ids=[env["a"]],
    )
    td.mark_assignment_published(asg2["id"], due_date=today)

    # Assignment 3: Multi-task both with attempts (A: COMPLETED+TODO; B: COMPLETED+COMPLETED) -> (1, 2)
    asg3 = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="BothWithAttempts", question_ids=[env["qid"]], due_date=today,
        target_student_ids=[env["a"], env["b"]],
    )
    td.mark_assignment_published(asg3["id"], due_date=today)

    # Assignment 4: Active COMPLETED + archived unreferenced TODO -> (1, 1)
    asg4 = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="ActiveDoneArchivedUnref", question_ids=[env["qid"]], due_date=today,
        target_student_ids=[env["a"]],
    )
    td.mark_assignment_published(asg4["id"], due_date=today)

    # Assignment 5: Archived-only TODO with real attempt -> (0, 1), never dropped from scores
    asg5 = td.create_assignment(
        env["course"]["id"], env["klass"]["id"], subj, created_by=env["t"],
        title="ArchivedOnlyRef", question_ids=[env["qid"]], due_date=today,
        target_student_ids=[env["a"]],
    )
    td.mark_assignment_published(asg5["id"], due_date=today)

    lconn = learning_service._get_db()
    lconn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")
    pa = learning_service._ensure_active_plan(lconn, env["a"], subj)
    pb = learning_service._ensure_active_plan(lconn, env["b"], subj)
    _insert_task(lconn, task_id="a1_t1", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg1["id"], status="COMPLETED", completed_at=today + "T09:00:00")
    _insert_task(lconn, task_id="a1_t2", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg1["id"], status="TODO")
    _insert_task(lconn, task_id="a2_t1", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg2["id"], status="COMPLETED", completed_at=today + "T09:00:00")
    _insert_task(lconn, task_id="a2_t2", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg2["id"], status="COMPLETED", completed_at=today + "T09:05:00")
    _insert_task(lconn, task_id="a3_a1", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg3["id"], status="COMPLETED", completed_at=today + "T09:00:00")
    _insert_task(lconn, task_id="a3_a2", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg3["id"], status="TODO")
    _insert_task(lconn, task_id="a3_b1", plan_id=pb, user_id=env["b"], subject_id=subj,
                 assignment_id=asg3["id"], status="COMPLETED", completed_at=today + "T09:00:00")
    _insert_task(lconn, task_id="a3_b2", plan_id=pb, user_id=env["b"], subject_id=subj,
                 assignment_id=asg3["id"], status="COMPLETED", completed_at=today + "T09:05:00")
    _insert_task(lconn, task_id="a4_active", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg4["id"], status="COMPLETED", completed_at=today + "T09:00:00")
    _insert_task(lconn, task_id="a4_arch", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg4["id"], status="TODO",
                 archived_at=today + "T09:10:00", archive_reason="dedupe_duplicate_teacher_task")
    _insert_task(lconn, task_id="a5_arch_ref", plan_id=pa, user_id=env["a"], subject_id=subj,
                 assignment_id=asg5["id"], status="TODO",
                 archived_at=today + "T09:10:00", archive_reason="publish_rollback_orphan")
    lconn.commit()
    lconn.close()

    for idx, tid in enumerate(("a1_t1", "a1_t2", "a2_t1", "a2_t2", "a3_a1", "a3_a2", "a3_b1", "a3_b2", "a5_arch_ref")):
        uid = env["b"] if tid.startswith("a3_b") else env["a"]
        _insert_attempt(
            attempt_id=f"att_n06_{idx}", user_id=uid, subject_id=subj,
            question_id=env["qid"], source_task_id=tid, score=2.0, full_score=2.0,
        )

    pub_stats = assignment_service._publish_stats_batch(
        [td.get_assignment(a["id"]) for a in (asg1, asg2, asg3, asg4)]
    )

    for asg, exp_comp, exp_total in (
        (asg1, 0, 1),
        (asg2, 1, 1),
        (asg3, 1, 2),
        (asg4, 1, 1),
    ):
        ov = class_analytics.class_overview(env["t"], env["klass"]["id"], assignment_id=asg["id"])
        assert ov["task_completion"]["completed"] == exp_comp
        assert ov["task_completion"]["total"] == exp_total
        assert pub_stats[asg["id"]]["task_completed_count"] == exp_comp
        assert pub_stats[asg["id"]]["student_count"] == exp_total

    ov5 = class_analytics.class_overview(env["t"], env["klass"]["id"], assignment_id=asg5["id"])
    assert ov5["task_completion"]["completed"] == 0
    assert ov5["task_completion"]["total"] == 1
    assert ov5["score_summary"]["earned_score"] == 2.0

    # Whole-class window: total unique (student_id, assignment_id) = 1 + 1 + 2 + 1 + 1 = 6; completed = 0 + 1 + 1 + 1 + 0 = 3
    ov_all = class_analytics.class_overview(env["t"], env["klass"]["id"], days=30)
    assert ov_all["task_completion"]["total"] == 6
    assert ov_all["task_completion"]["completed"] == 3
