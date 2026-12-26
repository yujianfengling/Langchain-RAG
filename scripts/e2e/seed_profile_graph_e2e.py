#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""个人学情档案 × 知识图谱 阶段一：隔离 E2E 种子数据生成器（P0-2 安全边界版）。

目标
----
在 **workspace 之外的专用隔离 run 根** 下每次新建一个唯一 run 目录：
  <run_root>/run-<YYYYMMDD-HHMMSS>-<6hex>/data|shots|manifest|logs/
默认 run_root = E:\\WORKBUDDY\\Game\\git_text_e2e_rework_runs（仓库外、独立于 reviewer 与旧 phase1 证据）。
run 根的 marker 与 run 的 marker 用于显式 --reset-owned 的双重所有权校验。

安全边界（P0-2 返工）
----------------------
* 默认**只新建**，不清空/不覆盖任何旧 data、shots、reviewer 或旧 phase1 证据目录。
* --data-dir 仅允许 全新/空目录；或 --reset-owned 且专属根+root/run marker+非链接的 <root>/run-*/data。
* 拒绝：空/相对路径、仓库、仓库父目录/祖先、正式 data/、git_text_release、reviewer 目录、旧 phase1
  证据目录、任意已有非空目录、symlink/junction（含已存在祖先分量）、清单越出 run 边界。
* 拒绝发生在任何删除/写入之前；拒绝路径绝不调用删除函数。
* 强制禁用真实模型/联网：DEEPSEEK_API_KEY 等用无效占位符 e2e-disabled-xxx 覆盖，0 次模型调用。
* 图谱 JSON 通过 `rag.vector_store._safe_dir_name` 写入本次 run 的 data/knowledge_graph/；
  learning_map 写入隔离 learning_map.db；两处都不写个人数据（个人状态只落库表）。

种子内容（固定账号，可重复）
--------------------------
* 授权教师 e2e_teacher（课程 owner）、两名学生 student_a/student_b（同班）、
  无权限教师 teacher_unauth、无权限学生 student_unauth；口令每次随机写隔离 manifest。
* 课程 + 班级 + 成员；6 个知识点：符号规则 → 去括号 → 整式化简 → 解一元方程，并含 合并同类项 / 移项。
* knowledge_point_id / graph_node_id / map_node_id 三套 ID 全不同；1 份已发布正式作业（9 题）。
* 甲：整式化简 0对2错(weak, priority_target) / 去括号 1错(负号错误) / 合并同类项 跨日已巩固 /
  解一元方程 2对但 FSRS 低保持率(待复习) / 符号规则、移项 未评估；
* 乙：符号规则 跨日已巩固 / 去括号+整式化简 巩固中 / 解一元方程 1错 / 合并同类项、移项 未评估。
* 2 条现场补测；1 道未作答的去括号单选题供真实针对性练习（不触发模型出题）。

历史作答直接写 quiz_attempts（真实 source_task_id/步骤/评分点/教师批阅）再 rebuild 掌握度以固定跨日日期；
C3 的作答走真实 UI→API。详细故事见 docs/integration/09_PROFILE_GRAPH_E2E.md。

输出
----
在本次 run 边界内写 manifest（默认 <run>/manifest/e2e_seed_manifest.json）并更新 <run_root>/LATEST.json；
包含 run_dir/data_dir/shots_dir/logs_dir/manifest、全部 ID、随机口令、期望状态、图谱 sha256。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import shutil
import sys
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Optional

PROJECT_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BASE_URL = "http://127.0.0.1:8013"

# 测试口令每次 seed 随机生成（也可由 E2E_TEST_PASSWORD 覆盖），只写入仓库外的隔离 manifest。
PASS = os.environ.get("E2E_TEST_PASSWORD") or ("E2e-" + secrets.token_urlsafe(18))
USERNAMES = {
    "teacher": "e2e_teacher",
    "teacher_unauth": "e2e_teacher_unauth",
    "student_a": "e2e_student_a",
    "student_b": "e2e_student_b",
    "student_unauth": "e2e_student_unauth",
}
DISPLAY_NAMES = {
    "teacher": "林老师",
    "teacher_unauth": "吴老师",
    "student_a": "陈小甲",
    "student_b": "周小乙",
    "student_unauth": "赵同学",
}

COURSE_TITLE = "七年级整式运算 E2E 课程"
CLASS_NAME = "七年级(1)班"
ASSIGNMENT_TITLE = "整式运算阶段一正式作业"

# ---- 知识点 / 图谱节点 / 学习路线节点（三套 ID 全不同）----
KP_ORDER = ["符号规则", "去括号", "整式化简", "合并同类项", "解一元方程", "移项"]
GRAPH_NODE_IDS = {
    "符号规则": "gn_symbol_rules",
    "去括号": "gn_bracket",
    "整式化简": "gn_simplify",
    "合并同类项": "gn_combine",
    "解一元方程": "gn_equation",
    "移项": "gn_transpose",
}
MAP_NODE_IDS = {
    "符号规则": "map_symbol_rules",
    "去括号": "map_bracket",
    "整式化简": "map_simplify",
    "合并同类项": "map_combine",
    "解一元方程": "map_equation",
    "移项": "map_transpose",
}
# 图谱边方向约定（services/graph_bridge.py）："推导" = source 是先修基础，target 是后继概念。
GRAPH_EDGES = [
    ("符号规则", "去括号", "推导", "符号规则是去括号变号的基础"),
    ("去括号", "整式化简", "推导", "整式化简需要先去括号"),
    ("合并同类项", "整式化简", "推导", "整式化简的最后一步是合并同类项"),
    ("整式化简", "解一元方程", "推导", "解方程先要把整式化简"),
    ("移项", "解一元方程", "推导", "移项是解一元方程的基本步骤"),
]
# 学习路线 prerequisites 与图谱先修方向保持一致（node_id 引用）。
MAP_PREREQS = {
    "符号规则": [],
    "去括号": ["符号规则"],
    "合并同类项": [],
    "整式化简": ["去括号", "合并同类项"],
    "移项": [],
    "解一元方程": ["整式化简", "移项"],
}

