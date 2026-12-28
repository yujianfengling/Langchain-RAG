"""知识点学习证据服务（阶段一：个人学情档案 × 知识图谱联动）

集中提供：
1. 单个知识点的长期学习状态（复用 mastery_service 的统一判定，不复制阈值）；
2. 学生/教师证据详情：真实作答（含改判/自评/错因）、错题本、现场补测建议；
3. 证据归属的严格过滤：按 knowledge_point_id 精确匹配，仅旧行（kp id 为空）
   允许完整名称精确回退，绝不混入子串相似知识点；
4. 确定性 recommended_action（契约 §6，只在这一处实现）；
5. 教师视角的 practice_summary / teaching_suggestion。

安全约定：
- 学生响应只包含本人数据，且不含答案/解析/参考步骤/教师内部身份字段；
- 教师响应仅由 get_teacher_knowledge_point_evidence 在 require_class_teacher +
  _require_student_in_class 双校验后返回，可含参考步骤/评分点；
- 现场补测只读 live_pretest_records，绝不改写正式成绩/掌握度/复习。
"""

from __future__ import annotations

import json
from datetime import date, datetime
from typing import Any, Dict, List, Optional, Set

from utils.logger import logger

from services import graph_bridge, learning_data, mastery_service


EVIDENCE_SCOPE_ALL_HISTORY = "all_history"

EVIDENCE_SOURCES = [
    "quiz_attempts（学生作答与判分记录）",
    "knowledge_mastery（全历史长期掌握，独立锚点与每题最新有效复习）",
    "quiz_questions（题干/题型/评分点，学生端不含答案）",
    "live_pretest_records（现场补测，非正式成绩）",
]

ERROR_CAUSE_ADVICE: Dict[str, str] = {
    "concept_confusion": "容易混淆相近概念，建议回到知识图谱对比前置与易混概念的定义边界。",
    "misread": "审题阶段容易漏条件或看反问法，建议作答前先划出已知量与限定词。",
    "formula_recall": "公式记忆或适用条件不够稳固，建议结合推导过程和单位量纲做间隔复测。",
    "calculation": "推导思路基本正确但代入计算易错，建议关键中间量分步书写并做量级验算。",
    "step_omission": "容易漏写关键推导或边界讨论步骤，建议对照标准解析补齐检查清单。",
    "expression": "理解要点但专业表述不够规范，建议用教材标准术语重述核心结论。",
}


# ==================== 通用小工具 ====================

def _json_load(raw: Any, default: Any) -> Any:
    if raw is None or raw == "":
        return default
    if isinstance(raw, (list, dict)):
        return raw
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return default


def _bool_or_none(val: Any) -> Optional[bool]:
    if val is None or val == "":
        return None
    return mastery_service._truthy_correct(val)


def _safe_limit(limit: Any, default: int = 10) -> int:
    try:
        return max(1, min(int(limit or default), 100))
    except (TypeError, ValueError):
        return default


def _safe_offset(offset: Any, default: int = 0) -> int:
    try:
        return max(0, int(offset or default))
    except (TypeError, ValueError):
        return default


def build_statistics_scope(days: int = 30) -> Dict[str, Any]:
    """统一统计范围说明：长期掌握（全历史）与近期动态（days 天）口径不同。"""
    return {
        "mastery": "all_history",
        "mastery_label": "长期知识掌握（全部历史有效作答）",
        "recent": {"days": int(days or 30), "label": "近期学习动态"},
        "note": (
            f"长期知识掌握使用独立作答锚点与每题最新有效复习（跨天独立复现才算长期巩固）；"
            f"近期学习动态 / 错因 / 进步对比仅统计最近 {int(days or 30)} 天，二者口径不同。"
        ),
    }


def attempt_counts_in_mastery(attempt: Optional[Dict[str, Any]]) -> bool:
    """该作答是否具备计入「最新有效证据」的资格（唯一判定在 mastery_service）。

    - 未判分（is_correct 为空）→ 不计入；
    - after_reveal 等 excluded 性质 → 不计入；
    - 自评「答对」不采信（单向从严）→ 不计入；
    - 自评「答错」采信、有效零分、review 权重照旧 → 可计入；
    - 注意：可计入资格 ≠ 一定进入 latest 视图（同一题只有最新一次可计入作答进入）。
    """
    if not attempt:
        return False
    return mastery_service.is_countable_mastery_attempt(
        attempt.get("attempt_kind"), attempt.get("is_correct"),
        attempt.get("grade_status"),
    )


def compute_latest_effective_ids(rows: List[Dict[str, Any]]) -> Set[str]:
    """每题最新一次「可计入有效作答」的 id 集合（与 compute_latest_evidence_mastery 同口径）。

    先过滤可计入资格（is_correct None、after_reveal、自评答对），再按 (attempt_no,rowid)
    取每题最新：after_reveal / 自评答对永远不是 latest_effective；它们只留在 attempts 历史里。
    同一题更早的可计入错证据仍可成为该题最新有效证据，不会被 after_reveal 顶掉。
    """
    selected = mastery_service.latest_countable_attempts(rows or [])
    out: Set[str] = set()
    for r in selected:
        rid = r.get("id") if isinstance(r, dict) else r["id"]
        if rid:
            out.add(rid)
    return out


def _option_text(options: Any, option_id: Optional[str]) -> Optional[str]:
    if not option_id or not isinstance(options, list):
        return None
    want = str(option_id).strip().upper()
    for opt in options:
        if isinstance(opt, dict) and str(opt.get("id") or "").strip().upper() == want:
            return opt.get("text")
    return None


def _merge_scoring_points(raw_points: Any, raw_detail: Any) -> Optional[List[Dict[str, Any]]]:
    points = _json_load(raw_points, [])
    detail = _json_load(raw_detail, [])
    if not isinstance(points, list):
        points = []
    if not isinstance(detail, list):
        detail = []
    by_id: Dict[str, Dict[str, Any]] = {}
    for d in detail:
        if not isinstance(d, dict):
            continue
        pid = str(d.get("point_id") or d.get("id") or "").strip()
        if pid:
            by_id[pid] = d
    out: List[Dict[str, Any]] = []
    for i, p in enumerate(points):
        if not isinstance(p, dict):
            continue
        pid = str(p.get("id") or p.get("point_id") or f"P{i + 1}").strip()
        d = by_id.get(pid) or {}
        out.append({
            "id": pid,
            "label": p.get("label") or d.get("label"),
            "full_score": p.get("full_score") if p.get("full_score") is not None else d.get("full_score"),
            "earned_score": d.get("earned_score"),
            "ok": d.get("ok"),
        })
    if not out:
        for d in detail:
            if not isinstance(d, dict):
                continue
            out.append({
                "id": str(d.get("point_id") or d.get("id") or "").strip() or None,
                "label": d.get("label"),
                "full_score": d.get("full_score"),
                "earned_score": d.get("earned_score"),
                "ok": d.get("ok"),
            })
    return out or None


