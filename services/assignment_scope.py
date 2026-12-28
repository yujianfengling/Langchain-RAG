"""作业定向学生范围解析纯函数模块（单一权威语义，零 DB / 循环导入副作用）。

明确区分两类语义：
1. 数据库读取（`parse_target_scope_raw`）：
   - 合法历史 SQL `NULL` → `(None, False)`（整班）
   - 合法非空字符串数组 → `(去重后的列表, True)`（指定学生）
   - 空数组 `[]` / 损坏 JSON / JSON 字面量 `"null"` / 非数组（对象、数字、字符串、布尔等） /
     纯空白字符串 / 混入非字符串或空白成员的数组 → `([], True)`（fail-closed，无授权范围）
   - 绝不将数字、布尔值等非法 ID 强转为字符串。

2. API 写入校验（`validate_target_student_ids_input`）：
   - `None` → `None`（合法整班发布契约）
   - 非 `list`/`tuple`/`set`、空集合、混入非字符串（含数字/布尔/None/容器）或空白项 → 抛 `ValueError`
   - 合法非空字符串集合 → 去重保序列表
"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Optional, Tuple


def _validate_strict_id_list(vals: Any) -> Tuple[Optional[List[str]], bool]:
    if not isinstance(vals, list) or not vals:
        return [], True
    cleaned: List[str] = []
    seen = set()
    for item in vals:
        if not isinstance(item, str):
            return [], True
        s = item.strip()
        if not s:
            return [], True
        if s not in seen:
            seen.add(s)
            cleaned.append(s)
    return (cleaned, True) if cleaned else ([], True)


def parse_target_scope_raw(
    raw_json: Any,
    *,
    has_raw: bool = True,
    parsed_fallback: Any = None,
) -> Tuple[Optional[List[str]], bool]:
    """严格解析数据库中作业定向范围，返回 `(target_student_ids_or_none, is_targeted)`。"""
    if has_raw:
        if raw_json is None:
            if parsed_fallback is None:
                return None, False
            return _validate_strict_id_list(parsed_fallback)
        if not isinstance(raw_json, str):
            return [], True
        stripped = raw_json.strip()
        if not stripped:
            return [], True
        try:
            decoded = json.loads(stripped)
        except (TypeError, ValueError):
            return [], True
        if decoded is None or not isinstance(decoded, list):
            return [], True
        return _validate_strict_id_list(decoded)

    if parsed_fallback is None:
        return None, False
    return _validate_strict_id_list(parsed_fallback)


def validate_target_student_ids_input(raw: Any) -> Optional[List[str]]:
    """严格校验 API 写入的定向学生名单；合法 `None` 返回 `None`，异常输入抛 `ValueError`。"""
    if raw is None:
        return None
    if not isinstance(raw, (list, tuple, set)):
        raise ValueError("分层指派目标学生名单格式错误")
    if isinstance(raw, set):
        items = list(raw)
    else:
        items = list(raw)
    if not items:
        raise ValueError("分层指派目标学生名单不能为空")
    cleaned: List[str] = []
    seen = set()
    for item in items:
        if not isinstance(item, str):
            raise ValueError("分层指派目标学生名单包含非法成员，必须为非空字符串 ID")
        s = item.strip()
        if not s:
            raise ValueError("分层指派目标学生名单包含空白成员")
        if s not in seen:
            seen.add(s)
            cleaned.append(s)
    if not cleaned:
        raise ValueError("分层指派目标学生名单不能为空")
    return cleaned


def is_student_in_scope(targets: Optional[List[str]], user_id: Optional[str]) -> bool:
    """判断学生是否属于已解析的目标范围（`None` 表示整班，`[]` 表示无授权范围）。"""
    if targets is None:
        return True
    uid = str(user_id or "").strip()
    if not uid or not targets:
        return False
    return uid in set(targets)


def assignment_targets_student(
    assignment: Optional[Dict[str, Any]],
    user_id: Optional[str],
) -> bool:
    """判断作业记录是否面向指定学生（优先直读原始 `target_student_ids_json`，严格 fail-closed）。"""
    if not assignment:
        return False
    if "target_student_ids_json" in assignment:
        targets, _ = parse_target_scope_raw(
            assignment.get("target_student_ids_json"),
            has_raw=True,
        )
    elif "target_student_ids" in assignment:
        targets, _ = parse_target_scope_raw(
            None,
            has_raw=False,
            parsed_fallback=assignment.get("target_student_ids"),
        )
    else:
        targets = None
    return is_student_in_scope(targets, user_id)


__all__ = [
    "parse_target_scope_raw",
    "validate_target_student_ids_input",
    "is_student_in_scope",
    "assignment_targets_student",
]
