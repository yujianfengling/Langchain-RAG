"""同一知识点在个人档案与图谱中的长期巩固判定必须一致。"""

import uuid

from tests.test_profile_kg_chain import _seed_mini_graph


def test_same_day_success_needs_spaced_review_in_both_views(
    pytestconfig,
    monkeypatch,
):
    from config.path_config import get_data_dir
    from services import (
        fsrs_scheduler,
        graph_bridge,
        quiz_service,
        student_feedback,
    )

    assert str(get_data_dir()) == getattr(
        pytestconfig,
        "_edu_isolated_dir",
        None,
    )

    tag = uuid.uuid4().hex[:10]

    subject = "graph_scope_" + tag
    user = "student_" + tag

    _seed_mini_graph(subject)

    # 去除临近到期的干扰，
    # 单独验证同日连续答对不够证明长期巩固。
    monkeypatch.setattr(
        fsrs_scheduler,
        "list_cards",
        lambda *args, **kwargs: [],
    )

    questions = quiz_service.persist_questions(
        subject,
        "正应力",
        [
            {
                "question": (
                    f"轴力 {n} N，面积 1 mm²，"
                    "正应力大小是多少？"
                ),
                "type": "single_choice",
                "options": [
                    f"A. {n} MPa",
                    "B. 0 MPa",
                ],
                "answer": "A",
                "explanation": "轴力除以面积。",
            }
            for n in (2, 3, 4)
        ],
        source="quiz",
    )

    for q in questions:
        answer = quiz_service.submit_attempt(
            user,
            q["id"],
            "A",
            tag + q["id"],
            subject,
        )
        assert answer["is_correct"] is True

    feedback = student_feedback.get_student_feedback_summary(
        user,
        subject,
    )

    overlay = graph_bridge.build_student_graph_overlay(
        user,
        subject,
    )

    point = next(
        p
        for p in feedback["knowledge_points"]
        if p["knowledge_point"] == "正应力"
    )

    state = next(
        n["learning_state"]
        for n in overlay["graph"]["nodes"]
        if n["id"] == "n1"
    )

    assert (
        point["evidence_count"]
        == state["evidence_count"]
        == 3
    )

    assert not point["spaced_review"]

    assert point["stage"] == "developing"

    assert state["status"] == "developing", (
        point["stage_label"],
        state["status_label"],
    )
