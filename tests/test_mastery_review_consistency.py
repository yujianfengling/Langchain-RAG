"""普通重练证据生命周期回归（M01–M25）。

纯计算矩阵验证独立锚点、每题最新 review、有界重复作答与视图不回退；
真实服务测试覆盖自评、教师改判、幂等、隔离及档案/图谱/证据一致性。
"""

from __future__ import annotations

from datetime import datetime, timedelta
from uuid import uuid4

import pytest

from services import (
    class_analytics, graph_bridge, learning_evidence, mastery_service,
    quiz_service, student_feedback, teacher_grading,
)
from tests.test_profile_effective_evidence_rework import (
    _bind_subject, _node, _patch_grade, _point, _short, _single, _subject, _write_graph,
)

KP = "合并同类项"
OTHER_KP = "不定积分"
T0 = datetime(2026, 12, 20, 8, 0, 0)

def _rows(events):
    counters = {}
    rows = []
    for index, event in enumerate(events, 1):
        question_id, kind, correct = event[:3]
        grade = event[3] if len(event) > 3 else "graded"
        counters[question_id] = counters.get(question_id, 0) + 1
        rows.append({
            "id": f"attempt-{index}",
            "question_id": question_id,
            "attempt_no": counters[question_id],
            "attempt_kind": kind,
            "is_correct": correct,
            "grade_status": grade,
            "created_at": (T0 + timedelta(minutes=index)).isoformat(),
            "_rowid": index,
        })
    return rows

def _expected(anchors, reviews):
    if not anchors:
        return None
    weighted_correct = sum(bool(value) for value in anchors) + 0.5 * sum(bool(value) for value in reviews)
    weighted_total = len(anchors) + 0.5 * len(reviews)
    return round((1 + weighted_correct) / (2 + weighted_total), 4)

def _assert_view(rows, anchors, reviews):
    view = mastery_service.build_latest_view_from_rows(rows)
    assert view["latest_mastery_level"] == _expected(anchors, reviews)
    assert view["latest_evidence_count"] == len(anchors)
    assert view["latest_independent_correct"] == sum(bool(value) for value in anchors)
    assert view["latest_independent_wrong"] == sum(not bool(value) for value in anchors)
    assert view["latest_review_correct"] == sum(bool(value) for value in reviews)
    assert view["latest_review_wrong"] == sum(not bool(value) for value in reviews)
    return view

def _plain(monkeypatch, count=2):
    monkeypatch.setattr("services.fsrs_scheduler.list_cards", lambda *args, **kwargs: [])
    subject = _subject("mastery_review_final")
    user = "student_" + uuid4().hex[:10]
    questions = _single(subject, KP, count)
    return subject, user, questions

def _submit(user, subject, question, correct, token=None):
    return quiz_service.submit_attempt(
        user, question["id"], "A" if correct else "B", token or uuid4().hex, subject,
    )

@pytest.mark.parametrize(
    "events,anchors,reviews,baseline_count,baseline",
    [
        (["q1|independent|1", "q2|independent|0", "q2|review|0"], [1, 0], [0], 2, 0.5),
        (["q1|independent|0", "q2|independent|0", "q2|review|0"], [0, 0], [0], 2, 0.25),
        (["q1|independent|0", "q1|review|1"], [0], [1], 1, round(1 / 3, 4)),
        (["q1|independent|1", "q1|review|0"], [1], [0], 1, round(2 / 3, 4)),
        (["q1|independent|0", "q1|review|1", "q1|review|0"], [0], [0], 1, round(1 / 3, 4)),
        (["q1|independent|1", "q1|review|0", "q1|review|1"], [1], [1], 1, round(2 / 3, 4)),
        (["q1|independent|1", "q2|independent|0", "q1|review|1", "q2|review|0"], [1, 0], [1, 0], 2, 0.5),
    ],
    ids=["M01", "M02", "M04", "M05", "M06", "M07", "M08"],
)
def test_review_sequence_matrix(events, anchors, reviews, baseline_count, baseline):
    decoded = []
    for event in events:
        question_id, kind, correct = event.split("|")
        decoded.append((question_id, kind, int(correct)))
    rows = _rows(decoded)
    assert mastery_service.build_latest_view_from_rows(rows[:baseline_count])["latest_mastery_level"] == baseline
    view = _assert_view(rows, anchors, reviews)
    if reviews and not reviews[-1]:
        assert view["latest_mastery_level"] <= baseline