def serialize_evidence_attempt(
    row: Dict[str, Any],
    *,
    include_answers: bool = False,
    latest_effective: bool = False,
    viewer_user_id: Optional[str] = None,
) -> Dict[str, Any]:
    """把一条 quiz_attempts 行转成证据详情 attempt（白名单序列化）。

    学生端（include_answers=False）绝不输出 correct_option_id/correct_option_text/
    reference_answer/reference_steps/explanation/teacher_id 等答案与内部身份字段；
    教师端在双权限校验后 include_answers=True 才附带参考答案/步骤/评分点。
    """
    full_fallback = 1.0
    try:
        qfull = row.get("question_full_score")
        if qfull is not None and float(qfull) > 0:
            full_fallback = float(qfull)
    except (TypeError, ValueError):
        pass
    derived = learning_data.derive_attempt_score_and_status(dict(row), full_fallback)
    code = row.get("error_code") or None
    raw_steps = _json_load(row.get("student_steps_json"), None)
    tb_src = learning_data.sanitize_textbook_source(
        row.get("question_textbook_source_json"),
        subject_id=row.get("subject_id"),
        viewer_user_id=viewer_user_id or row.get("user_id"),
        check_visibility=not include_answers,
    )
    item: Dict[str, Any] = {
        "attempt_id": row.get("id"),
        "question_id": row.get("question_id"),
        "stem": row.get("stem") or "",
        "question_type": row.get("question_type"),
        "knowledge_point_id": row.get("knowledge_point_id") or None,
        "knowledge_point_name": row.get("knowledge_point_name"),
        "created_at": row.get("created_at"),
        "attempt_no": row.get("attempt_no"),
        "attempt_kind": row.get("attempt_kind"),
        "user_answer": row.get("user_answer"),
        "user_answer_text": row.get("user_answer_text"),
        "is_correct": _bool_or_none(row.get("is_correct")),
        "grade_status": row.get("grade_status"),
        "result_status": row.get("result_status") or derived["result_status"],
        "score": derived["score"],
        "full_score": derived["full_score"],
        "teacher_regraded": row.get("teacher_is_correct") is not None,
        "original_is_correct": _bool_or_none(row.get("orig_is_correct")),
        "teacher_is_correct": _bool_or_none(row.get("teacher_is_correct")),
        "teacher_reason": row.get("teacher_reason"),
        "teacher_graded_at": row.get("teacher_graded_at"),
        "ai_feedback": row.get("ai_feedback"),
        "student_steps": raw_steps if isinstance(raw_steps, list) else None,
        "error_code": code,
        "error_label": master_error_label(code),
        "error_note": row.get("error_note"),
        "used_hint": bool(row.get("used_hint")),
        "textbook_source": tb_src,
        "counted_in_mastery": attempt_counts_in_mastery(row),
        "latest_effective": bool(latest_effective),
    }
    if include_answers:
        correct_id = row.get("question_correct_option_id")
        options = _json_load(row.get("question_options_json"), [])
        ref_steps = _json_load(row.get("question_reference_steps_json"), None)
        item.update({
            "correct_option_id": correct_id,
            "correct_option_text": _option_text(options, correct_id),
            "reference_answer": row.get("question_reference_answer"),
            "reference_steps": ref_steps if isinstance(ref_steps, list) else None,
            "scoring_points": _merge_scoring_points(
                row.get("question_scoring_points_json"), row.get("scoring_detail_json")),
        })
    return item


def master_error_label(code: Optional[str]) -> Optional[str]:
    """错因代码 → 中文标签（延迟导入 quiz_service，避免模块级循环依赖）。"""
    if not code:
        return None
    try:
        from services import quiz_service
        return quiz_service.ERROR_CAUSES.get(code)
    except Exception:
        return None


def summarize_kp_attempt_breakdown(
    all_rows: List[Dict[str, Any]],
    eff: Optional[Dict[str, Any]] = None,
) -> Dict[str, int]:
    """按掌握度契约分列单知识点的作答构成：独立证据 / 有效复习 / 看答案后练习 / 未计入 / 待判分。"""
    eff = eff or {}
    rev_c = int(eff.get("review_correct_count") or 0)
    rev_w = int(eff.get("review_wrong_count") or 0)
    rows = list(all_rows or [])
    after_reveal_n = sum(1 for r in rows if r.get("attempt_kind") == "after_reveal")
    pending_n = sum(
        1 for r in rows
        if r.get("is_correct") is None or r.get("is_correct") == ""
    )
    excluded_n = sum(
        1 for r in rows
        if r.get("is_correct") not in (None, "") and not attempt_counts_in_mastery(r)
    )
    return {
        "independent_count": int(eff.get("evidence_count") or 0),
        "independent_correct": int(eff.get("correct_count") or 0),
        "independent_wrong": int(eff.get("wrong_count") or 0),
        "effective_review_count": rev_c + rev_w,
        "review_correct": rev_c,
        "review_wrong": rev_w,
        "after_reveal_count": after_reveal_n,
        "excluded_count": excluded_n,
        "pending_count": pending_n,
        "total_attempts": len(rows),
    }


def summarize_kp_error_clinic(all_rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    """聚合单知识点全部错答的错因分布与改进建议（不调用模型，仅基于学生真实自报错因）。"""
    wrong_rows = [
        r for r in (all_rows or [])
        if r.get("is_correct") is not None
        and r.get("is_correct") != ""
        and not mastery_service._truthy_correct(r.get("is_correct"))
    ]
    counts: Dict[str, int] = {}
    tagged = 0
    for r in wrong_rows:
        code = str(r.get("error_code") or "").strip()
        label = master_error_label(code)
        if code and label:
            counts[code] = counts.get(code, 0) + 1
            tagged += 1
    causes: List[Dict[str, Any]] = []
    denom = max(tagged, 1)
    for code, cnt in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])):
        causes.append({
            "code": code,
            "label": master_error_label(code) or code,
            "count": cnt,
            "ratio": round(cnt / denom, 4),
            "advice": ERROR_CAUSE_ADVICE.get(code),
        })
    return {
        "total_wrong_attempts": len(wrong_rows),
        "tagged_wrong_attempts": tagged,
        "untagged_wrong_attempts": max(0, len(wrong_rows) - tagged),
        "top_cause": causes[0] if causes else None,
        "causes": causes,
    }


