"""
学习计划基础系统（V2.5 Task D）

LearningPlan + LearningTask 持久化（SQLite），为 V2.6 主动学习 Agent 提供数据基础。

设计：
- SQLite 标准库（sqlite3），轻量、无额外依赖
- LearningPlan: id, subject_id, title, goal, start_date, end_date, status, created_at, updated_at
- LearningTask: id, plan_id, knowledge_point, task_type(READ/REVIEW/QUIZ/PRACTICE),
  title, description, priority, estimated_minutes, status(TODO/IN_PROGRESS/COMPLETED),
  completed_at, actual_minutes, created_at
- AI 生成计划：用户目标 → RAG 知识点 → LLM 结构化生成 → 保存

V2.6 预留：status/completed_at/estimated_minutes/actual_minutes 已具备，供 Execute/Reflect/Replan 使用。
"""

from config.path_config import get_data_dir
import json
import os
import re
import sqlite3
import uuid
from datetime import datetime, date
from typing import List, Dict, Any, Optional

from utils.logger import logger
from services.ai_service import call_llm, AIServiceError, retrieve_and_build_context
from services.kb_guard import require_kb_ready, KBError


class LearningServiceError(Exception):
    """学习计划服务异常（携带 error_type）"""

    def __init__(self, message: str, error_type: str = "unknown"):
        self.error_type = error_type
        self.message = message
        super().__init__(message)

# 数据库文件位置（统一数据根目录，支持 EDU_DATA_DIR 覆盖）
_DATA_DIR = str(get_data_dir())
DB_PATH = os.path.join(_DATA_DIR, "learning.db")

# 枚举
TASK_TYPES = ("READ", "REVIEW", "QUIZ", "PRACTICE")
TASK_STATUSES = ("TODO", "IN_PROGRESS", "COMPLETED")
PLAN_STATUSES = ("ACTIVE", "COMPLETED", "ARCHIVED")

# 计划生成 Prompt（严格 JSON）
PLAN_PROMPT = """你是一名学习规划助手。请基于用户的学习目标、知识库知识点及学情与图谱诊断，生成一份分天可执行的学习计划。

## 用户目标
{goal}
{profile_section}
## 知识库相关知识点（供参考，可补充但不超过目标范围）
{context}

## 输出要求（严格 JSON，不要输出任何其他内容）
{{
  "title": "计划标题",
  "goal": "目标复述",
  "days": [
    {{
      "day": 1,
      "tasks": [
        {{
          "knowledge_point": "知识点",
          "task_type": "READ | REVIEW | QUIZ | PRACTICE",
          "title": "任务标题",
          "description": "具体任务行动建议（说明看什么、练什么或重点防哪类错因）",
          "estimated_minutes": 30
        }}
      ]
    }}
  ]
}}

## 规则
1. 任务总数控制在 5-12 个之间，分布在 1-5 天内。
2. 每天 1-3 个任务，task_type 覆盖 READ/REVIEW/QUIZ/PRACTICE 中至少两种。
3. 若提供了【个人学情与知识图谱拓扑指引】：第 1 天优先安排「薄弱前置补齐（READ/PRACTICE）」与「遗忘预警复测（REVIEW/QUIZ）」，再安排核心薄弱知识点攻坚，已稳固知识点只做简要综合抽检或不重复铺垫基础；任务 description 结合学生真实高频错因给出可操作要求。
4. estimated_minutes 为合理的分钟数估计，用词自然，不出现“知识库/画像/系统”等内部术语。
"""




