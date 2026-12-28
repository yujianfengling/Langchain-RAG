# 20 阶段二、三定向返工批次 002-C 报告

> 日期：2026-12-28 · 基线提交：`master @ ca71bf1`（未提交、未推送、未打标签）  
> 状态：**`002-C 开发及自验完成，待 003-R 定向独立复验`**（不得视为第二、三阶段已通过或已签收；未启动第四阶段；全程零付费外部模型调用）。  
> 依据：[第 19 号 003 独立复验报告](19_PHASE23_FINAL_REVIEW.md) 与总指挥 Codex 下达的 002-C 定向返工指令。

---

## 1. 9 项缺陷逐项修复状态

| 编号 | 级别 | 模块 | 根因 | 修复方案 | 修改文件 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| **N-01** | BLOCKER / P1 | A | `_ensure_teacher_task_unique_index` 与 `delete_orphan_teacher_tasks` 在 `_collect_referenced_task_ids` 返回后对 `learning_tasks` 执行物理 `DELETE`，跨库写入 `learning_loop.db.quiz_attempts.source_task_id` 会制造悬空引用 | 彻底取消教师任务物理 `DELETE`（全文件计数 `0`），改为逻辑归档（新增 `archived_at`、`archive_reason`）；唯一索引升级为 `WHERE source='teacher_assignment' AND assignment_id IS NOT NULL AND archived_at IS NULL`；`class_analytics` 成绩归属查询传 `include_archived=True` 保留历史作答与正式成绩 | `services/learning_service.py`、`services/class_analytics.py`、`services/assignment_service.py` | 已修复并自验 |
| **N-06** | P2（低） | A | `_task_completion` 按任务物理行数 `COUNT(*)`，双引用重复任务下与 `publish_stats.task_completed_count` 不一致 | 统一按去重后的 `(student_id, assignment_id)` 计分母：有活跃任务按活跃任务 `all(status == 'COMPLETED')` 判定（与 `publish_stats` 完全一致）；无活跃但存在被真实作答引用的归档任务仍计为 1 项并按其判定 | `services/class_analytics.py` | 已修复并自验 |
| **N-02** | P2 | B | `assignment_service`/`quiz_service`/`paper_builder` 部分学生入口调 `to_public` 未传 `check_visibility=True`；`sanitize_textbook_source` 漏拦裸 `doc_id`、路径 token 与畸形容器 | 强化 `sanitize_textbook_source`（缺失 `subject_id` / 畸形容器 fail-closed，覆盖裸 `doc_id`、`m:`/`f:`、`material_id`、路径/URL token、`course_materials` 多字段匹配）；全部学生入口默认 `check_visibility=True`；`preview_paper` 透传 `viewer_user_id` | `services/learning_data.py`、`services/quiz_service.py`、`services/paper_builder.py`、`services/assignment_service.py`、`api/routes/quiz.py` | 已修复并自验 |
| **N-03** | P2 | A | `GET /api/student/tasks?bucket=...` 直接调 `list_tasks`，绕过 `get_task_buckets` 的草稿/缺失/非目标作业过滤 | 新增统一过滤 `_filter_visible_student_tasks` 与 `resolve_assignment_target_scope`；`list_tasks` 与 `api/routes/student.py` 全 `bucket`（无参、`today`/`todo`/`overdue`/`completed`）统一过滤已归档、草稿、缺失、异常名单与非目标任务 | `services/learning_service.py`、`api/routes/student.py` | 已修复并自验 |
| **N-04** | P2 | A | `class_analytics.py:92,337` 使用真值判断而非 `is not None`，DB 损坏 `"[]"` / 脏 JSON 会 fail-open 扩大为整班 | 新增 `_load_assignment_target_raw_map` 直读 `target_student_ids_json` 原文并经 `resolve_assignment_target_scope` 严格解析：仅 SQL `NULL` 为整班，非空列表为定向，`[]`/损坏 JSON/非法成员一律 fail-closed | `services/class_analytics.py`、`services/learning_service.py` | 已修复并自验 |
| **N-05** | P2 | B | `plan_constraints.teacher_deadline` 拒绝更晚截止日的新作业，且定向发布失败清理任务时未回滚已写入的 `teacher_deadline` | 保留学生调用 `set_constraints` 不得推后 `teacher_deadline` 的保护规则；新增内部列 `manual_teacher_deadline` 与 `sync_teacher_deadline_from_assignments`（仅取当前在班、已发布、未全完成作业及手工截止的最早值）；发布落库成功后再同步，失败清理不污染约束；关闭与完成任务（含 `assignment_service` 与 `learning_service.complete_task`）自动重算 | `services/plan_adjustment.py`、`services/assignment_service.py`、`services/learning_service.py` | 已修复并自验 |
| **F-01** | P1（高） | C | `App.tsx:90-92` `/teacher` `routeKey` 含 `location.search`，且 URL 参数更新相互覆盖丢失 `section=analytics`，导致刷新跳回「① 班级」及双挂载 | `/teacher` 固定 `routeKey = location.pathname`；重写 `updateUrlParams` 基于实时 `window.location.search` 原子合并并稳引用；修复切 tab/天数覆盖参数；支持前进/后退；切课程/班级主动清理旧状态与抽屉 | `frontend/src/App.tsx`、`frontend/src/pages/TeacherPage.tsx`、`frontend/src/components/Teacher/AnalyticsPanel.tsx` | 已修复并自验 |
| **F-02** | P2 | C | 题库搜索按 Enter 写入 `qSearch` 时因 `routeKey` 重建导致整页卸载与输入框失焦、重复请求 | 随 F-01 稳定 `routeKey` 并在 `QuestionBankPanel.tsx` 跳过首屏冗余 `onFilterChange` 回写、同步 URL props | `frontend/src/components/Teacher/QuestionBankPanel.tsx`、`frontend/src/pages/TeacherPage.tsx` | 已修复并自验 |
| **F-03** | P2 | C | `MaterialsPanel.tsx` `accept` 缺 `.pptx/.ppt`，无页面索引建立按钮与状态展示 | 动态拉取 `/api/knowledge/capabilities` 同步 `accept`（含 `.pptx,.ppt,.pdf,.docx,.doc,.txt,.md,.xlsx,.xls,.csv,.jpg,.jpeg,.png,.webp`）；新增可发现的「建立页面索引」按钮、逐文件状态列（待处理/处理中/成功页数/失败原因与重试）、已就绪防无意义重复转换提示及 `TextbookPageDrawer` 原页预览（零付费视觉/模型调用） | `frontend/src/api/teacher.ts`、`frontend/src/components/Teacher/MaterialsPanel.tsx`、`frontend/src/pages/TeacherPage.tsx` | 已修复并自验 |

