"""轻量文档治理检查脚本（零第三方依赖）。

检查范围（当前有效规范、入口、模板、导航与自动发现的协作文档）：
1. 相对 Markdown 链接均指向仓库内真实存在的文件，且不得越出仓库根目录；
2. 禁止在有效文档中出现本地 `file://` 链接；
3. 不包含个人电脑绝对路径（通用规则，允许占位符与通用系统目录）；
4. 不包含明显疑似真实 API 密钥前缀（sk-/tp-/tvly-/BEGIN PRIVATE KEY）。

用法：
    python scripts/check_docs.py
    python scripts/check_docs.py --all   # 额外打印历史/归档文档个人路径统计（仅提示，不阻断）
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from typing import Iterable, List, Optional, Tuple
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]

CORE_ACTIVE_FILES = [
    "README.md",
    "AGENTS.md",
    "CONTRIBUTING.md",
    "CHANGELOG.md",
    "CLAUDE.md",
    ".cursor/rules/project.mdc",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "docs/README.md",
    "docs/ROADMAP.md",
    "docs/integration/PROJECT_HANDOFF.md",
    "docs/DEPLOY.md",
    "docs/CREDENTIALS.md",
    "docs/EVAL_GATE.md",
    "docs/FORMAT_SUPPORT.md",
    "docs/IMPORT_API_CONTRACT.md",
    "docs/CLOUD_EMBEDDING.md",
    "docs/DEMO_GUIDE.md",
    "docs/DEMO_SCRIPT.md",
    "docs/LOCAL_SPEECH.md",
    "docs/TEACHING_EVAL.md",
    "docs/TRIAL_PACKAGE.md",
    "docs/TRIAL_RUNBOOK.md",
]

# 自动发现的有效协作文档目录（未来新增任务记录与 Skills 自动纳入检查）
AUTO_DISCOVER_DIRS = [
    ".agents/skills",
    "docs/development",
    "docs/agents",
    "docs/tasks",
    "docs/acceptance",
]

LINK_RE = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
FENCE_RE = re.compile(r"```.*?```", re.DOTALL)

# 通用个人绝对路径检测：
# - Windows 用户目录：C:\Users\<name>\...（排除占位符 <user>、example、Public、Default）
# - POSIX 用户目录：/Users/<name>/... 或 /home/<name>/...（排除占位符）
# - 常见本机工作盘非标准根目录（如 E:\WORKBUDDY\...）及已知历史个人目录
WIN_USER_RE = re.compile(
    r"[A-Za-z]:\\+Users\\+([^\\/\s`\"'<>]+)",
    re.IGNORECASE,
)
POSIX_USER_RE = re.compile(
    r"(?<![A-Za-z0-9_])/(?:Users|home)/([^\\/\s`\"'<>]+)",
)
EXTRA_PERSONAL_ROOT_RE = re.compile(
    r"(?:[A-Za-z]:[\\/]+WORKBUDDY|D:[\\/]+神の文档|D:[\\/]+项目[\\/]+RAG|D:[\\/]+Document|D:[\\/]+APP_DATA)",
    re.IGNORECASE,
)
SAFE_USER_PLACEHOLDERS = {
    "public", "default", "all users", "user", "username", "yourname",
    "you", "example", "example_user", "demo", "runner", "actions",
}
SECRET_RE = re.compile(
    r"(?:sk-[A-Za-z0-9]{20,}|tp-[A-Za-z0-9]{20,}|tvly-[A-Za-z0-9]{15,}|"
    r"BEGIN (?:RSA|OPENSSH|EC|PRIVATE) KEY)"
)


def discover_active_files(root: Path = ROOT) -> List[str]:
    """返回需要强门禁检查的有效文档列表（核心文件 + 自动发现协作目录）。"""
    seen = set()
    files: List[str] = []
    for rel in CORE_ACTIVE_FILES:
        norm = Path(rel).as_posix()
        if norm not in seen:
            seen.add(norm)
            files.append(norm)
    for rel_dir in AUTO_DISCOVER_DIRS:
        base = root / rel_dir
        if not base.is_dir():
            continue
        for md in sorted(base.rglob("*.md")):
            norm = md.relative_to(root).as_posix()
            if norm not in seen:
                seen.add(norm)
                files.append(norm)
    return files


def _line_has_personal_path(line: str) -> bool:
    for m in WIN_USER_RE.finditer(line):
        user = m.group(1).strip().lower()
        if user and user not in SAFE_USER_PLACEHOLDERS and not user.startswith(("<", "〈", "{")):
            return True
    for m in POSIX_USER_RE.finditer(line):
        user = m.group(1).strip().lower()
        if user and user not in SAFE_USER_PLACEHOLDERS and not user.startswith(("<", "〈", "{")):
            return True
    return bool(EXTRA_PERSONAL_ROOT_RE.search(line))


def check_file(rel: str, root: Path = ROOT) -> Tuple[List[str], List[str], List[str]]:
    """检查单个文件，返回 (broken_or_invalid_links, personal_paths, secrets)。"""
    path = root / rel
    if not path.is_file():
        return [f"MISSING_FILE: {rel}"], [], []
    text = path.read_text(encoding="utf-8", errors="replace")
    stripped = FENCE_RE.sub("", text)
    root_resolved = root.resolve()

    bad_links: List[str] = []
    for m in LINK_RE.finditer(stripped):
        raw_target = m.group(1).strip()
        if not raw_target or raw_target.startswith(("#", "http://", "https://", "mailto:")):
            continue
        if raw_target.lower().startswith("file:"):
            bad_links.append(f"{rel} -> {raw_target} (forbidden local file:// link)")
            continue
        target_no_frag = raw_target.split("#", 1)[0].split("?", 1)[0].strip()
        if not target_no_frag or "<" in target_no_frag or "〈" in target_no_frag:
            continue
        resolved = (path.parent / unquote(target_no_frag)).resolve()
        try:
            resolved.relative_to(root_resolved)
        except ValueError:
            bad_links.append(f"{rel} -> {raw_target} (escapes repository root)")
            continue
        if not resolved.exists():
            bad_links.append(f"{rel} -> {raw_target} (not found)")

    personal_paths: List[str] = []
    secrets: List[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        if _line_has_personal_path(line):
            personal_paths.append(f"{rel}:{lineno}")
        if SECRET_RE.search(line):
            secrets.append(f"{rel}:{lineno}")
    return bad_links, personal_paths, secrets


def run_checks(
    root: Path = ROOT,
    active_files: Optional[Iterable[str]] = None,
    include_archive_stats: bool = False,
) -> dict:
    files = list(active_files) if active_files is not None else discover_active_files(root)
    all_broken: List[str] = []
    all_paths: List[str] = []
    all_secrets: List[str] = []

    for rel in files:
        b, p, s = check_file(rel, root=root)
        all_broken.extend(b)
        all_paths.extend(p)
        all_secrets.extend(s)

    archive_hits = 0
    if include_archive_stats:
        active_set = set(files)
        docs_dir = root / "docs"
        if docs_dir.is_dir():
            for p in sorted(docs_dir.rglob("*.md")):
                rel = p.relative_to(root).as_posix()
                if rel in active_set:
                    continue
                txt = p.read_text(encoding="utf-8", errors="replace")
                archive_hits += sum(1 for ln in txt.splitlines() if _line_has_personal_path(ln))

    return {
        "checked_count": len(files),
        "broken_links": all_broken,
        "personal_paths": all_paths,
        "secrets": all_secrets,
        "archive_personal_path_lines": archive_hits,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="检查项目有效文档的链接、路径可移植性与凭据卫生")
    parser.add_argument("--all", action="store_true", help="同时统计历史/归档文档个人路径行数（仅提示，不阻断）")
    args = parser.parse_args()

    res = run_checks(root=ROOT, include_archive_stats=args.all)
    print(f"[check_docs] 已检查有效文档/模板：{res['checked_count']} 个")
    if res["broken_links"]:
        print(f"[FAIL] 无效/越界/本地 file:// 链接 {len(res['broken_links'])} 处：")
        for item in res["broken_links"]:
            print(f"  - {item}")
    else:
        print("[PASS] 相对链接与越界/file:// 检查通过（0 问题）")

    if res["personal_paths"]:
        print(f"[FAIL] 有效文档包含个人绝对路径 {len(res['personal_paths'])} 处：")
        for item in res["personal_paths"]:
            print(f"  - {item}")
    else:
        print("[PASS] 有效文档个人绝对路径检查通过（0 处）")

    if res["secrets"]:
        print(f"[FAIL] 疑似密钥形态 {len(res['secrets'])} 处（仅报位置不打印值）：")
        for item in res["secrets"]:
            print(f"  - {item}")
    else:
        print("[PASS] 密钥形态检查通过（0 处）")

    if args.all:
        print(f"[INFO] 历史/归档文档中个人路径引用行数（只读存档，不阻断）：{res['archive_personal_path_lines']} 行")

    return 1 if (res["broken_links"] or res["personal_paths"] or res["secrets"]) else 0


if __name__ == "__main__":
    sys.exit(main())
