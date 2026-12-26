#!/usr/bin/env python3
"""独立复验：服务层反例（verifier / task-12）。

不修改产品代码，不写 reviewer 目录，也不改源 run 数据：
  * 把 E2E_SEED_MANIFEST / E2E_RUN_DIR 对应的隔离数据复制到本脚本新建的临时目录；
  * 在子进程里以 EDU_DATA_DIR=<复制目录> 导入 services，跑独立反例；
  * 默认覆盖：P1-1 after_reveal 两题反例、P1-2a contained/explicit/alias 映射反例、
    P1-3 21 题优先/耗尽/review/invalid_kp、以及（可选）P1-5 bench；
  * 全部 PASS 才 exit 0；结果写 <out>/rework-probes-<ts>/rework-probes-report.json。

用法：
  python scripts/e2e/rework_probes.py --out E:\...\review-probes
  python scripts/e2e/rework_probes.py --source-data <run>/data --with-bench
环境：E2E_SEED_MANIFEST 或 E2E_RUN_DIR（找 data/），可选 E2E_OUT_DIR。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


# ---------------------------------------------------------------------------
# 公共：路径解析 / 复制 / 子进程
# ---------------------------------------------------------------------------
def _ts_tag() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]


def resolve_manifest(args) -> Path | None:
    p = args.manifest or os.environ.get("E2E_SEED_MANIFEST") or ""
    if p:
        return Path(p).expanduser().resolve()
    run_dir = args.run_dir or os.environ.get("E2E_RUN_DIR") or ""
    if run_dir:
        cand = Path(run_dir) / "manifest" / "e2e_seed_manifest.json"
        if cand.exists():
            return cand.resolve()
    return None


def resolve_source_data(args, manifest_path: Path | None) -> Path:
    cands = []
    if args.source_data:
        cands.append(Path(args.source_data))
    if os.environ.get("E2E_SEED_DATA_DIR"):
        cands.append(Path(os.environ["E2E_SEED_DATA_DIR"]))
    if args.run_dir or os.environ.get("E2E_RUN_DIR"):
        cands.append(Path(args.run_dir or os.environ["E2E_RUN_DIR"]) / "data")
    if manifest_path and manifest_path.exists():
        try:
            m = json.loads(manifest_path.read_text(encoding="utf-8"))
            if m.get("data_dir"):
                cands.append(Path(m["data_dir"]))
        except Exception:
            pass
        cands.append(manifest_path.parent.parent / "data")
        cands.append(manifest_path.parent / "data")
    if os.environ.get("EDU_DATA_DIR"):
        cands.append(Path(os.environ["EDU_DATA_DIR"]))
    for c in cands:
        p = Path(c).expanduser().resolve()
        if (p / "learning_loop.db").exists() and (p / "knowledge_graph").exists():
            return p
    raise SystemExit("找不到源隔离数据目录（需含 learning_loop.db + knowledge_graph）。候选: "
                     + "; ".join(str(c) for c in cands))


def clone_data(src: Path, dst: Path) -> None:
    """SQLite 用 backup API 复制（避免 WAL 不一致），其余目录/JSON 直接复制。"""
    if dst.exists():
        raise SystemExit(f"clone_data: dst 已存在（拒绝覆盖）: {dst}")
    dst.mkdir(parents=True)
    skip_dirs = {"logs", "import_tmp", "vector_store", "__pycache__"}
    for entry in src.iterdir():
        name = entry.name
        if name.endswith((".db-shm", ".db-wal", ".db-journal")):
            continue
        if entry.is_dir():
            if name in skip_dirs:
                continue
            shutil.copytree(entry, dst / name)
        elif entry.suffix == ".db":
            a = sqlite3.connect(str(entry))
            b = sqlite3.connect(str(dst / name))
            try:
                a.backup(b)
            finally:
                b.close()
                a.close()
        else:
            if name.endswith((".log", ".pid")):
                continue
            shutil.copy2(entry, dst / name)


def worker_env(data_dir: Path, manifest: Path | None) -> dict:
    env = os.environ.copy()
    env["EDU_DATA_DIR"] = str(data_dir)
    # 无效占位符：避免 dotenv 从 .env 补回真实 key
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


def run_worker(script: Path, scenario: str, data_dir: Path, manifest: Path | None,
               log_path: Path, extra: list[str] | None = None, timeout: int = 600) -> dict:
    cmd = [sys.executable, str(script), "--worker", scenario, "--data-dir", str(data_dir)]
    if manifest:
        cmd += ["--manifest", str(manifest)]
    if extra:
        cmd += extra
    t0 = time.time()
    proc = subprocess.run(cmd, cwd=str(REPO_ROOT), env=worker_env(data_dir, manifest),
                          capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=timeout)
    out = (proc.stdout or "") + ("\n[stderr]\n" + proc.stderr if proc.stderr else "")
    log_path.write_text(out, encoding="utf-8")
    result = None
    for line in (proc.stdout or "").splitlines():
        if line.startswith("__PROBE_RESULT__"):
            try:
                result = json.loads(line[len("__PROBE_RESULT__"):])
            except Exception:
                result = None
    return {"scenario": scenario, "exit": proc.returncode, "result": result,
            "elapsed_sec": round(time.time() - t0, 1), "log": str(log_path)}


# ---------------------------------------------------------------------------
# Worker: checks collector
# ---------------------------------------------------------------------------
class Checks:
    def __init__(self):
        self.items = []

    def chk(self, cid: str, cond, detail: str = ""):
        ok = bool(cond)
        self.items.append({"id": cid, "status": "PASS" if ok else "FAIL",
                           "detail": str(detail)[: 600]})
        print(("PASS " if ok else "FAIL ") + cid + ((" — " + str(detail)[:500]) if detail else ""))
        return ok


def _num(v, default=None):
    try:
        if v is None:
            return default
        return float(v)
    except Exception:
        return default


def _find_point(feedback: dict, kp_name: str):
    for p in (feedback or {}).get("knowledge_points") or []:
        if p.get("knowledge_point") == kp_name:
            return p
    return None


# ---------------------------------------------------------------------------
# Worker scenario: core probes (P1-1 after_reveal + P1-2a mapping)
# ---------------------------------------------------------------------------
def worker_core(data_dir: Path, manifest_path: Path | None) -> dict:
    from config.path_config import get_data_dir
    actual = Path(get_data_dir()).resolve()
    if actual != data_dir.resolve():
        raise SystemExit(f"EDU_DATA_DIR 未指向克隆目录: {actual} != {data_dir}")
    tag = uuid.uuid4().hex[:8]
    from services import learning_data as ld, quiz_service as q, mastery_service as ms
    from services import student_feedback as fb, learning_evidence as ev, graph_bridge as gb

    c = Checks()

    # ================= P1-1 after_reveal 两题反例 =================
    subject = f"probe_rework_evidence_{tag}"
    user = f"probe_rework_student_{tag}"
    kp = "定积分"
    kid = ld.ensure_knowledge_point(subject, kp, source="e2e_seed")
    qs = q.persist_questions(
        subject, kp,
        [dict(type="single_choice", question=f"独立复验 after_reveal 题 {i}",
              options=["正确值", "错误值", "其他", "未知"], answer="正确值")
         for i in (1, 2)],
        kp_id=kid,
    )
    c.chk("P1-1.setup.questions", len(qs) == 2, f"persisted={len(qs)}")
    c.chk("P1-1.setup.kp-id", all(str(x.get("knowledge_point_id") or "") == str(kid) for x in qs),
          f"kid={kid}")

    # 题1 独立答对；题2 独立答错
    r0 = q.submit_attempt(user, qs[0]["id"], qs[0]["options"][0]["id"], f"after-{tag}-0", subject)
    r1 = q.submit_attempt(user, qs[1]["id"], qs[1]["options"][1]["id"], f"after-{tag}-1", subject)
    c.chk("P1-1.setup.first-correct", r0.get("attempt_kind") == "independent" and bool(r0.get("is_correct")) is True,
          f"kind={r0.get('attempt_kind')} correct={r0.get('is_correct')}")
    c.chk("P1-1.setup.second-wrong", r1.get("attempt_kind") == "independent" and not bool(r1.get("is_correct")),
          f"kind={r1.get('attempt_kind')} correct={r1.get('is_correct')}")

    lv_before = ms.compute_latest_evidence_mastery(user, subject, kp, kid)
    fb_before = fb.get_student_feedback_summary(user, subject)
    pt_before = _find_point(fb_before, kp) or {}
    c.chk("P1-1.before.mastery-half",
          abs(_num(lv_before.get("latest_mastery_level"), -1) - 0.5) < 1e-6,
          f"level={lv_before.get('latest_mastery_level')}")
    c.chk("P1-1.before.evidence2",
          lv_before.get("latest_evidence_count") == 2 and lv_before.get("latest_independent_correct") == 1
          and lv_before.get("latest_independent_wrong") == 1,
          f"count={lv_before.get('latest_evidence_count')} c={lv_before.get('latest_independent_correct')} w={lv_before.get('latest_independent_wrong')}")
    c.chk("P1-1.before.feedback-consistent",
          abs(_num(pt_before.get("mastery_level"), -1) - 0.5) < 1e-6
          and pt_before.get("evidence_count") == 2 and pt_before.get("wrong_count") == 1,
          f"point={{mastery={pt_before.get('mastery_level')}, ev={pt_before.get('evidence_count')}, wrong={pt_before.get('wrong_count')}}}")

    # 显式查看题2答案后重答正确 → after_reveal 只进历史，不冲掉旧错证据
    rev = q.reveal_answer(qs[1]["id"], user)
    c.chk("P1-1.reveal.api", bool(rev) or rev == {}, f"reveal_return={type(rev).__name__}")
    r2 = q.submit_attempt(user, qs[1]["id"], qs[1]["options"][0]["id"], f"after-{tag}-2", subject)
    c.chk("P1-1.reveal.attempt-kind", r2.get("attempt_kind") == "after_reveal",
          f"attempt_kind={r2.get('attempt_kind')}")
    c.chk("P1-1.reveal.is-correct", bool(r2.get("is_correct")) is True,
          f"is_correct={r2.get('is_correct')}")

    lv_after = ms.compute_latest_evidence_mastery(user, subject, kp, kid)
    fb_after = fb.get_student_feedback_summary(user, subject)
    pt_after = _find_point(fb_after, kp) or {}
    c.chk("P1-1.after.mastery-half", abs(_num(lv_after.get("latest_mastery_level"), -1) - 0.5) < 1e-6,
          f"level={lv_after.get('latest_mastery_level')} (expect 0.5)")
    c.chk("P1-1.after.evidence2", lv_after.get("latest_evidence_count") == 2,
          f"latest_evidence_count={lv_after.get('latest_evidence_count')} (expect 2)")
    c.chk("P1-1.after.independent-wrong1", lv_after.get("latest_independent_wrong") == 1,
          f"latest_independent_wrong={lv_after.get('latest_independent_wrong')} (expect 1)")
    c.chk("P1-1.after.independent-correct1", lv_after.get("latest_independent_correct") == 1,
          f"latest_independent_correct={lv_after.get('latest_independent_correct')} (expect 1)")
    c.chk("P1-1.after.history3", lv_after.get("history_attempt_count") == 3 and lv_after.get("history_wrong_count") == 1,
          f"history_attempt_count={lv_after.get('history_attempt_count')} history_wrong_count={lv_after.get('history_wrong_count')}")
    c.chk("P1-1.after.last-evidence-at-unchanged",
          lv_after.get("latest_last_evidence_at") == lv_before.get("latest_last_evidence_at"),
          f"before={lv_before.get('latest_last_evidence_at')} after={lv_after.get('latest_last_evidence_at')}")
    c.chk("P1-1.after.feedback-consistent",
          abs(_num(pt_after.get("mastery_level"), -1) - 0.5) < 1e-6
          and pt_after.get("evidence_count") == 2 and pt_after.get("wrong_count") == 1,
          f"point={{mastery={pt_after.get('mastery_level')}, ev={pt_after.get('evidence_count')}, wrong={pt_after.get('wrong_count')}}}")

    # 证据详情必须与档案/掌握度一致
    try:
        evp = ev.get_student_knowledge_point_evidence(user, subject, kid)
        ls = evp.get("learning_state") or {}
        c.chk("P1-1.evidence.count2-wrong1",
              ls.get("evidence_count") == 2 and ls.get("wrong_count") == 1
              and ls.get("correct_count") == 1 and abs(_num(ls.get("mastery_level"), -1) - 0.5) < 1e-6,
              f"state={{ev={ls.get('evidence_count')}, wrong={ls.get('wrong_count')}, correct={ls.get('correct_count')}, mastery={ls.get('mastery_level')}}}")
        c.chk("P1-1.evidence.attempts-total3", evp.get("attempts_total") == 3,
              f"attempts_total={evp.get('attempts_total')}")
        atts = evp.get("attempts") or []
        counted = [a for a in atts if a.get("counted_in_mastery")]
        after = [a for a in atts if a.get("attempt_kind") == "after_reveal"]
        c.chk("P1-1.evidence.after-reveal-not-counted",
              len(counted) == 2 and len(after) == 1 and after[0].get("counted_in_mastery") is False,
              f"counted={len(counted)} after_reveal={len(after)} after.counted={after[0].get('counted_in_mastery') if after else None}")
    except Exception as e:  # noqa: BLE001
        c.chk("P1-1.evidence.load", False, f"{type(e).__name__}: {e}")

    # ================= P1-2a contained 仅弱候选 =================
    msub = f"probe_rework_mapping_{tag}"
    kd = ld.ensure_knowledge_point(msub, "定积分", source="e2e_seed")
    res = gb.resolve_knowledge_point_mapping(
        msub, kd,
        graph={"nodes": [{"id": "g_indef", "label": "不定积分"}]},
        learning_map={"nodes": [{"node_id": "m_indef", "label": "不定积分"}]},
    )
    c.chk("P1-2a.contained.integral-no-auto-graph", res.get("graph_node_id") is None,
          f"graph_node_id={res.get('graph_node_id')}")
    c.chk("P1-2a.contained.integral-no-auto-map", res.get("map_node_id") is None,
          f"map_node_id={res.get('map_node_id')}")
    gc = res.get("graph_match_candidates") or []
    mc = res.get("map_match_candidates") or []
    c.chk("P1-2a.contained.integral-keeps-candidate",
          len(gc) == 1 and gc[0].get("graph_node_id") == "g_indef" and gc[0].get("match_status") == "contained"
          and len(mc) == 1 and mc[0].get("map_node_id") == "m_indef",
          f"graph_candidates={gc} map_candidates={mc}")
    c.chk("P1-2a.contained.integral-needs-confirmation",
          res.get("needs_confirmation") is True and res.get("map_needs_confirmation") is True,
          f"needs_confirmation={res.get('needs_confirmation')} map_needs_confirmation={res.get('map_needs_confirmation')}")
    c.chk("P1-2a.contained.integral-weak-status",
          res.get("match_status") == "contained" and res.get("map_match_status") == "contained",
          f"match_status={res.get('match_status')} map_match_status={res.get('map_match_status')}")

    kd2 = ld.ensure_knowledge_point(msub, "导数", source="e2e_seed")
    res2 = gb.resolve_knowledge_point_mapping(
        msub, kd2,
        graph={"nodes": [{"id": "g_partial", "label": "偏导数"}]},
        learning_map={"nodes": [{"node_id": "m_partial", "label": "偏导数"}]},
    )
    c.chk("P1-2a.contained.derivative-no-auto", res2.get("graph_node_id") is None and res2.get("map_node_id") is None,
          f"graph={res2.get('graph_node_id')} map={res2.get('map_node_id')}")
    c.chk("P1-2a.contained.derivative-keeps-candidate",
          (res2.get("graph_match_candidates") or [{}])[0].get("graph_node_id") == "g_partial"
          and (res2.get("map_match_candidates") or [{}])[0].get("map_node_id") == "m_partial"
          and res2.get("needs_confirmation") is True,
          f"gc={res2.get('graph_match_candidates')}")

    # 显式关联：knowledge_point_ids → explicit，必须仍自动绑定
    kex = ld.ensure_knowledge_point(msub, "显式关联概念", source="e2e_seed")
    rex = gb.resolve_knowledge_point_mapping(
        msub, kex,
        graph={"nodes": [{"id": "g_explicit", "label": "另一个图标签", "knowledge_point_ids": [kex]}]},
        learning_map={"nodes": [{"node_id": "m_explicit", "label": "显式关联概念"}]},
    )
    c.chk("P1-2a.explicit.auto-graph",
          rex.get("graph_node_id") == "g_explicit" and rex.get("match_status") == "explicit"
          and rex.get("needs_confirmation") is False,
          f"graph={rex.get('graph_node_id')} status={rex.get('match_status')} needs={rex.get('needs_confirmation')}")
    c.chk("P1-2a.explicit.map-exact",
          rex.get("map_node_id") == "m_explicit" and rex.get("map_match_status") == "exact",
          f"map={rex.get('map_node_id')} status={rex.get('map_match_status')}")
    # 单值 knowledge_point_id 显式也保留
    kex2 = ld.ensure_knowledge_point(msub, "单值显式概念", source="e2e_seed")
    rex2 = gb.resolve_knowledge_point_mapping(
        msub, kex2,
        graph={"nodes": [{"id": "g_explicit2", "label": "单值图标签", "knowledge_point_id": kex2}]},
        learning_map={"nodes": [{"node_id": "m_ex2", "label": "单值显式概念"}]},
    )
    c.chk("P1-2a.explicit.single-id-auto",
          rex2.get("graph_node_id") == "g_explicit2" and rex2.get("match_status") == "explicit",
          f"graph={rex2.get('graph_node_id')} status={rex2.get('match_status')}")

    # 别名：结点别名命中 → alias 仍自动绑定
    kal = ld.ensure_knowledge_point(msub, "别名靶概念", source="e2e_seed")
    ral = gb.resolve_knowledge_point_mapping(
        msub, kal,
        graph={"nodes": [{"id": "g_alias", "label": "别名图节点全称", "knowledge_point_aliases": ["别名靶概念"]}]},
        learning_map={"nodes": [{"node_id": "m_alias", "label": "别名路线全称", "aliases": ["别名靶概念"]}]},
    )
    c.chk("P1-2a.alias.auto-graph",
          ral.get("graph_node_id") == "g_alias" and ral.get("match_status") == "alias"
          and ral.get("needs_confirmation") is False,
          f"graph={ral.get('graph_node_id')} status={ral.get('match_status')}")
    c.chk("P1-2a.alias.auto-map",
          ral.get("map_node_id") == "m_alias" and ral.get("map_match_status") == "alias",
          f"map={ral.get('map_node_id')} status={ral.get('map_match_status')}")

    # 多点一节点：两个 KP 显式指向同一图节点，均保留绑定
    km1 = ld.ensure_knowledge_point(msub, "多点甲", source="e2e_seed")
    km2 = ld.ensure_knowledge_point(msub, "多点乙", source="e2e_seed")
    multi_graph = {"nodes": [{"id": "g_multi", "label": "多点图节点", "knowledge_point_ids": [km1, km2]}]}
    r1m = gb.resolve_knowledge_point_mapping(msub, km1, graph=multi_graph, learning_map={"nodes": []})
    r2m = gb.resolve_knowledge_point_mapping(msub, km2, graph=multi_graph, learning_map={"nodes": []})
    c.chk("P1-2a.multi-kp-one-node",
          r1m.get("graph_node_id") == "g_multi" and r2m.get("graph_node_id") == "g_multi"
          and r1m.get("match_status") == "explicit" and r2m.get("match_status") == "explicit",
          f"r1={r1m.get('graph_node_id')}/{r1m.get('match_status')} r2={r2m.get('graph_node_id')}/{r2m.get('match_status')}")

    # 歧义：两个同名节点 → ambiguous，不静默选第一个
    kamb = ld.ensure_knowledge_point(msub, "歧义概念", source="e2e_seed")
    ramb = gb.resolve_knowledge_point_mapping(
        msub, kamb,
        graph={"nodes": [{"id": "g_a1", "label": "歧义概念"}, {"id": "g_a2", "label": "歧义概念"}]},
        learning_map={"nodes": [{"node_id": "m_a1", "label": "歧义概念"}, {"node_id": "m_a2", "label": "歧义概念"}]},
    )
    c.chk("P1-2a.ambiguous.no-silent-pick",
          ramb.get("graph_node_id") is None and ramb.get("map_node_id") is None
          and ramb.get("match_status") == "ambiguous" and len(ramb.get("graph_match_candidates") or []) == 2,
          f"graph={ramb.get('graph_node_id')} status={ramb.get('match_status')} cands={len(ramb.get('graph_match_candidates') or [])}")

    # exact / normalized 仍保留
    kexact = ld.ensure_knowledge_point(msub, "精确概念", source="e2e_seed")
    re = gb.resolve_knowledge_point_mapping(
        msub, kexact,
        graph={"nodes": [{"id": "g_exact", "label": "精确概念"}]},
        learning_map={"nodes": [{"node_id": "m_exact", "label": "精确概念"}]},
    )
    c.chk("P1-2a.exact.auto-bind",
          re.get("graph_node_id") == "g_exact" and re.get("match_status") == "exact"
          and re.get("map_node_id") == "m_exact",
          f"graph={re.get('graph_node_id')} status={re.get('match_status')} map={re.get('map_node_id')}")

    return {"checks": c.items, "tag": tag}


# ---------------------------------------------------------------------------
# Worker scenario: P1-3 21-question practice selection
# ---------------------------------------------------------------------------
def worker_practice(data_dir: Path, manifest_path: Path | None) -> dict:
    from config.path_config import get_data_dir
    actual = Path(get_data_dir()).resolve()
    if actual != data_dir.resolve():
        raise SystemExit(f"EDU_DATA_DIR 未指向克隆目录: {actual} != {data_dir}")
    tag = uuid.uuid4().hex[:8]
    from services import learning_data as ld, quiz_service as q
    c = Checks()
    subject = f"probe_rework_practice_{tag}"
    user = f"probe_rework_practice_student_{tag}"
    kp = "优先题"
    kid = ld.ensure_knowledge_point(subject, kp, source="e2e_seed")
    qs = q.persist_questions(
        subject, kp,
        [dict(type="single_choice", question=f"独立复验 21 题优先 #{i}",
              options=["正确值", "错误值", "其他", "未知"], answer="正确值") for i in range(21)],
        kp_id=kid,
    )
    c.chk("P1-3.setup.21-questions", len(qs) == 21, f"persisted={len(qs)}")

    # 以 DB 排序为准：最近 20 题（created_at DESC,rowid DESC）都做掉，只剩更旧的第 21 题
    conn = ld._get_db()
    try:
        rows = conn.execute(
            "SELECT id FROM quiz_questions WHERE subject_id=? AND knowledge_point_name=? "
            "AND (deleted_at IS NULL OR deleted_at='') ORDER BY created_at DESC, rowid DESC LIMIT 20",
            (subject, kp),
        ).fetchall()
    finally:
        conn.close()
    recent_ids = [r["id"] for r in rows]
    all_ids = [str(x["id"]) for x in qs]
    remaining = [i for i in all_ids if i not in set(recent_ids)]
    c.chk("P1-3.setup.remaining-is-1", len(remaining) == 1 and len(recent_ids) == 20,
          f"recent={len(recent_ids)} remaining={remaining}")
    by_id = {str(x["id"]): x for x in qs}
    for qi in recent_ids:
        x = by_id[qi]
        q.submit_attempt(user, qi, x["options"][1]["id"], f"practice-{tag}-{qi}", subject)
    c.chk("P1-3.setup.20-attempts", True, "submitted latest-20 attempts")

    res = q.list_practice_questions(subject, user, kp_id=kid, view="answerable", limit=20)
    c.chk("P1-3.21.state-ready", res.get("state") == "ready" and res.get("mode") == "answerable",
          f"state={res.get('state')} mode={res.get('mode')}")
    c.chk("P1-3.21.counts", res.get("counts") == {"total": 21, "answerable": 1, "history": 20},
          f"counts={res.get('counts')}")
    aq = res.get("questions") or []
    c.chk("P1-3.21.returns-21st-oldest", len(aq) == 1 and str(aq[0].get("id")) == (remaining[0] if remaining else None),
          f"questions={[str(x.get('id')) for x in aq]} expect={remaining}")
    c.chk("P1-3.21.history-20", len(res.get("history_questions") or []) == 20,
          f"history={len(res.get('history_questions') or [])}")
    hq = (res.get("history_questions") or [])
    c.chk("P1-3.21.history-summary-present",
          bool(hq) and all(x.get("attempt") is not None and x.get("latest_attempt") is not None for x in hq),
          f"history with attempt={sum(1 for x in hq if x.get('attempt') is not None)}/{len(hq)}")
    c.chk("P1-3.21.answerable-no-attempt",
          bool(aq) and aq[0].get("attempt") is None and aq[0].get("latest_attempt") is None and aq[0].get("attempt_count") == 0,
          f"attempt={aq[0].get('attempt') if aq else 'none'} count={aq[0].get('attempt_count') if aq else 'none'}")

    # review 视图：同一批已做题，attempt 置空（允许提交），latest_attempt 保留，history_questions 带摘要
    rv = q.list_practice_questions(subject, user, kp_id=kid, view="review", limit=20)
    # 契约：state 枚举为 ready|exhausted|empty|invalid_kp|ambiguous_kp；review 是 mode。
    c.chk("P1-3.review.mode-review", rv.get("state") == "ready" and rv.get("mode") == "review",
          f"state={rv.get('state')} mode={rv.get('mode')}")
    rvq = rv.get("questions") or []
    c.chk("P1-3.review.unlocked", len(rvq) == 20 and all(x.get("attempt") is None for x in rvq),
          f"questions={len(rvq)} attemptNone={sum(1 for x in rvq if x.get('attempt') is None)}")
    c.chk("P1-3.review.latest-summary-kept", bool(rvq) and all(x.get("latest_attempt") is not None for x in rvq),
          f"latest={sum(1 for x in rvq if x.get('latest_attempt') is not None)}/{len(rvq)}")

    # 再把第 21 题做掉 → exhausted；total 仍 21（没有伪造新题/删题）
    q.submit_attempt(user, remaining[0], by_id[remaining[0]]["options"][0]["id"], f"practice-{tag}-last", subject)
    ex = q.list_practice_questions(subject, user, kp_id=kid, view="answerable", limit=20)
    c.chk("P1-3.exhausted.state", ex.get("state") == "exhausted", f"state={ex.get('state')}")
    c.chk("P1-3.exhausted.counts", ex.get("counts") == {"total": 21, "answerable": 0, "history": 21},
          f"counts={ex.get('counts')}")
    c.chk("P1-3.exhausted.no-questions", len(ex.get("questions") or []) == 0 and len(ex.get("history_questions") or []) == 20,
          f"q={len(ex.get('questions') or [])} h={len(ex.get('history_questions') or [])} (limit=20)")

    # invalid_kp：kp_id 无效即使附了正确名称也不得按名称回退
    inv = q.list_practice_questions(subject, user, kp_id="kp_does_not_exist_rework", knowledge_point=kp, view="answerable")
    c.chk("P1-3.invalid-kp.no-name-fallback",
          inv.get("state") == "invalid_kp" and not (inv.get("questions") or []) and inv.get("kp") is None,
          f"state={inv.get('state')} kp={inv.get('kp')} q={len(inv.get('questions') or [])}")

    # 学科不符：kp 属于别学科 → invalid_kp
    other_sub = f"probe_rework_practice_other_{tag}"
    other_kid = ld.ensure_knowledge_point(other_sub, "别科概念", source="e2e_seed")
    inv2 = q.list_practice_questions(subject, user, kp_id=other_kid, view="answerable")
    c.chk("P1-3.invalid-kp.cross-subject", inv2.get("state") == "invalid_kp", f"state={inv2.get('state')}")

    # 名称无唯一匹配（旧链接）→ ambiguous_kp，绝不按错名取题 / 不 stream
    amb = q.list_practice_questions(subject, user, knowledge_point="完全不存在的概念", view="answerable")
    c.chk("P1-3.ambiguous-kp", amb.get("state") == "ambiguous_kp" and not (amb.get("questions") or []),
          f"state={amb.get('state')} q={len(amb.get('questions') or [])}")

    # 空题池 → empty（KP 存在但没有题）
    empt_kid = ld.ensure_knowledge_point(subject, "空题池概念", source="e2e_seed")
    empt = q.list_practice_questions(subject, user, kp_id=empt_kid, view="answerable")
    c.chk("P1-3.empty.state", empt.get("state") == "empty" and empt.get("counts", {}).get("total") == 0,
          f"state={empt.get('state')} counts={empt.get('counts')}")

    return {"checks": c.items, "tag": tag}


# ---------------------------------------------------------------------------
# Parent
# ---------------------------------------------------------------------------
def parent_probes(args) -> int:
    manifest_path = resolve_manifest(args)
    src = resolve_source_data(args, manifest_path)
    out_base = Path(args.out or os.environ.get("E2E_OUT_DIR") or (src.parent / "review-evidence"))
    out_base = out_base.expanduser().resolve()
    work = out_base / ("rework-probes-" + _ts_tag())
    work.mkdir(parents=True, exist_ok=False)
    print(f"[probes] source_data={src}")
    print(f"[probes] manifest={manifest_path}")
    print(f"[probes] work={work}")

    all_checks: list[dict] = []
    worker_results = []
    for scenario in ("core", "practice"):
        d = work / f"data-{scenario}"
        clone_data(src, d)
        wr = run_worker(Path(__file__).resolve(), scenario, d, manifest_path, work / f"worker-{scenario}.log")
        worker_results.append(wr)
        if wr["result"] and wr["result"].get("checks"):
            all_checks.extend(wr["result"]["checks"])
        else:
            all_checks.append({"id": f"{scenario}.worker", "status": "FAIL",
                               "detail": f"worker exit={wr['exit']} no result; see {wr['log']}"})

    bench_report = None
    if not args.no_bench:
        bench = REPO_ROOT / "scripts" / "e2e" / "bench_profile_graph_verify.py"
        if bench.exists():
            cmd = [sys.executable, str(bench), "--source-data", str(src), "--out", str(work), "--manifest", str(manifest_path or "")]
            cmd = [x for x in cmd if x]
            pr = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True,
                                encoding="utf-8", errors="replace", timeout=1800)
            (work / "bench-console.log").write_text((pr.stdout or "") + "\n[stderr]\n" + (pr.stderr or ""), encoding="utf-8")
            brp = work / "bench-verify-report.json"
            if brp.exists():
                try:
                    bench_report = json.loads(brp.read_text(encoding="utf-8"))
                except Exception:
                    bench_report = None
            print((pr.stdout or "")[-2000:])
            if bench_report and bench_report.get("checks"):
                all_checks.extend(bench_report["checks"])
            else:
                all_checks.append({"id": "P1-5.bench.worker", "status": "FAIL",
                                   "detail": f"bench exit={pr.returncode}; see {work / 'bench-console.log'}"})
        else:
            print("[probes] bench_profile_graph_verify.py 不存在，跳过 P1-5")

    totals = {"PASS": 0, "FAIL": 0}
    for ch in all_checks:
        totals[ch["status"]] = totals.get(ch["status"], 0) + 1
    report = {
        "schema": "profile-graph-rework-probes/v1",
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "source_data": str(src),
        "manifest": str(manifest_path) if manifest_path else None,
        "work_dir": str(work),
        "totals": totals,
        "checks": all_checks,
        "workers": worker_results,
        "bench": bench_report,
    }
    (work / "rework-probes-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n===== PROBES SUMMARY =====")
    print(json.dumps(totals))
    print("report: " + str(work / "rework-probes-report.json"))
    return 0 if totals.get("FAIL", 0) == 0 else 1


def main() -> int:
    ap = argparse.ArgumentParser(description="Independent service-layer probes for phase-1 rework")
    ap.add_argument("--worker", default=None, help=argparse.SUPPRESS)
    ap.add_argument("--data-dir", default=None, help=argparse.SUPPRESS)
    ap.add_argument("--source-data", default=None)
    ap.add_argument("--manifest", default=None)
    ap.add_argument("--run-dir", default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--no-bench", action="store_true")
    args = ap.parse_args()

    if args.worker:
        data_dir = Path(args.data_dir).expanduser().resolve()
        os.environ["EDU_DATA_DIR"] = str(data_dir)
        manifest = Path(args.manifest).expanduser().resolve() if args.manifest else None
        if args.worker == "core":
            result = worker_core(data_dir, manifest)
        elif args.worker == "practice":
            result = worker_practice(data_dir, manifest)
        else:
            raise SystemExit(f"unknown worker: {args.worker}")
        print("__PROBE_RESULT__" + json.dumps(result, ensure_ascii=False))
        npass = sum(1 for c in result["checks"] if c["status"] == "PASS")
        nfail = sum(1 for c in result["checks"] if c["status"] != "PASS")
        print(f"[worker:{args.worker}] PASS={npass} FAIL={nfail}")
        return 0 if nfail == 0 else 1

    return parent_probes(args)


if __name__ == "__main__":
    raise SystemExit(main())