# ---- 题目（题干唯一；short_answer 带评分点/参考步骤/提示）----
QUESTIONS = {
    "sign_1": {
        "kp": "符号规则",
        "type": "short_answer",
        "full_score": 2,
        "question": "化简：-(-2x + 3)",
        "answer": "2x - 3",
        "explanation": "括号前是负号，去括号时括号内每一项都要变号：-(-2x)=2x，-(+3)=-3，所以结果为 2x-3。",
        "scoring_points": [
            {"id": "S1", "label": "负号分配正确", "full_score": 1},
            {"id": "S2", "label": "最终结果正确", "full_score": 1},
        ],
        "reference_steps": ["-(-2x + 3) = 2x - 3", "括号前是负号，括号内各项都变号"],
        "hints": ["括号前是负号，括号内每一项都要变号"],
    },
    "sign_2": {
        "kp": "符号规则",
        "type": "single_choice",
        "full_score": 2,
        "question": "化简 -(-x + 2) 的结果是？",
        "options": ["x - 2", "x + 2", "-x - 2", "-x + 2"],
        "answer": "x - 2",
        "explanation": "负号分配：-(-x)=x，-(+2)=-2，所以结果是 x-2。",
    },
    "bracket_1": {
        "kp": "去括号",
        "type": "short_answer",
        "full_score": 3,
        "question": "去括号并化简：3(x - 2) - 2(x - 3)",
        "answer": "x",
        "explanation": "3(x-2)=3x-6，-2(x-3)=-2x+6，合并得 x。括号前是负号时，括号内每一项都要变号。",
        "scoring_points": [
            {"id": "B1", "label": "正确去括号", "full_score": 2},
            {"id": "B2", "label": "正确合并同类项", "full_score": 1},
        ],
        "reference_steps": [
            "3(x - 2) = 3x - 6",
            "-2(x - 3) = -2x + 6（括号前是负号，各项都变号）",
            "3x - 6 - 2x + 6 = x",
        ],
        "hints": ["括号前是 -2 时，-2 × (-3) = +6"],
    },
    "bracket_practice": {
        "kp": "去括号",
        "type": "single_choice",
        "full_score": 2,
        "question": "去括号：-2(x - 3) 的结果是？",
        "options": ["-2x - 6", "-2x + 6", "2x - 6", "2x + 6"],
        "answer": "-2x + 6",
        "explanation": "-2·x=-2x，-2·(-3)=+6，所以结果是 -2x+6。",
        "hints": ["括号前是负数，括号内每一项都要乘 -2"],
    },
    "simplify_1": {
        "kp": "整式化简",
        "type": "short_answer",
        "full_score": 3,
        "question": "化简：4a - 3(a - 2b) + b",
        "answer": "a + 7b",
        "explanation": "4a-3a+6b+b = a+7b。注意 -3(a-2b) 去括号后是 -3a+6b。",
        "scoring_points": [
            {"id": "P1", "label": "去括号与符号正确", "full_score": 2},
            {"id": "P2", "label": "合并结果正确", "full_score": 1},
        ],
        "reference_steps": ["4a - 3(a - 2b) + b = 4a - 3a + 6b + b", "合并同类项得 a + 7b"],
        "hints": ["先算 -3(a-2b)，注意 -3 × (-2b) = +6b"],
    },
    "simplify_2": {
        "kp": "整式化简",
        "type": "single_choice",
        "full_score": 2,
        "question": "化简 2(x - 3) - (x - 4) 的结果是？",
        "options": ["x - 2", "x - 10", "x + 2", "3x - 10"],
        "answer": "x - 2",
        "explanation": "2x-6-x+4=x-2。注意 -(x-4) 去括号后是 -x+4。",
    },
    "combine_1": {
        "kp": "合并同类项",
        "type": "single_choice",
        "full_score": 2,
        "question": "合并同类项：3a + 5a - 2a = ?",
        "options": ["6a", "8a", "10a", "6a²"],
        "answer": "6a",
        "explanation": "系数相加减：3+5-2=6，所以结果是 6a。",
    },
    "combine_2": {
        "kp": "合并同类项",
        "type": "single_choice",
        "full_score": 2,
        "question": "合并同类项：2x² - x² + 3x² = ?",
        "options": ["4x²", "4x⁴", "2x²", "4x"],
        "answer": "4x²",
        "explanation": "系数相加减：2-1+3=4，字母与指数不变，所以结果是 4x²。",
    },
    "equation_1": {
        "kp": "解一元方程",
        "type": "single_choice",
        "full_score": 2,
        "question": "解方程 2x - 3 = 7，则 x = ?",
        "options": ["2", "4", "5", "10"],
        "answer": "5",
        "explanation": "移项得 2x = 10，两边同除以 2 得 x = 5。",
    },
    "equation_2": {
        "kp": "解一元方程",
        "type": "single_choice",
        "full_score": 2,
        "question": "解方程 3x + 2 = x + 10，则 x = ?",
        "options": ["2", "3", "4", "6"],
        "answer": "4",
        "explanation": "移项得 3x - x = 10 - 2，即 2x = 8，所以 x = 4。",
    },
}
FORMAL_QUESTION_KEYS = [
    "sign_1", "sign_2", "bracket_1", "simplify_1", "simplify_2",
    "combine_1", "combine_2", "equation_1", "equation_2",
]

# ---- 历史作答：由真实 quiz_attempts 行 + created_at 日期驱动 ----
# correct 为 True 时，单选自动取 correct_option_id；短答文本走人工批阅字段（teacher_regraded）。
ATTEMPTS = [
    # 甲：去括号 1 错（负号错误，最近 1 天）
    {
        "student": "student_a", "q": "bracket_1", "days_ago": 1, "hour": 16, "minute": 20,
        "correct": False, "user_answer": "3x-6-2x-6=x-12",
        "student_steps": ["3(x - 2) = 3x - 6", "-2(x - 3) = -2x - 6", "3x - 6 - 2x - 6 = x - 12"],
        "teacher_reason": "去括号时括号前是负号，-2(x-3) 的第二项 -2×(-3) 应为 +6，忘记变号，得 x-12；正确答案是 x。",
        "error_code": "calculation", "error_note": "负号错误：括号前是 -2，括号内第二项 -3 没有变号",
    },
    # 甲：整式化简 2 错（1 短答 + 1 单选，最近 1~3 天）
    {
        "student": "student_a", "q": "simplify_1", "days_ago": 3, "hour": 15, "minute": 30,
        "correct": False, "user_answer": "a-5b",
        "student_steps": ["4a - 3(a - 2b) + b = 4a - 3a - 6b + b", "合并同类项得 a - 5b"],
        "teacher_reason": "-3(a-2b) 去括号应为 -3a+6b，-3×(-2b) 的符号写成了 -6b；正确结果是 a+7b。",
        "error_code": "calculation", "error_note": "去括号时 +6b 写成 -6b",
    },
    {
        "student": "student_a", "q": "simplify_2", "days_ago": 1, "hour": 16, "minute": 5,
        "correct": False, "wrong_option_index": 1, "error_code": "concept_confusion",
        "error_note": "-(x-4) 去括号后应为 -x+4，误写成 -x-4",
    },
    # 甲：合并同类项 2 对（跨日：5 天前 + 2 天前 → 已巩固）
    {"student": "student_a", "q": "combine_1", "days_ago": 5, "hour": 14, "minute": 10, "correct": True},
    {"student": "student_a", "q": "combine_2", "days_ago": 2, "hour": 14, "minute": 30, "correct": True},
    # 甲：解一元方程 2 对（16 天前 + 12 天前），但 FSRS 低保持率 → 待复习
    {"student": "student_a", "q": "equation_1", "days_ago": 16, "hour": 10, "minute": 0, "correct": True},
    {"student": "student_a", "q": "equation_2", "days_ago": 12, "hour": 10, "minute": 20, "correct": True},
    # 乙：符号规则 2 对（跨日：6 天前 + 2 天前 → 已巩固）
    {
        "student": "student_b", "q": "sign_1", "days_ago": 6, "hour": 15, "minute": 0, "correct": True,
        "user_answer": "2x-3", "student_steps": ["-(-2x + 3) = 2x - 3"],
        "teacher_reason": "括号前是负号，两项都正确变号。",
    },
    {"student": "student_b", "q": "sign_2", "days_ago": 2, "hour": 15, "minute": 10, "correct": True},
    # 乙：去括号 1 对（5 天前 → 巩固中）
    {
        "student": "student_b", "q": "bracket_1", "days_ago": 5, "hour": 15, "minute": 20, "correct": True,
        "user_answer": "x",
        "student_steps": ["3(x - 2) = 3x - 6", "-2(x - 3) = -2x + 6", "3x - 6 - 2x + 6 = x"],
        "teacher_reason": "去括号符号正确，合并同类项准确。",
    },
    # 乙：整式化简 1 对（4 天前 → 巩固中）
    {
        "student": "student_b", "q": "simplify_1", "days_ago": 4, "hour": 15, "minute": 40, "correct": True,
        "user_answer": "a+7b",
        "student_steps": ["4a - 3(a - 2b) + b = 4a - 3a + 6b + b", "合并同类项得 a + 7b"],
        "teacher_reason": "去括号后符号正确，合并同类项结果 a+7b 正确。",
    },
    # 乙：解一元方程 1 错（1 天前 → 优先巩固；乙的首选薄弱）
    {
        "student": "student_b", "q": "equation_1", "days_ago": 1, "hour": 16, "minute": 40,
        "correct": False, "wrong_option_index": 1, "error_code": "calculation",
        "error_note": "移项把 -3 写成 +3 后又算成 x=4",
    },
]