# ==================== 课程/班级上下文与快照 ====================

def _find_point(points: List[Dict[str, Any]], kp_id: Optional[str],
                kp_name: str) -> Optional[Dict[str, Any]]:
    for p in points or []:
        if kp_id and p.get("knowledge_point_id") == kp_id:
            return p
    for p in points or []:
        if str(p.get("knowledge_point") or "").strip() == str(kp_name or "").strip():
            return p
    return None


def _mistake_count_for(wrongs: List[Dict[str, Any]], kp_id: Optional[str],
                       kp_name: str) -> int:
    """错题本数量（按题目去重）：与证据接口同一精确过滤规则。"""
    n = 0
    seen: Set[str] = set()
    for w in wrongs or []:
        qid = w.get("question_id")
        if not qid or qid in seen:
            continue
        wid = str(w.get("knowledge_point_id") or "").strip()
        if wid:
            hit = bool(kp_id) and wid == kp_id
        else:
            hit = str(w.get("knowledge_point") or "").strip() == str(kp_name or "").strip()
        if hit:
            seen.add(qid)
            n += 1
    return n


def count_mistake_questions(wrongs: List[Dict[str, Any]], kp_id: Optional[str],
                             kp_name: str) -> int:
    """公开别名：当前知识点的错题本题目数（按题目去重，精确 kp 过滤）。"""
    return _mistake_count_for(wrongs, kp_id, kp_name)


def _mapping_fields(mapping: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "graph_node_id": mapping.get("graph_node_id"),
        "graph_node_label": mapping.get("graph_node_label"),
        "match_status": mapping.get("match_status"),
        "graph_match_candidates": mapping.get("graph_match_candidates") or [],
        "map_node_id": mapping.get("map_node_id"),
        "map_match_status": mapping.get("map_match_status"),
        "map_match_candidates": mapping.get("map_match_candidates") or [],
    }


def build_learning_snapshot(user_id: str, subject_id: str, *,
                            focus_kp_id: Optional[str] = None,
                            focus_kp_name: Optional[str] = None) -> Dict[str, Any]:
    """读取某生某学科的全历史学情快照（只读），供证据详情/教师档案复用。

    P1-5：`focus_kp_id` 非空时为单点证据的「焦点快照」——只加载目标点与
    必要先修子集的指标/映射，不再对全课所有未评估点重算 latest；全量快照
    仍可省略 focus 参数（供教师档案/班级分析），其中缺失点的 latest 也批量计算。
    """
    from services import fsrs_scheduler, knowledge_map, knowledge_tracing, quiz_service

    all_kp_rows = learning_data.list_knowledge_points(subject_id) or []
    graph = graph_bridge.load_subject_graph(subject_id)
    try:
        lmap = knowledge_map.get_map(subject_id)
    except Exception as e:
        logger.debug(f"读取学习路线失败 subject={subject_id}: {e}")
        lmap = None
    bkt_data = knowledge_tracing.estimate_user(subject_id, user_id) or {}
    bkt_by_norm = {
        graph_bridge.normalize_concept(p.get("knowledge_point") or ""): p
        for p in (bkt_data.get("points") or []) if p.get("knowledge_point")
    }
    fsrs_cards = fsrs_scheduler.list_cards(user_id, subject_id) or []
    fsrs_by_kp_id = {
        c.get("knowledge_point_id"): c for c in fsrs_cards if c.get("knowledge_point_id")
    }
    wrongs = quiz_service.list_wrong_questions(user_id, subject_id) or []

    if focus_kp_id:
        target_row = next((r for r in all_kp_rows if r.get("id") == focus_kp_id), None)
        focus_name = str((target_row or {}).get("name") or focus_kp_name or "").strip()
        relevant_norm = {
            graph_bridge.normalize_concept(focus_name),
            learning_data.normalize_kp_name(focus_name),
        }
        try:
            pre_labels = graph_bridge.prerequisite_labels_for(
                focus_name, graph, lmap, max_hops=2)
        except Exception as e:
            logger.debug(f"读取先修子集失败 focus={focus_name}: {e}")
            pre_labels = []
        for lab in pre_labels or []:
            relevant_norm.add(graph_bridge.normalize_concept(lab))
            relevant_norm.add(learning_data.normalize_kp_name(lab))
        relevant_norm.discard("")
        kp_rows = [
            r for r in all_kp_rows
            if graph_bridge.normalize_concept(r.get("name") or "") in relevant_norm
            or learning_data.normalize_kp_name(r.get("name") or "") in relevant_norm
        ]
        if target_row is not None and target_row not in kp_rows:
            kp_rows.append(target_row)
        target_point = mastery_service.get_mastery_row_for_point(
            user_id, subject_id, focus_kp_id, focus_name or None)
        if target_point is not None:
            target_rows = _load_kp_attempt_rows(
                user_id, subject_id, focus_kp_id, focus_name)
            target_point["latest_view"] = mastery_service.build_latest_view_from_rows(target_rows)
            points = [target_point]
        else:
            points = []
    else:
        kp_rows = all_kp_rows
        points = mastery_service.list_mastery(user_id, subject_id) or []

    snapshot: Dict[str, Any] = {
        "subject_id": subject_id,
        "user_id": user_id,
        "points": points,
        "bkt_by_norm": bkt_by_norm,
        "fsrs_cards": fsrs_cards,
        "fsrs_by_kp_id": fsrs_by_kp_id,
        "wrongs": wrongs,
        "graph": graph,
        "learning_map": lmap,
        "kp_rows": kp_rows,
        "focus_kp_id": focus_kp_id,
        "mapping_context": graph_bridge.build_mapping_context(
            subject_id, graph=graph, learning_map=lmap, kp_rows=kp_rows),
    }
    snapshot["metrics_by_label"] = _build_metrics_by_label(snapshot)
    return snapshot