@pytest.mark.parametrize("correct", [0, 1], ids=["M03-repeat-wrong", "M03-repeat-correct"])
def test_repeated_same_question_review_is_bounded(correct):
    events = [("q1", "independent", correct)]
    expected = None
    for count in (1, 2, 8, 20):
        rows = _rows(events + [("q1", "review", correct)] * count)
        view = _assert_view(rows, [correct], [correct])
        if expected is None:
            expected = view["latest_mastery_level"]
        assert view["latest_mastery_level"] == expected
        assert len(mastery_service.latest_countable_attempts(rows)) == 2
        assert view["history_attempt_count"] == count + 1

def test_m06_m07_direction_comes_from_latest_review_not_history_best():
    wrong_then_right = _rows([("q1", "independent", 0), ("q1", "review", 1), ("q1", "review", 0)])
    assert _assert_view(wrong_then_right[:2], [0], [1])["latest_mastery_level"] > _expected([0], [])
    assert _assert_view(wrong_then_right, [0], [0])["latest_mastery_level"] < _expected([0], [1])
    right_then_wrong = _rows([("q1", "independent", 1), ("q1", "review", 0), ("q1", "review", 1)])
    assert _assert_view(right_then_wrong[:2], [1], [0])["latest_mastery_level"] < _expected([1], [])
    assert _assert_view(right_then_wrong, [1], [1])["latest_mastery_level"] > _expected([1], [0])

def test_m08_latest_view_never_falls_back_when_all_questions_have_reviews():
    rows = _rows([("q1", "independent", 1), ("q2", "independent", 0),
                  ("q1", "review", 1), ("q2", "review", 0)])
    view = _assert_view(rows, [1, 0], [1, 0])
    metrics = mastery_service.effective_learning_metrics({
        "latest_view": view, "mastery_level": 0.99, "evidence_count": 99,
    })
    assert metrics["source"] == "latest_view"
    assert metrics["mastery_level"] == view["latest_mastery_level"]
    assert metrics["evidence_count"] == 2

@pytest.mark.parametrize("correct", [True, False], ids=["M09-reveal-correct", "M10-reveal-wrong"])
def test_after_reveal_is_history_only(monkeypatch, correct):
    subject, user, questions = _plain(monkeypatch)
    question = questions[0]
    _submit(user, subject, question, False)
    before = mastery_service.compute_latest_evidence_mastery(user, subject, KP)
    quiz_service.reveal_answer(question["id"], user)
    result = _submit(user, subject, question, correct)
    after = mastery_service.compute_latest_evidence_mastery(user, subject, KP)
    assert result["attempt_kind"] == "after_reveal"
    for key in ("latest_mastery_level", "latest_evidence_count", "latest_independent_wrong",
                "latest_review_correct", "latest_review_wrong", "latest_last_evidence_at"):
        assert after[key] == before[key]
    assert after["history_attempt_count"] == before["history_attempt_count"] + 1
    rows = quiz_service.list_attempts(user, subject)
    assert result["attempt_id"] not in learning_evidence.compute_latest_effective_ids(rows)

def test_m11_m12_self_evaluation_is_one_way_strict(monkeypatch):
    subject, user, _ = _plain(monkeypatch, count=1)
    short = _short(subject, KP, 1)[0]
    with _patch_grade(False):
        judged_wrong = quiz_service.submit_attempt(user, short["id"], "回答", uuid4().hex, subject)
    before = mastery_service.compute_latest_evidence_mastery(user, subject, KP)
    quiz_service.self_evaluate(judged_wrong["attempt_id"], user, True)
    after = mastery_service.compute_latest_evidence_mastery(user, subject, KP)
    assert after["latest_independent_wrong"] == 1
    assert after["latest_mastery_level"] == before["latest_mastery_level"]
    other_user = user + "_strict"
    with _patch_grade(True):
        judged_right = quiz_service.submit_attempt(other_user, short["id"], "回答", uuid4().hex, subject)
    quiz_service.self_evaluate(judged_right["attempt_id"], other_user, False)
    changed = mastery_service.compute_latest_evidence_mastery(other_user, subject, KP)
    assert changed["latest_independent_correct"] == 0
    assert changed["latest_independent_wrong"] == 1
    assert changed["latest_mastery_level"] == round(1 / 3, 4)

