"""Rework Batch 002-B Extra B TDD tests: concurrent reference check vs BEGIN IMMEDIATE DELETE.

Covers:
1. `_ensure_teacher_task_unique_index`: simulated hook injecting `task_adjustments` (same-DB)
   and `quiz_attempts` (cross-DB) right before `BEGIN IMMEDIATE` -> must be detected inside
   the lock, preserved, and reported as conflicts without deleting referenced rows.
2. `delete_orphan_teacher_tasks`: simulated hook injecting `task_adjustments` and
   `quiz_attempts` right before `BEGIN IMMEDIATE` -> must be detected inside the lock,
   skipped via `skipped_referenced`, and never deleted.
3. Fail-safe on `learning_loop.db` error inside lock -> rolls back cleanly, deletes 0 rows.
4. Real concurrent writer thread (`learning.db` `task_adjustments`) -> serialized cleanly,
   zero dangling references.
"""

from __future__ import annotations

import sqlite3
import threading
import time
import uuid

import pytest

from services import (
    agent_runtime,
    auth_service,
    conversation_service,
    learning_data,
    learning_memory,
    learning_service,
    mastery_service,
    plan_adjustment,
    subject_service,
    teaching_data as td,
    user_profiler,
)


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    """Isolate every SQLite DB to tmp_path so repo data/ is never touched."""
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
    assignment_id: str,
    status: str = "TODO",
    completed_at: str | None = None,
    created_at: str = "2026-10-01T08:00:00",
) -> None:
    conn.execute(
        """INSERT INTO learning_tasks
           (id, plan_id, subject_id, user_id, task_type, title, status,
            completed_at, source, assignment_id, created_at)
           VALUES (?,?,?,?, 'QUIZ', '并发竞态任务', ?, ?, 'teacher_assignment', ?, ?)""",
        (task_id, plan_id, subject_id, user_id, status, completed_at, assignment_id, created_at),
    )


def _insert_task_adjustment(learn_db_path: str, *, adj_id: str, task_id: str, user_id: str) -> None:
    c = sqlite3.connect(learn_db_path, timeout=5)
    try:
        c.execute("PRAGMA busy_timeout=5000")
        c.execute(
            """INSERT INTO task_adjustments (id, task_id, user_id, old_date, new_date, reason, created_at)
               VALUES (?,?,?,?,?,?,?)""",
            (adj_id, task_id, user_id, "2026-10-01", "2026-10-02", "竞态顺延", "2026-10-01T10:00:00"),
        )
        c.commit()
    finally:
        c.close()


def _insert_quiz_attempt(
    *,
    attempt_id: str,
    user_id: str,
    subject_id: str,
    question_id: str,
    source_task_id: str,
) -> None:
    loop_conn = learning_data._get_db()
    try:
        loop_conn.execute(
            """INSERT INTO quiz_attempts
               (id, user_id, subject_id, question_id, attempt_no, attempt_kind,
                user_answer, correct_option_id, is_correct, grade_status,
                source_task_id, client_token, score, full_score, result_status, created_at)
               VALUES (?,?,?,?, 1, 'independent', 'A', 'A', 1, 'graded', ?, ?, 2.0, 2.0, 'valid_score', '2026-10-01T10:01:00')""",
            (attempt_id, user_id, subject_id, question_id, source_task_id, f"tok_{attempt_id}"),
        )
        loop_conn.commit()
    finally:
        loop_conn.close()


class _BeginImmediateHookConn:
    """Wraps a sqlite3.Connection and triggers `on_before_begin` right before `BEGIN IMMEDIATE`."""

    def __init__(self, real: sqlite3.Connection, on_before_begin):
        self._real = real
        self._on_before_begin = on_before_begin
        self._fired = False

    def execute(self, sql: str, *args, **kwargs):
        norm = " ".join(sql.split()).upper()
        if norm == "BEGIN IMMEDIATE" and not self._fired:
            self._fired = True
            self._on_before_begin()
        return self._real.execute(sql, *args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._real, name)


