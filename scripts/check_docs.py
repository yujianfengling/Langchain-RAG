"""轻量文档治理检查脚本（零第三方依赖）。

检查范围（当前有效规范、入口、模板与导航）：
1. 相对 Markdown 链接均指向仓库内真实存在的文件；
2. 不包含原开发者个人电脑绝对路径（跨电脑可移植）；
3. 不包含明显疑似真实 API 密钥前缀（sk-/tp-/tvly-/BEGIN PRIVATE KEY）。

用法：
    python scripts/check_docs.py
    python scripts/check_docs.py --all   # 额外打印历史文档统计（仅提示，不阻断）
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parents[1]

ACTIVE_FILES = [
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
    "docs/development/TECHNICAL_CONVENTIONS.md",
    "docs/agents/MULTI_AI_ADAPTERS.md",
    "docs/agents/WORKFLOW_TEMPLATES.md",
    "docs/tasks/README.md",
    "docs/tasks/TASK_TEMPLATE.md",
    "docs/acceptance/EVIDENCE_INDEX.md",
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

LINK_RE = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
FENCE_RE = re.compile(r"```.*?```", re.DOTALL)
PERSONAL_PATH_RE = re.compile(
    r"(?:[A-Za-z]:\\+WORKBUDDY|[A-Za-z]:\\+Users\\+21508|/Users/21508|"
    r"D:\\+神の文档|D:\\+项目\\+RAG|D:\\+Document|D:\\+APP_DATA)",
    re.IGNORECASE,
)
SECRET_RE = re.compile(
    r"(?:sk-[A-Za-z0-9]{20,}|tp-[A-Za-z0-9]{20,}|tvly-[A-Za-z0-9]{15,}|"
    r"BEGIN (?:RSA|OPENSSH|EC|PRIVATE) KEY)"
)


def _check_file(rel: str) -> tuple[list[str], list[str], list[str]]:
    path = ROOT / rel
    if not path.is_file():
        return [f"MISSING_FILE: {rel}"], [], []
    text = path.read_text(encoding="utf-8", errors="replace")
    stripped = FENCE_RE.sub("", text)

    broken_links: list[str] = []
    for m in LINK_RE.finditer(stripped):
        raw_target = m.group(1).strip()
        if not raw_target or raw_target.startswith(("#", "http://", "https://", "mailto:", "file:")):
            continue
        target_no_frag = raw_target.split("#", 1)[0].split("?", 1)[0].strip()
        if not target_no_frag or "<" in target_no_frag or "〈" in target_no_frag:
            continue
        resolved = (path.parent / unquote(target_no_frag)).resolve()
        if not resolved.exists():
            broken_links.append(f"{rel} -> {raw_target}")

    personal_paths: list[str] = []
    secrets: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        if PERSONAL_PATH_RE.search(line):
            personal_paths.append(f"{rel}:{lineno}")
        if SECRET_RE.search(line):
            secrets.append(f"{rel}:{lineno}")
    return broken_links, personal_paths, secrets


def main() -> int:
    parser = argparse.ArgumentParser(description="检查项目有效文档的链接、路径可移植性与凭据卫生")
    parser.add_argument("--all", action="store_true", help="同时统计全部 docs/*.md 的历史个人路径数量（仅信息提示）")
    args = parser.parse_args()

    all_broken: list[str] = []
    all_paths: list[str] = []
    all_secrets: list[str] = []

    for rel in ACTIVE_FILES:
        b, p, s = _check_file(rel)
        all_broken.extend(b)
        all_paths.extend(p)
        all_secrets.extend(s)

    print(f"[check_docs] 已检查有效文档/模板：{len(ACTIVE_FILES)} 个")
    if all_broken:
        print(f"[FAIL] 断链 {len(all_broken)} 处：")
        for item in all_broken:
            print(f"  - {item}")
    else:
        print("[PASS] 相对链接检查通过（0 断链）")

    if all_paths:
        print(f"[FAIL] 有效文档包含个人绝对路径 {len(all_paths)} 处：")
        for item in all_paths:
            print(f"  - {item}")
    else:
        print("[PASS] 有效文档个人绝对路径检查通过（0 处）")

    if all_secrets:
        print(f"[FAIL] 疑似密钥形态 {len(all_secrets)} 处（仅报位置不打印值）：")
        for item in all_secrets:
            print(f"  - {item}")
    else:
        print("[PASS] 密钥形态检查通过（0 处）")

    if args.all:
        hist_hits = 0
        for p in sorted((ROOT / "docs").rglob("*.md")):
            rel = p.relative_to(ROOT).as_posix()
            if rel in ACTIVE_FILES:
                continue
            txt = p.read_text(encoding="utf-8", errors="replace")
            cnt = len(PERSONAL_PATH_RE.findall(txt))
            if cnt:
                hist_hits += cnt
        print(f"[INFO] 历史/归档文档中个人路径引用（只读存档，不阻断）：{hist_hits} 处")

    return 1 if (all_broken or all_paths or all_secrets) else 0


if __name__ == "__main__":
    sys.exit(main())
