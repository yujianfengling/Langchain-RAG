"""
学习画像与掌握度（阶段一修正版）

严格区分三类信息：

1. 学习行为（behavior）：看过 / 读过 / 完成了任务
   → 只累加行为计数与最近时间，**不影响掌握度**
2. 作答证据（evidence）：是否独立答对、作答次数、何时复测
   → 只有独立作答 / 复习重做计入证据；"看答案后再答"不计入独立证据
3. 掌握估计（mastery）：依据证据计算的**暂时判断**
   → 证据不足时给出"待评估"，不把默认数值包装成精确掌握率

规则集中在本模块顶部配置，便于解释与调整。
"""

from config.path_config import get_data_dir
import json
import os
import sqlite3
from datetime import date, datetime, timedelta
from typing import Dict, Any, List, Optional

from utils.logger import logger
from services.learning_data import (
    _now,
    _new_id,
    ensure_knowledge_point,
    GRADE_SELF_EVALUATED,
    MASTERY_PENDING,
    MASTERY_ESTIMATED,
)

# knowledge_mastery 位于用户画像库（user_agent.db），与学习闭环库分离
# 数据根目录统一来自 config.path_config（支持 EDU_DATA_DIR 覆盖）
_AGENT_DB = os.path.join(str(get_data_dir()), "user_agent.db")


def _get_db() -> sqlite3.Connection:
    """
    获取用户画像库连接（knowledge_mastery 所在库）。

    连接后立即补齐阶段一新增列与步骤幂等台账，保证历史库/隔离测试库
    都能拿到同一结构（不依赖应用启动顺序）。
    """
    os.makedirs(os.path.dirname(_AGENT_DB), exist_ok=True)
    conn = sqlite3.connect(_AGENT_DB)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA journal_mode=WAL")
    try:
        from services.learning_data import ensure_columns
        ensure_columns(conn, "knowledge_mastery")
        from services.idempotency import ensure_ledger
        ensure_ledger(conn)
        conn.commit()
    except Exception as e:  # 结构补齐失败不应让业务直接崩，交给后续 SQL 报错
        logger.warning(f"掌握度表结构补齐失败（继续尝试）: {e}")
    return conn

# ============ 掌握度规则（集中配置，可解释） ============
MASTERY_RULES = {
    # 加权拉普拉斯平滑：
    #   mastery = (加权正确 + PRIOR_CORRECT) / (加权证据 + PRIOR_TOTAL)
    # 权重：独立作答 1.0；复习重做 0.5（不是独立表现，只是"能重做对"）
    "prior_correct": 1.0,
    "prior_total": 2.0,
    "weight_independent": 1.0,
    "weight_review": 0.5,
    # 至少需要的独立证据数量，低于此值显示"待评估"
    "min_evidence": 1,
    "strong_threshold": 0.7,
    "weak_threshold": 0.4,
    # 只有独立作答计入"掌握"分子分母；复习重做按上面的权重折算
    "independent_kinds": ("independent",),
    "review_kinds": ("review",),
    # 看过答案后的作答、待自评/自评的作答：只留痕，不计证据
    "excluded_kinds": ("after_reveal",),
    "behavior_types": ("read", "review_read", "task_completed", "note_viewed"),
    # ---- 长期巩固（"一次答对 ≠ 长期掌握"）----
    # 需要至少这么多次独立答对，且最早/最晚答对间隔达到 min_span_days
    "consolidated_min_correct": 2,
    "consolidated_min_span_days": 1,
    # 或者独立答对次数达到该值即视为巩固（密集练习的兜底）
    "consolidated_fast_correct": 3,
}

# 巩固状态
CONSOLIDATION_UNVERIFIED = "unverified"   # 未巩固（缺少间隔复现）
CONSOLIDATION_CONSOLIDATED = "consolidated"  # 已巩固


class MasteryServiceError(Exception):
    def __init__(self, message: str, error_type: str = "unknown"):
        self.error_type = error_type
        self.message = message
        super().__init__(message)


def _ensure_row(conn: sqlite3.Connection, user_id: str, subject_id: str,
                kp_name: str, kp_id: Optional[str]) -> Optional[sqlite3.Row]:
    """确保掌握度行存在（不存在则以'待评估'创建）"""
    row = conn.execute(
        "SELECT * FROM knowledge_mastery WHERE user_id=? AND subject_id=? AND knowledge_point=?",
        (user_id, subject_id, kp_name)).fetchone()
    if row:
        # 回填知识点稳定 ID（历史数据可能缺失）
        if kp_id and not row["knowledge_point_id"]:
            conn.execute("UPDATE knowledge_mastery SET knowledge_point_id=? WHERE id=?",
                         (kp_id, row["id"]))
            conn.commit()
        return conn.execute("SELECT * FROM knowledge_mastery WHERE id=?", (row["id"],)).fetchone()

    now = _now()
    kp_id = kp_id or ensure_knowledge_point(subject_id, kp_name, source="mastery")
    conn.execute(
        """INSERT INTO knowledge_mastery
           (id, user_id, subject_id, knowledge_point, knowledge_point_id, mastery_level,
            test_count, correct_count, last_tested_at, created_at, updated_at,
            mastery_status, evidence_count, independent_correct_count,
            independent_wrong_count, mastery_reason, behavior_count,
            review_correct_count, review_wrong_count, excluded_count,
            consolidation_status, recheck_count)
           VALUES (?,?,?,?,?,NULL,0,0,NULL,?,?,?,0,0,0,?,0,0,0,0,?,0)""",
        (_new_id("km"), user_id, subject_id, kp_name, kp_id, now, now,
         MASTERY_PENDING, "尚无独立作答证据，待评估", CONSOLIDATION_UNVERIFIED))
    conn.commit()
    return conn.execute(
        "SELECT * FROM knowledge_mastery WHERE user_id=? AND subject_id=? AND knowledge_point=?",
        (user_id, subject_id, kp_name)).fetchone()


def ensure_point_tracked(user_id: str, subject_id: str, knowledge_point_name: str) -> Dict[str, Any]:
    """
    把知识点纳入学习范围（生成自测题/笔记时调用）。

    只创建"待评估"记录：mastery_level 保持 NULL、证据数为 0，
    不写入任何默认分数（避免伪造学情）。学生因此能看到
    "该知识点已进入学习范围，但尚未评估"。
    """
    if not user_id or not subject_id or not knowledge_point_name:
        return {"tracked": False, "reason": "缺少必要参数"}
    conn = _get_db()
    try:
        kp_id = ensure_knowledge_point(subject_id, knowledge_point_name, source="mastery")
        row = _ensure_row(conn, user_id, subject_id, knowledge_point_name, kp_id)
        return {"tracked": True, "knowledge_point_id": row["knowledge_point_id"],
                "mastery_status": row["mastery_status"], "mastery_level": row["mastery_level"]}
    except sqlite3.Error as e:
        logger.error(f"纳入学习范围失败: {e}", exc_info=True)
        raise MasteryServiceError("纳入学习范围失败", "database_error")
    finally:
        conn.close()


def record_behavior(
    user_id: str,
    subject_id: str,
    knowledge_point_name: str,
    behavior_type: str = "task_completed",
    source_id: Optional[str] = None,
) -> Dict[str, Any]:
    """
    记录学习行为（阅读/完成任务等）。

    重要：行为**不改变掌握度**，只累加行为计数，避免"读完即掌握"的误判。
    """
    if not user_id or not subject_id or not knowledge_point_name:
        return {"recorded": False, "reason": "缺少必要参数"}
    conn = _get_db()
    try:
        kp_id = ensure_knowledge_point(subject_id, knowledge_point_name, source="mastery")
        row = _ensure_row(conn, user_id, subject_id, knowledge_point_name, kp_id)
        conn.execute(
            """UPDATE knowledge_mastery
               SET behavior_count = COALESCE(behavior_count,0) + 1,
                   last_behavior_at = ?, updated_at = ?
               WHERE id = ?""",
            (_now(), _now(), row["id"]))
        conn.commit()
        logger.info(f"记录学习行为: user={user_id}, kp={knowledge_point_name}, type={behavior_type}")
        return {"recorded": True, "behavior_type": behavior_type, "source_id": source_id,
                "mastery_unchanged": True}
    except sqlite3.Error as e:
        logger.error(f"记录学习行为失败: {e}", exc_info=True)
        raise MasteryServiceError("记录学习行为失败", "database_error")
    finally:
        conn.close()