def test_dedupe_race_references_injected_right_before_begin_immediate():
    """References in task_adjustments & quiz_attempts arriving right before BEGIN IMMEDIATE must NOT be deleted."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"
    t_keep = f"t_keep_{sfx}"
    t_adj = f"t_adj_{sfx}"
    t_att = f"t_att_{sfx}"
    t_free = f"t_free_{sfx}"

    conn = learning_service._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")

        _insert_teacher_task(
            conn, task_id=t_keep, plan_id=plan_id, user_id=uid, subject_id=sid,
            assignment_id=aid, status="COMPLETED", completed_at="2026-10-01T08:05:00",
            created_at="2026-10-01T08:00:00",
        )
        for idx, tid in enumerate((t_adj, t_att, t_free), start=1):
            _insert_teacher_task(
                conn, task_id=tid, plan_id=plan_id, user_id=uid, subject_id=sid,
                assignment_id=aid, status="TODO", created_at=f"2026-10-01T09:0{idx}:00",
            )
        conn.commit()

        # Pre-seed reference on t_keep so conflict detection keeps t_keep + t_adj + t_att
        _insert_quiz_attempt(
            attempt_id=f"att_keep_{sfx}",
            user_id=uid,
            subject_id=sid,
            question_id=f"qk_{sfx}",
            source_task_id=t_keep,
        )

        def _inject_race_refs():
            _insert_task_adjustment(
                learning_service.DB_PATH,
                adj_id=f"adj_race_{sfx}",
                task_id=t_adj,
                user_id=uid,
            )
            _insert_quiz_attempt(
                attempt_id=f"att_race_{sfx}",
                user_id=uid,
                subject_id=sid,
                question_id=f"qr_{sfx}",
                source_task_id=t_att,
            )

        hooked = _BeginImmediateHookConn(conn, _inject_race_refs)
        report = learning_service._ensure_teacher_task_unique_index(hooked)
        assert hooked._fired, "Expected BEGIN IMMEDIATE to be acquired"

        rows = conn.execute(
            "SELECT id, archived_at, archive_reason FROM learning_tasks WHERE user_id=? AND assignment_id=?",
            (uid, aid),
        ).fetchall()
        active_ids = {r["id"] for r in rows if r["archived_at"] is None}
        archived_map = {r["id"]: r["archive_reason"] for r in rows if r["archived_at"] is not None}
        assert t_keep in active_ids
        assert t_adj in active_ids, "Newly referenced task_adjustments row was archived!"
        assert t_att in active_ids, "Newly referenced quiz_attempts row was archived!"
        assert t_free not in active_ids, "Unreferenced duplicate should be archived"
        assert archived_map == {t_free: "dedupe_duplicate_teacher_task"}
        assert report["removed"] == 0
        assert report["archived"] == 1
        assert report["rows_preserved"] is True
        assert len(report["conflicts"]) == 1
        assert set(report["conflicts"][0]["preserved_task_ids"]) == {t_keep, t_adj, t_att}
        assert report["index_created"] is False
    finally:
        conn.close()


def test_delete_orphan_race_references_injected_right_before_begin_immediate(monkeypatch):
    """delete_orphan_teacher_tasks must see task_adjustments & quiz_attempts injected right before BEGIN IMMEDIATE."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"
    t_adj = f"t_adj_{sfx}"
    t_att = f"t_att_{sfx}"
    t_free = f"t_free_{sfx}"

    conn = learning_service._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        conn.execute("DROP INDEX IF EXISTS idx_unique_teacher_assignment_task")
        for idx, tid in enumerate((t_adj, t_att, t_free), start=1):
            _insert_teacher_task(
                conn, task_id=tid, plan_id=plan_id, user_id=uid, subject_id=sid,
                assignment_id=aid, status="TODO", created_at=f"2026-10-01T09:0{idx}:00",
            )
        conn.commit()
    finally:
        conn.close()

    orig_get_db = learning_service._get_db

    def _inject_race_refs():
        _insert_task_adjustment(
            learning_service.DB_PATH,
            adj_id=f"adj_orp_{sfx}",
            task_id=t_adj,
            user_id=uid,
        )
        _insert_quiz_attempt(
            attempt_id=f"att_orp_{sfx}",
            user_id=uid,
            subject_id=sid,
            question_id=f"qo_{sfx}",
            source_task_id=t_att,
        )

    hook_state = {"fired": False}

    def _wrapped_get_db():
        real = orig_get_db()
        if not hook_state["fired"]:
            def _fire():
                hook_state["fired"] = True
                _inject_race_refs()
            return _BeginImmediateHookConn(real, _fire)
        return real

    monkeypatch.setattr(learning_service, "_get_db", _wrapped_get_db)

    res = learning_service.delete_orphan_teacher_tasks(aid, task_ids=[t_adj, t_att, t_free])
    assert hook_state["fired"], "Expected BEGIN IMMEDIATE to be acquired"
    assert res["deleted"] == 0
    assert res["archived"] == 1
    assert res["rows_preserved"] is True
    assert set(res["skipped_referenced"]) == {t_adj, t_att}

    verify_conn = orig_get_db()
    try:
        rows = verify_conn.execute(
            "SELECT id, archived_at, archive_reason FROM learning_tasks WHERE assignment_id=?",
            (aid,),
        ).fetchall()
        active_ids = {r["id"] for r in rows if r["archived_at"] is None}
        archived_map = {r["id"]: r["archive_reason"] for r in rows if r["archived_at"] is not None}
        assert active_ids == {t_adj, t_att}, f"Expected referenced rows kept active, got {active_ids}"
        assert archived_map == {t_free: "publish_rollback_orphan"}
    finally:
        verify_conn.close()


