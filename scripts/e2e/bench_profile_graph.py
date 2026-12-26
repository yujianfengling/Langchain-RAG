"""P1-5 批量化复测脚本：6 → 60 → 150 个知识点下的档案/图谱/单点证据。

用法（必须显式设置仓库外的独立 EDU_DATA_DIR，脚本绝不使用正式 data/）：
    $env:EDU_DATA_DIR='E:\WORKBUDDY\Game\git_text_pytest_bench_p15'
    .\venv\Scripts\python.exe scripts\e2e\bench_profile_graph.py

每个规模先预热一次，再取 3 次中位数；用 sqlite3.connect 与 set_trace_callback
统计一次调用内的连接数 / SELECT 条数；同时打印响应 JSON 字节数与关键口径校验：
feedback 总知识点数 == 6/60/150（保留全部未评估点），单点证据内容稳定。
"""

from __future__ import annotations

import json
import sqlite3
import statistics
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _require_isolated_data_dir() -> str:
    raw = (__import__("os").environ.get("EDU_DATA_DIR") or "").strip()
    if not raw:
        raise SystemExit("请先设置仓库外独立 EDU_DATA_DIR（不能使用默认测试目录/正式 data/）")
    resolved = Path(raw).expanduser().resolve()
    production = (ROOT / "data").resolve()
    default_tests = (ROOT.parent / "git_text_test_data").resolve()
    if resolved == production:
        raise SystemExit("拒绝运行：EDU_DATA_DIR 指向正式 data/")
    if resolved == default_tests:
        raise SystemExit("拒绝运行：请用仓库外独立目录，不要使用共享默认 git_text_test_data")
    return str(resolved)


def _init_schemas() -> None:
    from services import (
        auth_service, conversation_service, learning_data, learning_service,
        teaching_data, user_profiler,
    )
    learning_data._init_db()
    learning_service._init_db()
    conversation_service._init_db()
    auth_service._init_db()
    user_profiler._init_db()
    teaching_data._init_db()


def _setup_scenario():
    from config.path_config import get_data_dir
    from rag.vector_store import _safe_dir_name
    from services import (
        auth_service, graph_bridge, learning_data, quiz_service, teaching_service,
    )

    sfx = uuid.uuid4().hex[:8]
    teacher = auth_service.register_user(f"bench_t_{sfx}", "Pass12345!", "Bench Teacher")["id"]
    auth_service.grant_role(teacher, auth_service.ROLE_TEACHER, reason="p15_bench")
    student = auth_service.register_user(f"bench_s_{sfx}", "Pass12345!", "Bench Student")["id"]
    course = teaching_service.create_course(
        teacher, f"P1-5 Bench {sfx}", subject_name=f"P1-5 Bench Subject {sfx}")
    klass = teaching_service.create_class(teacher, course["id"], "Bench Class")
    teaching_service.join_class_by_code(student, klass["join_code"])
    subject = course["subject_id"]

    assessed_kps = ["整式化简", "去括号", "合并同类项"]
    initial_empty_kps = ["整式加减", "幂的运算", "因式分解"]
    initial_kps = assessed_kps + initial_empty_kps
    for name in initial_kps:
        learning_data.ensure_knowledge_point(subject, name, source="bench")

    # 固定 6 节点图：整式化简 前置 去括号；其余 4 个初始 KP 也各有同名节点。
    nodes = [{"id": f"g_{i}", "label": name, "type": "概念"}
             for i, name in enumerate(initial_kps)]
    edges = [{"source": "g_0", "target": "g_1", "relation": "前置条件"}]
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps({"subject_id": subject, "nodes": nodes, "edges": edges},
                   ensure_ascii=False), encoding="utf-8")
    graph_bridge.load_subject_graph(subject)

    # 三个已评估 KP：整式化简 错、去括号 错、合并同类项 对（构成真实证据/先修诊断）。
    kp_ids = {}
    answers = {"整式化简": "B", "去括号": "B", "合并同类项": "A"}
    for i, name in enumerate(assessed_kps):
        tag = f"{sfx}_{i}"
        q = quiz_service.persist_questions(subject, name, [{
            "type": "single_choice",
            "question": f"[{tag}] {name}: choose the correct option.",
            "options": ["A. correct", "B. incorrect"],
            "answer": "A",
            "explanation": f"bench answer {tag}",
        }], source="quiz")[0]
        kp_ids[name] = q["knowledge_point_id"]
        quiz_service.submit_attempt(
            student, q["id"], answers[name], f"bench-{tag}-{uuid.uuid4().hex}", subject)
    return {
        "subject": subject, "student": student, "teacher": teacher,
        "class_id": klass["id"], "target_kp": "整式化简",
        "target_kp_id": kp_ids["整式化简"], "initial_count": len(initial_kps),
    }


