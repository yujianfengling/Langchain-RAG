"""知识图谱 × 个人学情档案 × 定制出题 × AI 学习规划 全链路闭环最小验证。"""

from __future__ import annotations

import json
import os
from pathlib import Path

from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import (
    graph_bridge,
    kp_attribution,
    learning_service,
    note_service,
    quiz_service,
    student_feedback,
)


def _seed_mini_graph(subject_id: str) -> None:
    """写入最小测试知识图谱：正应力 —[推导]→ 莫尔库仑准则 —[包含]→ 抗剪强度参数。"""
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    graph = {
        "nodes": [
            {"id": "n1", "label": "正应力", "type": "概念", "weight": 6},
            {"id": "n2", "label": "莫尔库仑准则", "type": "定理", "weight": 10},
            {"id": "n3", "label": "抗剪强度参数", "type": "概念", "weight": 5},
        ],
        "edges": [
            {"source": "n1", "target": "n2", "relation": "推导", "weight": 3},
            {"source": "n2", "target": "n3", "relation": "包含", "weight": 2},
        ],
        "stats": {"node_count": 3, "edge_count": 2},
    }
    (gdir / f"{_safe_dir_name(subject_id)}.json").write_text(
        json.dumps(graph, ensure_ascii=False), encoding="utf-8"
    )