@pytest.mark.parametrize("initial,revised", [(True, False), (False, True)], ids=["M13-correct-to-wrong", "M14-wrong-to-correct"])
def test_teacher_regrade_recomputes_original_anchor(monkeypatch, initial, revised):
    monkeypatch.setattr("services.fsrs_scheduler.list_cards", lambda *args, **kwargs: [])
    ctx = _bind_subject("mrr")
    subject, user = ctx["subject_id"], ctx["student_id"]
    question = _single(subject, KP, 1)[0]
    attempt = _submit(user, subject, question, initial)
    teacher_grading.regrade_attempt(ctx["teacher_id"], ctx["class_id"], attempt["attempt_id"], revised, "复核改判")
    view = _assert_view(quiz_service.list_attempts(user, subject), [revised], [])
    stored = mastery_service.get_mastery(user, subject, KP)
    assert stored["mastery_level"] == view["latest_mastery_level"]
    assert stored["independent_correct_count"] == int(revised)
    assert stored["independent_wrong_count"] == int(not revised)

@pytest.mark.parametrize(
    "correct,grade,expected_anchors",
    [(None, "pending_grade", []), (0, "valid_zero", [0])],
    ids=["M15-pending", "M16-valid-zero"],
)
def test_pending_and_valid_zero(correct, grade, expected_anchors):
    rows = _rows([("q1", "independent", correct, grade)])
    view = _assert_view(rows, expected_anchors, [])
    if correct is None:
        assert view["history_attempt_count"] == 0
    else:
        assert view["history_wrong_count"] == 1

def test_m17_same_client_token_is_idempotent(monkeypatch):
    subject, user, questions = _plain(monkeypatch, count=1)
    token = "same-" + uuid4().hex
    first = _submit(user, subject, questions[0], False, token)
    second = _submit(user, subject, questions[0], False, token)
    assert second["attempt_id"] == first["attempt_id"]
    rows = quiz_service.list_attempts(user, subject)
    assert len(rows) == 1
    _assert_view(rows, [0], [])

def test_m18_same_student_different_knowledge_points_are_isolated(monkeypatch):
    subject, user, questions = _plain(monkeypatch, count=1)
    _submit(user, subject, questions[0], False)
    _submit(user, subject, questions[0], False)
    other = _single(subject, OTHER_KP, 1)[0]
    _submit(user, subject, other, True)
    _assert_view([row for row in quiz_service.list_attempts(user, subject)
                  if row["question_id"] == questions[0]["id"]], [0], [0])
    other_view = mastery_service.compute_latest_evidence_mastery(user, subject, OTHER_KP)
    assert other_view["latest_mastery_level"] == round(2 / 3, 4)
    assert other_view["latest_independent_wrong"] == 0

def test_m19_different_students_same_question_are_isolated(monkeypatch):
    subject, user, questions = _plain(monkeypatch, count=1)
    other_user = user + "_other"
    _submit(user, subject, questions[0], False)
    _submit(other_user, subject, questions[0], True)
    assert mastery_service.compute_latest_evidence_mastery(user, subject, KP)["latest_mastery_level"] == round(1 / 3, 4)
    assert mastery_service.compute_latest_evidence_mastery(other_user, subject, KP)["latest_mastery_level"] == round(2 / 3, 4)
    assert len(quiz_service.list_attempts(user, subject)) == 1
    assert len(quiz_service.list_attempts(other_user, subject)) == 1

def test_m20_review_without_independent_anchor_stays_unassessed():
    rows = _rows([("q1", "review", 1), ("q1", "review", 0)])
    view = _assert_view(rows, [], [0])
    metrics = mastery_service.effective_learning_metrics({
        "latest_view": view, "mastery_level": 0.9, "evidence_count": 9,
        "independent_correct_count": 9,
    })
    assert metrics["source"] == "latest_view"
    assert metrics["mastery_level"] is None and metrics["evidence_count"] == 0
    assert mastery_service.classify_learning_state(metrics)["display_status"] == "unassessed"