---

## 2. 原反例修改前后对比

| 编号 / 反例 | 修改前（003 证据 / 红测） | 修改后（002-C 复验） |
| --- | --- | --- |
| N-01 `_ensure_teacher_task_unique_index` 跨库竞态 | `removed=1, target_task_exists=false, DANGLING_REFERENCE_CREATED=true` | `removed=0, archived=1, rows_preserved=true, target_task_exists=true, DANGLING_REFERENCE_CREATED=false, in_student_todo=false`，`class_overview` 仍得 `earned_score=2.0, score_rate=1.0` |
| N-01 `delete_orphan_teacher_tasks` 跨库竞态 | `deleted=1, target_task_exists=false, DANGLING_REFERENCE_CREATED=true` | `deleted=0, archived=1, rows_preserved=true, target_task_exists=true, DANGLING_REFERENCE_CREATED=false, active_count_for_assignment=0`，`earned_score=2.0, score_rate=1.0` |
| N-03 `GET /api/student/tasks?bucket=todo/today` | 暴露草稿残留任务 | 无 `bucket` 与 `today`/`todo`/`overdue`/`completed` 全部 `exposed=false` |
| N-04 损坏 `target_student_ids_json`（`[]`、`{bad` 等） | 扩大为整班 3 人、`targeted=false` | `scoped_student_ids=[], targeted=true, target_student_ids=[]`（10 种异常形态全覆盖） |
| N-06 双引用重复任务完成率 | `_task_completion=(1, 2)` vs `publish_stats.task_completed_count=0` | `_task_completion=(0, 1)` 与 `publish_stats={"student_count": 1, "task_completed_count": 0}` 一致 |
| N-02 隐私泄露红测（`sub_b`） | 学生作业列表/详情、`get_question_public`/`paper_builder`、裸 `doc_id` 泄露 `teacher_only` | **8/8 PASS**（认证学生隐藏私有、保留公开；匿名 `viewer_user_id=None` fail-closed；教师端正常可见） |
| N-05 截止日期红测（`sub_b`） | 早后晚发布报 `TeachingError`；`[A, B]` 失败后 A 残留 `teacher_deadline='2026-12-29'` | **全部通过**（先早后晚/先晚后早可发布、失败零残留、关闭/完成自动重算、学生手工改晚仍被拒） |
| F-01/F-02 教师页入口与搜索 | 点击「④ 班级学情」丢 `section=analytics`，F5 回「① 班级」；缺 `days` 双挂载（12 请求）；搜索失焦 | 全部 10 项真实浏览器场景 PASS（单次请求、F5 保持、前进/后退、抽屉 2s 不消失、搜索保持焦点、定向勾选不重置、切课/切班清旧状态） |
| F-03 教师资料上传建索引 | `accept` 无 `.pptx/.ppt`，无建索引按钮 | 真实 UI 上传 3 页 PPTX → 待处理 → 点击「建立页面索引」→ 成功（3 页）→ 预览红/绿/蓝精准对应 |

