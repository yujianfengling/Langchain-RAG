"""
真实自测服务（阶段一）

职责：
- 题库持久化：题目、选项（带稳定选项 ID）、服务端标准答案
- 题库/作答分离：测验模式下发给前端的题目不含标准答案
- 后端权威判分：只接受"用户所选选项 ID"，由服务端比对标准答案
- 作答记录：每次作答、得分、用时、是否看提示/看答案、第几次
- 幂等：同一 client_token 重复提交不重复计分，也不重复产生复习任务
- 简答题：无客观评分时标记 pending_self_eval，支持用户自评

不做：不伪造客观评分；不接受前端传入的 is_correct。
"""

import hashlib
import json
import re
import sqlite3
from typing import List, Dict, Any, Optional

from utils.logger import logger
from services.ai_service import call_llm
from services.learning_data import (
    _get_db,
    _now,
    _new_id,
    ensure_columns,
    ensure_knowledge_point,
    normalize_kp_name,
    derive_attempt_score_and_status,
    sanitize_textbook_source,
    QUESTION_TYPES,
    ATTEMPT_KINDS,
    GRADE_GRADED,
    GRADE_PENDING_SELF,
    GRADE_AI_GRADED,
    RESULT_VALID_SCORE,
    RESULT_VALID_ZERO,
    RESULT_PENDING_GRADE,
)

# 选项 ID 序列（单选）
_CHOICE_IDS = ("A", "B", "C", "D", "E", "F")
# 判断题选项 ID
_JUDGE_TRUE = "T"
_JUDGE_FALSE = "F"

# 错因分类（2026-10-24）：先 6 类，学生自报，不冒充 AI 诊断。
ERROR_CAUSES = {
    "concept_confusion": "概念混淆",
    "misread": "审题偏差",
    "formula_recall": "公式记错",
    "calculation": "计算失误",
    "step_omission": "步骤遗漏",
    "expression": "表达不规范",
}


class QuizServiceError(Exception):
    """自测服务异常（携带 error_type）"""

    def __init__(self, message: str, error_type: str = "unknown"):
        self.error_type = error_type
        self.message = message
        super().__init__(message)


# ==================== 简答题 AI 判分 ====================

# 简答题判分 Prompt：只依据题目的参考答案/解析判断，不引入外部知识
SHORT_ANSWER_GRADER_PROMPT = """你是一名严谨的阅卷老师，请判断学生的简答题作答是否达到参考答案的要求。

## 题目
{stem}

## 参考答案
{reference_answer}

## 参考解析
{explanation}

## 学生作答
{user_answer}

## 输出要求（严格 JSON，不要输出任何其他内容）
{{
  "is_correct": true 或 false,
  "reason": "20-60 字的判分理由，指出答对的关键点或遗漏、错误的要点"
}}

## 判分规则
1. 只依据上面的参考答案与解析判断，不要引入任何额外知识。
2. 语义等价、要点齐全算正确；表述不完整但核心要点正确也算正确。
3. 遗漏关键要点或出现明显错误算错误。
4. 实在无法判断时判为 false，并在 reason 里说明原因。
"""


