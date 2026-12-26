"""P1-1 边界补强（task-13）：after_reveal 只留历史，不触碰复习/学习记忆副作用。

修复前：
- _handle_quiz_attempt_review 在 after_reveal **答错** 时仍走 ensure_review_task：
  无待办时新建待办、有待办时合并（merged_count+1、due 取更早、reason/source 被覆盖）；
- _handle_quiz_attempt_memory 在 after_reveal **答错** 时仍会 set_memory 刷新 weak 推断。
修复后：
- after_reveal（无论对错）在 review / memory 两个处理器里都提前返回，完全无副作用；
- independent / review 的原有复习与记忆行为保持不变（错→建/合并/刷新，对→关闭/撤销）。
"""

from __future__ import annotations

import uuid
from datetime import date, timedelta

import pytest

from services import (
    auth_service,
    conversation_service,
    fsrs_scheduler,
    learning_data,
    learning_memory,
    learning_service,
    mastery_service,
    quiz_service,
    review_service,
    teaching_data,
    user_profiler,
)


@pytest.fixture(scope="module", autouse=True)
def _ensure_test_schemas():
    """全新 EDU_DATA_DIR 单独跑本文件时也先建表，不依赖旧测试库。"""
    learning_data._init_db()
    learning_service._init_db()
    conversation_service._init_db()
    auth_service._init_db()
    user_profiler._init_db()
    teaching_data._init_db()
    yield