def main() -> None:
    data_dir = _require_isolated_data_dir()
    _init_schemas()
    from services import learning_data, learning_evidence, graph_bridge, student_feedback

    scenario = _setup_scenario()
    subject = scenario["subject"]
    student = scenario["student"]
    target = scenario["target_kp"]
    target_id = scenario["target_kp_id"]
    print(f"DATA_DIR={data_dir}", flush=True)
    print(f"SUBJECT={subject} STUDENT={student} TARGET={target} ({target_id})", flush=True)

    orig_connect = sqlite3.connect
    stats = [0, 0]

    def _record(statement: str) -> None:
        if statement.lstrip().upper().startswith("SELECT"):
            stats[1] += 1

    def _counter(*args, **kwargs):
        conn = orig_connect(*args, **kwargs)
        stats[0] += 1
        conn.set_trace_callback(_record)
        return conn

    def bench(name: str, call, n: int = 3) -> dict:
        call()  # warm
        data = []
        sample = None
        conn_n = sel_n = 0
        for _ in range(n):
            stats[:] = [0, 0]
            t0 = time.perf_counter()
            sample = call()
            elapsed = round((time.perf_counter() - t0) * 1000, 1)
            data.append(elapsed)
            conn_n, sel_n = stats[0], stats[1]
        size = len(json.dumps(sample, ensure_ascii=False, default=str).encode("utf-8"))
        out = {"name": name, "median_ms": statistics.median(data),
               "times_ms": data, "connections": conn_n, "selects": sel_n,
               "response_bytes": size}
        print("BENCH " + json.dumps(out, ensure_ascii=False), flush=True)
        return out

    sqlite3.connect = _counter
    results = []
    try:
        for count in (6, 60, 150):
            existing = len(learning_data.list_knowledge_points(subject) or [])
            for k in range(existing, count):
                learning_data.ensure_knowledge_point(subject, f"测试概念{k:03d}", source="bench")
            assert len(learning_data.list_knowledge_points(subject) or []) == count

            fb = bench(f"feedback@{count}",
                       lambda: student_feedback.get_student_feedback_summary(student, subject))
            gc = bench(f"graph@{count}",
                       lambda: graph_bridge.build_student_graph_overlay(student, subject))
            ev = bench(f"kp_evidence@{count}",
                       lambda: learning_evidence.get_student_knowledge_point_evidence(
                           student, subject, target_id))

            # 口径校验：保留全部知识点；单点证据指到目标 KP 且有真实状态
            fb_now = student_feedback.get_student_feedback_summary(student, subject)
            assert fb_now["display_summary"]["total_points"] == count, (
                count, fb_now["display_summary"])
            assert fb_now["display_summary"]["unassessed_points"] == count - 3, (
                count, fb_now["display_summary"])
            ev_now = learning_evidence.get_student_knowledge_point_evidence(
                student, subject, target_id)
            assert ev_now["knowledge_point"]["id"] == target_id
            assert ev_now["learning_state"]["evidence_count"] == 1
            assert ev_now["learning_state"]["wrong_count"] == 1
            assert ev_now["attempts_total"] == 1
            assert ev_now["prerequisite_diagnosis"] is not None, "目标点应有先修诊断"
            results.append({"count": count, "feedback": fb, "graph": gc,
                            "kp_evidence": ev})
    finally:
        sqlite3.connect = orig_connect

    print("SUMMARY " + json.dumps(results, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
