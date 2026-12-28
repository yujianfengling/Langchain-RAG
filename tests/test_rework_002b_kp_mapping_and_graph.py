"""Rework Batch 002-B TDD 专项测试：P1-10、P2-04、P2-08（学习链错因过滤）、P2-11（后端空白解绑契约）。"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from api.app import app
from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import (
    auth_service,
    graph_bridge,
    learning_data,
    learning_handlers,
    quiz_service,
    teacher_grading,
)

learning_handlers.register_all()


def _graph_path(subject: str) -> Path:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    return gdir / f"{_safe_dir_name(subject)}.json"


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> Path:
    path = _graph_path(subject)
    payload = {"subject_id": subject, "nodes": nodes, "edges": edges or []}
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    graph_bridge.invalidate_graph_cache(subject)
    return path


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _register_and_login(client: TestClient, username: str, display_name: str) -> tuple[str, dict]:
    reg = client.post(
        "/api/auth/register",
        json={"username": username, "password": "Pass12345!", "display_name": display_name},
    )
    assert reg.status_code == 200, reg.text
    uid = reg.json()["data"]["id"]
    lg = client.post("/api/auth/login", json={"username": username, "password": "Pass12345!"})
    assert lg.status_code == 200, lg.text
    return uid, {"X-User-Token": lg.json()["data"]["token"]}


def _setup_course_and_users(client: TestClient, tag: str):
    t_id, h_t = _register_and_login(client, f"r002b_t_{tag}", "陈老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    s_id, h_s = _register_and_login(client, f"r002b_s_{tag}", "李同学")
    course = client.post("/api/teacher/courses", headers=h_t, json={"title": f"映射测试课_{tag}"}).json()["data"]
    course_id, subject_id = course["id"], course["subject_id"]
    cls = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
    class_id = cls["id"]
    assert client.post("/api/student/courses/join", headers=h_s, json={"code": cls["join_code"]}).status_code == 200
    return t_id, h_t, s_id, h_s, course_id, subject_id, class_id


def _query_mapping_rows(subject_id: str) -> list[dict]:
    conn = learning_data._get_db()
    try:
        rows = conn.execute(
            "SELECT subject_id, knowledge_point_id, graph_node_id, graph_node_label, updated_by, updated_at "
            "FROM kp_graph_mappings WHERE subject_id=?",
            (subject_id,),
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def test_p1_10_explicit_mapping_sqlite_no_json_pollution_and_whitespace_unbind():
    """P1-10: 显式绑定落 SQLite kp_graph_mappings，绝不修改公共图谱 JSON；纯空格解绑文案准确。"""
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t, s_id, h_s, course_id, subject_id, class_id = _setup_course_and_users(client, sfx)

    gpath = _write_graph(
        subject_id,
        [
            {"id": "gn_simplify_full", "label": "整式化简", "type": "skill", "weight": 4},
            {"id": "gn_factor_base", "label": "因式分解", "type": "concept", "weight": 3},
        ],
    )
    before_bytes = gpath.read_bytes()
    before_sha = _sha256(gpath)
    before_node_keys = [sorted(n.keys()) for n in json.loads(before_bytes.decode("utf-8"))["nodes"]]

    kp_contained = learning_data.ensure_knowledge_point(subject_id, "化简", source="teacher")
    kp_pending = learning_data.ensure_knowledge_point(subject_id, "待确认", source="teacher")

    # 校验：不存在 KP / 无效图谱节点 -> 404
    assert client.post(
        f"/api/teacher/courses/{course_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": "kp_missing_xyz", "graph_node_id": "gn_simplify_full"},
    ).status_code == 404
    assert client.post(
        f"/api/teacher/courses/{course_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_contained, "graph_node_id": "gn_missing_xyz"},
    ).status_code == 404

    # 绑定
    resp = client.post(
        f"/api/teacher/courses/{course_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_contained, "graph_node_id": "gn_simplify_full"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["match_status"] == "explicit"
    assert resp.json()["data"]["graph_node_id"] == "gn_simplify_full"
    assert resp.json()["message"] == "知识点已绑定到图谱节点"

    # JSON 完全不变（SHA-256 与节点键均无污染）
    assert _sha256(gpath) == before_sha
    after_doc = json.loads(gpath.read_text(encoding="utf-8"))
    assert [sorted(n.keys()) for n in after_doc["nodes"]] == before_node_keys
    for node in after_doc["nodes"]:
        assert "knowledge_point_id" not in node
        assert "knowledge_point_ids" not in node

    # 待确认 KP -> 400
    assert client.post(
        f"/api/teacher/courses/{course_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_pending, "graph_node_id": "gn_simplify_full"},
    ).status_code == 400

    # SQLite 持久化记录存在且记录 updated_by
    db_rows = _query_mapping_rows(subject_id)
    assert len(db_rows) == 1
    assert db_rows[0]["knowledge_point_id"] == kp_contained
    assert db_rows[0]["graph_node_id"] == "gn_simplify_full"
    assert db_rows[0]["graph_node_label"] == "整式化简"
    assert db_rows[0]["updated_by"] == t_id
    assert db_rows[0]["updated_at"]

    # 清理内存缓存（模拟重启后重载）仍生效
    graph_bridge.invalidate_graph_cache(subject_id)
    direct = graph_bridge.resolve_knowledge_point_mapping(subject_id, kp_contained, label="化简")
    assert direct["match_status"] == "explicit"
    assert direct["graph_node_id"] == "gn_simplify_full"
    ctx = graph_bridge.build_mapping_context(subject_id)
    via_ctx = graph_bridge.resolve_knowledge_point_mapping(
        subject_id, kp_contained, label="化简", context=ctx,
    )
    assert via_ctx["match_status"] == "explicit"
    assert via_ctx["graph_node_id"] == "gn_simplify_full"
    # 按 label 反查同样命中显式绑定
    by_label = graph_bridge.resolve_knowledge_point_mapping(subject_id, None, label="化简", context=ctx)
    assert by_label["match_status"] == "explicit"
    assert by_label["graph_node_id"] == "gn_simplify_full"

    # 纯空格解绑 -> 返回「已解除显式绑定」，删库行，恢复 contained，JSON 仍未改动
    ub = client.post(
        f"/api/teacher/courses/{course_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_contained, "graph_node_id": "   "},
    )
    assert ub.status_code == 200, ub.text
    assert ub.json()["message"] == "已解除显式绑定"
    assert ub.json()["data"]["match_status"] == "contained"
    assert ub.json()["data"]["graph_node_id"] is None
    assert _query_mapping_rows(subject_id) == []
    assert _sha256(gpath) == before_sha


def test_p1_10_cross_course_isolation_legacy_readonly_rebuild_stale_and_concurrency():
    """P1-10: 跨课隔离、旧 JSON 只读兼容、图谱重建 stale_mapping 告警、并发绑定安全。"""
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t, s_id, h_s, course_a, subject_a, class_a = _setup_course_and_users(client, f"a_{sfx}")
    course_b = client.post("/api/teacher/courses", headers=h_t, json={"title": f"他课_{sfx}"}).json()["data"]
    course_b_id, subject_b = course_b["id"], course_b["subject_id"]

    # A 课图谱包含旧式只读 knowledge_point_id 字段 + 普通节点
    kp_legacy = learning_data.ensure_knowledge_point(subject_a, "旧式节点名", source="teacher")
    kp_keep = learning_data.ensure_knowledge_point(subject_a, "保留考点", source="teacher")
    kp_stale = learning_data.ensure_knowledge_point(subject_a, "失效考点", source="teacher")
    kp_amb = learning_data.ensure_knowledge_point(subject_a, "平面应力", source="teacher")
    kp_b = learning_data.ensure_knowledge_point(subject_b, "保留考点", source="teacher")

    gpath_a = _write_graph(
        subject_a,
        [
            {"id": "gn_legacy", "label": "旧式概念", "knowledge_point_id": kp_legacy},
            {"id": "gn_keep", "label": "保持节点"},
            {"id": "gn_drop", "label": "将被移除节点"},
            {"id": "gn_amb_1", "label": "平面应力状态"},
            {"id": "gn_amb_2", "label": "平面应力分析"},
        ],
    )
    gpath_b = _write_graph(subject_b, [{"id": "gn_keep", "label": "保持节点"}])
    sha_a_orig = _sha256(gpath_a)
    sha_b_orig = _sha256(gpath_b)

    # 旧 JSON 只读兼容
    legacy_m = graph_bridge.resolve_knowledge_point_mapping(subject_a, kp_legacy, label="旧式节点名")
    assert legacy_m["match_status"] == "explicit"
    assert legacy_m["graph_node_id"] == "gn_legacy"

    # 多候选歧义仍保持未绑定待确认
    amb_m = graph_bridge.resolve_knowledge_point_mapping(subject_a, kp_amb, label="平面应力")
    assert amb_m["match_status"] == "ambiguous"
    assert amb_m["graph_node_id"] is None
    assert amb_m["needs_confirmation"] is True

    # 跨课绑定拒绝（A 的 KP 不能绑到 B 课）
    assert client.post(
        f"/api/teacher/courses/{course_b_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_keep, "graph_node_id": "gn_keep"},
    ).status_code == 404

    # 并发绑定不同 KP（零 .tmp 竞争，全部落库，JSON SHA-256 不变）
    def _bind_pair(args):
        kid, nid = args
        return graph_bridge.set_explicit_kp_graph_mapping(subject_a, kid, nid)

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(_bind_pair, [(kp_keep, "gn_keep"), (kp_stale, "gn_drop"), (kp_legacy, "gn_keep")]))
    assert all(r["match_status"] == "explicit" for r in results)
    assert _sha256(gpath_a) == sha_a_orig
    assert _sha256(gpath_b) == sha_b_orig

    # SQLite 显式映射优先于旧 JSON knowledge_point_id
    override_m = graph_bridge.resolve_knowledge_point_mapping(subject_a, kp_legacy, label="旧式节点名")
    assert override_m["match_status"] == "explicit"
    assert override_m["graph_node_id"] == "gn_keep"

    # 跨课隔离：B 课同 ID 节点不会继承 A 课的显式映射
    b_m = graph_bridge.resolve_knowledge_point_mapping(subject_b, kp_b, label="保留考点")
    assert b_m["match_status"] == "unmatched"
    assert b_m["graph_node_id"] is None

    # 图谱重建：保留 gn_keep，移除 gn_drop
    _write_graph(subject_a, [{"id": "gn_keep", "label": "保持节点"}, {"id": "gn_new", "label": "新概念节点"}])

    ov = client.get(f"/api/teacher/courses/{course_a}/kp-mappings", headers=h_t).json()["data"]
    by_kp = {it["knowledge_point_id"]: it for it in ov["items"]}

    assert by_kp[kp_keep]["match_status"] == "explicit"
    assert by_kp[kp_keep]["graph_node_id"] == "gn_keep"
    assert by_kp[kp_keep]["is_bound"] is True

    stale_item = by_kp[kp_stale]
    assert stale_item["match_status"] == "stale_mapping"
    assert stale_item["graph_node_id"] is None
    assert stale_item["is_bound"] is False
    assert stale_item["is_explicit"] is True
    assert stale_item["needs_confirmation"] is True
    assert stale_item["stale_mapping"] is True
    assert stale_item["stale_graph_node_id"] == "gn_drop"
    assert stale_item["stale_graph_node_label"] == "将被移除节点"

    # 学生图谱与教师图谱绝不挂到幽灵节点 gn_drop
    stu_ov = graph_bridge.build_student_graph_overlay(s_id, subject_a)
    assert all(n["id"] != "gn_drop" for n in stu_ov["graph"]["nodes"])
    for n in stu_ov["graph"]["nodes"]:
        assert all(lk["knowledge_point_id"] != kp_stale for lk in n["learning_state"]["knowledge_point_links"])

    # 失效绑定可重绑到新节点或直接解绑
    rebind = client.post(
        f"/api/teacher/courses/{course_a}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_stale, "graph_node_id": "gn_new"},
    )
    assert rebind.status_code == 200 and rebind.json()["data"]["graph_node_id"] == "gn_new"
    unbind = client.post(
        f"/api/teacher/courses/{course_a}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_stale, "graph_node_id": None},
    )
    assert unbind.status_code == 200 and unbind.json()["data"]["match_status"] == "unmatched"


def test_p2_04_student_graph_overlay_sums_excluded_count_across_all_children():
    """P2-04: 学生图谱节点 excluded_count 必须汇总全部子节点（含 unassessed 节点）。"""
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t, s_id, h_s, course_id, subject_id, class_id = _setup_course_and_users(client, f"ex_{sfx}")

    _write_graph(
        subject_id,
        [
            {"id": "gn_only_unassessed", "label": "仅排除概念"},
            {"id": "gn_mixed", "label": "混合概念"},
        ],
    )
    kp_only = learning_data.ensure_knowledge_point(subject_id, "仅排除概念", source="teacher")
    kp_mixed_a = learning_data.ensure_knowledge_point(subject_id, "混合概念", source="teacher")
    kp_mixed_u = learning_data.ensure_knowledge_point(subject_id, "混合子概念", source="teacher")
    graph_bridge.set_explicit_kp_graph_mapping(subject_id, kp_mixed_u, "gn_mixed")

    # 1) gn_only_unassessed：仅 1 次看答案后练习（excluded=1，无独立证据 → unassessed）
    q_only = quiz_service.persist_questions(
        subject_id,
        "仅排除概念",
        [{"type": "single_choice", "question": "仅排除测试题", "options": ["1", "2", "3", "4"], "answer": "A", "explanation": "ok"}],
        kp_id=kp_only,
    )[0]
    quiz_service.reveal_answer(q_only["id"], s_id)
    quiz_service.submit_attempt(s_id, q_only["id"], "A", f"ex_only_{sfx}", subject_id)

    # 2) gn_mixed：assessed 子节点 excluded=1 + unassessed 子节点 excluded=2 → 节点 excluded_count=3
    q_ma_ind = quiz_service.persist_questions(
        subject_id,
        "混合概念",
        [{"type": "single_choice", "question": "混合独立题", "options": ["1", "2", "3", "4"], "answer": "A", "explanation": "ok"}],
        kp_id=kp_mixed_a,
    )[0]
    q_ma_rev = quiz_service.persist_questions(
        subject_id,
        "混合概念",
        [{"type": "single_choice", "question": "混合揭晓题", "options": ["1", "2", "3", "4"], "answer": "A", "explanation": "ok"}],
        kp_id=kp_mixed_a,
    )[0]
    quiz_service.submit_attempt(s_id, q_ma_ind["id"], "A", f"ex_ma1_{sfx}", subject_id)
    quiz_service.reveal_answer(q_ma_rev["id"], s_id)
    quiz_service.submit_attempt(s_id, q_ma_rev["id"], "A", f"ex_ma2_{sfx}", subject_id)

    for i in range(2):
        q_mu = quiz_service.persist_questions(
            subject_id,
            "混合子概念",
            [{"type": "single_choice", "question": f"混合子排除题{i}", "options": ["1", "2", "3", "4"], "answer": "A", "explanation": "ok"}],
            kp_id=kp_mixed_u,
        )[0]
        quiz_service.reveal_answer(q_mu["id"], s_id)
        quiz_service.submit_attempt(s_id, q_mu["id"], "A", f"ex_mu{i}_{sfx}", subject_id)

    overlay = graph_bridge.build_student_graph_overlay(s_id, subject_id)
    by_id = {n["id"]: n["learning_state"] for n in overlay["graph"]["nodes"]}

    assert by_id["gn_only_unassessed"]["display_status"] == "unassessed"
    assert by_id["gn_only_unassessed"]["excluded_count"] == 1
    assert by_id["gn_mixed"]["display_status"] != "unassessed"
    assert by_id["gn_mixed"]["excluded_count"] == 3


def test_p2_08_learning_chain_error_cause_filters_is_correct_zero():
    """P2-08: build_personalized_learning_chain 统计高频错因时仅计 is_correct = 0 的作答。"""
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t, s_id, h_s, course_id, subject_id, class_id = _setup_course_and_users(client, f"ec_{sfx}")

    _write_graph(subject_id, [{"id": "gn_ec", "label": "去括号"}, {"id": "gn_next", "label": "合并同类项"}])
    kp_id = learning_data.ensure_knowledge_point(subject_id, "去括号", source="teacher")

    # 1 次真正答错（concept_confusion）
    q_wrong = quiz_service.persist_questions(
        subject_id,
        "去括号",
        [{"type": "single_choice", "question": "错题", "options": ["1", "2", "3", "4"], "answer": "A", "explanation": "ok"}],
        kp_id=kp_id,
    )[0]
    a_wrong = quiz_service.submit_attempt(s_id, q_wrong["id"], "B", f"ec_w_{sfx}", subject_id)
    quiz_service.report_error_cause(a_wrong["attempt_id"], s_id, "concept_confusion", "真错因")

    # 3 次先判错并标了 careless，随后教师改判为答对（is_correct = 1）
    for i in range(3):
        q_fix = quiz_service.persist_questions(
            subject_id,
            "去括号",
            [{"type": "short_answer", "question": f"改判题{i}", "answer": "ok", "explanation": "ok"}],
            kp_id=kp_id,
        )[0]
        with patch("services.quiz_service.grade_short_answer_with_ai", return_value={"is_correct": False, "reason": "误判"}):
            att = quiz_service.submit_attempt(s_id, q_fix["id"], "ans", f"ec_f{i}_{sfx}", subject_id)
        quiz_service.report_error_cause(att["attempt_id"], s_id, "calculation", "旧误标")
        teacher_grading.regrade_attempt(t_id, class_id, att["attempt_id"], is_correct=True, reason="实际正确")

    chain = graph_bridge.build_personalized_learning_chain(s_id, subject_id)
    assert chain, "应当生成学习链推荐"
    assert chain[0]["target_error_cause"] == quiz_service.ERROR_CAUSES["concept_confusion"]

    # 若唯一带 error_code 的记录均被改判为正确，则 target_error_cause 必须为 None
    teacher_grading.regrade_attempt(t_id, class_id, a_wrong["attempt_id"], is_correct=True, reason="改判正确")
    chain_after = graph_bridge.build_personalized_learning_chain(s_id, subject_id)
    assert chain_after, "仍应生成下一顺位推荐以验证错因归零"
    assert chain_after[0]["target_error_cause"] is None