def _subject(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def _question(subject: str, kp: str) -> dict:
    tag = uuid.uuid4().hex[:8]
    return quiz_service.persist_questions(subject, kp, [{
        "type": "single_choice",
        "question": f"【{tag}】{kp}：正确选项是？",
        "options": ["A. 正确", "B. 错误"],
        "answer": "A",
        "explanation": f"解析 {tag}",
    }], source="quiz")[0]


def _submit(user: str, subject: str, q: dict, answer: str) -> dict:
    return quiz_service.submit_attempt(
        user, q["id"], answer, "rws-" + uuid.uuid4().hex, subject)


def _clock(monkeypatch):
    """统一时间：让 after_reveal 前的记忆 updated_at 与 after_reveal 时刻可区分。"""
    clock = ["2026-12-26T09:00:00"]
    for mod in (quiz_service, mastery_service, review_service,
                learning_memory, learning_service):
        if hasattr(mod, "_now"):
            monkeypatch.setattr(mod, "_now", lambda: clock[0])
    return clock


def _weak_memories(user: str, kp_id: str) -> list[dict]:
    return [m for m in learning_memory.list_memory(user, include_inactive=True)
            if m.get("key") == f"weak_point:{kp_id}"]


def _pending_snap(user: str, subject: str, kp_id: str):
    row = review_service.get_pending_review_for_point(user, subject, kp_id)
    if not row:
        return None
    keys = ("id", "due_date", "status", "reason", "merged_count",
            "source_attempt_id", "updated_at")
    return {k: row.get(k) for k in keys}


def _mem_snap(mem: dict) -> dict:
    keys = ("id", "key", "value", "memory_type", "scope", "status",
            "confidence", "evidence", "updated_at", "expires_at", "note")
    return {k: mem.get(k) for k in keys}


# ==================== 1. after_reveal 答错：无待办时不新建 ====================

def test_after_reveal_wrong_without_pending_does_not_create_review(monkeypatch):
    subject = _subject("rw_ar_none")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    clock = _clock(monkeypatch)
    _ = clock
    q = _question(subject, kp)
    kp_id = q["knowledge_point_id"]

    # 先看答案、再首次作答：attempt_kind=after_reveal（即使答错也只留历史）
    quiz_service.reveal_answer(q["id"], user)
    a = _submit(user, subject, q, "B")
    assert a["attempt_kind"] == "after_reveal" and a["is_correct"] is False

    assert review_service.get_pending_review_for_point(user, subject, kp_id) is None
    assert review_service.list_review_tasks(user, subject) == []
    assert _weak_memories(user, kp_id) == []


# ==================== 2. after_reveal 答错：已有待办 due/merged_count 均不变 ====================

def test_after_reveal_wrong_keeps_existing_pending_review_unchanged(monkeypatch):
    subject = _subject("rw_ar_pending")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    clock = _clock(monkeypatch)
    q = _question(subject, kp)
    kp_id = q["knowledge_point_id"]

    a1 = _submit(user, subject, q, "B")
    assert a1["attempt_kind"] == "independent" and a1["is_correct"] is False
    pending = review_service.get_pending_review_for_point(user, subject, kp_id)
    assert pending is not None and pending["merged_count"] == 1

    # 把待办到期日改到更远的未来：after_reveal 答错若仍走 ensure_review_task，
    # 会把 due 取 min 拉回今天+1、merged_count+1，并覆盖 reason/source。
    future = (date.today() + timedelta(days=10)).isoformat()
    conn = review_service._get_db()
    try:
        conn.execute(
            "UPDATE review_tasks SET due_date=?, reason=?, merged_count=1 WHERE id=?",
            (future, "延后复测：既有待办保持不变", pending["id"]))
        conn.commit()
    finally:
        conn.close()
    before = _pending_snap(user, subject, kp_id)
    assert before["due_date"] == future and before["merged_count"] == 1

    clock[0] = "2026-12-26T09:05:00"
    quiz_service.reveal_answer(q["id"], user)
    a2 = _submit(user, subject, q, "B")
    assert a2["attempt_kind"] == "after_reveal" and a2["is_correct"] is False

    after = _pending_snap(user, subject, kp_id)
    assert after == before, "after_reveal 答错不得合并/改期/覆盖既有复习待办"
    assert after["due_date"] == future and after["merged_count"] == 1
    assert len(review_service.list_review_tasks(user, subject, status="PENDING")) == 1


# ==================== 3. after_reveal 答错：不刷新 weak 推断 ====================

def test_after_reveal_wrong_does_not_refresh_weak_memory_inference(monkeypatch):
    subject = _subject("rw_ar_memory")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    clock = _clock(monkeypatch)
    q1, q2 = (_question(subject, kp) for _ in range(2))
    kp_id = q1["knowledge_point_id"]
    assert kp_id == q2["knowledge_point_id"]
    token = "att-" + uuid.uuid4().hex
    # 两次独立答错（不是 after_reveal）→ 原行为应写入 weak 推断、生成待办
    _submit(user, subject, q1, "B")
    clock[0] = "2026-12-26T09:01:00"
    _submit(user, subject, q2, "B")
    mems = _weak_memories(user, kp_id)
    assert len(mems) == 1 and mems[0]["status"] == "active"
    assert mems[0]["updated_at"] == "2026-12-26T09:01:00"
    assert mems[0]["evidence"].get("independent_wrong") == 2
    mem_before = _mem_snap(mems[0])
    pending_before = _pending_snap(user, subject, kp_id)
    assert pending_before["merged_count"] == 2

    clock[0] = "2026-12-26T09:05:00"
    quiz_service.reveal_answer(q1["id"], user)
    a = _submit(user, subject, q1, "B")
    assert a["attempt_kind"] == "after_reveal" and a["is_correct"] is False

    mems_after = _weak_memories(user, kp_id)
    assert len(mems_after) == 1
    assert _mem_snap(mems_after[0]) == mem_before, (
        "after_reveal 答错不得 set_memory 刷新 weak 推断（updated_at/expires_at/evidence 均应不变）")
    assert _pending_snap(user, subject, kp_id) == pending_before
    # 历史也仅一条：after_reveal 没有产生新的记忆版本
    assert len(learning_memory.list_history(mems_after[0]["id"], user)) == 1


# ==================== 4. after_reveal 答对：仍不关闭待办、不撤 weak 推断 ====================

def test_after_reveal_correct_keeps_pending_review_and_weak_inference(monkeypatch):
    subject = _subject("rw_ar_correct")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    clock = _clock(monkeypatch)
    q1, q2 = (_question(subject, kp) for _ in range(2))
    kp_id = q1["knowledge_point_id"]
    _submit(user, subject, q1, "B")
    clock[0] = "2026-12-26T09:01:00"
    _submit(user, subject, q2, "B")
    mem_before = _mem_snap(_weak_memories(user, kp_id)[0])
    pending_before = _pending_snap(user, subject, kp_id)

    clock[0] = "2026-12-26T09:05:00"
    quiz_service.reveal_answer(q1["id"], user)
    a = _submit(user, subject, q1, "A")
    assert a["attempt_kind"] == "after_reveal" and a["is_correct"] is True

    assert _pending_snap(user, subject, kp_id) == pending_before, (
        "after_reveal 答对不得关闭/修改既有复习待办")
    mems = _weak_memories(user, kp_id)
    assert len(mems) == 1 and mems[0]["status"] == "active"
    assert _mem_snap(mems[0]) == mem_before, (
        "after_reveal 答对不得撤销/刷新 weak 推断（不能把看过答案当成独立答对）")


# ==================== 5. 保留 independent / review 原有副作用 ====================

def test_independent_wrong_creates_then_review_wrong_merges_and_refreshes(monkeypatch):
    subject = _subject("rw_keep_bad")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    clock = _clock(monkeypatch)
    q1, q2 = (_question(subject, kp) for _ in range(2))
    kp_id = q1["knowledge_point_id"]

    a1 = _submit(user, subject, q1, "B")
    assert a1["attempt_kind"] == "independent" and a1["is_correct"] is False
    p1 = review_service.get_pending_review_for_point(user, subject, kp_id)
    assert p1 is not None and p1["merged_count"] == 1
    assert len(p1["due_date"]) == 10

    clock[0] = "2026-12-26T09:01:00"
    _submit(user, subject, q2, "B")
    p2 = review_service.get_pending_review_for_point(user, subject, kp_id)
    assert p2["id"] == p1["id"] and p2["merged_count"] == 2
    assert p2["due_date"] == p1["due_date"]
    mems = _weak_memories(user, kp_id)
    assert len(mems) == 1 and mems[0]["status"] == "active"
    assert mems[0]["updated_at"] == "2026-12-26T09:01:00"

    # review 答错（未看答案重做）→ 仍应合并待办并刷新 weak 推断（原行为保留）
    clock[0] = "2026-12-26T09:02:00"
    a3 = _submit(user, subject, q1, "B")
    assert a3["attempt_kind"] == "review" and a3["is_correct"] is False
    p3 = review_service.get_pending_review_for_point(user, subject, kp_id)
    assert p3["id"] == p1["id"] and p3["merged_count"] == 3
    mems3 = _weak_memories(user, kp_id)
    assert len(mems3) == 1 and mems3[0]["status"] == "active"
    assert mems3[0]["updated_at"] == "2026-12-26T09:02:00"


def test_review_correct_still_closes_pending_and_revokes_weak_inference(monkeypatch):
    subject = _subject("rw_keep_good")
    user = "student_" + uuid.uuid4().hex[:8]
    kp = "定积分"
    clock = _clock(monkeypatch)
    q1, q2 = (_question(subject, kp) for _ in range(2))
    kp_id = q1["knowledge_point_id"]
    _submit(user, subject, q1, "B")
    clock[0] = "2026-12-26T09:01:00"
    _submit(user, subject, q2, "B")
    old_pending = review_service.get_pending_review_for_point(user, subject, kp_id)
    assert old_pending is not None and old_pending["merged_count"] == 2
    assert _weak_memories(user, kp_id)[0]["status"] == "active"

    # review 答对（未看答案重做）→ 原行为：关闭待办（可能另排延后复测）+ 撤销 weak 推断
    clock[0] = "2026-12-26T09:02:00"
    a = _submit(user, subject, q1, "A")
    assert a["attempt_kind"] == "review" and a["is_correct"] is True

    tasks = review_service.list_review_tasks(user, subject)
    old_after = next(t for t in tasks if t["id"] == old_pending["id"])
    assert old_after["status"] == learning_data.REVIEW_DONE, (
        "review 答对仍应关闭既有待办（after_reveal 的提前返回不得误伤 review）")
    mems = _weak_memories(user, kp_id)
    assert len(mems) == 1 and mems[0]["status"] == "superseded", (
        "review 答对仍应撤销 weak 推断")
    active = [m for m in learning_memory.list_memory(user)
              if m.get("key") == f"weak_point:{kp_id}"]
    assert active == []
