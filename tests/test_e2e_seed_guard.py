"""P0-2 种子/运行器安全边界回归测试（临时树 + 模拟删除；绝不对真实父目录试删）。

覆盖：
* 默认创建全新专用根下的唯一 run-*（data|shots|manifest|logs + marker），不删除任何已有目录；
* 拒绝父目录/祖先、仓库、repo/data、release、reviewer/旧 phase1 证据、任意已有非空目录、空路径、相对路径；
* 链接（symlink/junction）与包含链接的待删树被拒绝且目标内容保持；
* --reset-owned 必须同时满足：专属根 + root marker + run marker + 非链接 + run-*/data 形态；
* --manifest 等输出必须在本次 run 边界内；--run-dir 非空且未授权 reset 时拒绝；
* 所有拒绝路径绝不调用 shutil.rmtree（用 spy 断言调用次数 0）。
"""
from __future__ import annotations

import argparse
import importlib.util
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SEED_PATH = ROOT / "scripts" / "e2e" / "seed_profile_graph_e2e.py"


@pytest.fixture(scope="module")
def sm():
    """只加载模块定义（不调用 main、不 import 服务、不写任何业务库）。"""
    spec = importlib.util.spec_from_file_location("_seed_guard_under_test", SEED_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module  # dataclasses 需要模块已登记，否则字符串注解解析失败
    spec.loader.exec_module(module)
    return module


def _args(**kw):
    base = dict(run_root=None, run_dir=None, data_dir=None, manifest=None,
                reset_owned=False, base_url="http://127.0.0.1:8013", no_latest=False)
    base.update(kw)
    return argparse.Namespace(**base)


def _boom(calls):
    def _fake_rmtree(path, *a, **k):
        calls.append(str(path))
        raise AssertionError(f"拒绝路径不得调用删除函数：{path}")
    return _fake_rmtree


def _make_dir_link(link: Path, target: Path) -> str:
    """在临时树里建立 symlink 或 NTFS junction（失败则 skip；目标永远是临时目录）。"""
    try:
        os.symlink(str(target), str(link), target_is_directory=True)
        return "symlink"
    except (OSError, NotImplementedError):
        pass
    try:
        import _winapi  # type: ignore
        _winapi.CreateJunction(str(target), str(link))
        return "junction"
    except Exception as exc:  # pragma: no cover - 取决于 Windows 权限
        pytest.skip(f"当前环境无法创建 symlink/junction：{exc}")


def _remove_dir_link(link: Path) -> None:
    """只移除链接本身（绝不递归进入目标）；必须在 finally 调用。"""
    try:
        os.rmdir(str(link))
    except OSError:
        try:
            os.unlink(str(link))
        except OSError:
            pass


# ============================================================================
# 1. 纯路径守卫：父目录/仓库/正式 data/release/reviewer/旧证据
# ============================================================================

def test_real_repo_parent_repo_and_data_are_protected_by_pure_guard(sm):
    """只做纯函数判断（不调用任何删除）。仓库父目录/仓库/data 都必须被标为受保护。"""
    assert sm._protected_reason(sm.PROJECT_ROOT) is not None
    assert sm._protected_reason(sm.PROJECT_ROOT / "data") is not None
    assert sm._protected_reason(sm.PROJECT_ROOT.parent) is not None, "P0-2 原缺陷：父目录曾被放行"
    assert sm._protected_reason(sm.PROJECT_ROOT.parent.parent) is not None
    assert sm._protected_reason(sm.PROJECT_ROOT.parent / "git_text_release") is not None
    review_like = sm.PROJECT_ROOT.parent / "git_text_e2e_review_1798254881080"
    assert sm._protected_reason(review_like) is not None
    old_phase1 = sm.PROJECT_ROOT.parent / "git_text_e2e_phase1_data"
    assert sm._protected_reason(old_phase1) is not None
    # 默认新专用根是允许的（未被标记为保护）
    assert sm._protected_reason(sm.DEFAULT_RUN_ROOT) is None
    # 旧探针函数名保留：父目录必须直接拒绝（原 P0-2 缺陷）
    with pytest.raises(sm.SeedGuardError):
        sm._guard_data_dir(str(sm.PROJECT_ROOT.parent))


def test_parent_ancestor_and_repo_rejected_with_fake_tree_no_delete(sm, tmp_path, monkeypatch):
    repo = tmp_path / "fakerepo"
    (repo / "data").mkdir(parents=True)
    monkeypatch.setattr(sm, "PROJECT_ROOT", repo)
    monkeypatch.setattr(sm, "DEFAULT_RUN_ROOT", repo.parent / "git_text_e2e_rework_runs")
    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))
    for bad in (repo, repo / "data", repo.parent, repo.parent.parent):
        with pytest.raises(sm.SeedGuardError):
            sm.prepare_seed_targets(_args(data_dir=str(bad)))
    assert calls == [], "所有拒绝必须发生在删除函数之前"
    assert (repo / "data").is_dir()


