"""Rework Batch 002-A.1 TDD regression tests.

Covers:
Part 1: Historical teacher task deduplication (`learning_service._ensure_teacher_task_unique_index`)
  1. Two unreferenced duplicates -> keeps earliest/completed, removes dup, creates unique index, personal tasks untouched
  2. Kept candidate has no attempts while duplicate has quiz_attempts + attempt_scoring_points -> never deletes referenced row
  3. Both duplicates have distinct quiz_attempts -> preserves both, zero dangling refs, reports unresolved conflict
  4. Preserves refs across review_tasks, task_adjustments, plan_adjustments, quiz_attempts (teacher_is_correct) + scoring points
  5. DB error mid-migration (simulated CREATE UNIQUE INDEX failure) -> rolls back DELETE, no partial delete
  6. Idempotent on rerun for both clean/migrated DB and conflict-preserved DB

Part 2: Cross-DB publish failure recovery (`assignment_service`, `review_plan_service`, `learning_service`)
  7. Partial failure on student #2 -> does NOT mark published, cleans up partial tasks, reports failed student
  8. mark_assignment_published DB failure -> raises, stays draft, cleans up new tasks, historical tasks untouched
  9. Review plan publish mark_review_plan_published failure -> keeps published assignment/tasks, retry links existing without duplicates
 10. Retry after partial failure -> succeeds cleanly with 1 task/student and accurate created=3 / failed=0
 11. Duplicate publish same assignment -> idempotent (already_published=True, 3 tasks)
 12. Cleanup failure during recovery -> original publish error surfaces honestly, draft assignment not deleted while orphan tasks remain,
     get_task_buckets hides tasks pointing to draft/missing assignments, historical tasks/attempts untouched
"""

from __future__ import annotations

import json
import sqlite3
import uuid

import pytest