EXPECTED_STATUS = {
    "student_a": {
        "符号规则": "unassessed",
        "去括号": "weak",
        "整式化简": "weak",
        "合并同类项": "mastered",
        "解一元方程": "forgetting",
        "移项": "unassessed",
    },
    "student_b": {
        "符号规则": "mastered",
        "去括号": "developing",
        "整式化简": "developing",
        "合并同类项": "unassessed",
        "解一元方程": "weak",
        "移项": "unassessed",
    },
}
STATUS_LABELS = {
    "unassessed": "未评估",
    "weak": "优先巩固",
    "forgetting": "待复习",
    "developing": "巩固中",
    "mastered": "已巩固",
}
# 主故事：priority_target 是"优先巩固项"（整式化简），next_action 是"先补前置"（去括号）。
EXPECTED_PRIORITY_TARGET_CONCEPT = {"student_a": "整式化简", "student_b": "解一元方程"}
EXPECTED_NEXT_ACTION_CONCEPT = {"student_a": "去括号", "student_b": "解一元方程"}
EXPECTED_EVIDENCE = {
    "student_a": {"符号规则": 0, "去括号": 1, "整式化简": 2, "合并同类项": 2, "解一元方程": 2, "移项": 0},
    "student_b": {"符号规则": 2, "去括号": 1, "整式化简": 1, "合并同类项": 0, "解一元方程": 1, "移项": 0},
}
EXPECTED_WRONG = {
    "student_a": {"符号规则": 0, "去括号": 1, "整式化简": 2, "合并同类项": 0, "解一元方程": 0, "移项": 0},
    "student_b": {"符号规则": 0, "去括号": 0, "整式化简": 0, "合并同类项": 0, "解一元方程": 1, "移项": 0},
}
EXPECTED_ATTEMPT_TOTALS = {"student_a": 7, "student_b": 5}


def _now_iso() -> str:
    return datetime.now().replace(microsecond=0).isoformat(timespec="seconds")


def _at(days_ago: int, hour: int = 16, minute: int = 0) -> str:
    dt = (datetime.now() - timedelta(days=days_ago)).replace(
        hour=hour, minute=minute, second=0, microsecond=0)
    return dt.isoformat(timespec="seconds")


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


# ============================================================================
# P0-2：隔离 run 安全边界（默认只新建；显式 reset 必须 marker+专属根+非链接）
# ----------------------------------------------------------------------------
# - 默认：在专用 run 根下新建唯一 run-<YYYYMMDD-HHMMSS>-<6hex>/，其下 data|shots|manifest|logs
# - --data-dir：只允许 全新/空目录；或 --reset-owned 且 <root>/run-*/data+root marker+run marker
# - 任何拒绝都发生在删除/写入之前；拒绝路径绝不调用删除函数
# - 禁止：空路径、相对路径、父目录/祖先、仓库内、正式 data/、release、reviewer/旧 phase1 证据、
#   任意已有非空目录、symlink/junction（含已存在祖先分量）。
# ============================================================================
TOOL_ID = "profile-graph-e2e"
GUARD_SCHEMA = 1
RUN_ROOT_MARKER = ".e2e-run-root.json"
RUN_MARKER = ".e2e-owned-run.json"
LATEST_POINTER = "LATEST.json"
RUN_DIR_PREFIX = "run-"
_RUN_NAME_RE = re.compile(r"^run-\d{8}-\d{6}-[0-9a-f]{6}$")
DEFAULT_RUN_ROOT = PROJECT_ROOT.parent / "git_text_e2e_rework_runs"


class SeedGuardError(ValueError):
    """安全边界拒绝：在发生任何删除/写入前抛出。"""


@dataclass
class SeedTargets:
    run_root: Optional[Path]
    run_dir: Optional[Path]
    data_dir: Path
    manifest_path: Path
    shots_dir: Optional[Path]
    logs_dir: Optional[Path]
    manifest_boundary: Path
    reset_owned: bool = False
    explicit_data: bool = False


# ---------- 路径/链接/所有权基础检查 ----------

def _norm_cli_path(raw, *, label: str) -> Path:
    """只接受绝对路径；空串/纯空白/相对路径直接拒绝（不改变任何状态）。"""
    if raw is None or not str(raw).strip():
        raise SeedGuardError(f"{label} 不能为空（必须显式指定绝对路径）")
    text = str(raw).strip()
    try:
        p = Path(text).expanduser()
    except (OSError, ValueError) as exc:
        raise SeedGuardError(f"{label} 非法路径：{text!r}（{exc}）")
    if not p.is_absolute():
        raise SeedGuardError(f"{label} 必须是绝对路径：{text!r}")
    return Path(os.path.abspath(str(p)))


def _is_reparse(path: Path) -> bool:
    """symlink 或 NTFS junction / 其他 reparse point（不跟随）。"""
    try:
        st = os.lstat(str(path))
    except OSError:
        return False
    if os.path.islink(str(path)):
        return True
    attrs = getattr(st, "st_file_attributes", 0) or 0
    return bool(attrs & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400))


def _path_has_link_component(path: Path) -> bool:
    """目标本身或任一已存在祖先是 symlink/junction → True。"""
    p = Path(os.path.abspath(str(path)))
    for part in [p] + list(p.parents):
        if _is_reparse(part):
            return True
    if p.exists():
        try:
            if os.path.normcase(os.path.realpath(str(p))) != os.path.normcase(str(p)):
                return True
        except OSError:
            return True
    return False


def _reject_links(path: Path, label: str) -> None:
    if _path_has_link_component(path):
        raise SeedGuardError(f"{label} 是 symlink/junction 或包含链接跳转，拒绝：{path}")


def _is_same_or_inside(child: str, parent: str) -> bool:
    try:
        return os.path.normcase(os.path.commonpath([child, parent])) == os.path.normcase(parent)
    except ValueError:  # 不同盘符
        return False


def _protected_reason(path: Path, *, repo_root: Optional[Path] = None) -> Optional[str]:
    """返回拒绝原因；None 表示不在保护区（不检查链接/存在性）。"""
    repo = Path(repo_root or PROJECT_ROOT).resolve()
    raw = os.path.abspath(str(path))
    try:
        resolved = Path(raw).resolve(strict=False)
    except OSError:
        resolved = Path(raw)
    nraw, nres, nrepo = [os.path.normcase(str(x)) for x in (raw, resolved, repo)]
    if _is_same_or_inside(nres, nrepo) or _is_same_or_inside(nraw, nrepo):
        return "落在项目仓库内（会碰到源码或正式 data/）"
    if _is_same_or_inside(nrepo, nres) or _is_same_or_inside(nrepo, nraw):
        return "是仓库的父目录/祖先目录（如 E:\\WORKBUDDY\\Game），禁止对工作区父级操作"
    data = os.path.normcase(str((repo / "data").resolve()))
    if _is_same_or_inside(nres, data) or _is_same_or_inside(nraw, data):
        return "指向项目正式 data/ 目录"
    low = str(resolved).lower()
    if "git_text_release" in low:
        return "指向 git_text_release 发布/验收工作区"
    for part in [x.lower() for x in resolved.parts]:
        if part.startswith("git_text_e2e_review_"):
            return "指向 reviewer 的只读验收证据目录"
        if part.startswith("git_text_e2e_phase1"):
            return "指向旧 phase1 E2E 证据目录（只读保留，不覆盖不清理）"
    if resolved == Path(resolved.anchor):
        return "是盘符根目录"
    if len(resolved.parts) < 3:
        return "路径过浅（疑似系统/根目录）"
    try:
        if os.path.normcase(str(resolved)) == os.path.normcase(str(Path.home().resolve())):
            return "是用户主目录"
    except Exception:
        pass
    return None


def _assert_path_allowed(path: Path, *, label: str) -> None:
    _reject_links(path, label)
    reason = _protected_reason(path)
    if reason:
        raise SeedGuardError(f"{label} 被拒绝：{reason}（{path}）")


def _write_json_atomic(path: Path, payload: dict) -> None:
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(str(tmp), str(path))


def _read_json_file(path: Path) -> Optional[dict]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    return data if isinstance(data, dict) else None


def _marker_ok(path: Path, kind: str) -> bool:
    data = _read_json_file(path)
    return bool(data and data.get("tool") == TOOL_ID
                and data.get("schema") == GUARD_SCHEMA and data.get("kind") == kind)


def _tree_has_reparse_points(root: Path) -> bool:
    """递归扫描待删树：发现任何 symlink/junction 即拒绝（绝不跟随链接）。"""
    stack = [Path(root)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(str(cur)) as it:
                for entry in it:
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        return True
                    attrs = getattr(st, "st_file_attributes", 0) or 0
                    if entry.is_symlink() or (attrs & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)):
                        return True
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(Path(entry.path))
        except OSError:
            return True
    return False


