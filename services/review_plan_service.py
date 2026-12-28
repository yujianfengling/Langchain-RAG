"""讲评方案与现场补测服务（融合扩展 2026-12-20）

设计原则：
- 全部数据来自真实业务库（`quiz_attempts` / `attempt_scoring_points` / `live_pretest_records`），
  不读取比赛演示 bundle、不依赖浏览器 localStorage；
- 教材出处关联走 `services.page_index` + `pdf_map.display_page()`（0 基转 1 基），绝不硬编码 B01-B08；
- 讲评方案遵循「预算取舍三段论」：优先讲评（budget 内）/ 暂缓讲评 / 补测观察（不占讲评预算）；
- 现场补测记录独立存于 `teaching.db: live_pretest_records`，**绝不写回**正式作业成绩表 `quiz_attempts`；
- 讲评方案可一键发布为真实补弱作业（`assignments.source_review_plan_id`），经 `assignment_service.publish`
  物化成学生端 `learning_tasks`，形成完整闭环。
"""

from __future__ import annotations

import json
from collections import defaultdict
from typing import Any, Dict, List, Optional

from services import class_analytics
from services import teaching_access as access
from services import teaching_data as td
from services.teaching_data import TeachingError
from utils.logger import logger

LIVE_EVIDENCE_LABELS = {
    "mid_wrong": "去括号/符号（现场）",
    "combine_wrong": "合并同类项（现场）",
    "transcription_wrong": "誊写/抄录（现场）",
    "final_wrong": "最终结果不等价（现场）",
    "manual": "待人工核对（现场）",
    "correct": "现场补测通过",
}


def find_textbook_sources(subject_id: str, keyword: str, limit: int = 3) -> List[Dict[str, Any]]:
    """通过 master 现有 page_index 检索课程教材出处（0 基页码转 display_page 1 基展示）。"""
    if not subject_id or not keyword:
        return []
    try:
        from services import page_index
        hits = page_index.search_pages(subject_id, keyword, top_k=limit)
        out: List[Dict[str, Any]] = []
        for h in hits or []:
            raw_page = h.get("page")
            if raw_page is None or isinstance(raw_page, bool) or raw_page == "":
                continue
            try:
                page_no = int(raw_page)
            except (TypeError, ValueError):
                continue
            if page_no < 1:
                continue
            out.append({
                "doc_id": h.get("doc_id"),
                "file_name": h.get("file_name"),
                "page": page_no - 1,  # 0 基（遵循 AGENTS.md §12 约定）
                "display_page": page_no,  # 1 基展示页码
                "snippet": str(h.get("snippet") or h.get("text") or "")[:160],
                "image_url": h.get("page_image_url"),
            })
        return out
    except Exception as e:
        logger.debug(f"page_index 教材出处查询跳过: {e}")
        return []


def _load_lost_scoring_points(attempt_ids: List[str]) -> Dict[str, List[Dict[str, Any]]]:
    if not attempt_ids:
        return {}
    from services.learning_data import _get_db
    conn = _get_db()
    try:
        marks = ",".join("?" for _ in attempt_ids)
        rows = conn.execute(
            f"""SELECT attempt_id, point_id, label, full_score, earned_score, ok, evidence
                FROM attempt_scoring_points
                WHERE attempt_id IN ({marks}) AND earned_score < full_score""",
            list(attempt_ids)).fetchall()
        out: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        for r in rows:
            out[r["attempt_id"]].append(dict(r))
        return out
    except Exception as e:
        logger.debug(f"读取评分点失分明细跳过: {e}")
        return {}
    finally:
        conn.close()