def _compute_level(ind_correct: int, ind_wrong: int,
                   rev_correct: int, rev_wrong: int) -> Optional[float]:
    """
    加权平滑估计（可解释）：

        mastery = (加权正确 + 1) / (加权证据 + 2)
        独立作答权重 1.0；复习重做权重 0.5

    只有独立证据时才返回数值；否则返回 None（待评估，不给默认分）。
    """
    if ind_correct + ind_wrong <= 0:
        return None
    w_ind = MASTERY_RULES["weight_independent"]
    w_rev = MASTERY_RULES["weight_review"]
    weighted_correct = ind_correct * w_ind + rev_correct * w_rev
    weighted_evidence = (ind_correct + ind_wrong) * w_ind + (rev_correct + rev_wrong) * w_rev
    return round(
        (weighted_correct + MASTERY_RULES["prior_correct"])
        / (weighted_evidence + MASTERY_RULES["prior_total"]), 4)


def _span_days(first_iso: Optional[str], last_iso: Optional[str]) -> Optional[int]:
    """两次时间点的间隔天数（无法解析返回 None）"""
    if not first_iso or not last_iso:
        return None
    from datetime import datetime
    try:
        a = datetime.fromisoformat(str(first_iso)[:19])
        b = datetime.fromisoformat(str(last_iso)[:19])
    except ValueError:
        return None
    return abs((b - a).days)


def is_spaced_consolidation(first_correct_at: Optional[str],
                           last_correct_at: Optional[str],
                           min_span_days: Optional[int] = None) -> bool:
    """
    是否"跨天间隔复现"（2026-10-05）。

    长期掌握只认跨天复现；同一段时间内连续答对（存储层的 fast path 也会把
    consolidation_status 标成 consolidated）不足以判定长期掌握，也不应据此
    跳过延后复测。教学策略、Agent 与复习调度统一用本函数判"真正巩固"。
    """
    days = _span_days(first_correct_at, last_correct_at)
    if days is None:
        return False
    floor = (MASTERY_RULES["consolidated_min_span_days"]
             if min_span_days is None else min_span_days)
    return days >= floor


def _consolidation(ind_correct: int, first_correct_at: Optional[str],
                   last_correct_at: Optional[str]) -> str:
    """
    长期巩固判定：**一次独立答对不等于长期掌握**，需要间隔复现。

    - 独立答对次数 >= consolidated_fast_correct → 已巩固
    - 或 独立答对 >= consolidated_min_correct 且 最早/最晚答对间隔 >= consolidated_min_span_days
    - 否则 unverified（未巩固）
    """
    if ind_correct >= MASTERY_RULES["consolidated_fast_correct"]:
        return CONSOLIDATION_CONSOLIDATED
    if ind_correct >= MASTERY_RULES["consolidated_min_correct"]:
        span = _span_days(first_correct_at, last_correct_at)
        if span is not None and span >= MASTERY_RULES["consolidated_min_span_days"]:
            return CONSOLIDATION_CONSOLIDATED
    return CONSOLIDATION_UNVERIFIED


def _mastery_reason(ind_correct: int, ind_wrong: int, rev_correct: int, rev_wrong: int,
                    excluded: int, behavior_count: int, consolidation: str) -> str:
    """
    掌握度理由文案。

    **增量记录（record_evidence）与重算（rebuild_point_from_attempts）共用**，
    避免两处各写一份、日后悄悄漂移——这类"两份文案不一致"正是最难查的问题。
    """
    return (
        f"掌握估计（暂估值，非长期掌握结论）：基于 {ind_correct + ind_wrong} 次独立作答"
        f"（对 {ind_correct} / 错 {ind_wrong}）"
        + (f"，另有复习重做 对 {rev_correct} / 错 {rev_wrong}（按 0.5 权重折算）"
           if (rev_correct + rev_wrong) else "")
        + (f"；已排除 {excluded} 次（看过答案后作答/自评）" if excluded else "")
        + f"；学习行为 {behavior_count} 次不计入掌握度"
        + ("；已通过间隔复现，判定为已巩固"
           if consolidation == CONSOLIDATION_CONSOLIDATED
           else "；尚缺间隔复现，暂不认定为长期掌握")
    )




# ============ 可计入资格 / 最新有效证据选择（P1-1 返工，唯一来源） ============

def _truthy_correct(value: Any) -> bool:
    if value is None or value == "":
        return False
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "false", "no")
    return bool(value)


def is_countable_mastery_attempt(
    attempt_kind: Optional[str],
    is_correct: Any,
    grade_status: Optional[str] = None,
) -> bool:
    """作答是否具备计入「最新有效证据」的资格（mastery_service 与 learning_evidence 共用）。

    先判资格、再按 (attempt_no,rowid) 取每题最新：
    - is_correct 为空（待评分）→ 不可计入；
    - after_reveal 等 excluded 性质（只看答案后的作答）→ 不可计入；
    - 自评「答对」不采信（单向从严）→ 不可计入；
    - 自评「答错」采信、有效零分、independent / review 权重照旧 → 可计入。
    """
    if is_correct is None or is_correct == "":
        return False
    kind = attempt_kind or "independent"
    if (kind not in MASTERY_RULES["independent_kinds"]
            and kind not in MASTERY_RULES["review_kinds"]):
        return False
    if grade_status == GRADE_SELF_EVALUATED and _truthy_correct(is_correct):
        return False
    return True


def _attempt_field(row: Any, key: str) -> Any:
    """兼容 dict 与 sqlite3.Row 的字段读取（缺失返回 None）。"""
    if isinstance(row, dict):
        return row.get(key)
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        return None


def latest_countable_attempts(rows: Any) -> List[Any]:
    """选择独立证据锚点与每题最新一条有效复习，供所有 latest 视图共用。

    不可计入的 after_reveal / 自评对 / 待评分先排除。独立作答是能力证据，
    不会被后续 review 顶掉；普通复习只反映当前表现，每题最多选择一条，
    因而连续重练既不会刷分，也不会无限累罚。
    """
    anchors: List[Any] = []
    latest_reviews: Dict[str, Any] = {}
    for r in rows or []:
        kind = _attempt_field(r, "attempt_kind")
        is_correct = _attempt_field(r, "is_correct")
        grade = _attempt_field(r, "grade_status")
        if not is_countable_mastery_attempt(kind, is_correct, grade):
            continue
        kind = kind or "independent"
        if kind in MASTERY_RULES["independent_kinds"]:
            anchors.append(r)
            continue
        qid = _attempt_field(r, "question_id")
        if qid is None or qid == "":
            rid = _attempt_field(r, "id")
            qid = ("row_%s" % rid) if rid else ("row_%d" % (len(latest_reviews) + 1))
        key = (int(_attempt_field(r, "attempt_no") or 0),
               int(_attempt_field(r, "_rowid") or 0))
        prev = latest_reviews.get(qid)
        if prev is None or key >= prev[0]:
            latest_reviews[qid] = (key, r)
    return anchors + [v[1] for v in latest_reviews.values()]