from services import (
    agent_runtime,
    assignment_service,
    auth_service,
    conversation_service,
    learning_data,
    learning_memory,
    learning_service,
    mastery_service,
    plan_adjustment,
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


def _insert_teacher_task(
    conn: sqlite3.Connection,
    *,
    task_id: str,
    plan_id: str,
    user_id: str,
    subject_id: str,
    assignment_id: str | None,
    source: str = "teacher_assignment",
    status: str = "TODO",
    completed_at: str | None = None,
    created_at: str = "2026-10-01T08:00:00",
    title: str = "作业任务",
) -> None:
    conn.execute(
        """INSERT INTO learning_tasks
           (id, plan_id, subject_id, user_id, task_type, title, status,
            completed_at, source, assignment_id, created_at)
           VALUES (?,?,?,?, 'QUIZ', ?, ?, ?, ?, ?, ?)""",
        (task_id, plan_id, subject_id, user_id, title, status, completed_at, source, assignment_id, created_at),
    )


def _insert_attempt(
    loop_conn: sqlite3.Connection,
    *,
    attempt_id: str,
    user_id: str,
    subject_id: str,
    question_id: str,
    source_task_id: str,
    is_correct: int = 1,
    score: float = 2.0,
    full_score: float = 2.0,
    teacher_is_correct: int | None = None,
    client_token: str | None = None,
) -> None:
    loop_conn.execute(
        """INSERT INTO quiz_attempts
           (id, user_id, subject_id, question_id, attempt_no, attempt_kind,
            user_answer, correct_option_id, is_correct, grade_status,
            source_task_id, client_token, teacher_is_correct, score, full_score,
            result_status, created_at)
           VALUES (?,?,?,?, 1, 'independent', 'A', 'A', ?, ?, ?, ?, ?, ?, ?, 'valid_score', '2026-10-01T09:30:00')""",
        (
            attempt_id,
            user_id,
            subject_id,
            question_id,
            is_correct,
            "teacher_regraded" if teacher_is_correct is not None else "graded",
            source_task_id,
            client_token or f"tok_{attempt_id}",
            teacher_is_correct,
            score,
            full_score,
        ),
    )


def _insert_scoring_point(
    loop_conn: sqlite3.Connection,
    *,
    sp_id: str,
    attempt_id: str,
    question_id: str,
    point_id: str = "sp1",
    earned_score: float = 2.0,
    full_score: float = 2.0,
) -> None:
    loop_conn.execute(
        """INSERT INTO attempt_scoring_points
           (id, attempt_id, question_id, point_id, label, full_score, earned_score, ok, created_at)
           VALUES (?,?,?,?, '核心步骤', ?, ?, 1, '2026-10-01T09:30:00')""",
        (sp_id, attempt_id, question_id, point_id, full_score, earned_score),
    )


def _setup_course_env():
    sfx = uuid.uuid4().hex[:8]
    teacher = auth_service.register_user(f"r002a1_t_{sfx}", "Pass12345!", display_name="王老师")
    t_id = teacher["id"]
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")

    students = []
    for idx in range(1, 4):
        u = auth_service.register_user(f"r002a1_s{idx}_{sfx}", "Pass12345!", display_name=f"学生{idx}")
        students.append(u["id"])
    s1, s2, s3 = students

    course = teaching_service.create_course(t_id, f"回归课程_{sfx}")
    course_id, subject_id = course["id"], course["subject_id"]
    klass = teaching_service.create_class(t_id, course_id, "一班")
    class_id = klass["id"]
    for sid in students:
        teaching_service.join_class_by_code(sid, klass["join_code"])

    qs = quiz_service.persist_questions(
        subject_id=subject_id,
        knowledge_point_name="线性代数",
        source="knowledge_base",
        questions=[
            {
                "type": "single_choice",
                "question": f"1 + 1 = ? [{sfx}]",
                "options": ["2", "3", "4", "5"],
                "answer": "2",
                "explanation": "1 + 1 = 2",
                "full_score": 2.0,
            },
            {
                "type": "single_choice",
                "question": f"2 + 2 = ? [{sfx}]",
                "options": ["4", "3", "5", "6"],
                "answer": "4",
                "explanation": "2 + 2 = 4",
                "full_score": 2.0,
            },
        ],
    )
    return {
        "sfx": sfx,
        "t_id": t_id,
        "s1": s1,
        "s2": s2,
        "s3": s3,
        "students": students,
        "course": course,
        "course_id": course_id,
        "subject_id": subject_id,
        "class_id": class_id,
        "q1": qs[0],
        "q2": qs[1],
    }


# =====================================================================
# Part 1: Historical teacher task deduplication
# =====================================================================


def test_dedupe_two_unreferenced_duplicates_keeps_earliest_and_creates_index():
    """2 unreferenced duplicates + 1 manual personal task -> keeps earliest/completed, drops dup, creates index."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"

    conn = learning_service._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")

        t_early = f"t_early_{sfx}"
        t_late = f"t_late_{sfx}"
        t_manual = f"t_manual_{sfx}"

        _insert_teacher_task(
            conn,
            task_id=t_early,
            plan_id=plan_id,
            user_id=uid,
            subject_id=sid,
            assignment_id=aid,
            source="teacher_assignment",
            status="COMPLETED",
            completed_at="2026-10-01T08:30:00",
            created_at="2026-10-01T08:00:00",
        )
        _insert_teacher_task(
            conn,
            task_id=t_late,
            plan_id=plan_id,
            user_id=uid,
            subject_id=sid,
            assignment_id=aid,
            source="teacher_assignment",
            status="TODO",
            created_at="2026-10-01T09:00:00",
        )
        _insert_teacher_task(
            conn,
            task_id=t_manual,
            plan_id=plan_id,
            user_id=uid,
            subject_id=sid,
            assignment_id=None,
            source="manual",
            status="TODO",
            created_at="2026-10-01T09:30:00",
            title="个人复习任务",
        )
        conn.commit()

        learning_service._ensure_teacher_task_unique_index(conn)

        teacher_rows = conn.execute(
            """SELECT id, archived_at, archive_reason FROM learning_tasks
               WHERE user_id=? AND subject_id=? AND source='teacher_assignment' AND assignment_id=?
               ORDER BY id""",
            (uid, sid, aid),
        ).fetchall()
        active_ids = [r["id"] for r in teacher_rows if r["archived_at"] is None]
        archived_rows = [r for r in teacher_rows if r["archived_at"] is not None]
        assert active_ids == [t_early]
        assert [r["id"] for r in archived_rows] == [t_late]
        assert archived_rows[0]["archive_reason"] == "dedupe_duplicate_teacher_task"

        manual_row = conn.execute("SELECT id, source FROM learning_tasks WHERE id=?", (t_manual,)).fetchone()
        assert manual_row is not None
        assert manual_row["source"] == "manual"

        idx = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_unique_teacher_assignment_task'"
        ).fetchone()
        assert idx is not None
    finally:
        conn.close()


def test_dedupe_kept_candidate_empty_but_other_has_attempt():
    """Row A (COMPLETED/earlier) is unreferenced, Row B (TODO/later) has quiz_attempts + scoring points -> Row B MUST NOT be deleted."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"
    qid = f"q_{sfx}"

    t_a = f"t_a_{sfx}"
    t_b = f"t_b_{sfx}"
    att_id = f"att_{sfx}"
    sp_id = f"sp_{sfx}"

    conn = learning_service._get_db()
    loop_conn = learning_data._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")

        _insert_teacher_task(
            conn,
            task_id=t_a,
            plan_id=plan_id,
            user_id=uid,
            subject_id=sid,
            assignment_id=aid,
            status="COMPLETED",
            completed_at="2026-10-01T08:10:00",
            created_at="2026-10-01T08:00:00",
        )
        _insert_teacher_task(
            conn,
            task_id=t_b,
            plan_id=plan_id,
            user_id=uid,
            subject_id=sid,
            assignment_id=aid,
            status="TODO",
            created_at="2026-10-01T09:00:00",
        )
        conn.commit()

        _insert_attempt(
            loop_conn,
            attempt_id=att_id,
            user_id=uid,
            subject_id=sid,
            question_id=qid,
            source_task_id=t_b,
            is_correct=1,
            score=2.0,
            full_score=2.0,
        )
        _insert_scoring_point(loop_conn, sp_id=sp_id, attempt_id=att_id, question_id=qid)
        loop_conn.commit()

        learning_service._ensure_teacher_task_unique_index(conn)

        remaining_ids = {
            r["id"]
            for r in conn.execute(
                """SELECT id FROM learning_tasks
                   WHERE user_id=? AND subject_id=? AND source='teacher_assignment' AND assignment_id=?""",
                (uid, sid, aid),
            ).fetchall()
        }
        assert t_b in remaining_ids, "Referenced task Row B with real quiz_attempts was deleted!"

        att_row = loop_conn.execute("SELECT source_task_id FROM quiz_attempts WHERE id=?", (att_id,)).fetchone()
        assert att_row is not None and att_row["source_task_id"] == t_b
        assert att_row["source_task_id"] in remaining_ids

        sp_row = loop_conn.execute("SELECT attempt_id, earned_score FROM attempt_scoring_points WHERE id=?", (sp_id,)).fetchone()
        assert sp_row is not None and sp_row["attempt_id"] == att_id and sp_row["earned_score"] == 2.0
    finally:
        loop_conn.close()
        conn.close()


def test_dedupe_both_duplicates_have_distinct_attempts_preserves_both(monkeypatch):
    """Both duplicate tasks have distinct quiz_attempts -> BOTH preserved, zero dangling refs, conflict reported/logged."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"
    t_a = f"t_a_{sfx}"
    t_b = f"t_b_{sfx}"
    att_1 = f"att_1_{sfx}"
    att_2 = f"att_2_{sfx}"

    logged_warnings: list[str] = []
    orig_warning = learning_service.logger.warning
    orig_error = learning_service.logger.error

    def _spy_warn(msg, *args, **kwargs):
        logged_warnings.append(str(msg))
        return orig_warning(msg, *args, **kwargs)

    def _spy_err(msg, *args, **kwargs):
        logged_warnings.append(str(msg))
        return orig_error(msg, *args, **kwargs)

    monkeypatch.setattr(learning_service.logger, "warning", _spy_warn)
    monkeypatch.setattr(learning_service.logger, "error", _spy_err)

    conn = learning_service._get_db()
    loop_conn = learning_data._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")

        _insert_teacher_task(
            conn,
            task_id=t_a,
            plan_id=plan_id,
            user_id=uid,
            subject_id=sid,
            assignment_id=aid,
            status="COMPLETED",
            completed_at="2026-10-01T08:10:00",
            created_at="2026-10-01T08:00:00",
        )
        _insert_teacher_task(
            conn,
            task_id=t_b,
            plan_id=plan_id,
            user_id=uid,
            subject_id=sid,
            assignment_id=aid,
            status="COMPLETED",
            completed_at="2026-10-01T09:10:00",
            created_at="2026-10-01T09:00:00",
        )
        conn.commit()

        _insert_attempt(
            loop_conn,
            attempt_id=att_1,
            user_id=uid,
            subject_id=sid,
            question_id=f"q1_{sfx}",
            source_task_id=t_a,
            is_correct=1,
            score=2.0,
            full_score=2.0,
        )
        _insert_attempt(
            loop_conn,
            attempt_id=att_2,
            user_id=uid,
            subject_id=sid,
            question_id=f"q2_{sfx}",
            source_task_id=t_b,
            is_correct=0,
            score=0.0,
            full_score=2.0,
        )
        loop_conn.commit()

        report = learning_service._ensure_teacher_task_unique_index(conn)

        remaining_ids = {
            r["id"]
            for r in conn.execute(
                """SELECT id FROM learning_tasks
                   WHERE user_id=? AND subject_id=? AND source='teacher_assignment' AND assignment_id=?""",
                (uid, sid, aid),
            ).fetchall()
        }
        assert remaining_ids == {t_a, t_b}, f"Both referenced tasks must be preserved, got {remaining_ids}"

        attempts = loop_conn.execute(
            "SELECT id, source_task_id, score FROM quiz_attempts WHERE id IN (?,?)",
            (att_1, att_2),
        ).fetchall()
        assert len(attempts) == 2
        for a in attempts:
            assert a["source_task_id"] in remaining_ids

        # Must return or log an unresolved conflict report instead of silently deleting
        has_report_return = bool(report) and (
            isinstance(report, dict)
            and bool(report.get("conflicts") or report.get("unresolved") or report.get("conflict_groups"))
        )
        has_conflict_log = any(
            ("冲突" in m or "conflict" in m.lower() or "保留" in m or "unresolved" in m.lower())
            and "dropped=" not in m
            for m in logged_warnings
        )
        assert has_report_return or has_conflict_log, (
            f"Expected conflict report or warning log, got report={report!r}, logs={logged_warnings!r}"
        )
    finally:
        loop_conn.close()
        conn.close()


def test_dedupe_preserves_refs_in_review_tasks_and_task_adjustments_and_plan_adjustments():
    """Candidate drop rows referenced by review_tasks, task_adjustments, plan_adjustments, or teacher-regraded attempts must NOT be deleted."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"

    t_keep = f"t_keep_{sfx}"
    t_rev = f"t_rev_{sfx}"
    t_adj = f"t_adj_{sfx}"
    t_plan = f"t_plan_{sfx}"
    t_att = f"t_att_{sfx}"
    t_unref = f"t_unref_{sfx}"

    conn = learning_service._get_db()
    loop_conn = learning_data._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")

        # t_keep is earliest COMPLETED; all others are later TODO candidate drop rows
        _insert_teacher_task(
            conn,
            task_id=t_keep,
            plan_id=plan_id,
            user_id=uid,
            subject_id=sid,
            assignment_id=aid,
            status="COMPLETED",
            completed_at="2026-10-01T08:05:00",
            created_at="2026-10-01T08:00:00",
        )
        for idx, tid in enumerate((t_rev, t_adj, t_plan, t_att, t_unref), start=1):
            _insert_teacher_task(
                conn,
                task_id=tid,
                plan_id=plan_id,
                user_id=uid,
                subject_id=sid,
                assignment_id=aid,
                status="TODO",
                created_at=f"2026-10-01T09:0{idx}:00",
            )

        # 1) task_adjustments.task_id -> t_adj (in learning.db)
        conn.execute(
            """INSERT INTO task_adjustments (id, task_id, user_id, old_date, new_date, reason, created_at)
               VALUES (?,?,?,?,?,?,?)""",
            (f"tadj_{sfx}", t_adj, uid, "2026-10-01", "2026-10-02", "顺延", "2026-10-01T10:00:00"),
        )

        # 2) plan_adjustments.changes_json containing t_plan (in learning.db)
        conn.execute(
            """INSERT INTO plan_adjustments
               (id, user_id, subject_id, plan_id, source, reason, changes_json,
                summary, status, major, idempotency_key, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                f"padj_{sfx}",
                uid,
                sid,
                plan_id,
                "manual",
                "重排",
                json.dumps([{"change_type": "reschedule", "task_id": t_plan, "to_date": "2026-10-03"}]),
                "重排",
                "APPLIED",
                0,
                f"pkey_{sfx}",
                "2026-10-01T10:05:00",
            ),
        )
        conn.commit()

        # 3) review_tasks.source_task_id -> t_rev (in learning_loop.db)
        loop_conn.execute(
            """INSERT INTO review_tasks
               (id, user_id, subject_id, knowledge_point_id, knowledge_point_name,
                source_attempt_id, source_task_id, due_date, status, reason, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
            (
                f"rev_{sfx}",
                uid,
                sid,
                f"kp_{sfx}",
                "集合",
                None,
                t_rev,
                "2026-10-02",
                "PENDING",
                "错题复习",
                "2026-10-01T10:10:00",
                "2026-10-01T10:10:00",
            ),
        )

        # 4) quiz_attempts with teacher_is_correct regrade + attempt_scoring_points -> t_att (in learning_loop.db)
        att_id = f"att_regrade_{sfx}"
        _insert_attempt(
            loop_conn,
            attempt_id=att_id,
            user_id=uid,
            subject_id=sid,
            question_id=f"q_{sfx}",
            source_task_id=t_att,
            is_correct=1,
            score=2.0,
            full_score=2.0,
            teacher_is_correct=1,
        )
        _insert_scoring_point(loop_conn, sp_id=f"sp_{sfx}", attempt_id=att_id, question_id=f"q_{sfx}")
        loop_conn.commit()

        learning_service._ensure_teacher_task_unique_index(conn)

        remaining_ids = {
            r["id"]
            for r in conn.execute(
                "SELECT id FROM learning_tasks WHERE user_id=? AND assignment_id=?",
                (uid, aid),
            ).fetchall()
        }
        for required_tid in (t_rev, t_adj, t_plan, t_att):
            assert required_tid in remaining_ids, f"Referenced task {required_tid} was deleted!"

        # Verify zero dangling references across all tables
        rev_row = loop_conn.execute("SELECT source_task_id FROM review_tasks WHERE id=?", (f"rev_{sfx}",)).fetchone()
        assert rev_row["source_task_id"] in remaining_ids

        tadj_row = conn.execute("SELECT task_id FROM task_adjustments WHERE id=?", (f"tadj_{sfx}",)).fetchone()
        assert tadj_row["task_id"] in remaining_ids

        padj_row = conn.execute("SELECT changes_json FROM plan_adjustments WHERE id=?", (f"padj_{sfx}",)).fetchone()
        assert json.loads(padj_row["changes_json"])[0]["task_id"] in remaining_ids

        att_row = loop_conn.execute(
            "SELECT source_task_id, teacher_is_correct FROM quiz_attempts WHERE id=?", (att_id,)
        ).fetchone()
        assert att_row["source_task_id"] in remaining_ids
        assert att_row["teacher_is_correct"] == 1
        sp_row = loop_conn.execute("SELECT attempt_id FROM attempt_scoring_points WHERE id=?", (f"sp_{sfx}",)).fetchone()
        assert sp_row is not None and sp_row["attempt_id"] == att_id
    finally:
        loop_conn.close()
        conn.close()


def test_dedupe_db_error_mid_migration_rolls_back():
    """Failure during CREATE UNIQUE INDEX after DELETE must roll back DELETE so both duplicate rows remain intact."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"
    t1 = f"t1_{sfx}"
    t2 = f"t2_{sfx}"

    conn = learning_service._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")
        _insert_teacher_task(
            conn, task_id=t1, plan_id=plan_id, user_id=uid, subject_id=sid,
            assignment_id=aid, status="COMPLETED", completed_at="2026-10-01T08:00:00",
        )
        _insert_teacher_task(
            conn, task_id=t2, plan_id=plan_id, user_id=uid, subject_id=sid,
            assignment_id=aid, status="TODO", created_at="2026-10-01T09:00:00",
        )
        conn.commit()

        class _FailCreateIndexConn:
            def __init__(self, real):
                self._real = real

            def execute(self, sql, *args, **kwargs):
                norm = " ".join(sql.split()).upper()
                if norm.startswith("CREATE UNIQUE INDEX"):
                    raise sqlite3.OperationalError("simulated failure")
                return self._real.execute(sql, *args, **kwargs)

            def __getattr__(self, name):
                return getattr(self._real, name)

        with pytest.raises(sqlite3.OperationalError, match="simulated failure"):
            learning_service._ensure_teacher_task_unique_index(_FailCreateIndexConn(conn))

        # Check on the SAME connection (verifies rollback happened, not left uncommitted)
        rows = conn.execute(
            """SELECT id FROM learning_tasks
               WHERE user_id=? AND subject_id=? AND source='teacher_assignment' AND assignment_id=?
               ORDER BY id""",
            (uid, sid, aid),
        ).fetchall()
        assert {r["id"] for r in rows} == {t1, t2}, "DELETE was not rolled back after mid-migration error!"
        assert not conn.in_transaction, "Transaction was left open after failure instead of rolling back"
    finally:
        conn.close()


def test_dedupe_idempotent_on_rerun(tmp_path):
    """Running _ensure_teacher_task_unique_index twice on both clean/migrated DB and conflict-preserved DB is idempotent."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"

    # 1) Clean/migrated DB
    conn = learning_service._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")
        _insert_teacher_task(
            conn, task_id=f"tc1_{sfx}", plan_id=plan_id, user_id=uid, subject_id=sid,
            assignment_id=aid, status="COMPLETED", completed_at="2026-10-01T08:00:00",
        )
        _insert_teacher_task(
            conn, task_id=f"tc2_{sfx}", plan_id=plan_id, user_id=uid, subject_id=sid,
            assignment_id=aid, status="TODO", created_at="2026-10-01T09:00:00",
        )
        conn.commit()

        learning_service._ensure_teacher_task_unique_index(conn)
        first = [dict(r) for r in conn.execute("SELECT * FROM learning_tasks ORDER BY id").fetchall()]
        learning_service._ensure_teacher_task_unique_index(conn)
        second = [dict(r) for r in conn.execute("SELECT * FROM learning_tasks ORDER BY id").fetchall()]
        assert first == second
        assert [r["id"] for r in second if r["archived_at"] is None] == [f"tc1_{sfx}"]
        archived_second = [r for r in second if r["archived_at"] is not None]
        assert [r["id"] for r in archived_second] == [f"tc2_{sfx}"]
        assert archived_second[0]["archive_reason"] == "dedupe_duplicate_teacher_task"
    finally:
        conn.close()

    # 2) Conflict-preserved DB (separate learning.db file so index state is independent)
    conflict_db = str(tmp_path / "conflict_learning.db")
    c_conn = sqlite3.connect(conflict_db)
    c_conn.row_factory = sqlite3.Row
    loop_conn = learning_data._get_db()
    try:
        c_conn.executescript(learning_service._BASE_SCHEMA_SQL)
        learning_data.ensure_columns(c_conn, "learning_tasks")
        learning_data.ensure_columns(c_conn, "learning_plans")
        plan_id = learning_service._ensure_active_plan(c_conn, uid, sid)

        ta = f"tconf_a_{sfx}"
        tb = f"tconf_b_{sfx}"
        _insert_teacher_task(
            c_conn, task_id=ta, plan_id=plan_id, user_id=uid, subject_id=sid,
            assignment_id=f"asg_conf_{sfx}", status="COMPLETED", completed_at="2026-10-01T08:00:00",
        )
        _insert_teacher_task(
            c_conn, task_id=tb, plan_id=plan_id, user_id=uid, subject_id=sid,
            assignment_id=f"asg_conf_{sfx}", status="TODO", created_at="2026-10-01T09:00:00",
        )
        c_conn.commit()

        _insert_attempt(
            loop_conn, attempt_id=f"att_ca_{sfx}", user_id=uid, subject_id=sid,
            question_id=f"q_ca_{sfx}", source_task_id=ta,
        )
        _insert_attempt(
            loop_conn, attempt_id=f"att_cb_{sfx}", user_id=uid, subject_id=sid,
            question_id=f"q_cb_{sfx}", source_task_id=tb,
        )
        loop_conn.commit()

        learning_service._ensure_teacher_task_unique_index(c_conn)
        first_conf = [dict(r) for r in c_conn.execute("SELECT * FROM learning_tasks ORDER BY id").fetchall()]
        learning_service._ensure_teacher_task_unique_index(c_conn)
        second_conf = [dict(r) for r in c_conn.execute("SELECT * FROM learning_tasks ORDER BY id").fetchall()]

        assert {r["id"] for r in first_conf} == {ta, tb}
        assert first_conf == second_conf
    finally:
        loop_conn.close()
        c_conn.close()


# =====================================================================
# Part 2: Cross-DB publish failure recovery
# =====================================================================


def test_publish_partial_failure_second_student_does_not_mark_published(monkeypatch):
    """Failure on student #2 must abort publish, keep assignment draft, clean up partial s1/s3 tasks, and report s2."""
    env = _setup_course_env()
    asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="部分失败校验",
        question_ids=[env["q1"]["id"]],
        target_student_ids=env["students"],
    )

    orig_create = learning_service.create_teacher_task

    def _fail_s2(user_id, subject_id, **kwargs):
        if user_id == env["s2"]:
            return None
        return orig_create(user_id, subject_id, **kwargs)

    monkeypatch.setattr(learning_service, "create_teacher_task", _fail_s2)

    with pytest.raises(TeachingError) as exc:
        assignment_service.publish(env["t_id"], asg["id"])

    assert env["s2"] in str(exc.value) or "失败" in str(exc.value)
    assert td.get_assignment(asg["id"])["status"] == "draft"

    # Partial tasks created for s1 / s3 in this failed attempt must be cleaned up
    for sid in env["students"]:
        assert learning_service.find_teacher_tasks(sid, asg["id"]) == [], f"Orphan task left for {sid}"
        todo_asgs = {t.get("assignment_id") for t in learning_service.get_task_buckets(sid, env["subject_id"])["todo"]}
        assert asg["id"] not in todo_asgs


def test_publish_mark_published_db_failure_cleans_up_new_tasks(monkeypatch):
    """When all 3 tasks succeed in learning.db but td.mark_assignment_published fails, new tasks are cleaned up while historical tasks remain."""
    env = _setup_course_env()

    # Historical published assignment & task that MUST remain untouched
    hist_asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="历史已发布作业",
        question_ids=[env["q1"]["id"]],
        target_student_ids=[env["s1"]],
    )
    assignment_service.publish(env["t_id"], hist_asg["id"])
    hist_tasks_before = learning_service.find_teacher_tasks(env["s1"], hist_asg["id"])
    assert len(hist_tasks_before) == 1

    new_asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="写库失败回滚测试",
        question_ids=[env["q2"]["id"]],
        target_student_ids=env["students"],
    )

    def _boom(assignment_id, due_date=None):
        raise RuntimeError("teaching db write failed")

    monkeypatch.setattr(td, "mark_assignment_published", _boom)

    with pytest.raises(Exception, match="teaching db write failed"):
        assignment_service.publish(env["t_id"], new_asg["id"])

    assert td.get_assignment(new_asg["id"])["status"] == "draft"
    for sid in env["students"]:
        assert learning_service.find_teacher_tasks(sid, new_asg["id"]) == [], f"New task not cleaned up for {sid}"
        buckets = learning_service.get_task_buckets(sid, env["subject_id"])
        assert all(t.get("assignment_id") != new_asg["id"] for t in buckets["todo"])

    # Historical assignment and its task untouched
    assert td.get_assignment(hist_asg["id"])["status"] == "published"
    assert learning_service.find_teacher_tasks(env["s1"], hist_asg["id"]) == hist_tasks_before


