"""P1-2a 返工：contained 仅弱候选 / 严格映射 / 下游动作回归。

新契约（REWORK_CONTRACT.md P1-2a）：
- contained 只作弱候选：match_status 仍可标 contained（多候选为 ambiguous），
  但 graph_node_id / map_node_id 必须为 None，候选留在 graph_match_candidates /
  map_match_candidates 供人工确认（needs_confirmation=True）；
- explicit / exact / normalized / alias 仍自动绑定；多点一节点只在可靠层聚合；
- ambiguous 不静默选；无图/无路线保持 unmatched；
- 下游不得基于 contained 自动给出先修（prereq）/补弱/补测动作，
  也不得把 contained 候选的证据归到别的图谱节点或学习路线节点。

反例来自独立验收 P1-2：图中只有「不定积分」时，「定积分」不得被自动绑定；
「导数」与「偏导数」同理。
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path

from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import (
    class_analytics,
    fsrs_scheduler,
    graph_bridge,
    learning_data,
    learning_evidence,
    learning_handlers,
    quiz_service,
    student_feedback,
)

learning_handlers.register_all()


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps({"subject_id": subject, "nodes": nodes, "edges": edges or []},
                   ensure_ascii=False),
        encoding="utf-8",
    )


def _question(subject: str, kp: str) -> dict:
    tag = uuid.uuid4().hex[:8]
    return quiz_service.persist_questions(subject, kp, [{
        "question": f"【{tag}】{kp} 反例题",
        "type": "single_choice",
        "options": ["A. 正确", "B. 错误"],
        "answer": "A",
        "explanation": "隔离测试",
    }], source="quiz")[0]


def test_contained_is_weak_candidate_only_for_graph_and_map():
    """定积分↔不定积分、导数↔偏导数：只给候选，不再自动填两类 ID。"""
    subject = f"rw_cont_{uuid.uuid4().hex[:10]}"
    kp_int = learning_data.ensure_knowledge_point(subject, "定积分", source="test")
    kp_deriv = learning_data.ensure_knowledge_point(subject, "导数", source="test")
    graph = {"nodes": [
        {"id": "g_indef", "label": "不定积分", "type": "概念"},
        {"id": "g_partial", "label": "偏导数", "type": "概念"},
    ], "edges": []}
    lmap = {"nodes": [
        {"node_id": "m_indef", "label": "不定积分", "level": "point", "prerequisites": []},
        {"node_id": "m_partial", "label": "偏导数", "level": "point", "prerequisites": []},
    ]}

    # 图谱：contained 唯一候选 → match_status=contained，但 graph_node_id 必须为 None，候选带分数
    g = graph_bridge.match_knowledge_point_to_graph("定积分", graph["nodes"])
    assert g["match_status"] == "contained"
    assert g["graph_node_id"] is None and g["graph_node_label"] is None
    assert g["candidate_count"] == 1 and g["needs_confirmation"] is True
    assert len(g["graph_match_candidates"]) == 1
    cand = g["graph_match_candidates"][0]
    assert (cand["graph_node_id"], cand["graph_node_label"], cand["label"]) == (
        "g_indef", "不定积分", "不定积分")
    assert cand["match_status"] == "contained" and cand["score"] == 0.75

    # 图谱 + 学习路线：定积分 → 两个 ID 都为 None，两路候选都保留
    m = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_int, label="定积分", graph=graph, learning_map=lmap)
    assert m["knowledge_point_id"] == kp_int and m["knowledge_point"] == "定积分"
    assert m["match_status"] == "contained"
    assert m["graph_node_id"] is None and m["graph_node_label"] is None
    assert m["map_match_status"] == "contained"
    assert m["map_node_id"] is None and m["map_node_label"] is None
    assert m["needs_confirmation"] is True and m["map_needs_confirmation"] is True
    assert [c["graph_node_id"] for c in m["graph_match_candidates"]] == ["g_indef"]
    assert [c["map_node_id"] for c in m["map_match_candidates"]] == ["m_indef"]
    assert m["graph_match_candidates"][0]["score"] == 0.75
    assert m["map_match_candidates"][0]["score"] == 0.75

    # 导数 / 偏导数 同理（label 走 kp 名称回查）
    m2 = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_deriv, label=None, graph=graph, learning_map=lmap)
    assert m2["knowledge_point"] == "导数" and m2["knowledge_point_id"] == kp_deriv
    assert m2["match_status"] == "contained" and m2["graph_node_id"] is None
    assert m2["map_match_status"] == "contained" and m2["map_node_id"] is None
    assert m2["needs_confirmation"] is True and m2["map_needs_confirmation"] is True
    assert [c["graph_node_id"] for c in m2["graph_match_candidates"]] == ["g_partial"]
    assert [c["map_node_id"] for c in m2["map_match_candidates"]] == ["m_partial"]
    assert m2["graph_match_candidates"][0]["score"] == 0.6667
    assert m2["map_match_candidates"][0]["score"] == 0.6667


def test_explicit_exact_normalized_alias_still_auto_bind():
    """可靠层仍自动绑定；显式关联、别名和「多点一节点」不因 P1-2a 退化。"""
    subject = f"rw_bind_{uuid.uuid4().hex[:10]}"
    kp_exact = learning_data.ensure_knowledge_point(subject, "去括号", source="test")
    kp_norm = learning_data.ensure_knowledge_point(subject, "去括号（基础）", source="test")
    kp_alias = learning_data.ensure_knowledge_point(subject, "括号前系数展开", source="test")
    assert learning_data.add_knowledge_point_alias(subject, kp_alias, "去括号")
    kp_explicit = learning_data.ensure_knowledge_point(subject, "显式关联知识点", source="test")
    graph = {"nodes": [
        {"id": "g_bracket", "label": "去括号"},
        {"id": "g_explicit", "label": "图谱里另一个名字", "knowledge_point_id": kp_explicit},
        {"id": "g_node_alias", "label": "抗剪强度", "knowledge_point_aliases": ["抗剪强度参数"]},
    ], "edges": []}
    lmap = {"nodes": [
        {"node_id": "m_bracket", "label": "去括号", "level": "point", "prerequisites": []},
    ]}

    m_exact = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_exact, label="去括号", graph=graph, learning_map=lmap)
    assert (m_exact["match_status"], m_exact["graph_node_id"]) == ("exact", "g_bracket")
    assert (m_exact["map_match_status"], m_exact["map_node_id"]) == ("exact", "m_bracket")
    assert m_exact["needs_confirmation"] is False and m_exact["map_needs_confirmation"] is False

    # 多点一节点：exact + normalized + alias 三个 KP 都绑定同一个图谱节点
    m_norm = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_norm, label="去括号（基础）", graph=graph, learning_map=lmap)
    assert (m_norm["match_status"], m_norm["graph_node_id"]) == ("normalized", "g_bracket")
    m_alias = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_alias, label="括号前系数展开", graph=graph, learning_map=lmap)
    assert (m_alias["match_status"], m_alias["graph_node_id"]) == ("alias", "g_bracket")
    assert (m_alias["map_match_status"], m_alias["map_node_id"]) == ("alias", "m_bracket")
    assert {m_exact["graph_node_id"], m_norm["graph_node_id"], m_alias["graph_node_id"]} == {
        "g_bracket"}

    # explicit（节点 knowledge_point_id）优先于名称，即便名字完全对不上
    m_exp = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_explicit, label="完全对不上的显示名", graph=graph, learning_map=None)
    assert (m_exp["match_status"], m_exp["graph_node_id"]) == ("explicit", "g_explicit")
    # 图谱节点自带 knowledge_point_aliases → alias 仍自动绑定
    g_alias = graph_bridge.match_knowledge_point_to_graph("抗剪强度参数", graph["nodes"])
    assert (g_alias["match_status"], g_alias["graph_node_id"]) == ("alias", "g_node_alias")


def test_ambiguous_contained_candidates_are_not_silently_picked():
    """多个 contained 弱候选 → ambiguous，ID 仍为 None，候选全部保留。"""
    subject = f"rw_amb_{uuid.uuid4().hex[:10]}"
    nodes = [{"id": "g1", "label": "平面应力状态"}, {"id": "g2", "label": "平面应力分析"}]
    r = graph_bridge.match_knowledge_point_to_graph("平面应力", nodes)
    assert r["match_status"] == "ambiguous" and r["graph_node_id"] is None
    assert r["graph_node_label"] is None and r["needs_confirmation"] is True
    assert {c["graph_node_id"] for c in r["graph_match_candidates"]} == {"g1", "g2"}

    lmap = {"nodes": [
        {"node_id": "m1", "label": "平面应力状态", "level": "point"},
        {"node_id": "m2", "label": "平面应力分析", "level": "point"},
    ]}
    m = graph_bridge.resolve_knowledge_point_mapping(
        subject, None, label="平面应力", graph={"nodes": []}, learning_map=lmap)
    assert m["match_status"] == "unmatched" and m["graph_node_id"] is None
    assert m["map_match_status"] == "ambiguous" and m["map_node_id"] is None
    assert m["map_needs_confirmation"] is True
    assert {c["map_node_id"] for c in m["map_match_candidates"]} == {"m1", "m2"}


def test_contained_candidate_does_not_drive_prereq_remediation_or_retest(monkeypatch):
    """下游反例：定积分弱、图中只有不定积分（先修极限）时，不得自动「先补前置：极限」。"""
    subject = f"rw_chain_{uuid.uuid4().hex[:10]}"
    user = f"rw_student_{uuid.uuid4().hex[:10]}"
    kp_int = learning_data.ensure_knowledge_point(subject, "定积分", source="test")
    learning_data.ensure_knowledge_point(subject, "极限", source="test")
    _write_graph(subject, [
        {"id": "g_limit", "label": "极限", "type": "概念"},
        {"id": "g_indef", "label": "不定积分", "type": "概念"},
    ], [{"source": "g_limit", "target": "g_indef", "relation": "推导"}])
    lmap = {"nodes": [
        {"node_id": "m_limit", "label": "极限", "level": "point", "prerequisites": []},
        {"node_id": "m_indef", "label": "不定积分", "level": "point",
         "prerequisites": ["m_limit"]},
    ]}
    monkeypatch.setattr("services.knowledge_map.get_map", lambda sid: lmap if sid == subject else None)
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])

    q_int = _question(subject, "定积分")
    q_limit = _question(subject, "极限")
    assert quiz_service.submit_attempt(
        user, q_int["id"], "B", f"rw-{uuid.uuid4().hex}", subject)["is_correct"] is False
    assert quiz_service.submit_attempt(
        user, q_limit["id"], "B", f"rw-{uuid.uuid4().hex}", subject)["is_correct"] is False

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p_int = next(p for p in fb["knowledge_points"] if p["knowledge_point"] == "定积分")
    # 自身证据与状态仍在（补弱本身不被禁止），但不得挂到「不定积分」节点或路线节点
    assert p_int["display_status"] == "weak" and p_int["evidence_count"] == 1
    assert p_int["graph_node_id"] is None and p_int["match_status"] == "contained"
    assert [c["graph_node_id"] for c in p_int["graph_match_candidates"]] == ["g_indef"]
    assert p_int["map_node_id"] is None and p_int["map_match_status"] == "contained"
    assert [c["map_node_id"] for c in p_int["map_match_candidates"]] == ["m_indef"]
    # 不得凭「不定积分」的先修边自动下发先补前置：极限
    assert p_int["recommended_action"]["type"] != "prereq"
    assert p_int["recommended_action"].get("concept") != "极限"
    assert p_int["prerequisite_diagnosis"] is None
    assert not any(r.get("knowledge_point") == "定积分" for r in fb["root_causes"])
    assert not any(s.get("phase") == "prereq" for s in fb["learning_chain"])
    assert fb["next_action"] is None or fb["next_action"].get("kind") != "prereq"
    # 若主 CTA 是薄弱练习，只能是「定积分 / 极限」自身证据产生的 practice，不能是 prereq
    if fb["next_action"] is not None:
        assert fb["next_action"]["kind"] == "practice"
        assert fb["next_action"]["concept"] in {"定积分", "极限"}

    # 图谱 overlay：不定积分节点不得吞掉定积分的证据，也不得因此做先修诊断
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    st_indef = next(n["learning_state"] for n in overlay["graph"]["nodes"] if n["id"] == "g_indef")
    assert st_indef["display_status"] == "unassessed"
    assert st_indef["evidence_count"] == 0 and st_indef["wrong_count"] == 0
    assert st_indef["knowledge_point_links"] == []
    assert st_indef["prerequisite_diagnosis"] is None
    assert overlay["root_causes"] == []
    # 学习链仍可基于真实薄弱证据推荐「薄弱攻坚：定积分」，但节点/路线 ID 为空
    weak_step = next(s for s in fb["learning_chain"] if s["concept"] == "定积分")
    assert weak_step["phase"] == "weak_core"
    assert weak_step["graph_node_id"] is None and weak_step["node_id"] is None
    assert weak_step["match_status"] == "contained"

    # 单点证据详情同一口径：不基于 contained 生成先修诊断/动作
    snap = learning_evidence.build_learning_snapshot(user, subject)
    pack = learning_evidence.build_knowledge_point_state(
        kp_int, "定积分", snapshot=snap, subject_id=subject)
    assert pack["mapping"]["graph_node_id"] is None
    assert pack["mapping"]["map_node_id"] is None
    assert pack["mapping"]["needs_confirmation"] is True
    assert pack["prerequisite_diagnosis"] is None
    assert pack["recommended_action"]["type"] != "prereq"

    # 直接诊断：目标不是图谱/路线的严格节点 → 不溯因（即使「不定积分」有可靠先修边）
    graph = graph_bridge.load_subject_graph(subject)
    metrics = {
        "定积分": {"mastery_level": 0.3333, "evidence_count": 1, "wrong_count": 1},
        "极限": {"mastery_level": 0.3333, "evidence_count": 1, "wrong_count": 1},
    }
    diag = graph_bridge.diagnose_prerequisites(
        "定积分", metrics, subject_id=subject, graph=graph, learning_map=lmap, mode="student")
    assert diag["has_graph_links"] is False
    assert diag["root_cause_type"] == "no_graph_link"
    assert diag["weak_prerequisites"] == [] and diag["unassessed_prerequisites"] == []


def test_contained_metric_label_is_not_borrowed_for_prereq_diagnosis():
    """先修概念「不定积分」没有同名指标时，不得借「定积分」的弱证据来证明先修缺口。"""
    subject = f"rw_metric_{uuid.uuid4().hex[:10]}"
    _write_graph(subject, [
        {"id": "g_total", "label": "积分"},
        {"id": "g_indef", "label": "不定积分"},
    ], [{"source": "g_indef", "target": "g_total", "relation": "推导"}])
    graph = graph_bridge.load_subject_graph(subject)
    metrics = {
        "积分": {"mastery_level": 0.3, "evidence_count": 2, "wrong_count": 2},
        "定积分": {"mastery_level": 0.3, "evidence_count": 2, "wrong_count": 2},
    }
    diag = graph_bridge.diagnose_prerequisites(
        "积分", metrics, subject_id=subject, graph=graph, mode="student")
    assert diag["matched_concept"] == "积分"
    # 不定积分没有独立指标 → 未评估；不能把定积分的弱证据算成它的
    assert diag["root_cause_type"] == "unverified_prerequisite"
    assert diag["weak_prerequisites"] == []
    assert [p["concept"] for p in diag["unassessed_prerequisites"]] == ["不定积分"]


def test_class_graph_overlay_only_aggregates_strict_mapping(monkeypatch):
    """教师班级热力：contained 的「定积分」不得把错误率挂到「不定积分」节点；exact 仍聚合。"""
    subject = f"rw_class_{uuid.uuid4().hex[:10]}"
    kp_int = learning_data.ensure_knowledge_point(subject, "定积分", source="test")
    kp_limit = learning_data.ensure_knowledge_point(subject, "极限", source="test")
    _write_graph(subject, [
        {"id": "g_indef", "label": "不定积分", "type": "概念", "weight": 3},
        {"id": "g_limit", "label": "极限", "type": "概念", "weight": 2},
    ], [{"source": "g_limit", "target": "g_indef", "relation": "推导"}])
    fake_overview = {
        "subject_id": subject,
        "enough_data": True,
        "range": {"start": "2026-12-01", "end": "2026-12-26"},
        "knowledge_points": [
            {"knowledge_point": "定积分", "knowledge_point_id": kp_int,
             "attempt_count": 5, "wrong_count": 5, "wrong_rate": 1.0,
             "student_count": 2, "enough_data": True},
            {"knowledge_point": "极限", "knowledge_point_id": kp_limit,
             "attempt_count": 5, "wrong_count": 4, "wrong_rate": 0.8,
             "student_count": 2, "enough_data": True},
        ],
    }
    monkeypatch.setattr(class_analytics, "class_overview", lambda *a, **k: fake_overview)
    monkeypatch.setattr("services.knowledge_map.get_map", lambda sid: None)

    out = graph_bridge.build_class_graph_overlay("teacher_x", "class_x", days=30)
    assert out["exists"] is True and out["enough_data"] is True
    by_id = {n["id"]: n["class_state"] for n in out["graph"]["nodes"]}
    # contained 候选不参与班级热力聚合
    assert by_id["g_indef"]["status"] == "unassessed"
    assert by_id["g_indef"]["attempt_count"] == 0
    assert by_id["g_indef"]["matched_kps"] == []
    assert out["root_causes"] == []
    # 可靠 exact 映射照常聚合
    assert by_id["g_limit"]["status"] == "high_error"
    assert by_id["g_limit"]["attempt_count"] == 5
    assert by_id["g_limit"]["matched_kps"] == ["极限"]
    # 图谱节点绑定学习路线同样严格：无路线时 map_node_id 不得伪造
    assert all(n["learning_state"]["map_node_id"] is None
               for n in graph_bridge.build_student_graph_overlay("nobody", subject)["graph"]["nodes"])