def test_m15_pending_source_clears_stale_score_but_empty_source_keeps_legacy(monkeypatch):
    subject, user, questions = _plain(monkeypatch, count=1)
    _submit(user, subject, questions[0], True)
    with quiz_service._get_db() as conn:
        conn.execute("UPDATE quiz_attempts SET is_correct=NULL, grade_status='pending_grade' WHERE user_id=?", (user,))
        conn.commit()
    rebuilt = mastery_service.rebuild_point_from_attempts(user, subject, KP)
    assert rebuilt["source_attempt_count"] == 1 and rebuilt["attempts_replayed"] == 0
    assert rebuilt["mastery_level"] is None and rebuilt["evidence_count"] == 0
    latest = mastery_service.compute_latest_evidence_mastery(user, subject, KP)
    assert latest["source_attempt_count"] == 1 and latest["latest_mastery_level"] is None
    metrics = mastery_service.effective_learning_metrics({
        "latest_view": latest, "mastery_level": 0.9, "evidence_count": 9,
    })
    assert metrics["source"] == "latest_view" and metrics["mastery_level"] is None

    legacy_user = user + "_summary_only"
    mastery_service.record_evidence(
        legacy_user, subject, KP, False, "independent",
        source_attempt_id="legacy-summary-only-" + uuid4().hex,
    )
    legacy = mastery_service.get_mastery(legacy_user, subject, KP)
    assert legacy["latest_view"]["source_attempt_count"] == 0
    legacy_metrics = mastery_service.effective_learning_metrics(legacy)
    assert legacy_metrics["source"] == "cumulative"
    assert legacy_metrics["mastery_level"] == round(1 / 3, 4)

def test_m21_legacy_defaults_and_exact_kp_fallback():
    rows = [
        {"id": "new-target", "question_id": "q1", "attempt_no": 1, "attempt_kind": "independent",
         "is_correct": 1, "knowledge_point_id": "kp-target", "knowledge_point_name": KP, "_rowid": 1},
        {"id": "other-id", "question_id": "q2", "attempt_no": 1, "attempt_kind": "independent",
         "is_correct": 1, "knowledge_point_id": "kp-other", "knowledge_point_name": KP, "_rowid": 2},
        {"id": "legacy-target", "question_id": "q3", "attempt_no": 1, "attempt_kind": None,
         "is_correct": 0, "knowledge_point_id": "", "knowledge_point_name": KP, "_rowid": 3},
        {"id": "substring", "question_id": "q4", "attempt_no": 1, "attempt_kind": "independent",
         "is_correct": 1, "knowledge_point_id": "", "knowledge_point_name": "不定", "_rowid": 4},
    ]
    selected = mastery_service._rows_for_mastery_point(rows, "kp-target", KP)
    assert {row["id"] for row in selected} == {"new-target", "legacy-target"}
    _assert_view(selected, [1, 0], [])

def test_m22_cross_day_independent_correct_not_same_day_review():
    rows = _rows([("q1", "independent", 1), ("q2", "independent", 1)])
    rows[1]["created_at"] = (T0 + timedelta(days=1, minutes=2)).isoformat()
    view = mastery_service.build_latest_view_from_rows(rows)
    assert view["latest_spaced_review"] is True
    review_rows = _rows([("q1", "independent", 0), ("q1", "review", 1)])
    review_rows[1]["created_at"] = (T0 + timedelta(days=2)).isoformat()
    review_view = mastery_service.build_latest_view_from_rows(review_rows)
    assert review_view["latest_spaced_review"] is False
    assert review_view["latest_consolidated"] is False