def generate_review_plan(
    user_id: str,
    class_id: str,
    *,
    assignment_id: Optional[str] = None,
    knowledge_points: Optional[List[str]] = None,
    strategy: str = "common",
    budget: int = 3,
    days: int = 30,
    include_live_evidence: bool = True,
    persist: bool = True,
) -> Dict[str, Any]:
    """生成并落库基于真实班级数据的三段论讲评方案。"""
    from services import auth_service, learning_data, quiz_service

    klass = access.require_class_teacher(user_id, class_id)
    course = td.get_course(klass["course_id"]) or {}
    subject_id = course.get("subject_id") or ""
    strategy = "pretest" if strategy == "pretest" else "common"
    try:
        budget = max(1, min(int(budget or 3), 10))
    except (TypeError, ValueError):
        budget = 3

    members = td.list_members(class_id, status="active")
    student_ids = [m["user_id"] for m in members]
    name_map: Dict[str, str] = {}
    for uid in student_ids:
        try:
            u = auth_service.get_user(uid) or {}
            name_map[uid] = u.get("display_name") or u.get("username") or uid
        except Exception:
            name_map[uid] = uid

    rng = class_analytics._range(days, None, None)
    a_scope = (
        class_analytics._assignment_scope_context(class_id, student_ids, assignment_id)
        if assignment_id else None
    )
    effective_student_ids = (
        list(a_scope["scoped_student_ids"]) if a_scope is not None else list(student_ids)
    )
    effective_student_set = set(effective_student_ids)
    raw = class_analytics._enrich_attempts(
        class_analytics._load_attempt_rows(
            effective_student_ids, subject_id, rng=rng, assignment_scope=a_scope))
    latest_all = class_analytics._latest_attempts_per_question(raw)
    kp_filter = {str(k).strip() for k in (knowledge_points or []) if str(k).strip()}

    # 筛选目标范围内的最新作答
    scoped_latest = [
        r for r in latest_all
        if not kp_filter or (r.get("knowledge_point_name") or "") in kp_filter
    ]
    lost_sp_map = _load_lost_scoring_points([r["id"] for r in scoped_latest])

    # 按题聚合失分事实
    by_q: Dict[str, Dict[str, Any]] = {}
    student_valid_count: Dict[str, int] = defaultdict(int)
    student_lost_count: Dict[str, int] = defaultdict(int)
    student_pending_count: Dict[str, int] = defaultdict(int)
    for r in scoped_latest:
        qid = r["question_id"]
        slot = by_q.setdefault(qid, {
            "question_id": qid,
            "knowledge_point_id": r.get("knowledge_point_id"),
            "knowledge_point_name": r.get("knowledge_point_name") or "未标注知识点",
            "lost_students": set(),
            "lost_point_count": 0,
            "lost_points": [],
            "earned_sum": 0.0,
            "full_sum": 0.0,
            "pending_students": set(),
            "answered_students": set(),
            "unlocated_losses": 0,
        })
        slot["answered_students"].add(r["user_id"])
        st = r["_result_status"]
        if st in (learning_data.RESULT_VALID_SCORE, learning_data.RESULT_VALID_ZERO):
            student_valid_count[r["user_id"]] += 1
            slot["earned_sum"] += float(r["_score"] or 0.0)
            slot["full_sum"] += float(r["_full_score"] or 1.0)
            if (r["_score"] or 0.0) < (r["_full_score"] or 1.0):
                student_lost_count[r["user_id"]] += 1
                slot["lost_students"].add(r["user_id"])
                pts = lost_sp_map.get(r["id"], [])
                if pts:
                    slot["lost_point_count"] += len(pts)
                    for p in pts:
                        slot["lost_points"].append({
                            "student_id": r["user_id"],
                            "student_name": name_map.get(r["user_id"], r["user_id"]),
                            "point_id": p["point_id"],
                            "label": p["label"],
                            "earned_score": p["earned_score"],
                            "full_score": p["full_score"],
                        })
                else:
                    slot["unlocated_losses"] += 1
        else:
            student_pending_count[r["user_id"]] += 1
            slot["pending_students"].add(r["user_id"])

    # 若指定作业，把未作答学生计入观察补测对象
    expected_qids = a_scope["question_ids"] if a_scope else list(by_q.keys())
    for qid in expected_qids:
        slot = by_q.get(qid)
        if slot is None:
            q_info = quiz_service.get_question_admin(qid) or {}
            kp_n = q_info.get("knowledge_point_name") or "未标注知识点"
            if kp_filter and kp_n not in kp_filter:
                continue
            slot = by_q.setdefault(qid, {
                "question_id": qid,
                "knowledge_point_id": q_info.get("knowledge_point_id"),
                "knowledge_point_name": kp_n,
                "lost_students": set(),
                "lost_point_count": 0,
                "lost_points": [],
                "earned_sum": 0.0,
                "full_sum": 0.0,
                "pending_students": set(),
                "answered_students": set(),
                "unlocated_losses": 0,
            })

    # 现场补测记录（仅影响方案排序/依据，不改写正式成绩）
    live_rows = td.list_live_pretest_records(class_id, limit=200) if include_live_evidence else []
    if a_scope is not None:
        live_rows = [lr for lr in live_rows if lr.get("student_id") in effective_student_set]
    live_by_kp: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for lr in live_rows:
        if kp_filter and (lr.get("knowledge_point_name") or "") not in kp_filter:
            continue
        live_by_kp[lr.get("knowledge_point_name") or ""].append(lr)

    # 证据不足学生（仅限当前范围有效学生：无有效作答或 < 2 题有效记录）
    low_evidence_students = [
        uid for uid in effective_student_ids
        if student_valid_count[uid] < 2
    ]

    _ALLOWED_TB_KEYS = ("doc_id", "file_name", "page", "display_page", "printed_page", "snippet")
    candidates: List[Dict[str, Any]] = []
    for qid, slot in by_q.items():
        q_pub = quiz_service.get_question_admin(qid) or {}
        tb_raw = q_pub.get("textbook_source_json")
        tb_src = None
        if isinstance(tb_raw, str) and tb_raw.strip():
            try:
                tb_src = json.loads(tb_raw)
            except (ValueError, TypeError):
                logger.debug(f"题目教材出处 JSON 解析失败，已跳过: qid={qid}")
                tb_src = None
        elif isinstance(tb_raw, dict):
            tb_src = tb_raw
        if isinstance(tb_src, dict):
            tb_src = {k: tb_src[k] for k in _ALLOWED_TB_KEYS if k in tb_src} or None
        else:
            tb_src = None
        if not tb_src:
            hits = find_textbook_sources(subject_id, slot["knowledge_point_name"], limit=1)
            tb_src = hits[0] if hits else None

        unobserved = [uid for uid in low_evidence_students if uid not in slot["answered_students"]]
        live_for_kp = live_by_kp.get(slot["knowledge_point_name"], [])
        live_wrong = [x for x in live_for_kp if x.get("judge_kind") not in ("correct", "manual")]
        score_rate = round(slot["earned_sum"] / slot["full_sum"], 4) if slot["full_sum"] > 0 else None
        candidates.append({
            "question_id": qid,
            "stem": q_pub.get("stem") or qid,
            "question_type": q_pub.get("question_type"),
            "knowledge_point_id": slot["knowledge_point_id"],
            "knowledge_point": slot["knowledge_point_name"],
            "full_score": float(q_pub.get("full_score") or 1.0),
            "lost_student_count": len(slot["lost_students"]),
            "lost_students": [
                {"user_id": uid, "display_name": name_map.get(uid, uid)}
                for uid in sorted(slot["lost_students"])
            ],
            "lost_point_count": slot["lost_point_count"],
            "lost_points_sample": slot["lost_points"][:6],
            "unlocated_losses": slot["unlocated_losses"],
            "score_rate": score_rate,
            "pending_student_count": len(slot["pending_students"]),
            "unobserved_student_count": len(unobserved),
            "unobserved_students": [
                {"user_id": uid, "display_name": name_map.get(uid, uid)}
                for uid in unobserved
            ],
            "live_evidence_count": len(live_for_kp),
            "live_wrong_count": len(live_wrong),
            "textbook_source": tb_src,
        })

    # 策略排序
    if strategy == "common":
        ordered = sorted(
            candidates,
            key=lambda c: (
                -(c["lost_point_count"] + c["live_wrong_count"]),
                -c["lost_student_count"],
                c["score_rate"] if c["score_rate"] is not None else 2.0,
                c["question_id"],
            ),
        )
        strategy_label = "优先讲共性失分（可定位评分点 → 失分人数 → 低得分率）"
    else:
        ordered = sorted(
            candidates,
            key=lambda c: (
                -(c["unobserved_student_count"] + c["pending_student_count"]),
                -c["lost_student_count"],
                c["question_id"],
            ),
        )
        strategy_label = "优先补测证据不足学生（未测/待评分覆盖人数 → 失分人数）"

    # 仅保留有讲评或补测价值的题目进入优先区
    active_cands = [
        c for c in ordered
        if c["lost_student_count"] > 0 or c["pending_student_count"] > 0
        or c["live_wrong_count"] > 0 or (strategy == "pretest" and c["unobserved_student_count"] > 0)
    ]
    priority_items = active_cands[:budget]
    deferred_items = active_cands[budget:]

    for item in priority_items:
        reasons = []
        if item["lost_point_count"] > 0:
            reasons.append(f"可定位失分评分点 {item['lost_point_count']} 处")
        if item["lost_student_count"] > 0:
            reasons.append(f"失分学生 {item['lost_student_count']} 人")
        if item["live_wrong_count"] > 0:
            reasons.append(f"现场补测暴露问题 {item['live_wrong_count']} 次")
        if item["unobserved_student_count"] > 0 and strategy == "pretest":
            reasons.append(f"可补测证据不足学生 {item['unobserved_student_count']} 人")
        item["rationale"] = "；".join(reasons) if reasons else "建议课堂重点核对"

    for item in deferred_items:
        item["defer_reason"] = (
            f"超出本次讲评预算（{budget} 题）；失分 {item['lost_student_count']} 人，"
            "建议移入课后巩固练习或下节课机动时间。"
        )

    # 补测观察区（不占讲评题预算）
    observation_pretests = [
        {
            "user_id": uid,
            "display_name": name_map.get(uid, uid),
            "valid_question_count": student_valid_count[uid],
            "reason": "当前范围内有效作答不足 2 题，建议安排 5 分钟现场补测观察（不按 0 分处理）",
        }
        for uid in low_evidence_students
    ]

    # 对照基线（按失分人数简单排序，不做评分点定位、不附补测）
    naive_top = [
        {"question_id": c["question_id"], "knowledge_point": c["knowledge_point"],
         "lost_student_count": c["lost_student_count"]}
        for c in sorted(candidates, key=lambda x: (-x["lost_student_count"], x["question_id"]))[:budget]
    ]

    # 工作量透明计数（学生 × 题目 × 任务类型）
    lecture_task_count = sum(len(it["lost_students"]) for it in priority_items)
    pretest_task_count = len(observation_pretests)

    # 汇总推荐分层补弱目标学生（失分学生优先；满分且无失分/待评/未答优先题的学生绝不因题量<2被拉入补弱）
    target_reasons: Dict[str, List[str]] = defaultdict(list)
    unanswered_any_priority: set = set()
    for it in priority_items:
        kp_label = it.get("knowledge_point") or "重点题"
        for stu in it.get("lost_students") or []:
            uid = stu.get("user_id")
            if uid and kp_label not in target_reasons[uid]:
                target_reasons[uid].append(kp_label)
        for stu in it.get("unobserved_students") or []:
            uid = stu.get("user_id")
            if uid:
                unanswered_any_priority.add(uid)
    full_score_students = {
        uid for uid in effective_student_ids
        if student_valid_count[uid] > 0
        and student_lost_count[uid] == 0
        and student_pending_count[uid] == 0
        and uid not in unanswered_any_priority
    }
    for ob in observation_pretests:
        uid = ob.get("user_id")
        if not uid or uid in full_score_students:
            continue
        if strategy == "pretest" or uid in unanswered_any_priority:
            if "待补测观察" not in target_reasons[uid]:
                target_reasons[uid].append("待补测观察")
    recommended_target_students = [
        {
            "user_id": uid,
            "display_name": name_map.get(uid, uid),
            "reason": "、".join(reasons[:3]),
        }
        for uid, reasons in target_reasons.items()
    ]

    plan_payload: Dict[str, Any] = {
        "strategy": strategy,
        "strategy_label": strategy_label,
        "budget": budget,
        "range": rng,
        "assignment_id": assignment_id,
        "knowledge_points_filter": sorted(kp_filter),
        "live_evidence_included": include_live_evidence,
        "live_evidence_count": len(live_rows),
        "priority_items": priority_items,
        "deferred_items": deferred_items,
        "observation_pretests": observation_pretests,
        "recommended_target_students": recommended_target_students,
        "naive_comparison": naive_top,
        "workload": {
            "priority_questions": len(priority_items),
            "deferred_questions": len(deferred_items),
            "lecture_student_tasks": lecture_task_count,
            "pretest_observation_students": pretest_task_count,
            "note": "工作量按学生×题目×任务类型分别计数；观察项不是得分，不写回正式成绩。",
        },
        "enough_data": len(active_cands) > 0,
        "honest_note": (
            "本方案完全依据真实作答与现场补测记录生成；未录入评分点或教材出处的题目如实标空，不编造依据。"
            if active_cands else
            "当前范围内暂无失分或待评分作答，暂不生成讲评选题；可先发布测验或进行现场补测。"
        ),
    }

    if persist:
        saved = td.save_review_plan(
            klass["course_id"], class_id, user_id,
            assignment_id=assignment_id,
            knowledge_points=sorted(kp_filter),
            strategy=strategy,
            budget=budget,
            days=days,
            plan=plan_payload,
        )
        return saved
    return {"class_id": class_id, "course_id": klass["course_id"], "strategy": strategy,
            "budget": budget, "status": "preview", "plan": plan_payload}