def record_evidence(
    user_id: str,
    subject_id: str,
    knowledge_point_name: str,
    is_correct: bool,
    attempt_kind: str = "independent",
    source_attempt_id: Optional[str] = None,
) -> Dict[str, Any]:
    """
    记录作答证据并重算掌握估计。

    证据口径（阶段一补验修正）：

    | 作答性质     | 掌握估计 | 说明 |
    |---|---|---|
    | independent  | 权重 1.0 | 首次独立作答，唯一的"独立证据" |
    | review       | 权重 0.5 | 复习重做：能做对，但不是独立表现 |
    | after_reveal | 不计入   | 看过答案后作答，只留痕 |
    | 待自评/自评  | 不计入   | 自评不冒充客观判分（由调用方不传证据） |

    幂等：以 source_attempt_id 记账（同一作答重复记录直接跳过，
    保证事件重试不会重复累加掌握度）。

    Returns:
        {"counted", "mastery_status", "mastery_level", "consolidation_status",
         "evidence_count", "reason", "already_counted"(可选)}
    """
    if not user_id or not subject_id or not knowledge_point_name:
        return {"counted": False, "reason": "缺少必要参数"}

    countable = is_countable_mastery_attempt(attempt_kind, is_correct)
    independent = countable and attempt_kind in MASTERY_RULES["independent_kinds"]
    conn = _get_db()
    try:
        kp_id = ensure_knowledge_point(subject_id, knowledge_point_name, source="mastery")
        row = _ensure_row(conn, user_id, subject_id, knowledge_point_name, kp_id)
        now = _now()

        # ---- 步骤级幂等：同一作答只计一次（跨库重试安全） ----
        if source_attempt_id:
            from services.idempotency import begin_step
            if not begin_step(conn, "mastery.record_evidence",
                              f"{user_id}:{source_attempt_id}", created_at=now):
                conn.rollback()
                # 重试/重复投递：不重复累加增量，但必须按当前作答记录重算校准。
                # 否则首次调用若已在增量提交后、rebuild 前失败，重试将永远停在
                # 增量脏值（而非 latest_view 口径）。
                reconciled = rebuild_point_from_attempts(
                    user_id, subject_id, knowledge_point_name)
                if reconciled.get("rebuilt"):
                    return {"counted": False, "already_counted": True,
                            "reason": "该作答已计入掌握证据；已按当前作答记录重算校准",
                            "mastery_status": reconciled["mastery_status"],
                            "mastery_level": reconciled["mastery_level"],
                            "consolidation_status": reconciled["consolidation_status"],
                            "consolidated": reconciled["consolidation_status"] == CONSOLIDATION_CONSOLIDATED,
                            "evidence_count": reconciled["evidence_count"],
                            "independent_correct": reconciled["independent_correct"],
                            "independent_wrong": reconciled["independent_wrong"],
                            "review_correct": reconciled["review_correct"],
                            "review_wrong": reconciled["review_wrong"],
                            "excluded_count": reconciled["excluded_count"],
                            "reason": reconciled["reason"]}
                return {"counted": False, "already_counted": True,
                        "reason": "该作答已计入掌握证据，跳过重复累加",
                        "mastery_status": row["mastery_status"],
                        "mastery_level": row["mastery_level"]}

        behavior_count = row["behavior_count"] or 0
        evidence_count = row["evidence_count"] or 0
        ind_correct = row["independent_correct_count"] or 0
        ind_wrong = row["independent_wrong_count"] or 0
        rev_correct = row["review_correct_count"] or 0
        rev_wrong = row["review_wrong_count"] or 0
        excluded = row["excluded_count"] or 0
        first_correct_at = row["first_correct_at"]
        last_correct_at = row["last_correct_at"]

        if not countable:
            # 看过答案 / 待自评：只留痕，不计任何掌握证据
            excluded += 1
            reason = (f"本次作答（{attempt_kind}）不计入掌握证据："
                      f"已排除 {excluded} 次；独立证据仍为 {ind_correct + ind_wrong} 次")
            conn.execute(
                """UPDATE knowledge_mastery
                   SET excluded_count=?, mastery_reason=?, updated_at=?
                   WHERE id=?""",
                (excluded, reason, now, row["id"]))
            conn.commit()
            return {"counted": False, "mastery_status": row["mastery_status"],
                    "mastery_level": row["mastery_level"],
                    "consolidation_status": row["consolidation_status"],
                    "excluded_count": excluded, "reason": reason}

        if independent:
            evidence_count += 1
            if is_correct:
                ind_correct += 1
                last_correct_at = now
                if not first_correct_at:
                    first_correct_at = now
            else:
                ind_wrong += 1
        else:
            if is_correct:
                rev_correct += 1
            else:
                rev_wrong += 1

        level = _compute_level(ind_correct, ind_wrong, rev_correct, rev_wrong)
        status = MASTERY_ESTIMATED if level is not None else MASTERY_PENDING
        consolidation = _consolidation(ind_correct, first_correct_at, last_correct_at)

        reason = _mastery_reason(ind_correct, ind_wrong, rev_correct, rev_wrong,
                                 excluded, behavior_count, consolidation)

        conn.execute(
            """UPDATE knowledge_mastery
               SET mastery_level=?, mastery_status=?, evidence_count=?,
                   independent_correct_count=?, independent_wrong_count=?,
                   review_correct_count=?, review_wrong_count=?, excluded_count=?,
                   first_correct_at=?, last_correct_at=?, consolidation_status=?,
                   test_count=?, correct_count=?, last_tested_at=?, last_evidence_at=?,
                   mastery_reason=?, updated_at=?
               WHERE id=?""",
            (level, status, evidence_count,
             ind_correct, ind_wrong, rev_correct, rev_wrong, excluded,
             first_correct_at, last_correct_at, consolidation,
             evidence_count, ind_correct, now, now, reason, now, row["id"]))
        conn.commit()
        result = {"counted": True, "mastery_status": status, "mastery_level": level,
                "consolidation_status": consolidation,
                "consolidated": consolidation == CONSOLIDATION_CONSOLIDATED,
                "evidence_count": evidence_count,
                "independent_correct": ind_correct, "independent_wrong": ind_wrong,
                "review_correct": rev_correct, "review_wrong": rev_wrong,
                "excluded_count": excluded,
                "recheck_count": row["recheck_count"] if "recheck_count" in row.keys() else 0,
                "reason": reason, "source_attempt_id": source_attempt_id}
        # 真实作答已有 question_id / attempt_no，可立即按统一 latest 口径物化；
        # 没有对应作答行的旧调用保留增量汇总，由 rebuild 的兼容分支读取。
        rebuilt = rebuild_point_from_attempts(user_id, subject_id, knowledge_point_name)
        if rebuilt.get("rebuilt"):
            result.update({
                "mastery_status": rebuilt["mastery_status"],
                "mastery_level": rebuilt["mastery_level"],
                "consolidation_status": rebuilt["consolidation_status"],
                "consolidated": rebuilt["consolidation_status"] == CONSOLIDATION_CONSOLIDATED,
                "evidence_count": rebuilt["evidence_count"],
                "independent_correct": rebuilt["independent_correct"],
                "independent_wrong": rebuilt["independent_wrong"],
                "review_correct": rebuilt["review_correct"],
                "review_wrong": rebuilt["review_wrong"],
                "excluded_count": rebuilt["excluded_count"],
                "reason": rebuilt["reason"],
            })
        logger.info(f"记录作答证据: user={user_id}, kp={knowledge_point_name}, "
                    f"correct={is_correct}, kind={attempt_kind}, level={result['mastery_level']}, "
                    f"consolidation={result['consolidation_status']}")
        return result
    except sqlite3.Error as e:
        try:
            conn.rollback()
        except sqlite3.Error:
            pass
        logger.error(f"记录作答证据失败: {e}", exc_info=True)
        raise MasteryServiceError("记录作答证据失败", "database_error")
    finally:
        conn.close()