def test_kg_profile_learning_chain_and_adaptive_quiz_and_plan(monkeypatch):
    import uuid
    tag = uuid.uuid4().hex[:6]
    subject_id = f"subj_chain_{tag}"
    user_id = f"stu_chain_{tag}"
    _seed_mini_graph(subject_id)

    # 1) 构造两道真实题目并记录学生作答：前置「正应力」答错、「莫尔库仑准则」答错且归档错因为「概念混淆」
    q_pre = quiz_service.persist_questions(
        subject_id,
        "正应力",
        [{
            "question": "截面法求正应力的基本假设是什么？",
            "type": "single_choice",
            "options": ["A. 连续均匀", "B. 各向异性", "C. 塑性流动", "D. 大变形"],
            "answer": "A",
            "explanation": "连续均匀假设。",
        }],
        source="quiz",
    )[0]
    q_main = quiz_service.persist_questions(
        subject_id,
        "莫尔库仑准则",
        [{
            "question": "莫尔库仑准则表征什么破坏类型？",
            "type": "single_choice",
            "options": ["A. 剪切破坏", "B. 拉伸断裂", "C. 蠕变松弛", "D. 屈曲失稳"],
            "answer": "A",
            "explanation": "表征岩石剪切破坏。",
        }],
        source="quiz",
    )[0]

    att_pre = quiz_service.submit_attempt(user_id, q_pre["id"], "B", "tok-pre-1", subject_id)
    assert att_pre["is_correct"] is False

    att_main = quiz_service.submit_attempt(user_id, q_main["id"], "B", "tok-main-1", subject_id)
    assert att_main["is_correct"] is False
    quiz_service.report_error_cause(att_main["attempt_id"], user_id, "concept_confusion")

    # 2) 验证个人学情反馈摘要与知识图谱热力叠加均生成「先补前置 → 薄弱攻坚 → 图谱进阶」拓扑链
    fb = student_feedback.get_student_feedback_summary(user_id, subject_id, days=30)
    chain = fb["learning_chain"]
    assert len(chain) >= 2
    assert chain[0]["phase"] == "prereq"
    assert chain[0]["concept"] == "正应力"
    assert any(s["phase"] == "weak_core" and s["concept"] == "莫尔库仑准则" for s in chain)
    assert any(s["target_error_cause"] == "概念混淆" for s in chain)

    overlay = graph_bridge.build_student_graph_overlay(user_id, subject_id)
    assert overlay["exists"] is True
    assert len(overlay["recommended_chain"]) >= 2
    n2_state = next(n["learning_state"] for n in overlay["graph"]["nodes"] if n["label"] == "莫尔库仑准则")
    assert n2_state["unlocks_count"] == 1
    assert n2_state["prerequisite_diagnosis"]["root_cause_type"] == "prerequisite_gap"

    # 3) 验证出题链路自动注入个人学情档案（薄弱前置 + 错因倾向 + 历史错题变式）并返回 profile_adaptation
    captured_quiz_prompts = []

    monkeypatch.setattr(note_service, "require_kb_ready", lambda _sid: None)
    monkeypatch.setattr(
        note_service,
        "retrieve_and_build_context",
        lambda *_a, **_kw: {
            "context": "莫尔库仑准则 τ = c + σ tanφ，由法向正应力 σ 与抗剪强度参数共同决定。",
            "sources": [{"file_name": "岩体力学.pdf", "page": 12}],
            "context_used": True,
        },
    )
    monkeypatch.setattr(
        kp_attribution,
        "verify_attribution",
        lambda items, _allowed, _fn: [it.get("knowledge_point") or "莫尔库仑准则" for it in items],
    )

    def _fake_quiz_llm(prompt, **_kw):
        captured_quiz_prompts.append(prompt)
        return json.dumps({
            "quiz": [{
                "question": "当法向正应力增大时，莫尔库仑包络线对应的抗剪强度如何变化？",
                "type": "single_choice",
                "options": ["A. 增大", "B. 减小", "C. 不变", "D. 降为零"],
                "answer": "A",
                "explanation": "正应力增大使摩擦阻力增大。",
                "knowledge_point": "莫尔库仑准则",
            }]
        }, ensure_ascii=False)

    monkeypatch.setattr(note_service, "call_llm", _fake_quiz_llm)

    quiz_res = note_service.generate_quiz(subject_id, "莫尔库仑准则", count=1, user_id=user_id)
    assert quiz_res["profile_adaptation"]["applied"] is True
    assert quiz_res["profile_adaptation"]["difficulty_tier"] == "foundation"
    assert "正应力" in quiz_res["profile_adaptation"]["weak_prerequisites"]
    assert "概念混淆" in quiz_res["profile_adaptation"]["targeted_error_causes"]
    assert "正应力" in captured_quiz_prompts[-1]
    assert "概念混淆" in captured_quiz_prompts[-1]

    # 未传 user_id 时保持纯通用命题（不虚构个人档案）
    anon_res = note_service.generate_quiz(subject_id, "莫尔库仑准则", count=1, user_id=None)
    assert anon_res["profile_adaptation"]["applied"] is False

    # 4) 验证 AI 学习规划自动融合图谱攻克链与错因画像，并持久化可执行任务
    captured_plan_prompts = []
    monkeypatch.setattr(learning_service, "require_kb_ready", lambda _sid: None)
    monkeypatch.setattr(
        learning_service,
        "retrieve_and_build_context",
        lambda *_a, **_kw: {"context": "正应力、莫尔库仑准则与抗剪强度参数", "context_used": True},
    )

    def _fake_plan_llm(prompt, **_kw):
        captured_plan_prompts.append(prompt)
        return json.dumps({
            "title": "莫尔库仑先修补基与辨析计划",
            "goal": "两天打通莫尔库仑准则",
            "days": [
                {
                    "day": 1,
                    "tasks": [{
                        "knowledge_point": "正应力",
                        "task_type": "READ",
                        "title": "补齐先修：正应力定义与符号约定",
                        "description": "理清正应力与剪应力定义边界，防止概念混淆",
                        "estimated_minutes": 20,
                    }],
                },
                {
                    "day": 2,
                    "tasks": [{
                        "knowledge_point": "莫尔库仑准则",
                        "task_type": "PRACTICE",
                        "title": "莫尔库仑准则靶向变式检测",
                        "description": "完成 3 道易混概念辨析题",
                        "estimated_minutes": 25,
                    }],
                },
            ],
        }, ensure_ascii=False)

    monkeypatch.setattr(learning_service, "call_llm", _fake_plan_llm)
    saved_plan = learning_service.generate_plan(subject_id, "两天掌握莫尔库仑准则", user_id=user_id)
    assert saved_plan["profile_adaptation"]["applied"] is True
    assert len(saved_plan["tasks"]) == 2
    assert "推荐拓扑攻克顺序" in captured_plan_prompts[-1]
    assert "正应力" in captured_plan_prompts[-1]
    assert "概念混淆" in captured_plan_prompts[-1]
