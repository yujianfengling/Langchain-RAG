"""阶段一：档案 × 图谱统一状态、多点聚合、A2/A3 边界与图谱重建失效回归。

覆盖：
- 同日答对 → developing（巩固中）+ 强制 status_reason；跨日巩固 → mastered；
- 临近复习（含 exactly 2 天边界）/ 已逾期 / 有效掌握度 0 / 完全无证据 / 待评分 / 未作答 / 只有补测；
- 多点聚合保守规则：任一已评估子项薄弱→weak；全长期且无未评估→mastered；
  有未评估子项→developing 且说明；mastery_level=min(已评估子项)；
- wrong_count（有效 latest 独立答错）与 mistake_count（错题本按题去重）分离；
- A3：自评答错采信、自评答对不采信、同题重做 latest_effective 标记；
- 图谱/学习路线重建后旧 ID 失效不误配、无图谱/无路线不崩；
- recommended_action 确定性矩阵。
"""

from __future__ import annotations

import json
import uuid
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import (
    fsrs_scheduler,
    graph_bridge,
    learning_data,
    learning_evidence,
    mastery_service,
    quiz_service,
    student_feedback,
    teaching_data as td,
)


def _subject(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    payload = {"subject_id": subject, "nodes": nodes, "edges": edges or []}
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps(payload, ensure_ascii=False), encoding="utf-8")


def _make_questions(subject: str, kp: str, count: int = 2, qtype: str = "single_choice"):
    tag = uuid.uuid4().hex[:8]
    payload = []
    for n in range(count):
        if qtype == "short_answer":
            payload.append({
                "type": "short_answer",
                "question": f"【{tag}】第 {n + 1} 题：请简述「{kp}」的要点。",
                "answer": f"标准答案 {tag}-{n + 1}",
                "explanation": f"标准解析 {tag}-{n + 1}",
                "full_score": 2.0,
                "scoring_points": [
                    {"id": "P1", "label": "要点一", "full_score": 1.0},
                    {"id": "P2", "label": "要点二", "full_score": 1.0},
                ],
                "reference_steps": [f"参考步骤A {tag}-{n + 1}", f"参考步骤B {tag}-{n + 1}"],
            })
        else:
            payload.append({
                "type": "single_choice",
                "question": f"【{tag}】第 {n + 1} 题：关于「{kp}」的正误判断？",
                "options": ["A. 正确", "B. 错误"],
                "answer": "A",
                "explanation": f"解析 {tag}-{n + 1}",
            })
    return quiz_service.persist_questions(subject, kp, payload, source="quiz")


def _point(fb: dict, kp: str) -> dict:
    return next(p for p in fb["knowledge_points"] if p["knowledge_point"] == kp)


def _node(overlay: dict, node_id: str) -> dict:
    return next(n for n in overlay["graph"]["nodes"] if n["id"] == node_id)


def test_effective_metrics_latest_view_zero_and_cumulative_fallback():
    zero_view = {
        "mastery_level": 0.9, "evidence_count": 9,
        "independent_correct_count": 9, "independent_wrong_count": 0,
        "latest_view": {
            "latest_mastery_level": 0.0, "latest_evidence_count": 1,
            "latest_independent_correct": 0, "latest_independent_wrong": 1,
        },
    }
    eff = mastery_service.effective_learning_metrics(zero_view)
    # 0.0 是合法掌握度，必须用 is not None；不能因 falsy 回退到累计的 0.9
    assert eff["mastery_level"] == 0.0
    assert eff["source"] == "latest_view"
    assert eff["evidence_count"] == 1
    assert eff["correct_count"] == 0 and eff["wrong_count"] == 1
    cls = mastery_service.classify_learning_state(eff)
    assert cls["display_status"] == "weak"
    assert cls["display_status_label"] == "优先巩固"

    # latest_view 缺失，或无源作答行（source_attempt_count=0）→ 回退累计口径
    cumulative = {
        "mastery_level": 0.75, "evidence_count": 2,
        "independent_correct_count": 2, "independent_wrong_count": 0,
        "consolidated": False, "first_correct_at": None, "last_correct_at": None,
    }
    eff2 = mastery_service.effective_learning_metrics(cumulative)
    assert eff2["mastery_level"] == 0.75 and eff2["evidence_count"] == 2
    assert eff2["source"] == "cumulative"
    # 有源作答行但全 pending/不可计入（latest_mastery_level=None）→ 最新视图权威，
    # 必须保持待评估，绝不能用旧累计分回退制造虚假掌握（全部重练/待判场景的跳变）。
    eff3 = mastery_service.effective_learning_metrics({
        **cumulative,
        "latest_view": {"latest_mastery_level": None, "latest_evidence_count": 0},
    })
    assert eff3["mastery_level"] is None and eff3["evidence_count"] == 0
    assert eff3["source"] == "latest_view"
    eff4 = mastery_service.effective_learning_metrics({
        **cumulative,
        "latest_view": {"latest_mastery_level": None, "latest_evidence_count": 0,
                        "source_attempt_count": 0},
    })
    assert eff4["mastery_level"] == 0.75 and eff4["evidence_count"] == 2
    assert eff4["source"] == "cumulative"