def test_review_plan_publish_mark_plan_failure_recovers_on_retry(monkeypatch):
    """If td.mark_review_plan_published fails after assignment publish succeeds, retry links existing published assignment without duplicates."""
    env = _setup_course_env()

    diag_asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="诊断测",
        question_ids=[env["q1"]["id"]],
    )
    assignment_service.publish(env["t_id"], diag_asg["id"])
    t1 = learning_service.find_teacher_tasks(env["s1"], diag_asg["id"])[0]["id"]
    quiz_service.submit_attempt(
        env["s1"], env["q1"]["id"], "B", source_task_id=t1, client_token=f"rp_{env['sfx']}"
    )
    rp = review_plan_service.generate_review_plan(
        env["t_id"], env["class_id"], assignment_id=diag_asg["id"], strategy="common", budget=2
    )

    orig_mark_rp = td.mark_review_plan_published
    monkeypatch.setattr(
        td,
        "mark_review_plan_published",
        lambda plan_id, assignment_id: (_ for _ in ()).throw(RuntimeError("plan update failed")),
    )

    with pytest.raises(Exception, match="plan update failed"):
        review_plan_service.publish_review_plan_as_assignment(
            env["t_id"], rp["id"], title="补弱作业", target_student_ids=env["students"]
        )

    # Published assignment and its 3 valid tasks MUST NOT be deleted
    remedial_asgs = [
        a for a in td.list_assignments(course_id=env["course_id"])
        if a.get("source_review_plan_id") == rp["id"]
    ]
    assert len(remedial_asgs) == 1
    existing_asg = remedial_asgs[0]
    assert existing_asg["status"] == "published"
    for sid in env["students"]:
        assert len(learning_service.find_teacher_tasks(sid, existing_asg["id"])) == 1

    # Restore mark_review_plan_published and retry
    monkeypatch.setattr(td, "mark_review_plan_published", orig_mark_rp)
    retry_res = review_plan_service.publish_review_plan_as_assignment(
        env["t_id"], rp["id"], title="补弱作业", target_student_ids=env["students"]
    )

    assert retry_res["review_plan"]["status"] == "published"
    assert retry_res["review_plan"]["published_assignment_id"] == existing_asg["id"]
    assert retry_res["assignment"]["id"] == existing_asg["id"]

    # Zero duplicate assignments and zero duplicate student tasks
    remedial_after = [
        a for a in td.list_assignments(course_id=env["course_id"])
        if a.get("source_review_plan_id") == rp["id"]
    ]
    assert len(remedial_after) == 1
    for sid in env["students"]:
        assert len(learning_service.find_teacher_tasks(sid, existing_asg["id"])) == 1