def rebuild_point_from_attempts(
    user_id: str,
    subject_id: str,
    knowledge_point_name: str,
) -> Dict[str, Any]:
    """
    按"作答记录的当前事实"重算某知识点的掌握聚合（2026-10-02）。

    为什么需要：record_evidence 是**增量累加**、按 attempt_id 幂等，没有撤销接口。
    一旦某次作答的判定被事后修正（例如学生用「我答错了」覆盖 AI 的判分），
    聚合值就与实际作答记录长期不一致，而且没有任何办法修正——掌握度会一直
    显示一个已被推翻的结论。

    这个函数把该知识点的证据**从原始作答重放一遍**，让聚合重新与事实对齐。
    口径与 record_evidence 严格一致（同一套 MASTERY_RULES）：
    - 只重放 is_correct 非空的作答——这正是会触发 record_evidence 的那些；
    - independent 计独立证据；review 计复习证据；其余（after_reveal）计 excluded；
    - **不动 behavior_count**（学习行为不来自作答，重算不该抹掉它）。

    Returns:
        {"rebuilt": bool, "reason": str, ...重算后的关键计数}
    """
    if not user_id or not subject_id or not knowledge_point_name:
        return {"rebuilt": False, "reason": "缺少必要参数"}

    conn = _get_db()
    try:
        kp_id = ensure_knowledge_point(subject_id, knowledge_point_name, source="mastery")
        row = _ensure_row(conn, user_id, subject_id, knowledge_point_name, kp_id)
        if not row:
            return {"rebuilt": False, "reason": "掌握度行不存在且无法创建"}

        # 注意库分离：quiz_attempts 在学习闭环库，knowledge_mastery 在用户画像库，
        # 必须各取各的连接（这里曾经写成用画像库连接查作答，直接 no such table）。
        from services import learning_data as _learning_data
        lconn = _learning_data._get_db()
        try:
            if kp_id:
                attempts = lconn.execute(
                    """SELECT rowid AS _rowid, id, question_id, attempt_no,
                              attempt_kind, is_correct, grade_status, created_at
                       FROM quiz_attempts
                       WHERE user_id=? AND subject_id=?
                         AND (knowledge_point_id=?
                              OR ((knowledge_point_id IS NULL OR knowledge_point_id='')
                                  AND knowledge_point_name=?))
                       ORDER BY attempt_no ASC, rowid ASC""",
                    (user_id, subject_id, kp_id, knowledge_point_name)).fetchall()
            else:
                attempts = lconn.execute(
                    """SELECT rowid AS _rowid, id, question_id, attempt_no,
                              attempt_kind, is_correct, grade_status, created_at
                       FROM quiz_attempts
                       WHERE user_id=? AND subject_id=?
                         AND knowledge_point_name=?
                       ORDER BY attempt_no ASC, rowid ASC""",
                    (user_id, subject_id, knowledge_point_name)).fetchall()
        finally:
            lconn.close()

        judged_attempts = [a for a in attempts
                           if _attempt_field(a, "is_correct") is not None
                           and _attempt_field(a, "is_correct") != ""]
        if attempts:
            # 有源作答行就必须以当前资格重算；即使全部 pending / excluded，
            # 也不能把此前的分数当成仍然有效。只有完全无源行才走旧汇总兼容。
            view = build_latest_view_from_rows(judged_attempts)
            ind_correct = view["latest_independent_correct"]
            ind_wrong = view["latest_independent_wrong"]
            rev_correct = view["latest_review_correct"]
            rev_wrong = view["latest_review_wrong"]
            evidence_count = view["latest_evidence_count"]
            first_correct_at = view["latest_first_correct_at"]
            last_correct_at = view["latest_last_correct_at"]
            last_eligible_at = view["latest_last_evidence_at"]
            level = view["latest_mastery_level"]
            # 仅「已判分但不可计入」的 after_reveal / 自评答对计入 excluded；
            # 待评分/未作答不是"被排除的证据"，只在 source_attempt_count 中披露。
            excluded = view["latest_excluded_count"]
        else:
            # 早期调用允许只写 knowledge_mastery 而没有 quiz_attempts。
            # 没有可重放记录时保留这份旧汇总；新行本身即为 pending，不伪造分数。
            ind_correct = row["independent_correct_count"] or 0
            ind_wrong = row["independent_wrong_count"] or 0
            rev_correct = row["review_correct_count"] or 0
            rev_wrong = row["review_wrong_count"] or 0
            excluded = row["excluded_count"] or 0
            evidence_count = row["evidence_count"] or 0
            first_correct_at = row["first_correct_at"]
            last_correct_at = row["last_correct_at"]
            last_eligible_at = row["last_evidence_at"]
            level = row["mastery_level"]
        status = MASTERY_ESTIMATED if level is not None else MASTERY_PENDING
        consolidation = _consolidation(ind_correct, first_correct_at, last_correct_at)
        behavior_count = row["behavior_count"] or 0
        now = _now()
        reason = _mastery_reason(ind_correct, ind_wrong, rev_correct, rev_wrong,
                                 excluded, behavior_count, consolidation)

        conn.execute(
            """UPDATE knowledge_mastery
               SET mastery_level=?, mastery_status=?, evidence_count=?,
                   independent_correct_count=?, independent_wrong_count=?,
                   review_correct_count=?, review_wrong_count=?, excluded_count=?,
                   first_correct_at=?, last_correct_at=?, consolidation_status=?,
                   test_count=?, correct_count=?, last_tested_at=?, last_evidence_at=?,
                   mastery_reason=?, updated_at=?
               WHERE id=?""",
            (level, status, evidence_count,
             ind_correct, ind_wrong, rev_correct, rev_wrong, excluded,
             first_correct_at, last_correct_at, consolidation,
             evidence_count, ind_correct, now, last_eligible_at, reason, now, row["id"]))
        conn.commit()
        logger.info(f"按作答记录重算掌握度: user={user_id}, kp={knowledge_point_name}, "
                    f"attempts={len(attempts)}, level={level}, consolidation={consolidation}")
        return {
            "rebuilt": True,
            "attempts_replayed": len(judged_attempts),
            "source_attempt_count": len(attempts),
            "mastery_status": status, "mastery_level": level,
            "consolidation_status": consolidation,
            "evidence_count": evidence_count,
            "independent_correct": ind_correct, "independent_wrong": ind_wrong,
            "review_correct": rev_correct, "review_wrong": rev_wrong,
            "excluded_count": excluded, "reason": reason,
        }
    except sqlite3.Error as e:
        try:
            conn.rollback()
        except sqlite3.Error:
            pass
        logger.error(f"重算掌握度失败: {e}", exc_info=True)
        raise MasteryServiceError("重算掌握度失败", "database_error")
    finally:
        conn.close()


def mark_recheck_scheduled(user_id: str, subject_id: str,
                           knowledge_point_name: str) -> Dict[str, Any]:
    """
    记录"已为该知识点安排一次延后复测"（用于上限控制与可解释性）。

    只累加计数，不改变掌握估计。
    """
    if not user_id or not subject_id or not knowledge_point_name:
        return {"updated": False, "reason": "缺少必要参数"}
    conn = _get_db()
    try:
        kp_id = ensure_knowledge_point(subject_id, knowledge_point_name, source="mastery")
        row = _ensure_row(conn, user_id, subject_id, knowledge_point_name, kp_id)
        count = (row["recheck_count"] or 0) + 1
        conn.execute(
            """UPDATE knowledge_mastery
               SET recheck_count=?, mastery_reason=?, updated_at=? WHERE id=?""",
            (count,
             f"{row['mastery_reason'] or ''}；已安排第 {count} 次延后复测".strip("；"),
             _now(), row["id"]))
        conn.commit()
        return {"updated": True, "recheck_count": count}
    except sqlite3.Error as e:
        logger.warning(f"记录延后复测次数失败（不影响复测任务）: {e}")
        return {"updated": False, "reason": str(e)}
    finally:
        conn.close()