def _build_metrics_by_label(snapshot: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    """为诊断构建指标（全量快照=全学科；焦点快照=目标+必要先修子集，只读不写库）。"""
    subject_id = snapshot["subject_id"]
    points = snapshot["points"]
    graph = snapshot.get("graph")
    lmap = snapshot.get("learning_map")
    mapping_ctx = snapshot.get("mapping_context")
    bkt_by_norm = snapshot.get("bkt_by_norm") or {}
    out: Dict[str, Dict[str, Any]] = {}
    seen_names: Set[str] = set()

    def _add(kp_id: Optional[str], name: str, point: Optional[Dict[str, Any]]) -> None:
        name = str(name or "").strip()
        if not name or name == "待确认" or name in seen_names:
            return
        seen_names.add(name)
        eff = mastery_service.effective_learning_metrics(point or {})
        mapping = graph_bridge.resolve_knowledge_point_mapping(
            subject_id, kp_id, label=name, graph=graph, learning_map=lmap,
            context=mapping_ctx,
        )
        bkt = bkt_by_norm.get(graph_bridge.normalize_concept(name))
        wrongs = snapshot.get("wrongs") or []
        out[name] = {
            "knowledge_point": name,
            "kp_id": mapping.get("knowledge_point_id") or kp_id,
            "knowledge_point_id": mapping.get("knowledge_point_id") or kp_id,
            "graph_node_id": mapping.get("graph_node_id"),
            "map_node_id": mapping.get("map_node_id"),
            "match_status": mapping.get("match_status"),
            "mapping": mapping,
            "mastery_level": eff["mastery_level"],
            "evidence_count": eff["evidence_count"],
            "correct_count": eff["correct_count"],
            "wrong_count": eff["wrong_count"],
            "mistake_count": _mistake_count_for(wrongs, kp_id, name),
            "consolidated": eff["consolidated"],
            "spaced_review": eff["spaced_review"],
            "first_correct_at": eff["first_correct_at"],
            "last_correct_at": eff["last_correct_at"],
            "last_evidence_at": eff["last_evidence_at"],
            "bkt_p_known": bkt.get("p_known") if bkt else None,
            "bkt_confidence": bkt.get("confidence") if bkt else None,
            "_eff": eff,
        }

    point_by_name = {}
    for p in points:
        nm = str(p.get("knowledge_point") or "").strip()
        if nm and nm != "待确认":
            point_by_name[nm] = p
    # 先列 mastery 行（可能含老数据点），再补全学科知识点（无 mastery 行的未评估点）
    for p in points:
        _add(p.get("knowledge_point_id"), p.get("knowledge_point") or "", p)

    # P1-5：缺失点的 latest 一次批量算（最多 1 条 SELECT），不再逐点 compute_latest。
    missing_rows = []
    for row in snapshot.get("kp_rows") or []:
        kname = str(row.get("name") or "").strip()
        if (kname and kname != "待确认" and kname not in point_by_name
                and snapshot.get("user_id") and row.get("id")):
            missing_rows.append(row)
    derived_by_id: Dict[str, Dict[str, Any]] = {}
    if missing_rows:
        try:
            views = mastery_service.compute_latest_evidence_mastery_batch(
                snapshot["user_id"], subject_id,
                [{"kp_id": row.get("id"), "kp_name": row.get("name") or ""}
                 for row in missing_rows],
            )
            for row, lv in zip(missing_rows, views):
                if (lv.get("latest_mastery_level") is not None
                        or int(lv.get("latest_excluded_count") or 0) > 0
                        or int(lv.get("source_attempt_count") or 0) > 0):
                    derived_by_id[row.get("id")] = {
                        "knowledge_point": row.get("name") or "",
                        "knowledge_point_id": row.get("id"),
                        "latest_view": lv,
                    }
        except Exception as e:
            logger.debug(f"批量补算最新证据视图失败: {e}")
    for row in snapshot.get("kp_rows") or []:
        kname = str(row.get("name") or "").strip()
        pt = point_by_name.get(kname) or derived_by_id.get(row.get("id"))
        _add(row.get("id"), kname, pt)
    return out


def build_knowledge_point_state(
    kp_id: str,
    kp_name: str,
    *,
    snapshot: Dict[str, Any],
    subject_id: Optional[str] = None,
) -> Dict[str, Any]:
    """为单个知识点构建映射/学习状态/推荐动作/先修诊断（统一来源）。"""
    subject_id = subject_id or snapshot.get("subject_id") or ""
    metrics_by_label = snapshot.get("metrics_by_label") or {}
    metric = metrics_by_label.get(str(kp_name or "").strip())
    if not metric:
        # 不在 snapshot 列表里（极老数据）：退化为直接算一次
        point = _find_point(snapshot.get("points") or [], kp_id, kp_name)
        eff = mastery_service.effective_learning_metrics(point or {})
        mapping = graph_bridge.resolve_knowledge_point_mapping(
            subject_id, kp_id, label=kp_name,
            graph=snapshot.get("graph"), learning_map=snapshot.get("learning_map"),
            context=snapshot.get("mapping_context"),
        )
        metric = {
            "knowledge_point": kp_name, "kp_id": kp_id, "knowledge_point_id": kp_id,
            "graph_node_id": mapping.get("graph_node_id"),
            "map_node_id": mapping.get("map_node_id"),
            "match_status": mapping.get("match_status"),
            "mapping": mapping, "mastery_level": eff["mastery_level"],
            "evidence_count": eff["evidence_count"],
            "correct_count": eff["correct_count"], "wrong_count": eff["wrong_count"],
            "mistake_count": _mistake_count_for(snapshot.get("wrongs") or [], kp_id, kp_name),
            "consolidated": eff["consolidated"], "spaced_review": eff["spaced_review"],
            "first_correct_at": eff["first_correct_at"],
            "last_correct_at": eff["last_correct_at"],
            "last_evidence_at": eff["last_evidence_at"],
            "bkt_p_known": None, "bkt_confidence": None, "_eff": eff,
        }
    eff = metric.get("_eff") or mastery_service.effective_learning_metrics({})
    mapping = metric.get("mapping") or graph_bridge.resolve_knowledge_point_mapping(
        subject_id, kp_id, label=kp_name,
        graph=snapshot.get("graph"), learning_map=snapshot.get("learning_map"),
        context=snapshot.get("mapping_context"),
    )
    effective_kp_id = kp_id or mapping.get("knowledge_point_id")
    card = (snapshot.get("fsrs_by_kp_id") or {}).get(effective_kp_id or "")
    ret = card.get("retrievability") if card else None
    due = card.get("due") if card else None
    today = date.today()
    is_forgetting = bool(
        eff["mastery_level"] is not None and eff["evidence_count"] > 0
        and mastery_service.is_review_due(ret, due, eff["mastery_level"], today=today)
    )
    classified = mastery_service.classify_learning_state(eff, is_forgetting=is_forgetting)
    status = classified["display_status"]

    diag = None
    if status in ("weak", "forgetting"):
        try:
            diag = graph_bridge.diagnose_prerequisites(
                kp_name, metrics_by_label, subject_id=subject_id,
                graph=snapshot.get("graph"), learning_map=snapshot.get("learning_map"),
                mode="student",
            )
        except Exception as e:
            logger.debug(f"证据详情前置诊断跳过 kp={kp_name}: {e}")
            diag = None
        if diag is not None and not diag.get("has_graph_links"):
            diag = None

    action = build_recommended_action(
        display_status=status,
        metrics=eff,
        mapping=mapping,
        kp_id=effective_kp_id,
        kp_name=kp_name,
        prerequisite_diagnosis=diag,
        has_unassessed_children=False,
        unassessed_children_count=0,
    )
    state = {
        "display_status": status,
        "display_status_label": classified["display_status_label"],
        "status_reason": classified["status_reason"],
        "long_term_confirmed": classified["long_term_confirmed"],
        "mastery_level": round(eff["mastery_level"], 4) if eff["mastery_level"] is not None else None,
        "evidence_count": eff["evidence_count"],
        "correct_count": eff["correct_count"],
        "wrong_count": eff["wrong_count"],
        "review_count": int(eff["review_correct_count"] or 0) + int(eff["review_wrong_count"] or 0),
        "review_correct_count": eff["review_correct_count"],
        "review_wrong_count": eff["review_wrong_count"],
        "excluded_count": int(eff.get("excluded_count") or 0),
        "mistake_count": metric.get("mistake_count") or 0,
        "consolidated": bool(eff["consolidated"]),
        "spaced_review": bool(eff["spaced_review"]),
        "first_correct_at": eff["first_correct_at"],
        "last_correct_at": eff["last_correct_at"],
        "last_evidence_at": eff["last_evidence_at"],
        "bkt_p_known": metric.get("bkt_p_known"),
        "bkt_confidence": metric.get("bkt_confidence"),
        "retrievability": ret,
        "due_date": due,
        "overdue": bool(due and str(due)[:10] < today.isoformat()),
        "lapses": int(card.get("lapses") or 0) if card else 0,
        "evidence_scope": EVIDENCE_SCOPE_ALL_HISTORY,
    }
    return {
        "metrics": eff,
        "mapping": mapping,
        "learning_state": state,
        "recommended_action": action,
        "prerequisite_diagnosis": diag,
        "mistake_count": metric.get("mistake_count") or 0,
        "is_forgetting": is_forgetting,
    }


# ==================== recommended_action（唯一实现，契约 §6） ====================

def _short_kp(name: str, limit: int = 16) -> str:
    s = str(name or "").strip()
    if "（重点讲：" in s:
        s = s.split("（重点讲：", 1)[0].strip()
    return s if len(s) <= limit else s[:limit - 1] + "…"


def _resolve_action_target(
    concept: str,
    kp_id: Optional[str],
    graph_node_id: Optional[str],
    map_node_id: Optional[str],
    match_status: Optional[str],
    *,
    subject_id: str,
    graph: Optional[Dict[str, Any]],
    learning_map: Optional[Dict[str, Any]],
) -> Dict[str, Any]:
    need = not (kp_id or graph_node_id or map_node_id or match_status)
    m = None
    if need and subject_id:
        try:
            m = graph_bridge.resolve_knowledge_point_mapping(
                subject_id, kp_id, label=concept, graph=graph, learning_map=learning_map,
            )
        except Exception:
            m = None
    return {
        "knowledge_point_id": kp_id or (m or {}).get("knowledge_point_id"),
        "graph_node_id": graph_node_id or (m or {}).get("graph_node_id"),
        "map_node_id": map_node_id or (m or {}).get("map_node_id"),
        "match_status": match_status or (m or {}).get("match_status"),
    }


def build_recommended_action(
    *,
    display_status: str,
    metrics: Optional[Dict[str, Any]] = None,
    mapping: Optional[Dict[str, Any]] = None,
    kp_id: Optional[str] = None,
    kp_name: str = "",
    prerequisite_diagnosis: Optional[Dict[str, Any]] = None,
    has_unassessed_children: bool = False,
    unassessed_children_count: int = 0,
    subject_id: str = "",
    graph: Optional[Dict[str, Any]] = None,
    learning_map: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """确定性生成 recommended_action（契约 §6，全后端仅此一处）。

    返回 {type, label, concept, reason, knowledge_point_id, graph_node_id,
    map_node_id, match_status}。前端只展示/分派，不再按阈值重新计算状态。
    """
    metrics = metrics or {}
    mapping = mapping or {}
    concept = _short_kp(kp_name)
    own = {
        "knowledge_point_id": kp_id or mapping.get("knowledge_point_id"),
        "graph_node_id": mapping.get("graph_node_id"),
        "map_node_id": mapping.get("map_node_id"),
        "match_status": mapping.get("match_status"),
    }
    lvl = metrics.get("mastery_level")
    pct = round((lvl or 0) * 100)
    reason_default = ""

    def _pack(type_: str, label: str, concept_: str, reason: str, ids: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "type": type_, "label": label, "concept": concept_, "reason": reason,
            "knowledge_point_id": ids.get("knowledge_point_id"),
            "graph_node_id": ids.get("graph_node_id"),
            "map_node_id": ids.get("map_node_id"),
            "match_status": ids.get("match_status"),
        }

    if display_status == "unassessed":
        return _pack(
            "adaptive_quiz", f"基础检测：{concept}", concept,
            "尚无作答证据，先做 1–2 题基础检测再评估，不按 0 分处理。", own,
        )
    if display_status == "weak":
        weak_pre = (prerequisite_diagnosis or {}).get("weak_prerequisites") or []
        if (prerequisite_diagnosis or {}).get("root_cause_type") == "prerequisite_gap" and weak_pre:
            pre = weak_pre[0] or {}
            pre_concept = str(pre.get("concept") or "").strip()
            pre_ids = _resolve_action_target(
                pre_concept,
                pre.get("knowledge_point_id") or pre.get("kp_id"),
                pre.get("graph_node_id"), pre.get("map_node_id"), pre.get("match_status"),
                subject_id=subject_id, graph=graph, learning_map=learning_map,
            )
            return _pack(
                "prereq", f"先补前置：{_short_kp(pre_concept, 12)}", pre_concept,
                f"「{concept}」存在前置概念薄弱，先补齐基础效率最高。", pre_ids,
            )
        rw = int(metrics.get("review_wrong_count") or 0)
        wc = int(metrics.get("wrong_count") or 0)
        detail = ((f"独立错 {wc} 次" if wc else "")
                  + ("、" if wc and rw else "")
                  + (f"复习错 {rw} 次" if rw else ""))
        return _pack(
            "adaptive_quiz", f"巩固练习：{concept}", concept,
            f"当前掌握约 {pct}%（{detail}），建议先做基础巩固练习。",
            own,
        )
    if display_status == "forgetting":
        return _pack(
            "review", f"间隔复习：{concept}", concept,
            "已到复测期或保持率下降，建议先做 1–2 题间隔复习再推进新内容。", own,
        )
    if display_status == "developing":
        if has_unassessed_children or int(unassessed_children_count or 0) > 0:
            n = int(unassessed_children_count or 0)
            return _pack(
                "adaptive_quiz", f"基础检测：{concept}", concept,
                f"仍有 {n} 个未评估子项，先完成基础检测再判断是否真正掌握。", own,
            )
        review_wrong = int(metrics.get("review_wrong_count") or 0)
        if review_wrong > 0:
            # 最新一次复习答错时不得输出正向评价，也不宣称已通过间隔复测。
            return _pack(
                "adaptive_quiz", f"巩固练习：{concept}", concept,
                f"最近复习仍有 {review_wrong} 次答错，掌握尚不稳定，建议先做基础巩固练习，待稳定后再复测。",
                own,
            )
        if not (bool(metrics.get("consolidated")) and bool(metrics.get("spaced_review"))):
            return _pack(
                "review", f"间隔复测：{concept}", concept,
                "近期表现良好，仍需间隔复测确认是否真正掌握。", own,
            )
        return _pack(
            "adaptive_quiz", f"变式练习：{concept}", concept,
            f"已通过间隔复测但掌握约 {pct}% 仍有提升空间，建议做变式练习巩固迁移。", own,
        )
    if display_status == "mastered":
        return _pack(
            "adaptive_quiz", f"综合应用：{concept}", concept,
            "已通过跨天间隔复测，建议用综合应用题巩固迁移。", own,
        )
    return _pack(
        "adaptive_quiz", f"基础检测：{concept}", concept,
        reason_default or "先做基础检测确认当前掌握情况。", own,
    )


# ==================== 证据数据读取（严格按 KP 过滤） ====================

def _kp_or_404(subject_id: str, kp_id: str) -> Dict[str, Any]:
    from services.teaching_data import TeachingError
    kp = learning_data.get_knowledge_point(kp_id)
    if not kp or kp.get("subject_id") != subject_id:
        raise TeachingError("知识点不存在或不属于该学科", "not_found")
    return kp


def _load_kp_attempt_rows(
    user_id: str,
    subject_id: str,
    kp_id: str,
    kp_name: str,
    *,
    limit: Optional[int] = None,
    offset: int = 0,
) -> List[Dict[str, Any]]:
    """读取当前知识点作答（精确 kp_id；仅旧行 kp_id 为空时全名精确回退）。

    默认读取全部历史（供汇总/错因/latest 计算）；传 limit/offset 时按分页返回（limit 上限 100）。
    """
    conn = learning_data._get_db()
    try:
        learning_data.ensure_columns(conn, "quiz_attempts")
        learning_data.ensure_columns(conn, "quiz_questions")
        sql = """SELECT a.*, a.rowid AS _rowid,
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
                   AND (a.knowledge_point_id=?
                        OR ((a.knowledge_point_id IS NULL OR a.knowledge_point_id='')
                            AND a.knowledge_point_name=?))
                 ORDER BY a.created_at DESC, a.rowid DESC"""
        params: List[Any] = [user_id, subject_id, kp_id, kp_name]
        offset_n = _safe_offset(offset)
        if limit is not None or offset_n > 0:
            limit_n = _safe_limit(limit) if limit is not None else -1
            sql += " LIMIT ? OFFSET ?"
            params.extend([limit_n, offset_n])
        rows = conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def _wrong_questions_for(
    user_id: str,
    subject_id: str,
    kp_id: str,
    kp_name: str,
    *,
    viewer_user_id: Optional[str] = None,
    check_visibility: bool = True,
) -> List[Dict[str, Any]]:
    from services import quiz_service
    wrongs = quiz_service.list_wrong_questions(user_id, subject_id) or []
    out: List[Dict[str, Any]] = []
    seen: Set[str] = set()
    for w in wrongs:
        qid = w.get("question_id")
        if not qid or qid in seen:
            continue
        wid = str(w.get("knowledge_point_id") or "").strip()
        if wid:
            hit = wid == kp_id
        else:
            hit = str(w.get("knowledge_point") or "").strip() == str(kp_name or "").strip()
        if not hit:
            continue
        seen.add(qid)
        code = w.get("error_code") or None
        tb_src = learning_data.sanitize_textbook_source(
            w.get("textbook_source"),
            subject_id=subject_id,
            viewer_user_id=viewer_user_id or user_id,
            check_visibility=check_visibility,
        )
        out.append({
            "question_id": qid,
            "stem": w.get("stem") or "",
            "error_code": code,
            "error_label": w.get("error_label") or master_error_label(code),
            "error_note": w.get("error_note"),
            "last_attempt_at": w.get("last_attempt_at"),
            "textbook_source": tb_src,
        })
    return out


def _name_matches_unique_kp(record_name: str, kp_id: str, kp_rows: List[Dict[str, Any]]) -> bool:
    """旧记录无 kp id 时：仅当名称在学科知识点中唯一匹配到当前 KP 才回退。"""
    name = str(record_name or "").strip()
    if not name:
        return False
    target_norm = learning_data.normalize_kp_name(name)
    hits = [
        k for k in (kp_rows or [])
        if str(k.get("name") or "").strip() == name
        or learning_data.normalize_kp_name(k.get("name") or "") == target_norm
    ]
    return len(hits) == 1 and hits[0].get("id") == kp_id


def _pretest_matches_kp(rec: Dict[str, Any], kp_id: str, kp_name: str,
                        kp_rows: List[Dict[str, Any]]) -> bool:
    rid = str(rec.get("knowledge_point_id") or "").strip()
    if rid:
        return rid == kp_id
    return _name_matches_unique_kp(rec.get("knowledge_point_name") or "", kp_id, kp_rows)


def get_student_practice_feedback_for_kp(user_id: str, subject_id: str,
                                         kp_id: str, kp_name: str) -> List[Dict[str, Any]]:
    """本人脱敏现场补测建议，严格按当前 KP 精确过滤（不含 teacher_id/created_by）。"""
    from services import teaching_data as td
    kp_rows = learning_data.list_knowledge_points(subject_id) or []
    try:
        records = td.list_student_live_pretest_feedback(
            user_id, subject_id=subject_id, limit=None)
    except Exception as e:
        logger.warning(f"读取学生现场补测建议失败（不影响证据） user={user_id}: {e}")
        return []
    return [r for r in records if _pretest_matches_kp(r, kp_id, kp_name, kp_rows)]


def _build_evidence_payload(
    user_id: str,
    subject_id: str,
    kp: Dict[str, Any],
    *,
    limit: int = 10,
    offset: int = 0,
    include_answers: bool = False,
) -> Dict[str, Any]:
    kp_id = kp["id"]
    kp_name = kp["name"]
    limit_n = _safe_limit(limit)
    offset_n = _safe_offset(offset)
    # P1-5：单点证据只构建「目标 + 必要先修子集」的焦点快照，不再全课重算 latest。
    snapshot = build_learning_snapshot(
        user_id, subject_id, focus_kp_id=kp_id, focus_kp_name=kp_name)
    state_pack = build_knowledge_point_state(
        kp_id, kp_name, snapshot=snapshot, subject_id=subject_id,
    )
    all_rows = _load_kp_attempt_rows(user_id, subject_id, kp_id, kp_name)
    latest_ids = compute_latest_effective_ids(all_rows)
    attempt_breakdown = summarize_kp_attempt_breakdown(all_rows, state_pack["metrics"])
    error_clinic = summarize_kp_error_clinic(all_rows)
    state_pack["learning_state"]["after_reveal_count"] = attempt_breakdown["after_reveal_count"]
    state_pack["learning_state"]["excluded_count"] = attempt_breakdown["excluded_count"]
    legacy_rows = [
        r for r in all_rows
        if not str(r.get("knowledge_point_id") or "").strip()
    ]
    attempts = [
        serialize_evidence_attempt(
            r, include_answers=include_answers,
            latest_effective=r.get("id") in latest_ids,
        )
        for r in all_rows[offset_n:offset_n + limit_n]
    ]
    # 旧行 knowledge_point_id 为空时按完整名称精确回退：响应中补回当前 KP 的稳定 ID，
    # 让前端始终能用稳定 kp_id 做选中/定位；底层过滤仍只认「空 ID + 全名相等」。
    for a in attempts:
        if not a.get("knowledge_point_id"):
            a["knowledge_point_id"] = kp_id
        if not a.get("knowledge_point_name"):
            a["knowledge_point_name"] = kp_name
    evidence_filter = {
        "knowledge_point_id": kp_id,
        "knowledge_point_name": kp_name,
        "attempt_filter": "knowledge_point_id 精确匹配；仅旧行 knowledge_point_id 为空时按完整名称精确回退",
        "legacy_name_fallback": bool(legacy_rows),
        "legacy_name_fallback_rows": len(legacy_rows),
        "practice_filter": "现场补测按知识点 ID 精确匹配；旧行无 ID 时仅唯一全名精确回退",
    }
    return {
        "subject_id": subject_id,
        "knowledge_point": {"id": kp_id, "name": kp_name},
        "mapping": {**_mapping_fields(state_pack["mapping"]),
                    "knowledge_point_id": kp_id, "knowledge_point": kp_name},
        "learning_state": state_pack["learning_state"],
        "recommended_action": state_pack["recommended_action"],
        "prerequisite_diagnosis": state_pack["prerequisite_diagnosis"],
        "attempts": attempts,
        "attempts_total": len(all_rows),
        "attempt_breakdown": attempt_breakdown,
        "error_clinic": error_clinic,
        "wrong_questions": _wrong_questions_for(user_id, subject_id, kp_id, kp_name),
        "practice_feedback": get_student_practice_feedback_for_kp(
            user_id, subject_id, kp_id, kp_name),
        "statistics_scope": build_statistics_scope(30),
        "sources": list(EVIDENCE_SOURCES),
        "evidence_filter": evidence_filter,
    }


def get_student_knowledge_point_evidence(
    user_id: str,
    subject_id: str,
    kp_id: str,
    limit: int = 10,
    offset: int = 0,
) -> Dict[str, Any]:
    """学生本人证据详情（只读）：只能读取自己的作答；kp 必须属于该 subject。"""
    from services import teaching_access as access
    access.require_subject_read(user_id, subject_id)
    kp = _kp_or_404(subject_id, kp_id)
    return _build_evidence_payload(
        user_id, subject_id, kp, limit=limit, offset=offset, include_answers=False,
    )


# ==================== 教师：现场补测聚合与证据详情 ====================

def _judge_label(kind: Optional[str]) -> Optional[str]:
    if not kind:
        return None
    try:
        from services.review_plan_service import LIVE_EVIDENCE_LABELS
        return LIVE_EVIDENCE_LABELS.get(kind, kind)
    except Exception:
        return kind


def build_practice_summary(records: List[Dict[str, Any]]) -> Dict[str, Any]:
    """现场补测汇总（按时间倒序输入；count/latest_* 等）。"""
    rows = sorted(
        [r for r in (records or []) if isinstance(r, dict)],
        key=lambda r: str(r.get("created_at") or ""),
        reverse=True,
    )
    latest = rows[0] if rows else {}
    return {
        "knowledge_point_id": latest.get("knowledge_point_id"),
        "knowledge_point_name": latest.get("knowledge_point_name"),
        "count": len(rows),
        "latest_at": latest.get("created_at"),
        "latest_judge_kind": latest.get("judge_kind"),
        "latest_judge_label": _judge_label(latest.get("judge_kind")),
        "latest_supports": latest.get("supports") or None,
        "latest_follow_up": latest.get("follow_up") or None,
        "latest_record_id": latest.get("id"),
    }


def aggregate_practice_records(
    records: List[Dict[str, Any]],
    kp_rows: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """教师图谱用：本班该生全部现场补测按知识点聚合（不截断）。

    - practice_counts_by_kp：按名称（兼容旧前端/测试）；
    - practice_summary_by_kp / practice_counts_by_kp_id：按学科稳定 KP ID；
    - practice_unlinked_count：无法唯一关联到学科 KP 的记录数；
    - 有合法 knowledge_point_id 才按 ID 归组；无 ID 的旧行仅唯一全名精确回退。
    """
    records = list(records or [])
    kp_rows = list(kp_rows or [])
    kp_by_id = {str(k.get("id")): k for k in kp_rows if k.get("id")}
    counts_by_name: Dict[str, int] = {}
    groups: Dict[str, List[Dict[str, Any]]] = {}
    unlinked = 0
    for rec in records:
        rid = str(rec.get("knowledge_point_id") or "").strip()
        rname = str(rec.get("knowledge_point_name") or "").strip()
        kp = kp_by_id.get(rid) if rid else None
        if not rid and rname:
            hits = [
                k for k in kp_rows
                if str(k.get("name") or "").strip() == rname
                or learning_data.normalize_kp_name(k.get("name") or "")
                == learning_data.normalize_kp_name(rname)
            ]
            if len(hits) == 1:
                kp = hits[0]
        if kp:
            groups.setdefault(str(kp["id"]), []).append(rec)
        else:
            unlinked += 1
        display_name = rname or (str(kp.get("name") or "") if kp else "")
        if display_name:
            counts_by_name[display_name] = counts_by_name.get(display_name, 0) + 1
    summary_by_kp: Dict[str, Dict[str, Any]] = {}
    counts_by_kp_id: Dict[str, int] = {}
    for kpid, group in groups.items():
        s = build_practice_summary(group)
        s["knowledge_point_id"] = kpid
        s["knowledge_point_name"] = str(
            (kp_by_id.get(kpid) or {}).get("name") or s.get("knowledge_point_name") or "")
        summary_by_kp[kpid] = s
        counts_by_kp_id[kpid] = len(group)
    return {
        "practice_counts_by_kp": counts_by_name,
        "practice_summary_by_kp": summary_by_kp,
        "practice_counts_by_kp_id": counts_by_kp_id,
        "practice_unlinked_count": unlinked,
        "practice_scope": {
            "basis": "本班该生全部现场补测记录（累计，按知识点 ID 聚合）",
            "total_records": len(records),
            "limited": False,
            "note": ("累计全部现场补测记录，不按 100 条截断；"
                     "现场补测仅用于练习观察，不计入正式成绩、排名、掌握度或复习。"),
        },
    }


def build_teaching_suggestion(state: Dict[str, Any],
                              prereq_diag: Optional[Dict[str, Any]] = None,
                              practice_summary: Optional[Dict[str, Any]] = None) -> str:
    """基于当前长期状态给出确定性教学建议（不调用模型，不读私聊）。"""
    status = (state or {}).get("display_status")
    n_practice = int((practice_summary or {}).get("count") or 0)
    tail = f" 已有 {n_practice} 次现场补测观察可结合最近结论跟进。" if n_practice else ""
    if status == "unassessed":
        return "该知识点尚无作答证据，建议先安排一次基础检测（现场补测），不要按 0 分处理。" + tail
    if status == "weak":
        weak_pre = (prereq_diag or {}).get("weak_prerequisites") or []
        if (prereq_diag or {}).get("root_cause_type") == "prerequisite_gap" and weak_pre:
            return f"先补齐先修「{weak_pre[0].get('concept')}」的基础，再针对本知识点安排变式练习与现场补测。" + tail
        return "当前掌握偏弱，建议先回看定义/例题，再安排基础题与变式题并现场补测确认。" + tail
    if status == "forgetting":
        return "已出现遗忘预警，建议先做 1–2 题间隔复测，再推进新内容。" + tail
    if status == "developing":
        review_wrong = int((state or {}).get("review_wrong_count") or 0)
        if review_wrong > 0:
            return f"最近复习仍有 {review_wrong} 次答错，掌握尚不稳定，建议先安排基础题与变式题巩固，待稳定后再做间隔复测。" + tail
        return "近期表现良好，但尚未通过跨天间隔复测确认长期掌握，建议安排间隔复测或变式题。" + tail
    if status == "mastered":
        return "已通过跨天间隔复测，可安排综合应用题或让其讲评解题思路，检验迁移。" + tail
    return "请结合近期课堂观察继续收集证据。" + tail


def get_teacher_knowledge_point_evidence(
    teacher_id: str,
    class_id: str,
    student_id: str,
    kp_id: str,
    limit: int = 10,
    offset: int = 0,
) -> Dict[str, Any]:
    """教师授权视角证据详情：双权限校验后返回，可含参考步骤/评分点/现场补测。"""
    from services import teaching_access as access
    from services import teaching_data as td
    from services import teacher_grading

    klass = access.require_class_teacher(teacher_id, class_id)
    teacher_grading._require_student_in_class(class_id, student_id)
    course = td.get_course(klass.get("course_id")) or {}
    subject_id = course.get("subject_id") or ""
    if not subject_id:
        from services.teaching_data import TeachingError
        raise TeachingError("该班级未关联课程学科", "not_found")
    kp = _kp_or_404(subject_id, kp_id)

    payload = _build_evidence_payload(
        student_id, subject_id, kp, limit=limit, offset=offset, include_answers=True,
    )
    kp_rows = learning_data.list_knowledge_points(subject_id) or []
    all_pretests = td.list_live_pretest_records(
        class_id, student_id=student_id, limit=None)
    practice_records = [
        r for r in all_pretests
        if _pretest_matches_kp(r, kp_id, kp["name"], kp_rows)
    ]
    practice_records.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
    practice_summary = build_practice_summary(practice_records)
    summary = dict(practice_summary)
    summary["knowledge_point_id"] = kp_id
    summary["knowledge_point_name"] = kp["name"]

    payload.update({
        "class_id": class_id,
        "course_id": course.get("id") or klass.get("course_id"),
        "student_id": student_id,
        "practice_records": practice_records,
        "practice_summary": summary,
        "teaching_suggestion": build_teaching_suggestion(
            payload.get("learning_state") or {},
            payload.get("prerequisite_diagnosis"),
            summary,
        ),
    })
    payload["sources"] = list(payload.get("sources") or []) + [
        "teaching.db: live_pretest_records（本班该生全部现场补测，仅教师授权视角可见）",
    ]
    return payload


__all__ = [
    "EVIDENCE_SCOPE_ALL_HISTORY",
    "EVIDENCE_SOURCES",
    "build_statistics_scope",
    "attempt_counts_in_mastery",
    "compute_latest_effective_ids",
    "serialize_evidence_attempt",
    "summarize_kp_attempt_breakdown",
    "summarize_kp_error_clinic",
    "count_mistake_questions",
    "build_learning_snapshot",
    "build_knowledge_point_state",
    "build_recommended_action",
    "build_practice_summary",
    "aggregate_practice_records",
    "build_teaching_suggestion",
    "get_student_practice_feedback_for_kp",
    "get_student_knowledge_point_evidence",
    "get_teacher_knowledge_point_evidence",
]
