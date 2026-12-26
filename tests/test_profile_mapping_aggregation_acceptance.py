"""阶段一验收：多知识点保守聚合、严格映射候选与图谱重建后 ID 失效（P1-2a 迁移）。

P1-2a：contained 仅弱候选，不再作为图谱节点子项自动绑定/聚合；
多点一节点由 exact/normalized/alias 等可靠层组成，contained 的作答只留自身证据。
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import fsrs_scheduler, graph_bridge, learning_data, learning_handlers, mastery_service, quiz_service, student_feedback

learning_handlers.register_all()


def _write_graph(subject: str, nodes: list[dict], edges: list[dict] | None = None) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps({"subject_id": subject, "nodes": nodes, "edges": edges or []}, ensure_ascii=False),
        encoding="utf-8")


def _questions(subject: str, kp: str, count: int = 2) -> list[dict]:
    tag = uuid.uuid4().hex[:8]
    return quiz_service.persist_questions(subject, kp, [{
        "question": f"【{tag}】{kp} 第 {i + 1} 题",
        "type": "single_choice", "options": ["A. 正确", "B. 错误"],
        "answer": "A", "explanation": "隔离测试",
    } for i in range(count)], source="quiz")


def test_multi_kp_same_node_is_conservative_until_all_children_confirmed(monkeypatch):
    subject = f"acc_multi_{uuid.uuid4().hex[:10]}"
    user = f"acc_student_{uuid.uuid4().hex[:10]}"
    _write_graph(subject, [
        {"id": "g-brackets", "label": "去括号", "type": "概念", "weight": 5},
        {"id": "g-sign", "label": "符号规则", "type": "概念", "weight": 3},
    ], [{"source": "g-brackets", "target": "g-sign", "relation": "前置条件", "weight": 2}])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])

    # P1-2a：节点子项只由可靠层（exact/normalized/alias）自动绑定组成；
    # 「负号去括号」只是 contained 弱候选，不再算作该节点的子项。
    kp_exact = learning_data.ensure_knowledge_point(subject, "去括号", source="test")
    kp_norm = learning_data.ensure_knowledge_point(subject, "去括号（基础）", source="test")
    kp_alias = learning_data.ensure_knowledge_point(subject, "括号前系数展开", source="test")
    assert learning_data.add_knowledge_point_alias(subject, kp_alias, "去括号")
    kp_contained = learning_data.ensure_knowledge_point(subject, "负号去括号", source="test")

    clock = ["2026-12-20T09:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])

    q_exact = _questions(subject, "去括号", 2)
    assert quiz_service.submit_attempt(user, q_exact[0]["id"], "A", "m1-" + uuid.uuid4().hex, subject)["is_correct"]
    clock[0] = "2026-12-21T09:00:00"
    assert quiz_service.submit_attempt(user, q_exact[1]["id"], "A", "m2-" + uuid.uuid4().hex, subject)["is_correct"]

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    by_id = {p["knowledge_point_id"]: p for p in fb["knowledge_points"]}
    assert by_id[kp_exact]["stage"] == "consolidated"
    assert by_id[kp_norm]["stage"] == "pending"
    assert by_id[kp_alias]["stage"] == "pending"
    assert by_id[kp_contained]["stage"] == "pending"
    # 可靠层（exact/normalized/alias）三点一节点 → 继续自动绑定并聚合
    assert by_id[kp_exact]["graph_node_id"] == by_id[kp_norm]["graph_node_id"] == by_id[kp_alias]["graph_node_id"] == "g-brackets"
    assert by_id[kp_exact]["match_status"] == "exact"
    assert by_id[kp_norm]["match_status"] == "normalized"
    assert by_id[kp_alias]["match_status"] == "alias"
    # contained 弱候选：graph_node_id 必须为 None，候选保留待确认，不进入节点子项
    assert by_id[kp_contained]["graph_node_id"] is None
    assert by_id[kp_contained]["match_status"] == "contained"
    assert [c["graph_node_id"] for c in by_id[kp_contained]["graph_match_candidates"]] == ["g-brackets"]
    assert by_id[kp_contained]["map_node_id"] is None

    node = next(n for n in overlay["graph"]["nodes"] if n["id"] == "g-brackets")
    st = node["learning_state"]
    assert st["status"] == "developing", (st["status"], st["status_reason"])
    assert st["display_status"] == "developing"
    assert st["unassessed_children_count"] == 2
    assert st["has_unassessed_children"] is True
    assert st["mastery_level"] == 0.75
    assert st["evidence_count"] == 2
    assert st["correct_count"] == 2
    assert st["wrong_count"] == 0
    assert st["spaced_review"] is True
    assert len(st["knowledge_point_links"]) == 3
    assert {x["knowledge_point_id"] for x in st["knowledge_point_links"]} == {kp_exact, kp_norm, kp_alias}
    assert kp_contained not in {x["knowledge_point_id"] for x in st["knowledge_point_links"]}
    assert kp_contained not in st["matched_kps"]
    assert sum(1 for x in st["knowledge_point_links"] if x["is_unassessed"]) == 2
    assert "未评估" in st["status_reason"]

    # 补齐其他两个可靠子项（跨日复现）后才允许节点“已巩固”；
    # 同期作答「负号去括号」不参与该节点聚合（即使它自身已巩固）。
    q_norm = _questions(subject, "去括号（基础）", 2)
    q_alias = _questions(subject, "括号前系数展开", 2)
    q_contained = _questions(subject, "负号去括号", 2)
    clock[0] = "2026-12-21T10:00:00"
    for q in (q_norm[0], q_alias[0], q_contained[0]):
        assert quiz_service.submit_attempt(user, q["id"], "A", "m-" + uuid.uuid4().hex, subject)["is_correct"]
    clock[0] = "2026-12-22T10:00:00"
    for q in (q_norm[1], q_alias[1], q_contained[1]):
        assert quiz_service.submit_attempt(user, q["id"], "A", "m-" + uuid.uuid4().hex, subject)["is_correct"]

    fb2 = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay2 = graph_bridge.build_student_graph_overlay(user, subject)
    st2 = next(n for n in overlay2["graph"]["nodes"] if n["id"] == "g-brackets")["learning_state"]
    assert st2["status"] == "mastered", (st2["status"], st2["status_reason"])
    assert st2["display_status"] == "mastered"
    assert st2["unassessed_children_count"] == 0
    assert st2["has_unassessed_children"] is False
    assert st2["evidence_count"] == 6 and st2["correct_count"] == 6 and st2["wrong_count"] == 0
    assert len(st2["knowledge_point_links"]) == 3
    assert all(link["display_status"] == "mastered" for link in st2["knowledge_point_links"])
    for kp in (kp_exact, kp_norm, kp_alias):
        p = next(x for x in fb2["knowledge_points"] if x["knowledge_point_id"] == kp)
        assert p["stage"] == "consolidated"
    # contained 候选自身也 consolidated，但节点证据仍是 6（没有把它并进节点）
    p_contained = next(x for x in fb2["knowledge_points"] if x["knowledge_point_id"] == kp_contained)
    assert p_contained["stage"] == "consolidated"
    assert p_contained["graph_node_id"] is None
    assert any(p["stage"] == "weak" for p in fb2["knowledge_points"]) is False


def test_ambiguous_same_label_nodes_are_never_silently_picked():
    subject = f"acc_amb_{uuid.uuid4().hex[:10]}"
    user = f"acc_student_{uuid.uuid4().hex[:10]}"
    _write_graph(subject, [
        {"id": "g-ch1", "label": "去括号", "type": "概念", "weight": 3},
        {"id": "g-ch2", "label": "去括号", "type": "概念", "weight": 3},
        {"id": "g-other", "label": "合并同类项", "type": "概念", "weight": 2},
    ])
    kp_id = learning_data.ensure_knowledge_point(subject, "去括号", source="test")
    qs = _questions(subject, "去括号", 1)
    quiz_service.submit_attempt(user, qs[0]["id"], "B", "amb-" + uuid.uuid4().hex, subject)

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = next(x for x in fb["knowledge_points"] if x["knowledge_point"] == "去括号")
    assert p["graph_node_id"] is None
    assert p["match_status"] == "ambiguous"
    assert len(p["graph_match_candidates"]) == 2
    assert {c["graph_node_id"] for c in p["graph_match_candidates"]} == {"g-ch1", "g-ch2"}
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    for n in overlay["graph"]["nodes"]:
        if n["id"] in ("g-ch1", "g-ch2"):
            assert n["learning_state"]["status"] == "unassessed"
            assert n["learning_state"]["knowledge_point_links"] == []
            assert n["learning_state"]["evidence_count"] == 0

    # 图谱重建：旧节点 ID 不再被沿用，重新计算严格映射
    _write_graph(subject, [
        {"id": "g-rebuilt", "label": "去括号", "type": "概念", "weight": 3},
        {"id": "g-other", "label": "合并同类项", "type": "概念", "weight": 2},
    ])
    fb2 = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p2 = next(x for x in fb2["knowledge_points"] if x["knowledge_point"] == "去括号")
    assert p2["graph_node_id"] == "g-rebuilt" and p2["match_status"] == "exact"
    overlay2 = graph_bridge.build_student_graph_overlay(user, subject)
    rebuilt = next(n for n in overlay2["graph"]["nodes"] if n["id"] == "g-rebuilt")
    assert rebuilt["learning_state"]["status"] == "weak"
    assert rebuilt["learning_state"]["evidence_count"] == 1
    assert kp_id