---

## 3. 数据迁移方案与兼容性

- **`learning.db: learning_tasks`**：
  - 幂等新增可空列 `archived_at TEXT`、`archive_reason TEXT`（旧行默认 `NULL`，即活跃状态；`_ensure_archive_columns` 兼容存量库）。
  - 旧库已存在不含 `archived_at IS NULL` 的 `idx_unique_teacher_assignment_task` 时，通过 `sqlite_master` 检测并在 `BEGIN IMMEDIATE` 事务内安全重建为 `WHERE source='teacher_assignment' AND assignment_id IS NOT NULL AND archived_at IS NULL`；异常完整回滚，重复运行幂等。
  - 个人计划、自动复习任务、已完成历史任务不受影响。
  - 既有旧物理删除断言同步说明（未削弱任何数据完整性与业务断言，反而增加物理行保留与归档原因校验）：
    - `tests/test_rework_002a_assignments_and_publish.py:451-456`（加 `archived_at IS NULL` 并断言归档 2 行）
    - `tests/test_rework_002a1_dedupe_and_publish_recovery.py:307-318,753-756,1061-1064`（断言归档保留行及拦截 `UPDATE ... ARCHIVED_AT=`）
    - `tests/test_rework_002b_extra_b_race.py:232-246,306-322`（断言 `removed=0/deleted=0, archived=1, rows_preserved=True` 与 `archive_reason`）
- **`learning.db: plan_constraints`**：
  - 幂等新增可空列 `manual_teacher_deadline TEXT`（`get_constraints` 对外剔除此内部列，API 契约零变更）。
  - 存量 `teacher_deadline` 与学生 `deadline`/`daily_minutes`/`auto_adjust` 全部保留。
- **跨库兼容性**：`assignment_service._cleanup_new_tasks` 兼容读取 `cleanup.get("archived")`（回退 `deleted`）；`learning_service.delete_orphan_teacher_tasks` 返回 `{"deleted": 0, "archived": N, "skipped_referenced": [...], "rows_preserved": True}`。

---

## 4. 跨数据库并发一致性证据

- 隔离脚本与结果（未覆盖只读 003 证据）：
  - `E:\WORKBUDDY\Game\git_text_rework_002c\sub_a\verify_002c_counterexamples.py`
  - `E:\WORKBUDDY\Game\git_text_rework_002c\sub_a\counterexamples_002c_results.json`（冷启动复核 **5 PASS / 0 FAIL**）
- 在 `_collect_referenced_task_ids` 完成跨库查询并返回后、`UPDATE learning_tasks` 执行前，由子线程向 `learning_loop.db` 实际写入并提交有效 `quiz_attempts.source_task_id`：
  - `_ensure_teacher_task_unique_index` 与 `delete_orphan_teacher_tasks` 均确认：**0 物理删除、0 悬空引用**，目标任务行仍可按 `id` 查回（含 `archived_at`/`archive_reason`），归档任务不出现在学生待办，教师 `class_overview` 仍完整统计该笔得分（`earned_score=2.0, score_rate=1.0`），复跑迁移扫描并告警 `archived_referenced`。

---

## 5. 教师端路由及课件真实 UI 验收证据