def test_publish_retry_after_partial_failure_succeeds_without_duplicates(monkeypatch):
    """After a partial failure on student #2, retrying publish succeeds cleanly with 3 created / 0 failed and 1 task per student."""
    env = _setup_course_env()
    asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="部分失败重试",
        question_ids=[env["q1"]["id"]],
        target_student_ids=env["students"],
    )

    orig_create = learning_service.create_teacher_task
    monkeypatch.setattr(
        learning_service,
        "create_teacher_task",
        lambda uid, sid, **kw: None if uid == env["s2"] else orig_create(uid, sid, **kw),
    )

    with pytest.raises(TeachingError):
        assignment_service.publish(env["t_id"], asg["id"])
    assert td.get_assignment(asg["id"])["status"] == "draft"

    monkeypatch.setattr(learning_service, "create_teacher_task", orig_create)
    res = assignment_service.publish(env["t_id"], asg["id"])

    assert res["assignment"]["status"] == "published"
    assert len(res["created"]) == 3
    assert len(res["failed"]) == 0
    for sid in env["students"]:
        tasks = learning_service.find_teacher_tasks(sid, asg["id"])
        assert len(tasks) == 1


def test_duplicate_publish_same_assignment_is_idempotent():
    """Publishing an already-published assignment returns already_published=True and keeps exactly 3 tasks."""
    env = _setup_course_env()
    asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="幂等发布",
        question_ids=[env["q1"]["id"]],
        target_student_ids=env["students"],
    )

    first = assignment_service.publish(env["t_id"], asg["id"])
    assert first["already_published"] is False
    assert len(first["created"]) == 3

    second = assignment_service.publish(env["t_id"], asg["id"])
    assert second["already_published"] is True
    for sid in env["students"]:
        assert len(learning_service.find_teacher_tasks(sid, asg["id"])) == 1