def build_latest_view_from_rows(rows: Any) -> Dict[str, Any]:
    """从同一知识点的作答行计算 latest 有效证据视图（唯一纯计算实现）。

    行来自 SQLite（attempt_no,rowid 排序）或 list_attempts 等 dict；本函数只读不写库：
    - 先过滤可计入资格，再保留独立锚点与每题最新一条有效 review；
    - history_* 统计全部已判分作答（含 after_reveal），仅用于历史趋势；
    - latest_* 与 latest_last_evidence_at / first/last_correct_at 只来自最新有效作答。
    """
    rows = list(rows or [])
    history_attempt = history_wrong = history_correct = 0
    latest_excluded_count = 0
    judged = []
    for r in rows:
        is_correct = _attempt_field(r, "is_correct")
        if is_correct is None or is_correct == "":
            continue
        judged.append(r)
        history_attempt += 1
        if _truthy_correct(is_correct):
            history_correct += 1
        else:
            history_wrong += 1
        if not is_countable_mastery_attempt(
            _attempt_field(r, "attempt_kind"),
            is_correct,
            _attempt_field(r, "grade_status"),
        ):
            latest_excluded_count += 1

    # 先过滤可计入资格，再每题最新（与 learning_evidence.latest_effective 同一选择函数）
    latest = latest_countable_attempts(judged)

    ind_correct = ind_wrong = rev_correct = rev_wrong = 0
    latest_first_correct_at = latest_last_correct_at = None
    latest_last_evidence_at = None
    for r in latest:
        kind = _attempt_field(r, "attempt_kind") or "independent"
        correct = _truthy_correct(_attempt_field(r, "is_correct"))
        at = _attempt_field(r, "created_at")
        if at and (latest_last_evidence_at is None or at > latest_last_evidence_at):
            latest_last_evidence_at = at
        if kind in MASTERY_RULES["independent_kinds"]:
            if correct:
                ind_correct += 1
                if at:
                    if latest_first_correct_at is None or at < latest_first_correct_at:
                        latest_first_correct_at = at
                    if latest_last_correct_at is None or at > latest_last_correct_at:
                        latest_last_correct_at = at
            else:
                ind_wrong += 1
        else:  # 可计入且非独立 → review（资格判定已排除其余类型）
            if correct:
                rev_correct += 1
            else:
                rev_wrong += 1

    latest_level = _compute_level(ind_correct, ind_wrong, rev_correct, rev_wrong)
    # 最新一次复习答错时，不能仍宣称"已跨天巩固/间隔复测已满足"（独立锚点结果
    # 仍保留在 independent_* 计数中，可由后续复习答对恢复最新表现）。
    review_failed = rev_wrong > 0
    latest_consolidated = (not review_failed) and _consolidation(
        ind_correct, latest_first_correct_at, latest_last_correct_at) == CONSOLIDATION_CONSOLIDATED
    latest_spaced = (not review_failed) and is_spaced_consolidation(
        latest_first_correct_at, latest_last_correct_at)
    return {
        "latest_mastery_level": latest_level,
        "latest_evidence_count": ind_correct + ind_wrong,
        "latest_independent_correct": ind_correct,
        "latest_independent_wrong": ind_wrong,
        "latest_review_correct": rev_correct,
        "latest_review_wrong": rev_wrong,
        "latest_excluded_count": latest_excluded_count,
        "latest_first_correct_at": latest_first_correct_at,
        "latest_last_correct_at": latest_last_correct_at,
        "latest_last_evidence_at": latest_last_evidence_at,
        "latest_consolidated": latest_consolidated,
        "latest_spaced_review": latest_spaced,
        "history_attempt_count": history_attempt,
        "history_wrong_count": history_wrong,
        "history_correct_count": history_correct,
        "source_attempt_count": len(rows),
        "basis": "独立作答锚点 + 每题最新一次有效复习（读取侧计算，不写库）",
    }


def _query_subject_attempt_rows(conn: Any, user_id: str, subject_id: str) -> List[Any]:
    """一次查询取出本学科全部已判分作答（批量 latest 的共享数据源）。"""
    return conn.execute(
        """SELECT rowid AS _rowid, question_id, knowledge_point_id, knowledge_point_name,
                  attempt_no, attempt_kind, is_correct, grade_status, created_at
           FROM quiz_attempts
           WHERE user_id=? AND subject_id=?
           ORDER BY attempt_no ASC, rowid ASC""",
        (user_id, subject_id)).fetchall()


def _rows_for_mastery_point(all_rows: Any, kp_id: Optional[str], kp_name: Optional[str]) -> List[Any]:
    """与 compute_latest_evidence_mastery 的 SQL 过滤完全一致：
    kp_id 精确匹配；仅旧行 kp_id 为空时允许完整名称精确回退；无 kp_id 时按完整名称。
    """
    name = str(kp_name or "")
    if kp_id:
        return [r for r in (all_rows or [])
                if _attempt_field(r, "knowledge_point_id") == kp_id
                or ((not _attempt_field(r, "knowledge_point_id"))
                    and _attempt_field(r, "knowledge_point_name") == name)]
    return [r for r in (all_rows or [])
            if _attempt_field(r, "knowledge_point_name") == name]


def compute_latest_evidence_mastery_batch(
    user_id: str,
    subject_id: str,
    specs: Any,
    *,
    rows: Any = None,
) -> List[Dict[str, Any]]:
    """按请求批量计算多个知识点的 latest 视图：一次 SELECT，结果与逐点函数逐字段一致。

    specs 为 [{"kp_id": ..., "kp_name": ...}]（亦兼容 knowledge_point_id/knowledge_point）；
    返回与 specs 顺序对齐的 latest 视图列表。调用方传入 rows 可复用已加载的作答行。
    """
    specs = list(specs or [])
    if not specs:
        return []
    if not user_id or not subject_id:
        return [build_latest_view_from_rows([]) for _ in specs]
    if rows is None:
        from services import learning_data as _ld
        conn = _ld._get_db()
        try:
            rows = _query_subject_attempt_rows(conn, user_id, subject_id)
        finally:
            conn.close()
    out: List[Dict[str, Any]] = []
    for spec in specs:
        kp_id = spec.get("kp_id") or spec.get("knowledge_point_id")
        kp_name = (spec.get("kp_name") or spec.get("knowledge_point")
                   or spec.get("name") or "")
        out.append(build_latest_view_from_rows(
            _rows_for_mastery_point(rows, kp_id, kp_name)))
    return out


def compute_latest_evidence_mastery(user_id: str, subject_id: str,
                                    knowledge_point_name: str,
                                    kp_id: Optional[str] = None) -> Dict[str, Any]:
    """读取侧口径：独立作答锚点 + 每题最新一次有效复习。

    只读、不写库、不改 schema。review 不替换独立锚点，每题只取最新一条有效 review；
    「单向从严」保持不变（学生自评答对不采信）。返回最新证据视图 + 历史累计，
    供界面并列展示"当前掌握 / 历史（用于复习与趋势）"。

    P1-1 返工：必须先过滤「可计入资格」（is_correct 为空 / after_reveal 等 excluded /
    自评答对），再在同一题的可计入作答里按 (attempt_no, rowid) 取最新；
    after_reveal 只进入 history 计数，不参与 latest、不更新 latest_last_evidence_at。
    P1-5：计算部分提取为纯函数 build_latest_view_from_rows，批量入口共用同一实现。
    """
    if not user_id or not subject_id or not knowledge_point_name:
        return build_latest_view_from_rows([])

    from services import learning_data as _ld
    conn = _ld._get_db()
    try:
        # 精确按知识点 ID 过滤；仅旧行 knowledge_point_id 为空时允许完整名称精确回退。
        if kp_id:
            rows = conn.execute(
                """SELECT rowid AS _rowid, question_id, attempt_no, attempt_kind,
                          is_correct, grade_status, created_at
                   FROM quiz_attempts
                   WHERE user_id=? AND subject_id=?
                     AND (knowledge_point_id=?
                          OR ((knowledge_point_id IS NULL OR knowledge_point_id='')
                              AND knowledge_point_name=?))
                   ORDER BY attempt_no ASC, rowid ASC""",
                (user_id, subject_id, kp_id, knowledge_point_name)).fetchall()
        else:
            rows = conn.execute(
                """SELECT rowid AS _rowid, question_id, attempt_no, attempt_kind,
                          is_correct, grade_status, created_at
                   FROM quiz_attempts
                   WHERE user_id=? AND subject_id=?
                     AND knowledge_point_name=?
                   ORDER BY attempt_no ASC, rowid ASC""",
                (user_id, subject_id, knowledge_point_name)).fetchall()
    finally:
        conn.close()
    return build_latest_view_from_rows(rows)