def test_is_review_due_thresholds_and_two_day_boundary():
    today = date(2026, 12, 26)
    # 0.78 保持率：严格小于才触发
    assert mastery_service.is_review_due(0.7799, None, 0.8, today=today) is True
    assert mastery_service.is_review_due(0.78, None, 0.8, today=today) is False
    assert mastery_service.is_review_due(None, None, 0.8, today=today) is False
    # 2 天内（含当天与刚好第 2 天）到期；第 3 天不算
    assert mastery_service.is_review_due(None, (today + timedelta(days=2)).isoformat(), 0.8, today=today) is True
    assert mastery_service.is_review_due(None, (today + timedelta(days=3)).isoformat(), 0.8, today=today) is False
    # 已逾期 → 触发；薄弱/未评估（<0.5）不因到期改判 forgetting
    assert mastery_service.is_review_due(None, (today - timedelta(days=2)).isoformat(), 0.6, today=today) is True
    assert mastery_service.is_review_due(None, (today + timedelta(days=1)).isoformat(), 0.3, today=today) is False
    # 距到期 2 天但掌握度 0.5 → 触发（>=0.5）
    assert mastery_service.is_review_due(None, (today + timedelta(days=2)).isoformat(), 0.5, today=today) is True


def test_same_day_success_is_developing_with_reason_and_both_views(monkeypatch):
    subject = _subject("same_day")
    user = "student_" + uuid.uuid4().hex[:10]
    _write_graph(subject, [{"id": "g1", "label": "正应力", "type": "概念"}], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    qs = _make_questions(subject, "正应力", 3)
    for i, q in enumerate(qs):
        r = quiz_service.submit_attempt(user, q["id"], "A", f"sd-{i}-{uuid.uuid4().hex}", subject)
        assert r["is_correct"] is True

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    p = _point(fb, "正应力")
    st = _node(overlay, "g1")["learning_state"]
    for obj in (p, st):
        assert obj["display_status"] == "developing"
        assert obj["display_status_label"] == "巩固中"
        assert obj["long_term_confirmed"] is False
        assert obj["evidence_count"] == 3
        assert obj["correct_count"] == 3 and obj["wrong_count"] == 0
        assert "近期表现良好，仍需间隔复测确认是否真正掌握。" in obj["status_reason"]
    assert p["stage"] == "developing" and p["stage_label"] == "巩固中"
    assert st["status"] == "developing" and st["status_label"] == "巩固中"
    assert p["spaced_review"] is False and st["spaced_review"] is False
    assert p["long_term_confirmed"] is False
    # 同日答对 → 间隔复测（review），不是综合应用
    assert p["recommended_action"]["type"] == "review"
    assert "间隔复测" in p["recommended_action"]["label"]
    # 图谱 link 也带统一状态
    assert st["knowledge_point_links"][0]["display_status"] == "developing"
    assert st["knowledge_point_links"][0]["knowledge_point"] == "正应力"


def test_forgetting_due_and_overdue_override_developing(monkeypatch):
    subject = _subject("forget")
    user = "student_" + uuid.uuid4().hex[:10]
    _write_graph(subject, [{"id": "g2", "label": "去括号", "type": "概念"}], [])
    qs = _make_questions(subject, "去括号", 2)
    for i, q in enumerate(qs):
        quiz_service.submit_attempt(user, q["id"], "A", f"fg-{i}-{uuid.uuid4().hex}", subject)
    kp_id = qs[0]["knowledge_point_id"]
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [{
        "knowledge_point_id": kp_id,
        "retrievability": 0.9,   # 仅靠「2 天内到期」触发，验证阈值不是只看保持率
        "due": (date.today() + timedelta(days=1)).isoformat(),
        "lapses": 1, "reps": 2, "stability": 1.0,
    }])
    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    p = _point(fb, "去括号")
    st = _node(overlay, "g2")["learning_state"]
    assert p["stage"] == "forgetting" and st["status"] == "forgetting"
    assert p["display_status"] == st["display_status"] == "forgetting"
    assert p["display_status_label"] == st["display_status_label"] == "待复习"
    assert st["overdue"] is False
    assert p["recommended_action"]["type"] == "review"
    assert any(a["knowledge_point"] == "去括号" for a in fb["forgetting_alerts"])

    # 已逾期：overdue 标记为真，仍是 forgetting（不是 weak）
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [{
        "knowledge_point_id": kp_id,
        "retrievability": 0.95,
        "due": (date.today() - timedelta(days=2)).isoformat(),
        "lapses": 2, "reps": 3, "stability": 0.5,
    }])
    overlay2 = graph_bridge.build_student_graph_overlay(user, subject)
    st2 = _node(overlay2, "g2")["learning_state"]
    assert st2["status"] == "forgetting" and st2["overdue"] is True
    fb2 = student_feedback.get_student_feedback_summary(user, subject, days=30)
    alert = next(a for a in fb2["forgetting_alerts"] if a["knowledge_point"] == "去括号")
    assert alert["overdue"] is True


