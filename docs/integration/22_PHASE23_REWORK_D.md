# 22 第二、三阶段收尾修复批次 002-D 报告

> 日期：2026-12-28 · 基线提交：`master @ ca71bf1`（未提交、未推送、未打标签）  
> 状态：**`002-D 收尾修复完成，待最终签收复核`**（不得视为第二、三阶段已正式签收；未启动第四阶段；全程零付费外部模型调用）。  
> 依据：[第 21 号 `003-R` 定向独立复验报告](21_PHASE23_TARGETED_FINAL_REVIEW.md) 与项目总指挥 Codex 下达的 `002-D` 收尾修复指令。  
> 原始证据目录 `E:\WORKBUDDY\Game\git_text_accept_003r\` **只读未覆盖**；本轮全部证据落盘于 `E:\WORKBUDDY\Game\git_text_rework_002d\`。

---

## 1. `N-04`：统一定向作业权限判定（全链路修复 + 反例矩阵）

### 1.1 修复方案（单一权威纯函数模块）
- 新增无数据库/无循环导入副作用的纯函数模块：[services/assignment_scope.py](../../services/assignment_scope.py)，明确区分两类契约：
  - **DB 读取 `parse_target_scope_raw`**：仅合法历史 SQL `NULL` → `(None, False)`（整班）；合法非空字符串数组去重保序 → `(ids, True)`；空数组 `[]`、损坏 JSON、JSON 字面量 `"null"`、对象/数字/字符串/布尔等非数组、纯空白字符串、混入非法类型（数字/布尔/null/容器）或空白成员 → **`([], True)`（fail-closed）**。
  - **API 写入 `validate_target_student_ids_input`**：保留 `None`（合法整班发布契约）；非列表/集合、空集合、混入非字符串（含数字/布尔/null）或空白项一律抛 `ValueError`（由上层转为 `400 invalid_request`），绝不强转或静默丢弃。
  - **归属判断 `is_student_in_scope` / `assignment_targets_student`**：优先直读原始 `target_student_ids_json`，严格 fail-closed。
- 全链路统一接线：
  - `services/teaching_data.py`：`_parse_target_student_ids` 与 `assignment_targets_student` 委派至 `assignment_scope`。
  - `services/assignment_service.py`：`validate_target_students` 委派至 `validate_target_student_ids_input`（`publish`、`list_student_assignments`、`assignment_for_student`、`materialize_published_tasks`、`close_assignment`、`complete_assignment_task`、`_publish_stats_batch` 全链路生效）。
  - `services/learning_service.py`：`resolve_assignment_target_scope` 委派至 `parse_target_scope_raw`（`list_tasks` / `get_task_buckets` 全 `bucket` 一致）。
  - `services/class_analytics.py`：`_resolve_assignment_scope` / `_targets_student` 委派至 `assignment_scope`。
  - `services/quiz_service.py`（`_can_access_bindings`）、`services/plan_adjustment.py`（`sync_teacher_deadline_from_assignments`）、`services/review_plan_service.py`（复用草稿比较）均自动消费同一严格解析语义。

### 1.2 复用 `003-R` 原 `repro_n04.py` 隔离复跑矩阵
证据：`git_text_rework_002d\n04_002d_results.json`（复跑自只读 `repro_n04.py`，红测 → 修复 → 绿测）。

| 用例（`target_student_ids_json`） | `td._parse` | `ls.resolve` | `publish` | 学生列表 | 学生详情 / 自动建任务 / 同步截止日 | `quiz` `reveal` | `publish_stats` | `class_analytics` `scope` / 完成率 | `student/tasks` (`stu_b`) | 一致性 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1. 损坏 JSON `"{not_valid_json"` | `[]` | `([], True)` | 拒绝 | 全 `False` | 全 403 / 0 / `None` | 全 DENY | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **完全一致** |
| 2. JSON 字符串 `"null"` | `[]` | `([], True)` | 拒绝 | 全 `False` | 全 403 / 0 / `None` | 全 DENY | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **完全一致** |
| 3a. 非数组对象 `'{"stu_a": true}'` | `[]` | `([], True)` | 拒绝 | 全 `False` | 全 403 / 0 / `None` | 全 DENY | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **完全一致** |
| 3b. 非数组数字 `'123'` | `[]` | `([], True)` | 拒绝 | 全 `False` | 全 403 / 0 / `None` | 全 DENY | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **完全一致** |
| 3c. 纯空白字符串 `"   "` | `[]` | `([], True)` | 拒绝 | 全 `False` | 全 403 / 0 / `None` | 全 DENY | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **完全一致** |
| 4. 显式空数组 `"[]"` | `[]` | `([], True)` | 拒绝 | 全 `False` | 全 403 / 0 / `None` | 全 DENY | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **完全一致** |
| 5a. 混入非法成员 `'["stu_a", 123, null, ""]'` | `[]` | `([], True)` | 拒绝 | 全 `False` | 全 403 / 0 / `None` | 全 DENY | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **完全一致** |
| 5b. 仅非法成员 `'[123, null, ""]'` | `[]` | `([], True)` | 拒绝 | 全 `False` | 全 403 / 0 / `None` | 全 DENY | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **完全一致** |
| 6. 合法历史 SQL `NULL` 整班 | `None` | `(None, False)` | 整班 3 人 | 全 `True` | 全放行 / 1 / `2026-12-30` | 全 `True` | `(False, 3)` | `(False, A/B/C)` / `[0, 1]` | `True` | **完全一致** |
| 7. 合法定向 `'["stu_a"]'` | `["stu_a"]` | `(["stu_a"], True)` | 仅 `stu_a` | 仅 `stu_a` | 仅 `stu_a` 放行，B/C 403 | 仅 `stu_a` | `(True, 1)` | `(True, ["stu_a"])` / `[0, 0]` | `False` | **完全一致** |

---

## 2. `N-05`：旧库人工教师截止日期兼容迁移

### 2.1 迁移策略（[services/plan_adjustment.py](../../services/plan_adjustment.py)）
- `plan_constraints` 幂等新增内部列 `teacher_deadline_origin TEXT`（`get_constraints` 对外剔除 `manual_teacher_deadline` 与 `teacher_deadline_origin`，API 契约零变更）。
- 仅对存量/部分迁移行（`teacher_deadline IS NOT NULL AND manual_teacher_deadline IS NULL AND teacher_deadline_origin IS NULL`）做一次性来源分类（`_classify_legacy_constraint_row`），并提供显式幂等入口 `migrate_legacy_teacher_deadlines()`：
  1. 若 `teacher_deadline` **精确匹配**该生所在班级、该学科任一已发布/已关闭作业的 `due_date` → 标记 `'assignment_sync'`（保持 `manual_teacher_deadline=NULL`，作业关闭/完成后正常释放）。
  2. 否则（无匹配作业、`teaching.db` 不存在或来源不可区分）→ **保守兼容**回填 `manual_teacher_deadline = teacher_deadline` 并标记 `'legacy_manual'`，绝不静默清空或放宽历史教师约束。
  3. 若读取 `teaching.db` 发生瞬时异常 → 保持 `origin=NULL` 并以原 `teacher_deadline` 作为当次下界保护（不固化、不清空）。
- 新写入规则：`set_constraints(..., teacher_deadline=...)` 写入 `'manual'`；`sync_teacher_deadline_from_assignments` 保留学生个人 `deadline`/`daily_minutes`/`auto_adjust`，继续支持多作业先早后晚、先晚后早与学生防延后保护。

### 2.2 实际验证结果
- 复跑原 `003-R` 旧库反例（`git_text_rework_002d\n05_002d_results.json`）：
  - `before`: `"2026-12-20"`
  - `after_sync_with_no_active_assignment`: **`"2026-12-20"`**（`manual_teacher_deadline="2026-12-20"`, `teacher_deadline_origin="legacy_manual"`）
  - `after_publish_later_assignment_2026_12_29`: **`"2026-12-20"`**
  - 重复迁移 `repeat_migrate`: `{"scanned": 0, "assignment_sync": 0, "legacy_manual": 0, "deferred": 0}`（完全幂等）。
- 正式回归用例（`test_rework_002d_scope_deadline_paper.py`）：
  - 旧库人工约束保留 + 发布较早作业收紧 + 关闭后恢复至 `2026-12-20`（不清空）+ 重复同步幂等：**PASS**。
  - 旧库精确匹配作业截止日 `2026-12-25` 分类为 `'assignment_sync'` + 关闭作业后正常释放为 `None` + 保留个人 `deadline`/`daily_minutes`/`auto_adjust`：**PASS**。

---

## 3. 组卷预览与 Word 答案导出权限核查与修复

### 3.1 核查结论（确认两处真实权限缺陷，均已在服务端修复）
1. **`POST /api/quiz/paper/export` & `paper_builder.export_docx`**：原路由仅校验 `require_subject_read`，在班学生可直接下载含完整 `reference_answer`/`explanation` 的 Word 试卷；`export_docx` 也未做服务端角色/归属校验。
   - 修复：在 `paper_builder.py` 新增 `_assert_can_export_answer_key(subject_id, viewer_user_id)`，并在 `api/routes/quiz.py:179-203` 始终传入 `viewer_user_id=user_id`（拒绝抛 `PermissionError` → HTTP `403`）：
     - `owned` 课程学科：仅授课教师或管理员；
     - `personal` 个人学科：仅创建者或管理员；
     - `legacy` 历史公共学科：仅教师或管理员。
2. **`paper_builder.build_preview`**：原逻辑查询学科下全部未删题目，未过滤草稿作业题与未指派定向题。
   - 修复：传入 `viewer_user_id` 时复用 `quiz_service._filter_accessible_question_ids` 严格过滤 `rows`（排除草稿题、未指派定向题与已软删题，同时同步收紧 `coverage`/`available_count`），并保持 `to_public(..., check_visibility=True)` 隐藏 `teacher_only` 教材信息。未传 `viewer_user_id` 的旧匿名单元测试兼容保留（且其 `textbook_source` 为 `None`）。

### 3.2 回归验证
`test_paper_preview_and_export_authorization`（PASS）：覆盖授课教师预览+导出含参考答案、非本课教师双 `403`、学生 B 预览排除草稿/定向 A/已删/`teacher_only`、学生 A 预览含公开自由题+定向 A、学生在课程学科与历史公共学科导出 DOCX 均 `403`（含直调服务层抛 `PermissionError`）。

---

## 4. `F-03`：真实教师 UI PPT 索引失败重试与损坏 PPTX 验收

- 验收期间顺带捕获并修复 **1 处真实边界缺陷**：非 OOXML 伪造文本 `.pptx`（`corrupt_bad.pptx`，60 B）此前绕过校验直接交给 LibreOffice，被 Writer 误导入为 1 页 PDF 并显示「成功（1 页）」。已在 [services/page_index.py](../../services/page_index.py) `.pptx` 转换前补充 `zipfile` + `[Content_Types].xml` / `ppt/presentation.xml` 结构校验。
- 真实浏览器验收（Edge + Playwright，端口 `8157`，隔离目录 `git_text_rework_002d\f03_data`，报告 `f03_shots\f03-retry-summary.json`）：
  - **`A1`–`B4` PASS**：上传真实 3 页彩色 PPTX → 待处理 → 模拟首次 `/pages/build` 临时 `503` 失败 → 界面显示红色告警与行内 `失败 / 重试` 及明确原因 `临时转换失败：LibreOffice 进程繁忙，请稍后重试` → 解除拦截点击 **`重试`** → 真实 LibreOffice 转换成功（`成功（3 页）`）→ 原页预览第 1 页红图精准对应（`red=89388, green=0, blue=0`）。
  - **`C1`–`C2` PASS**：上传永久损坏 `corrupt_bad.pptx` → 点击「建页」→ **无无限重试**（`buildCalls=1`）→ 等待 `PAGE_QUEUE_GRACE_MS`（6s）后明确显示 **`失败 / 重试`** 及原因 `页面索引未生成（可能缺少转换组件、文件损坏或无有效页面）`，无虚假成功，`原页预览` 禁用。
  - **`Z1`–`Z2` PASS**：`0 pageerror`，`0` 违规模型请求，`buildRequestsCount=3`。
- 已目检 4 张截图：`f03_01_temp_failure_retry_visible.png`、`f03_02_retry_succeeded.png`、`f03_03_preview_page1_red.png`、`f03_04_corrupt_pptx_error.png`。端口 `8157` 已停服清理。

---

## 5. 检查、专项测试与关联回归结果

| 检查项 | 结果 | 证据路径 |
| --- | --- | --- |
| 全仓 `ruff check` | **All checks passed!**（0 错误 / 0 告警） | 终端实跑输出（`.audit-venv` ruff） |
| `002-D` 红测（修复前） | 12/14 FAIL（如实复现 N-04 / N-05 / 组卷权限缺陷） | `task-154` |
| `002-D` 专项 + 9 份关联回归 pytest | **`106 passed, 0 failed, 0 skipped`**（`139.124s`） | `git_text_rework_002d\rework_002d_junit.xml` |
| `page_index` 关联回归 pytest | **`8 passed, 0 failed`** | `tests/test_rework_002b_page_index_and_static.py` |
| `003-R` 原 `repro_n04.py` 复跑 | **10/10 场景全链路一致** | `git_text_rework_002d\n04_002d_results.json` |
| `003-R` 原 `N-05` 旧库复跑 | **保留 `2026-12-20` + 重复迁移幂等** | `git_text_rework_002d\n05_002d_results.json` |
| `F-03` 真实 UI 失败重试 + 损坏 PPTX | **全部 9 项断言 PASS** | `git_text_rework_002d\f03_shots\f03-retry-summary.json` |

> 本轮未修改任何前端文件，故未重跑前端 lint/build；按指令未重跑全仓 pytest 及已通过的掌握度六场景。

---

## 6. 未解决风险与留待第四阶段项

- **本轮新增非阻断观察（记录至第四阶段）**：`corrupt_bad.pptx` 上传后知识库构建虽在日志跳过该损坏文件，但 `course_materials.status` 与顶部横幅仍显示 `已就绪 / 已收录 2 份文档`（不影响 `page_index` 失败重试，但建议第四阶段同步修正资料状态回填）。
- **既有留待第四阶段项**：`F-04`（`list_my_courses` 非目标生计数）、`F-05`（`office_converter.cleanup`）、`N-07`（`teaching_data` 导入去副作用、`test_isolation_guard.py` `?immutable=1`）、`office_converter.py` 跨进程文件锁、`tests/conftest.py` 事件循环。
- **未验证项**：未重跑全仓 pytest（留待最终集成验收统一决定）；未验证旧版二进制 `.ppt` 伪造损坏文件的头校验（本轮按最小风险原则仅收紧 `.pptx` OOXML 校验）。

---

## 7. Git 工作区与正式库状态

- 分支：`master...origin/master`，HEAD：`ca71bf1`（未提交、未推送、未打标签）。
- 已跟踪修改：**40 个**文件（完整保留 002-A/A.1/B/C 全部成果；本轮仅修改其中 `api/routes/quiz.py`、`services/{assignment_service,class_analytics,learning_service,page_index,paper_builder,plan_adjustment,teaching_data}.py` 与 `docs/integration/PROJECT_HANDOFF.md`）。
- 未跟踪新增：**22 个**文件（较 003-R 结束增加 3 个：`services/assignment_scope.py`、`tests/test_rework_002d_scope_deadline_paper.py`、`docs/integration/22_PHASE23_REWORK_D.md`）。
- 正式 `data/teaching.db` 仍为 `2026/12/27 22:05:13`（225,280 B），`git_text_release/` 仍为 `2026/11/25 18:21:50`，`git_text_accept_003r/` 只读未改。无残留监听端口。

---

## 8. 模型分工、耗时与费用统计

> 本轮改动集中且高度耦合，由**当前主代理**直接完成（未拆分额外子代理，避免上下文往返与多写冲突）。Exact Token / Credits 明细与服务端 `reasoning_effort` 未对工具暴露，记为「未知 / 未公布」。

| 角色 | 模型 / 档位 | 职责 | 耗时 | Token / 费用 |
| --- | --- | --- | --- | --- |
| 开发主代理 | 当前会话默认（Gemini Helium） / `reasoning_effort` 未公布 | `N-04` 单一权威模块提取与接线、`N-05` 旧库迁移方案、组卷预览/导出权限修复、`F-03` 损坏 `.pptx` 校验与真实 UI 验收、红/绿测试、关联回归、`ruff`、报告与交接 | 约 10m（pytest 139s + E2E ~35s + 其余并行） | 未知 |