# 基础表结构（与 _init_db 共用一份，避免两处漂移）
_BASE_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS learning_plans (
    id TEXT PRIMARY KEY,
    subject_id TEXT NOT NULL,
    title TEXT NOT NULL,
    goal TEXT,
    start_date TEXT,
    end_date TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS learning_tasks (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL,
    knowledge_point TEXT,
    task_type TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    priority INTEGER DEFAULT 3,
    estimated_minutes INTEGER DEFAULT 30,
    status TEXT NOT NULL DEFAULT 'TODO',
    completed_at TEXT,
    actual_minutes INTEGER,
    archived_at TEXT,
    archive_reason TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (plan_id) REFERENCES learning_plans(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tasks_plan ON learning_tasks(plan_id);
-- 任务改期留痕（与 learning_tasks 同库；不在 learning_loop.db 中创建）
CREATE TABLE IF NOT EXISTS task_adjustments (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    user_id TEXT,
    old_date TEXT,
    new_date TEXT,
    reason TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_adjust_task ON task_adjustments(task_id, created_at);
"""


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _ensure_archive_columns(conn: sqlite3.Connection, *, commit: bool = True) -> List[str]:
    """为 learning_tasks 幂等补齐逻辑归档列（archived_at / archive_reason）。"""
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_tasks'"
    ).fetchone()
    if not row:
        return []
    cols = {r[1] for r in conn.execute("PRAGMA table_info(learning_tasks)").fetchall()}
    added: List[str] = []
    for col, ddl in (("archived_at", "TEXT"), ("archive_reason", "TEXT")):
        if col not in cols:
            conn.execute(f"ALTER TABLE learning_tasks ADD COLUMN {col} {ddl}")
            added.append(col)
    if added and commit:
        conn.commit()
    return added


def resolve_assignment_target_scope(
    raw_json: Any,
    *,
    has_raw: bool = True,
    parsed_fallback: Any = None,
) -> tuple[Optional[List[str]], bool]:
    """严格解析作业定向范围（统一委派至 services.assignment_scope）。"""
    from services.assignment_scope import parse_target_scope_raw
    return parse_target_scope_raw(raw_json, has_raw=has_raw, parsed_fallback=parsed_fallback)


def _collect_referenced_task_ids(
    conn: sqlite3.Connection,
    candidate_ids: List[str],
) -> Dict[str, List[str]]:
    """收集候选 learning_tasks.id 在所有已知关联表中的引用来源（同库 + learning_loop.db）。

    只要存在任何引用（quiz_attempts / review_tasks / task_adjustments /
    plan_adjustments / learning_events），对应任务一律禁止删除。
    """
    ids = [str(x) for x in (candidate_ids or []) if x]
    refs: Dict[str, List[str]] = {}
    if not ids:
        return refs

    def _mark(tid: str, src: str) -> None:
        if tid in id_set:
            bucket = refs.setdefault(tid, [])
            if src not in bucket:
                bucket.append(src)

    id_set = set(ids)
    marks = ",".join("?" for _ in ids)

    # 1) 同库 learning.db: task_adjustments.task_id
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_adjustments'"
    ).fetchone():
        for r in conn.execute(
            f"SELECT DISTINCT task_id FROM task_adjustments WHERE task_id IN ({marks})",
            ids,
        ).fetchall():
            _mark(str(r[0]), "task_adjustments")

    # 2) 同库 learning.db: plan_adjustments.changes_json
    if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='plan_adjustments'"
    ).fetchone():
        for r in conn.execute("SELECT changes_json FROM plan_adjustments").fetchall():
            raw = r[0]
            if not raw:
                continue
            try:
                changes = json.loads(raw)
            except (TypeError, ValueError):
                continue
            if not isinstance(changes, list):
                continue
            for item in changes:
                if not isinstance(item, dict):
                    continue
                if item.get("task_id"):
                    _mark(str(item["task_id"]), "plan_adjustments")
                tids = item.get("task_ids")
                if isinstance(tids, list):
                    for tid in tids:
                        _mark(str(tid), "plan_adjustments")

    # 3) 跨库 learning_loop.db: quiz_attempts.source_task_id / review_tasks.source_task_id / learning_events
    from services import learning_data
    loop_conn = None
    try:
        if os.path.exists(learning_data.DB_PATH):
            loop_conn = learning_data._get_db()
            if loop_conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='quiz_attempts'"
            ).fetchone():
                for r in loop_conn.execute(
                    f"SELECT DISTINCT source_task_id FROM quiz_attempts WHERE source_task_id IN ({marks})",
                    ids,
                ).fetchall():
                    _mark(str(r[0]), "quiz_attempts")
            if loop_conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_tasks'"
            ).fetchone():
                for r in loop_conn.execute(
                    f"SELECT DISTINCT source_task_id FROM review_tasks WHERE source_task_id IN ({marks})",
                    ids,
                ).fetchall():
                    _mark(str(r[0]), "review_tasks")
            if loop_conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_events'"
            ).fetchone():
                evt_keys = [f"task_completed:{tid}" for tid in ids]
                emarks = ",".join("?" for _ in evt_keys)
                for r in loop_conn.execute(
                    f"SELECT idempotency_key FROM learning_events WHERE idempotency_key IN ({emarks})",
                    evt_keys,
                ).fetchall():
                    key = str(r[0] or "")
                    if key.startswith("task_completed:"):
                        _mark(key[len("task_completed:"):], "learning_events")
    finally:
        if loop_conn is not None:
            loop_conn.close()
    return refs


def _ensure_teacher_task_unique_index(conn: sqlite3.Connection) -> Dict[str, Any]:
    """为活跃教师作业物化任务创建部分唯一索引；重复历史任务改为逻辑归档（严禁物理 DELETE）。

    规则：
    - 先获取 BEGIN IMMEDIATE 写锁并确保 archived_at / archive_reason 列存在（同一事务可回滚）；
    - 若旧库已存在不含 `archived_at IS NULL` 条件的同名唯一索引，则安全重建为仅约束活跃任务；
    - 绝不对教师任务执行物理 DELETE，仅对无引用的冗余活跃任务执行逻辑归档
      (`SET archived_at=?, archive_reason='dedupe_duplicate_teacher_task' ... AND archived_at IS NULL`)，
      彻底消除跨库并发写 `learning_loop.db` 时产生悬空 `source_task_id` 的可能；
    - 每组重复活跃任务优先保留「已有引用」的任务，其次 COMPLETED、最早 completed_at/created_at、id；
    - 若某组存在 ≥2 条已被引用的活跃冲突任务，全部保留为活跃并记录结构化冲突报告（跳过索引创建）；
    - 复跑时如发现已归档任务实际存在引用（如极罕见跨库并发），保留行数据并记录告警与报告。
    """
    report: Dict[str, Any] = {
        "removed": 0,
        "archived": 0,
        "conflicts": [],
        "archived_referenced": [],
        "index_created": False,
        "index_migrated": False,
        "rows_preserved": True,
    }
    started_tx = not conn.in_transaction
    if started_tx:
        conn.execute("BEGIN IMMEDIATE")
    try:
        _ensure_archive_columns(conn, commit=False)
        cols = {r[1] for r in conn.execute("PRAGMA table_info(learning_tasks)").fetchall()}
        required = {"user_id", "subject_id", "source", "assignment_id", "archived_at", "archive_reason"}
        if not required.issubset(cols):
            if started_tx and conn.in_transaction:
                conn.rollback()
            return report

        def _scan_archived_refs() -> List[Dict[str, Any]]:
            arch_rows = conn.execute(
                """SELECT id, user_id, subject_id, assignment_id, archived_at, archive_reason
                   FROM learning_tasks
                   WHERE source='teacher_assignment' AND assignment_id IS NOT NULL
                     AND archived_at IS NOT NULL"""
            ).fetchall()
            if not arch_rows:
                return []
            arch_refs = _collect_referenced_task_ids(conn, [r["id"] for r in arch_rows])
            found: List[Dict[str, Any]] = []
            for r in arch_rows:
                if r["id"] in arch_refs:
                    item = {
                        "task_id": r["id"],
                        "user_id": r["user_id"],
                        "subject_id": r["subject_id"],
                        "assignment_id": r["assignment_id"],
                        "archived_at": r["archived_at"],
                        "archive_reason": r["archive_reason"],
                        "references": arch_refs[r["id"]],
                    }
                    found.append(item)
                    logger.warning(
                        f"检测到已归档教师任务存在关联引用（已保留行数据，不删除）: "
                        f"task={r['id']} assignment={r['assignment_id']} refs={arch_refs[r['id']]}"
                    )
            return found

        idx_row = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_unique_teacher_assignment_task'"
        ).fetchone()
        has_index = idx_row is not None
        idx_sql_norm = " ".join(str(idx_row[0] or "").split()).lower() if has_index else ""
        if has_index and "archived_at is null" in idx_sql_norm:
            report["archived_referenced"] = _scan_archived_refs()
            if started_tx and conn.in_transaction:
                conn.rollback()
            return report

        index_migrated = False
        if has_index:
            conn.execute("DROP INDEX idx_unique_teacher_assignment_task")
            index_migrated = True

        dup_groups = conn.execute(
            """SELECT user_id, subject_id, source, assignment_id, COUNT(*) AS cnt
               FROM learning_tasks
               WHERE source='teacher_assignment' AND assignment_id IS NOT NULL
                 AND archived_at IS NULL
               GROUP BY user_id, subject_id, source, assignment_id
               HAVING cnt > 1"""
        ).fetchall()

        all_candidate_ids: List[str] = []
        grouped_rows: List[tuple] = []
        for grp in dup_groups:
            rows = conn.execute(
                """SELECT id, status, completed_at, created_at
                   FROM learning_tasks
                   WHERE user_id=? AND subject_id=? AND source=? AND assignment_id=?
                     AND archived_at IS NULL
                   ORDER BY CASE WHEN status='COMPLETED' THEN 0 ELSE 1 END,
                            COALESCE(completed_at, '9999-12-31') ASC,
                            COALESCE(created_at, '9999-12-31') ASC,
                            id ASC""",
                (grp["user_id"], grp["subject_id"], grp["source"], grp["assignment_id"]),
            ).fetchall()
            grouped_rows.append((grp, rows))
            all_candidate_ids.extend(r["id"] for r in rows)

        # 锁内紧邻归档前收集/复核引用；若 learning_loop.db 查询抛错，外层 except 回滚并中止
        refs = _collect_referenced_task_ids(conn, all_candidate_ids) if all_candidate_ids else {}

        safe_archive_plan: List[tuple] = []
        conflicts: List[Dict[str, Any]] = []
        for grp, rows in grouped_rows:
            # 优先保留已有引用的记录，避免把唯一有真实作答/关联的任务归档
            ranked = sorted(
                rows,
                key=lambda r: (
                    0 if r["id"] in refs else 1,
                    0 if r["status"] == "COMPLETED" else 1,
                    r["completed_at"] or "9999-12-31",
                    r["created_at"] or "9999-12-31",
                    r["id"],
                ),
            )
            keep_id = ranked[0]["id"]
            safe_archives = [r["id"] for r in ranked[1:] if r["id"] not in refs]
            protected_drops = [r["id"] for r in ranked[1:] if r["id"] in refs]
            if safe_archives:
                safe_archive_plan.append((grp, keep_id, safe_archives))
            if protected_drops:
                conflict = {
                    "user_id": grp["user_id"],
                    "subject_id": grp["subject_id"],
                    "assignment_id": grp["assignment_id"],
                    "kept_task_id": keep_id,
                    "preserved_task_ids": [keep_id] + protected_drops,
                    "references": {tid: refs[tid] for tid in [keep_id] + protected_drops if tid in refs},
                }
                conflicts.append(conflict)
                logger.warning(
                    f"历史教师任务存在多条被引用记录，已全部保留（未归档，跳过唯一索引）: "
                    f"user={grp['user_id']} assignment={grp['assignment_id']} "
                    f"preserved={conflict['preserved_task_ids']} refs={conflict['references']}"
                )

        archived = 0
        now_ts = _now()
        for grp, keep_id, safe_archives in safe_archive_plan:
            marks = ",".join("?" for _ in safe_archives)
            cur = conn.execute(
                f"""UPDATE learning_tasks
                    SET archived_at=?, archive_reason=?
                    WHERE id IN ({marks}) AND archived_at IS NULL""",
                [now_ts, "dedupe_duplicate_teacher_task", *safe_archives],
            )
            archived += int(cur.rowcount or 0)
            logger.warning(
                f"逻辑归档无引用重复历史教师任务: keep={keep_id} archived={safe_archives} "
                f"user={grp['user_id']} assignment={grp['assignment_id']}"
            )
        index_created = False
        if not conflicts:
            conn.execute(
                """CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_teacher_assignment_task
                   ON learning_tasks(user_id, subject_id, source, assignment_id)
                   WHERE source='teacher_assignment' AND assignment_id IS NOT NULL
                     AND archived_at IS NULL"""
            )
            index_created = True
        archived_referenced = _scan_archived_refs()
        conn.commit()
        if archived:
            logger.warning(f"共安全逻辑归档无引用历史重复教师任务 {archived} 条，conflicts={len(conflicts)}")
        report["archived"] = archived
        report["conflicts"] = conflicts
        report["archived_referenced"] = archived_referenced
        report["index_created"] = index_created
        report["index_migrated"] = index_migrated
        return report
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise


def _ensure_base_schema(conn: sqlite3.Connection) -> bool:
    """
    确保基础表存在；返回 True 表示本次真的补建过。

   为什么放在 _get_db（而不是只在导入时建一次）：数据目录被清空/切换、库文件被重建、
    或并行测试的不同 worker 各自初始化时，表结构会缺失；只在导入时建一次的话，
    后续所有计划/任务查询都会以 sqlite3.OperationalError: no such table 失败
    （2026-10-07 在 pytest -n 4 全量跑时真实复现：gw1 的 learning_plans 不存在）。
    一次 sqlite_master 查询成本极低，换来"库在就一定能用"。
    """
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_plans'").fetchone()
    if row:
        return False
    conn.executescript(_BASE_SCHEMA_SQL)
    conn.commit()
    try:
        from services.learning_data import ensure_columns
        ensure_columns(conn, "learning_tasks")
        ensure_columns(conn, "learning_plans")
        _ensure_archive_columns(conn)
        _ensure_teacher_task_unique_index(conn)
    except Exception as e:      # 列补齐失败不阻断查询，但必须留痕
        logger.warning(f"补建学习计划表结构后补齐列失败: {e}")
    return True


def _get_db() -> sqlite3.Connection:
    """获取数据库连接（每次新建，thread-safe）"""
    os.makedirs(_DATA_DIR, exist_ok=True)
    from services.turn_execution import connect
    conn = connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    # V2.5.2：并发写等待（默认5s），避免 database is locked
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA journal_mode=WAL")
    try:
        _ensure_base_schema(conn)
    except sqlite3.Error as e:
        logger.warning(f"确保学习计划表结构失败: {e}")
    return conn


def _init_db() -> None:
    """初始化表结构（幂等）"""
    conn = _get_db()
    try:
        conn.executescript(_BASE_SCHEMA_SQL)
        conn.commit()

        # 阶段一新增列（用户归属/学科/知识点稳定 ID/计划日期等）：
        # 与 learning_data 共用列定义，保证"新建库"和"历史库迁移"得到同一结构，
        # 避免依赖应用启动流程（脚本/测试/独立调用同样正确）。
        try:
            from services.learning_data import ensure_columns
            ensure_columns(conn, "learning_tasks")
            ensure_columns(conn, "learning_plans")
            _ensure_teacher_task_unique_index(conn)
        except Exception as e:
            logger.warning(f"学习计划表结构补齐失败: {e}")
    finally:
        conn.close()


_init_db()


def _row_to_plan(row) -> Dict[str, Any]:
    return {
        "id": row["id"],
        "subject_id": row["subject_id"],
        "title": row["title"],
        "goal": row["goal"],
        "start_date": row["start_date"],
        "end_date": row["end_date"],
        "status": row["status"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _row_to_task(row) -> Dict[str, Any]:
    keys = row.keys()
    return {
        "id": row["id"],
        "plan_id": row["plan_id"],
        "subject_id": row["subject_id"] if "subject_id" in keys else None,
        "user_id": row["user_id"] if "user_id" in keys else None,
        "knowledge_point": row["knowledge_point"],
        "knowledge_point_id": row["knowledge_point_id"] if "knowledge_point_id" in keys else None,
        "task_type": row["task_type"],
        "title": row["title"],
        "description": row["description"],
        "priority": row["priority"],
        "estimated_minutes": row["estimated_minutes"],
        "status": row["status"],
        "planned_date": row["planned_date"] if "planned_date" in keys else None,
        "source": row["source"] if "source" in keys else "manual",
        # 教师布置的作业任务：指回作业，便于学生端"去练习"与教师端统计
        "assignment_id": row["assignment_id"] if "assignment_id" in keys else None,
        "source_attempt_id": row["source_attempt_id"] if "source_attempt_id" in keys else None,
        "defer_count": row["defer_count"] if "defer_count" in keys else 0,
        "original_planned_date": (row["original_planned_date"]
                                  if "original_planned_date" in keys else None),
        "completed_at": row["completed_at"],
        "actual_minutes": row["actual_minutes"],
        "archived_at": row["archived_at"] if "archived_at" in keys else None,
        "archive_reason": row["archive_reason"] if "archive_reason" in keys else None,
        "created_at": row["created_at"],
    }


# ============ CRUD ============

def list_plans(subject_id: Optional[str] = None,
               user_id: Optional[str] = None) -> List[Dict[str, Any]]:
    """列出学习计划（可按学科过滤；传入 user_id 时只返回该用户的计划）

    每个计划附带 tasks 列表（与 LearningPlan 前端类型契约一致；
    列表接口无 tasks 会导致前端对 plan.tasks 迭代崩溃）。

    归属说明（阶段一）：计划与任务必须归属用户，接口层必须传 user_id，
    否则会把他人的计划展示给当前用户。
    """
    conn = _get_db()
    try:
        q = "SELECT * FROM learning_plans WHERE 1=1"
        p: List[Any] = []
        if user_id:
            q += " AND user_id=?"
            p.append(user_id)
        if subject_id:
            q += " AND subject_id=?"
            p.append(subject_id)
        q += " ORDER BY created_at DESC"
        rows = conn.execute(q, p).fetchall()

        plans = []
        for r in rows:
            plan = _row_to_plan(r)
            tasks = conn.execute(
                "SELECT * FROM learning_tasks WHERE plan_id=? AND archived_at IS NULL ORDER BY priority, created_at",
                (r["id"],)).fetchall()
            plan["tasks"] = [_row_to_task(t) for t in tasks]
            plans.append(plan)
        return plans
    finally:
        conn.close()


def get_plan(plan_id: str, user_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """获取计划（含任务列表）

    传入 user_id 时校验归属：不属于该用户则返回 None（调用方按 404 处理，
    避免暴露"该计划存在但不属于你"）。
    """
    conn = _get_db()
    try:
        row = conn.execute("SELECT * FROM learning_plans WHERE id=?", (plan_id,)).fetchone()
        if not row:
            return None
        # fail-closed：归属为空或不等于当前用户，一律视为不可见
        if user_id and row["user_id"] != user_id:
            return None
        plan = _row_to_plan(row)
        tasks = conn.execute(
            "SELECT * FROM learning_tasks WHERE plan_id=? AND archived_at IS NULL ORDER BY priority, created_at",
            (plan_id,)).fetchall()
        plan["tasks"] = [_row_to_task(t) for t in tasks]
        return plan
    finally:
        conn.close()


def delete_plan(plan_id: str, user_id: Optional[str] = None) -> bool:
    """删除计划及其任务（传入 user_id 时仅允许删除本人计划）"""
    conn = _get_db()
    try:
        row = conn.execute("SELECT user_id FROM learning_plans WHERE id=?",
                           (plan_id,)).fetchone()
        if not row:
            return False
        # fail-closed：归属为空或不等于当前用户，一律不可删
        if user_id and row["user_id"] != user_id:
            return False
        cur = conn.execute("DELETE FROM learning_plans WHERE id=?", (plan_id,))
        conn.commit()
        return cur.rowcount > 0
    finally:
        conn.close()


def update_task_status(task_id: str, status: str,
                       user_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """
    更新任务状态（TODO / IN_PROGRESS / COMPLETED）

    过渡接口：只改状态，不记录学习行为（学生端请用 complete_task）。
    user_id 用于归属校验，不匹配返回 None（调用方按 404 处理）。

    阶段一补验：该接口不允许把 **QUIZ 任务**直接置为 COMPLETED
    （否则会绕过"测验任务需先有真实作答"的校验）。
    学生端请使用 POST /student/tasks/{id}/complete。
    """
    if status not in TASK_STATUSES:
        raise LearningServiceError(f"无效的任务状态: {status}")

    if status == "COMPLETED":
        task = get_task(task_id)
        if task and task.get("task_type") == "QUIZ":
            raise LearningServiceError(
                "测验任务请通过「完成」按钮（会校验是否已有真实作答）",
                error_type="quiz_attempt_required")

    conn = _get_db()
    try:
        if user_id:
            row = conn.execute("SELECT user_id FROM learning_tasks WHERE id=?",
                               (task_id,)).fetchone()
            if not row:
                return None
            # fail-closed：归属为空也不放行
            if row["user_id"] != user_id:
                return None
        completed_at = _now() if status == "COMPLETED" else None
        cur = conn.execute(
            "UPDATE learning_tasks SET status=?, completed_at=? WHERE id=?",
            (status, completed_at, task_id))
        if cur.rowcount == 0:
            return None
        conn.commit()
        row = conn.execute("SELECT * FROM learning_tasks WHERE id=?", (task_id,)).fetchone()
        return _row_to_task(row) if row else None
    finally:
        conn.close()


def _set_plan_status(plan_id: str, status: str) -> None:
    """更新计划状态（草案/生效等）"""
    conn = _get_db()
    try:
        conn.execute("UPDATE learning_plans SET status=?, updated_at=? WHERE id=?",
                     (status, _now(), plan_id))
        conn.commit()
    finally:
        conn.close()


def _save_plan(plan: Dict[str, Any], tasks: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    保存计划 + 任务（事务）

    归属：优先使用 plan["user_id"]（由接口层从后端身份机制注入）。
    无用户上下文时落到历史账号 default_user（与历史数据迁移的归属标签一致），
    并记录警告——不静默把计划分配给任意真实账号。
    """
    from datetime import timedelta
    from services.learning_data import LEGACY_OWNER

    now = _now()
    plan_id = plan.get("id") or f"plan_{uuid.uuid4().hex[:8]}"
    subject_id = plan.get("subject_id", "")
    user_id = plan.get("user_id")
    if not user_id:
        user_id = LEGACY_OWNER
        logger.warning("保存学习计划时未提供 user_id，已归入历史账号 default_user")
    start_date = plan.get("start_date") or date.today().isoformat()

    # 计算 end_date：按天分组的最后一天
    day_count = max((t.get("day", 1) for t in tasks), default=1)
    end_date = plan.get("end_date") or (
        date.fromisoformat(start_date) + timedelta(days=day_count - 1)).isoformat()

    conn = _get_db()
    try:
        conn.execute(
            """INSERT INTO learning_plans
               (id, subject_id, title, goal, start_date, end_date, status, created_at, updated_at,
                user_id)
               VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (plan_id, subject_id, plan.get("title", "学习计划"),
             plan.get("goal", ""), start_date, end_date,
             plan.get("status", "ACTIVE"), now, now, user_id))

        base = date.fromisoformat(start_date)
        for t in tasks:
            task_id = f"task_{uuid.uuid4().hex[:8]}"
            kp_name = t.get("knowledge_point")
            kp_id = None
            if subject_id and kp_name:
                try:
                    from services.learning_data import ensure_knowledge_point
                    kp_id = ensure_knowledge_point(subject_id, kp_name, source="plan")
                except Exception:
                    kp_id = None
            planned = t.get("planned_date") or (
                base + timedelta(days=max(0, int(t.get("day", 1)) - 1))).isoformat()
            conn.execute(
                """INSERT INTO learning_tasks
                   (id, plan_id, subject_id, user_id, knowledge_point, knowledge_point_id,
                    task_type, title, description, priority, estimated_minutes, status,
                    planned_date, original_planned_date, source, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (task_id, plan_id, subject_id, user_id, kp_name, kp_id,
                 t.get("task_type", "READ"), t.get("title", ""), t.get("description", ""),
                 t.get("priority", 3), t.get("estimated_minutes", 30),
                 t.get("status", "TODO"), planned, planned,
                 t.get("source", "manual"), now))

        conn.commit()
        return get_plan(plan_id)
    finally:
        conn.close()


# ============ AI 生成计划 ============

def _parse_plan_json(text: str) -> Dict[str, Any]:
    """解析计划 JSON（兼容 markdown/解释文字）"""
    if not text:
        return {}
    stripped = text.strip()
    if stripped.startswith("```"):
        lines = stripped.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        stripped = "\n".join(lines).strip()
    try:
        data = json.loads(stripped)
        if isinstance(data, dict):
            return data
    except (json.JSONDecodeError, ValueError):
        pass
    m = re.search(r'\{[\s\S]*\}', stripped)
    if m:
        try:
            data = json.loads(m.group())
            if isinstance(data, dict):
                return data
        except (json.JSONDecodeError, ValueError):
            pass
    logger.warning(f"学习计划 JSON 解析失败: {text[:120]}")
    return {}


def generate_plan(subject_id: str, goal: str, model: Optional[str] = None,
                  user_id: Optional[str] = None) -> Dict[str, Any]:
    """
    AI 生成学习计划并持久化

    流程：目标 → RAG 知识点 → LLM 结构化生成 → 保存 LearningPlan + LearningTask

    Args:
        subject_id: 学科ID
        goal: 学习目标（如"三天复习完数据结构中的树和图"）
        model: 模型名（可选）

    Returns:
        保存后的计划（含 tasks）

    Raises:
        LearningServiceError
        KBError: 学科不存在 / 知识库未构建
    """
    if not subject_id or not subject_id.strip():
        raise LearningServiceError("学科ID不能为空", error_type="invalid_request")
    if not goal or not goal.strip():
        raise LearningServiceError("学习目标不能为空", error_type="invalid_request")

    try:
        # 0. 知识库就绪守卫（快速失败，不调 RAG/LLM）
        require_kb_ready(subject_id)

        # 1. RAG 检索知识点证据（用于 LLM 生成贴近知识库的计划）
        context = ""
        try:
            ctx = retrieve_and_build_context(goal, subject_id, top_k=6,
                                             viewer_user_id=user_id)
            context = ctx.get("context", "")[:6000]
        except Exception:
            context = ""  # 检索失败不阻断计划生成

        # 2. 构造 Prompt（融合个人学情档案与知识图谱先修拓扑链）
        profile_section = ""
        profile_adaptation: Dict[str, Any] = {"applied": False}
        if user_id:
            try:
                from services.student_feedback import build_profile_generation_directive
                directive = build_profile_generation_directive(
                    user_id, subject_id, topic=goal.strip(), mode="plan"
                )
                profile_section = directive.get("prompt_section") or ""
                profile_adaptation = directive.get("adaptation") or {"applied": False}
            except Exception as e:
                logger.debug(f"学习计划读取学情与图谱指引跳过: {e}")

        prompt = PLAN_PROMPT.format(
            goal=goal.strip(),
            profile_section=profile_section,
            context=context or "（知识库中未检索到相关知识点）",
        )

        # 3. 调用 LLM
        answer = call_llm(prompt, system_message="你是智慧教育学习规划助手。", model=model)
        raw = _parse_plan_json(answer)
        if not raw:
            raise LearningServiceError("学习计划生成失败：模型输出无法解析",
                                       error_type="structured_output_error")

        # 4. 规范化任务
        tasks = []
        for day in raw.get("days", []):
            day_num = int(day.get("day", 1))
            for t in day.get("tasks", []):
                task_type = str(t.get("task_type", "READ")).upper()
                if task_type not in TASK_TYPES:
                    task_type = "READ"
                try:
                    est = int(t.get("estimated_minutes", 30))
                except (TypeError, ValueError):
                    est = 30
                tasks.append({
                    "day": day_num,
                    "knowledge_point": str(t.get("knowledge_point", "")).strip(),
                    "task_type": task_type,
                    "title": str(t.get("title", "")).strip(),
                    "description": str(t.get("description", "")).strip(),
                    "priority": day_num,  # 优先级=天数顺序（简单策略）
                    "estimated_minutes": max(5, min(est, 240)),
                    "status": "TODO",
                })

        if not tasks:
            raise LearningServiceError("学习计划生成失败：未生成任何任务",
                                       error_type="structured_output_error")

        # 5. 保存
        plan = {
            "subject_id": subject_id,
            "user_id": user_id or "default_user",
            "title": str(raw.get("title") or "学习计划"),
            "goal": str(raw.get("goal") or goal.strip()),
        }
        saved = _save_plan(plan, tasks)
        # 生效前校验每日预算与教师固定截止（2026-10-05）：
        # 可调整任务重排、教师固定任务保留；仍不满足则标记为**草案（待确认）**，
        # 不把不满足约束的方案当作已生效计划。
        try:
            from services import plan_adjustment
            owner = user_id or saved.get("user_id")
            constraints = plan_adjustment.get_constraints(owner, subject_id)
            # 只在学生**确实配置过**每日预算/截止时校验；未配置时不预设约束
            if constraints.get("configured"):
                budget = plan_adjustment.fit_plan_to_budget(owner, subject_id, saved["id"])
                if not budget.get("fits"):
                    _set_plan_status(saved["id"], "DRAFT")
                    saved["status"] = "DRAFT"
                    logger.info(f"计划未满足预算约束，标记为草案: plan={saved['id']} "
                                f"conflicts={budget.get('conflicts')}")
                saved["budget"] = budget
        except Exception as e:
            logger.warning(f"计划预算校验失败（保留原状态）: {e}")
        saved["profile_adaptation"] = profile_adaptation
        logger.info(f"学习计划已生成并保存: plan={saved['id']}, tasks={len(tasks)}")
        return saved

    except KBError:
        raise
    except AIServiceError:
        raise LearningServiceError("AI生成服务暂时不可用，请稍后重试", error_type="model_api_error")
    except LearningServiceError:
        raise
    except Exception as e:
        logger.error(f"学习计划异常: {e}", exc_info=True)
        raise LearningServiceError("学习计划生成失败", error_type="unknown")


# ==================== 计划可执行：任务查询 / 改期 / 完成 / 自动复习 ====================

# 任务视图：
# - today     : 计划日期为今天且未完成
# - overdue   : 计划日期早于今天且未完成
# - todo      : 所有未完成（含 today/overdue）
# - completed : 已完成
TASK_BUCKETS = ("today", "todo", "completed", "overdue")


def get_task(task_id: str) -> Optional[Dict[str, Any]]:
    """获取单个任务"""
    conn = _get_db()
    try:
        row = conn.execute("SELECT * FROM learning_tasks WHERE id=?", (task_id,)).fetchone()
        return _row_to_task(row) if row else None
    finally:
        conn.close()


def _filter_visible_student_tasks(
    tasks: List[Dict[str, Any]],
    user_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """统一学生任务可见性过滤（列表与聚合桶共用）。

    过滤：
    - archived_at IS NOT NULL 的已归档任务；
    - source='teacher_assignment' 且带 assignment_id，但所属作业为 draft / 缺失 /
      定向范围异常（[]、损坏 JSON、非法成员）或不包含当前学生的任务。
    不影响个人学习任务（manual）、自动复习任务（auto_review）与合法历史作业任务。
    """
    active_tasks = [t for t in tasks if not t.get("archived_at")]
    asg_ids = list({
        str(t.get("assignment_id"))
        for t in active_tasks
        if t.get("source") == "teacher_assignment" and t.get("assignment_id")
    })
    if not asg_ids:
        return active_tasks

    meta_map: Dict[str, tuple[str, Optional[List[str]]]] = {}
    try:
        from services import teaching_data as _td
        tconn = _td._get_db()
        try:
            marks = ",".join("?" for _ in asg_ids)
            rows = tconn.execute(
                f"SELECT id, status, target_student_ids_json FROM assignments WHERE id IN ({marks})",
                asg_ids,
            ).fetchall()
            for r in rows:
                targets, _is_targeted = resolve_assignment_target_scope(
                    r["target_student_ids_json"], has_raw=True,
                )
                meta_map[str(r["id"])] = (str(r["status"] or ""), targets)
        finally:
            tconn.close()
    except Exception as e:
        logger.warning(f"过滤未发布/缺失/非目标作业的教师任务失败（fail-closed 隐藏异常教师任务）: {e}")
        return [
            t for t in active_tasks
            if not (t.get("source") == "teacher_assignment" and t.get("assignment_id"))
        ]

    visible: List[Dict[str, Any]] = []
    for t in active_tasks:
        if t.get("source") == "teacher_assignment" and t.get("assignment_id"):
            aid = str(t.get("assignment_id"))
            meta = meta_map.get(aid)
            if not meta:
                continue
            status, targets = meta
            if status not in ("published", "closed"):
                continue
            uid = str(user_id or t.get("user_id") or "")
            if targets is not None and (not uid or uid not in set(targets)):
                continue
        visible.append(t)
    return visible


def list_tasks(
    user_id: Optional[str] = None,
    subject_id: Optional[str] = None,
    bucket: Optional[str] = None,
    plan_id: Optional[str] = None,
    limit: int = 300,
    *,
    filter_visible: bool = True,
) -> List[Dict[str, Any]]:
    """
    按用户/学科/视图查询任务。

    bucket ∈ TASK_BUCKETS；不传则返回全部（按计划日期、优先级排序）。
    默认经过统一学生可见性过滤（排除已归档任务、draft/缺失/非目标作业的教师任务）。
    """
    today = date.today().isoformat()
    conn = _get_db()
    try:
        q = "SELECT * FROM learning_tasks WHERE archived_at IS NULL"
        p: List[Any] = []
        if user_id:
            q += " AND user_id=?"
            p.append(user_id)
        if subject_id:
            q += " AND subject_id=?"
            p.append(subject_id)
        if plan_id:
            q += " AND plan_id=?"
            p.append(plan_id)
        if bucket == "today":
            q += " AND status!='COMPLETED' AND planned_date=?"
            p.append(today)
        elif bucket == "overdue":
            q += " AND status!='COMPLETED' AND planned_date IS NOT NULL AND planned_date<?"
            p.append(today)
        elif bucket == "todo":
            q += " AND status!='COMPLETED'"
        elif bucket == "completed":
            q += " AND status='COMPLETED'"
        q += " ORDER BY planned_date IS NULL, planned_date, priority, created_at"
        if not filter_visible:
            q += " LIMIT ?"
            p.append(limit)
        items = [_row_to_task(r) for r in conn.execute(q, p).fetchall()]
    finally:
        conn.close()
    if filter_visible:
        items = _filter_visible_student_tasks(items, user_id=user_id)[:limit]
    return items


def _draft_plan_ids(user_id: str, subject_id: Optional[str] = None) -> set:
    """草案（DRAFT）计划 id 集合：其任务不进入首页/Agent 的生效任务视图"""
    conn = _get_db()
    try:
        q = "SELECT id FROM learning_plans WHERE user_id=? AND status='DRAFT'"
        p: List[Any] = [user_id]
        if subject_id:
            q += " AND subject_id=?"
            p.append(subject_id)
        return {r["id"] for r in conn.execute(q, p).fetchall()}
    except sqlite3.Error:
        return set()
    finally:
        conn.close()


def get_task_buckets(user_id: str, subject_id: Optional[str] = None,
                     completed_limit: int = 100) -> Dict[str, Any]:
    """
    一次返回 today / todo / completed / overdue 四个视图 + 计数。

    实现说明：单次查询后在内存分组（此前对每个视图各查一次库，
    首页聚合会因此产生 7 次往返）。分组与可见性过滤口径与 list_tasks 完全一致：
    - today     计划日期=今天 且未完成
    - overdue   计划日期<今天 且未完成
    - todo      全部未完成（含 today 与 overdue）
    - completed 已完成
    """
    today = date.today().isoformat()
    draft_plans = _draft_plan_ids(user_id, subject_id)
    # 草案（待确认）计划不作为生效任务进入首页；确认/应用后才出现；
    # list_tasks 已统一执行 archived_at IS NULL 与教师作业 draft/缺失/非目标过滤
    all_tasks = [t for t in list_tasks(user_id, subject_id, bucket=None, limit=1000)
                 if t.get("plan_id") not in draft_plans]

    todo, completed, today_tasks, overdue = [], [], [], []
    for t in all_tasks:
        if t.get("status") == "COMPLETED":
            completed.append(t)
            continue
        todo.append(t)
        planned = t.get("planned_date")
        if planned == today:
            today_tasks.append(t)
        elif planned and planned < today:
            overdue.append(t)

    return {
        "today": today_tasks,
        "todo": todo,
        "overdue": overdue,
        "completed": completed[:completed_limit],
        "counts": {
            "today": len(today_tasks),
            "todo": len(todo),
            "overdue": len(overdue),
            "completed": len(completed),
        },
    }


def _ensure_active_plan(conn: sqlite3.Connection, user_id: str, subject_id: str) -> str:
    """获取或创建该用户在该学科下的活跃计划（用于承载自动复习任务）"""
    row = conn.execute(
        "SELECT id FROM learning_plans WHERE user_id=? AND subject_id=? AND status='ACTIVE' "
        "ORDER BY created_at DESC LIMIT 1",
        (user_id, subject_id)).fetchone()
    if row:
        return row["id"]
    plan_id = f"plan_{uuid.uuid4().hex[:8]}"
    now = _now()
    today = date.today().isoformat()
    conn.execute(
        """INSERT INTO learning_plans
           (id, subject_id, title, goal, start_date, end_date, status, created_at, updated_at, user_id)
           VALUES (?,?,?,?,?,?,?,?,?,?)""",
        (plan_id, subject_id, "复习计划", "系统根据错题自动安排的复习", today, today,
         "ACTIVE", now, now, user_id))
    conn.commit()
    return plan_id


def find_reusable_review_task(
    user_id: str, subject_id: str, knowledge_point_id: str
) -> Optional[Dict[str, Any]]:
    """查找可复用的待办自动复习任务（同知识点合并，避免重复新增）"""
    rows = list_tasks(user_id, subject_id, "todo", limit=500)
    for t in rows:
        if (t.get("source") == "auto_review"
                and t.get("knowledge_point_id") == knowledge_point_id):
            return t
    return None


def create_auto_review_task(
    user_id: str,
    subject_id: str,
    knowledge_point_id: str,
    knowledge_point_name: str,
    planned_date: str,
    reason: str,
    source_attempt_id: Optional[str] = None,
) -> Optional[str]:
    """
    为错题创建（或复用）自动复习学习任务，使复习进入可执行日程。

    Returns:
        任务 ID；无可复用时为新建任务 ID，可复用时为既有任务 ID
    """
    if not user_id or not subject_id or not knowledge_point_id:
        return None
    reusable = find_reusable_review_task(user_id, subject_id, knowledge_point_id)
    conn = _get_db()
    try:
        if reusable:
            # 复用：刷新原因与日期（保留原计划日期的更早者）
            new_date = min(reusable["planned_date"] or planned_date, planned_date)
            conn.execute(
                "UPDATE learning_tasks SET planned_date=?, description=?, source_attempt_id=? "
                "WHERE id=?",
                (new_date, reason, source_attempt_id or reusable.get("source_attempt_id"),
                 reusable["id"]))
            conn.commit()
            logger.info(f"复用自动复习任务: task={reusable['id']}, kp={knowledge_point_name}")
            return reusable["id"]

        plan_id = _ensure_active_plan(conn, user_id, subject_id)
        task_id = f"task_{uuid.uuid4().hex[:8]}"
        now = _now()
        conn.execute(
            """INSERT INTO learning_tasks
               (id, plan_id, subject_id, user_id, knowledge_point, knowledge_point_id,
                task_type, title, description, priority, estimated_minutes, status,
                planned_date, original_planned_date, source, source_attempt_id, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (task_id, plan_id, subject_id, user_id, knowledge_point_name, knowledge_point_id,
             "REVIEW", f"复习：{knowledge_point_name}", reason, 1, 15, "TODO",
             planned_date, planned_date, "auto_review", source_attempt_id, now))
        conn.commit()
        logger.info(f"创建自动复习任务: task={task_id}, kp={knowledge_point_name}, "
                    f"due={planned_date}, reason={reason}")
        return task_id
    except Exception as e:
        logger.warning(f"创建自动复习任务失败: {e}")
        return None
    finally:
        conn.close()


def create_teacher_task(
    user_id: str,
    subject_id: str,
    *,
    title: str,
    description: Optional[str] = None,
    task_type: str = "QUIZ",
    knowledge_point: Optional[str] = None,
    knowledge_point_id: Optional[str] = None,
    planned_date: Optional[str] = None,
    estimated_minutes: int = 30,
    source_id: Optional[str] = None,
    idempotency_key: Optional[str] = None,
) -> Optional[str]:
    """
    教师发布作业时，为学生物化一个学习任务（进入既有"今日任务"闭环）。

    - source='teacher_assignment'：与 auto_review / manual 区分，便于统计与展示
    - assignment_id：对应作业 ID（溯源"这个任务从哪来"）
    - **幂等**：同一 (user, 作业) 只创建一次（重复发布不会给学生堆重复任务）
      —— assignment_id 已存在时直接返回既有任务 ID

    Returns:
        任务 ID；创建失败返回 None（调用方需如实报告失败，不静默跳过）
    """
    if not user_id or not subject_id or not title:
        return None
    conn = _get_db()
    try:
        # 先确保存在活跃计划（避免在 BEGIN IMMEDIATE 内再提交干扰事务）
        plan_id = _ensure_active_plan(conn, user_id, subject_id)
        if not getattr(conn, "in_transaction", False):
            conn.execute("BEGIN IMMEDIATE")
        if source_id:
            row = conn.execute(
                """SELECT id FROM learning_tasks
                   WHERE user_id=? AND subject_id=? AND source='teacher_assignment'
                     AND assignment_id=? AND archived_at IS NULL
                   ORDER BY CASE WHEN status='COMPLETED' THEN 0 ELSE 1 END,
                            COALESCE(completed_at, '9999-12-31') ASC,
                            COALESCE(created_at, '9999-12-31') ASC,
                            id ASC
                   LIMIT 1""",
                (user_id, subject_id, source_id)).fetchone()
            if row:
                conn.rollback()
                logger.info(f"教师任务已存在，跳过: task={row['id']} assignment={source_id}")
                return row["id"]
        task_id = f"task_{uuid.uuid4().hex[:8]}"
        now = _now()
        due = planned_date or date.today().isoformat()
        try:
            conn.execute(
                """INSERT INTO learning_tasks
                   (id, plan_id, subject_id, user_id, knowledge_point, knowledge_point_id,
                    task_type, title, description, priority, estimated_minutes, status,
                    planned_date, original_planned_date, source, assignment_id, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (task_id, plan_id, subject_id, user_id, knowledge_point, knowledge_point_id,
                 task_type, title, description, 1, int(estimated_minutes or 30), "TODO",
                 due, due, "teacher_assignment", source_id, now))
            conn.commit()
        except sqlite3.IntegrityError:
            conn.rollback()
            if source_id:
                row = conn.execute(
                    """SELECT id FROM learning_tasks
                       WHERE user_id=? AND subject_id=? AND source='teacher_assignment'
                         AND assignment_id=? AND archived_at IS NULL
                       ORDER BY CASE WHEN status='COMPLETED' THEN 0 ELSE 1 END,
                                COALESCE(completed_at, '9999-12-31') ASC,
                                COALESCE(created_at, '9999-12-31') ASC,
                                id ASC
                       LIMIT 1""",
                    (user_id, subject_id, source_id)).fetchone()
                if row:
                    logger.info(f"并发命中教师任务唯一约束，复用既有任务: task={row['id']} assignment={source_id}")
                    return row["id"]
            raise
        logger.info(f"创建教师任务: task={task_id} user={user_id} assignment={source_id}")
        return task_id
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        logger.warning(f"创建教师任务失败: {e}")
        return None
    finally:
        conn.close()


def count_teacher_tasks_for_assignment(assignment_id: str) -> int:
    """统计 learning.db 中某次作业对应的活跃教师任务数（已归档任务不阻断重发）。"""
    if not assignment_id:
        return 0
    conn = _get_db()
    try:
        row = conn.execute(
            """SELECT COUNT(*) AS c FROM learning_tasks
               WHERE source='teacher_assignment' AND assignment_id=?
                 AND archived_at IS NULL""",
            (assignment_id,),
        ).fetchone()
        return int(row["c"] if row else 0)
    finally:
        conn.close()


def delete_orphan_teacher_tasks(
    assignment_id: str,
    task_ids: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """安全逻辑归档发布失败产生的临时教师任务（绝不物理 DELETE）。

    硬约束：
    - 仅归档 source='teacher_assignment' AND assignment_id=? AND status='TODO' AND archived_at IS NULL 的任务；
    - 先获取 BEGIN IMMEDIATE 写锁，再于锁内检查引用并执行 UPDATE archived_at/archive_reason；
    - 即使发生跨库并发（learning.db ↔ learning_loop.db），行记录仍保留在表中，彻底消除悬空 source_task_id；
    - 若传入 task_ids，仅归档本次发布新建的那些任务，绝不触及历史任务；
    - 返回兼容结构 {"deleted": 0, "archived": N, "skipped_referenced": [...], "rows_preserved": True}。
    """
    result: Dict[str, Any] = {
        "deleted": 0,
        "archived": 0,
        "skipped_referenced": [],
        "rows_preserved": True,
    }
    if not assignment_id:
        return result
    if task_ids is not None:
        clean_ids = [str(x) for x in task_ids if x]
        if not clean_ids:
            return result
    else:
        clean_ids = None
    conn = _get_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        _ensure_archive_columns(conn, commit=False)
        q = """SELECT id FROM learning_tasks
               WHERE source='teacher_assignment' AND assignment_id=? AND status='TODO'
                 AND archived_at IS NULL"""
        params: List[Any] = [assignment_id]
        if clean_ids is not None:
            marks = ",".join("?" for _ in clean_ids)
            q += f" AND id IN ({marks})"
            params.extend(clean_ids)
        rows = conn.execute(q, params).fetchall()
        cand_ids = [r["id"] for r in rows]
        if not cand_ids:
            if conn.in_transaction:
                conn.rollback()
            return result
        # 锁内紧邻归档前复核引用；若 learning_loop.db 查询异常，回滚并中止归档
        refs = _collect_referenced_task_ids(conn, cand_ids)
        safe_ids = [tid for tid in cand_ids if tid not in refs]
        skipped = [tid for tid in cand_ids if tid in refs]
        if safe_ids:
            marks = ",".join("?" for _ in safe_ids)
            cur = conn.execute(
                f"""UPDATE learning_tasks
                    SET archived_at=?, archive_reason=?
                    WHERE source='teacher_assignment' AND assignment_id=? AND status='TODO'
                      AND archived_at IS NULL AND id IN ({marks})""",
                [_now(), "publish_rollback_orphan", assignment_id, *safe_ids],
            )
            conn.commit()
            result["archived"] = int(cur.rowcount or 0)
        elif conn.in_transaction:
            conn.rollback()
        result["skipped_referenced"] = skipped
        if skipped:
            logger.warning(
                f"补偿归档跳过已有引用教师任务: assignment={assignment_id} skipped={skipped}"
            )
        return result
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    finally:
        conn.close()


def find_teacher_tasks(
    user_id: str,
    source_id: str,
    *,
    include_archived: bool = False,
) -> List[Dict[str, Any]]:
    """查某次作业为该学生创建的任务（默认仅活跃任务；成绩归属查询传 include_archived=True）。"""
    conn = _get_db()
    try:
        q = """SELECT * FROM learning_tasks
               WHERE user_id=? AND source='teacher_assignment' AND assignment_id=?"""
        if not include_archived:
            q += " AND archived_at IS NULL"
        rows = conn.execute(q, (user_id, source_id)).fetchall()
        return [_row_to_task(r) for r in rows]
    finally:
        conn.close()


def find_teacher_tasks_map(
    user_id: str,
    assignment_ids: List[str],
    *,
    include_archived: bool = False,
) -> Dict[str, List[Dict[str, Any]]]:
    """按作业批量取教师任务（单查询；默认仅活跃任务，成绩归属查询传 include_archived=True）。"""
    if not assignment_ids:
        return {}
    conn = _get_db()
    try:
        marks = ",".join("?" for _ in assignment_ids)
        q = f"""SELECT * FROM learning_tasks
                WHERE user_id=? AND source='teacher_assignment' AND assignment_id IN ({marks})"""
        if not include_archived:
            q += " AND archived_at IS NULL"
        rows = conn.execute(q, [user_id, *assignment_ids]).fetchall()
        out: Dict[str, List[Dict[str, Any]]] = {}
        for r in rows:
            out.setdefault(r["assignment_id"], []).append(_row_to_task(r))
        return out
    finally:
        conn.close()


def find_teacher_tasks_multi(
    user_ids: List[str],
    assignment_ids: List[str],
    *,
    include_archived: bool = False,
) -> Dict[tuple, List[Dict[str, Any]]]:
    """(user_id, assignment_id) → 任务列表（默认仅活跃任务；成绩归属查询传 include_archived=True）。"""
    if not user_ids or not assignment_ids:
        return {}
    conn = _get_db()
    try:
        umarks = ",".join("?" for _ in user_ids)
        amarks = ",".join("?" for _ in assignment_ids)
        q = f"""SELECT * FROM learning_tasks
                WHERE source='teacher_assignment' AND user_id IN ({umarks})
                  AND assignment_id IN ({amarks})"""
        if not include_archived:
            q += " AND archived_at IS NULL"
        rows = conn.execute(q, [*user_ids, *assignment_ids]).fetchall()
        out: Dict[tuple, List[Dict[str, Any]]] = {}
        for r in rows:
            out.setdefault((r["user_id"], r["assignment_id"]), []).append(_row_to_task(r))
        return out
    finally:
        conn.close()


def reschedule_task(
    user_id: str,
    task_id: str,
    new_date: str,
    reason: Optional[str] = None,
) -> Dict[str, Any]:
    """
    调整任务计划日期（保留调整记录；不删除原日期）。

    仅允许调整本人任务；系统自动重排不得覆盖教师/用户设定的日期——
    本接口为用户显式改期，因此会记录 defer_count 与调整历史。
    """
    task = get_task(task_id)
    if not task:
        raise LearningServiceError("任务不存在", error_type="invalid_request")
    # fail-closed：归属为空或不等于当前用户都不允许改期
    if user_id and task.get("user_id") != user_id:
        raise LearningServiceError("无权修改其他用户的任务", error_type="forbidden")
    if not new_date:
        raise LearningServiceError("新日期不能为空", error_type="invalid_request")
    try:
        date.fromisoformat(new_date)
    except ValueError:
        raise LearningServiceError("日期格式应为 YYYY-MM-DD", error_type="invalid_request")

    conn = _get_db()
    try:
        conn.execute(
            """UPDATE learning_tasks
               SET planned_date=?, defer_count=COALESCE(defer_count,0)+1
               WHERE id=?""",
            (new_date, task_id))
        conn.execute(
            """INSERT INTO task_adjustments
               (id, task_id, user_id, old_date, new_date, reason, created_at)
               VALUES (?,?,?,?,?,?,?)""",
            (f"adj_{uuid.uuid4().hex[:10]}", task_id, user_id,
             task.get("planned_date"), new_date, reason or "用户手动调整", _now()))
        conn.commit()
        logger.info(f"任务改期: task={task_id}, {task.get('planned_date')} -> {new_date}")
    finally:
        conn.close()

    # 返回更新后的任务本身（前端直接使用），并附带原日期便于提示
    updated = get_task(task_id) or {}
    updated["previous_planned_date"] = task.get("planned_date")
    return updated


def list_task_adjustments(task_id: str,
                          user_id: Optional[str] = None) -> List[Dict[str, Any]]:
    """
    查看任务的改期历史（旧日期不被抹掉）。

    阶段一补验：改期历史是个人数据，传入 user_id 时校验任务归属，
    非本人任务返回空列表（不泄露他人改期记录）。
    """
    if user_id:
        task = get_task(task_id)
        if not task or task.get("user_id") != user_id:
            return []
    conn = _get_db()
    try:
        rows = conn.execute(
            "SELECT * FROM task_adjustments WHERE task_id=? ORDER BY created_at DESC",
            (task_id,)).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def complete_task(
    user_id: str,
    task_id: str,
    actual_minutes: Optional[int] = None,
    require_quiz_attempt: bool = True,
) -> Dict[str, Any]:
    """
    完成任务（幂等）：记录学习行为，不直接等同于"测验通过"。

    - 重复完成不会重复记行为（事件幂等键）
    - QUIZ 类型任务需先有至少一次真实作答，否则拒绝（区分"完成"与"通过"）
    """
    task = get_task(task_id)
    if not task:
        raise LearningServiceError("任务不存在", error_type="invalid_request")
    # fail-closed：归属为空或不等于当前用户都不允许操作
    if user_id and task.get("user_id") != user_id:
        raise LearningServiceError("无权操作其他用户的任务", error_type="forbidden")

    kp_id = task.get("knowledge_point_id")
    quiz_info = None
    if task["task_type"] == "QUIZ" and require_quiz_attempt:
        try:
            from services.quiz_service import list_attempts
            attempts = [a for a in list_attempts(user_id, task.get("subject_id"), limit=200)
                        if (not kp_id or a.get("knowledge_point_id") == kp_id)]
            if not attempts:
                raise LearningServiceError(
                    "该任务为测验任务，请先完成一次自测作答后再标记完成",
                    error_type="quiz_attempt_required")
            graded = [a for a in attempts if a.get("is_correct") is not None]
            correct = [a for a in graded if a.get("is_correct")]
            quiz_info = {
                "attempt_count": len(attempts),
                "graded_count": len(graded),
                "correct_count": len(correct),
                "passed": bool(graded) and len(correct) > 0,
            }
        except LearningServiceError:
            raise
        except Exception as e:
            logger.warning(f"检查测验作答失败（放行任务完成）: {e}")

    already = task["status"] == "COMPLETED"
    if not already:
        conn = _get_db()
        try:
            conn.execute(
                "UPDATE learning_tasks SET status='COMPLETED', completed_at=?, actual_minutes=? "
                "WHERE id=? AND status!='COMPLETED'",
                (_now(), actual_minutes, task_id))
            conn.commit()
        finally:
            conn.close()
        # 复习是双写的（review_tasks + learning_tasks）：只关后者会让前者永远待办
        try:
            from services.review_service import complete_review_for_source_task
            complete_review_for_source_task(user_id, task_id)
        except Exception as e:
            logger.warning(f"同步关闭复习任务失败（任务状态已保存）: {e}")
        # 002-C (N-05)：完成教师作业任务后重算有效 teacher_deadline
        if task.get("source") == "teacher_assignment" and task.get("subject_id"):
            try:
                from services import plan_adjustment
                plan_adjustment.sync_teacher_deadline_from_assignments(
                    task.get("user_id") or user_id, task["subject_id"]
                )
            except Exception as e:
                logger.warning(f"完成教师任务后同步截止日期失败（任务状态已保存）: {e}")

    # 记录学习行为（幂等：重复完成不重复计数；且不改变掌握度）
    behavior_recorded = False
    if not already:
        try:
            from services.learning_events import emit_event
            res = emit_event(
                event_type="plan_task_completed",
                idempotency_key=f"task_completed:{task_id}",
                user_id=user_id,
                subject_id=task.get("subject_id"),
                payload={
                    "task_id": task_id,
                    "knowledge_point": task.get("knowledge_point"),
                    "knowledge_point_id": kp_id,
                    "task_type": task["task_type"],
                    "actual_minutes": actual_minutes,
                    "source": task.get("source"),
                },
            )
            behavior_recorded = res.get("status") == "DONE" and not res.get("duplicated")
        except Exception as e:
            logger.warning(f"任务完成联动失败（任务状态已保存）: {e}")

    return {
        "task": get_task(task_id),
        "already_completed": already,
        "behavior_recorded": behavior_recorded,
        "quiz_info": quiz_info,
        "note": "任务完成只记录学习行为，掌握度仅由独立作答证据决定",
    }