def test_m23_m24_m25_real_rebuild_and_all_views_agree(monkeypatch):
    monkeypatch.setattr("services.fsrs_scheduler.list_cards", lambda *args, **kwargs: [])
    ctx = _bind_subject("mrf")
    subject, user = ctx["subject_id"], ctx["student_id"]
    _write_graph(subject, [{"id": "graph_review", "label": KP}])
    q1, q2 = _single(subject, KP, 2)
    _submit(user, subject, q1, True)
    _submit(user, subject, q2, False)
    before = mastery_service.compute_latest_evidence_mastery(user, subject, KP)
    detail_before = class_analytics.student_profile_detail(ctx["teacher_id"], ctx["class_id"], user, days=30)
    formal_before = next(row for row in detail_before["knowledge_points"] if row["knowledge_point"] == KP)
    review = _submit(user, subject, q2, False)
    assert review["attempt_kind"] == "review" and review["is_correct"] is False
    view = _assert_view(quiz_service.list_attempts(user, subject), [1, 0], [0])
    assert view["latest_mastery_level"] < before["latest_mastery_level"]
    rebuilt = mastery_service.rebuild_point_from_attempts(user, subject, KP)
    stored = mastery_service.get_mastery(user, subject, KP)
    assert rebuilt["mastery_level"] == stored["mastery_level"] == view["latest_mastery_level"]
    assert stored["independent_wrong_count"] == 1 and stored["review_wrong_count"] == 1
    feedback = student_feedback.get_student_feedback_summary(user, subject, days=30)
    point = _point(feedback, KP)
    node = _node(graph_bridge.build_student_graph_overlay(user, subject), "graph_review")["learning_state"]
    evidence = learning_evidence.get_student_knowledge_point_evidence(user, subject, q1["knowledge_point_id"])
    detail = class_analytics.student_profile_detail(ctx["teacher_id"], ctx["class_id"], user, days=30)
    teacher_row = next(row for row in detail["knowledge_points"] if row["knowledge_point"] == KP)
    keys = ("mastery_level", "evidence_count", "correct_count", "wrong_count", "display_status")
    expected_state = {key: point[key] for key in keys}
    assert {key: node[key] for key in keys} == expected_state
    assert {key: evidence["learning_state"][key] for key in keys} == expected_state
    assert {key: teacher_row["learning_state"][key] for key in keys} == expected_state
    assert point["display_status"] == "weak"
    assert "近期表现良好" not in point["status_reason"]
    assert evidence["recommended_action"] == point["recommended_action"] == teacher_row["recommended_action"]
    assert evidence["attempts_total"] == 3
    effective = learning_evidence.compute_latest_effective_ids(quiz_service.list_attempts(user, subject))
    assert len(effective) == 3
    assert all(item["latest_effective"] for item in evidence["attempts"])
    for key in ("valid_count", "full_score", "earned_score", "score_rate", "status", "zero_count"):
        assert teacher_row[key] == formal_before[key]

def test_m25_review_wrong_cannot_produce_positive_state_even_without_independent_wrong():
    rows = _rows([("q1", "independent", 1), ("q1", "review", 0)])
    view = _assert_view(rows, [1], [0])
    state = mastery_service.classify_learning_state(mastery_service.effective_learning_metrics({"latest_view": view}))
    assert state["display_status"] in {"weak", "developing", "forgetting"}
    assert "近期表现良好" not in state["status_reason"]
    assert state["long_term_confirmed"] is False


def test_review_wrong_after_two_independent_correct_never_leaks_positive_copy(monkeypatch):
    """P1-1 回归：两题独立答对后重练其中一题答错 → developing 但不得输出正向推荐。

    classify 已给出"最近复习仍有 1 次答错"的负向 status_reason；此测试锁定
    recommended_action / 证据详情 / 教师教学建议同样不出现"近期表现良好"或
    "已通过间隔复测"，且建议回到基础巩固（不再宣称可直接间隔复测）。
    """
    subject, user, questions = _plain(monkeypatch, count=2)
    _submit(user, subject, questions[0], True)
    _submit(user, subject, questions[1], True)
    review = _submit(user, subject, questions[0], False)
    assert review["attempt_kind"] == "review" and review["is_correct"] is False

    feedback = student_feedback.get_student_feedback_summary(user, subject, days=30)
    point = _point(feedback, KP)
    assert point["mastery_level"] == round(3 / 4.5, 4)  # (2 对 + 1 权重0.5复习错 + 1 先验)/4.5
    assert point["evidence_count"] == 2
    assert point["wrong_count"] == 0 and point["review_wrong_count"] == 1
    assert point["display_status"] == "developing"
    assert point["long_term_confirmed"] is False
    assert "近期表现良好" not in point["status_reason"]
    assert "已通过间隔复测" not in point["status_reason"]
    action = point["recommended_action"]
    assert action["type"] == "adaptive_quiz"
    assert "巩固练习" in action["label"]
    assert "近期表现良好" not in action["reason"]
    assert "已通过间隔复测" not in action["reason"]
    assert "复习" in action["reason"] and "1" in action["reason"]

    kp_id = questions[0]["knowledge_point_id"]
    evidence = learning_evidence.get_student_knowledge_point_evidence(user, subject, kp_id)
    assert evidence["recommended_action"] == action
    assert "近期表现良好" not in evidence["recommended_action"]["reason"]
    assert evidence["learning_state"]["display_status"] == "developing"
    assert evidence["learning_state"]["review_wrong_count"] == 1
    suggestion = learning_evidence.build_teaching_suggestion(evidence["learning_state"])
    assert "近期表现良好" not in suggestion
    assert "复习" in suggestion and "1" in suggestion