@pytest.mark.parametrize("bad", ["", "   ", "relative\\data", ".\\data", "run-x"])
def test_empty_and_relative_paths_rejected(sm, bad):
    with pytest.raises(sm.SeedGuardError):
        sm._norm_cli_path(bad, label="--data-dir")


def test_any_existing_nonempty_data_dir_rejected_without_delete(sm, tmp_path, monkeypatch):
    existing = tmp_path / "arbitrary_existing"
    existing.mkdir()
    keep = existing / "keep.txt"
    keep.write_text("KEEP", encoding="utf-8")
    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(data_dir=str(existing)))
    assert calls == []
    assert keep.read_text(encoding="utf-8") == "KEEP"
    assert not (existing / ".e2e-owned-run.json").exists()


def test_unowned_nonempty_run_root_rejected_without_marker_or_delete(sm, tmp_path, monkeypatch):
    root = tmp_path / "foreign_root"
    root.mkdir()
    keep = root / "someone_else.txt"
    keep.write_text("KEEP", encoding="utf-8")
    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))
    with pytest.raises(sm.SeedGuardError):
        sm.ensure_run_root(str(root))
    assert calls == []
    assert keep.exists()
    assert not (root / sm.RUN_ROOT_MARKER).exists()


# ============================================================================
# 2. 默认分配：全新专用 run、唯一、不清理任何已有目录
# ============================================================================

def test_default_creates_unique_owned_run_dirs_and_preserves_old_runs(sm, tmp_path, monkeypatch):
    root = tmp_path / "dedicated_runs"
    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))

    t1 = sm.prepare_seed_targets(_args(run_root=str(root)))
    (t1.data_dir / "sentinel.txt").write_text("KEEP1", encoding="utf-8")
    t2 = sm.prepare_seed_targets(_args(run_root=str(root)))

    assert calls == []
    assert t1.run_dir != t2.run_dir
    for t in (t1, t2):
        assert t.run_dir is not None and t.run_dir.parent == root
        assert sm._RUN_NAME_RE.match(t.run_dir.name), t.run_dir.name
        assert t.data_dir == t.run_dir / "data"
        assert t.shots_dir == t.run_dir / "shots"
        assert t.logs_dir == t.run_dir / "logs"
        assert t.manifest_path == t.run_dir / "manifest" / "e2e_seed_manifest.json"
        assert t.manifest_path.parent.is_dir()
        assert sm._marker_ok(root / sm.RUN_ROOT_MARKER, "run-root")
        assert sm._marker_ok(t.run_dir / sm.RUN_MARKER, "owned-run")
    assert (t1.data_dir / "sentinel.txt").read_text(encoding="utf-8") == "KEEP1"
    assert t1.run_dir.exists() and t2.run_dir.exists()
    # prepare 本身不写 LATEST（由 main 成功完成后才写）
    assert not (root / "LATEST.json").exists()


def test_explicit_new_or_empty_data_dir_allowed(sm, tmp_path):
    new_dir = tmp_path / "explicit_new"
    t = sm.prepare_seed_targets(_args(data_dir=str(new_dir)))
    assert t.data_dir == new_dir and new_dir.is_dir()
    assert t.manifest_path.parent == new_dir
    assert t.run_dir is None and t.run_root is None

    empty_dir = tmp_path / "explicit_empty"
    empty_dir.mkdir()
    t2 = sm.prepare_seed_targets(_args(data_dir=str(empty_dir)))
    assert t2.data_dir == empty_dir
    assert t2.manifest_path == empty_dir / "e2e_seed_manifest.json"


