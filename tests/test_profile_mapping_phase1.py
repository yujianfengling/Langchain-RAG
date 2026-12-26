"""阶段一：知识点严格映射与三类 ID 的回归测试。

覆盖契约 §2：
- match_status 全枚举（explicit/exact/normalized/alias/contained/ambiguous/unmatched）；
- 最高优先级层多候选必须 ambiguous 且 graph_node_id=None（不得静默取第一个）；
- P1-2a：contained 仅弱候选（match_status=contained 但 graph_node_id=None，候选带分数待确认），
  explicit/exact/normalized/alias 才自动绑定；
- map 映射排除 chapter；同名学习路线节点多个时 ambiguous；
- 学习链 / next_action / 档案点三类 ID；node_id 仅指学习路线节点 ID；
- 先修诊断只用可靠关系（前置条件/推导/定义/map_prereq），不用 相关/包含/举例/应用/属于 证明先修缺口。
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path
from unittest.mock import patch

from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import graph_bridge, learning_data, quiz_service


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    payload = {"subject_id": subject, "nodes": nodes, "edges": edges or []}
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def test_match_status_priority_and_ambiguous_never_picks_first():
    nodes = [
        {"id": "g_exact", "label": "正应力", "type": "概念"},
        {"id": "g_norm", "label": "莫尔库仑准则。", "type": "定理"},
        {"id": "g_alias", "label": "抗剪强度", "knowledge_point_aliases": ["抗剪强度参数"]},
        {"id": "g_cont", "label": "平面应力状态", "type": "概念"},
        {"id": "g_exp", "label": "正应力计算", "knowledge_point_id": "kp_explicit"},
    ]

    r = graph_bridge.match_knowledge_point_to_graph("正应力", nodes)
    assert (r["match_status"], r["graph_node_id"]) == ("exact", "g_exact")
    assert r["graph_match_candidates"][0]["graph_node_id"] == "g_exact"

    r = graph_bridge.match_knowledge_point_to_graph("莫尔库仑准则", nodes)
    assert (r["match_status"], r["graph_node_id"]) == ("normalized", "g_norm")

    # 节点自带 knowledge_point_aliases → alias；alias 优先级高于 contained
    r = graph_bridge.match_knowledge_point_to_graph("抗剪强度参数", nodes)
    assert (r["match_status"], r["graph_node_id"]) == ("alias", "g_alias")

    # 传入 kp 的别名列表，节点 label 恰为别名 → alias
    r = graph_bridge.match_knowledge_point_to_graph(
        "正式概念全称", [{"id": "g_a2", "label": "简称甲"}], aliases=["简称甲"])
    assert (r["match_status"], r["graph_node_id"]) == ("alias", "g_a2")

    # P1-2a：contained 仅弱候选——唯一包含（较短名 >=2 字、占比 >=0.5）时保留
    # match_status=contained 与带分候选，但绝不自动填写 graph_node_id（需确认）。
    r = graph_bridge.match_knowledge_point_to_graph("平面应力", nodes)
    assert (r["match_status"], r["graph_node_id"]) == ("contained", None)
    assert r["graph_node_label"] is None and r["needs_confirmation"] is True
    assert [c["graph_node_id"] for c in r["graph_match_candidates"]] == ["g_cont"]
    assert r["graph_match_candidates"][0]["score"] >= 0.5

    # explicit（稳定 ID）优先级最高，即便 label 完全对不上
    r = graph_bridge.match_knowledge_point_to_graph("随便什么名字", nodes, kp_id="kp_explicit")
    assert (r["match_status"], r["graph_node_id"]) == ("explicit", "g_exp")

    # 无候选 → unmatched
    r = graph_bridge.match_knowledge_point_to_graph("完全不存在的概念", nodes)
    assert r["match_status"] == "unmatched" and r["graph_node_id"] is None
    assert r["graph_match_candidates"] == []

    # 较短名不足 2 字 / 包含占比不足 0.5 → 不自动 contained
    assert graph_bridge.match_knowledge_point_to_graph(
        "力", [{"id": "x", "label": "正应力"}])["match_status"] == "unmatched"
    r = graph_bridge.match_knowledge_point_to_graph(
        "包含", [{"id": "x", "label": "包含关系的超长名称"}])
    assert r["match_status"] == "unmatched"

    # 括号说明：normalize 后唯一相等 → normalized（不是 exact）
    r = graph_bridge.match_knowledge_point_to_graph(
        "正应力", [{"id": "g_bracket", "label": "正应力（轴向）"}])
    assert (r["match_status"], r["graph_node_id"]) == ("normalized", "g_bracket")
    # 归一化冲突：两个节点去括号/空白后同名 → ambiguous，不选第一个
    norm_conflict = [
        {"id": "g_b1", "label": "正应力（轴向）"},
        {"id": "g_b2", "label": "正 应力"},
    ]
    r = graph_bridge.match_knowledge_point_to_graph("正应力", norm_conflict)
    assert r["match_status"] == "ambiguous" and r["graph_node_id"] is None
    assert len(r["graph_match_candidates"]) == 2

    # 同层多个候选 → ambiguous 且 graph_node_id=None，候选列表给 UI 选择
    dup = [{"id": "a", "label": "重名概念"}, {"id": "b", "label": "重名概念"}]
    r = graph_bridge.match_knowledge_point_to_graph("重名概念", dup)
    assert r["match_status"] == "ambiguous" and r["graph_node_id"] is None
    assert {c["graph_node_id"] for c in r["graph_match_candidates"]} == {"a", "b"}

    dup_cont = [{"id": "c1", "label": "平面应力状态"}, {"id": "c2", "label": "平面应力分析"}]
    r = graph_bridge.match_knowledge_point_to_graph("平面应力", dup_cont)
    assert r["match_status"] == "ambiguous" and r["graph_node_id"] is None
    assert len(r["graph_match_candidates"]) == 2


def test_resolve_mapping_three_ids_map_status_and_chapter_excluded():
    subject = "map_phase1_" + uuid.uuid4().hex[:10]
    kp_id = learning_data.ensure_knowledge_point(subject, "正应力", source="test")
    graph = {"nodes": [{"id": "g1", "label": "正应力", "type": "概念"}], "edges": []}
    lmap = {"nodes": [
        {"node_id": "chap_1", "label": "第一章 应力", "level": "chapter"},
        {"node_id": "m1", "label": "正应力", "level": "point"},
        {"node_id": "m2", "label": "莫尔库仑准则", "level": "point"},
    ]}

    m = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_id, label="正应力", graph=graph, learning_map=lmap)
    assert m["knowledge_point_id"] == kp_id
    assert m["graph_node_id"] == "g1" and m["match_status"] == "exact"
    assert m["map_node_id"] == "m1" and m["map_match_status"] == "exact"
    assert m["graph_match_candidates"][0]["graph_node_id"] == "g1"
    assert m["map_match_candidates"][0]["map_node_id"] == "m1"

    # 同名学习路线节点多个 → ambiguous，不自动选第一个
    dup_map = {"nodes": [
        {"node_id": "m1", "label": "正应力", "level": "point"},
        {"node_id": "m1b", "label": "正应力", "level": "point"},
    ]}
    m2 = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_id, label="正应力", graph=graph, learning_map=dup_map)
    assert m2["map_match_status"] == "ambiguous" and m2["map_node_id"] is None
    assert {c["map_node_id"] for c in m2["map_match_candidates"]} == {"m1", "m1b"}

    # 同名但分属不同章节的两个学习路线节点 → 仍 ambiguous，不自动选第一个
    dup_sections = {"nodes": [
        {"node_id": "m_a", "label": "正应力", "level": "point", "parent_id": "ch1"},
        {"node_id": "m_b", "label": "正应力", "level": "point", "parent_id": "ch2"},
    ]}
    m2b = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_id, label="正应力", graph=graph, learning_map=dup_sections)
    assert m2b["map_match_status"] == "ambiguous" and m2b["map_node_id"] is None
    assert {c["map_node_id"] for c in m2b["map_match_candidates"]} == {"m_a", "m_b"}

    # 只有 chapter 节点标签等于该 KP → 不得绑定到章节
    chapter_only = {"nodes": [
        {"node_id": "chap_x", "label": "正应力", "level": "chapter"},
    ]}
    m3 = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_id, label="正应力", graph=graph, learning_map=chapter_only)
    assert m3["map_match_status"] == "unmatched" and m3["map_node_id"] is None

    # 图谱同名节点多个 → ambiguous，graph_node_id=None
    dup_graph = {"nodes": [{"id": "g1", "label": "正应力"}, {"id": "g1b", "label": "正应力"}]}
    m4 = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_id, label="正应力", graph=dup_graph, learning_map=lmap)
    assert m4["match_status"] == "ambiguous" and m4["graph_node_id"] is None
    assert len(m4["graph_match_candidates"]) == 2

    # kp 别名（DB）匹配到图谱节点 label
    learning_data.add_knowledge_point_alias(subject, kp_id, "轴向正应力")
    alias_graph = {"nodes": [{"id": "g_alias", "label": "轴向正应力"}]}
    m5 = graph_bridge.resolve_knowledge_point_mapping(
        subject, kp_id, label=None, graph=alias_graph, learning_map=None)
    assert m5["match_status"] == "alias" and m5["graph_node_id"] == "g_alias"


def test_feedback_chain_next_action_carry_three_ids_and_reliable_prereq(monkeypatch):
    from services import student_feedback
    from tests.test_profile_kg_chain import _seed_mini_graph

    tag = uuid.uuid4().hex[:10]
    subject = "ids_" + tag
    user = "student_" + tag
    _seed_mini_graph(subject)

    lmap = {"nodes": [
        {"node_id": "route_zheng", "label": "正应力", "level": "point", "prerequisites": []},
        {"node_id": "route_mohr", "label": "莫尔库仑准则", "level": "point",
         "prerequisites": ["route_zheng"]},
    ]}
    monkeypatch.setattr("services.knowledge_map.get_map", lambda sid: lmap)

    q_pre = quiz_service.persist_questions(subject, "正应力", [{
        "question": "正应力是？", "type": "single_choice",
        "options": ["A. 轴力/面积", "B. 剪力/面积"], "answer": "A", "explanation": "定义",
    }], source="quiz")[0]
    q_main = quiz_service.persist_questions(subject, "莫尔库仑准则", [{
        "question": "莫尔库仑准则描述？", "type": "single_choice",
        "options": ["A. 剪切破坏", "B. 拉伸断裂"], "answer": "A", "explanation": "剪切",
    }], source="quiz")[0]
    quiz_service.submit_attempt(user, q_pre["id"], "B", "mp-pre-" + tag, subject)
    quiz_service.submit_attempt(user, q_main["id"], "B", "mp-main-" + tag, subject)

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)

    pre_point = next(p for p in fb["knowledge_points"] if p["knowledge_point"] == "正应力")
    assert pre_point["knowledge_point_id"] == q_pre["knowledge_point_id"]
    assert pre_point["graph_node_id"] == "n1"
    assert pre_point["graph_node_label"] == "正应力"
    assert pre_point["match_status"] == "exact"
    assert pre_point["graph_match_candidates"][0]["graph_node_id"] == "n1"
    assert pre_point["map_node_id"] == "route_zheng"
    assert pre_point["map_match_status"] == "exact"
    assert pre_point["map_match_candidates"][0]["map_node_id"] == "route_zheng"

    main_point = next(p for p in fb["knowledge_points"] if p["knowledge_point"] == "莫尔库仑准则")
    assert main_point["graph_node_id"] == "n2"
    assert main_point["map_node_id"] == "route_mohr"
    assert main_point["recommended_action"]["type"] == "prereq"
    # 先修目标用「先修自己的」概念/ID，而不是目标节点 ID
    act = main_point["recommended_action"]
    assert act["concept"] == "正应力"
    assert act["knowledge_point_id"] == q_pre["knowledge_point_id"]
    assert act["graph_node_id"] == "n1"
    assert act["map_node_id"] == "route_zheng"

    # learning_chain 三类 ID；node_id 只能是学习路线节点 ID，绝不能写图谱节点 ID
    chain = fb["learning_chain"]
    assert chain, "learning_chain 不应为空"
    assert all(s["node_id"] != "n1" and s["node_id"] != "n2" for s in chain)
    pre_step = next(s for s in chain if s["concept"] == "正应力")
    assert pre_step["phase"] == "prereq"
    assert pre_step["node_id"] == "route_zheng"
    assert pre_step["map_node_id"] == "route_zheng"
    assert pre_step["graph_node_id"] == "n1"
    assert pre_step["knowledge_point_id"] == q_pre["knowledge_point_id"]
    assert pre_step["match_status"] == "exact"
    mohr_step = next(s for s in chain if s["concept"] == "莫尔库仑准则")
    assert mohr_step["node_id"] == "route_mohr"
    assert mohr_step["graph_node_id"] == "n2"

    # next_action 补三类 ID，且目标是先修自己的 kp
    na = fb["next_action"]
    assert na["kind"] == "prereq" and na["concept"] == "正应力"
    assert na["knowledge_point_id"] == q_pre["knowledge_point_id"]
    assert na["graph_node_id"] == "n1"
    assert na["map_node_id"] == "route_zheng"
    assert na["match_status"] == "exact"


def test_diagnose_uses_only_reliable_prereq_relations_and_carries_ids():
    subject = "reliable_" + uuid.uuid4().hex[:10]
    ensure = learning_data.ensure_knowledge_point
    for name in ("目标概念", "先修概念", "相关概念", "包含上位", "应用基础", "纯应用目标"):
        ensure(subject, name, source="test")
    nodes = [
        {"id": "g_target", "label": "目标概念"},
        {"id": "g_pre", "label": "先修概念"},
        {"id": "g_rel", "label": "相关概念"},
        {"id": "g_contains", "label": "包含上位"},
        {"id": "g_app", "label": "应用基础"},
        {"id": "g_pure", "label": "纯应用目标"},
    ]
    edges = [
        {"source": "g_pre", "target": "g_target", "relation": "推导"},
        {"source": "g_target", "target": "g_rel", "relation": "相关"},
        {"source": "g_contains", "target": "g_target", "relation": "包含"},
        {"source": "g_target", "target": "g_app", "relation": "应用"},
        {"source": "g_pure", "target": "g_app", "relation": "应用"},
    ]
    _write_graph(subject, nodes, edges)
    graph = graph_bridge.load_subject_graph(subject)
    lmap = {"nodes": [
        {"node_id": "m_pre", "label": "先修概念", "level": "point", "prerequisites": []},
    ]}
    weak = {"mastery_level": 0.3, "evidence_count": 2, "wrong_count": 2}
    metrics = {
        "目标概念": dict(weak), "先修概念": dict(weak),
        "相关概念": dict(weak), "包含上位": dict(weak), "应用基础": dict(weak),
        "纯应用目标": dict(weak),
    }
    diag = graph_bridge.diagnose_prerequisites(
        "目标概念", metrics, subject_id=subject, graph=graph,
        learning_map=lmap, mode="student",
    )
    assert diag["has_graph_links"] is True
    assert diag["root_cause_type"] == "prerequisite_gap"
    weak_names = [x["concept"] for x in diag["weak_prerequisites"]]
    assert weak_names == ["先修概念"], weak_names
    all_prereq_names = {
        x["concept"]
        for key in ("weak_prerequisites", "unassessed_prerequisites", "solid_prerequisites")
        for x in diag[key]
    }
    assert all_prereq_names == {"先修概念"}
    assert "相关概念" not in all_prereq_names
    assert "包含上位" not in all_prereq_names
    assert "应用基础" not in all_prereq_names

    entry = diag["weak_prerequisites"][0]
    for key in ("kp_id", "knowledge_point_id", "graph_node_id", "map_node_id"):
        assert key in entry
    assert entry["knowledge_point_id"] == entry["kp_id"]
    assert entry["knowledge_point_id"]
    assert entry["graph_node_id"] == "g_pre"
    assert entry["map_node_id"] == "m_pre"

    # 只有 相关/包含/应用（无可靠先修关系）→ 不得证明先修缺口
    diag_unreliable = graph_bridge.diagnose_prerequisites(
        "纯应用目标", metrics, subject_id=subject, graph=graph,
        learning_map=lmap, mode="student",
    )
    assert diag_unreliable["has_graph_links"] is False
    assert diag_unreliable["root_cause_type"] == "no_graph_link"
    assert diag_unreliable["weak_prerequisites"] == []


def test_topo_unlocks_keeps_contains_edge_semantics():
    """诊断过滤不改变全局拓扑：包含边仍贡献解锁计数（n2 unlocks_count==1 的来源）。"""
    subject = "topo_" + uuid.uuid4().hex[:10]
    _write_graph(subject,
                 [{"id": "n1", "label": "正应力"}, {"id": "n2", "label": "莫尔库仑准则"},
                  {"id": "n3", "label": "抗剪强度参数"}],
                 [{"source": "n1", "target": "n2", "relation": "推导"},
                  {"source": "n2", "target": "n3", "relation": "包含"}])
    graph = graph_bridge.load_subject_graph(subject)
    upstream, downstream, _ = graph_bridge._build_prereq_adjacency(graph, None)
    assert ("抗剪强度参数", "包含") in downstream["莫尔库仑准则"]
    assert any(base == "莫尔库仑准则" and rel == "包含"
               for base, rel in upstream["抗剪强度参数"])