def test_m25_weak_from_review_wrong_advice_does_not_claim_zero_independent_wrong(monkeypatch):
    """1 独立对 + 1 复习错 → weak；建议文案须说明复习错，而不是"独立错 0 次"。"""
    subject, user, questions = _plain(monkeypatch, count=1)
    _submit(user, subject, questions[0], True)
    review = _submit(user, subject, questions[0], False)
    assert review["attempt_kind"] == "review"
    point = _point(student_feedback.get_student_feedback_summary(user, subject, days=30), KP)
    assert point["mastery_level"] == round(2 / 3.5, 4)
    assert point["display_status"] == "weak"
    assert point["wrong_count"] == 0 and point["review_wrong_count"] == 1
    action = point["recommended_action"]
    assert action["type"] == "adaptive_quiz"
    assert "复习错 1 次" in action["reason"]
    assert "独立错 0 次" not in action["reason"]
    assert "近期表现良好" not in point["status_reason"]
    assert "近期表现良好" not in action["reason"]


def test_m22b_crossday_consolidation_is_not_claimed_after_latest_review_wrong():
    """跨天独立巩固后最新复习答错：不得仍宣称已巩固/间隔复测已满足。"""
    rows = _rows([("q1", "independent", True), ("q2", "independent", True)])
    rows[1]["created_at"] = (T0 + timedelta(days=1, minutes=2)).isoformat()
    base = mastery_service.build_latest_view_from_rows(rows)
    assert base["latest_spaced_review"] is True and base["latest_consolidated"] is True
    rows.append({
        "id": "attempt-review-wrong", "question_id": "q1", "attempt_no": 2,
        "attempt_kind": "review", "is_correct": False, "grade_status": "graded",
        "created_at": (T0 + timedelta(days=2)).isoformat(), "_rowid": 3,
    })
    view = mastery_service.build_latest_view_from_rows(rows)
    assert view["latest_mastery_level"] == round(3 / 4.5, 4)
    assert view["latest_review_wrong"] == 1
    assert view["latest_spaced_review"] is False
    assert view["latest_consolidated"] is False
    eff = mastery_service.effective_learning_metrics({"latest_view": view})
    assert eff["consolidated"] is False and eff["spaced_review"] is False
    state = mastery_service.classify_learning_state(eff)
    assert state["display_status"] == "developing"
    assert state["long_term_confirmed"] is False
    action = learning_evidence.build_recommended_action(
        display_status=state["display_status"], metrics=eff, kp_name=KP)
    assert "近期表现良好" not in action["reason"]
    assert "已通过间隔复测" not in action["reason"]


def test_retry_after_rebuild_failure_reconciles_stored_row_with_latest_view(monkeypatch):
    """P2-1：增量提交后 rebuild 失败 → 重试必须校准，而不是永远滞留增量脏值。"""
    from services import learning_events
    subject, user, questions = _plain(monkeypatch, count=2)
    q1, q2 = questions
    _submit(user, subject, q1, False)
    _submit(user, subject, q2, True)
    _submit(user, subject, q2, False)          # 复习答错：review_wrong=1 / 0.4444
    before = mastery_service.get_mastery(user, subject, KP)
    assert before["review_wrong_count"] == 1
    assert before["mastery_level"] == round(2 / 4.5, 4)

    original_rebuild = mastery_service.rebuild_point_from_attempts
    state = {"fail": True}

    def _fail_once(*args, **kwargs):
        if state["fail"]:
            state["fail"] = False
            raise mastery_service.MasteryServiceError("模拟重算失败")
        return original_rebuild(*args, **kwargs)

    monkeypatch.setattr(mastery_service, "rebuild_point_from_attempts", _fail_once)
    failed = _submit(user, subject, q2, False)  # 第二次复习错：增量会变成 review_wrong=2 / 0.4
    assert failed["attempt_kind"] == "review"
    stored_dirty = mastery_service.get_mastery(user, subject, KP)
    assert stored_dirty["review_wrong_count"] == 2  # 增量先提交，随后 rebuild 失败
    assert learning_events.retry_failed_events(limit=50, user_id=user)["succeeded"] >= 1

    stored = mastery_service.get_mastery(user, subject, KP)
    view = mastery_service.compute_latest_evidence_mastery(user, subject, KP, q1["knowledge_point_id"])
    assert stored["review_wrong_count"] == view["latest_review_wrong"] == 1
    assert stored["mastery_level"] == view["latest_mastery_level"] == round(2 / 4.5, 4)
    assert stored["evidence_count"] == view["latest_evidence_count"] == 2