def test_manifest_must_stay_inside_run_boundary(sm, tmp_path):
    root = sm.ensure_run_root(str(tmp_path / "runs_boundary"))
    t = sm.prepare_seed_targets(_args(run_root=str(root)))
    default = t.manifest_path
    outside = tmp_path / "outside_manifest.json"
    with pytest.raises(sm.SeedGuardError):
        sm._resolve_manifest_path(str(outside), t.run_dir, default)
    with pytest.raises(sm.SeedGuardError):
        sm._resolve_manifest_path(str(t.run_dir / ".." / "escape.json"), t.run_dir, default)
    inside = t.run_dir / "manifest" / "custom_manifest.json"
    assert sm._resolve_manifest_path(str(inside), t.run_dir, default) == inside

    # auto 默认分支：越界 manifest 在分配新 run 之前就被拒绝（不产生新 run 目录）
    before = {p.name for p in root.iterdir() if p.is_dir() and p.name.startswith("run-")}
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(run_root=str(root), manifest=str(tmp_path / "escape2.json")))
    after = {p.name for p in root.iterdir() if p.is_dir() and p.name.startswith("run-")}
    assert before == after

    # 显式 --data-dir：清单必须落在该 data 边界内
    d = tmp_path / "explicit_boundary"
    d.mkdir()
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(data_dir=str(d), manifest=str(tmp_path / "nope.json")))


# ============================================================================
# 3. 显式 --reset-owned：marker+专属根+非链接；拒绝时绝不删除
# ============================================================================

def test_existing_run_dir_requires_explicit_reset_owned_and_reset_works(sm, tmp_path, monkeypatch):
    root = sm.ensure_run_root(str(tmp_path / "runs_reset"))
    t = sm.prepare_seed_targets(_args(run_root=str(root)))
    sentinel = t.data_dir / "keep.txt"
    sentinel.write_text("KEEP", encoding="utf-8")
    sibling = sm.prepare_seed_targets(_args(run_root=str(root)))
    sibling_sentinel = sibling.data_dir / "sibling.txt"
    sibling_sentinel.write_text("SIBLING", encoding="utf-8")

    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))
    # 不带 reset-owned：拒绝且不删除
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(run_root=str(root), run_dir=str(t.run_dir)))
    assert calls == [] and sentinel.exists()

    monkeypatch.undo()  # 恢复真实 rmtree 用于“显式重置自有 run”
    t2 = sm.prepare_seed_targets(_args(run_root=str(root), run_dir=str(t.run_dir), reset_owned=True))
    assert t2.run_dir == t.run_dir
    assert not sentinel.exists()
    assert t2.data_dir.is_dir() and t2.shots_dir.is_dir() and t2.manifest_path.parent.is_dir()
    assert sm._marker_ok(t.run_dir / sm.RUN_MARKER, "owned-run")
    # 只清指定自有 run；兄弟 run 与根 marker 保持
    assert sibling_sentinel.exists()
    assert sm._marker_ok(root / sm.RUN_ROOT_MARKER, "run-root")


def test_reset_owned_requires_root_marker_run_marker_and_owned_layout(sm, tmp_path, monkeypatch):
    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))
    bad_root = tmp_path / "unmarked_root"
    bad_root.mkdir()
    run_dir = bad_root / "run-20261226-010101-abcdef"
    data = run_dir / "data"
    data.mkdir(parents=True)
    keep = data / "keep.txt"
    keep.write_text("KEEP", encoding="utf-8")

    # 1) 无 root marker
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(run_root=str(bad_root), data_dir=str(data), reset_owned=True))
    assert calls == [] and keep.exists()

    # 2) 有 root marker，但无 run marker（普通已有目录）
    sm._write_json_atomic(bad_root / sm.RUN_ROOT_MARKER,
                          {"schema": sm.GUARD_SCHEMA, "tool": sm.TOOL_ID, "kind": "run-root"})
    with pytest.raises(sm.SeedGuardError):
        sm.reset_owned_data_dir(str(data), str(bad_root))
    assert calls == [] and keep.exists()

    # 3) run marker tool 不匹配（不是本工具自有）
    sm._write_json_atomic(run_dir / sm.RUN_MARKER,
                          {"schema": sm.GUARD_SCHEMA, "tool": "other-tool", "kind": "owned-run"})
    with pytest.raises(sm.SeedGuardError):
        sm.reset_owned_data_dir(str(data), str(bad_root))
    assert calls == [] and keep.exists()

    # 4) 只有 root/run marker 都正确才能删（且仅删指定 data）
    sm._write_json_atomic(run_dir / sm.RUN_MARKER,
                          {"schema": sm.GUARD_SCHEMA, "tool": sm.TOOL_ID, "kind": "owned-run"})
    monkeypatch.undo()
    sm.reset_owned_data_dir(str(data), str(bad_root))
    assert not keep.exists()
    assert (run_dir / sm.RUN_MARKER).exists()


