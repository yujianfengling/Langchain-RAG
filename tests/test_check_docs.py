"""scripts/check_docs.py 的针对性正反例单元测试（零外部依赖，使用临时目录）。"""

from __future__ import annotations

from pathlib import Path

from scripts import check_docs


def _write(base: Path, rel: str, text: str) -> None:
    target = base / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


def test_auto_discovers_future_task_docs(tmp_path: Path):
    _write(tmp_path, "docs/tasks/T-999-new-feature.md", "# T-999\n\nOK\n")
    _write(tmp_path, "docs/development/NEW_GUIDE.md", "# Guide\n\nOK\n")
    files = check_docs.discover_active_files(tmp_path)
    assert "docs/tasks/T-999-new-feature.md" in files
    assert "docs/development/NEW_GUIDE.md" in files


def test_detects_broken_escaping_and_file_links(tmp_path: Path):
    _write(
        tmp_path,
        "docs/tasks/T-001.md",
        "\n".join([
            "[ok](T-001.md)",
            "[broken](missing.md)",
            "[escape](../../../outside.md)",
            "[local](file:///C:/Users/alice/report.md)",
            "[web](https://example.com)",
        ]),
    )
    bad, paths, secrets = check_docs.check_file("docs/tasks/T-001.md", root=tmp_path)
    assert len(bad) == 3
    assert any("not found" in x for x in bad)
    assert any("escapes repository root" in x for x in bad)
    assert any("file://" in x for x in bad)
    assert paths == ["docs/tasks/T-001.md:4"]
    assert secrets == []


def test_general_personal_path_detection_low_false_positives(tmp_path: Path):
    _write(
        tmp_path,
        "docs/tasks/T-002.md",
        "\n".join([
            # 合法占位符与通用系统路径（不应误报）
            r"System: C:\Windows\System32\cmd.exe",
            r"Program: C:\Program Files\LibreOffice\program\soffice.exe",
            r"Placeholder win: C:\Users\<user>\repo",
            "Placeholder posix: /home/<user>/repo",
            "Placeholder repo: <repo-root>/docs",
            # 真实个人路径（必须检出）
            r"Bad win: C:\Users\alice\Desktop\secret.txt",
            "Bad mac: /Users/charlie/work/git_text",
            "Bad linux: /home/bob/projects/rag",
        ]),
    )
    bad, paths, secrets = check_docs.check_file("docs/tasks/T-002.md", root=tmp_path)
    assert bad == []
    assert len(paths) == 3
    assert paths == [
        "docs/tasks/T-002.md:6",
        "docs/tasks/T-002.md:7",
        "docs/tasks/T-002.md:8",
    ]
    assert secrets == []


def test_detects_secret_without_printing_value(tmp_path: Path):
    fake_sk = "sk-" + "a1b2c3d4e5" * 3
    _write(tmp_path, "docs/tasks/T-003.md", f"key={fake_sk}\n")
    bad, paths, secrets = check_docs.check_file("docs/tasks/T-003.md", root=tmp_path)
    assert bad == []
    assert paths == []
    assert secrets == ["docs/tasks/T-003.md:1"]