def list_review_plans(user_id: str, class_id: str, limit: int = 20) -> List[Dict[str, Any]]:
    access.require_class_teacher(user_id, class_id)
    return td.list_review_plans(class_id, limit=limit)


def publish_review_plan_as_assignment(
    user_id: str,
    plan_id: str,
    *,
    title: Optional[str] = None,
    due_date: Optional[str] = None,
    estimated_minutes: int = 20,
    include_deferred: bool = False,
    target_student_ids: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """将讲评方案一键发布为真实补弱作业（支持全班派发或仅向失分/待补弱学生精准分层派发）。"""
    from services import assignment_service

    rp = td.get_review_plan(plan_id)
    if not rp:
        raise TeachingError("讲评方案不存在", "not_found")
    course = access.require_course_teacher(user_id, rp["course_id"])
    if rp.get("status") == "published" and rp.get("published_assignment_id"):
        existing = td.get_assignment(rp["published_assignment_id"])
        if existing:
            return {"review_plan": rp, "assignment": existing, "already_published": True}

    # 跨库恢复：若此前作业已发布成功但 mark_review_plan_published 失败，
    # 重试时直接关联既有已发布作业，不重复新建作业或学生任务。
    existing_by_plan = td.find_assignment_by_review_plan(plan_id)
    if existing_by_plan and existing_by_plan.get("status") in ("published", "closed"):
        updated_plan = td.mark_review_plan_published(plan_id, existing_by_plan["id"])
        return {
            "review_plan": updated_plan,
            "assignment": existing_by_plan,
            "already_published": True,
            "recovered": True,
        }

    plan_body = rp.get("plan") or {}
    items = list(plan_body.get("priority_items") or [])
    if include_deferred:
        items += list(plan_body.get("deferred_items") or [])
    qids = list(dict.fromkeys(it["question_id"] for it in items if it.get("question_id")))
    if not qids:
        raise TeachingError("讲评方案没有可发布的题目（请先积累作答证据）", "invalid_request")
    # 在创建草稿作业之前完成全部输入与在班目标生校验，避免生成孤儿草稿
    assignment_service._validate_due(due_date)
    try:
        est_minutes = 20 if estimated_minutes is None else int(estimated_minutes)
    except (TypeError, ValueError):
        raise TeachingError("预计时长必须是正整数分钟数", "invalid_request")
    if est_minutes <= 0 or est_minutes > 600:
        raise TeachingError("预计时长应在 1-600 分钟之间", "invalid_request")
    assignment_service._assert_questions_belong(course["subject_id"], qids)
    valid_targets = assignment_service.validate_target_students(
        rp["class_id"], target_student_ids)
    active_members = td.list_members(rp["class_id"], status="active")
    active_ids = {m["user_id"] for m in active_members}
    scoped_ids = (
        [sid for sid in valid_targets if sid in active_ids]
        if valid_targets is not None else [m["user_id"] for m in active_members]
    )
    if not scoped_ids:
        raise TeachingError("当前班级暂无可派发的在读目标学生，无法发布补弱作业", "invalid_request")
    kps = list(dict.fromkeys(
        it["knowledge_point"] for it in items
        if it.get("knowledge_point") and it["knowledge_point"] != "未标注知识点"
    ))
    final_title = (title or "").strip() or f"补弱巩固作业（{plan_body.get('strategy_label', '讲评方案')[:12]}）"
    scope_note = f"分层派发 {len(valid_targets)} 人。" if valid_targets else ""
    desc = (
        f"由讲评方案 {plan_id} 自动生成，覆盖知识点：{'、'.join(kps) or '综合薄弱点'}。"
        f"共 {len(qids)} 题，预计 {est_minutes} 分钟。{scope_note}"
    )
    if existing_by_plan and existing_by_plan.get("status") == "draft":
        existing_targets = existing_by_plan.get("target_student_ids")
        targets_changed = (
            (existing_targets is None) != (valid_targets is None)
            or (existing_targets is not None and set(existing_targets) != set(valid_targets))
        )
        existing_title = (existing_by_plan.get("title") or "").strip()
        existing_due = existing_by_plan.get("due_date") or None
        existing_est = int(existing_by_plan.get("estimated_minutes") or 0)
        existing_qids = list(existing_by_plan.get("question_ids") or [])
        params_changed = (
            targets_changed
            or existing_title != final_title
            or existing_due != (due_date or None)
            or existing_est != est_minutes
            or existing_qids != qids
        )
        if not params_changed:
            assignment = existing_by_plan
        else:
            from services import learning_service
            try:
                leftover = learning_service.count_teacher_tasks_for_assignment(existing_by_plan["id"])
            except Exception as check_err:
                logger.warning(
                    f"检查补弱草稿残留任务失败（拒绝静默覆盖）: assignment={existing_by_plan['id']} err={check_err}"
                )
                raise TeachingError(
                    "无法确认该讲评方案既有草稿作业的残留任务状态，已拒绝修改发布参数；"
                    "请稍后重试或联系管理员核对。",
                    "database_error",
                )
            if leftover > 0:
                raise TeachingError(
                    f"该讲评方案存在未完成发布的草稿作业（{existing_by_plan['id']}），"
                    f"且学习任务库中仍有 {leftover} 条关联残留任务；为避免派发范围与作业参数不一致，"
                    "拒绝静默修改或复用旧参数。请保持原参数重试恢复，或先核对清理残留任务后再调整参数发布。",
                    "conflict",
                )
            assignment = td.update_assignment_atomic(
                existing_by_plan["id"],
                fields={
                    "title": final_title,
                    "description": desc,
                    "due_date": due_date,
                    "knowledge_points_json": json.dumps(kps, ensure_ascii=False),
                    "estimated_minutes": est_minutes,
                    "target_student_ids_json": (
                        json.dumps(valid_targets, ensure_ascii=False)
                        if valid_targets is not None else None
                    ),
                },
                question_ids=qids,
            )
    else:
        assignment = td.create_assignment(
            course["id"], rp["class_id"], course["subject_id"], created_by=user_id,
            title=final_title, description=desc, assign_type="quiz",
            knowledge_points=kps, due_date=due_date,
            estimated_minutes=est_minutes,
            question_ids=qids,
            source_review_plan_id=plan_id,
            purpose="remedial",
            target_student_ids=valid_targets,
        )
    # 跨库边界说明：teaching.db 与 learning.db 无统一事务（非 2PC）；
    # 若发布失败，仅在确认 learning.db 中无残留任务时才删除刚创建的草稿作业，
    # 否则保留 draft 父记录（学生任务视图已屏蔽 draft 作业），便于安全重试恢复。
    try:
        pub_result = assignment_service.publish(user_id, assignment["id"])
    except Exception:
        try:
            from services import learning_service
            leftover = learning_service.count_teacher_tasks_for_assignment(assignment["id"])
            if leftover == 0:
                td.delete_assignment_draft(assignment["id"])
            else:
                logger.warning(
                    f"补弱作业发布失败且 learning.db 仍存在 {leftover} 条关联任务，保留草稿便于重试恢复: "
                    f"assignment={assignment['id']}"
                )
        except Exception as cleanup_err:
            logger.warning(
                f"补弱作业发布失败后检查/清理草稿失败（保留草稿防悬空）: id={assignment['id']} err={cleanup_err}"
            )
        raise
    updated_plan = td.mark_review_plan_published(plan_id, assignment["id"])
    td.audit(course["id"], user_id, "review_plan.publish", "review_plan", plan_id,
             {"assignment_id": assignment["id"], "question_count": len(qids)})
    return {
        "review_plan": updated_plan,
        "assignment": pub_result.get("assignment") or assignment,
        "publish_result": pub_result,
        "already_published": False,
    }


def record_live_pretest(
    user_id: str,
    class_id: str,
    *,
    student_id: str,
    judge_kind: str,
    assignment_id: Optional[str] = None,
    knowledge_point_id: Optional[str] = None,
    knowledge_point_name: Optional[str] = None,
    question_id: Optional[str] = None,
    original_question_id: Optional[str] = None,
    original_attempt_id: Optional[str] = None,
    intermediate_expr: str = "",
    combined_expr: str = "",
    final_expr: str = "",
    diffs: Optional[List[str]] = None,
    supports: str = "",
    follow_up: str = "",
) -> Dict[str, Any]:
    """保存一条现场补测记录（独立于正式成绩，不影响 quiz_attempts）。"""
    from services import learning_data, teacher_grading
    klass = access.require_class_teacher(user_id, class_id)
    teacher_grading._require_student_in_class(class_id, student_id)
    valid_kinds = set(LIVE_EVIDENCE_LABELS.keys())
    if judge_kind not in valid_kinds:
        raise TeachingError(f"不支持的补测判定类型：{judge_kind}", "invalid_request")
    course = td.get_course(klass["course_id"]) or {}
    subject_id = course.get("subject_id") or ""

    # ---- 知识点校验（契约 §5）：ID 必须属于本班课程学科；有有效 ID 时以规范名称为准 ----
    kp_rows = learning_data.list_knowledge_points(subject_id) if subject_id else []
    kp_by_id = {k["id"]: k for k in kp_rows if k.get("id")}
    if knowledge_point_id:
        kp = kp_by_id.get(knowledge_point_id)
        if not kp:
            raise TeachingError("知识点不存在或不属于本班课程学科", "invalid_request")
        knowledge_point_id = kp["id"]
        # 前端传来的可能是图谱节点 label 或子知识点别名，统一回写该 KP 的规范名称
        knowledge_point_name = kp["name"]
    elif knowledge_point_name:
        norm = learning_data.normalize_kp_name(knowledge_point_name)
        hits = [k for k in kp_rows
                if learning_data.normalize_kp_name(k["name"]) == norm]
        if not hits and subject_id:
            # 名称只匹配到别名也算唯一匹配（别名表对 subject + normalized_alias 唯一）
            conn = learning_data._get_db()
            try:
                alias_ids = {r["knowledge_point_id"] for r in conn.execute(
                    "SELECT knowledge_point_id, normalized_alias FROM knowledge_point_aliases "
                    "WHERE subject_id=?", (subject_id,)).fetchall()
                    if r["normalized_alias"] == norm}
            finally:
                conn.close()
            hits = [k for k in kp_rows if k["id"] in alias_ids]
        if len(hits) == 1:
            knowledge_point_id = hits[0]["id"]
            knowledge_point_name = hits[0]["name"]
        # 无匹配 / 同名多个：保留用户输入名称，不自动绑定 ID（作为未关联记录）

    # ---- assignment 必须属于本班 ----
    if assignment_id:
        assignment = td.get_assignment(assignment_id)
        if not assignment or assignment.get("class_id") != class_id:
            raise TeachingError("该作业不属于当前班级", "invalid_request")

    # ---- original_attempt_id 必须属于该学生且同课程学科 ----
    if original_attempt_id:
        conn = learning_data._get_db()
        try:
            learning_data.ensure_columns(conn, "quiz_attempts")
            original = conn.execute(
                "SELECT id, user_id, subject_id FROM quiz_attempts WHERE id=?",
                (original_attempt_id,)).fetchone()
        finally:
            conn.close()
        if not original:
            raise TeachingError("原始作答不存在", "invalid_request")
        if original["user_id"] != student_id:
            raise TeachingError("原始作答不属于该学生", "forbidden")
        if subject_id and original["subject_id"] != subject_id:
            raise TeachingError("原始作答不属于本班课程学科", "invalid_request")
    rec = td.create_live_pretest_record(
        course_id=klass["course_id"],
        class_id=class_id,
        teacher_id=user_id,
        student_id=student_id,
        assignment_id=assignment_id,
        knowledge_point_id=knowledge_point_id,
        knowledge_point_name=knowledge_point_name,
        question_id=question_id,
        original_question_id=original_question_id,
        original_attempt_id=original_attempt_id,
        intermediate_expr=(intermediate_expr or "").strip(),
        combined_expr=(combined_expr or "").strip(),
        final_expr=(final_expr or "").strip(),
        judge_kind=judge_kind,
        diffs=diffs or [],
        supports=(supports or "").strip(),
        follow_up=(follow_up or "").strip(),
    )
    return rec


def list_live_pretests(user_id: str, class_id: str, student_id: Optional[str] = None,
                       knowledge_point_id: Optional[str] = None) -> List[Dict[str, Any]]:
    access.require_class_teacher(user_id, class_id)
    return td.list_live_pretest_records(
        class_id, student_id=student_id, knowledge_point_id=knowledge_point_id, limit=100)


__all__ = [
    "LIVE_EVIDENCE_LABELS",
    "find_textbook_sources",
    "generate_review_plan",
    "list_review_plans",
    "publish_review_plan_as_assignment",
    "record_live_pretest",
    "list_live_pretests",
]