def _mkdir_checked(path: Path) -> None:
    _assert_path_allowed(path, label=str(path))
    path.mkdir(parents=True, exist_ok=True)


# ---------- 专属根 / run marker / 分配 ----------

def ensure_run_root(raw=None) -> Path:
    """校验并准备专用根：必须仓库外、非链接；已有非空根必须有本工具 root marker。"""
    root = _norm_cli_path(raw if raw not in (None, "") else str(DEFAULT_RUN_ROOT), label="--run-root")
    _assert_path_allowed(root, label="--run-root")
    marker = root / RUN_ROOT_MARKER
    if root.exists():
        if _is_reparse(root) or not root.is_dir():
            raise SeedGuardError(f"--run-root 已存在但不是普通目录：{root}")
        entries = [e.name for e in root.iterdir()]
        if marker.exists():
            if not _marker_ok(marker, "run-root"):
                raise SeedGuardError(f"--run-root marker 不属于 {TOOL_ID} 或已损坏，拒绝使用：{marker}")
        elif entries:
            raise SeedGuardError(f"--run-root 已存在且非空、但没有本工具 marker，拒绝复用/写入：{root}")
    else:
        _mkdir_checked(root)
    if not marker.exists():
        _write_json_atomic(marker, {
            "schema": GUARD_SCHEMA, "tool": TOOL_ID, "kind": "run-root",
            "created_at": _now_iso(), "purpose": "isolated profile-graph E2E runs (new run per execution)",
        })
    return root


def _require_existing_run_root(raw=None) -> Path:
    """reset/reuse 时要求根目录已存在且 marker 有效（不创建任何东西）。"""
    root = _norm_cli_path(raw if raw not in (None, "") else str(DEFAULT_RUN_ROOT), label="--run-root")
    _assert_path_allowed(root, label="--run-root")
    if not root.is_dir() or _is_reparse(root):
        raise SeedGuardError(f"--run-root 不存在或不是普通目录：{root}")
    if not _marker_ok(root / RUN_ROOT_MARKER, "run-root"):
        raise SeedGuardError(f"--run-root 缺少有效 owner marker（{RUN_ROOT_MARKER}），拒绝 reset/复用：{root}")
    return root


def _write_run_marker(run_dir: Path, run_root: Path) -> None:
    payload = {
        "schema": GUARD_SCHEMA, "tool": TOOL_ID, "kind": "owned-run",
        "run_name": run_dir.name, "run_root": str(run_root),
        "created_at": _now_iso(),
    }
    _write_json_atomic(run_dir / RUN_MARKER, payload)


def _create_run_layout(run_dir: Path, run_root: Path) -> None:
    """在全新/已清空的自有 run 目录内建 data|shots|manifest|logs 与 marker。"""
    _assert_path_allowed(run_dir, label="run-dir")
    if run_dir.exists():
        if _is_reparse(run_dir) or not run_dir.is_dir():
            raise SeedGuardError(f"run 目录已存在但不是普通目录：{run_dir}")
        marker = run_dir / RUN_MARKER
        if marker.exists() and not _marker_ok(marker, "owned-run"):
            raise SeedGuardError(f"run 目录 marker 不属于 {TOOL_ID}：{marker}")
        if any(run_dir.iterdir()) and not marker.exists():
            raise SeedGuardError(f"run 目录已存在且非空但没有本工具 marker，拒绝复用：{run_dir}")
    else:
        run_dir.mkdir(parents=True, exist_ok=False)
    for sub in ("data", "shots", "manifest", "logs"):
        sub_path = run_dir / sub
        if sub_path.exists():
            if _is_reparse(sub_path) or not sub_path.is_dir():
                raise SeedGuardError(f"run 子路径不是普通目录：{sub_path}")
        else:
            sub_path.mkdir(exist_ok=False)
    if not (run_dir / RUN_MARKER).exists():
        _write_run_marker(run_dir, run_root)


def create_new_run_dir(run_root: Path, *, now: Optional[datetime] = None) -> Path:
    """新建唯一 run-<ts>-<6hex>/；只 mkdir(exist_ok=False)，绝不删任何已有目录。"""
    stamp = (now or datetime.now()).strftime("%Y%m%d-%H%M%S")
    for _ in range(32):
        name = f"{RUN_DIR_PREFIX}{stamp}-{secrets.token_hex(3)}"
        candidate = run_root / name
        if candidate.exists() or candidate.is_symlink():
            continue
        try:
            candidate.mkdir(parents=False, exist_ok=False)
        except FileExistsError:
            continue
        _create_run_layout(candidate, run_root)
        return candidate
    raise SeedGuardError(f"无法在 {run_root} 分配唯一 run 目录（重试 32 次仍冲突）")


# ---------- 显式数据目录 / 自有目录 reset 校验 ----------

def _assert_new_or_empty_dir(path: Path) -> None:
    if path.exists() or path.is_symlink():
        if _is_reparse(path) or not path.is_dir():
            raise SeedGuardError(f"--data-dir 已存在但不是普通目录：{path}")
        if any(path.iterdir()):
            raise SeedGuardError(
                "--data-dir 已存在且非空，默认不清理；仅全新/空目录可直接使用。"
                "如确为工具自有 run 的 data 目录且要重置，请显式 --reset-owned（需 专属根 + root/run marker + 非链接）"
            )


def _assert_owned_data_for_reset(data_dir: Path, run_root: Path) -> None:
    root = _require_existing_run_root(run_root)
    p = Path(os.path.abspath(str(data_dir)))
    _reject_links(p, "--data-dir")
    try:
        rel = p.relative_to(root)
    except ValueError:
        raise SeedGuardError(f"--reset-owned 只允许专属根下的 <root>/run-*/data：{p}")
    if len(rel.parts) != 2 or not _RUN_NAME_RE.match(rel.parts[0]) or rel.parts[1] != "data":
        raise SeedGuardError(f"--reset-owned 只允许专属根下的 <root>/run-*/data（收到 {rel.as_posix()}）")
    run_dir = root / rel.parts[0]
    if _is_reparse(run_dir) or not run_dir.is_dir():
        raise SeedGuardError(f"run 目录不是普通目录：{run_dir}")
    if not _marker_ok(run_dir / RUN_MARKER, "owned-run"):
        raise SeedGuardError(f"run 目录缺少本工具 owner marker（{RUN_MARKER}），拒绝 reset：{run_dir}")
    if not p.exists() or _is_reparse(p) or not p.is_dir():
        raise SeedGuardError(f"待 reset 的 data 目录不存在或不是普通目录：{p}")
    if _tree_has_reparse_points(p):
        raise SeedGuardError(f"待 reset 的 data 目录内含 symlink/junction，拒绝递归删除：{p}")


def _assert_owned_run_for_reset(run_dir: Path, run_root: Path) -> None:
    root = _require_existing_run_root(run_root)
    p = Path(os.path.abspath(str(run_dir)))
    _reject_links(p, "--run-dir")
    if p.parent != root or not _RUN_NAME_RE.match(p.name):
        raise SeedGuardError(f"--reset-owned 只允许专属根下的 run-<YYYYMMDD-HHMMSS>-<6hex>/：{p}")
    if not p.exists() or _is_reparse(p) or not p.is_dir():
        raise SeedGuardError(f"run 目录不存在或不是普通目录：{p}")
    if not _marker_ok(p / RUN_MARKER, "owned-run"):
        raise SeedGuardError(f"run 目录缺少本工具 owner marker（{RUN_MARKER}），拒绝 reset：{p}")
    if _tree_has_reparse_points(p):
        raise SeedGuardError(f"待 reset 的 run 目录内含 symlink/junction，拒绝递归删除：{p}")


def _delete_owned_tree(target: Path) -> None:
    """唯一删除入口：仅由已通过 ownership 校验的调用方使用；删除前再次拒绝链接。"""
    if _path_has_link_component(target) or _tree_has_reparse_points(target):
        raise SeedGuardError(f"删除前复核发现链接跳转，拒绝删除：{target}")
    shutil.rmtree(target)