def test_multi_point_aggregation_conservative_rules(monkeypatch):
    subject = _subject("multi")
    user = "student_" + uuid.uuid4().hex[:10]
    kp_ids = {n: learning_data.ensure_knowledge_point(subject, n, source="test")
              for n in ("函数定义", "函数性质", "函数图像", "函数应用")}
    _write_graph(subject, [
        {"id": "g_all", "label": "函数核心",
         "knowledge_point_ids": [kp_ids["函数定义"], kp_ids["函数性质"]]},
        {"id": "g_mixed", "label": "函数综合",
         "knowledge_point_ids": [kp_ids["函数应用"], kp_ids["函数图像"]]},
    ], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    clock = ["2026-12-20T09:00:00"]
    monkeypatch.setattr(quiz_service, "_now", lambda: clock[0])
    monkeypatch.setattr(mastery_service, "_now", lambda: clock[0])
    qs1 = _make_questions(subject, "函数定义", 2)
    qs2 = _make_questions(subject, "函数性质", 2)
    qs4 = _make_questions(subject, "函数应用", 2)
    quiz_service.submit_attempt(user, qs1[0]["id"], "A", f"m1-{uuid.uuid4().hex}", subject)
    quiz_service.submit_attempt(user, qs2[0]["id"], "A", f"m2-{uuid.uuid4().hex}", subject)
    quiz_service.submit_attempt(user, qs4[0]["id"], "A", f"m4a-{uuid.uuid4().hex}", subject)
    clock[0] = "2026-12-21T09:00:00"
    quiz_service.submit_attempt(user, qs1[1]["id"], "A", f"m3-{uuid.uuid4().hex}", subject)
    quiz_service.submit_attempt(user, qs2[1]["id"], "A", f"m5-{uuid.uuid4().hex}", subject)
    quiz_service.submit_attempt(user, qs4[1]["id"], "A", f"m4b-{uuid.uuid4().hex}", subject)

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    g_all = _node(overlay, "g_all")["learning_state"]
    g_mixed = _node(overlay, "g_mixed")["learning_state"]

    # 全部子项都有证据、均长期巩固、无未评估子项 → mastered
    assert g_all["display_status"] == "mastered"
    assert g_all["long_term_confirmed"] is True
    assert g_all["mastery_level"] == 0.75
    # 每个子项各 2 道不同题（每题最新一次有效作答）→ 节点证据 4、答对 4
    assert g_all["evidence_count"] == 4 and g_all["correct_count"] == 4
    assert g_all["wrong_count"] == 0 and g_all["mistake_count"] == 0
    assert g_all["unassessed_children_count"] == 0
    assert g_all["has_unassessed_children"] is False
    assert {ln["knowledge_point"] for ln in g_all["knowledge_point_links"]} == {"函数定义", "函数性质"}
    assert all(ln["display_status"] == "mastered" and ln["is_unassessed"] is False
               for ln in g_all["knowledge_point_links"])

    # 有未评估子项 → 不得判已巩固；developing 并在 status_reason 说明
    assert g_mixed["display_status"] == "developing"
    assert g_mixed["long_term_confirmed"] is False
    assert g_mixed["display_status_label"] == "巩固中"
    assert g_mixed["mastery_level"] == 0.75
    assert g_mixed["has_unassessed_children"] is True
    assert g_mixed["unassessed_children_count"] == 1
    assert "未评估子项" in g_mixed["status_reason"]
    assert "1" in g_mixed["status_reason"]
    mixed_links = {ln["knowledge_point"]: ln for ln in g_mixed["knowledge_point_links"]}
    assert mixed_links["函数应用"]["display_status"] == "mastered"
    assert mixed_links["函数图像"]["display_status"] == "unassessed"
    assert mixed_links["函数图像"]["is_unassessed"] is True
    assert mixed_links["函数图像"]["mastery_level"] is None
    # 未评估点：有效计数为 0，但不伪造成 0 分/已掌握
    p_img = _point(fb, "函数图像")
    assert p_img["display_status"] == "unassessed" and p_img["evidence_count"] == 0
    assert p_img["mastery_level"] is None

    # 另建学科：任一已评估子项薄弱 → weak；mastery_level=min(已评估子项)
    subject2 = _subject("multi_weak")
    user2 = "student_" + uuid.uuid4().hex[:10]
    a = learning_data.ensure_knowledge_point(subject2, "集合运算", source="test")
    b = learning_data.ensure_knowledge_point(subject2, "集合性质", source="test")
    _write_graph(subject2, [
        {"id": "g_mix", "label": "集合综合", "knowledge_point_ids": [a, b]},
    ], [])
    qa = _make_questions(subject2, "集合运算", 1)
    qb = _make_questions(subject2, "集合性质", 2)
    quiz_service.submit_attempt(user2, qa[0]["id"], "B", f"mw1-{uuid.uuid4().hex}", subject2)
    quiz_service.submit_attempt(user2, qb[0]["id"], "A", f"mw2-{uuid.uuid4().hex}", subject2)
    quiz_service.submit_attempt(user2, qb[1]["id"], "A", f"mw3-{uuid.uuid4().hex}", subject2)
    overlay2 = graph_bridge.build_student_graph_overlay(user2, subject2)
    g_mix = _node(overlay2, "g_mix")["learning_state"]
    assert g_mix["display_status"] == "weak"
    assert g_mix["mastery_level"] == round(1 / 3, 4)
    assert g_mix["evidence_count"] == 3
    assert g_mix["correct_count"] == 2 and g_mix["wrong_count"] == 1
    assert g_mix["unassessed_children_count"] == 0
    link_by_name = {ln["knowledge_point"]: ln for ln in g_mix["knowledge_point_links"]}
    assert link_by_name["集合运算"]["display_status"] == "weak"
    assert link_by_name["集合性质"]["display_status"] == "developing"


def test_wrong_count_is_independent_wrong_not_wrongbook_mistake_count(monkeypatch):
    subject = _subject("counts")
    user = "student_" + uuid.uuid4().hex[:10]
    _write_graph(subject, [{"id": "g1", "label": "整式化简"}], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    q1 = _make_questions(subject, "整式化简", 1)[0]
    q2 = _make_questions(subject, "整式化简", 1)[0]
    a1 = quiz_service.submit_attempt(user, q1["id"], "B", f"wc1-{uuid.uuid4().hex}", subject)
    quiz_service.report_error_cause(a1["attempt_id"], user, "concept_confusion", "符号反了")
    # q2 先独立答对，再做一次复习但答错 → 错题本计入 q2；有效 latest 中它是 review 错，不算独立答错
    quiz_service.submit_attempt(user, q2["id"], "A", f"wc2-{uuid.uuid4().hex}", subject)
    a3 = quiz_service.submit_attempt(user, q2["id"], "B", f"wc3-{uuid.uuid4().hex}", subject)
    assert a3["attempt_kind"] == "review" and a3["is_correct"] is False

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    p = _point(fb, "整式化简")
    st = _node(overlay, "g1")["learning_state"]
    # 有效 latest：独立锚点不被同题 review 顶掉 —— q1 独立错 + q2 独立对（仍是锚点）
    # + q2 最新复习错(rev_wrong=1) → 独立答错=1、独立答对=1、证据=2；错题本 2 题
    for obj in (p, st):
        assert obj["wrong_count"] == 1
        assert obj["mistake_count"] == 2
        assert obj["evidence_count"] == 2
        assert obj["correct_count"] == 1
        assert obj["review_wrong_count"] == 1
    assert p["mistake_count"] != p["wrong_count"]
    # 若还按旧逻辑 max(wrong, 错题本数)，wrong_count 会被抬成 2 —— 这里锁定必须分离
    # latest_view: 独立对1/错1 + 复习错1（权重0.5）→ (1+1)/(2+0.5+2)=2/4.5=0.4444
    assert p["mastery_level"] == round(2 / 4.5, 4)

    kp_id = q1["knowledge_point_id"]
    ev = learning_evidence.get_student_knowledge_point_evidence(user, subject, kp_id)
    assert ev["attempts_total"] == 3
    assert len(ev["wrong_questions"]) == 2
    assert ev["learning_state"]["evidence_count"] == 2
    assert ev["learning_state"]["wrong_count"] == 1
    assert ev["learning_state"]["mistake_count"] == 2
    assert ev["learning_state"]["review_wrong_count"] == 1
    by_id = {a["attempt_id"]: a for a in ev["attempts"]}
    # 独立对 q2 与最新复习错 a3 都计入 latest_effective（不同角色），a1 独立错也是锚点
    assert by_id[a1["attempt_id"]]["latest_effective"] is True
    assert by_id[a3["attempt_id"]]["latest_effective"] is True
    q2_first = next(a for a in ev["attempts"]
                    if a["question_id"] == q2["id"] and a["attempt_no"] == 1)
    assert q2_first["counted_in_mastery"] is True
    assert q2_first["latest_effective"] is True
    assert all(a["latest_effective"] for a in ev["attempts"])
    assert ev["attempts_total"] != ev["learning_state"]["evidence_count"]
    assert {w["question_id"] for w in ev["wrong_questions"]} == {q1["id"], q2["id"]}


def test_a3_self_eval_and_same_question_redo_flags(monkeypatch):
    subject = _subject("selfeval")
    user = "student_" + uuid.uuid4().hex[:10]
    _write_graph(subject, [{"id": "g1", "label": "简答考点"}], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    qs = _make_questions(subject, "简答考点", 2, qtype="short_answer")
    q1, q2 = qs[0], qs[1]
    with patch("services.quiz_service.grade_short_answer_with_ai",
               return_value={"is_correct": True, "reason": "AI 判对"}):
        a1 = quiz_service.submit_attempt(user, q1["id"], "学生作答一", f"se1-{uuid.uuid4().hex}", subject)
    # A3：AI 判对 → 自评错（采信）→ 掌握度重算为错
    quiz_service.self_evaluate(a1["attempt_id"], user, False)
    with patch("services.quiz_service.grade_short_answer_with_ai",
               return_value={"is_correct": False, "reason": "AI 判错"}):
        a2 = quiz_service.submit_attempt(user, q2["id"], "学生作答二", f"se2-{uuid.uuid4().hex}", subject)
    # A3：AI 判错 → 自评对（不采信，保留 AI 判定）
    quiz_service.self_evaluate(a2["attempt_id"], user, True)

    # 同题重做：q3 先独立答对，再复习答错（latest_effective 只标最新）
    q3 = _make_questions(subject, "简答考点", 1)[0]
    a3_first = quiz_service.submit_attempt(user, q3["id"], "A", f"se3a-{uuid.uuid4().hex}", subject)
    a3_second = quiz_service.submit_attempt(user, q3["id"], "B", f"se3b-{uuid.uuid4().hex}", subject)
    assert a3_first["attempt_kind"] == "independent" and a3_first["is_correct"] is True
    assert a3_second["attempt_kind"] == "review" and a3_second["is_correct"] is False

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, "简答考点")
    # 有效 latest：三个独立锚点（a1 自评错、a2 AI 判错、q3 首次独立对）
    # + q3 最新复习错(rev_wrong=1) → 独立答错 2、独立答对 1、证据 3；错题本 3 题
    assert p["wrong_count"] == 2
    assert p["mistake_count"] == 3
    assert p["evidence_count"] == 3
    assert p["correct_count"] == 1
    assert p["review_wrong_count"] == 1
    assert p["display_status"] == "weak"
    assert p["mastery_level"] is not None and p["mastery_level"] < 0.5
    # 加权：(独立对1 + 复习对0*0.5 + 1) / (独立3 + 复习错1*0.5 + 2) = 2/5.5 = 0.3636
    assert p["mastery_level"] == round(2 / 5.5, 4)

    kp_id = q1["knowledge_point_id"]
    ev = learning_evidence.get_student_knowledge_point_evidence(user, subject, kp_id, limit=20)
    assert ev["attempts_total"] == 4
    assert ev["learning_state"]["evidence_count"] == 3
    by_id = {a["attempt_id"]: a for a in ev["attempts"]}
    r1 = by_id[a1["attempt_id"]]
    assert r1["is_correct"] is False and r1["grade_status"] == "self_evaluated"
    assert r1["counted_in_mastery"] is True and r1["latest_effective"] is True
    # 自评答对不覆盖 AI 的错判
    r2 = by_id[a2["attempt_id"]]
    assert r2["is_correct"] is False and r2["grade_status"] == "ai_graded"
    assert r2["counted_in_mastery"] is True and r2["latest_effective"] is True
    # 同题重做：首次独立对保留为独立锚点，最新复习错保留为最新复习证据，
    # 两者都 latest_effective=True / counted_in_mastery=True（不再用 review 顶掉独立对）
    assert by_id[a3_first["attempt_id"]]["latest_effective"] is True
    assert by_id[a3_first["attempt_id"]]["counted_in_mastery"] is True
    assert by_id[a3_second["attempt_id"]]["latest_effective"] is True
    assert by_id[a3_second["attempt_id"]]["counted_in_mastery"] is True
    # 学生证据不含答案/内部身份字段
    for a in ev["attempts"]:
        for key in ("correct_option_id", "correct_option_text", "reference_answer",
                    "reference_steps", "explanation", "teacher_id", "teacher_user_id",
                    "scoring_points"):
            assert key not in a, key
    # 简答参考步骤明文不得出现在学生响应里
    raw = json.dumps(ev, ensure_ascii=False)
    assert "参考步骤A" not in raw and "标准答案" not in raw


def test_pending_unanswered_pretest_only_and_zero_mastery(monkeypatch):
    subject = _subject("non_evidence")
    user = "student_" + uuid.uuid4().hex[:10]
    _write_graph(subject, [
        {"id": "g1", "label": "去括号"},
        {"id": "g2", "label": "整式加减"},
    ], [])
    learning_data.ensure_knowledge_point(subject, "去括号", source="test")
    learning_data.ensure_knowledge_point(subject, "整式加减", source="test")
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    qs = _make_questions(subject, "去括号", 1, qtype="short_answer")
    # 待评分：没有判定结论 → 不计证据、不按 0 分
    with patch("services.quiz_service.grade_short_answer_with_ai", return_value=None):
        pending = quiz_service.submit_attempt(user, qs[0]["id"], "我的作答", f"pe-{uuid.uuid4().hex}", subject)
    assert pending["grade_status"] == "pending_self_eval"

    # 只有补测记录（非正式成绩）→ 仍不算证据
    course = td.create_course("仅补测课_" + uuid.uuid4().hex[:6], "teacher_x", subject)
    td.create_live_pretest_record(
        course_id=course["id"], class_id="class_x", teacher_id="teacher_x",
        student_id=user, knowledge_point_name="去括号", judge_kind="manual",
        supports="课堂观察：符号易错", follow_up="课后重做两题",
    )
    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, "去括号")
    assert p["display_status"] == "unassessed" and p["stage"] == "pending"
    assert p["mastery_level"] is None and p["evidence_count"] == 0
    assert p["correct_count"] == 0 and p["wrong_count"] == 0
    assert "暂无" in (p.get("status_reason") or "") or "尚未" in (p.get("status_reason") or "")
    assert p["recommended_action"]["type"] == "adaptive_quiz"
    assert len(p["recent_evidence"]) == 1
    ev_item = p["recent_evidence"][0]
    assert ev_item["is_correct"] is None
    assert ev_item["counted_in_mastery"] is False
    assert ev_item["latest_effective"] is False
    assert len(fb["practice_pretest_feedback"]) == 1
    assert "teacher_id" not in fb["practice_pretest_feedback"][0]
    # 未作答（整式加减：无 mastery 行、无尝试）也必须在列表且为未评估
    p2 = _point(fb, "整式加减")
    assert p2["display_status"] == "unassessed" and p2["evidence_count"] == 0
    assert p2["mastery_level"] is None and p2["recent_evidence"] == []
    ds = fb["display_summary"]
    assert ds["total_points"] == 2 and ds["evaluated_points"] == 0
    assert ds["unassessed_points"] == 2 and ds["distribution"]["unassessed"] == 2
    assert fb["statistics_scope"]["mastery"] == "all_history"
    assert fb["statistics_scope"]["mastery_label"] == "长期知识掌握（全部历史有效作答）"
    assert fb["statistics_scope"]["recent"]["days"] == 30
    overlay = graph_bridge.build_student_graph_overlay(user, subject)
    assert _node(overlay, "g1")["learning_state"]["display_status"] == "unassessed"
    assert _node(overlay, "g2")["learning_state"]["display_status"] == "unassessed"

    # 有效零分（确实答错）≠ 未评估：必须展示 weak 与具体掌握估计，而不是 None
    # 平滑估计下全错为 (0+1)/(1+2)=0.3333；字面 0.0 的 latest_view 口径由上一测试覆盖
    subject2 = _subject("zero_mastery")
    user2 = "student_" + uuid.uuid4().hex[:10]
    _write_graph(subject2, [{"id": "gz", "label": "零分考点"}], [])
    qz = _make_questions(subject2, "零分考点", 1)[0]
    quiz_service.submit_attempt(user2, qz["id"], "B", f"zm-{uuid.uuid4().hex}", subject2)
    fb2 = student_feedback.get_student_feedback_summary(user2, subject2, days=30)
    pz = _point(fb2, "零分考点")
    assert pz["mastery_level"] == round(1 / 3, 4) and pz["display_status"] == "weak"
    assert pz["evidence_count"] == 1 and pz["wrong_count"] == 1
    assert pz["correct_count"] == 0
    stz = _node(graph_bridge.build_student_graph_overlay(user2, subject2), "gz")["learning_state"]
    assert stz["mastery_level"] == round(1 / 3, 4) and stz["status"] == "weak"
    assert stz["correct_count"] == 0 and stz["wrong_count"] == 1


def test_graph_and_route_rebuild_does_not_misbind_or_jump(monkeypatch):
    subject = _subject("rebuild")
    user = "student_" + uuid.uuid4().hex[:10]
    kp_id = learning_data.ensure_knowledge_point(subject, "正应力", source="test")
    _write_graph(subject, [{"id": "old_node", "label": "正应力"}], [])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    q = _make_questions(subject, "正应力", 1)[0]
    quiz_service.submit_attempt(user, q["id"], "B", f"rb-{uuid.uuid4().hex}", subject)

    old_map = {"nodes": [
        {"node_id": "old_route", "label": "正应力", "level": "point", "prerequisites": []},
    ]}
    monkeypatch.setattr("services.knowledge_map.get_map", lambda sid: old_map if sid == subject else None)

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p = _point(fb, "正应力")
    assert p["graph_node_id"] == "old_node"
    assert p["map_node_id"] == "old_route"
    step = next(s for s in fb["learning_chain"] if s["concept"] == "正应力")
    assert (step["graph_node_id"], step["node_id"], step["map_node_id"]) == (
        "old_node", "old_route", "old_route")

    # 图谱重建：节点 ID 改变 → 旧 ID 不再出现，按当前图谱重新解析，不误配
    _write_graph(subject, [{"id": "new_node", "label": "正应力"}], [])
    fb2 = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p2 = _point(fb2, "正应力")
    assert p2["graph_node_id"] == "new_node" and p2["match_status"] == "exact"
    step2 = next(s for s in fb2["learning_chain"] if s["concept"] == "正应力")
    assert step2["graph_node_id"] == "new_node" and "old_node" not in json.dumps(fb2)
    assert step2["knowledge_point_id"] == kp_id

    # 学习路线重建为不相关节点 → map unmatched / node_id=None，不得跳到无关路线
    unrelated_map = {"nodes": [
        {"node_id": "other_route", "label": "完全无关的路线节点", "level": "point", "prerequisites": []},
    ]}
    monkeypatch.setattr("services.knowledge_map.get_map", lambda sid: unrelated_map if sid == subject else None)
    fb3 = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p3 = _point(fb3, "正应力")
    assert p3["map_node_id"] is None and p3["map_match_status"] == "unmatched"
    step3 = next(s for s in fb3["learning_chain"] if s["concept"] == "正应力")
    assert step3["node_id"] is None and step3["map_node_id"] is None
    assert "other_route" not in [s["node_id"] for s in fb3["learning_chain"]]

    # 图谱重建后旧概念不再存在 → unmatched，图谱节点无个人证据（不误配到无关节点）
    _write_graph(subject, [{"id": "other_node", "label": "无关概念"}], [])
    fb4 = student_feedback.get_student_feedback_summary(user, subject, days=30)
    p4 = _point(fb4, "正应力")
    assert p4["graph_node_id"] is None and p4["match_status"] == "unmatched"
    assert p4["display_status"] == "weak" and p4["wrong_count"] == 1  # 作答证据仍在
    ov4 = graph_bridge.build_student_graph_overlay(user, subject)
    st_other = _node(ov4, "other_node")["learning_state"]
    assert st_other["display_status"] == "unassessed"
    assert st_other["evidence_count"] == 0 and st_other["wrong_count"] == 0

    # 完全无图谱 / 无学习路线：不崩溃、不伪造匹配
    subject2 = _subject("nog")
    user2 = "student_" + uuid.uuid4().hex[:10]
    learning_data.ensure_knowledge_point(subject2, "孤立知识点", source="test")
    monkeypatch.setattr("services.knowledge_map.get_map", lambda sid: None)
    q2 = _make_questions(subject2, "孤立知识点", 1)[0]
    quiz_service.submit_attempt(user2, q2["id"], "B", f"ng-{uuid.uuid4().hex}", subject2)
    fb5 = student_feedback.get_student_feedback_summary(user2, subject2, days=30)
    p5 = _point(fb5, "孤立知识点")
    assert fb5["has_knowledge_graph"] is False
    assert p5["graph_node_id"] is None and p5["match_status"] == "unmatched"
    assert p5["map_node_id"] is None and p5["map_match_status"] == "unmatched"
    assert p5["display_status"] == "weak"
    assert graph_bridge.build_student_graph_overlay(user2, subject2)["exists"] is False


def test_recommended_action_matrix_and_unassessed_children_classification():
    from services import learning_evidence
    mapping = {"knowledge_point_id": "kp1", "graph_node_id": "g1",
               "map_node_id": "m1", "match_status": "exact"}
    required = {"type", "label", "concept", "reason", "knowledge_point_id",
                "graph_node_id", "map_node_id", "match_status"}
    base = {"knowledge_point_id": "kp1", "graph_node_id": "g1",
            "map_node_id": "m1", "match_status": "exact"}

    def act(status, metrics=None, check_base=True, **kw):
        a = learning_evidence.build_recommended_action(
            display_status=status, metrics=metrics or {}, mapping=mapping,
            kp_id="kp1", kp_name="目标概念", **kw)
        assert required <= set(a)
        if check_base:
            for key, val in base.items():
                assert a[key] == val, (key, a)
        return a

    assert act("unassessed")["type"] == "adaptive_quiz"
    assert "基础检测" in act("unassessed")["label"]
    assert act("forgetting", {"mastery_level": 0.75})["type"] == "review"
    assert "复习" in act("forgetting", {"mastery_level": 0.75})["label"]

    weak_no_gap = act("weak", {"mastery_level": 0.3, "wrong_count": 2})
    assert weak_no_gap["type"] == "adaptive_quiz" and weak_no_gap["concept"] == "目标概念"

    weak_gap = act(
        "weak", {"mastery_level": 0.3, "wrong_count": 1}, check_base=False,
        prerequisite_diagnosis={"root_cause_type": "prerequisite_gap", "weak_prerequisites": [{
            "concept": "先修概念", "knowledge_point_id": "kp_pre",
            "graph_node_id": "g_pre", "map_node_id": "m_pre", "match_status": "exact",
        }]},
    )
    assert weak_gap["type"] == "prereq"
    assert weak_gap["concept"] == "先修概念"
    assert (weak_gap["knowledge_point_id"], weak_gap["graph_node_id"],
            weak_gap["map_node_id"]) == ("kp_pre", "g_pre", "m_pre")

    # developing：未满足间隔复测 → review（间隔复测）
    dev_review = act("developing", {"mastery_level": 0.75, "consolidated": False,
                                   "spaced_review": False})
    assert dev_review["type"] == "review"
    assert "近期表现良好，仍需间隔复测确认是否真正掌握。" in dev_review["reason"]
    # developing + 有未评估子项 → adaptive_quiz 基础检测
    dev_child = act("developing", {"mastery_level": 0.75},
                    has_unassessed_children=True, unassessed_children_count=2)
    assert dev_child["type"] == "adaptive_quiz"
    assert "未评估" in dev_child["reason"] and "2" in dev_child["reason"]
    # developing 但已长期确认、分数未到 mastered → 变式练习
    dev_var = act("developing", {"mastery_level": 0.65, "consolidated": True,
                                 "spaced_review": True})
    assert dev_var["type"] == "adaptive_quiz" and "变式练习" in dev_var["label"]
    # mastered → 综合应用
    master = act("mastered", {"mastery_level": 0.85, "consolidated": True,
                              "spaced_review": True})
    assert master["type"] == "adaptive_quiz" and "综合应用" in master["label"]

    # 多点：全部子项长期巩固但仍有未评估子项 → 不得 mastered
    mastered_metrics = {"mastery_level": 0.8, "evidence_count": 4, "correct_count": 4,
                        "wrong_count": 0, "consolidated": True, "spaced_review": True}
    cls = mastery_service.classify_learning_state(
        mastered_metrics, has_unassessed_children=True, unassessed_children_count=2)
    assert cls["display_status"] == "developing"
    assert cls["long_term_confirmed"] is False
    assert "2 个未评估子项" in cls["status_reason"]


def test_priority_target_is_top_weak_while_next_action_keeps_prereq_semantics(monkeypatch):
    subject = _subject("priority")
    user = "student_" + uuid.uuid4().hex[:10]
    _write_graph(subject, [
        {"id": "g_pre", "label": "去括号"},
        {"id": "g_target", "label": "整式化简"},
    ], [{"source": "g_pre", "target": "g_target", "relation": "推导"}])
    monkeypatch.setattr(fsrs_scheduler, "list_cards", lambda *a, **k: [])
    q_pre = _make_questions(subject, "去括号", 1)[0]
    q_tgt = _make_questions(subject, "整式化简", 2)
    quiz_service.submit_attempt(user, q_pre["id"], "B", f"pt1-{uuid.uuid4().hex}", subject)
    for i, q in enumerate(q_tgt):
        quiz_service.submit_attempt(user, q["id"], "B", f"pt{i + 2}-{uuid.uuid4().hex}", subject)

    fb = student_feedback.get_student_feedback_summary(user, subject, days=30)
    # priority_target = 按 stage 排序后的第一个完整档案点（甲故事：整式化简优先巩固）
    assert fb["priority_target"] == fb["knowledge_points"][0]
    pt = fb["priority_target"]
    assert pt["knowledge_point"] == "整式化简"
    assert pt["display_status"] == "weak" and pt["display_status_label"] == "优先巩固"
    assert pt["mastery_level"] == 0.25
    assert pt["recommended_action"]["type"] == "prereq"
    assert pt["recommended_action"]["concept"] == "去括号"
    assert pt["recommended_action"]["graph_node_id"] == "g_pre"

    # next_action 语义保持：主 CTA 仍是「先补前置：去括号」，但 focus_* 指回当前最优先 archive 点
    na = fb["next_action"]
    assert na["kind"] == "prereq"
    assert na["concept"] == "去括号"
    assert na["knowledge_point_id"] == q_pre["knowledge_point_id"]
    assert na["graph_node_id"] == "g_pre"
    assert na["focus_knowledge_point_id"] == q_tgt[0]["knowledge_point_id"]
    assert na["focus_graph_node_id"] == "g_target"
    assert na["focus_knowledge_point_id"] != na["knowledge_point_id"]