def test_fail_safe_on_loop_db_error_aborts_deletion(monkeypatch):
    """If learning_loop.db fails during reference check inside lock, rollback and delete 0 rows."""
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

        monkeypatch.setattr(
            learning_data,
            "_get_db",
            lambda: (_ for _ in ()).throw(sqlite3.OperationalError("simulated loop db lock")),
        )

        with pytest.raises(sqlite3.OperationalError, match="simulated loop db lock"):
            learning_service._ensure_teacher_task_unique_index(conn)
        assert not conn.in_transaction

        with pytest.raises(sqlite3.OperationalError, match="simulated loop db lock"):
            learning_service.delete_orphan_teacher_tasks(aid, task_ids=[t2])

        rows = conn.execute(
            "SELECT id FROM learning_tasks WHERE assignment_id=? ORDER BY id",
            (aid,),
        ).fetchall()
        assert {r["id"] for r in rows} == {t1, t2}
    finally:
        conn.close()


def test_concurrent_same_db_writer_thread_serialized():
    """Real concurrent thread inserting task_adjustments on learning.db never creates dangling ref."""
    sfx = uuid.uuid4().hex[:8]
    uid = f"u_{sfx}"
    sid = f"subj_{sfx}"
    aid = f"asg_{sfx}"
    t_cand = f"t_cand_{sfx}"

    conn = learning_service._get_db()
    try:
        plan_id = learning_service._ensure_active_plan(conn, uid, sid)
        _insert_teacher_task(
            conn, task_id=t_cand, plan_id=plan_id, user_id=uid, subject_id=sid,
            assignment_id=aid, status="TODO", created_at="2026-10-01T09:00:00",
        )
        conn.commit()
    finally:
        conn.close()

    errors: list[Exception] = []
    started = threading.Event()

    def _writer():
        try:
            started.set()
            c = sqlite3.connect(learning_service.DB_PATH, timeout=10)
            try:
                c.execute("PRAGMA busy_timeout=5000")
                c.execute("BEGIN IMMEDIATE")
                # Only insert adjustment if task still exists (realistic app FK check)
                row = c.execute("SELECT 1 FROM learning_tasks WHERE id=?", (t_cand,)).fetchone()
                if row:
                    c.execute(
                        """INSERT INTO task_adjustments
                           (id, task_id, user_id, old_date, new_date, reason, created_at)
                           VALUES (?,?,?,?,?,?,?)""",
                        (f"adj_th_{sfx}", t_cand, uid, "2026-10-01", "2026-10-03", "并发写", "2026-10-01T11:00:00"),
                    )
                c.commit()
            finally:
                c.close()
        except Exception as exc:
            errors.append(exc)

    t = threading.Thread(target=_writer)
    t.start()
    started.wait(timeout=2)
    time.sleep(0.005)
    learning_service.delete_orphan_teacher_tasks(aid, task_ids=[t_cand])
    t.join(timeout=5)

    assert not errors, f"Unexpected writer thread errors: {errors!r}"
    vconn = learning_service._get_db()
    try:
        adj_exists = vconn.execute(
            "SELECT task_id FROM task_adjustments WHERE id=?", (f"adj_th_{sfx}",)
        ).fetchone()
        task_exists = vconn.execute(
            "SELECT id FROM learning_tasks WHERE id=?", (t_cand,)
        ).fetchone()
        if adj_exists is not None:
            assert task_exists is not None, "Dangling task_adjustments reference left behind!"
    finally:
        vconn.close()