- 前端静态检查与生产构建：`eslint --max-warnings 0` **0 error / 0 warning**；`tsc && vite build` **`✓ built in 21.69s`**。
- 真实浏览器验收脚本：`scripts/e2e/e2e-rework-002c-teacher-ui.cjs`（端口 `8151`，隔离目录 `E:\WORKBUDDY\Game\git_text_rework_002c\sub_c\data`，4 模型均 `has_api_key=false`，`0 pageerror`，`0` 违规模型请求）：
  - `S01`–`S10` 全通过：首页进入、`④ 班级学情` 切换、F5 刷新保持 `section=analytics&classId=...`、从「③ 作业」切换并刷新、**不含 `days` 直达单次请求（`courses=1, classes=1, analytics=1`）**、切「近 7 天」保持页签不重建、前进/后退、学生抽屉 2.2s 不消失/正常关闭/切班清旧数据、题库搜索按 Enter 保持焦点（`isActive=true, sameInput=true, samePage=true, qbSearchReqs=1`）、定向发布弹窗勾选不重置与切课清旧数据。
  - **F-03 真实 UI PPTX 上传→建索引→预览**：`<input accept>` 实测含 `.pptx,.ppt,...`；上传 `accept003_3pages.pptx` 显示「待处理」；点击 `[data-testid="btn-build-page-index"]` 后状态变为「成功（3 页）」；原页预览红/绿/蓝精准对应（像素采样 `89388` / `260183` / `63566`），首尾页按钮禁用边界正常。