# ============ 统一展示判定（阶段一：档案 × 图谱唯一来源） ============
# 档案 stage 与图谱 status 是两个历史字段，但必须映射到同一 display_status、
# 同一判定与同一文案。其他模块（student_feedback / graph_bridge / class_analytics /
# learning_evidence）一律调用这里，禁止再复制阈值。

DISPLAY_UNASSESSED = "unassessed"
DISPLAY_WEAK = "weak"
DISPLAY_FORGETTING = "forgetting"
DISPLAY_DEVELOPING = "developing"
DISPLAY_MASTERED = "mastered"

DISPLAY_STATUS_LABELS: Dict[str, str] = {
    DISPLAY_UNASSESSED: "未评估",
    DISPLAY_WEAK: "优先巩固",
    DISPLAY_FORGETTING: "待复习",
    DISPLAY_DEVELOPING: "巩固中",
    DISPLAY_MASTERED: "已巩固",
}

# 档案 stage 兼容值 ↔ 统一 display_status
DISPLAY_STATUS_TO_STAGE: Dict[str, str] = {
    DISPLAY_UNASSESSED: "pending",
    DISPLAY_WEAK: "weak",
    DISPLAY_FORGETTING: "forgetting",
    DISPLAY_DEVELOPING: "developing",
    DISPLAY_MASTERED: "consolidated",
}
STAGE_TO_DISPLAY_STATUS: Dict[str, str] = {v: k for k, v in DISPLAY_STATUS_TO_STAGE.items()}

# 集中阈值（契约 §1：0.78 保持率 / 2 天内到期）
REVIEW_RETRIEVABILITY_THRESHOLD = 0.78
REVIEW_DUE_WITHIN_DAYS = 2
WEAK_MASTERY_THRESHOLD = 0.5
WEAK_WITH_WRONG_MASTERY_THRESHOLD = 0.65
MASTERED_MASTERY_THRESHOLD = 0.7

DEVELOPING_REASON = "近期表现良好，仍需间隔复测确认是否真正掌握。"


def _coerce_today(today: Any = None) -> date:
    if today is None:
        return date.today()
    if isinstance(today, datetime):
        return today.date()
    if isinstance(today, date):
        return today
    try:
        return date.fromisoformat(str(today)[:10])
    except (TypeError, ValueError):
        return date.today()


def _as_date(raw: Any) -> Optional[date]:
    if not raw:
        return None
    if isinstance(raw, datetime):
        return raw.date()
    if isinstance(raw, date):
        return raw
    try:
        return date.fromisoformat(str(raw)[:10])
    except (TypeError, ValueError):
        return None


def is_review_due(
    retrievability: Any,
    due_date: Any,
    mastery_level: Any,
    *,
    today: Any = None,
) -> bool:
    """集中判定「是否该复习」：保持率 < 0.78 或 2 天内（含逾期）到期。

    这是 0.78 / 2 天阈值的唯一来源；feedback、图谱 overlay、证据详情、
    学情规划均调用本函数，不允许各自再写一份比较。
    """
    today_d = _coerce_today(today)
    if retrievability is not None:
        try:
            if float(retrievability) < REVIEW_RETRIEVABILITY_THRESHOLD:
                return True
        except (TypeError, ValueError):
            pass
    due_d = _as_date(due_date)
    if due_d is not None:
        try:
            level_ok = mastery_level is None or float(mastery_level) >= WEAK_MASTERY_THRESHOLD
        except (TypeError, ValueError):
            level_ok = False
        if level_ok and due_d <= today_d + timedelta(days=REVIEW_DUE_WITHIN_DAYS):
            return True
    return False


