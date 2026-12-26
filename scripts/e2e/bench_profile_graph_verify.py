#!/usr/bin/env python3
"""独立复验 P1-5：6 / 60 / 150 无作答知识点的连接数 / SELECT / 耗时 / 响应大小。

基于 reviewer 的 bench.py 重写（不读 reviewer 目录、不改其数据）：
  * 从 E2E run 的隔离 data 复制 3 份 -> 分别补到 6 / 60 / 150 个 KP；
  * 每个点在独立子进程里以 EDU_DATA_DIR 指到复制目录，sqlite3.connect + set_trace_callback 插桩；
  * 每个调用预热 1 次，再测 3 次中位数；
  * 断言「新增无作答点不逐点新增连接/SELECT」、单点证据内容（digest）不漂移、未评估点保留。

用法：
  python scripts/e2e/bench_profile_graph_verify.py --out <out> [--source-data <run>/data]
退出码：0 全部通过；1 有 FAIL。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import statistics
import subprocess
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
SCRIPT_PATH = Path(__file__).resolve()

# ---- thresholds：新增 144 个未评估点的容忍增量（旧实现是每点 +2 连接 / +3 SELECT）----
MAX_CONN_GROWTH = 4          # 6 -> 150 最多多 4 个连接（旧实现 +288）
MAX_SELECT_GROWTH = 20       # 6 -> 150 最多多 20 条 SELECT（旧实现 +432）
MAX_TIME_RATIO = 3.0         # 150 的中位耗时 <= 6 的 3 倍 + 120ms
MAX_TIME_EXTRA_MS = 120.0
MAX_TIME_150_MS = 600.0      # 绝对中位数上限（本机保守门限，仅防极端退化）


def _tag() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]


def _clone_data(src: Path, dst: Path) -> None:
    if dst.exists():
        raise SystemExit(f"clone_data: dst 已存在: {dst}")
    dst.mkdir(parents=True)
    skip_dirs = {"logs", "import_tmp", "vector_store", "__pycache__"}
    for entry in src.iterdir():
        name = entry.name
        if name.endswith((".db-shm", ".db-wal", ".db-journal")):
            continue
        if entry.is_dir():
            if name in skip_dirs:
                continue
            import shutil
            shutil.copytree(entry, dst / name)
        elif entry.suffix == ".db":
            a = sqlite3.connect(str(entry))
            b = sqlite3.connect(str(dst / name))
            try:
                a.backup(b)
            finally:
                b.close()
                a.close()
        elif not name.endswith((".log", ".pid")):
            import shutil
            shutil.copy2(entry, dst / name)


def _worker_env(data_dir: Path, manifest: Path | None) -> dict:
    env = os.environ.copy()
    env["EDU_DATA_DIR"] = str(data_dir)
    for k in ("DEEPSEEK_API_KEY", "MIMO_API_KEY", "DASHSCOPE_API_KEY", "TAVILY_API_KEY"):
        env[k] = "e2e-disabled-xxx"
    env["WEB_SEARCH_ENABLED"] = "false"
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["HTTP_PROXY"] = "http://127.0.0.1:1"
    env["HTTPS_PROXY"] = "http://127.0.0.1:1"
    if manifest:
        env["E2E_SEED_MANIFEST"] = str(manifest)
    return env


# ---------------------------------------------------------------------------
# Worker：单 count 的 3 个接口测量
# ---------------------------------------------------------------------------
def worker(count: int, data_dir: Path, manifest_path: Path, out_file: Path | None) -> int:
    from config.path_config import get_data_dir
    if Path(get_data_dir()).resolve() != data_dir.resolve():
        raise SystemExit(f"EDU_DATA_DIR 未指向克隆目录: {get_data_dir()} != {data_dir}")
    m = json.loads(manifest_path.read_text(encoding="utf-8"))
    subject = m["course"]["subject_id"]
    student = m["users"]["student_a"]["id"]
    kid = m["knowledge_points"]["去括号"]["knowledge_point_id"]
    from services import learning_data as ld, student_feedback as fb, graph_bridge as gb
    from services import learning_evidence as ev

    before = ld.list_knowledge_points(subject) or []
    initial = len(before)
    for k in range(initial, count):
        ld.ensure_knowledge_point(subject, f"复验测试概念{k:03}", source="e2e_seed")
    kp_count_after = len(ld.list_knowledge_points(subject) or [])

    # sqlite 连接 / SELECT 插桩（与 reviewer bench.py 同法）
    orig_connect = sqlite3.connect
    stats = {"conns": 0, "selects": 0}

    def _record(sql):
        if isinstance(sql, str) and sql.lstrip().upper().startswith("SELECT"):
            stats["selects"] += 1

    def _counter(*a, **kw):
        conn = orig_connect(*a, **kw)
        stats["conns"] += 1
        conn.set_trace_callback(_record)
        return conn

    sqlite3.connect = _counter
    n_runs = 3

    def bench(fn):
        fn()  # 预热 1 次（不统计）
        times = []
        conns = []
        selects = []
        sizes = []
        last = None
        for _ in range(n_runs):
            stats["conns"] = 0
            stats["selects"] = 0
            t0 = time.perf_counter()
            last = fn()
            ms = round((time.perf_counter() - t0) * 1000, 1)
            times.append(ms)
            conns.append(stats["conns"])
            selects.append(stats["selects"])
            sizes.append(len(json.dumps(last, ensure_ascii=False).encode("utf-8")))
        digest = hashlib.sha256(json.dumps(last, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
        return {
            "median_ms": round(statistics.median(times), 1),
            "times_ms": times,
            "connections": conns[0],
            "connection_samples": conns,
            "selects": selects[0],
            "select_samples": selects,
            "size": sizes[0],
            "size_samples": sizes,
            "digest": digest,
        }

    try:
        feedback = bench(lambda: fb.get_student_feedback_summary(student, subject))
        graph = bench(lambda: gb.build_student_graph_overlay(student, subject))
        kp_ev = bench(lambda: ev.get_student_knowledge_point_evidence(student, subject, kid))
        fb_last = fb.get_student_feedback_summary(student, subject)
        graph_last = gb.build_student_graph_overlay(student, subject)
    finally:
        sqlite3.connect = orig_connect

    fb_kps = fb_last.get("knowledge_points") or []
    fb_unassessed = 0
    for p in fb_kps:
        ds = str(p.get("display_status") or p.get("status") or "")
        if ds == "unassessed" or p.get("is_unassessed") is True or p.get("status") == "unassessed":
            fb_unassessed += 1
    g_nodes = (graph_last.get("graph") or {}).get("nodes") or []
    g_summary = graph_last.get("summary") or {}
    g_unassessed_links = 0
    for n in g_nodes:
        ls = n.get("learning_state") or {}
        if ls.get("display_status") == "unassessed" or ls.get("status") == "unassessed":
            g_unassessed_links += 1

    result = {
        "count": count,
        "initial_kp_count": initial,
        "kp_count_after": kp_count_after,
        "feedback_kp_count": len(fb_kps),
        "feedback_unassessed_count": fb_unassessed,
        "graph_node_count": len(g_nodes),
        "graph_unassessed_node_count": g_unassessed_links,
        "graph_summary": g_summary,
        "feedback": feedback,
        "graph": graph,
        "kp_evidence": kp_ev,
        "module": {
            "student_feedback": getattr(fb, "__file__", ""),
            "graph_bridge": getattr(gb, "__file__", ""),
            "learning_evidence": getattr(ev, "__file__", ""),
        },
    }
    if out_file:
        out_file.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print("__BENCH_RESULT__" + json.dumps(result, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------------------
# Parent：3 个 count 的聚合 + 断言
# ---------------------------------------------------------------------------
def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    ap.add_argument("--count", type=int, default=None)
    ap.add_argument("--data-dir", default=None)
    ap.add_argument("--out-file", default=None)
    ap.add_argument("--counts", default="6,60,150")
    ap.add_argument("--source-data", default=None)
    ap.add_argument("--manifest", default=None)
    ap.add_argument("--run-dir", default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--no-clone", action="store_true")
    args = ap.parse_args()

    manifest = None
    mp = args.manifest or os.environ.get("E2E_SEED_MANIFEST") or ""
    if mp:
        manifest = Path(mp).expanduser().resolve()
    elif args.run_dir or os.environ.get("E2E_RUN_DIR"):
        manifest = Path(args.run_dir or os.environ["E2E_RUN_DIR"]) / "manifest" / "e2e_seed_manifest.json"
        manifest = manifest.resolve()

    if args.worker:
        if not args.count or not args.data_dir or not manifest:
            raise SystemExit("worker 需要 --count --data-dir --manifest")
        return worker(args.count, Path(args.data_dir).expanduser().resolve(), manifest,
                      Path(args.out_file).resolve() if args.out_file else None)

    # resolve source data
    cands = []
    if args.source_data:
        cands.append(Path(args.source_data))
    if os.environ.get("E2E_SEED_DATA_DIR"):
        cands.append(Path(os.environ["E2E_SEED_DATA_DIR"]))
    if args.run_dir or os.environ.get("E2E_RUN_DIR"):
        cands.append(Path(args.run_dir or os.environ["E2E_RUN_DIR"]) / "data")
    if manifest:
        try:
            mm = json.loads(manifest.read_text(encoding="utf-8"))
            if mm.get("data_dir"):
                cands.append(Path(mm["data_dir"]))
        except Exception:
            pass
        cands.append(manifest.parent.parent / "data")
        cands.append(manifest.parent / "data")
    if os.environ.get("EDU_DATA_DIR"):
        cands.append(Path(os.environ["EDU_DATA_DIR"]))
    src = None
    for c in cands:
        p = Path(c).expanduser().resolve()
        if (p / "learning_loop.db").exists() and (p / "knowledge_graph").exists():
            src = p
            break
    if src is None:
        raise SystemExit("找不到源隔离数据目录: " + "; ".join(str(c) for c in cands))
    if manifest is None or not manifest.exists():
        raise SystemExit("缺少 manifest（--manifest 或 E2E_SEED_MANIFEST）")

    out_base = Path(args.out or os.environ.get("E2E_OUT_DIR") or (src.parent / "review-evidence")).expanduser().resolve()
    work = out_base / ("bench-verify-" + _tag())
    work.mkdir(parents=True, exist_ok=False)
    counts = [int(x) for x in args.counts.split(",") if x.strip()]
    print(f"[bench] source={src} manifest={manifest}")
    print(f"[bench] work={work} counts={counts}")

    results = {}
    for count in counts:
        d = work / f"data-{count}"
        _clone_data(src, d)
        out_file = work / f"bench-{count}.json"
        cmd = [sys.executable, str(SCRIPT_PATH), "--worker", "--count", str(count),
               "--data-dir", str(d), "--manifest", str(manifest), "--out-file", str(out_file)]
        t0 = time.time()
        proc = subprocess.run(cmd, cwd=str(REPO_ROOT), env=_worker_env(d, manifest),
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
        (work / f"worker-{count}.log").write_text((proc.stdout or "") + "\n[stderr]\n" + (proc.stderr or ""), encoding="utf-8")
        elapsed = round(time.time() - t0, 1)
        if not out_file.exists():
            print(f"[bench] count={count} worker FAILED exit={proc.returncode} ({elapsed}s)")
            results[count] = {"exit": proc.returncode, "elapsed": elapsed, "error": "no result file"}
            continue
        r = json.loads(out_file.read_text(encoding="utf-8"))
        r["elapsed_sec"] = elapsed
        results[count] = r
        print(f"[bench] count={count} done in {elapsed}s")
        for name in ("feedback", "graph", "kp_evidence"):
            mm = r[name]
            print(f"  {name}: median_ms={mm['median_ms']} connections={mm['connections']} selects={mm['selects']} size={mm['size']}")

    # ---- 断言 ----
    checks = []

    def chk(cid, cond, detail=""):
        ok = bool(cond)
        checks.append({"id": cid, "status": "PASS" if ok else "FAIL", "detail": str(detail)[:600]})
        print(("PASS " if ok else "FAIL ") + cid + ((" — " + str(detail)[:500]) if detail else ""))
        return ok

    ok_all = all(isinstance(results.get(c), dict) and "feedback" in results[c] for c in counts)
    chk("P1-5.bench.workers-ok", ok_all, f"counts_ok={ {c: ('feedback' in (results.get(c) or {})) for c in counts} }")

    base = results.get(6)
    if not ok_all or not base:
        report = {"schema": "profile-graph-rework-bench/v1", "checked_at": datetime.now().isoformat(timespec="seconds"),
                  "source_data": str(src), "manifest": str(manifest), "work_dir": str(work), "counts": counts,
                  "results": results, "checks": checks,
                  "totals": {"PASS": sum(1 for x in checks if x["status"] == "PASS"),
                             "FAIL": sum(1 for x in checks if x["status"] != "PASS")}}
        (work / "bench-verify-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return 1

    for count in counts:
        r = results[count]
        chk(f"P1-5.bench.{count}.kp-count-preserved", r["kp_count_after"] == count and r["feedback_kp_count"] == count,
            f"db={r['kp_count_after']} feedback={r['feedback_kp_count']} expect={count}")
        chk(f"P1-5.bench.{count}.feedback-size", r["feedback"]["size"] >= (base["feedback"]["size"] if count > 6 else 0),
            f"size={r['feedback']['size']} base={base['feedback']['size']}")

    # 保留全部未评估点：feedback 数量 = count；未评估计数随 count 增长
    if 150 in results:
        chk("P1-5.bench.unassessed-not-trimmed",
            results[150]["feedback_unassessed_count"] > results[6]["feedback_unassessed_count"]
            and results[150]["feedback_kp_count"] == 150,
            f"unassessed 6={results[6]['feedback_unassessed_count']} 150={results[150]['feedback_unassessed_count']}")
    # 单点证据内容不漂移
    digests = {c: results[c]["kp_evidence"]["digest"] for c in counts}
    chk("P1-5.bench.kp-evidence-content-stable", len(set(digests.values())) == 1,
        "digests=" + json.dumps({str(k): v[:12] for k, v in digests.items()}))
    # 图结构（节点集合）不因加未评估 KP 而变化
    gn = {c: results[c]["graph_node_count"] for c in counts}
    chk("P1-5.bench.graph-node-count-stable", len(set(gn.values())) == 1, f"nodes={gn}")

    # 不变性：6 -> 60 / 150 的连接与 SELECT 增长受控 + 耗时增长受控
    for count in counts:
        if count == 6:
            continue
        for name in ("feedback", "graph", "kp_evidence"):
            b = base[name]
            x = results[count][name]
            chk(f"P1-5.bench.{count}.{name}.connections-invariant", x["connections"] <= b["connections"] + MAX_CONN_GROWTH,
                f"6={b['connections']} {count}={x['connections']} delta={x['connections'] - b['connections']} (allowed +{MAX_CONN_GROWTH})")
            chk(f"P1-5.bench.{count}.{name}.selects-invariant", x["selects"] <= b["selects"] + MAX_SELECT_GROWTH,
                f"6={b['selects']} {count}={x['selects']} delta={x['selects'] - b['selects']} (allowed +{MAX_SELECT_GROWTH})")
            limit_ms = max(b["median_ms"] * MAX_TIME_RATIO, b["median_ms"] + MAX_TIME_EXTRA_MS)
            chk(f"P1-5.bench.{count}.{name}.time-bounded", x["median_ms"] <= limit_ms,
                f"6={b['median_ms']}ms {count}={x['median_ms']}ms limit={round(limit_ms,1)}ms")
            if count == 150:
                chk(f"P1-5.bench.150.{name}.time-abs", x["median_ms"] <= MAX_TIME_150_MS,
                    f"median={x['median_ms']}ms limit={MAX_TIME_150_MS}ms")

    # 每个新增无作答点不新建连接 / 不发 SELECT 的斜率断言（旧实现：conn +2/pt, sel +3/pt）
    if 150 in results:
        for name in ("feedback", "graph", "kp_evidence"):
            dc = results[150][name]["connections"] - base[name]["connections"]
            ds = results[150][name]["selects"] - base[name]["selects"]
            chk(f"P1-5.bench.150.{name}.per-kp-connection-slope", dc / 144.0 <= 0.05,
                f"delta_conn={dc} / 144 = {round(dc / 144.0, 3)} (<=0.05)")
            chk(f"P1-5.bench.150.{name}.per-kp-select-slope", ds / 144.0 <= 0.15,
                f"delta_select={ds} / 144 = {round(ds / 144.0, 3)} (<=0.15)")

    # 响应大小：反馈含全部 150 点 → 明显大于 6 点（不能靠裁数据“提速”）
    if 150 in results:
        chk("P1-5.bench.feedback-size-grows-with-unassessed",
            results[150]["feedback"]["size"] > results[6]["feedback"]["size"] * 2,
            f"6={results[6]['feedback']['size']} 150={results[150]['feedback']['size']}")

    totals = {"PASS": sum(1 for x in checks if x["status"] == "PASS"),
              "FAIL": sum(1 for x in checks if x["status"] != "PASS")}
    report = {
        "schema": "profile-graph-rework-bench/v1",
        "checked_at": datetime.now().isoformat(timespec="seconds"),
        "source_data": str(src), "manifest": str(manifest), "work_dir": str(work),
        "counts": counts,
        "thresholds": {"MAX_CONN_GROWTH": MAX_CONN_GROWTH, "MAX_SELECT_GROWTH": MAX_SELECT_GROWTH,
                       "MAX_TIME_RATIO": MAX_TIME_RATIO, "MAX_TIME_EXTRA_MS": MAX_TIME_EXTRA_MS,
                       "MAX_TIME_150_MS": MAX_TIME_150_MS},
        "results": results,
        "checks": checks,
        "totals": totals,
    }
    (work / "bench-verify-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    # markdown 表
    lines = ["# P1-5 独立复验（6 / 60 / 150）", "",
             f"- checked_at: {report['checked_at']}",
             f"- source_data: {src}", f"- work_dir: {work}", "",
             "| 指标 | 6 | 60 | 150 | 6→150 增量 |", "|---|---:|---:|---:|---:|"]
    for name in ("feedback", "graph", "kp_evidence"):
        for field, label in (("connections", "连接"), ("selects", "SELECT"), ("median_ms", "耗时中位 ms"), ("size", "响应字节")):
            vals = [results[c][name][field] for c in counts]
            lines.append(f"| {name}·{label} | {vals[0]} | {vals[1]} | {vals[2]} | {vals[2] - vals[0]:+} |")
    lines += ["", f"checks: PASS={totals['PASS']} FAIL={totals['FAIL']}", ""]
    (work / "bench-verify-report.md").write_text("\n".join(lines), encoding="utf-8")
    print("\n===== BENCH SUMMARY =====")
    print(json.dumps(totals))
    print("report: " + str(work / "bench-verify-report.json"))
    return 0 if totals["FAIL"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