def _parse_grader_json(text: str) -> Dict[str, Any]:
    """解析 AI 判分输出（兼容 markdown 代码块与前后夹带的文字）"""
    if not text:
        return {}
    stripped = text.strip()
    if stripped.startswith("```"):
        lines = stripped.splitlines()[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        stripped = "\n".join(lines).strip()
    candidates = [stripped]
    m = re.search(r"\{[\s\S]*\}", stripped)
    if m:
        candidates.append(m.group())
    for candidate in candidates:
        if not candidate:
            continue
        try:
            data = json.loads(candidate)
            if isinstance(data, dict):
                return data
        except (json.JSONDecodeError, ValueError):
            continue
    return {}


def grade_short_answer_with_ai(
    stem: str,
    reference_answer: Optional[str],
    explanation: Optional[str],
    user_answer: str,
) -> Optional[Dict[str, Any]]:
    """
    用模型评判简答题作答（不伪装成客观判分）。

    Returns:
        {"is_correct": bool, "reason": str}；无判分依据或模型不可用时返回 None，
        由调用方降级为 pending_self_eval —— 宁可让用户自评，也不伪造判分。
    """
    ref = (reference_answer or "").strip()
    exp = (explanation or "").strip()
    ans = (user_answer or "").strip()
    if not ans or not (ref or exp):
        return None
    prompt = SHORT_ANSWER_GRADER_PROMPT.format(
        stem=stem, reference_answer=ref or "（无）", explanation=exp or "（无）", user_answer=ans)
    try:
        raw = call_llm(prompt, system_message="你是智慧教育阅卷助手，只输出 JSON。")
    except Exception as e:
        logger.warning(f"简答题 AI 判分调用失败（降级为待自评）: {e}")
        return None
    data = _parse_grader_json(raw)
    if not isinstance(data, dict) or "is_correct" not in data:
        logger.warning(f"简答题 AI 判分输出无法解析（降级为待自评）: {str(raw)[:120]}")
        return None
    return {
        "is_correct": bool(data.get("is_correct")),
        "reason": str(data.get("reason") or "").strip(),
    }


def to_public(
    row: Any,
    *,
    subject_id: Optional[str] = None,
    viewer_user_id: Optional[str] = None,
    check_visibility: bool = False,
) -> Dict[str, Any]:
    """
    把题库记录转换为"可下发给前端"的题目结构（**不含标准答案与解析**）。

    字段说明：
    - id: 服务端题目 ID（前端提交作答时携带）
    - question / type: 题干与题型（沿用既有前端字段名，避免契约漂移）
    - options: [{id, text}]，选项 ID 用于权威判分
    - 标准答案只在"提交作答后"或"显式查看答案"时返回，避免答案随题目批量下发
    """
    if isinstance(row, dict):
        if "options" in row and row.get("options") is not None:
            options = row.get("options") or []
        else:
            options = json.loads(row.get("options_json") or "[]")
        version = row.get("version") or 1
        source = row.get("source")
        raw_full = row.get("full_score")
        raw_sp = row.get("scoring_points") if "scoring_points" in row else json.loads(row.get("scoring_points_json") or "null")
        raw_hints = row.get("hints") if "hints" in row else json.loads(row.get("hints_json") or "null")
        raw_ref_steps = row.get("reference_steps") if "reference_steps" in row else json.loads(row.get("reference_steps_json") or "null")
        raw_tb = row.get("textbook_source") if "textbook_source" in row else row.get("textbook_source_json")
        row_subject_id = subject_id or row.get("subject_id")
    else:
        keys = set(row.keys())
        options = json.loads(row["options_json"] or "[]")
        version = row["version"] or 1
        source = row["source"]
        raw_full = row["full_score"] if "full_score" in keys else None
        raw_sp = json.loads(row["scoring_points_json"] or "null") if "scoring_points_json" in keys else None
        raw_hints = json.loads(row["hints_json"] or "null") if "hints_json" in keys else None
        raw_ref_steps = json.loads(row["reference_steps_json"] or "null") if "reference_steps_json" in keys else None
        raw_tb = row["textbook_source_json"] if "textbook_source_json" in keys else None
        row_subject_id = subject_id or (row["subject_id"] if "subject_id" in keys else None)
    try:
        full_score = float(raw_full) if raw_full is not None and float(raw_full) > 0 else 1.0
    except (TypeError, ValueError):
        full_score = 1.0
    item = {
        "id": row["id"],
        "question": row["stem"],
        "type": row["question_type"],
        "options": options,
        "knowledge_point": row["knowledge_point_name"],
        "knowledge_point_id": row["knowledge_point_id"],
        "version": version,
        "server_persisted": True,
        # 题目来源：knowledge_base(你的资料) / web_search(网络资料) /
        # general_knowledge(AI 通用知识) / note / quiz。前端据此标注，避免
        # 把通用知识出的题误当成"我上传的资料里有这道题"。
        "source": source,
        # 融合扩展（非答案元数据；参考答案/标准步骤仍仅在提交后或教师侧读取）
        "full_score": round(full_score, 4),
    }
    if isinstance(raw_sp, list) and raw_sp:
        # 仅公开评分点 ID/名称/分值，不包含标准答案内容
        item["scoring_point_labels"] = [
            {"id": str(sp.get("id") or f"P{i+1}"),
             "label": str(sp.get("label") or "").strip(),
             "full_score": float(sp.get("full_score") or sp.get("fullScore") or 1.0)}
            for i, sp in enumerate(raw_sp) if isinstance(sp, dict) and str(sp.get("label") or "").strip()
        ]
    if isinstance(raw_hints, list) and raw_hints:
        item["hints"] = [str(h).strip() for h in raw_hints if str(h).strip()]
    else:
        item["scaffold_hints"] = build_scaffold_hints(item)
    if isinstance(raw_ref_steps, list) and raw_ref_steps:
        item["has_reference_steps"] = True
    clean_tb = sanitize_textbook_source(
        raw_tb,
        subject_id=row_subject_id,
        viewer_user_id=viewer_user_id,
        check_visibility=check_visibility,
    )
    if clean_tb:
        item["textbook_source"] = clean_tb
    return item


def build_scaffold_hints(public_item: Dict[str, Any]) -> List[str]:
    """为未预设教师提示的题目生成确定性、零答案泄露的苏格拉底阶梯引导（仅读取公开字段）。"""
    kp = str(public_item.get("knowledge_point") or "").strip()
    qtype = str(public_item.get("type") or "").strip()
    sp_labels = [
        str(sp.get("label") or "").strip()
        for sp in (public_item.get("scoring_point_labels") or [])
        if isinstance(sp, dict) and str(sp.get("label") or "").strip()
    ]
    step1 = (
        f"第 1 步（审题定位）：先确认本题围绕「{kp}」考查的核心定义或法则，圈出题干中的已知项、符号与限制条件。"
        if kp and kp != "待确认"
        else "第 1 步（审题定位）：先圈出题干中的已知条件、关键符号与所求目标，不要急于一步跳出结论。"
    )
    if sp_labels:
        step2 = f"第 2 步（要点自检）：按本题评分要点逐一推进并核对：{' → '.join(sp_labels[:3])}。"
    elif qtype == "judgement":
        step2 = "第 2 步（反例检验）：尝试代入边界值或特殊情形（如 0、负数、括号前负号），看命题是否始终成立。"
    elif qtype == "short_answer":
        step2 = "第 2 步（分步书写）：把关键变形或推理拆成 2–3 行中间步骤，逐行核对符号、系数与适用条件。"
    else:
        step2 = "第 2 步（逐步排查）：先写出第一步变形或关键关系式，再逐项对比各选项与中间结果的符号、系数差异。"
    return [step1, step2]


# ==================== 选项与答案构建 ====================

def _normalize_text(text: str) -> str:
    if text is None:
        return ""
    return " ".join(str(text).split()).strip().strip("。．.、，,；;：:")


def build_options(qtype: str, raw_options: Any) -> List[Dict[str, str]]:
    """
    规范化选项：为每个选项分配稳定 ID。

    - judgement → T/F（正确/错误）
    - single_choice → A/B/C/D...
    - short_answer → []
    """
    if qtype == "judgement":
        return [{"id": _JUDGE_TRUE, "text": "正确"}, {"id": _JUDGE_FALSE, "text": "错误"}]
    if qtype != "single_choice":
        return []
    options = raw_options if isinstance(raw_options, list) else []
    built: List[Dict[str, str]] = []
    for i, opt in enumerate(options):
        if i >= len(_CHOICE_IDS):
            break
        text = _normalize_text(opt)
        if not text:
            continue
        # 若选项自带 "A. xxx" 前缀，剥掉前缀避免显示重复
        text = re.sub(r"^[A-Fa-f][\.、\)）]\s*", "", text).strip()
        built.append({"id": _CHOICE_IDS[i], "text": text})
    return built


def map_answer_to_option(
    qtype: str,
    options: List[Dict[str, str]],
    answer_text: str,
) -> Dict[str, Any]:
    """
    将模型给出的答案文本映射为选项 ID（服务端权威答案）。

    Returns:
        {"correct_option_id": str|None, "reference_answer": str, "ambiguous": bool}
    """
    raw = _normalize_text(answer_text)
    if qtype == "short_answer":
        return {"correct_option_id": None, "reference_answer": str(answer_text or "").strip(),
                "ambiguous": False}

    if not options:
        return {"correct_option_id": None, "reference_answer": raw, "ambiguous": True}

    ids = [o["id"] for o in options]
    upper = raw.upper()

    # 1) 答案本身就是选项 ID（"A" / "T" / "F"）
    if upper in ids:
        return {"correct_option_id": upper, "reference_answer": raw, "ambiguous": False}

    # 2) "A. xxx" / "A、xxx" / "A) xxx"
    m = re.match(r"^([A-Fa-fTt])\s*[\.、\)）]", raw)
    if m:
        cid = m.group(1).upper()
        if cid in ids:
            return {"correct_option_id": cid, "reference_answer": raw, "ambiguous": False}

    # 3) 判断题文字
    if qtype == "judgement":
        if raw in ("正确", "对", "是", "true", "True", "TRUE", "√"):
            return {"correct_option_id": _JUDGE_TRUE, "reference_answer": raw, "ambiguous": False}
        if raw in ("错误", "错", "否", "false", "False", "FALSE", "×"):
            return {"correct_option_id": _JUDGE_FALSE, "reference_answer": raw, "ambiguous": False}

    # 4) 与选项文本完全一致
    for o in options:
        if _normalize_text(o["text"]) == raw:
            return {"correct_option_id": o["id"], "reference_answer": raw, "ambiguous": False}

    # 5) 唯一包含匹配（避免多个选项都命中）
    matched = [o["id"] for o in options if raw and raw in _normalize_text(o["text"])]
    if len(matched) == 1:
        return {"correct_option_id": matched[0], "reference_answer": raw, "ambiguous": False}

    # 无法可靠映射 → 不伪造客观答案，标记为需自评
    return {"correct_option_id": None, "reference_answer": raw, "ambiguous": True}


def _content_hash(subject_id: str, qtype: str, stem: str) -> str:
    base = f"{subject_id}|{qtype}|{_normalize_text(stem)}"
    return hashlib.sha256(base.encode("utf-8")).hexdigest()


# ==================== 题库持久化 ====================

PENDING_KP_LABEL = "待确认"


def persist_questions(
    subject_id: str,
    knowledge_point_name: Optional[str],
    questions: List[Dict[str, Any]],
    source: str = "note",
    kp_id: Optional[str] = None,
    turn_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """
    持久化题目并返回"可发给前端"的题目（不含标准答案）。

    同一学科内题干相同视为同一题（复用已有 ID 与版本），避免重复累积。

    Returns:
        可下发给前端的题目列表（不含标准答案/解析），见 to_public()
    """
    if not subject_id or not questions:
        return []
    # 归属待确认的题目：用保留标签留痕，kp_id 置空串（假值）——
    # 事件层据此跳过"精确掌握度/复习/记忆"，题目与作答记录仍然保留。
    kp_name = str(knowledge_point_name).strip() if knowledge_point_name else None
    if kp_name:
        kp_id = kp_id or ensure_knowledge_point(subject_id, kp_name, source=source)
    else:
        kp_name = PENDING_KP_LABEL
        kp_id = ""
    out: List[Dict[str, Any]] = []
    conn = _get_db()
    try:
        ensure_columns(conn, "quiz_questions")
        for q in questions:
            if not isinstance(q, dict):
                continue
            qtype = str(q.get("type", "")).strip() or "single_choice"
            if qtype not in QUESTION_TYPES:
                qtype = "single_choice"
            stem = str(q.get("question") or q.get("stem") or "").strip()
            if not stem:
                continue
            options = build_options(qtype, q.get("options"))
            mapping = map_answer_to_option(qtype, options, q.get("answer", ""))
            # 可选融合字段：满分/评分点/参考步骤/教材出处/分步提示（绝不编造）
            try:
                raw_fs = float(q.get("full_score")) if q.get("full_score") is not None else 1.0
                full_score = raw_fs if raw_fs > 0 else 1.0
            except (TypeError, ValueError):
                full_score = 1.0
            sp_list = _normalize_scoring_points(q.get("scoring_points"))
            ref_steps = [str(s).strip() for s in (q.get("reference_steps") or []) if str(s).strip()] \
                if isinstance(q.get("reference_steps"), list) else None
            hints = [str(h).strip() for h in (q.get("hints") or []) if str(h).strip()] \
                if isinstance(q.get("hints"), list) else None
            tb_src = sanitize_textbook_source(q.get("textbook_source"))
            chash = _content_hash(subject_id, qtype, stem)
            now = _now()
            row = conn.execute(
                "SELECT * FROM quiz_questions WHERE subject_id=? AND content_hash=?",
                (subject_id, chash)).fetchone()
            if row:
                qid = row["id"]
                version = row["version"]
                if turn_id:
                    conn.execute("UPDATE quiz_questions SET turn_id=? WHERE id=?", (turn_id, qid))
                    conn.commit()
                out.append(to_public(row))
            else:
                qid = _new_id("q")
                version = 1
                conn.execute(
                    """INSERT INTO quiz_questions
                       (id, subject_id, knowledge_point_id, knowledge_point_name, question_type,
                        stem, options_json, correct_option_id, reference_answer, explanation,
                        version, source, content_hash, created_at, turn_id,
                        full_score, scoring_points_json, reference_steps_json,
                        textbook_source_json, hints_json)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (qid, subject_id, kp_id, kp_name, qtype, stem,
                     json.dumps(options, ensure_ascii=False),
                     mapping["correct_option_id"], mapping["reference_answer"],
                     str(q.get("explanation", "") or "").strip(),
                     version, source, chash, now, turn_id,
                     round(full_score, 4),
                     json.dumps(sp_list, ensure_ascii=False) if sp_list else None,
                     json.dumps(ref_steps, ensure_ascii=False) if ref_steps else None,
                     json.dumps(tb_src, ensure_ascii=False) if tb_src else None,
                     json.dumps(hints, ensure_ascii=False) if hints else None))
                conn.commit()
                out.append(to_public({
                    "id": qid,
                    "question_type": qtype,
                    "stem": stem,
                    "options": options,
                    "knowledge_point_name": kp_name,
                    "knowledge_point_id": kp_id,
                    "version": version,
                    "source": source,
                    "full_score": full_score,
                    "scoring_points": sp_list,
                    "reference_steps": ref_steps,
                    "textbook_source": tb_src,
                    "hints": hints,
                }))
        return out
    except sqlite3.Error as e:
        logger.error(f"题库持久化失败: {e}", exc_info=True)
        raise QuizServiceError("题库保存失败", "database_error")
    finally:
        conn.close()


def get_question_public(
    question_id: str,
    *,
    viewer_user_id: Optional[str] = None,
    check_visibility: bool = True,
) -> Optional[Dict[str, Any]]:
    """获取题目（不含标准答案），供测验作答使用（默认按可见性 fail-closed 过滤教材出处）。"""
    conn = _get_db()
    try:
        row = conn.execute("SELECT * FROM quiz_questions WHERE id=?", (question_id,)).fetchone()
        if not row:
            return None
        item = to_public(
            row,
            subject_id=row["subject_id"],
            viewer_user_id=viewer_user_id,
            check_visibility=check_visibility,
        )
        item["subject_id"] = row["subject_id"]
        return item
    finally:
        conn.close()


def get_questions_public_map(
    question_ids: List[str],
    *,
    viewer_user_id: Optional[str] = None,
    check_visibility: bool = True,
) -> Dict[str, Dict[str, Any]]:
    """批量取题目公开视图（单查询；与逐个 get_question_public 完全等价，默认按可见性 fail-closed）。"""
    if not question_ids:
        return {}
    conn = _get_db()
    try:
        marks = ",".join("?" for _ in question_ids)
        rows = conn.execute(
            f"SELECT * FROM quiz_questions WHERE id IN ({marks})",
            list(question_ids)).fetchall()
        out: Dict[str, Dict[str, Any]] = {}
        for row in rows:
            item = to_public(
                row,
                subject_id=row["subject_id"],
                viewer_user_id=viewer_user_id,
                check_visibility=check_visibility,
            )
            item["subject_id"] = row["subject_id"]
            out[row["id"]] = item
        return out
    finally:
        conn.close()


def get_question_admin(question_id: str) -> Optional[Dict[str, Any]]:
    """获取题目（含标准答案），仅服务端内部使用"""
    conn = _get_db()
    try:
        row = conn.execute("SELECT * FROM quiz_questions WHERE id=?", (question_id,)).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


# ==================== 题目权限校验（P1-03 / P1-04） ====================

def _assignment_bindings_map(question_ids: List[str]) -> Dict[str, List[Dict[str, Any]]]:
    """批量查询题目绑定的作业记录（来自 teaching.db；失败抛 database_error，严禁 fail-open）。"""
    ids = list(dict.fromkeys(str(q).strip() for q in (question_ids or []) if str(q or "").strip()))
    if not ids:
        return {}
    conn = None
    try:
        from services import teaching_data as td

        conn = td._get_db()
        out: Dict[str, List[Dict[str, Any]]] = {}
        # 分批查询，避免超长 IN 参数列表
        for i in range(0, len(ids), 400):
            chunk = ids[i:i + 400]
            marks = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"""SELECT aq.question_id, a.id, a.class_id, a.course_id, a.subject_id,
                           a.status, a.target_student_ids_json
                    FROM assignments a
                    JOIN assignment_questions aq ON aq.assignment_id = a.id
                    WHERE aq.question_id IN ({marks})""",
                chunk,
            ).fetchall()
            for r in rows:
                out.setdefault(r["question_id"], []).append(dict(r))
        return out
    except sqlite3.Error as e:
        logger.error(f"题目作业绑定校验查询失败: {e}", exc_info=True)
        raise QuizServiceError("题目权限校验失败", "database_error")
    except QuizServiceError:
        raise
    except Exception as e:
        logger.error(f"题目作业绑定校验异常: {e}", exc_info=True)
        raise QuizServiceError("题目权限校验失败", "database_error")
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _is_privileged_subject_viewer(user_id: Optional[str], subject_id: str) -> bool:
    """判断是否为该学科的授课教师或管理员。"""
    if not user_id:
        return False
    from services import teaching_access as access

    if access.is_admin(user_id):
        return True
    bound = access.subject_scope(subject_id)
    if bound["scope"] == "owned" and bound.get("course_id"):
        return access.is_course_teacher(user_id, bound["course_id"])
    return False


def _can_access_bindings(
    user_id: Optional[str],
    subject_id: str,
    bindings: List[Dict[str, Any]],
    active_class_ids: Optional[set] = None,
) -> bool:
    """判断非教师/非管理员用户是否满足作业绑定访问规则。"""
    if not bindings:
        return True
    if not user_id:
        return False
    from services import teaching_data as td

    class_ids = active_class_ids
    if class_ids is None:
        class_ids = set(td.active_class_ids_for_user(user_id))
    for b in bindings:
        if (
            b.get("status") in ("published", "closed")
            and b.get("subject_id") == subject_id
            and b.get("class_id") in class_ids
            and td.assignment_targets_student(b, user_id)
        ):
            return True
    return False


def _filter_accessible_question_ids(
    user_id: Optional[str],
    subject_id: str,
    question_ids: List[str],
) -> set:
    """批量过滤当前用户在指定学科下可见/可访问的题目 ID（复用 check_question_access 同一规则）。"""
    ids = list(dict.fromkeys(str(q).strip() for q in (question_ids or []) if str(q or "").strip()))
    if not ids:
        return set()
    try:
        from services import teaching_access as access, teaching_data as td

        if not access.can_read_subject(user_id, subject_id):
            return set()
        if _is_privileged_subject_viewer(user_id, subject_id):
            return set(ids)
        bindings_map = _assignment_bindings_map(ids)
        active_class_ids = set(td.active_class_ids_for_user(user_id)) if user_id else set()
        return {
            qid for qid in ids
            if _can_access_bindings(user_id, subject_id, bindings_map.get(qid) or [], active_class_ids)
        }
    except QuizServiceError:
        raise
    except sqlite3.Error as e:
        logger.error(f"题目列表权限校验失败: {e}", exc_info=True)
        raise QuizServiceError("题目权限校验失败", "database_error")


def check_question_access(
    user_id: Optional[str],
    question_id: str,
    *,
    subject_id: Optional[str] = None,
    action: str = "read",
    require_not_deleted: bool = True,
) -> Dict[str, Any]:
    """统一服务端题目权限守卫（供 reveal / answer / variant / list 复用）。

    规则：
    - 题目不存在 → not_found；
    - 显式传入 subject_id 且与题目所属学科不一致 → forbidden；
    - 学科读权限与 api/deps.py:require_subject_read 对齐；
    - require_not_deleted=True 且题目已软删除 → not_found；
    - 授课教师 / 管理员对本学科题目放行；
    - 非教师用户：未绑定任何作业的题目放行；若绑定 1+ 作业，则须至少存在一条
      status IN ('published','closed') 且本人在该班 active 且在目标名单内的作业。
    """
    _ = action
    if not question_id:
        raise QuizServiceError("题目不存在", "not_found")
    q = get_question_admin(question_id)
    if not q:
        raise QuizServiceError("题目不存在", "not_found")

    q_subject_id = q["subject_id"]
    if subject_id is not None and str(subject_id).strip() != "" and str(subject_id).strip() != q_subject_id:
        raise QuizServiceError("题目不属于当前学科", "forbidden")

    try:
        from services import teaching_access as access
        from services.teaching_data import TeachingError

        try:
            access.require_subject_read(user_id, q_subject_id)
        except TeachingError as e:
            raise QuizServiceError(e.message, "forbidden")

        if require_not_deleted and (q.get("deleted_at") or "").strip():
            raise QuizServiceError("题目已删除", "not_found")

        if _is_privileged_subject_viewer(user_id, q_subject_id):
            return q

        bindings = _assignment_bindings_map([question_id]).get(question_id) or []
        if not _can_access_bindings(user_id, q_subject_id, bindings):
            raise QuizServiceError("你无权访问该题目（作业未发布或不在指派范围内）", "forbidden")
        return q
    except QuizServiceError:
        raise
    except sqlite3.Error as e:
        logger.error(f"题目权限校验失败: {e}", exc_info=True)
        raise QuizServiceError("题目权限校验失败", "database_error")


# ==================== 查看答案（会标记为非独立作答） ====================

def reveal_answer(
    question_id: str,
    user_id: str,
    *,
    require_not_deleted: bool = True,
) -> Dict[str, Any]:
    """
    主动查看答案：返回标准答案与解析，并在事件流中原子记录"已看答案"。

    注意：查看答案后再次提交的作答会被标记为 after_reveal，
    不作为独立掌握证据（避免"看过答案再答对"被算作真实掌握）。
    失败闭环（P1-05）：揭晓留痕写入失败时严禁返回答案或解析。
    """
    q = check_question_access(
        user_id, question_id, action="reveal", require_not_deleted=require_not_deleted
    )
    try:
        from services.learning_events import record_event_sync_done
        record_event_sync_done(
            event_type="quiz_answer_revealed",
            idempotency_key=f"reveal:{user_id}:{question_id}",
            user_id=user_id,
            subject_id=q["subject_id"],
            payload={"question_id": question_id},
        )
    except Exception as e:
        logger.error(f"记录查看答案事件失败（拒绝返回答案）: {e}", exc_info=True)
        raise QuizServiceError("查看答案记录失败，暂不显示答案", "database_error")

    options = json.loads(q["options_json"] or "[]")
    return {
        "question_id": question_id,
        "correct_option_id": q["correct_option_id"],
        "correct_option_text": _option_text(options, q["correct_option_id"]),
        "reference_answer": q["reference_answer"],
        "explanation": q["explanation"],
    }


def has_revealed(user_id: str, question_id: str) -> bool:
    """判断该用户是否已查看过该题答案（DB 读取失败时抛 database_error，严禁返回 False）。"""
    conn = None
    try:
        conn = _get_db()
        row = conn.execute(
            "SELECT 1 FROM learning_events WHERE idempotency_key=? AND status IN ('DONE', 'PENDING')",
            (f"reveal:{user_id}:{question_id}",)).fetchone()
        return row is not None
    except QuizServiceError:
        raise
    except sqlite3.Error as e:
        logger.error(f"读取查看答案记录失败: {e}", exc_info=True)
        raise QuizServiceError("查看答案状态读取失败", "database_error")
    except Exception as e:
        logger.error(f"读取查看答案记录异常: {e}", exc_info=True)
        raise QuizServiceError("查看答案状态读取失败", "database_error")
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


# ==================== 作答提交（后端权威判分） ====================

def _normalize_scoring_points(raw: Any) -> Optional[List[Dict[str, Any]]]:
    if not isinstance(raw, list) or not raw:
        return None
    out: List[Dict[str, Any]] = []
    for i, sp in enumerate(raw):
        if not isinstance(sp, dict):
            continue
        label = str(sp.get("label") or "").strip()
        if not label:
            continue
        try:
            fs = float(sp.get("full_score") if sp.get("full_score") is not None else sp.get("fullScore", 1.0))
            if fs <= 0:
                continue
        except (TypeError, ValueError):
            continue
        out.append({
            "id": str(sp.get("id") or f"P{i + 1}").strip(),
            "label": label,
            "full_score": round(fs, 4),
        })
    return out or None


def submit_attempt(
    user_id: str,
    question_id: str,
    user_answer: Optional[str],
    client_token: Optional[str] = None,
    subject_id: Optional[str] = None,
    source_task_id: Optional[str] = None,
    conversation_id: Optional[str] = None,
    duration_sec: Optional[int] = None,
    used_hint: bool = False,
    student_steps: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """
    提交作答并由服务端判分。

    Args:
        user_id: 当前用户（由后端身份机制取得）
        question_id: 题目 ID
        user_answer: 用户所选选项 ID（单选/判断）；简答题为文本
        client_token: 客户端幂等令牌（同一次提交重复请求只计一次）
        subject_id: 学科（缺省取题目所属学科）
        source_task_id: 来源任务（从学习计划进入时携带）
        conversation_id: 来源会话
        duration_sec: 作答用时
        used_hint: 是否使用了提示

    Returns:
        判分结果（含正确答案与解析，仅在提交后返回）
    """
    q = check_question_access(
        user_id, question_id, subject_id=subject_id, action="answer", require_not_deleted=True
    )
    subject_id = q["subject_id"]
    qtype = q["question_type"]
    options = json.loads(q["options_json"] or "[]")

    # 归属校验（阶段一补验）：来源任务/会话必须属于当前用户，
    # 否则作答会被挂到他人资源上（越权写入 + 污染他人统计）。
    if source_task_id:
        from services import learning_service
        task = learning_service.get_task(source_task_id)
        if not task or (task.get("user_id") and task["user_id"] != user_id):
            raise QuizServiceError("来源任务不存在或不属于当前用户", "forbidden")
    if conversation_id:
        from services import conversation_service
        owner = conversation_service.get_conversation_owner(conversation_id)
        if owner is None:
            raise QuizServiceError("来源会话不存在", "not_found")
        if owner and owner != user_id:
            raise QuizServiceError("来源会话不属于当前用户", "forbidden")

    # ---- 参数校验（程序执行，不依赖前端） ----
    # 客观题的作答必须是本题选项 ID 之一；否则属于无效请求，
    # 不能悄悄记成"答错"（那会污染错题本与掌握度）
    if qtype in ("single_choice", "judgement") and options:
        valid_ids = {(o.get("id") or "").upper() for o in options}
        submitted = (user_answer or "").strip().upper()
        if submitted and submitted not in valid_ids:
            raise QuizServiceError(
                f"无效选项：{user_answer}（本题可选：{'/'.join(sorted(valid_ids))}）",
                "invalid_request")

    # 幂等预检（在调用简答题 AI 判分前先查重，避免重复调用模型）
    if client_token:
        pre_conn = _get_db()
        try:
            ensure_columns(pre_conn, "quiz_attempts")
            ensure_columns(pre_conn, "quiz_questions")
            dup = pre_conn.execute(
                "SELECT * FROM quiz_attempts WHERE user_id=? AND client_token=?",
                (user_id, client_token)).fetchone()
            if dup:
                return _attempt_result(dup, q)
        except sqlite3.Error as e:
            logger.error(f"作答查重失败: {e}", exc_info=True)
            raise QuizServiceError("作答保存失败", "database_error")
        finally:
            pre_conn.close()

    # ---- 服务端判分（简答题 AI 判分在写锁外执行，避免长耗时锁库） ----
    correct_option_id = q["correct_option_id"]
    grade_status = GRADE_GRADED
    is_correct: Optional[int] = None
    user_answer_text = None
    ai_feedback: Optional[str] = None

    if qtype == "short_answer":
        # 简答题：有参考答案/解析时交给 AI 判分（记为 ai_graded，不冒充客观判分）；
        # 没有判分依据或模型不可用时降级为待自评。
        # 用户之后仍可用"我答对了 / 我答错了"覆盖 AI 判定（见 self_evaluate）。
        user_answer_text = (user_answer or "").strip()
        judged = grade_short_answer_with_ai(
            q["stem"], q["reference_answer"], q["explanation"], user_answer_text or "")
        if judged is None:
            grade_status = GRADE_PENDING_SELF
        else:
            grade_status = GRADE_AI_GRADED
            is_correct = 1 if judged["is_correct"] else 0
            ai_feedback = judged.get("reason") or None
    elif correct_option_id is None:
        # 模型答案无法可靠映射为选项 → 不伪造客观判分
        grade_status = GRADE_PENDING_SELF
        user_answer_text = _option_text(options, user_answer)
    else:
        is_correct = 1 if (user_answer or "").strip().upper() == correct_option_id else 0
        user_answer_text = _option_text(options, user_answer)

    conn = _get_db()
    try:
        ensure_columns(conn, "quiz_attempts")
        ensure_columns(conn, "quiz_questions")
        # 用 BEGIN IMMEDIATE 串行化并发 reveal_answer 与 submit_attempt：
        # 避免 reveal 提交 DONE 并返回答案后，并发的 submit_attempt 仍落为 independent。
        if not conn.in_transaction:
            conn.execute("BEGIN IMMEDIATE")
        # 幂等复查（写锁内防止并发同 token 重复插入）
        if client_token:
            dup = conn.execute(
                "SELECT * FROM quiz_attempts WHERE user_id=? AND client_token=?",
                (user_id, client_token)).fetchone()
            if dup:
                conn.rollback()
                return _attempt_result(dup, q)

        # 第几次作答
        prior = conn.execute(
            "SELECT COUNT(*) AS c FROM quiz_attempts WHERE user_id=? AND question_id=?",
            (user_id, question_id)).fetchone()["c"]
        attempt_no = prior + 1

        # 作答性质：首次且未看答案 → 独立作答；看过答案 → after_reveal；否则复习重做
        # has_revealed 在 DB 读失败时抛 database_error（fail-closed，绝不降级成 independent）
        revealed = has_revealed(user_id, question_id)
        if revealed:
            attempt_kind = "after_reveal"
        elif prior == 0:
            attempt_kind = "independent"
        else:
            attempt_kind = "review"
        if attempt_kind not in ATTEMPT_KINDS:
            attempt_kind = "independent"

        attempt_id = _new_id("att")
        now = _now()
        try:
            q_full_score = float(q.get("full_score")) if q.get("full_score") is not None else 1.0
            if q_full_score <= 0:
                q_full_score = 1.0
        except (TypeError, ValueError):
            q_full_score = 1.0
        if is_correct is None:
            earned_score: Optional[float] = None
            result_status = RESULT_PENDING_GRADE
        elif is_correct:
            earned_score = round(q_full_score, 4)
            result_status = RESULT_VALID_SCORE
        else:
            earned_score = 0.0
            result_status = RESULT_VALID_ZERO
        clean_steps = (
            [str(s).strip() for s in student_steps if str(s).strip()]
            if isinstance(student_steps, list) else None
        )
        conn.execute(
            """INSERT INTO quiz_attempts
               (id, user_id, subject_id, question_id, knowledge_point_id, knowledge_point_name,
                attempt_no, attempt_kind, user_answer, user_answer_text, correct_option_id,
                is_correct, grade_status, ai_feedback, used_hint, revealed_answer, duration_sec,
                source_task_id, conversation_id, client_token,
                score, full_score, student_steps_json, result_status, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (attempt_id, user_id, subject_id, question_id,
             q["knowledge_point_id"], q["knowledge_point_name"],
             attempt_no, attempt_kind, (user_answer or "").strip() or None, user_answer_text,
             correct_option_id, is_correct, grade_status, ai_feedback,
             1 if used_hint else 0, 1 if revealed else 0,
             duration_sec, source_task_id, conversation_id, client_token,
             earned_score, round(q_full_score, 4),
             json.dumps(clean_steps, ensure_ascii=False) if clean_steps else None,
             result_status, now))
        conn.commit()

        row = conn.execute("SELECT * FROM quiz_attempts WHERE id=?", (attempt_id,)).fetchone()
        result = _attempt_result(row, q)
        result["attempt_kind"] = attempt_kind
        result["attempt_no"] = attempt_no
        result["grade_status"] = grade_status
    except QuizServiceError:
        if conn.in_transaction:
            conn.rollback()
        raise
    except sqlite3.Error as e:
        if conn.in_transaction:
            conn.rollback()
        logger.error(f"作答保存失败: {e}", exc_info=True)
        raise QuizServiceError("作答保存失败", "database_error")
    finally:
        conn.close()

    # ---- 作答已持久化后再做联动（联动失败不影响作答记录，可重试） ----
    linkage: Dict[str, Any] = {}
    if is_correct is not None:
        try:
            import services.learning_handlers  # noqa: F401  确保非 Web 入口下作答联动处理器已注册
            from services.learning_events import emit_event
            ev = emit_event(
                event_type="quiz_attempt_recorded",
                idempotency_key=f"quiz_attempt:{result['attempt_id']}",
                user_id=user_id,
                subject_id=subject_id,
                payload={
                    "attempt_id": result["attempt_id"],
                    "question_id": question_id,
                    "knowledge_point": q["knowledge_point_name"],
                    "knowledge_point_id": q["knowledge_point_id"],
                    "is_correct": bool(is_correct),
                    "attempt_kind": attempt_kind,
                    "source_task_id": source_task_id,
                },
            )
            linkage = {"event_id": ev.get("event_id"), "event_status": ev.get("status"),
                       "handler_errors": ev.get("handler_errors", [])}
        except Exception as e:
            logger.warning(f"作答联动事件发送失败（作答已保存）: {e}")
            linkage = {"event_status": "failed_to_emit", "error": str(e)[:120]}
    else:
        linkage = {"event_status": "skipped", "reason": "待自评作答暂不进入掌握度计算"}

    result["linkage"] = linkage
    return result


def report_error_cause(attempt_id: str, user_id: str, code: str,
                       note: Optional[str] = None) -> Dict[str, Any]:
    """记录学生自报的错因（只允许自己的、答错的作答）。

    这是**学生自评**，不冒充 AI 诊断；不改变判分/掌握度，只用于错题诊所
    与班级错因聚合。重复提交会覆盖为最后一次选择（可改）。
    """
    code = (code or "").strip()
    if code not in ERROR_CAUSES:
        raise QuizServiceError("未知的错因类型", "invalid_request")
    if not attempt_id:
        raise QuizServiceError("缺少作答 ID", "invalid_request")
    note = (note or "").strip()[:200] or None
    conn = _get_db()
    try:
        row = conn.execute("SELECT * FROM quiz_attempts WHERE id=?", (attempt_id,)).fetchone()
        if not row:
            raise QuizServiceError("作答记录不存在", "not_found")
        if row["user_id"] != user_id:
            raise QuizServiceError("无权修改他人的作答", "forbidden")
        if row["is_correct"] != 0:
            raise QuizServiceError("只有答错的题目才能记录错因", "invalid_request")
        conn.execute(
            "UPDATE quiz_attempts SET error_code=?, error_note=?, error_reported_at=? WHERE id=?",
            (code, note, _now(), attempt_id))
        conn.commit()
        return {"attempt_id": attempt_id, "error_code": code,
                "error_label": ERROR_CAUSES[code], "error_note": note}
    except QuizServiceError:
        raise
    except sqlite3.Error as e:
        logger.error(f"记录错因失败: {e}", exc_info=True)
        raise QuizServiceError("记录错因失败", "database_error")
    finally:
        conn.close()


def generate_variant(user_id: str, question_id: str,
                     subject_id: Optional[str] = None) -> Dict[str, Any]:
    """基于原题生成一道同知识点的变式题（答案仍只留在后端）。

    复用 note_service.generate_quiz 的检索与入库链路；只多传一个 variant_of，
    让模型换情境/数字/问法，而不是把原题抄一遍。
    """
    q = check_question_access(
        user_id, question_id, subject_id=subject_id, action="variant", require_not_deleted=True
    )
    if not q["knowledge_point_name"]:
        raise QuizServiceError("该题没有知识点，无法生成变式", "invalid_request")

    from services import note_service
    try:
        result = note_service.generate_quiz(
            subject_id=q["subject_id"],
            topic=q["knowledge_point_name"],
            count=1,
            user_id=user_id,
            variant_of=q["stem"],
        )
    except note_service.NoteServiceError as e:
        raise QuizServiceError(f"变式题生成失败：{e.message}", "generation_failed")
    except Exception as e:
        logger.warning(f"变式题生成失败: {type(e).__name__}: {e}")
        raise QuizServiceError("变式题生成失败，请稍后重试", "generation_failed")

    quiz = result.get("quiz") or []
    if not quiz:
        raise QuizServiceError("这次没有生成出变式题，请稍后重试", "generation_failed")
    return {
        "question": quiz[0],
        "source": result.get("source"),
        "evidence_count": result.get("evidence_count", 0),
        "variant_of": question_id,
    }


def _option_text(options: List[Dict[str, str]], option_id: Optional[str]) -> Optional[str]:
    if not option_id:
        return None
    for o in options:
        if o["id"] == (option_id or "").strip().upper():
            return o["text"]
    return None


def _attempt_result(row, q) -> Dict[str, Any]:
    """构造作答结果（提交后才返回标准答案与解析）"""
    options = json.loads(q["options_json"] or "[]")
    keys = set(row.keys())
    derived = derive_attempt_score_and_status(
        dict(row), float(q.get("full_score") or 1.0) if q else 1.0)
    raw_steps = row["student_steps_json"] if "student_steps_json" in keys else None
    raw_detail = row["scoring_detail_json"] if "scoring_detail_json" in keys else None
    return {
        "attempt_id": row["id"],
        "question_id": row["question_id"],
        "knowledge_point": row["knowledge_point_name"],
        "knowledge_point_id": row["knowledge_point_id"],
        "is_correct": None if row["is_correct"] is None else bool(row["is_correct"]),
        "grade_status": row["grade_status"],
        "score": derived["score"],
        "full_score": derived["full_score"],
        "result_status": row["result_status"] if ("result_status" in keys and row["result_status"]) else derived["result_status"],
        "student_steps": json.loads(raw_steps) if raw_steps else None,
        "scoring_detail": json.loads(raw_detail) if raw_detail else None,
        "ai_feedback": row["ai_feedback"] if "ai_feedback" in keys else None,
        "user_answer": row["user_answer"],
        "user_answer_text": row["user_answer_text"],
        "correct_option_id": row["correct_option_id"],
        "correct_option_text": _option_text(options, row["correct_option_id"]),
        "reference_answer": q["reference_answer"] if q else None,
        "explanation": q["explanation"] if q else None,
        "attempt_no": row["attempt_no"],
        "attempt_kind": row["attempt_kind"],
        "used_hint": bool(row["used_hint"]) if "used_hint" in keys else False,
        "error_code": row["error_code"] if "error_code" in keys else None,
        "error_label": (ERROR_CAUSES.get(row["error_code"])
                        if "error_code" in keys else None),
        "error_note": row["error_note"] if "error_note" in keys else None,
        "created_at": row["created_at"],
    }


def self_evaluate(attempt_id: str, user_id: str, is_correct: bool) -> Dict[str, Any]:
    """
    简答题自评：把 pending_self_eval / ai_graded 的作答标记为自评结果。

    自评结果不等同客观判分，仅作为自评证据记录。

    联动（2026-10-02 补）：
    - 自评**答错** → 补发一条作答事件，让"错题 → 复习安排"联动生效。
      此前自评不参与联动，学生点「我答错了」既不会排复习，错题本之外的
      闭环也不会动。掌握度按 attempt_id 幂等，同一次作答不会被 AI 与自评
      各记一遍（AI 已判过就仍以 AI 的那条为准）。
    - 自评**答对** → **不**补发事件：自评不能证明掌握，也就不能关闭待办复习
      （与 after_reveal 不关闭待办同一原则，避免"点一下就完成复习"）。
    """
    conn = _get_db()
    try:
        row = conn.execute("SELECT * FROM quiz_attempts WHERE id=?", (attempt_id,)).fetchone()
        if not row:
            raise QuizServiceError("作答记录不存在", "not_found")
        if row["user_id"] != user_id:
            raise QuizServiceError("无权操作他人的作答记录", "forbidden")
        # 允许覆盖：pending_self_eval（无判分依据）或 ai_graded（AI 已判，用户不认同）
        if row["grade_status"] not in (GRADE_PENDING_SELF, GRADE_AI_GRADED):
            raise QuizServiceError("该作答已有判分结果，无需自评", "invalid_request")
        # 修复风险 B（2026-10-03）：自评"答对"**不得覆盖 AI 已判的结论**。
        #
        # 此前这里无条件 `UPDATE is_correct/grade_status`，等于把"AI 判错"的证据
        # **从库中抹掉**——之后任何一次重算（例如同一知识点又一次自评答错触发
        # `rebuild_point_from_attempts`）都会让这条错证据消失，既与 AGENTS.md 第 8 节
        # "自评答对…撤不掉那条错误证据"的声明不符，也留下刷分路径
        # （自评答对抹掉记录 + 另一次自评答错触发重算）。
        #
        # 现在：AI 已判过（ai_graded）且学生声称"答对" → 保留 AI 的 is_correct/grade_status，
        # 只把学生的声明写进 ai_feedback 留痕（可审计）；其余情况（pending_self_eval
        # 本就没有判分依据、以及自评"答错"）照旧写入自评结果。
        protect_ai_verdict = bool(is_correct) and row["grade_status"] == GRADE_AI_GRADED
        if protect_ai_verdict:
            conn.execute(
                "UPDATE quiz_attempts SET ai_feedback = COALESCE(ai_feedback, '') || ? WHERE id=?",
                ("；学生自评：答对（不采信，保留 AI 判定）", attempt_id))
        else:
            q_row = conn.execute("SELECT full_score FROM quiz_questions WHERE id=?",
                                 (row["question_id"],)).fetchone()
            full_s = float(q_row["full_score"]) if (q_row and q_row["full_score"]) else 1.0
            new_score = round(full_s, 4) if is_correct else 0.0
            new_status = RESULT_VALID_SCORE if is_correct else RESULT_VALID_ZERO
            conn.execute(
                "UPDATE quiz_attempts SET is_correct=?, grade_status=?, score=?, full_score=?, result_status=? WHERE id=?",
                (1 if is_correct else 0, "self_evaluated", new_score, round(full_s, 4), new_status, attempt_id))
        conn.commit()
        logger.info(f"简答题自评完成: attempt={attempt_id}, is_correct={is_correct}, "
                    f"保留AI判定={protect_ai_verdict}")
        snapshot = dict(row)
    finally:
        conn.close()

    # ---- 自评已持久化后再做联动（联动失败不影响自评记录，可重试） ----
    linkage: Dict[str, Any] = {"event_status": "skipped",
                               "reason": "自评答对不进入复习与掌握证据"}
    if not is_correct:
        try:
            from services.learning_events import emit_event
            ev = emit_event(
                event_type="quiz_attempt_recorded",
                # 与提交作答的幂等键区分：同一次作答的"提交"与"自评"是两次动作
                idempotency_key=f"quiz_self_eval:{attempt_id}",
                user_id=user_id,
                subject_id=snapshot["subject_id"],
                payload={
                    "attempt_id": attempt_id,
                    "question_id": snapshot["question_id"],
                    "knowledge_point": snapshot["knowledge_point_name"],
                    "knowledge_point_id": snapshot["knowledge_point_id"],
                    "is_correct": False,
                    "attempt_kind": snapshot["attempt_kind"],
                    "source_task_id": snapshot["source_task_id"],
                },
            )
            linkage = {"event_id": ev.get("event_id"), "event_status": ev.get("status"),
                       "handler_errors": ev.get("handler_errors", [])}
        except Exception as e:
            logger.warning(f"自评答错的复习联动发送失败（自评已保存）: {e}")
            linkage = {"event_status": "failed_to_emit", "error": str(e)[:120]}

        # ---- 掌握度修正：必须重算，不能只靠补发事件 ----
        #
        # record_evidence 按 attempt_id 幂等：同一作答 AI 已经记过（判对），
        # 补发事件会被直接跳过，掌握度仍停在"对"——这正是"自评后掌握度和
        # 作答记录打架"的根因。所以这里按作答记录**重算**该知识点。
        #
        # 重算口径是"单向从严"（见 mastery_service.rebuild_point_from_attempts）：
        #   「我答错了」采信 → 掌握度拉回"错"；
        #   「我答对了」既不重算也不采信 → 撤不掉 AI 判的那条错误证据。
        try:
            from services import mastery_service
            rebuilt = mastery_service.rebuild_point_from_attempts(
                user_id, snapshot["subject_id"],
                snapshot["knowledge_point_name"] or "")
            linkage["mastery_rebuilt"] = bool(rebuilt.get("rebuilt"))
            linkage["mastery_level"] = rebuilt.get("mastery_level")
        except Exception as e:
            logger.warning(f"自评答错后的掌握度重算失败（自评已保存）: {e}")
            linkage["mastery_rebuilt"] = False

    return {"attempt_id": attempt_id, "is_correct": is_correct,
            "grade_status": "self_evaluated", "linkage": linkage}


# ==================== 作答与错题查询 ====================

def list_attempts(
    user_id: str,
    subject_id: Optional[str] = None,
    question_id: Optional[str] = None,
    limit: int = 100,
) -> List[Dict[str, Any]]:
    """查询作答历史（刷新/重启后仍可查看）"""
    conn = _get_db()
    try:
        q = "SELECT * FROM quiz_attempts WHERE user_id=?"
        p: List[Any] = [user_id]
        if subject_id:
            q += " AND subject_id=?"
            p.append(subject_id)
        if question_id:
            q += " AND question_id=?"
            p.append(question_id)
        q += " ORDER BY created_at DESC, rowid DESC LIMIT ?"
        p.append(limit)
        return [dict(r) for r in conn.execute(q, p).fetchall()]
    finally:
        conn.close()


def questions_by_turns(turn_ids: List[str],
                       user_id: Optional[str] = None) -> Dict[str, List[Dict[str, Any]]]:
    """按轮次批量取题（供历史记录组装：题目要挂在产生它的那一轮下面）。

    一次查询取回所有轮次的题，避免历史列表每条都发一次请求。
    只下发公开字段，不含标准答案。
    """
    ids = [t for t in (turn_ids or []) if t]
    if not ids:
        return {}
    conn = _get_db()
    try:
        marks = ",".join("?" for _ in ids)
        rows = conn.execute(
            "SELECT * FROM quiz_questions WHERE turn_id IN (" + marks + ")"
            " AND (deleted_at IS NULL OR deleted_at = '')"
            " ORDER BY created_at ASC, rowid ASC", tuple(ids)).fetchall()
        out: Dict[str, List[Dict[str, Any]]] = {}
        for r in rows:
            item = to_public(
                r,
                subject_id=r["subject_id"],
                viewer_user_id=user_id,
                check_visibility=True,
            )
            if user_id:
                att = conn.execute(
                    """SELECT id, is_correct, grade_status, user_answer, user_answer_text,
                              attempt_kind, ai_feedback, created_at
                       FROM quiz_attempts
                       WHERE user_id=? AND question_id=?
                       ORDER BY created_at DESC, rowid DESC LIMIT 1""",
                    (user_id, r["id"])).fetchone()
                item["attempt"] = dict(att) if att else None
            out.setdefault(r["turn_id"], []).append(item)
        return out
    finally:
        conn.close()


def list_questions_for_point(subject_id: str, knowledge_point_name: str,
                             user_id: Optional[str] = None,
                             limit: int = 20) -> List[Dict[str, Any]]:
    """列出某知识点下的题目（可选带上该用户最近一次作答）。

    用途：学生点知识地图里的知识点时，把"以前出过的题"重新摆出来——
    否则历史对话里明明写着"已出 3 道题"，却再也找不到那些题、无法作答。
    只下发公开字段（**不含标准答案**）；答案仍只在提交作答或显式查看时给出。
    权限规则与 check_question_access 一致。
    """
    if not subject_id or not knowledge_point_name:
        return []
    try:
        effective_limit = max(0, int(limit))
    except (TypeError, ValueError):
        effective_limit = 20
    if effective_limit == 0:
        return []
    conn = _get_db()
    try:
        rows = conn.execute(
            """SELECT * FROM quiz_questions
               WHERE subject_id=? AND knowledge_point_name=?
                 AND (deleted_at IS NULL OR deleted_at = '')
               ORDER BY created_at DESC, rowid DESC""",
            (subject_id, knowledge_point_name)).fetchall()
        allowed_ids = _filter_accessible_question_ids(
            user_id, subject_id, [r["id"] for r in rows]
        )
        items: List[Dict[str, Any]] = []
        for r in rows:
            if r["id"] not in allowed_ids:
                continue
            item = to_public(
                r,
                subject_id=subject_id,
                viewer_user_id=user_id,
                check_visibility=True,
            )
            if user_id:
                att = conn.execute(
                    """SELECT id, is_correct, grade_status, user_answer, user_answer_text,
                              attempt_kind, ai_feedback, created_at
                       FROM quiz_attempts
                       WHERE user_id=? AND question_id=?
                       ORDER BY created_at DESC, rowid DESC LIMIT 1""",
                    (user_id, r["id"])).fetchone()
                item["attempt"] = dict(att) if att else None
            items.append(item)
            if len(items) >= effective_limit:
                break
        return items
    finally:
        conn.close()


# ==================== 知识点练习选题（P1-2c / P1-3 / P1-4） ====================


def _practice_attempt_summary(row) -> Dict[str, Any]:
    """最新作答摘要（历史/重练视图用）：不含标准答案与解析。"""
    keys = set(row.keys())
    code = row["error_code"] if "error_code" in keys else None
    return {
        "id": row["id"],
        "attempt_id": row["id"],
        "question_id": row["question_id"],
        "attempt_no": row["attempt_no"],
        "attempt_kind": row["attempt_kind"],
        "is_correct": None if row["is_correct"] is None else bool(row["is_correct"]),
        "grade_status": row["grade_status"],
        "result_status": row["result_status"] if "result_status" in keys else None,
        "user_answer": row["user_answer"],
        "user_answer_text": row["user_answer_text"],
        "used_hint": bool(row["used_hint"]) if "used_hint" in keys else False,
        "revealed_answer": bool(row["revealed_answer"]) if "revealed_answer" in keys else False,
        "error_code": code,
        "error_label": ERROR_CAUSES.get(code) if code else None,
        "ai_feedback": row["ai_feedback"] if "ai_feedback" in keys else None,
        "created_at": row["created_at"],
    }


def _latest_practice_attempts(conn: sqlite3.Connection, user_id: str,
                              question_ids: List[str]) -> Dict[str, Dict[str, Any]]:
    """批量取选中题目的「该生最新一次作答」摘要（只取题池内 ID，单次查询）。"""
    ids = list(dict.fromkeys(q for q in question_ids if q))
    if not ids:
        return {}
    marks = ",".join("?" for _ in ids)
    rows = conn.execute(
        f"""SELECT * FROM quiz_attempts
            WHERE user_id=? AND question_id IN ({marks})
            ORDER BY created_at DESC, rowid DESC""",
        [user_id] + ids).fetchall()
    out: Dict[str, Dict[str, Any]] = {}
    for row in rows:
        qid = row["question_id"]
        if qid not in out:
            out[qid] = _practice_attempt_summary(row)
    return out


def _knowledge_point_name_owners(conn: sqlite3.Connection,
                                 subject_id: str) -> Dict[str, set]:
    """本学科「名称/别名（归一化）→ KP ID 集合」索引。

    用于（1）无 kp_id 时唯一精确名解析；（2）旧无 ID 题兼容时判断
    「该名称在本学科是否唯一指向某个 KP」。不做 contained/子串索引。
    """
    owners: Dict[str, set] = {}
    for row in conn.execute(
            "SELECT id, name, normalized_name FROM knowledge_points WHERE subject_id=?",
            (subject_id,)).fetchall():
        for key in (row["normalized_name"], normalize_kp_name(row["name"])):
            if key:
                owners.setdefault(key, set()).add(row["id"])
    try:
        alias_rows = conn.execute(
            "SELECT knowledge_point_id, alias, normalized_alias "
            "FROM knowledge_point_aliases WHERE subject_id=?",
            (subject_id,)).fetchall()
    except sqlite3.Error:
        # 旧库可能尚未建别名表：仅少别名匹配，不影响按 kp_id 的规范查询。
        alias_rows = []
    for row in alias_rows:
        for key in (row["normalized_alias"], normalize_kp_name(row["alias"])):
            if key:
                owners.setdefault(key, set()).add(row["knowledge_point_id"])
    return owners


def _kp_alias_norms(conn: sqlite3.Connection, kp_id: str) -> set:
    try:
        rows = conn.execute(
            "SELECT alias, normalized_alias FROM knowledge_point_aliases "
            "WHERE knowledge_point_id=?", (kp_id,)).fetchall()
    except sqlite3.Error:
        return set()
    out = set()
    for row in rows:
        for key in (row["normalized_alias"], normalize_kp_name(row["alias"])):
            if key:
                out.add(key)
    return out


def _practice_empty_payload(mode: str, state: str, requested: Dict[str, Any],
                            warnings: List[str],
                            kp: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    return {
        "mode": mode,
        "state": state,
        "kp": kp,
        "requested": requested,
        "questions": [],
        "history_questions": [],
        "counts": {"total": 0, "answerable": 0, "history": 0},
        "warnings": warnings,
    }


def list_practice_questions(subject_id: str, user_id: str,
                            knowledge_point: Optional[str] = None,
                            kp_id: Optional[str] = None,
                            view: Optional[str] = "answerable",
                            limit: int = 20) -> Dict[str, Any]:
    """知识点练习选题：KP ID 权威、可答优先、历史单列、显式重练。

    与旧 ``list_questions_for_point`` 的区别：
    - 归属：``kp_id`` 优先并校验属于 ``subject_id``；无效/跨学科 → state
      ``invalid_kp``，绝不按名称回退。没有 ``kp_id`` 时只有本学科内唯一
      精确/归一化名称（含别名）才解析；不唯一或没有 → ``ambiguous_kp``。
      旧无 ID 题（knowledge_point_id 为空）仅在该名称本学科唯一指向此 KP
      时按精确名兼容；不做 contained/子串匹配。
    - 可答优先：题池中当前学生没有任何 attempt 的题为 answerable，在
      LIMIT 之前先取（按 created_at desc, rowid desc）；已做题进
      ``history_questions``（按最新 attempt 时间倒序 + 脱敏摘要）。
    - 状态：``ready`` / ``exhausted`` / ``empty`` / ``invalid_kp`` /
      ``ambiguous_kp``。查询失败抛错（不返回空题池）。
    - view=review：显式重练已做过的题。``questions`` 的 ``attempt`` 为
      None（不锁提交），``latest_attempt`` 仍给出上次摘要；提交仍由
      submit_attempt 自动标 review / after_reveal，不重置旧 attempt。
    """
    raw_view = str(view if view is not None else "answerable").strip().lower()
    mode = raw_view if raw_view in ("answerable", "review") else "answerable"
    requested = {
        "kp_id": (str(kp_id).strip() if kp_id is not None else "") or None,
        "knowledge_point": (str(knowledge_point).strip() if knowledge_point is not None else "") or None,
    }
    warnings: List[str] = []
    if raw_view not in ("", "answerable", "review"):
        warnings.append("view 参数无效，已按 answerable 处理。")
    try:
        effective_limit = max(1, int(limit))
    except (TypeError, ValueError):
        effective_limit = 20

    conn = None
    try:
        conn = _get_db()

        # ---- 1) 解析知识点：kp_id 优先且严格校验学科归属 ----
        if requested["kp_id"]:
            row = conn.execute(
                "SELECT id, name, subject_id FROM knowledge_points WHERE id=?",
                (requested["kp_id"],)).fetchone()
            if row is None:
                warnings.append(
                    f"知识点 ID「{requested['kp_id']}」不存在，未按名称回退；请重新从学情档案或图谱进入。")
                return _practice_empty_payload(mode, "invalid_kp", requested, warnings)
            if row["subject_id"] != subject_id:
                warnings.append(
                    f"知识点 ID「{requested['kp_id']}」不属于当前学科，未按名称回退；请重新从学情档案或图谱进入。")
                return _practice_empty_payload(mode, "invalid_kp", requested, warnings)
            kp = {"knowledge_point_id": row["id"], "knowledge_point": row["name"]}
            norm_name = normalize_kp_name(requested["knowledge_point"])
            if (norm_name and norm_name != normalize_kp_name(row["name"])
                    and norm_name not in _kp_alias_norms(conn, row["id"])):
                warnings.append("knowledge_point 与 kp_id 不一致，已按 kp_id 为准。")
        else:
            kp_name = requested["knowledge_point"]
            if not kp_name:
                warnings.append("缺少 kp_id 与 knowledge_point，无法确定知识点。")
                return _practice_empty_payload(mode, "ambiguous_kp", requested, warnings)
            owners = _knowledge_point_name_owners(conn, subject_id)
            norm_name = normalize_kp_name(kp_name)
            hit_ids = set(owners.get(norm_name) or set()) if norm_name else set()
            # 只认本学科 knowledge_points 中真实存在的 KP（别名必须指向本学科 KP）。
            if hit_ids:
                marks = ",".join("?" for _ in hit_ids)
                valid_ids = {r["id"] for r in conn.execute(
                    f"SELECT id FROM knowledge_points WHERE subject_id=? AND id IN ({marks})",
                    [subject_id] + sorted(hit_ids)).fetchall()}
                hit_ids &= valid_ids
            if not hit_ids:
                warnings.append(
                    f"未找到与「{kp_name}」唯一精确匹配的知识点（不做子串/包含匹配）；请使用 kp_id 重新进入。")
                return _practice_empty_payload(mode, "ambiguous_kp", requested, warnings)
            if len(hit_ids) > 1:
                warnings.append(
                    f"知识点名称「{kp_name}」匹配到多个知识点，无法唯一确定；请使用 kp_id 重新进入。")
                return _practice_empty_payload(mode, "ambiguous_kp", requested, warnings)
            resolved_id = next(iter(hit_ids))
            row = conn.execute(
                "SELECT id, name FROM knowledge_points WHERE id=? AND subject_id=?",
                (resolved_id, subject_id)).fetchone()
            if row is None:
                warnings.append("知识点解析失败，请使用 kp_id 重新进入。")
                return _practice_empty_payload(mode, "ambiguous_kp", requested, warnings)
            kp = {"knowledge_point_id": row["id"], "knowledge_point": row["name"]}

        kp_id_value = kp["knowledge_point_id"]
        kp_norm = normalize_kp_name(kp["knowledge_point"])
        owners = _knowledge_point_name_owners(conn, subject_id)

        # ---- 2) 题池：规范 KP ID 的题 + 唯一精确名的旧无 ID 题 ----
        # 按该生 attempt 汇总（一次查询），因此 answerable 的选择不受 LIMIT 影响。
        rows = conn.execute(
            """SELECT q.*, q.rowid AS _practice_q_rowid,
                      COUNT(a.id) AS _practice_attempt_count,
                      MAX(a.created_at || '|' || printf('%012d', a.rowid))
                          AS _practice_last_attempt_key
               FROM quiz_questions q
               LEFT JOIN quiz_attempts a
                      ON a.question_id = q.id AND a.user_id = ?
               WHERE q.subject_id = ?
                 AND (q.deleted_at IS NULL OR q.deleted_at = '')
                 AND (q.knowledge_point_id = ?
                      OR q.knowledge_point_id IS NULL OR q.knowledge_point_id = '')
               GROUP BY q.id
               ORDER BY q.created_at DESC, q.rowid DESC""",
            (user_id, subject_id, kp_id_value)).fetchall()

        allowed_ids = _filter_accessible_question_ids(
            user_id, subject_id, [r["id"] for r in rows]
        )
        candidates = []
        legacy_ambiguous_skipped = 0
        for row in rows:
            if row["id"] not in allowed_ids:
                continue
            if (row["knowledge_point_id"] or "") == kp_id_value:
                candidates.append(row)
                continue
            # 旧无 ID 行：仅当该名称（归一化精确）在本学科唯一指向此 KP 时兼容。
            row_norm = normalize_kp_name(row["knowledge_point_name"] or "")
            name_owners = owners.get(row_norm) or set()
            if row_norm == kp_norm and name_owners == {kp_id_value}:
                candidates.append(row)
            elif row_norm == kp_norm and kp_id_value in name_owners:
                legacy_ambiguous_skipped += 1
        if legacy_ambiguous_skipped:
            warnings.append(
                "有 " + str(legacy_ambiguous_skipped) + " 道仅带知识点名称的旧题：该名称在本学科不唯一，"
                "无法确定归属，已排除。")

        total = len(candidates)
        answerable_rows = [r for r in candidates
                           if int(r["_practice_attempt_count"] or 0) == 0]
        history_rows = [r for r in candidates
                        if int(r["_practice_attempt_count"] or 0) > 0]
        history_rows.sort(
            key=lambda r: (r["_practice_last_attempt_key"] or "",
                           r["created_at"] or "", r["_practice_q_rowid"] or 0),
            reverse=True)
        answerable_count = len(answerable_rows)
        history_count = len(history_rows)

        if total == 0:
            state = "empty"
            warnings.append("该知识点下暂无可用题目。")
        elif mode == "answerable":
            state = "ready" if answerable_count else "exhausted"
            if state == "exhausted":
                warnings.append("该知识点的题目已全部作答；可显式选择「重练已做过的题」。")
        else:
            state = "ready" if history_count else "empty"
            if state == "empty":
                warnings.append("该知识点还没有已作答的题目可重练。")

        if mode == "review":
            selected_questions = history_rows[:effective_limit]
            selected_history = history_rows[:effective_limit]
        else:
            selected_questions = answerable_rows[:effective_limit]
            selected_history = history_rows[:effective_limit]

        summary_ids = [r["id"] for r in selected_history] + [r["id"] for r in selected_questions]
        summaries = _latest_practice_attempts(conn, user_id, summary_ids)

        def _build_item(row, history_item: bool) -> Dict[str, Any]:
            item = to_public(
                row,
                subject_id=subject_id,
                viewer_user_id=user_id,
                check_visibility=True,
            )
            summary = summaries.get(row["id"])
            item["attempt_count"] = int(row["_practice_attempt_count"] or 0)
            item["latest_attempt"] = summary
            # history 卡片带 attempt 摘要（只读）；answerable / review 的 question
            # attempt 为 None，保证仅 review 显式重练可提交。
            item["attempt"] = summary if history_item else None
            return item

        questions = [_build_item(r, False) for r in selected_questions]
        history_questions = [_build_item(r, True) for r in selected_history]

        return {
            "mode": mode,
            "state": state,
            "kp": kp,
            "requested": requested,
            "questions": questions,
            "history_questions": history_questions,
            "counts": {"total": total, "answerable": answerable_count, "history": history_count},
            "warnings": warnings,
        }
    except sqlite3.Error as e:
        logger.error(f"知识点练习选题查询失败: {e}", exc_info=True)
        raise QuizServiceError("题目查询失败，请稍后重试", "database_error")
    finally:
        if conn is not None:
            conn.close()


def _question_attempt_history(conn: sqlite3.Connection, user_id: str,
                              question_id: str, limit: int = 20) -> List[Dict[str, Any]]:
    """获取该生在单题上的脱敏作答历史（最新在前，不含标准答案与解析）。"""
    effective_limit = max(1, min(int(limit or 20), 50))
    rows = conn.execute(
        """SELECT * FROM quiz_attempts
           WHERE user_id=? AND question_id=?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?""",
        (user_id, question_id, effective_limit),
    ).fetchall()
    return [_practice_attempt_summary(r) for r in rows]


def _is_question_in_wrong_book(conn: sqlite3.Connection, user_id: str,
                               question_id: str) -> bool:
    """判断题目当前是否仍在学生错题本中（与 list_wrong_questions 同口径）。"""
    row = conn.execute(
        """SELECT is_correct FROM quiz_attempts
           WHERE user_id = ? AND question_id = ?
             AND is_correct IS NOT NULL
             AND is_correct != ''
             AND COALESCE(NULLIF(attempt_kind, ''), 'independent') IN ('independent', 'review')
             AND NOT (
                 COALESCE(grade_status, '') = 'self_evaluated'
                 AND LOWER(TRIM(CAST(is_correct AS TEXT))) NOT IN ('0', 'false', 'no')
             )
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1""",
        (user_id, question_id),
    ).fetchone()
    if row is None or row["is_correct"] is None or row["is_correct"] == "":
        return False
    from services import mastery_service
    return not mastery_service._truthy_correct(row["is_correct"])


def _source_task_channel_map(user_id: str, task_ids: List[str]) -> Dict[str, Dict[str, Optional[str]]]:
    """批量识别错题来源任务属于教师作业还是自主练习（只读，按 user_id 隔离并分批查询）。"""
    ids = list(dict.fromkeys(str(t).strip() for t in (task_ids or []) if str(t or "").strip()))
    if not ids or not user_id:
        return {}
    try:
        from services import learning_service
        lconn = learning_service._get_db()
        try:
            out: Dict[str, Dict[str, Optional[str]]] = {}
            for i in range(0, len(ids), 400):
                chunk = ids[i:i + 400]
                marks = ",".join("?" for _ in chunk)
                rows = lconn.execute(
                    f"SELECT id, source, assignment_id FROM learning_tasks WHERE user_id = ? AND id IN ({marks})",
                    [user_id, *chunk],
                ).fetchall()
                for r in rows:
                    src = str(r["source"] or "").strip()
                    aid = r["assignment_id"]
                    is_teacher = (src == "teacher_assignment") or bool(aid)
                    out[str(r["id"])] = {
                        "source_channel": "teacher_assignment" if is_teacher else "self_practice",
                        "source_assignment_id": str(aid) if aid else None,
                    }
            return out
        finally:
            lconn.close()
    except Exception as e:
        logger.debug(f"读取错题来源任务渠道跳过: {e}")
        return {}


def get_question_for_practice(
    user_id: str,
    question_id: str,
    subject_id: Optional[str] = None,
) -> Dict[str, Any]:
    """单题只读获取（原题重做/查看题面）：严格鉴权、不下发答案、不登记已看答案。

    与 `get_wrong_question_detail` 的核心区别：
    - 绝不调用 `reveal_answer`，不写入 `quiz_answer_revealed` 事件；
    - 仅通过 `to_public(..., check_visibility=True)` 输出公开题面与非答案元数据；
    - 返回脱敏历史作答列表（无 `correct_option_id` / `reference_answer` / `explanation`），
      并告知该题此前是否已揭晓过答案（`revealed`）及是否仍在错题本中（`in_wrong_book`）。
    """
    if not user_id or not question_id:
        raise QuizServiceError("缺少必要参数", "invalid_request")

    q = check_question_access(
        user_id,
        question_id,
        subject_id=subject_id,
        action="read",
        require_not_deleted=True,
    )
    q_subject_id = q["subject_id"]
    public_item = to_public(
        q,
        subject_id=q_subject_id,
        viewer_user_id=user_id,
        check_visibility=True,
    )
    public_item["subject_id"] = q_subject_id

    conn = _get_db()
    try:
        attempt_history = _question_attempt_history(conn, user_id, question_id, limit=20)
        attempt_count = _attempt_count(conn, user_id, question_id)
        in_wrong_book = _is_question_in_wrong_book(conn, user_id, question_id)
    finally:
        conn.close()

    try:
        revealed = has_revealed(user_id, question_id)
    except Exception as e:
        logger.warning(
            f"读取单题揭晓状态失败（按未揭晓 fail-closed 展示）: question={question_id}, err={e}"
        )
        revealed = False

    latest_attempt = attempt_history[0] if attempt_history else None
    public_item["attempt_count"] = attempt_count
    public_item["latest_attempt"] = latest_attempt
    public_item["attempt_history"] = attempt_history
    public_item["revealed"] = revealed
    # 重练场景刻意不锁提交：attempt 为 None，历史作答通过 latest_attempt / attempt_history 展示
    public_item["attempt"] = None

    kp_id = q.get("knowledge_point_id") or None
    kp_name = q.get("knowledge_point_name") or None
    kp_obj = (
        {"knowledge_point_id": kp_id, "knowledge_point": kp_name}
        if (kp_id or kp_name)
        else None
    )
    return {
        "question": public_item,
        "subject_id": q_subject_id,
        "kp": kp_obj,
        "revealed": revealed,
        "in_wrong_book": in_wrong_book,
        "attempt_count": attempt_count,
        "latest_attempt": latest_attempt,
        "attempt_history": attempt_history,
    }


def list_wrong_questions(user_id: str, subject_id: Optional[str] = None,
                         include_answers: bool = False) -> List[Dict[str, Any]]:
    """
    错题本：按题目聚合最近一次作答状态。

    仅当"最近一次作答为错"时进入错题本；重做答对后移出列表，
    但历史作答记录保留（不删除错误过程）。

    答案隔离（阶段一补验）：**默认不下发标准答案与解析**。
    列表只用于"提醒我还有哪些错题"。学生点击"查看解析"时走
    `get_wrong_question_detail()`，该调用会在后端登记"已查看答案"，
    因此之后再答对不会被视为独立掌握证据。

    若该题此前已被显式查看过（revealed=True），答案已暴露过，
    这里就直接带上，避免重复请求。
    """
    conn = _get_db()
    try:
        q = """
        SELECT a.*, qs.stem, qs.question_type, qs.deleted_at, qs.options_json,
               qs.explanation, qs.reference_answer,
               qs.correct_option_id AS question_correct_option_id,
               qs.textbook_source_json AS question_textbook_source_json
        FROM quiz_attempts a
        JOIN (
            SELECT question_id, MAX(created_at || '|' || printf('%012d', rowid)) AS latest
            FROM quiz_attempts
            WHERE user_id = ?
              AND is_correct IS NOT NULL
              AND is_correct != ''
              AND COALESCE(NULLIF(attempt_kind, ''), 'independent') IN ('independent', 'review')
              AND NOT (
                  COALESCE(grade_status, '') = 'self_evaluated'
                  AND LOWER(TRIM(CAST(is_correct AS TEXT))) NOT IN ('0', 'false', 'no')
              )
            GROUP BY question_id
        ) l ON l.question_id = a.question_id
           AND l.latest = (a.created_at || '|' || printf('%012d', a.rowid))
        JOIN quiz_questions qs ON qs.id = a.question_id
        WHERE a.user_id = ?
        """
        p: List[Any] = [user_id, user_id]
        if subject_id:
            q += " AND a.subject_id = ?"
            p.append(subject_id)
        q += " ORDER BY a.created_at DESC, a.rowid DESC"
        rows = conn.execute(q, p).fetchall()
        task_channels = _source_task_channel_map(
            user_id,
            [r["source_task_id"] for r in rows if "source_task_id" in r.keys() and r["source_task_id"]],
        )
        from services import mastery_service
        wrong: List[Dict[str, Any]] = []
        for r in rows:
            if (r["is_correct"] is None or r["is_correct"] == ""
                    or mastery_service._truthy_correct(r["is_correct"])):
                continue
            options = json.loads(r["options_json"] or "[]")
            reveal_check_failed = False
            try:
                revealed = has_revealed(user_id, r["question_id"])
            except Exception as e:
                logger.warning(
                    f"读取错题揭晓状态失败（按未揭晓 fail-closed 处理）: question={r['question_id']}, err={e}"
                )
                revealed = False
                reveal_check_failed = True
            expose = False if reveal_check_failed else (include_answers or revealed)
            correct_id = r["question_correct_option_id"]
            src_tid = str(r["source_task_id"]) if ("source_task_id" in r.keys() and r["source_task_id"]) else ""
            channel_info = task_channels.get(src_tid) or {}
            item: Dict[str, Any] = {
                "question_id": r["question_id"],
                "subject_id": r["subject_id"],
                "question_type": r["question_type"],
                "deleted": bool((r["deleted_at"] or "").strip()) if "deleted_at" in r.keys() else False,
                "source_channel": channel_info.get("source_channel") or "self_practice",
                "source_assignment_id": channel_info.get("source_assignment_id"),
                "stem": r["stem"],
                "options": options,
                "knowledge_point": r["knowledge_point_name"],
                "knowledge_point_id": r["knowledge_point_id"],
                "user_answer": r["user_answer"],
                "user_answer_text": r["user_answer_text"],
                "last_attempt_at": r["created_at"],
                "attempt_count": _attempt_count(conn, user_id, r["question_id"]),
                # AI 对用户自己作答的评判理由：不属于"标准答案"，因此不受答案隔离限制
                "ai_feedback": r["ai_feedback"] if "ai_feedback" in r.keys() else None,
                # 答案是否已下发：前端据此显示"查看解析"或直接显示答案
                "revealed": revealed,
                "answers_included": expose,
                "error_code": r["error_code"] if "error_code" in r.keys() else None,
                "error_label": (ERROR_CAUSES.get(r["error_code"])
                                if "error_code" in r.keys() else None),
                "error_note": r["error_note"] if "error_note" in r.keys() else None,
                "teacher_regraded": (
                    r["teacher_is_correct"] is not None
                    if "teacher_is_correct" in r.keys() else False
                ),
                "teacher_reason": (
                    r["teacher_reason"] if "teacher_reason" in r.keys() else None
                ),
                "teacher_graded_at": (
                    r["teacher_graded_at"] if "teacher_graded_at" in r.keys() else None
                ),
                "textbook_source": sanitize_textbook_source(
                    r["question_textbook_source_json"] if "question_textbook_source_json" in r.keys() else None,
                    subject_id=r["subject_id"],
                    viewer_user_id=user_id,
                    check_visibility=not include_answers,
                ),
            }
            if expose:
                item.update({
                    "correct_option_id": correct_id,
                    "correct_option_text": _option_text(options, correct_id),
                    "explanation": r["explanation"],
                    "reference_answer": r["reference_answer"],
                })
            wrong.append(item)
        return wrong
    finally:
        conn.close()


def get_wrong_question_detail(user_id: str, question_id: str) -> Dict[str, Any]:
    """
    查看某道错题的答案与解析（**会登记"已查看答案"**）。

    登记后该题的后续作答会被记为 after_reveal，不计入独立掌握证据，
    因此"从错题本看到答案再答对"不会被算作真实掌握。

    仅允许查看自己错过的题（防止用任意 question_id 刷答案）。
    """
    if not user_id or not question_id:
        raise QuizServiceError("缺少必要参数", "invalid_request")

    # 1) 必须是自己的错题（最近一次作答为错）
    wrong_items = list_wrong_questions(user_id, None, include_answers=False)
    target = next((w for w in wrong_items if w["question_id"] == question_id), None)
    if not target:
        raise QuizServiceError("该题不在你的错题本中", "forbidden")

    q = get_question_admin(question_id)
    if not q:
        raise QuizServiceError("题目不存在", "not_found")

    # 2) 登记"已查看答案"（幂等；后端持久化，换客户端 / 重开页面同样生效）
    # 错题本已确认该生作答过此题，允许查看软删除题的历史解析，仍执行学科/作业绑定权限校验。
    exposed = reveal_answer(question_id, user_id, require_not_deleted=False)

    options = json.loads(q["options_json"] or "[]")
    return {
        "question_id": question_id,
        "stem": q["stem"],
        "question_type": q["question_type"],
        "options": options,
        "knowledge_point": q["knowledge_point_name"],
        "knowledge_point_id": q["knowledge_point_id"],
        "user_answer": target.get("user_answer"),
        "user_answer_text": target.get("user_answer_text"),
        "correct_option_id": exposed.get("correct_option_id"),
        "correct_option_text": _option_text(options, exposed.get("correct_option_id")),
        "reference_answer": exposed.get("reference_answer"),
        "explanation": exposed.get("explanation"),
        "ai_feedback": target.get("ai_feedback"),
        "error_code": target.get("error_code"),
        "error_label": target.get("error_label"),
        "error_note": target.get("error_note"),
        "revealed": True,
        "reveal_recorded": True,
        "note": "已登记查看答案：该题后续作答不计入独立掌握证据",
    }


def _attempt_count(conn: sqlite3.Connection, user_id: str, question_id: str) -> int:
    return conn.execute(
        "SELECT COUNT(*) AS c FROM quiz_attempts WHERE user_id=? AND question_id=?",
        (user_id, question_id)).fetchone()["c"]


def get_quiz_stats(user_id: str, subject_id: Optional[str] = None) -> Dict[str, Any]:
    """作答统计（只统计有客观判分/自评结果的作答）"""
    conn = _get_db()
    try:
        q = ("SELECT COUNT(*) AS total, "
             "SUM(CASE WHEN is_correct=1 THEN 1 ELSE 0 END) AS correct, "
             "SUM(CASE WHEN is_correct=0 THEN 1 ELSE 0 END) AS wrong, "
             "SUM(CASE WHEN grade_status='pending_self_eval' THEN 1 ELSE 0 END) AS pending "
             "FROM quiz_attempts WHERE user_id=?")
        p: List[Any] = [user_id]
        if subject_id:
            q += " AND subject_id=?"
            p.append(subject_id)
        row = conn.execute(q, p).fetchone()
        total = row["total"] or 0
        correct = row["correct"] or 0
        wrong = row["wrong"] or 0
        graded = correct + wrong
        return {
            "total_attempts": total,
            "correct": correct,
            "wrong": wrong,
            "pending_self_eval": row["pending"] or 0,
            "accuracy": round(correct / graded, 4) if graded else None,
        }
    finally:
        conn.close()


__all__ = [
    "QuizServiceError",
    "to_public",
    "build_options",
    "map_answer_to_option",
    "persist_questions",
    "get_question_public",
    "get_question_for_practice",
    "get_question_admin",
    "check_question_access",
    "reveal_answer",
    "has_revealed",
    "submit_attempt",
    "report_error_cause",
    "generate_variant",
    "ERROR_CAUSES",
    "self_evaluate",
    "grade_short_answer_with_ai",
    "list_attempts",
    "list_wrong_questions",
    "get_wrong_question_detail",
    "get_quiz_stats",
]