def effective_learning_metrics(point: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """统一读取侧有效口径：latest_view 存在即使用，缺失才回退旧累计。

    latest_view 的 0.0 是合法掌握度（全错）；None 表示没有独立锚点、待评估，
    不能再回退累计视图制造一个分数。只有没有 latest_view 的旧数据才回退累计字段。
    返回契约 §1 要求的全部键。
    """
    point = point or {}
    latest = point.get("latest_view") or {}
    source_count = latest.get("source_attempt_count") if isinstance(latest, dict) else None
    try:
        has_source_rows = source_count is None or int(source_count or 0) > 0
    except (TypeError, ValueError):
        has_source_rows = True
    has_latest = (
        isinstance(latest, dict)
        and "latest_mastery_level" in latest
        and (latest.get("latest_mastery_level") is not None or has_source_rows)
    )
    if has_latest:
        raw_latest = latest.get("latest_mastery_level")
        lvl = float(raw_latest) if raw_latest is not None else None
        ev = int(latest.get("latest_evidence_count") or 0)
        correct = int(latest.get("latest_independent_correct") or 0)
        wrong = int(latest.get("latest_independent_wrong") or 0)
        review_correct = int(latest.get("latest_review_correct") or 0)
        review_wrong = int(latest.get("latest_review_wrong") or 0)
        excluded_count = int(latest.get("latest_excluded_count") or 0)
        has_times = ("latest_first_correct_at" in latest
                     or "latest_last_correct_at" in latest)
        if has_times:
            first = latest.get("latest_first_correct_at")
            last = latest.get("latest_last_correct_at")
        else:
            first = point.get("first_correct_at")
            last = point.get("last_correct_at")
        last_evidence = latest.get("latest_last_evidence_at")
        if last_evidence is None:
            last_evidence = point.get("last_evidence_at")
        if "latest_consolidated" in latest:
            consolidated = bool(latest.get("latest_consolidated"))
        elif has_times:
            consolidated = (
                _consolidation(correct, first, last) == CONSOLIDATION_CONSOLIDATED
            )
        else:
            consolidated = bool(point.get("consolidated")) or (
                point.get("consolidation_status") == CONSOLIDATION_CONSOLIDATED
            )
        if "latest_spaced_review" in latest:
            spaced = bool(latest.get("latest_spaced_review"))
        else:
            spaced = is_spaced_consolidation(first, last)
        return {
            "mastery_level": lvl,
            "evidence_count": ev,
            "correct_count": correct,
            "wrong_count": wrong,
            "review_correct_count": review_correct,
            "review_wrong_count": review_wrong,
            "excluded_count": excluded_count,
            "consolidated": consolidated,
            "spaced_review": spaced,
            "first_correct_at": first,
            "last_correct_at": last,
            "last_evidence_at": last_evidence,
            "source": "latest_view",
        }

    raw = point.get("mastery_level")
    lvl = float(raw) if raw is not None else None
    ev = int(point.get("evidence_count") or 0)
    correct = int(point.get("independent_correct_count") or 0)
    wrong = int(point.get("independent_wrong_count") or 0)
    review_correct = int(point.get("review_correct_count") or 0)
    review_wrong = int(point.get("review_wrong_count") or 0)
    excluded_count = int(point.get("excluded_count") or 0)
    first = point.get("first_correct_at")
    last = point.get("last_correct_at")
    if "consolidated" in point:
        consolidated = bool(point.get("consolidated"))
    elif "consolidation_status" in point:
        consolidated = point.get("consolidation_status") == CONSOLIDATION_CONSOLIDATED
    else:
        consolidated = _consolidation(correct, first, last) == CONSOLIDATION_CONSOLIDATED
    spaced = point.get("spaced_review")
    if spaced is None:
        spaced = is_spaced_consolidation(first, last)
    return {
        "mastery_level": lvl,
        "evidence_count": ev,
        "correct_count": correct,
        "wrong_count": wrong,
        "review_correct_count": review_correct,
        "review_wrong_count": review_wrong,
        "excluded_count": excluded_count,
        "consolidated": consolidated,
        "spaced_review": bool(spaced),
        "first_correct_at": first,
        "last_correct_at": last,
        "last_evidence_at": point.get("last_evidence_at"),
        "source": "cumulative",
    }


def _is_weak_metrics(mastery_level: Optional[float], wrong_count: int) -> bool:
    if mastery_level is None:
        return False
    return mastery_level < WEAK_MASTERY_THRESHOLD or (
        wrong_count > 0 and mastery_level < WEAK_WITH_WRONG_MASTERY_THRESHOLD
    )


def classify_learning_state(
    metrics: Optional[Dict[str, Any]],
    *,
    is_forgetting: bool = False,
    has_unassessed_children: bool = False,
    unassessed_children_count: int = 0,
) -> Dict[str, Any]:
    """把有效指标 + 遗忘信号 + 子项完整性统一分类为唯一 display_status。

    规则（契约 §1，档案与图谱共用）：
    - 无证据 → unassessed；
    - 薄弱（<0.5，或答错过且 <0.65）→ weak；
    - 遗忘信号 → forgetting；
    - 存在未评估子项 → developing（不得判已巩固，并在 status_reason 说明）；
    - 全部子项有证据、均跨天巩固且 ≥0.7 → mastered；
    - 其余 → developing（同日答对也必须在此，且给出「近期表现良好…」原因）。
    """
    metrics = metrics or {}
    if "latest_view" in metrics:
        metrics = effective_learning_metrics(metrics)
    lvl_raw = metrics.get("mastery_level")
    try:
        lvl = float(lvl_raw) if lvl_raw is not None else None
    except (TypeError, ValueError):
        lvl = None
    ev = int(metrics.get("evidence_count") or 0)
    wrong = int(metrics.get("wrong_count") or 0)
    review_wrong = int(metrics.get("review_wrong_count") or 0)
    consolidated = bool(metrics.get("consolidated"))
    spaced = bool(metrics.get("spaced_review"))
    try:
        unassessed = max(0, int(unassessed_children_count or 0))
    except (TypeError, ValueError):
        unassessed = 0
    has_unassessed = bool(has_unassessed_children or unassessed > 0)
    if has_unassessed and unassessed <= 0:
        unassessed = 1

    def _result(status: str, reason: str, long_term: bool = False) -> Dict[str, Any]:
        return {
            "display_status": status,
            "display_status_label": DISPLAY_STATUS_LABELS[status],
            "status_reason": reason,
            "long_term_confirmed": bool(long_term),
        }

    if lvl is None or ev <= 0:
        return _result(DISPLAY_UNASSESSED, "暂无独立作答证据，尚未评估。")
    if _is_weak_metrics(lvl, wrong + review_wrong):
        reason = (f"掌握估计 {round(lvl * 100)}%，独立答错 {wrong} 次，建议优先巩固基础。"
                  if wrong else
                  f"掌握估计 {round(lvl * 100)}%，最近复习答错 {review_wrong} 次，建议优先巩固基础。")
        return _result(
            DISPLAY_WEAK,
            reason,
        )
    if is_forgetting:
        return _result(
            DISPLAY_FORGETTING,
            "记忆保持率下降或已到复测期，建议及时复习巩固。",
        )
    if review_wrong:
        return _result(
            DISPLAY_DEVELOPING,
            f"最近复习仍有 {review_wrong} 次答错，掌握尚不稳定，建议继续巩固后再复测。",
        )
    if has_unassessed:
        return _result(
            DISPLAY_DEVELOPING,
            f"仍有 {unassessed} 个未评估子项，暂不判定为已巩固，请先完成相关检测。",
        )
    if lvl >= MASTERED_MASTERY_THRESHOLD and consolidated and spaced:
        return _result(
            DISPLAY_MASTERED,
            "已通过跨天间隔复测，长期掌握得到确认。",
            long_term=True,
        )
    if consolidated and spaced:
        return _result(
            DISPLAY_DEVELOPING,
            f"已通过间隔复测，但掌握估计 {round(lvl * 100)}% 仍有提升空间，建议变式练习。",
        )
    return _result(DISPLAY_DEVELOPING, DEVELOPING_REASON)


def get_mastery_row_for_point(
    user_id: str,
    subject_id: str,
    knowledge_point_id: Optional[str] = None,
    knowledge_point_name: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """只读读取单点 mastery 行（_row_to_mastery 结构，不含 latest_view）。

    P1-5 单点证据专用：不 list 全课、不创建任何行、不算 latest；无行返回 None。
    """
    conn = _get_db()
    try:
        row = None
        if knowledge_point_id:
            row = conn.execute(
                "SELECT * FROM knowledge_mastery WHERE user_id=? AND subject_id=? "
                "AND knowledge_point_id=?",
                (user_id, subject_id, knowledge_point_id)).fetchone()
        if row is None and knowledge_point_name:
            row = conn.execute(
                "SELECT * FROM knowledge_mastery WHERE user_id=? AND subject_id=? "
                "AND knowledge_point=?",
                (user_id, subject_id, knowledge_point_name)).fetchone()
        return _row_to_mastery(row) if row else None
    finally:
        conn.close()


def get_mastery(user_id: str, subject_id: str, knowledge_point_name: str) -> Dict[str, Any]:
    """获取单个知识点的掌握信息（无证据时明确返回待评估）"""
    conn = _get_db()
    try:
        row = conn.execute(
            "SELECT * FROM knowledge_mastery WHERE user_id=? AND subject_id=? AND knowledge_point=?",
            (user_id, subject_id, knowledge_point_name)).fetchone()
        if not row:
            kp_id = ensure_knowledge_point(subject_id, knowledge_point_name,
                                           source="mastery")
            _empty_view = compute_latest_evidence_mastery(
                user_id, subject_id, knowledge_point_name, kp_id=kp_id)
            return {
                "latest_view": _empty_view,
                "knowledge_point": knowledge_point_name,
                "knowledge_point_id": kp_id,
                "mastery_status": MASTERY_PENDING,
                "mastery_level": None,
                "evidence_count": 0,
                "independent_correct_count": 0,
                "independent_wrong_count": 0,
                "behavior_count": 0,
                "reason": "尚无独立作答证据，待评估",
                "updated_at": None,
            }
        out = _row_to_mastery(row)
        try:
            out["latest_view"] = compute_latest_evidence_mastery(
                user_id, subject_id, knowledge_point_name,
                kp_id=row["knowledge_point_id"])
        except Exception as e:      # 读取侧失败不影响既有字段
            logger.debug(f"读取侧掌握度视图计算失败: {e}")
            out["latest_view"] = {"latest_mastery_level": None,
                                  "error": str(e)[:120],
                                  "basis": "独立作答锚点 + 每题最新一次有效复习"}
        return out
    finally:
        conn.close()


def _row_to_mastery(row) -> Dict[str, Any]:
    keys = row.keys()
    level = row["mastery_level"]
    status = row["mastery_status"] or (MASTERY_ESTIMATED if (row["evidence_count"] or 0) > 0
                                       else MASTERY_PENDING)
    if status == MASTERY_PENDING:
        level = None  # 不把默认值当精确掌握率

    ind_correct = row["independent_correct_count"] or 0
    ind_wrong = row["independent_wrong_count"] or 0
    rev_correct = row["review_correct_count"] if "review_correct_count" in keys else 0
    rev_wrong = row["review_wrong_count"] if "review_wrong_count" in keys else 0
    excluded = row["excluded_count"] if "excluded_count" in keys else 0
    consolidation = (row["consolidation_status"] if "consolidation_status" in keys
                     else CONSOLIDATION_UNVERIFIED) or CONSOLIDATION_UNVERIFIED

    return {
        "knowledge_point": row["knowledge_point"],
        "knowledge_point_id": row["knowledge_point_id"],
        "mastery_status": status,
        "mastery_level": level,
        # 明确标注这是"估计"，并给出样本量，避免被当成精确结论
        "mastery_is_estimate": True,
        "sample_size": ind_correct + ind_wrong,
        "evidence_count": row["evidence_count"] or 0,
        "evidence_breakdown": {
            "independent_correct": ind_correct,
            "independent_wrong": ind_wrong,
            "review_correct": rev_correct,
            "review_wrong": rev_wrong,
            "excluded": excluded,
        },
        "independent_correct_count": ind_correct,
        "independent_wrong_count": ind_wrong,
        "review_correct_count": rev_correct,
        "review_wrong_count": rev_wrong,
        "excluded_count": excluded,
        # 长期掌握判定与"独立作答"分开：一次答对不等于长期掌握
        "consolidation_status": consolidation,
        "consolidated": consolidation == CONSOLIDATION_CONSOLIDATED,
        "recheck_count": row["recheck_count"] if "recheck_count" in keys else 0,
        "first_correct_at": row["first_correct_at"] if "first_correct_at" in keys else None,
        "last_correct_at": row["last_correct_at"] if "last_correct_at" in keys else None,
        "behavior_count": row["behavior_count"] or 0,
        "last_evidence_at": row["last_evidence_at"],
        "last_behavior_at": row["last_behavior_at"],
        "reason": row["mastery_reason"],
        "updated_at": row["updated_at"],
        "rules": {
            "weight_independent": MASTERY_RULES["weight_independent"],
            "weight_review": MASTERY_RULES["weight_review"],
            "prior_correct": MASTERY_RULES["prior_correct"],
            "prior_total": MASTERY_RULES["prior_total"],
            "consolidated_min_correct": MASTERY_RULES["consolidated_min_correct"],
            "consolidated_min_span_days": MASTERY_RULES["consolidated_min_span_days"],
        },
    }


def list_mastery(user_id: str, subject_id: str) -> List[Dict[str, Any]]:
    """列出学科下所有知识点的掌握情况（个人统计的唯一数据来源）。

    P1-5：latest 视图按请求批量计算——同一连接一次取出本学科全部已判分作答，
    再按统一纯函数 build_latest_view_from_rows 分组计算；不再逐知识点新开连接。
    """
    conn = _get_db()
    try:
        rows = conn.execute(
            "SELECT * FROM knowledge_mastery WHERE user_id=? AND subject_id=? "
            "ORDER BY updated_at DESC",
            (user_id, subject_id)).fetchall()
        if not rows:
            return []
        # 并列附带读取侧最新证据视图（Design C）：界面据此区分
        # 「当前掌握（独立锚点 + 每题最新复习）」与「历史（用于复习与趋势）」。
        try:
            # mastery 在画像库、quiz_attempts 在学习闭环库：用 learning_data 的连接批量取作答
            # （仍只开 1 次连接；不能拿画像库 conn 去查 quiz_attempts）。
            from services import learning_data as _ld
            lconn = _ld._get_db()
            try:
                attempts = _query_subject_attempt_rows(lconn, user_id, subject_id)
            finally:
                lconn.close()
            specs = [{"kp_id": r["knowledge_point_id"],
                      "kp_name": r["knowledge_point"]} for r in rows]
            views = compute_latest_evidence_mastery_batch(
                user_id, subject_id, specs, rows=attempts)
        except Exception as e:
            logger.debug(f"批量读取侧掌握度视图计算失败: {e}")
            views = [None] * len(rows)
        out = []
        for r, view in zip(rows, views):
            item = _row_to_mastery(r)
            if view is None:
                view = {"latest_mastery_level": None,
                        "basis": "独立作答锚点 + 每题最新一次有效复习"}
            item["latest_view"] = view
            out.append(item)
        return out
    finally:
        conn.close()


def summarize_mastery(user_id: str, subject_id: str, *,
                     items: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """
    掌握度汇总（个人统计与课程整体统计保持一致的口径）。

    - pending: 待评估（无独立证据）
    - strong / medium / weak: 已有证据的分布
    - accuracy: 独立作答正确率（无证据时为 None）
    - items: 调用方已用 list_mastery 取到的同一份列表时可直接传入，避免重复读库
      （P1-5：学生反馈不再 summarize + list_mastery 各取一遍）。
    """
    if items is None:
        items = list_mastery(user_id, subject_id)
    strong = medium = weak = pending = 0
    ev = correct = wrong = 0
    behavior = 0
    for it in items:
        behavior += it["behavior_count"]
        if it["mastery_status"] == MASTERY_PENDING or it["mastery_level"] is None:
            pending += 1
            continue
        ev += it["evidence_count"]
        correct += it["independent_correct_count"]
        wrong += it["independent_wrong_count"]
        if it["mastery_level"] >= MASTERY_RULES["strong_threshold"]:
            strong += 1
        elif it["mastery_level"] < MASTERY_RULES["weak_threshold"]:
            weak += 1
        else:
            medium += 1
    return {
        "user_id": user_id,
        "subject_id": subject_id,
        "total_points": len(items),
        "distribution": {"strong": strong, "medium": medium, "weak": weak, "pending": pending},
        "evidence_total": ev,
        "independent_correct": correct,
        "independent_wrong": wrong,
        "accuracy": round(correct / ev, 4) if ev else None,
        "accuracy_is_estimate": True,
        "accuracy_sample_size": ev,
        "consolidated_points": sum(1 for it in items if it.get("consolidated")),
        "unverified_points": sum(
            1 for it in items
            if it["mastery_level"] is not None and not it.get("consolidated")),
        "excluded_total": sum(it.get("excluded_count") or 0 for it in items),
        "review_correct_total": sum(it.get("review_correct_count") or 0 for it in items),
        "behavior_total": behavior,
        "rules": MASTERY_RULES,
    }


__all__ = [
    "MASTERY_RULES",
    "DISPLAY_UNASSESSED",
    "DISPLAY_WEAK",
    "DISPLAY_FORGETTING",
    "DISPLAY_DEVELOPING",
    "DISPLAY_MASTERED",
    "DISPLAY_STATUS_LABELS",
    "DISPLAY_STATUS_TO_STAGE",
    "STAGE_TO_DISPLAY_STATUS",
    "is_review_due",
    "effective_learning_metrics",
    "is_countable_mastery_attempt",
    "latest_countable_attempts",
    "build_latest_view_from_rows",
    "compute_latest_evidence_mastery_batch",
    "classify_learning_state",
    "rebuild_point_from_attempts",
    "CONSOLIDATION_UNVERIFIED",
    "CONSOLIDATION_CONSOLIDATED",
    "MasteryServiceError",
    "ensure_point_tracked",
    "mark_recheck_scheduled",
    "record_behavior",
    "record_evidence",
    "get_mastery",
    "get_mastery_row_for_point",
    "list_mastery",
    "summarize_mastery",
]