def test_reset_owned_rejects_non_owned_paths_without_delete(sm, tmp_path, monkeypatch):
    root = sm.ensure_run_root(str(tmp_path / "runs_paths"))
    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))
    # 不是 run-*/data 形态
    odd = root / "other" / "data"
    odd.mkdir(parents=True)
    (odd / "keep.txt").write_text("KEEP", encoding="utf-8")
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(run_root=str(root), data_dir=str(odd), reset_owned=True))
    assert calls == [] and (odd / "keep.txt").exists()
    # 不在专属根内
    outside = tmp_path / "outside_data"
    outside.mkdir()
    (outside / "keep.txt").write_text("KEEP", encoding="utf-8")
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(run_root=str(root), data_dir=str(outside), reset_owned=True))
    assert calls == [] and (outside / "keep.txt").exists()
    # 未带 --reset-owned 遇到已存在目录直接拒绝（不删）
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(data_dir=str(outside)))
    assert calls == [] and (outside / "keep.txt").exists()


# ============================================================================
# 4. 链接 / junction：不得跳转、不得删除链接目标
# ============================================================================

def test_run_root_symlink_or_junction_rejected(sm, tmp_path):
    real = tmp_path / "real_root_target"
    real.mkdir()
    (real / "outside_keep.txt").write_text("KEEP", encoding="utf-8")
    link = tmp_path / "linked_root"
    _make_dir_link(link, real)
    try:
        with pytest.raises(sm.SeedGuardError):
            sm.ensure_run_root(str(link))
        assert (real / "outside_keep.txt").read_text(encoding="utf-8") == "KEEP"
        assert not (real / sm.RUN_ROOT_MARKER).exists(), "链接目标不应被写 marker"
    finally:
        _remove_dir_link(link)


def test_reset_owned_rejects_junction_data_dir_and_preserves_target(sm, tmp_path, monkeypatch):
    root = sm.ensure_run_root(str(tmp_path / "runs_junction"))
    t = sm.prepare_seed_targets(_args(run_root=str(root)))
    outside = tmp_path / "outside_target"
    outside.mkdir()
    keep = outside / "keep_me.txt"
    keep.write_text("KEEP", encoding="utf-8")
    # 把自有 run 的 data 换成指向外部目录的 junction/symlink
    data = t.data_dir
    try:
        os.rmdir(str(data))
    except OSError:
        # 若 data 非空（prepare 只创建空目录，不会发生）则跳过
        pytest.fail("测试准备失败：data 目录应为空")
    _make_dir_link(data, outside)
    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))
    try:
        with pytest.raises(sm.SeedGuardError):
            sm.prepare_seed_targets(_args(run_root=str(root), data_dir=str(data), reset_owned=True))
        assert calls == []
        assert keep.exists(), "链接目标内容必须原样保留"
    finally:
        _remove_dir_link(data)


def test_reset_owned_rejects_tree_containing_link_and_preserves_target(sm, tmp_path, monkeypatch):
    root = sm.ensure_run_root(str(tmp_path / "runs_inner_link"))
    t = sm.prepare_seed_targets(_args(run_root=str(root)))
    outside = tmp_path / "outside_inner"
    outside.mkdir()
    keep = outside / "keep_inner.txt"
    keep.write_text("KEEP", encoding="utf-8")
    inner_link = t.data_dir / "inner_link"
    _make_dir_link(inner_link, outside)
    calls: list = []
    monkeypatch.setattr(sm.shutil, "rmtree", _boom(calls))
    try:
        with pytest.raises(sm.SeedGuardError):
            sm.reset_owned_data_dir(str(t.data_dir), str(root))
        assert calls == []
        assert keep.exists()
        assert sm._tree_has_reparse_points(t.data_dir) is True
    finally:
        _remove_dir_link(inner_link)


# ============================================================================
# 5. 其它：reset-owned 必须显式带目标、--run-dir 与 --data-dir 互斥
# ============================================================================

def test_reset_owned_without_explicit_target_rejected(sm, tmp_path):
    root = tmp_path / "runs_notarget"
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(run_root=str(root), reset_owned=True))
    assert not root.exists(), "仅带 --reset-owned 不应创建任何东西"


def test_run_dir_and_data_dir_mutually_exclusive(sm, tmp_path):
    root = sm.ensure_run_root(str(tmp_path / "runs_mutex"))
    with pytest.raises(sm.SeedGuardError):
        sm.prepare_seed_targets(_args(run_root=str(root),
                                    run_dir=str(root / "run-20261226-000000-aaaaaa"),
                                    data_dir=str(tmp_path / "x_data")))
