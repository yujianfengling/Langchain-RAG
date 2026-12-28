"""
学生端统一学情反馈服务

把分散在 mastery_service / knowledge_tracing / fsrs_scheduler / quiz_service /
teacher_grading / graph_bridge 的真实记录整合成面向学生的可行动反馈：
1. 统一掌握视图（当前掌握 + 巩固状态 + BKT 参考概率 + FSRS 保持率 + 前置溯因）
2. FSRS 遗忘预警（即将遗忘 / 已到期的知识点）
3. 错因画像（聚合 ERROR_CAUSES，给出针对性改进策略）
4. 进步对比（近 7 天 vs 前 7 天、复测转绿知识点、每日趋势）
5. 教师批改/改判回流（把 teacher_reason 和改判结果显式反馈给学生）

原则：所有指标由真实记录计算，证据不足时如实标注，绝不虚构分数。
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional

from services import (
    fsrs_scheduler,
    graph_bridge,
    knowledge_tracing,
    learning_data,
    mastery_service,
    quiz_service,
)
from utils.logger import logger

ERROR_CAUSE_ADVICE: Dict[str, str] = {
    "concept_confusion": "容易混淆相近概念，建议回到知识图谱对比前置与易混概念的定义边界。",
    "misread": "审题阶段容易漏条件或看反问法，建议作答前先划出已知量与限定词。",
    "formula_recall": "公式记忆或适用条件不够稳固，建议结合推导过程和单位量纲做间隔复测。",
    "calculation": "推导思路基本正确但代入计算易错，建议关键中间量分步书写并做量级验算。",
    "step_omission": "容易漏写关键推导或边界讨论步骤，建议对照标准解析补齐检查清单。",
    "expression": "理解要点但专业表述不够规范，建议用教材标准术语重述核心结论。",
}


def _safe_days(days: int) -> int:
    try:
        return max(1, min(int(days or 30), 365))
    except (TypeError, ValueError):
        return 30


def _latest_mastery_tuple(point: Dict[str, Any]):
    latest = point.get("latest_view") or {}
    lvl = latest.get("latest_mastery_level")
    if lvl is not None:
        return (
            float(lvl),
            int(latest.get("latest_evidence_count") or 0),
            int(latest.get("latest_independent_correct") or 0),
            int(latest.get("latest_independent_wrong") or 0),
        )
    raw = point.get("mastery_level")
    return (
        float(raw) if raw is not None else None,
        int(point.get("evidence_count") or 0),
        int(point.get("independent_correct_count") or 0),
        int(point.get("independent_wrong_count") or 0),
    )


def get_student_feedback_summary(
    user_id: str,
    subject_id: str,
    days: int = 30,
) -> Dict[str, Any]:
    """生成学生本学科的统一学情反馈摘要。

    阶段一（档案 × 图谱联动）：
    - 知识点列表纳入全部学科知识点（没有 mastery 行的也作为未评估点，只读不写库）；
    - 长期掌握统一用 mastery_service 的有效 latest 口径 + 同一 display_status 判定；
    - 每个点附带严格映射（graph_node_id/map_node_id/候选）、最多 3 条 recent_evidence、
      确定性 recommended_action；learning_chain / next_action 同步补齐三类 ID。
    """
    from services import learning_evidence

    days = _safe_days(days)
    today = date.today()
    start_str = (today - timedelta(days=days - 1)).isoformat()
    recent7_start = (today - timedelta(days=6)).isoformat()
    prev7_start = (today - timedelta(days=13)).isoformat()
    prev7_end = (today - timedelta(days=7)).isoformat()

    # 1) 读取真实作答记录（含错因、教师改判，以及题目公开元数据；仅白名单字段进入响应）
    conn = learning_data._get_db()
    try:
        learning_data.ensure_columns(conn, "quiz_attempts")
        learning_data.ensure_columns(conn, "quiz_questions")
        rows = conn.execute(
            """SELECT a.*, a.rowid AS _rowid,
                      q.stem AS stem, q.question_type AS question_type,
                      q.full_score AS question_full_score,
                      q.scoring_points_json AS question_scoring_points_json,
                      q.reference_steps_json AS question_reference_steps_json,
                      q.reference_answer AS question_reference_answer,
                      q.correct_option_id AS question_correct_option_id,
                      q.options_json AS question_options_json,
                      q.textbook_source_json AS question_textbook_source_json
               FROM quiz_attempts a
               LEFT JOIN quiz_questions q ON q.id = a.question_id
               WHERE a.user_id=? AND a.subject_id=?
               ORDER BY a.created_at ASC, a.rowid ASC""",
            (user_id, subject_id),
        ).fetchall()
    finally:
        conn.close()

    attempts = [dict(r) for r in rows]
    in_range = [a for a in attempts if str(a.get("created_at") or "")[:10] >= start_str]
    graded_in_range = [a for a in in_range if a.get("is_correct") is not None]

    # 2) 错因聚合（来自学生自报的 ERROR_CAUSES；仅统计当前仍判错的作答）
    cause_counts: Dict[str, int] = {}
    for a in in_range:
        raw_correct = a.get("is_correct")
        if raw_correct is None or raw_correct == "" or mastery_service._truthy_correct(raw_correct):
            continue
        code = str(a.get("error_code") or "").strip()
        label = learning_evidence.master_error_label(code)
        if code and label:
            cause_counts[code] = cause_counts.get(code, 0) + 1
    total_tagged = sum(cause_counts.values())
    error_causes = [
        {
            "code": code,
            "label": learning_evidence.master_error_label(code) or code,
            "count": count,
            "ratio": round(count / total_tagged, 3) if total_tagged else 0.0,
            "advice": ERROR_CAUSE_ADVICE.get(code, ""),
        }
        for code, count in sorted(cause_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]

    # 3) 教师改判与评语回流（取最近 20 条有教师判定的记录）
    teacher_feedback: List[Dict[str, Any]] = []
    for a in reversed(attempts):
        if a.get("teacher_is_correct") is None:
            continue
        teacher_feedback.append({
            "attempt_id": a["id"],
            "question_id": a["question_id"],
            "stem": a.get("stem") or "",
            "knowledge_point": a.get("knowledge_point_name") or "未标注知识点",
            "user_answer": a.get("user_answer"),
            "user_answer_text": a.get("user_answer_text"),
            "original_is_correct": (
                None if a.get("orig_is_correct") is None else bool(a["orig_is_correct"])
            ),
            "teacher_is_correct": bool(a["teacher_is_correct"]),
            "teacher_reason": a.get("teacher_reason") or "",
            "teacher_graded_at": a.get("teacher_graded_at") or a.get("created_at"),
        })
        if len(teacher_feedback) >= 20:
            break

    # 4) 进度对比（近 7 天 vs 前 7 天 + 复测转绿 + 每日趋势）
    def _window_stats(items: List[Dict[str, Any]]) -> Dict[str, Any]:
        g = [x for x in items if x.get("is_correct") is not None]
        c = sum(1 for x in g if bool(x["is_correct"]))
        w = len(g) - c
        return {
            "attempts": len(g),
            "correct": c,
            "wrong": w,
            "accuracy": round(c / len(g), 3) if g else None,
        }

    recent7 = _window_stats([a for a in attempts if str(a.get("created_at") or "")[:10] >= recent7_start])
    prev7 = _window_stats([
        a for a in attempts
        if prev7_start <= str(a.get("created_at") or "")[:10] <= prev7_end
    ])
    acc_delta = (
        round(recent7["accuracy"] - prev7["accuracy"], 3)
        if recent7["accuracy"] is not None and prev7["accuracy"] is not None
        else None
    )

    # 统计"曾经答错、最新一次已答对"的题目数与知识点（形成性正反馈）
    # 口径与掌握度/错题本一致：排除 after_reveal、未采信自评答对与待判分作答。
    by_q: Dict[str, List[Dict[str, Any]]] = {}
    for a in attempts:
        if not learning_evidence.attempt_counts_in_mastery(a):
            continue
        by_q.setdefault(a["question_id"], []).append(a)
    recovered_questions = 0
    recovered_kps_set = set()
    for hist in by_q.values():
        had_wrong = any(not mastery_service._truthy_correct(x["is_correct"]) for x in hist[:-1])
        latest_ok = mastery_service._truthy_correct(hist[-1]["is_correct"])
        if had_wrong and latest_ok:
            recovered_questions += 1
            kp_n = (hist[-1].get("knowledge_point_name") or "").strip()
            if kp_n and kp_n != "待确认":
                recovered_kps_set.add(kp_n)

    # 按天趋势（仅含区间内有作答的日期）
    by_day: Dict[str, Dict[str, int]] = {}
    for a in graded_in_range:
        day = str(a.get("created_at") or "")[:10]
        if not day:
            continue
        slot = by_day.setdefault(day, {"attempts": 0, "correct": 0, "wrong": 0})
        slot["attempts"] += 1
        if bool(a["is_correct"]):
            slot["correct"] += 1
        else:
            slot["wrong"] += 1
    daily_trend = [
        {
            "date": day,
            "attempts": v["attempts"],
            "correct": v["correct"],
            "wrong": v["wrong"],
            "accuracy": round(v["correct"] / v["attempts"], 3) if v["attempts"] else None,
        }
        for day, v in sorted(by_day.items())
    ]

    # 5) 全历史长期掌握 + BKT + FSRS + 图谱/学习路线（只读；不因查询新建知识点/掌握行）
    # P1-5：只读一次 list_mastery（latest 视图由 mastery_service 批量计算），
    # 同一份 items 直接复用给 summarize_mastery，不再重复读库/重算。
    mastery_points = mastery_service.list_mastery(user_id, subject_id) or []
    mastery_summary = mastery_service.summarize_mastery(
        user_id, subject_id, items=mastery_points) or {}
    bkt_data = knowledge_tracing.estimate_user(subject_id, user_id) or {}
    bkt_by_norm = {
        graph_bridge.normalize_concept(p["knowledge_point"]): p
        for p in (bkt_data.get("points") or [])
        if p.get("knowledge_point")
    }
    fsrs_cards = fsrs_scheduler.list_cards(user_id, subject_id) or []
    fsrs_by_kp_id = {c["knowledge_point_id"]: c for c in fsrs_cards if c.get("knowledge_point_id")}
    kp_rows = learning_data.list_knowledge_points(subject_id) or []
    try:
        wrongs = quiz_service.list_wrong_questions(user_id, subject_id) or []
    except Exception as e:
        logger.debug(f"读取错题本失败，mistake_count 置 0: {e}")
        wrongs = []

    graph = graph_bridge.load_subject_graph(subject_id)
    lmap = None
    try:
        from services import knowledge_map
        lmap = knowledge_map.get_map(subject_id)
    except Exception as e:
        logger.debug(f"读取学习路线失败 subject={subject_id}: {e}")

    kp_name_by_id: Dict[str, str] = {}
    kp_by_norm: Dict[str, Dict[str, Any]] = {}
    for row in kp_rows:
        nm = str(row.get("name") or "").strip()
        if row.get("id"):
            kp_name_by_id[row["id"]] = nm
        nn = learning_data.normalize_kp_name(nm)
        if nn:
            kp_by_norm[nn] = row
    for p in mastery_points:
        if p.get("knowledge_point_id") and p.get("knowledge_point"):
            kp_name_by_id.setdefault(p["knowledge_point_id"], str(p["knowledge_point"]).strip())
    # P1-5：一次预取 KP 别名/图/学习路线，后续每个点的严格映射复用同一 context（不再逐点读库）。
    mapping_ctx = graph_bridge.build_mapping_context(
        subject_id, graph=graph, learning_map=lmap, kp_rows=kp_rows)

    # 5.1) 纳入全部学科知识点：先 mastery 行（可能有历史孤立点），再补无 mastery 行的学科 KP
    specs: List[Dict[str, Any]] = []
    seen_ids = set()
    seen_names = set()
    for p in mastery_points:
        kp_name = str(p.get("knowledge_point") or "").strip()
        if not kp_name or kp_name == "待确认":
            continue
        kp_id = p.get("knowledge_point_id") or None
        if not kp_id:
            row = kp_by_norm.get(learning_data.normalize_kp_name(kp_name))
            kp_id = row.get("id") if row else None
        name_key = learning_data.normalize_kp_name(kp_name)
        if (kp_id and kp_id in seen_ids) or name_key in seen_names:
            continue
        specs.append({"kp_id": kp_id, "kp_name": kp_name, "point": p})
        if kp_id:
            seen_ids.add(kp_id)
        seen_names.add(name_key)
    for row in kp_rows:
        kp_id = row.get("id")
        kp_name = str(row.get("name") or "").strip()
        if not kp_name or kp_name == "待确认":
            continue
        name_key = learning_data.normalize_kp_name(kp_name)
        if (kp_id and kp_id in seen_ids) or name_key in seen_names:
            continue
        # 兼容「有作答、无 mastery 行」的历史/补偿前数据：先占位，稍后统一批量补算
        # 最新证据视图（只读、不写库）；没有任何有效判分则保持 None（未评估）。
        specs.append({"kp_id": kp_id, "kp_name": kp_name, "point": None})
        if kp_id:
            seen_ids.add(kp_id)
        seen_names.add(name_key)

    # 5.1b) 无 mastery 行但有作答的历史点：按请求一次批量算 latest（不再逐点查库）
    missing_specs = [s for s in specs if s.get("point") is None and s.get("kp_id")]
    if missing_specs:
        try:
            views = mastery_service.compute_latest_evidence_mastery_batch(
                user_id, subject_id,
                [{"kp_id": s["kp_id"], "kp_name": s["kp_name"]} for s in missing_specs],
            )
            for s, lv in zip(missing_specs, views):
                if (lv.get("latest_mastery_level") is not None
                        or int(lv.get("latest_excluded_count") or 0) > 0
                        or int(lv.get("source_attempt_count") or 0) > 0):
                    s["point"] = {"knowledge_point": s["kp_name"],
                                  "knowledge_point_id": s["kp_id"], "latest_view": lv}
        except Exception as e:
            logger.debug(f"批量补算最新证据视图失败，未评估点保持未评估: {e}")

    # 5.2) 为每个点计算有效指标、统一状态、严格映射、错题数
    records: List[Dict[str, Any]] = []
    metrics_by_label: Dict[str, Dict[str, Any]] = {}
    for spec in specs:
        kp_name = spec["kp_name"]
        kp_id = spec["kp_id"]
        point = spec["point"] or {}
        eff = mastery_service.effective_learning_metrics(point)
        mapping = graph_bridge.resolve_knowledge_point_mapping(
            subject_id, kp_id, label=kp_name, graph=graph, learning_map=lmap,
            context=mapping_ctx,
        )
        kp_id = kp_id or mapping.get("knowledge_point_id")
        bkt = bkt_by_norm.get(graph_bridge.normalize_concept(kp_name))
        card = fsrs_by_kp_id.get(kp_id or "") if kp_id else None
        ret = card.get("retrievability") if card else None
        due = card.get("due") if card else None
        is_forgetting = bool(
            eff["evidence_count"] > 0 and eff["mastery_level"] is not None
            and mastery_service.is_review_due(ret, due, eff["mastery_level"], today=today)
        )
        classified = mastery_service.classify_learning_state(eff, is_forgetting=is_forgetting)
        mistake_count = learning_evidence.count_mistake_questions(wrongs, kp_id, kp_name)
        metrics_by_label[kp_name] = {
            **eff,
            "kp_id": kp_id,
            "knowledge_point_id": kp_id,
            "graph_node_id": mapping.get("graph_node_id"),
            "map_node_id": mapping.get("map_node_id"),
            "match_status": mapping.get("match_status"),
            "mapping": mapping,
            "bkt_p_known": bkt.get("p_known") if bkt else None,
            "bkt_confidence": bkt.get("confidence") if bkt else None,
        }
        records.append({
            "kp_id": kp_id, "kp_name": kp_name, "point": point,
            "eff": eff, "bkt": bkt, "card": card, "ret": ret, "due": due,
            "is_forgetting": is_forgetting, "classified": classified,
            "mapping": mapping, "mistake_count": mistake_count,
        })

    # 5.3) 前置诊断（仅可靠先修关系；只对薄弱/遗忘点做）
    root_causes: List[Dict[str, Any]] = []
    for rec in records:
        diag = None
        if rec["classified"]["display_status"] in ("weak", "forgetting"):
            try:
                got = graph_bridge.diagnose_prerequisites(
                    rec["kp_name"], metrics_by_label,
                    subject_id=subject_id, graph=graph, learning_map=lmap, mode="student",
                    mapping_context=mapping_ctx,
                )
                diag = got if got.get("has_graph_links") else None
            except Exception as e:
                logger.debug(f"学生反馈前置溯因跳过 kp={rec['kp_name']}: {e}")
        rec["prereq_diag"] = diag
        if diag and diag.get("root_cause_type") == "prerequisite_gap":
            root_causes.append({
                "knowledge_point": rec["kp_name"],
                "knowledge_point_id": rec["kp_id"],
                "mastery_level": (round(rec["eff"]["mastery_level"], 4)
                                  if rec["eff"]["mastery_level"] is not None else None),
                "wrong_count": rec["eff"]["wrong_count"],
                "weak_prerequisites": diag["weak_prerequisites"],
                "summary": diag["summary"],
            })

    # 5.4) 最近作答证据（最多 3 条，白名单字段，不泄漏答案）+ 推荐动作 + 档案点
    latest_effective_ids = learning_evidence.compute_latest_effective_ids(attempts)

    def _attempt_matches(attempt: Dict[str, Any], rec: Dict[str, Any]) -> bool:
        aid = str(attempt.get("knowledge_point_id") or "").strip()
        if aid:
            return bool(rec["kp_id"]) and aid == rec["kp_id"]
        return str(attempt.get("knowledge_point_name") or "").strip() == rec["kp_name"]

    unified_points: List[Dict[str, Any]] = []
    for rec in records:
        eff = rec["eff"]
        cls = rec["classified"]
        mapping = rec["mapping"]
        display_status = cls["display_status"]
        stage = mastery_service.DISPLAY_STATUS_TO_STAGE[display_status]
        matched_attempts = [a for a in reversed(attempts) if _attempt_matches(a, rec)][:3]
        recent_evidence = [
            learning_evidence.serialize_evidence_attempt(
                a, include_answers=False,
                latest_effective=a.get("id") in latest_effective_ids,
            )
            for a in matched_attempts
        ]
        action = learning_evidence.build_recommended_action(
            display_status=display_status,
            metrics=eff,
            mapping=mapping,
            kp_id=rec["kp_id"],
            kp_name=rec["kp_name"],
            prerequisite_diagnosis=rec["prereq_diag"],
            has_unassessed_children=False,
            unassessed_children_count=0,
            subject_id=subject_id,
            graph=graph,
            learning_map=lmap,
        )
        bkt = rec["bkt"]
        card = rec["card"]
        unified_points.append({
            "knowledge_point_id": rec["kp_id"],
            "knowledge_point": rec["kp_name"],
            "stage": stage,
            "stage_label": cls["display_status_label"],
            "display_status": display_status,
            "display_status_label": cls["display_status_label"],
            "status_reason": cls["status_reason"],
            "long_term_confirmed": cls["long_term_confirmed"],
            "evidence_scope": "all_history",
            "mastery_level": (round(eff["mastery_level"], 4)
                              if eff["mastery_level"] is not None else None),
            "evidence_count": eff["evidence_count"],
            "correct_count": eff["correct_count"],
            "wrong_count": eff["wrong_count"],
            "review_count": int(eff["review_correct_count"] or 0) + int(eff["review_wrong_count"] or 0),
            "review_correct_count": eff["review_correct_count"],
            "review_wrong_count": eff["review_wrong_count"],
            "excluded_count": int(eff.get("excluded_count") or 0),
            "mistake_count": rec["mistake_count"],
            "consolidated": bool(eff["consolidated"]),
            "spaced_review": bool(eff["spaced_review"]),
            "first_correct_at": eff["first_correct_at"],
            "last_correct_at": eff["last_correct_at"],
            "last_evidence_at": eff["last_evidence_at"],
            "bkt_p_known": bkt.get("p_known") if bkt else None,
            "bkt_confidence": bkt.get("confidence") if bkt else None,
            "retrievability": rec["ret"],
            "due_date": rec["due"],
            "lapses": int(card.get("lapses") or 0) if card else 0,
            "prerequisite_diagnosis": rec["prereq_diag"],
            "graph_node_id": mapping.get("graph_node_id"),
            "graph_node_label": mapping.get("graph_node_label"),
            "match_status": mapping.get("match_status"),
            "graph_match_candidates": mapping.get("graph_match_candidates") or [],
            "map_node_id": mapping.get("map_node_id"),
            "map_match_status": mapping.get("map_match_status"),
            "map_match_candidates": mapping.get("map_match_candidates") or [],
            "recent_evidence": recent_evidence,
            "recommended_action": action,
        })

    stage_order = {"weak": 0, "forgetting": 1, "developing": 2, "consolidated": 3, "pending": 4}
    unified_points.sort(
        key=lambda x: (
            stage_order.get(x["stage"], 9),
            x["mastery_level"] if x["mastery_level"] is not None else 2.0,
            -x["wrong_count"],
        )
    )

    # 5.5) 展示汇总（全学科知识点；没有 mastery 行的也算未评估点）
    distribution = {k: 0 for k in ("mastered", "developing", "weak", "forgetting", "unassessed")}
    for p in unified_points:
        ds = p.get("display_status")
        if ds in distribution:
            distribution[ds] += 1
    total_points = len(unified_points)
    unassessed_points = distribution["unassessed"]
    display_summary = {
        "total_points": total_points,
        "evaluated_points": total_points - unassessed_points,
        "unassessed_points": unassessed_points,
        "distribution": distribution,
    }

    # 6) FSRS 遗忘预警列表（即使某知识点还没进 mastery 列表也能从 learning_loop 补齐名字）
    forgetting_alerts: List[Dict[str, Any]] = []
    missing_ids = [
        c["knowledge_point_id"] for c in fsrs_cards
        if c.get("knowledge_point_id") and c["knowledge_point_id"] not in kp_name_by_id
    ]
    if missing_ids:
        conn2 = learning_data._get_db()
        try:
            marks = ",".join("?" for _ in missing_ids)
            for row in conn2.execute(
                f"SELECT id, name FROM knowledge_points WHERE id IN ({marks})",
                missing_ids,
            ).fetchall():
                kp_name_by_id[row["id"]] = row["name"]
        except Exception:
            pass
        finally:
            conn2.close()

    today_str = today.isoformat()
    for card in fsrs_cards:
        ret = card.get("retrievability")
        due = card.get("due")
        if not mastery_service.is_review_due(ret, due, None, today=today):
            continue
        kpid = card.get("knowledge_point_id")
        kp_name_missing = kp_name_by_id.get(kpid) or kpid
        alert_map = graph_bridge.resolve_knowledge_point_mapping(
            subject_id, kpid, label=kp_name_missing, graph=graph, learning_map=lmap,
            context=mapping_ctx,
        )
        forgetting_alerts.append({
            "knowledge_point_id": kpid,
            "knowledge_point": kp_name_missing,
            "retrievability": ret,
            "due_date": due,
            "overdue": bool(due and str(due)[:10] < today_str),
            "lapses": int(card.get("lapses") or 0),
            "reps": int(card.get("reps") or 0),
            "stability": card.get("stability"),
            "graph_node_id": alert_map.get("graph_node_id"),
            "map_node_id": alert_map.get("map_node_id"),
            "match_status": alert_map.get("match_status"),
        })
    forgetting_alerts.sort(
        key=lambda x: (
            not x["overdue"],
            x["retrievability"] if x["retrievability"] is not None else 1.0,
            x["due_date"] or "9999-99-99",
        )
    )

    # 7) 确定性一句话诊断与下一步建议（严格基于真实记录）
    def _short_kp(name: str, limit: int = 16) -> str:
        s = str(name or "").strip()
        # 去掉历史工具拼出的"（重点讲：...）"后缀，避免按钮和摘要过长
        if "（重点讲：" in s:
            s = s.split("（重点讲：", 1)[0].strip()
        return s if len(s) <= limit else s[:limit - 1] + "…"

    # root_causes 原按 knowledge_mastery.updated_at 的记录顺序生成，同一批作答在不同运行
    # 可能因写入秒级时间相同/跨秒而换序，导致 next_action 在「先补前置：去括号」与
    # 「先补前置：整式化简」之间漂移。这里按掌握度最低、错得更多、名称稳定的顺序显式排序，
    # 保证「最该先处理」的溯源结果确定（与图谱 overlay 的排序口径一致）。
    root_causes.sort(
        key=lambda r: (
            r["mastery_level"] if r.get("mastery_level") is not None else 2.0,
            -int(r.get("wrong_count") or 0),
            str(r.get("knowledge_point") or ""),
        )
    )
    weak_list = [p for p in unified_points if p["stage"] == "weak"]
    next_action: Optional[Dict[str, Any]] = None
    if root_causes:
        top_rc = root_causes[0]
        first_pre = (top_rc.get("weak_prerequisites") or [{}])[0]
        target = first_pre.get("concept") or top_rc["knowledge_point"]
        headline = top_rc["summary"]
        target_map = graph_bridge.resolve_knowledge_point_mapping(
            subject_id,
            first_pre.get("knowledge_point_id") or first_pre.get("kp_id"),
            label=target, graph=graph, learning_map=lmap,
            context=mapping_ctx,
        )
        next_action = {
            "kind": "prereq",
            "label": f"先补前置：{_short_kp(target, 12)}",
            "concept": target,
            "reason": f"「{_short_kp(top_rc['knowledge_point'], 24)}」存在前置概念薄弱，先补齐基础效率最高。",
            "knowledge_point_id": (first_pre.get("knowledge_point_id")
                                   or first_pre.get("kp_id")
                                   or target_map.get("knowledge_point_id")),
            "graph_node_id": first_pre.get("graph_node_id") or target_map.get("graph_node_id"),
            "map_node_id": first_pre.get("map_node_id") or target_map.get("map_node_id"),
            "match_status": first_pre.get("match_status") or target_map.get("match_status"),
        }
    elif weak_list:
        top_w = weak_list[0]
        pct = round((top_w["mastery_level"] or 0) * 100)
        headline = f"当前最需要巩固的是「{_short_kp(top_w['knowledge_point'], 26)}」（掌握估计 {pct}%，独立错 {top_w['wrong_count']} 次）。"
        next_action = {
            "kind": "practice",
            "label": f"巩固练习：{_short_kp(top_w['knowledge_point'], 12)}",
            "concept": top_w["knowledge_point"],
            "reason": "优先处理当前掌握度最低的薄弱知识点。",
            "knowledge_point_id": top_w.get("knowledge_point_id"),
            "graph_node_id": top_w.get("graph_node_id"),
            "map_node_id": top_w.get("map_node_id"),
            "match_status": top_w.get("match_status"),
        }
    elif forgetting_alerts:
        top_f = forgetting_alerts[0]
        ret_text = f"（保持率约 {round(top_f['retrievability'] * 100)}%）" if top_f.get("retrievability") is not None else ""
        headline = f"有 {len(forgetting_alerts)} 个知识点进入遗忘预警，建议优先复测「{_short_kp(top_f['knowledge_point'], 24)}」{ret_text}。"
        next_action = {
            "kind": "review",
            "label": f"立即复测：{_short_kp(top_f['knowledge_point'], 12)}",
            "concept": top_f["knowledge_point"],
            "reason": "按 FSRS 记忆曲线及时复测可延长记忆稳定性。",
            "knowledge_point_id": top_f.get("knowledge_point_id"),
            "graph_node_id": top_f.get("graph_node_id"),
            "map_node_id": top_f.get("map_node_id"),
            "match_status": top_f.get("match_status"),
        }
    elif graded_in_range:
        acc_pct = round((sum(1 for a in graded_in_range if a["is_correct"]) / len(graded_in_range)) * 100)
        headline = f"近 {days} 天已完成 {len(graded_in_range)} 次有效作答，正确率 {acc_pct}%，继续保持间隔复测巩固。"
    else:
        headline = "本学科暂无足够作答证据，去「开始学习」完成几道检测题后即可生成完整学情诊断。"

    # 主 CTA（next_action）语义保持：prereq=先补前置 / practice / review；
    # 额外标记该 CTA 所服务/聚焦的「当前最优先知识点」，便于前端定位图谱节点；
    # priority_target 则是按 stage 排序后的第一个完整档案点（甲 = 整式化简 优先巩固），
    # 与 next_action 的「先补前置：去括号」互不冲突，前者用于主卡，后者用于 CTA。
    point_by_name = {p["knowledge_point"]: p for p in unified_points}
    if next_action:
        focus_name = (root_causes[0]["knowledge_point"] if next_action.get("kind") == "prereq" and root_causes
                      else next_action.get("concept"))
        focus_pt = point_by_name.get(focus_name or "")
        if focus_pt:
            next_action["focus_knowledge_point_id"] = focus_pt.get("knowledge_point_id")
            next_action["focus_graph_node_id"] = focus_pt.get("graph_node_id")
            next_action["focus_map_node_id"] = focus_pt.get("map_node_id")

    learning_chain = graph_bridge.build_personalized_learning_chain(
        user_id, subject_id, graph=graph, learning_map=lmap, max_steps=4,
        mastery_points=mastery_points, mapping_context=mapping_ctx,
    )

    practice_pretest_feedback: List[Dict[str, Any]] = []
    try:
        from services import teaching_data as td
        practice_pretest_feedback = td.list_student_live_pretest_feedback(
            user_id, subject_id=subject_id, limit=10,
        )
    except Exception as e:
        logger.warning(f"读取学生现场补测建议失败（不影响主学情） user={user_id} subject={subject_id}: {e}")

    return {
        "subject_id": subject_id,
        "days": days,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "headline": headline,
        "priority_target": unified_points[0] if unified_points else None,
        "next_action": next_action,
        "learning_chain": learning_chain,
        "summary": mastery_summary,
        "knowledge_points": unified_points,
        "display_summary": display_summary,
        "statistics_scope": learning_evidence.build_statistics_scope(days),
        "root_causes": root_causes[:6],
        "forgetting_alerts": forgetting_alerts[:8],
        "error_causes": error_causes,
        "error_cause_total": total_tagged,
        "progress": {
            "recent_7d": recent7,
            "previous_7d": prev7,
            "accuracy_delta": acc_delta,
            "recovered_questions": recovered_questions,
            "recovered_kps": sorted(recovered_kps_set),
            "daily_trend": daily_trend,
        },
        "teacher_feedback": teacher_feedback,
        "practice_pretest_feedback": practice_pretest_feedback,
        "has_knowledge_graph": graph is not None,
    }


_QUIZ_CAUSE_DIRECTIVES: Dict[str, str] = {
    "concept_confusion": "学生近期存在「概念混淆」倾向：单选题干扰项请专门放入易混淆的相邻概念或反例，解析里明确对比两者的定义边界。",
    "misread": "学生近期存在「审题偏差」倾向：题干中设置清晰的适用范围或限定词（如“线弹性阶段”“唯一”“不成立”），培养圈画条件习惯。",
    "formula_recall": "学生近期存在「公式记错」倾向：优先考查公式各物理量含义、正负号约定、量纲或适用前提，不考死记偏僻常数。",
    "calculation": "学生近期存在「计算失误」倾向：数值设计简洁好算，聚焦关键代入步骤与数量级判断，避免繁琐小数干扰核心考点。",
    "step_omission": "学生近期存在「步骤遗漏」倾向：简答或判断题重点检验推导前提、边界条件讨论是否完整。",
    "expression": "学生近期存在「表达不规范」倾向：解析示范标准教材术语表述，点出口语化漏分点。",
}


def build_profile_generation_directive(
    user_id: Optional[str],
    subject_id: Optional[str],
    topic: str = "",
    *,
    mode: str = "quiz",
) -> Dict[str, Any]:
    """
    将「个人学情档案 + 知识图谱拓扑关系」转化为出题（quiz）、精讲笔记（note）与学习规划（plan）的结构化指令。

    原则：
    - 隐私与零污染：未登录 / legacy 共享账号 / 无真实学情信号时返回空串，绝不虚构学生水平；
    - 零额外 LLM 调用：纯 SQLite + 内存图谱毫秒级拼装，严格限制字符预算。
    """
    empty = {"prompt_section": "", "adaptation": {"applied": False}}
    if not user_id or not subject_id:
        return empty
    try:
        from services.auth_service import LEGACY_USERNAME
        if user_id in (LEGACY_USERNAME, "default_user"):
            return empty
    except Exception:
        if user_id == "default_user":
            return empty

    # 规划模式：汇总整门学科的图谱攻克链 + 薄弱点 + FSRS 遗忘预警 + 已巩固跳过项 + 错因画像
    if mode == "plan":
        try:
            fb = get_student_feedback_summary(user_id, subject_id, days=30)
        except Exception as e:
            logger.debug(f"生成计划读取学情摘要失败: {e}")
            return empty

        chain = fb.get("learning_chain") or []
        kps = fb.get("knowledge_points") or []
        weak_kps = [p["knowledge_point"] for p in kps if p.get("stage") == "weak"][:4]
        solid_kps = [p["knowledge_point"] for p in kps if p.get("stage") == "consolidated"][:4]
        forget_kps = [f["knowledge_point"] for f in (fb.get("forgetting_alerts") or [])[:3]]
        causes = fb.get("error_causes") or []
        top_causes = [c["label"] for c in causes[:2]]

        if not (chain or weak_kps or forget_kps or solid_kps or top_causes):
            return empty

        lines = ["\n## 个人学情与知识图谱拓扑指引（真实档案，排期必须遵循）"]
        if chain:
            seq_txt = " → ".join(
                f"第{s['step_no']}步[{s['phase_label']}]「{s['concept']}」" for s in chain
            )
            lines.append(f"- 推荐拓扑攻克顺序：{seq_txt}")
        if weak_kps:
            lines.append(f"- 当前薄弱知识点（需优先安排 READ+PRACTICE）：{'、'.join(weak_kps)}")
        if forget_kps:
            lines.append(f"- FSRS 遗忘预警（需在 Day 1~2 安排 REVIEW/QUIZ 复测）：{'、'.join(forget_kps)}")
        if solid_kps:
            lines.append(f"- 已跨天巩固知识点（跳过基础重复阅读，仅必要时做综合抽检）：{'、'.join(solid_kps)}")
        if top_causes:
            c0 = causes[0]
            lines.append(
                f"- 近期高频错因：{'、'.join(top_causes)}（建议在练习任务描述中提醒：{c0.get('advice') or '先审清条件再动笔'}）"
            )

        summary_parts = []
        if chain:
            summary_parts.append(f"按图谱先修链排入 {len(chain)} 个核心节点")
        if forget_kps:
            summary_parts.append(f"含 {len(forget_kps)} 项抗遗忘复测")
        if top_causes:
            summary_parts.append(f"针对「{top_causes[0]}」强化")

        return {
            "prompt_section": "\n".join(lines)[:1050] + "\n",
            "adaptation": {
                "applied": True,
                "difficulty_tier": "personalized_plan",
                "tier_label": "图谱×学情定制规划",
                "summary": "；".join(summary_parts) or "已结合个人掌握度与图谱先修顺序排期",
                "targeted_error_causes": top_causes,
                "weak_prerequisites": [
                    s["concept"] for s in chain if s.get("phase") == "prereq"
                ],
                "chain_steps": len(chain),
            },
        }

    # 出题（quiz）与精讲笔记（note）模式：聚焦当前 topic 的掌握度、图谱先修/相邻概念与错因
    clean_topic = str(topic or "").strip()
    if "（重点讲：" in clean_topic:
        clean_topic = clean_topic.split("（重点讲：", 1)[0].strip()
    topic_norm = graph_bridge.normalize_concept(clean_topic)

    try:
        points = mastery_service.list_mastery(user_id, subject_id) or []
        cards = fsrs_scheduler.list_cards(user_id, subject_id) or []
        wrongs = quiz_service.list_wrong_questions(user_id, subject_id) or []
    except Exception as e:
        logger.debug(f"读取单点学情画像失败: {e}")
        return empty

    cards_by_kpid = {c["knowledge_point_id"]: c for c in cards if c.get("knowledge_point_id")}
    metrics_by_label: Dict[str, Dict[str, Any]] = {}
    matched_point: Optional[Dict[str, Any]] = None
    best_overlap = 0.0

    for p in points:
        kp_name = str(p.get("knowledge_point") or "").strip()
        if not kp_name or kp_name == "待确认":
            continue
        eff = mastery_service.effective_learning_metrics(p)
        lvl = eff["mastery_level"]
        ev = eff["evidence_count"]
        wrong = eff["wrong_count"]
        metrics_by_label[kp_name] = {
            "mastery_level": lvl, "evidence_count": ev, "wrong_count": wrong,
        }
        kn = graph_bridge.normalize_concept(kp_name)
        if topic_norm and kn:
            if kn == topic_norm:
                matched_point = p
                best_overlap = 1.0
            elif (topic_norm in kn or kn in topic_norm) and best_overlap < 0.85:
                matched_point = p
                best_overlap = 0.85

    # 读取该生高频错因（优先当前知识点错因，不足时回退本学科整体错因）
    topic_causes: Dict[str, int] = {}
    subj_causes: Dict[str, int] = {}
    try:
        conn = learning_data._get_db()
        try:
            learning_data.ensure_columns(conn, "quiz_attempts")
            rows = conn.execute(
                """SELECT knowledge_point_name, error_code, is_correct FROM quiz_attempts
                   WHERE user_id=? AND subject_id=?
                     AND is_correct IS NOT NULL AND is_correct != ''
                     AND error_code IS NOT NULL AND error_code != ''
                   ORDER BY rowid DESC LIMIT 80""",
                (user_id, subject_id),
            ).fetchall()
            for r in rows:
                if mastery_service._truthy_correct(r["is_correct"]):
                    continue
                code = str(r["error_code"] or "").strip()
                if code not in quiz_service.ERROR_CAUSES:
                    continue
                subj_causes[code] = subj_causes.get(code, 0) + 1
                r_norm = graph_bridge.normalize_concept(r["knowledge_point_name"] or "")
                if topic_norm and r_norm and (topic_norm in r_norm or r_norm in topic_norm):
                    topic_causes[code] = topic_causes.get(code, 0) + 1
        finally:
            conn.close()
    except Exception:
        pass

    active_causes = topic_causes if topic_causes else subj_causes
    sorted_cause_codes = [
        k for k, _ in sorted(active_causes.items(), key=lambda kv: -kv[1])[:2]
    ]
    cause_labels = [quiz_service.ERROR_CAUSES[c] for c in sorted_cause_codes]

    # 当前主题下的历史错题题干（不含答案，用于针对性变式且防撞题）
    topic_wrongs: List[str] = []
    for w in wrongs:
        wn = graph_bridge.normalize_concept(w.get("knowledge_point") or "")
        if topic_norm and wn and (topic_norm in wn or wn in topic_norm):
            stem = str(w.get("stem") or "").strip()
            if stem:
                topic_wrongs.append(stem[:70])
        if len(topic_wrongs) >= 2:
            break

    # 知识图谱前置溯因 + 1 跳相邻概念（用于干扰项对比与知识串联）
    graph = graph_bridge.load_subject_graph(subject_id)
    weak_prereqs: List[str] = []
    graph_neighbors: List[str] = []
    if graph and clean_topic:
        try:
            exp = graph_bridge.expand_query_with_graph(
                clean_topic, subject_id, max_hops=1, max_neighbors=4, graph=graph
            )
            graph_neighbors = (exp.get("neighbor_nodes") or [])[:3]
            if metrics_by_label:
                diag = graph_bridge.diagnose_prerequisites(
                    clean_topic, metrics_by_label, subject_id=subject_id, graph=graph, mode="student"
                )
                if diag.get("root_cause_type") == "prerequisite_gap":
                    weak_prereqs = [x["concept"] for x in (diag.get("weak_prerequisites") or [])[:2]]
        except Exception:
            pass

    eff_matched = (mastery_service.effective_learning_metrics(matched_point)
                   if matched_point else mastery_service.effective_learning_metrics({}))
    lvl = eff_matched["mastery_level"]
    ev = eff_matched["evidence_count"]
    wrong = eff_matched["wrong_count"]
    card = cards_by_kpid.get((matched_point or {}).get("knowledge_point_id") or "")
    ret = card.get("retrievability") if card else None
    due = card.get("due") if card else None
    matched_status = None
    if matched_point:
        is_forgetting = bool(
            ev > 0 and lvl is not None
            and mastery_service.is_review_due(ret, due, lvl)
        )
        matched_status = mastery_service.classify_learning_state(
            eff_matched, is_forgetting=is_forgetting,
        )["display_status"]

    # 若完全没有任何个人作答证据、错因标签或薄弱前置，保持原普通出题/笔记，不强行贴标签
    has_personal_signal = bool(
        (lvl is not None and ev > 0) or sorted_cause_codes or topic_wrongs or weak_prereqs
    )
    if not has_personal_signal:
        return empty

    if weak_prereqs or matched_status == "weak":
        tier, tier_label = "foundation", "基础与前置巩固"
        tier_rule = (
            "难度梯度：基础巩固级——先从核心定义、基本判据或前置衔接切入，避免一上来堆叠多步复杂计算。"
        )
    elif matched_status == "forgetting":
        tier, tier_label = "review", "间隔记忆复测"
        tier_rule = (
            "难度梯度：间隔提取复测级——聚焦核心公式适用条件、易忘判据与典型正反例辨析，高效唤醒长期记忆。"
        )
    elif matched_status == "mastered":
        tier, tier_label = "advanced", "综合迁移进阶"
        tier_rule = (
            "难度梯度：综合迁移级——该生基础已稳固，请跳过纯定义背诵题，设计跨概念辨析、多步推导或条件变化后的迁移应用题。"
        )
    else:
        tier, tier_label = "standard", "针对性诊断"
        tier_rule = "难度梯度：常规诊断级——兼顾核心概念理解与典型场景应用。"

    lines: List[str] = [
        "\n## 学情档案与图谱定制要求（仅指导命题/讲解侧重点，严禁在输出文字中提及“画像/档案”）",
        f"- {tier_rule}",
    ]
    if weak_prereqs:
        if mode == "quiz":
            lines.append(
                f"- 知识图谱前置薄弱：学生前置概念「{'、'.join(weak_prereqs)}」尚未稳固，请至少安排 1 道衔接该前置概念与「{clean_topic}」关系的基础辨析题。"
            )
        else:
            lines.append(
                f"- 知识图谱前置薄弱：讲解核心概念时先用 1~2 句话垫一下先修概念「{'、'.join(weak_prereqs)}」，帮学生把推导链条接上。"
            )
    if graph_neighbors:
        lines.append(
            f"- 图谱相邻概念参考：{'、'.join(graph_neighbors)}（若证据中有涉及，可用于区分边界或设计高质量干扰项）。"
        )
    for code in sorted_cause_codes:
        hint = _QUIZ_CAUSE_DIRECTIVES.get(code)
        if hint:
            lines.append(f"- {hint}")
    if topic_wrongs and mode == "quiz":
        lines.append(
            "- 学生此前在该主题答错过的题干参考（请针对同类盲点换新问法/新情境考查，不要重复原题）："
            + "；".join(f"“{s}”" for s in topic_wrongs)
        )

    summary_bits = [tier_label]
    if weak_prereqs:
        summary_bits.append(f"衔接前置「{weak_prereqs[0]}」")
    if cause_labels:
        summary_bits.append(f"防「{'/'.join(cause_labels)}」")
    elif topic_wrongs:
        summary_bits.append("历史错题变式")

    return {
        "prompt_section": "\n".join(lines)[:720] + "\n",
        "adaptation": {
            "applied": True,
            "difficulty_tier": tier,
            "tier_label": tier_label,
            "summary": " · ".join(summary_bits),
            "targeted_error_causes": cause_labels,
            "weak_prerequisites": weak_prereqs,
            "graph_neighbors": graph_neighbors[:2],
            "mastery_level": round(lvl, 4) if lvl is not None else None,
        },
    }


__all__ = [
    "ERROR_CAUSE_ADVICE",
    "get_student_feedback_summary",
    "build_profile_generation_directive",
]