def reset_owned_data_dir(data_dir, run_root=None) -> Path:
    """显式 reset 一个自有 run 的 data 目录（必须 marker+专属根+非链接；否则不删除）。"""
    root = _require_existing_run_root(run_root)
    p = _norm_cli_path(data_dir, label="--data-dir")
    _assert_owned_data_for_reset(p, root)
    _delete_owned_tree(p)
    return p


def reset_owned_run_dir(run_dir, run_root=None) -> Path:
    """显式 reset 一个自有 run 目录（data|shots|manifest|logs 全在该 run 下）。"""
    root = _require_existing_run_root(run_root)
    p = _norm_cli_path(run_dir, label="--run-dir")
    _assert_owned_run_for_reset(p, root)
    _delete_owned_tree(p)
    return p


# ---------- 目标解析（供 main 与单测；纯校验/分配，无业务写入） ----------

def _within(child: Path, parent: Path) -> bool:
    try:
        rel = child.relative_to(parent)
    except ValueError:
        return False
    return bool(rel.parts) and rel.parts[0] != ".."


def _resolve_manifest_path(raw, boundary: Path, default: Path) -> Path:
    if raw is None or not str(raw).strip():
        p = Path(os.path.abspath(str(default)))
    else:
        p = _norm_cli_path(raw, label="--manifest")
        _reject_links(p, "--manifest")
    if not _within(p, boundary):
        raise SeedGuardError(f"--manifest 必须落在本次 run 边界内（{boundary}）；收到 {p}")
    return p


def prepare_seed_targets(args) -> SeedTargets:
    """解析/校验本次 seed 的目标；默认创建新 run；拒绝时无任何删除/写入。"""
    reset = bool(getattr(args, "reset_owned", False))
    run_root_arg = getattr(args, "run_root", None)
    run_dir_arg = getattr(args, "run_dir", None)
    data_arg = getattr(args, "data_dir", None)
    manifest_arg = getattr(args, "manifest", None)

    if run_dir_arg and data_arg:
        raise SeedGuardError("--run-dir 与 --data-dir 不能同时使用")
    if reset and not (run_dir_arg or data_arg):
        raise SeedGuardError("--reset-owned 必须与 --run-dir 或 --data-dir 一起显式指定要重置的自有目录")

    if run_dir_arg:
        run_root = ensure_run_root(run_root_arg if run_root_arg not in (None, "") else None)
        rd_raw = _norm_cli_path(run_dir_arg, label="--run-dir")
        _reject_links(rd_raw, "--run-dir")
        if rd_raw.parent != run_root or not _RUN_NAME_RE.match(rd_raw.name):
            raise SeedGuardError(f"--run-dir 必须是专属根 {run_root} 下的 run-<YYYYMMDD-HHMMSS>-<6hex>/：{rd_raw}")
        if rd_raw.exists():
            if _is_reparse(rd_raw) or not rd_raw.is_dir():
                raise SeedGuardError(f"--run-dir 已存在但不是普通目录：{rd_raw}")
            if reset:
                _assert_owned_run_for_reset(rd_raw, run_root)
                _delete_owned_tree(rd_raw)
            elif any(rd_raw.iterdir()):
                raise SeedGuardError(
                    f"--run-dir 已存在且非空，默认不清理：{rd_raw}；如为工具自有 run 且确需重置，请显式 --reset-owned"
                )
        _create_run_layout(rd_raw, run_root)
        default_manifest = rd_raw / "manifest" / "e2e_seed_manifest.json"
        manifest = _resolve_manifest_path(manifest_arg, rd_raw, default_manifest)
        return SeedTargets(run_root=run_root, run_dir=rd_raw, data_dir=rd_raw / "data",
                           manifest_path=manifest, shots_dir=rd_raw / "shots", logs_dir=rd_raw / "logs",
                           manifest_boundary=rd_raw, reset_owned=reset)

    if data_arg:
        p = _norm_cli_path(data_arg, label="--data-dir")
        _assert_path_allowed(p, label="--data-dir")
        if reset:
            root = _require_existing_run_root(run_root_arg if run_root_arg not in (None, "") else None)
            _assert_owned_data_for_reset(p, root)
            _delete_owned_tree(p)
            run_dir = p.parent
            _create_run_layout(run_dir, root)  # data 会重新创建；marker 已存在
            default_manifest = run_dir / "manifest" / "e2e_seed_manifest.json"
            manifest = _resolve_manifest_path(manifest_arg, run_dir, default_manifest)
            return SeedTargets(run_root=root, run_dir=run_dir, data_dir=p,
                               manifest_path=manifest, shots_dir=run_dir / "shots", logs_dir=run_dir / "logs",
                               manifest_boundary=run_dir, reset_owned=True, explicit_data=True)
        _assert_new_or_empty_dir(p)
        _mkdir_checked(p)
        default_manifest = p / "e2e_seed_manifest.json"
        manifest = _resolve_manifest_path(manifest_arg, p, default_manifest)
        return SeedTargets(run_root=None, run_dir=None, data_dir=p, manifest_path=manifest,
                           shots_dir=None, logs_dir=None, manifest_boundary=p,
                           reset_owned=False, explicit_data=True)

    # 默认：全新专用 run（不清理、不复用任何旧目录）
    run_root = ensure_run_root(run_root_arg if run_root_arg not in (None, "") else None)
    if manifest_arg not in (None, ""):
        pre = _norm_cli_path(manifest_arg, label="--manifest")
        _reject_links(pre, "--manifest")
        if not _within(pre, run_root):
            raise SeedGuardError(f"--manifest 必须落在本次专属 run 根内（{run_root}）；收到 {pre}")
    run_dir = create_new_run_dir(run_root)
    default_manifest = run_dir / "manifest" / "e2e_seed_manifest.json"
    manifest = _resolve_manifest_path(manifest_arg, run_dir, default_manifest)
    return SeedTargets(run_root=run_root, run_dir=run_dir, data_dir=run_dir / "data",
                       manifest_path=manifest, shots_dir=run_dir / "shots", logs_dir=run_dir / "logs",
                       manifest_boundary=run_dir)


def _guard_data_dir(raw) -> Path:
    """兼容旧探针的函数名（旧 _guard_data_dir）：按 P0-2 新规则只接受全新/空目录。

    父目录/仓库/正式 data/release/reviewer/旧证据/任意已有非空目录/链接 → 抛 SeedGuardError；
    本函数不删除任何东西。--reset-owned 的自有目录走 prepare_seed_targets / reset_owned_data_dir。
    """
    p = _norm_cli_path(raw, label="--data-dir")
    _assert_path_allowed(p, label="--data-dir")
    _assert_new_or_empty_dir(p)
    return p


def _parse_args():
    ap = argparse.ArgumentParser(description="Seed isolated profile-graph E2E data (P0-2 safe run dirs)")
    ap.add_argument("--run-root", default=None,
                    help="专用 run 根（默认 E:\\WORKBUDDY\\Game\\git_text_e2e_rework_runs；仓库外）")
    ap.add_argument("--run-dir", default=None,
                    help="显式指定专属根下全新的 run-<ts>-<6hex>/（已存在非空时需 --reset-owned 且为工具自有）")
    ap.add_argument("--data-dir", default=None,
                    help="显式数据目录：仅全新/空目录；或 --reset-owned 且 <root>/run-*/data 自有目录")
    ap.add_argument("--manifest", default=None,
                    help="清单输出（必须在本次 run 边界内；默认 <run>/manifest/e2e_seed_manifest.json）")
    ap.add_argument("--reset-owned", action="store_true",
                    help="显式重置自有 run/data（需专属根+root/run marker+非链接；拒绝时绝不删除）")
    ap.add_argument("--base-url", default=os.environ.get("E2E_BASE_URL") or DEFAULT_BASE_URL)
    ap.add_argument("--no-latest", action="store_true", help="不更新 <run-root>/LATEST.json")
    return ap.parse_args()