def test_publish_recovery_cleanup_failure_does_not_hide_error_or_expose_draft_task(monkeypatch):
    """When student #2 fails AND task cleanup raises RuntimeError('cleanup failed'):
    - original publish error still surfaces honestly (not swallowed by cleanup error)
    - assignment stays draft
    - review_plan_service does NOT delete draft assignment while orphan tasks remain in learning.db
    - get_task_buckets does NOT expose tasks pointing to draft or missing assignments
    - historical tasks/attempts on other assignments remain untouched
    """
    env = _setup_course_env()

    # Historical published assignment + attempt
    hist_asg = assignment_service.create_assignment(
        env["t_id"],
        env["course_id"],
        class_id=env["class_id"],
        title="历史正式作业",
        question_ids=[env["q1"]["id"]],
        target_student_ids=env["students"],
    )
    assignment_service.publish(env["t_id"], hist_asg["id"])
    hist_task_s1 = learning_service.find_teacher_tasks(env["s1"], hist_asg["id"])[0]["id"]
    hist_attempt = quiz_service.submit_attempt(
        env["s1"], env["q1"]["id"], "B", source_task_id=hist_task_s1, client_token=f"hist_{env['sfx']}"
    )
    rp = review_plan_service.generate_review_plan(
        env["t_id"], env["class_id"], assignment_id=hist_asg["id"], strategy="common", budget=2
    )

    orig_create = learning_service.create_teacher_task
    orig_get_db = learning_service._get_db

    # Inject student #2 failure
    monkeypatch.setattr(
        learning_service,
        "create_teacher_task",
        lambda uid, sid, **kw: None if uid == env["s2"] else orig_create(uid, sid, **kw),
    )

    # Inject cleanup failure both at helper level (if present) and SQL DELETE level
    if hasattr(learning_service, "delete_orphan_teacher_tasks"):
        monkeypatch.setattr(
            learning_service,
            "delete_orphan_teacher_tasks",
            lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("cleanup failed")),
        )

    class _FailCleanupConn:
        def __init__(self, real):
            self._real = real

        def execute(self, sql, *args, **kwargs):
            norm = " ".join(sql.split()).upper()
            if norm.startswith("DELETE FROM LEARNING_TASKS") or (
                norm.startswith("UPDATE LEARNING_TASKS") and "ARCHIVED_AT=" in norm
            ):
                raise RuntimeError("cleanup failed")
            return self._real.execute(sql, *args, **kwargs)

        def __getattr__(self, name):
            return getattr(self._real, name)

    monkeypatch.setattr(learning_service, "_get_db", lambda: _FailCleanupConn(orig_get_db()))

    with pytest.raises(TeachingError) as exc:
        review_plan_service.publish_review_plan_as_assignment(
            env["t_id"], rp["id"], title="清理失败补偿测试", target_student_ids=env["students"]
        )

    # Original publish error must surface honestly (TeachingError, not replaced by bare RuntimeError("cleanup failed"))
    assert isinstance(exc.value, TeachingError)
    assert "任务" in str(exc.value) or env["s2"] in str(exc.value) or "失败" in str(exc.value)

    # Draft assignment created by review_plan_service must NOT be deleted while orphan tasks exist
    remedial_asgs = [
        a for a in td.list_assignments(course_id=env["course_id"])
        if a.get("source_review_plan_id") == rp["id"]
    ]
    assert len(remedial_asgs) == 1, "Draft assignment row was deleted despite orphan tasks remaining in learning.db!"
    draft_asg = remedial_asgs[0]
    assert draft_asg["status"] == "draft"
    assert td.get_review_plan(rp["id"])["status"] == "draft"

    # Restore _get_db so we can inspect learning.db cleanly
    monkeypatch.setattr(learning_service, "_get_db", orig_get_db)

    # Also plant a teacher task pointing to a completely missing assignment_id
    conn = learning_service._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, env["s1"], env["subject_id"])
        _insert_teacher_task(
            conn,
            task_id=f"t_missing_asg_{env['sfx']}",
            plan_id=plan_id,
            user_id=env["s1"],
            subject_id=env["subject_id"],
            assignment_id=f"asg_nonexistent_{env['sfx']}",
        )
        conn.commit()
    finally:
        conn.close()

    # get_task_buckets must NOT expose tasks pointing to draft or missing assignments
    buckets_s1 = learning_service.get_task_buckets(env["s1"], env["subject_id"])
    exposed_asgs_s1 = {
        t.get("assignment_id")
        for bucket_name in ("today", "todo", "overdue", "completed")
        for t in buckets_s1[bucket_name]
        if t.get("source") == "teacher_assignment"
    }
    assert draft_asg["id"] not in exposed_asgs_s1
    assert f"asg_nonexistent_{env['sfx']}" not in exposed_asgs_s1
    assert hist_asg["id"] in exposed_asgs_s1

    # Historical task & quiz_attempt on hist_asg must be completely untouched
    assert len(learning_service.find_teacher_tasks(env["s1"], hist_asg["id"])) == 1
    loop_conn = learning_data._get_db()
    try:
        att_row = loop_conn.execute(
            "SELECT id, source_task_id FROM quiz_attempts WHERE id=?", (hist_attempt["attempt_id"],)
        ).fetchone()
        assert att_row is not None and att_row["source_task_id"] == hist_task_s1
    finally:
        loop_conn.close()