- 截图与报告：`E:\WORKBUDDY\Game\git_text_rework_002c\sub_c\shots\`（`e2e-summary.json` 及 13 张 PNG，已目检关键 4 张 `11-pptx-uploaded-pending.png`、`12-pptx-page-index-ready.png`、`13-pptx-preview-page1-red.png`、`09-qb-search-focus.png`）。端口 `8151` 已停服清理。

---

## 6. P1-02 证据纠偏

- 核查对象：003 报告中 `sub1_core/repro_003_results.json` 的 `P1-02_page_base_contracts: ok=false`（原 003 证据目录只读未改）。
- 独立核实结果（`E:\WORKBUDDY\Game\git_text_rework_002c\p1_02_check\p102_correction.json`）：
  - **根因为测试夹具不完整，非产品缺陷**：`verify_repro_003.py` 仅向 `page_index.db` 插入 `pages` 行，未同步插入真实 `build_document_page_index` 会写入的 `doc_state` 行。
  - 对照实测：缺 `doc_state` 时 `list_course_page_index_pages` 返回 `0` 份文档；补齐 `doc_state` 后返回 `1` 份文档，三项断言全绿（`p1_ok=True, qb_ok=True, rp_ok=True, overall_ok=True`：`qb=[(0, 1), (1, 2)]`、`lp=[(1, True, True), (2, False, True)]`、`rp_hits=[(0, 1, True), (1, 2, True)]`）。

---

## 7. 检查、新增测试、关联回归与全量结果

| 检查项 | 结果 | 证据路径 |
| --- | --- | --- |
| 全仓 `ruff check .` | **All checks passed!**（0 错误 / 0 告警） | 主代理实跑输出 |
| 前端 `lint` & `build` | **0 error / 0 warning**，`built in 21.69s` | Module C 实跑输出 |
| 模块 A 专项及关联回归 | **35 passed, 0 failed**（`test_rework_002c_tasks_and_analytics` 16/16 + `002a1` + `002b_extra_b_race` + `002a_analytics_and_scope`） | `git_text_rework_002c\sub_a\regression_final.xml` |
| 模块 B 专项及关联回归 | **8/8 passed**（专项）；联合回归 **114 passed**（另 4 项为同步前旧物理删除断言与已修正的匿名用例断言） | `git_text_rework_002c\sub_b\{final_002c_junit,verify_junit}.xml` |
| 主代理整合定向回归（`task-142`） | **30 passed, 0 failed**（`002a_assignments_and_publish` + `002c_tasks_and_analytics` + `002c_privacy_and_deadlines`） | `task-142.log` |
| 全仓 `pytest tests -n 4`（首次，仅跑一次） | **`1420 passed, 1 failed, 7 skipped, 8 warnings, 14 subtests passed`**（`474.24s`；全部 002-A/A.1/B/C 用例 100% 通过） | `git_text_rework_002c\full_pytest\full.xml` |
| 全仓唯一超时项串行单跑复验 | `tests/test_import_autobatch.py::test_cancel_does_not_auto_restart`（并行 CPU 争抢 30s 超时）→ **`2.05s PASS`** | `git_text_rework_002c\full_pytest\rerun_autobatch.xml` |
| 真实浏览器 UI E2E（模块 C） | `e2e-rework-002c-teacher-ui.cjs`：**S01–S10 + F-03 全通过**，零报错 | `git_text_rework_002c\sub_c\shots\e2e-summary.json` |

---

## 8. 剩余风险与留待第四阶段项（按范围控制未动）

- **留待第四阶段**：`F-04`（`list_my_courses` 非目标生课程卡片计数过滤）、`F-05`（`office_converter.cleanup` 临时 PDF 清理）、`N-07`（`teaching_data.py:335` 导入期 `_init_db()` 副作用、`test_isolation_guard.py:39` `?immutable=1`）。
- **低风险观察**：`services/learning_data.py:675` `_TASK_COLUMNS` 未同步登记 `archived_at`/`archive_reason`（当前 `learning_service._ensure_archive_columns` 已保证所有 `learning_service` 入口幂等升级）；`services/teaching_data.py:1134` `_parse_target_student_ids` 仍折叠损坏 JSON 为 `None`（当前 `class_analytics` 与 `learning_service` 已直读原文 fail-closed）；`tests/test_rework_002b_page_index_and_static.py:424` `_FailCleanupConn` 可顺带补拦 `UPDATE ... ARCHIVED_AT=`。
- **未重复运行项**：未受到影响的掌握度 6 场景浏览器 E2E 未重复执行（003 已 1,186/1,186 全通过）。

---

## 9. Git 工作区与正式库状态

- 分支：`master...origin/master`，HEAD：`ca71bf1`（未提交、未推送、未打标签）。
- 已跟踪修改：**40 个**文件（较 003 结束增加 8 个：`api/routes/student.py`、`frontend/src/App.tsx`、`frontend/src/components/Teacher/{AnalyticsPanel,MaterialsPanel,QuestionBankPanel}.tsx`、`frontend/src/pages/TeacherPage.tsx`、`services/{paper_builder,plan_adjustment}.py`）。
- 新增未跟踪：**18 个**文件（较 003 结束增加 4 个：`docs/integration/20_PHASE23_REWORK_C.md`、`scripts/e2e/e2e-rework-002c-teacher-ui.cjs`、`tests/test_rework_002c_{privacy_and_deadlines,tasks_and_analytics}.py`）。
- 正式 `data/` 与 `git_text_release/`：`data/` 下全部 `.db` 时间戳与 002-C 开始前完全一致（`teaching.db` 仍为 003 留下的 `2026/12/27 22:05:13`），`git_text_release/` 仍为 `2026/11/25 18:21:50`，**002-C 零写入**。端口 `8131`–`8155` 无残留进程。

---

## 10. 代理分工、模型、耗时与费用统计

> 注：本环境 `invoke_subagent` 仅公布 `inherit` / `flash_lite` / `flash` / `pro` 档位，不提供 `provider` / `reasoning_effort` 参数，也未回传精确 Token / Credits 明细，按约定记录为「未公布／未确认」与「未知」。

| 代理角色 | 会话 ID | 委派模型 | `reasoning_effort` | 职责 | 备注 | Token / 费用 |
| --- | --- | --- | --- | --- | --- | --- |
| Module A Data Consistency Fixer | `0c8f3c88-e7fa-4c4c-81ac-a175f544f5e3` | `pro` | 未公布／未确认 | `N-01`、`N-03`、`N-04`、`N-06` 及专项/并发反例 | 12/27 遇 429，12/28 恢复续跑完成 | 未知 |
| Module B Privacy & Deadline Fixer | `8be6767b-1752-4639-a7f1-a0bce10b096a` | `pro` | 未公布／未确认 | `N-02`、`N-05` 及专项回归 | 12/27 遇 429，12/28 恢复续跑完成 | 未知 |
| Module C Teacher UI Fixer | `dcbe1c40-8bc9-4cc2-9df8-f9d00e3872e5` | `flash` | 未公布／未确认 | `F-01`、`F-02`、`F-03`、`lint`/`build` 及真实 UI E2E | 12/27 遇 429，12/28 恢复续跑完成 | 未知 |
| 主代理 | 当前主会话 | 主代理默认 | 未公布／未确认 | 统筹文件分配、P1-02 纠偏、跨模块整合、`ruff`、单次全仓 `pytest -n 4` 与超时串行复核、截图目检、报告与交接 | 全程 | 未知 |