def main() -> int:
    args = _parse_args()
    targets = prepare_seed_targets(args)  # 拒绝发生在任何删除/写入之前
    data_dir = targets.data_dir
    manifest_path = targets.manifest_path

    # 先固定隔离环境，再 import 任何服务（这些模块在 import 时按 EDU_DATA_DIR 初始化 DB 路径）。
    os.environ["EDU_DATA_DIR"] = str(data_dir)
    os.environ["WEB_SEARCH_ENABLED"] = "false"
    # 绝不使用真实密钥：用含 "xxx" 的占位符覆盖（config.models._is_valid_api_key 判为无效），
    # 这样 dotenv(override=False) 不会再把项目 .env 里的真实 key 填回来（空串会被 PowerShell/.NET 删掉）。
    for key in ("DEEPSEEK_API_KEY", "MIMO_API_KEY", "DASHSCOPE_API_KEY", "TAVILY_API_KEY"):
        os.environ[key] = "e2e-disabled-xxx"
    os.environ.pop("PYTHONPATH", None)
    sys.path.insert(0, str(PROJECT_ROOT))

    # 到这里才允许创建（之前所有拒绝路径均未 mkdir / 未 rmtree）。
    _mkdir_checked(data_dir)
    _mkdir_checked(manifest_path.parent)

    print(f"[seed] run_root = {targets.run_root}")
    print(f"[seed] run_dir  = {targets.run_dir}")
    print(f"[seed] manifest = {manifest_path}")

    # ---- 隔离断言：所有服务读到的数据目录必须是这个隔离目录 ----
    from config.path_config import get_data_dir
    assert str(get_data_dir()) == str(data_dir), (get_data_dir(), data_dir)

    from services import (
        assignment_service,
        auth_service,
        fsrs_scheduler,
        knowledge_map,
        learning_data,
        mastery_service,
        question_bank_service,
        quiz_service,
        review_plan_service,
        teaching_data,
        teaching_service,
        user_profiler,  # noqa: F401  确保 user_agent.db:knowledge_mastery 建表
    )
    from rag.vector_store import _safe_dir_name

    print(f"[seed] EDU_DATA_DIR = {data_dir}")

    # ==================== 1. 用户与角色 ====================
    users = {}
    for key in ("teacher", "teacher_unauth", "student_a", "student_b", "student_unauth"):
        created = auth_service.register_user(
            USERNAMES[key], PASS, DISPLAY_NAMES[key], role="student")
        if key in ("teacher", "teacher_unauth"):
            auth_service.grant_role(created["id"], "teacher", reason="e2e_seed")
        users[key] = {
            "id": created["id"], "username": USERNAMES[key], "password": PASS,
            "display_name": DISPLAY_NAMES[key],
            "role": "teacher" if key.startswith("teacher") else "student",
        }
        print(f"[seed] user {key}: {created['id']} ({USERNAMES[key]}) role={users[key]['role']}")
    teacher_id = users["teacher"]["id"]
    student_a_id = users["student_a"]["id"]
    student_b_id = users["student_b"]["id"]
    assert auth_service.get_role(teacher_id) == "teacher"
    assert auth_service.get_role(users["teacher_unauth"]["id"]) == "teacher"
    assert auth_service.get_role(student_a_id) == "student"

    # ==================== 2. 课程 / 班级 / 成员 ====================
    course = teaching_service.create_course(
        teacher_id, COURSE_TITLE, description="隔离 E2E：整式运算学情档案 × 知识图谱阶段一验收")
    course_id = course["id"]
    subject_id = course["subject_id"]
    klass = teaching_service.create_class(teacher_id, course_id, CLASS_NAME)
    class_id = klass["id"]
    for key in ("student_a", "student_b"):
        teaching_service.join_class_by_code(users[key]["id"], klass["join_code"])
    print(f"[seed] course={course_id} subject={subject_id} class={class_id}")

    # ==================== 3. 知识点 + 图谱 JSON + 学习路线 ====================
    kp_ids = {}
    for name in KP_ORDER:
        kp_id = learning_data.ensure_knowledge_point(subject_id, name, source="e2e_seed")
        assert kp_id, name
        kp_ids[name] = kp_id
    assert len(set(kp_ids.values())) == len(KP_ORDER)
    assert len(set(GRAPH_NODE_IDS.values())) == len(KP_ORDER)
    assert len(set(MAP_NODE_IDS.values())) == len(KP_ORDER)
    assert not (set(kp_ids.values()) & set(GRAPH_NODE_IDS.values()))
    assert not (set(kp_ids.values()) & set(MAP_NODE_IDS.values()))
    assert not (set(GRAPH_NODE_IDS.values()) & set(MAP_NODE_IDS.values()))

    graph_dir = data_dir / "knowledge_graph"
    graph_dir.mkdir(parents=True, exist_ok=True)
    graph_path = graph_dir / f"{_safe_dir_name(subject_id)}.json"
    now_iso = _now_iso()
    graph = {
        "subject_id": subject_id,
        "nodes": [
            {
                "id": GRAPH_NODE_IDS[name],
                "label": name,
                "type": "概念" if name not in ("解一元方程",) else "方法",
                "content": f"{name}：整式运算阶段一核心概念（E2E 真实学科图谱种子）",
                "weight": 6,
                "tags": ["整式运算", "七年级"],
                "source": "e2e_seed",
                "created_at": now_iso,
            }
            for name in KP_ORDER
        ],
        "edges": [
            {
                "source": GRAPH_NODE_IDS[src], "target": GRAPH_NODE_IDS[tgt],
                "relation": rel, "weight": 3, "description": desc,
            }
            for src, tgt, rel, desc in GRAPH_EDGES
        ],
        "stats": {"node_count": len(KP_ORDER), "edge_count": len(GRAPH_EDGES), "created_at": now_iso},
    }
    graph_path.write_text(json.dumps(graph, ensure_ascii=False, indent=2), encoding="utf-8")
    graph_sha = _sha256(graph_path)
    print(f"[seed] graph -> {graph_path} (sha256={graph_sha[:12]}…)")

    map_payload = {
        "map_id": "map_e2e_algebra_phase1",
        "subject_id": subject_id,
        "title": "七年级整式运算学习路线（E2E）",
        "nodes": [
            {
                "node_id": MAP_NODE_IDS[name],
                "label": name,
                "level": "point",
                "parent_id": None,
                "objective": f"掌握「{name}」并能在整式运算中正确应用",
                "type": "concept",
                "prerequisites": [MAP_NODE_IDS[p] for p in MAP_PREREQS[name]],
                "source_docs": [],
                "coverage_note": "E2E 隔离种子学习路线",
                "entity_version": 1,
            }
            for name in KP_ORDER
        ],
        "uncovered": [],
        "uncovered_chapters": [],
        "source_signature": "e2e_seed_profile_graph_v1",
        "diagnostics": [],
        "generated_at": now_iso,
        "matched_previous": 0,
    }
    knowledge_map._save_map(subject_id, map_payload)
    knowledge_map._record_versions(subject_id, map_payload)
    assert knowledge_map.get_map(subject_id)["nodes"][0]["node_id"] == MAP_NODE_IDS[KP_ORDER[0]]
    print(f"[seed] learning_map nodes={len(map_payload['nodes'])}")

    # ==================== 4. 题目（经 question_bank_service，走真实校验/持久化） ====================
    questions = {}
    for key, spec in QUESTIONS.items():
        payload = {
            "knowledge_point": spec["kp"],
            "type": spec["type"],
            "question": spec["question"],
            "answer": spec["answer"],
            "explanation": spec.get("explanation", ""),
            "full_score": spec["full_score"],
        }
        if spec["type"] == "single_choice":
            payload["options"] = spec["options"]
        if spec.get("scoring_points"):
            payload["scoring_points"] = spec["scoring_points"]
        if spec.get("reference_steps"):
            payload["reference_steps"] = spec["reference_steps"]
        if spec.get("hints"):
            payload["hints"] = spec["hints"]
        created = question_bank_service.create_course_question(teacher_id, course_id, payload)
        admin = quiz_service.get_question_admin(created["id"])
        options = json.loads(admin.get("options_json") or "[]")
        questions[key] = {
            "id": admin["id"],
            "kp": spec["kp"],
            "kp_id": kp_ids[spec["kp"]],
            "type": admin["question_type"],
            "stem": admin["stem"],
            "full_score": float(admin.get("full_score") or spec["full_score"]),
            "options": options,
            "correct_option_id": admin.get("correct_option_id"),
            "reference_answer": admin.get("reference_answer"),
            "reference_steps": json.loads(admin.get("reference_steps_json") or "[]"),
            "hints": json.loads(admin.get("hints_json") or "[]"),
            "scoring_points": json.loads(admin.get("scoring_points_json") or "[]"),
            "in_formal_assignment": key in FORMAL_QUESTION_KEYS,
        }
        assert questions[key]["kp_id"] == kp_ids[spec["kp"]]
        print(f"[seed] question {key}: {admin['id']} [{spec['kp']}/{admin['question_type']}]")
    assert not questions["bracket_practice"]["in_formal_assignment"]
    assert questions["bracket_practice"]["correct_option_id"] == "B", questions["bracket_practice"]

    # ==================== 5. 正式作业：创建 → 发布 → 物化任务 ====================
    formal_qids = [questions[k]["id"] for k in FORMAL_QUESTION_KEYS]
    asg = assignment_service.create_assignment(
        teacher_id, course_id, class_id=class_id, title=ASSIGNMENT_TITLE,
        description="整式运算阶段一正式作业（E2E 隔离种子，含去括号负号错误等真实作答）",
        knowledge_points=["符号规则", "去括号", "整式化简", "合并同类项", "解一元方程"],
        question_ids=formal_qids, estimated_minutes=20,
    )
    assignment_id = asg["id"]
    pub = assignment_service.publish(teacher_id, assignment_id)
    assert pub["assignment"]["status"] == "published"
    tasks = {}
    for key in ("student_a", "student_b"):
        detail = assignment_service.assignment_for_student(users[key]["id"], assignment_id)
        my_tasks = detail.get("my_tasks") or []
        assert my_tasks, f"{key} has no learning task for assignment"
        tasks[key] = my_tasks[0]["id"]
    print(f"[seed] assignment={assignment_id} published; tasks={tasks}")

    # ==================== 6. 历史真实作答（quiz_attempts，直写 + 重建掌握度） ====================
    lconn = learning_data._get_db()
    learning_data.ensure_columns(lconn, "quiz_attempts")
    attempt_ids = {}
    seeded_attempts = []
    try:
        for spec in ATTEMPTS:
            student_key = spec["student"]
            qkey = spec["q"]
            q = questions[qkey]
            student = users[student_key]
            created_at = _at(spec.get("days_ago", 1), spec.get("hour", 16), spec.get("minute", 20))
            correct = bool(spec["correct"])
            qtype = q["type"]
            if qtype == "single_choice":
                if correct:
                    user_answer = q["correct_option_id"]
                else:
                    wrong_ids = [o["id"] for o in q["options"] if o["id"] != q["correct_option_id"]]
                    idx = int(spec.get("wrong_option_index", 0))
                    user_answer = wrong_ids[min(idx, len(wrong_ids) - 1)]
                chosen = next((o for o in q["options"] if o["id"] == user_answer), None)
                user_answer_text = chosen["text"] if chosen else user_answer
                student_steps = spec.get("student_steps")
                scoring_detail = None
                teacher_fields = (None, None, None, None)
                grade_status = "graded"
            else:
                user_answer = spec.get("user_answer") or (q["reference_answer"] if correct else "")
                user_answer_text = user_answer
                student_steps = spec.get("student_steps")
                # 简答题：用教师批阅口径（绝不调用模型）；保留原判定为待自评，体现改判轨迹。
                points = q["scoring_points"]
                scoring_detail = [
                    {"point_id": p["id"], "label": p["label"], "full_score": p["full_score"],
                     "earned_score": p["full_score"] if correct else 0,
                     "ok": bool(correct)}
                    for p in points
                ]
                grade_status = "teacher_regraded"
                teacher_fields = (
                    None, "pending_self_eval", 1 if correct else 0,
                    spec.get("teacher_reason") or ("批阅正确。" if correct else "批阅有误。"),
                )
            full_score = q["full_score"]
            score = round(full_score, 4) if correct else 0.0
            result_status = "valid_score" if score > 0 else "valid_zero"
            attempt_id = f"att_e2e_{student_key}_{qkey}_{spec.get('days_ago', 1)}"
            # 若同一 (student,q) 重复（本种子没有），追加序号避免主键冲突
            suffix = 0
            while attempt_id in attempt_ids:
                suffix += 1
                attempt_id = f"{attempt_id}_{suffix}"
            attempt_ids[attempt_id] = True
            orig_is_correct, orig_grade_status, teacher_is_correct, teacher_reason = teacher_fields
            teacher_graded_at = created_at if teacher_is_correct is not None else None
            error_code = spec.get("error_code") if not correct else None
            error_note = spec.get("error_note") if not correct else None
            lconn.execute(
                """INSERT INTO quiz_attempts
                   (id, user_id, subject_id, question_id, knowledge_point_id, knowledge_point_name,
                    attempt_no, attempt_kind, user_answer, user_answer_text, correct_option_id,
                    is_correct, grade_status, ai_feedback, used_hint, revealed_answer, duration_sec,
                    source_task_id, conversation_id, client_token,
                    score, full_score, scoring_detail_json, student_steps_json, result_status,
                    created_at, error_code, error_note, error_reported_at,
                    orig_is_correct, orig_grade_status, teacher_is_correct, teacher_id,
                    teacher_reason, teacher_graded_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    attempt_id, student["id"], subject_id, q["id"], q["kp_id"], q["kp"],
                    1, "independent", user_answer, user_answer_text, q["correct_option_id"],
                    1 if correct else 0, grade_status, None, 0, 0, 60 + (suffix * 7),
                    tasks[student_key], None, f"seed-{student_key}-{qkey}-{suffix}",
                    score, full_score,
                    json.dumps(scoring_detail, ensure_ascii=False) if scoring_detail else None,
                    json.dumps(student_steps, ensure_ascii=False) if student_steps else None,
                    result_status, created_at, error_code, error_note,
                    created_at if error_code else None,
                    orig_is_correct, orig_grade_status, teacher_is_correct, teacher_id,
                    teacher_reason, teacher_graded_at,
                ),
            )
            if scoring_detail:
                for p in scoring_detail:
                    lconn.execute(
                        """INSERT INTO attempt_scoring_points
                           (id, attempt_id, question_id, point_id, label, full_score,
                            earned_score, ok, evidence, created_at)
                           VALUES (?,?,?,?,?,?,?,?,?,?)""",
                        (f"asp_{attempt_id}_{p['point_id']}", attempt_id, q["id"], p["point_id"],
                         p["label"], p["full_score"], p["earned_score"], 1 if p["ok"] else 0,
                         None, created_at),
                    )
            seeded_attempts.append({
                "attempt_id": attempt_id, "student": student_key, "q": qkey,
                "kp": q["kp"], "created_at": created_at, "is_correct": correct,
                "score": score, "full_score": full_score,
            })
        lconn.commit()
    finally:
        lconn.close()

    # 按作答重置掌握度（含无证据的 unassessed 行）；每生 x 每知识点都重建
    for key in ("student_a", "student_b"):
        for name in KP_ORDER:
            mastery_service.rebuild_point_from_attempts(users[key]["id"], subject_id, name)

    # ==================== 7. FSRS：甲的解一元方程已到遗忘阈值 ====================
    fconn = fsrs_scheduler._conn()
    try:
        fconn.execute("DELETE FROM fsrs_cards WHERE user_id IN (?,?)", (student_a_id, student_b_id))
        last_review = (datetime.now() - timedelta(days=10)).replace(
            hour=9, minute=0, second=0, microsecond=0).isoformat(timespec="seconds")
        due_date = (date.today() - timedelta(days=3)).isoformat()
        fconn.execute(
            """INSERT INTO fsrs_cards
               (user_id, subject_id, knowledge_point_id, stability, difficulty,
                reps, lapses, state, last_review, due, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (student_a_id, subject_id, kp_ids["解一元方程"], 1.5, 5.5, 2, 0,
             "review", last_review, due_date, _now_iso()),
        )
        fconn.commit()
    finally:
        fconn.close()
    cards = fsrs_scheduler.list_cards(student_a_id, subject_id)
    forgetting_cards = [c for c in cards if c.get("retrievability") is not None and c["retrievability"] < 0.78]
    assert len(forgetting_cards) == 1 and forgetting_cards[0]["knowledge_point_id"] == kp_ids["解一元方程"], forgetting_cards
    print(f"[seed] FSRS forgetting card: 解一元方程 retrievability={forgetting_cards[0]['retrievability']}")

    # ==================== 8. 现场补测（独立于 quiz_attempts；绝不改正式成绩） ====================
    pretests = {}
    pretests["student_a"] = review_plan_service.record_live_pretest(
        teacher_id, class_id,
        student_id=student_a_id, judge_kind="mid_wrong", assignment_id=assignment_id,
        knowledge_point_id=kp_ids["去括号"], knowledge_point_name="去括号",
        original_question_id=questions["bracket_1"]["id"],
        original_attempt_id=next(a["attempt_id"] for a in seeded_attempts
                                 if a["student"] == "student_a" and a["q"] == "bracket_1"),
        intermediate_expr="3x - 6", combined_expr="3x - 6 - 2x - 6", final_expr="x - 12",
        diffs=["-2(x - 3) 的第二项应为 +6，现场写成了 -6"],
        supports="现场观察：去括号时括号前是负号，第二项 -2×(-3) 忘记变号，导致结果算成 x-12。",
        follow_up="先回看符号规则，再独立完成 2 道去括号负号专项题，重点检查第二项变号。",
    )
    pretests["student_b"] = review_plan_service.record_live_pretest(
        teacher_id, class_id,
        student_id=student_b_id, judge_kind="combine_wrong", assignment_id=assignment_id,
        knowledge_point_id=kp_ids["整式化简"], knowledge_point_name="整式化简",
        supports="现场观察：合并同类项时漏掉 b 项系数，4a−3a+6b+b 算成 a−5b。",
        follow_up="课后再练 2 道整式化简，先标出同类项再合并。",
    )
    print(f"[seed] pretest records: A={pretests['student_a']['id']} B={pretests['student_b']['id']}")

    # ==================== 9. 自检（DB 真实计数，与期望一致才写 manifest） ====================
    def _scalar(sql, params=()):
        c = learning_data._get_db()
        try:
            return c.execute(sql, params).fetchone()[0]
        finally:
            c.close()

    for key in ("student_a", "student_b"):
        total = _scalar("SELECT COUNT(*) FROM quiz_attempts WHERE user_id=? AND subject_id=?",
                        (users[key]["id"], subject_id))
        assert total == EXPECTED_ATTEMPT_TOTALS[key], (key, total, EXPECTED_ATTEMPT_TOTALS[key])
    tconn = teaching_data._get_db()
    try:
        pretest_total = tconn.execute(
            "SELECT COUNT(*) FROM live_pretest_records WHERE class_id=?", (class_id,)).fetchone()[0]
    finally:
        tconn.close()
    assert pretest_total == 2, pretest_total
    assert _sha256(graph_path) == graph_sha
    # 公共图谱文件不得含个人数据（只应有图谱结构字段）
    graph_text = graph_path.read_text(encoding="utf-8")
    for forbidden in ("student_a", "student_b", "e2e_student", "陈小甲", "周小乙", "teacher_reason", "mastery_level"):
        assert forbidden not in graph_text, f"public graph contains personal marker: {forbidden}"

    manifest = {
        "schema": "profile-graph-e2e-seed/v1",
        "generated_at": _now_iso(),
        "base_url": args.base_url,
        "run_root": str(targets.run_root) if targets.run_root else None,
        "run_dir": str(targets.run_dir) if targets.run_dir else None,
        "run_id": targets.run_dir.name if targets.run_dir else None,
        "data_dir": str(data_dir),
        "shots_dir": str(targets.shots_dir) if targets.shots_dir else None,
        "logs_dir": str(targets.logs_dir) if targets.logs_dir else None,
        "manifest_path": str(manifest_path),
        "graph_file": str(graph_path),
        "graph_sha256": graph_sha,
        "course": {"id": course_id, "title": COURSE_TITLE, "subject_id": subject_id},
        "class": {"id": class_id, "name": CLASS_NAME, "join_code": klass["join_code"]},
        "assignment": {
            "id": assignment_id, "title": ASSIGNMENT_TITLE,
            "question_ids": formal_qids, "task_ids": tasks,
            "status": "published",
        },
        "users": users,
        "knowledge_points": {
            name: {
                "name": name, "knowledge_point_id": kp_ids[name],
                "graph_node_id": GRAPH_NODE_IDS[name], "map_node_id": MAP_NODE_IDS[name],
            }
            for name in KP_ORDER
        },
        "questions": questions,
        "practice_question": {
            "key": "bracket_practice", **questions["bracket_practice"],
        },
        "sign_error_attempt": {
            "attempt_id": next(a["attempt_id"] for a in seeded_attempts
                               if a["student"] == "student_a" and a["q"] == "bracket_1"),
            "student_id": student_a_id,
            "question_id": questions["bracket_1"]["id"],
            "student_steps": ["3(x - 2) = 3x - 6", "-2(x - 3) = -2x - 6", "3x - 6 - 2x - 6 = x - 12"],
            "reference_steps": questions["bracket_1"]["reference_steps"],
            "teacher_reason": ATTEMPTS[0]["teacher_reason"],
        },
        "pretest": {
            "student_a": pretests["student_a"],
            "student_b": pretests["student_b"],
            "student_a_count_before": 1,
            "supports_a": "现场观察：去括号时括号前是负号，第二项 -2×(-3) 忘记变号，导致结果算成 x-12。",
            "follow_up_a": "先回看符号规则，再独立完成 2 道去括号负号专项题，重点检查第二项变号。",
        },
        "expected": {
            "status_by_kp": EXPECTED_STATUS,
            "status_labels": STATUS_LABELS,
            "priority_target_concept": EXPECTED_PRIORITY_TARGET_CONCEPT,
            "next_action_concept": EXPECTED_NEXT_ACTION_CONCEPT,
            "evidence_counts": EXPECTED_EVIDENCE,
            "wrong_counts": EXPECTED_WRONG,
            "attempt_totals": EXPECTED_ATTEMPT_TOTALS,
        },
        "seeded_attempts": seeded_attempts,
        "graph_relations": [
            {"source": s, "target": t, "relation": r, "direction": "推导: source 是先修基础, target 是后继概念"}
            for s, t, r, _ in GRAPH_EDGES
        ],
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    if targets.run_root is not None and targets.run_dir is not None and not getattr(args, "no_latest", False):
        latest = {
            "schema": "profile-graph-e2e-run-pointer/v1",
            "tool": TOOL_ID,
            "generated_at": _now_iso(),
            "run_root": str(targets.run_root),
            "run_dir": str(targets.run_dir),
            "run_id": targets.run_dir.name,
            "data_dir": str(data_dir),
            "manifest": str(manifest_path),
            "shots_dir": str(targets.shots_dir),
            "logs_dir": str(targets.logs_dir),
            "report_path": str(targets.shots_dir / "e2e-report.json"),
            "base_url": args.base_url,
        }
        _write_json_atomic(targets.run_root / LATEST_POINTER, latest)
        print(f"[seed] latest={targets.run_root / LATEST_POINTER}")
        print(f"[seed] shots_dir={targets.shots_dir}")
        print(f"[seed] logs_dir={targets.logs_dir}")
        print(f"[seed] report_path={latest['report_path']}")
        print(f"[seed] LATEST_JSON=" + json.dumps(latest, ensure_ascii=False))
    print(f"[seed] DONE manifest={manifest_path}")
    print(f"[seed] subject={subject_id} class={class_id} assignment={assignment_id}")
    print(f"[seed] attempts={len(seeded_attempts)} pretests={pretest_total} graph_sha256={graph_sha}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SeedGuardError as exc:
        print(f"[seed] 拒绝（未删除、未写入）：{exc}", file=sys.stderr)
        raise SystemExit(2)
