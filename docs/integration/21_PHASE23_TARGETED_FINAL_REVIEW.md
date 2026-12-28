# 21 第二、三阶段第 003-R 号定向独立复验报告

> 复验日期：2026-12-28  
> 复验对象：`E:\WORKBUDDY\Game\git_text` · `master @ ca71bf1`（保留 002-A、002-A.1、002-B、002-C 全部未提交成果）  
> 复验角色：独立验收负责人（**未修改任何产品实现或测试断言，未提交、未推送、未启动第四阶段；未重跑全仓测试及已通过的掌握度六场景；所有 Python 导入前均已将 `EDU_DATA_DIR` 指向独立隔离目录**）  
> 总结论：**`C. 驳回，仍有实质性阻断问题`**。002-C 的 `N-01`、`N-06`、`N-02`、`N-03`、`F-01`、`F-02` 及 `F-03` 主路径（上传→建索引→预览）均通过复验；**但独立复现确认总指挥新增指出的 `N-04` 仍为真实权限扩大与跨模块判断不一致（阻断项），且额外复现 `N-05` 在旧库存在人工 `teacher_deadline`（`manual_teacher_deadline IS NULL`）时会静默放松或清空约束（P2 兼容缺陷）**。另 `F-03` 真实浏览器**失败重试**路径尚未实跑。

---

## 1. Git 工作区与隔离环境核查

| 项目 | 实测结果 |
| --- | --- |
| 仓库根 / 分支 / HEAD | `E:/WORKBUDDY/Game/git_text` · `master...origin/master` · `ca71bf1` |
| 未提交成果 | 完整保留 002-A/A.1/B/C 全部 40 个 tracked 修改及 18 个 untracked 新增（本轮仅新增本报告并更新 `PROJECT_HANDOFF.md`，未改动任何产品/测试代码） |
| 正式 `data/` 与 `git_text_release/` | `data/teaching.db`（225,280 B，`2026/12/27 22:05:13`）与 `git_text_release/`（`2026/11/25 18:21:50`）**零写入** |
| 端口 `8131`–`8155` | 无残留监听进程 |
| 本轮隔离证据目录 | `E:\WORKBUDDY\Game\git_text_accept_003r\`（`n04_repro_data/`、`n04_repro_results.json`、`n05_legacy_data/`、`n05_legacy_result.json`、`pytest_targeted_data/`、`targeted_junit.xml`） |

---

## 2. 总指挥新增重点：`N-04` 异常定向名单跨模块复现

> 根因定位：`services/teaching_data.py:1134-1163` 的 `_parse_target_student_ids` 与 `assignment_targets_student` 仍将**损坏 JSON、JSON 字符串 `"null"`、非数组、纯空白字符串**折叠为 `None`（被视为**整班**），并将**混入非法成员的数组**（如 `["stu_a", 123, null, ""]`）强转/丢弃为 `["stu_a", "123"]`（与 `learning_service.resolve_assignment_target_scope` 的严格 fail-closed `([], True)` 语义冲突）。  
> 隔离复现脚本：`E:\WORKBUDDY\Game\git_text_accept_003r\repro_n04.py`（结果文件：`n04_repro_results.json`；环境：3 名在班学生 `stu_a`/`stu_b`/`stu_c`，作业 `due_date="2026-12-30"`，含 1 道绑定题）。

| 用例（`target_student_ids_json` 原文） | `td._parse` | `ls.resolve` | 教师 `publish` | `list_student_assignments` | `assignment_for_student` + 自动补建任务 + 同步截止日 | 迟入班 `materialize` (`stu_b`) | `quiz_service` `reveal` 鉴权 | 直接 `sync_teacher_deadline` | `publish_stats` (`targeted`, `count`) | `class_analytics` `scope` / `_task_completion` | `student/tasks` (`stu_b` 可见) | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1. 损坏 JSON `"{not_valid_json"` | `None` | `([], True)` | **整班发布 3 人** (`targeted=False`) | **A/B/C 全可见** | **A/B/C 全放行**, 各建 1 任务, 全写 `2026-12-30` | **新建 1 任务** | **A/B/C 全 True** | **A/B/C 全写 `2026-12-30`** | `(False, 3)` | `(True, [])` / `[0, 0]` | `False` | **未通过（BLOCKER）** |
| 2. JSON 字符串 `"null"` | `None` | `([], True)` | **整班发布 3 人** (`targeted=False`) | **A/B/C 全可见** | **A/B/C 全放行**, 各建 1 任务, 全写 `2026-12-30` | **新建 1 任务** | **A/B/C 全 True** | **A/B/C 全写 `2026-12-30`** | `(False, 3)` | `(True, [])` / `[0, 0]` | `False` | **未通过（BLOCKER）** |
| 3a. 非数组对象 `'{"stu_a": true}'` | `None` | `([], True)` | **整班发布 3 人** (`targeted=False`) | **A/B/C 全可见** | **A/B/C 全放行**, 各建 1 任务, 全写 `2026-12-30` | **新建 1 任务** | **A/B/C 全 True** | **A/B/C 全写 `2026-12-30`** | `(False, 3)` | `(True, [])` / `[0, 0]` | `False` | **未通过（BLOCKER）** |
| 3b. 非数组数字 `'123'` | `None` | `([], True)` | **整班发布 3 人** (`targeted=False`) | **A/B/C 全可见** | **A/B/C 全放行**, 各建 1 任务, 全写 `2026-12-30` | **新建 1 任务** | **A/B/C 全 True** | **A/B/C 全写 `2026-12-30`** | `(False, 3)` | `(True, [])` / `[0, 0]` | `False` | **未通过（BLOCKER）** |
| 3c. 纯空白字符串 `"   "` | `None` | `([], True)` | **整班发布 3 人** (`targeted=False`) | **A/B/C 全可见** | **A/B/C 全放行**, 各建 1 任务, 全写 `2026-12-30` | **新建 1 任务** | **A/B/C 全 True** | **A/B/C 全写 `2026-12-30`** | `(False, 3)` | `(True, [])` / `[0, 0]` | `False` | **未通过（BLOCKER）** |
| 4. 显式空数组 `"[]"` | `[]` | `([], True)` | 拒绝（400） | 全 False | 全 403，0 任务，无截止日 | 0 | 全 DENY | 全 `None` | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | 通过 |
| 5a. 混入非法成员 `'["stu_a", 123, null, ""]'` | **`["stu_a", "123"]`** | `([], True)` | **发布给 `stu_a`** (`count=1`) | **`stu_a=True`** | **`stu_a` 放行并建任务/写截止日** | 0 | **`stu_a=True`** | **`stu_a` 写 `2026-12-30`** | `(True, 1)` | **`(True, [])` / `[0, 0]`** | `False` | **未通过（跨模块分歧）** |
| 5b. 仅非法成员 `'[123, null, ""]'` | **`["123"]`** | `([], True)` | 拒绝（`123` 不在班） | 全 False | 全 403 | 0 | 全 DENY | 全 `None` | `(True, 0)` | `(True, [])` / `[0, 0]` | `False` | **未通过（潜在误授权：若存在 ID `"123"` 会被放行）** |
| 6. 合法历史 SQL `NULL` 整班 | `None` | `(None, False)` | 整班 3 人 (`targeted=False`) | A/B/C 全可见 | A/B/C 全放行 | 新建 1 任务 | A/B/C 全 True | A/B/C 全写 `2026-12-30` | `(False, 3)` | `(False, A/B/C)` / `[0, 1]` | `True` | 通过 |
| 7. 合法定向名单 `'["stu_a"]'` | `["stu_a"]` | `(["stu_a"], True)` | 仅 `stu_a` (`targeted=True`) | 仅 `stu_a` | 仅 `stu_a` 放行，B/C 403 | 0 | 仅 `stu_a` | 仅 `stu_a` | `(True, 1)` | `(True, ["stu_a"])` / `[0, 0]` | `False` | 通过 |

**关键影响面补充**：除 `assignment_service.publish` / `list_student_assignments` / `assignment_for_student` 外，代码核查与实跑还确认 `assignment_service._publish_stats_batch`、`assignment_service.materialize_published_tasks`、`assignment_service.close_assignment`、`assignment_service.complete_assignment_task`、`quiz_service._can_access_bindings`（`L618`，导致题目 `reveal` 越权）、`plan_adjustment.sync_teacher_deadline_from_assignments`（`L218`）全部间接依赖 `td._parse_target_student_ids` / `td.assignment_targets_student`。

**最小修复方向（供返工参考，本轮未改实现）**：将 `services/teaching_data.py:_parse_target_student_ids` 与 `assignment_targets_student` 统一对齐 `learning_service.resolve_assignment_target_scope` 严格语义（仅 SQL `NULL` 返回 `None` 整班；其余非法字符串/JSON `"null"`/非列表/空列表/非字符串或空白成员一律 fail-closed 返回 `[]`；并排查 `get_assignment`/`list_assignments`/`list_assignments_for_classes`/`quiz_service` 保持单一权威解析函数）。

---

## 3. 002-C 的 9 项缺陷定向复验结果

> 验证图例：**【本轮实跑】** 在 `git_text_accept_003r` 隔离目录实际执行；**【代码审查】** 核对当前工作区源码；**【历史复用】** 核对 `git_text_rework_002c` 留存产物与截图；**【未验证】** 尚无真实运行证据。

| 编号 | 本轮验证方式 | 核心核验结果 | 状态 |
| --- | --- | --- | --- |
| **N-01** | 【本轮实跑】`targeted_junit.xml`（`test_rework_002c_tasks_and_analytics` 16/16 + `test_rework_002b_extra_b_race` 4/4）+ 【代码审查】`learning_service.py`（`DELETE FROM learning_tasks` 命中 **0** 行）+ 【历史复用】`counterexamples_002c_results.json` | 教师任务已全面改为逻辑归档（`archived_at`/`archive_reason`），局部唯一索引升级为 `WHERE ... archived_at IS NULL`，旧库迁移幂等，跨库竞态零悬空引用，历史正式成绩经 `include_archived=True` 完整保留（`earned_score=2.0, score_rate=1.0`） | **通过** |
| **N-06** | 【本轮实跑】`test_n06_completion_rate_deduplicates_and_matches_publish_stats` + 【代码审查】`class_analytics.py:615-731` | `_task_completion` 按 `(student_id, assignment_id)` 去重：有活跃任务时仅按活跃任务 `all(status == 'COMPLETED')` 判定（与 `publish_stats` 一致）；无活跃任务但有被真实作答引用的归档任务计 1 项，无引用归档任务忽略 | **通过** |
| **N-02** | 【本轮实跑】`test_rework_002c_privacy_and_deadlines.py`（N-02 相关用例全过）+ 【代码审查】`learning_data.py:173-295`、`paper_builder.py:103-108`、`api/routes/quiz.py:166-176`、`quiz_service.py` | 学生作业列表/详情、`questions_by_turns`、`list_questions_for_point`、错题本 `list_wrong_questions` / `_build_item`、组卷预览 `preview_paper` → `build_preview` 均默认或显式传 `check_visibility=True` 与 `viewer_user_id`；`sanitize_textbook_source` 覆盖裸 `doc_id`、路径、旧字段、畸形容器与缺 `subject_id` fail-closed（注：`persist_questions` 为出题落库返回；`paper_builder.build_preview` 选题未按草稿/定向权限过滤属于既有问题，记入第四阶段） | **通过** |
| **N-03** | 【本轮实跑】`test_n03_student_tasks_all_buckets_and_restart_consistent` + 【代码审查】`api/routes/student.py:42-58`、`learning_service.py:995-1045` | `GET /api/student/tasks` 全 `bucket`（无参及 `today`/`todo`/`overdue`/`completed`）均走 `get_task_buckets`，回退分支 `list_tasks` 亦经 `_filter_visible_student_tasks`（直读 `target_student_ids_json` + `resolve_assignment_target_scope`）；重启后过滤一致 | **通过** |
| **N-04** | 【本轮实跑】`repro_n04.py`（10 形态 × 全链路）+ 【代码审查】`teaching_data.py:1134-1163` | 仅 `"[]"`、合法 SQL `NULL`、合法定向名单一致；**损坏 JSON、`"null"`、非数组、纯空白字符串在 `assignment_service` / `quiz_service` / `plan_adjustment` 全线 fail-open 扩大至整班，混入非法成员出现跨模块分歧** | **未通过（阻断）** |
| **N-05** | 【本轮实跑】`test_rework_002c_privacy_and_deadlines.py`（N-05 4 项全过）+ **新增旧库隔离复现 `n05_legacy_result.json`** + 【代码审查】`plan_adjustment.py:109-111,246-268` | 多作业不同截止日期、发布失败零残留、学生防延后保护及新库手工约束均通过；**但旧库存在 `teacher_deadline='2026-12-20'` 且升级后 `manual_teacher_deadline=NULL` 时：① 无活跃作业调 `sync_teacher_deadline_from_assignments` → `teacher_deadline` 被静默清空为 `null`；② 发布 `due_date='2026-12-29'` 较晚作业 → `teacher_deadline` 被静默推后为 `'2026-12-29'`** | **未通过（P2 兼容缺陷）** |
| **F-01** | 【代码审查】`App.tsx:89-95` + 【历史复用】`e2e-summary.json`（`S01`–`S08c`, `S10a`/`S10b`） | `/teacher` 固定 `routeKey = location.pathname`；复用 002-C 真实浏览器报告：首页进入、`④ 班级学情` 切换、F5 刷新保留 `section=analytics&classId=...`、缺 `days` 直达单次请求（`1/1/1`）、切天数不重建、前进后退、抽屉 2s 稳定及切班/切课清旧状态全部 PASS，0 `pageerror` | **通过（复用 002-C 实跑）** |
| **F-02** | 【历史复用】`e2e-summary.json`（`S09`）+ **目检截图** `09-qb-search-focus.png` | Enter 搜索后 `isActive=true, sameInput=true, samePage=true, qbSearchReqs=1`，截图可见搜索框保持焦点且筛选正常 | **通过（复用 002-C 实跑）** |
| **F-03** | 【代码审查】`MaterialsPanel.tsx:95-118,257-277,640-725` + 【历史复用】`e2e-summary.json`（`F03_1`–`F03_6`）+ **目检截图** `11`/`12`/`13` PNG | 动态 `accept` 含 `.pptx,.ppt,...`；上传 3 页 PPTX 显示待处理与「建立页面索引」按钮；建索引后显示 `成功（3 页）`；原页预览红/绿/蓝精准对应且首尾禁用正常。**失败重试**：UI 代码已实现 `failedPageFiles` 与 `重试` 按钮，但 **002-C 与 003-R 均未在真实浏览器上传损坏/失败 PPTX 实测失败重试闭环** | **主路径通过 / 失败重试未验证** |

---

## 4. 测试真实性与旧测试断言变更核查

1. **002-C 全量 JUnit（`git_text_rework_002c\full_pytest\full.xml`）**：
   - 原始 XML 属性：`tests="1442" errors="0" failures="1" skipped="7" time="474.181"`（1420 passed + 14 subtests + 1 failed + 7 skipped = 1442，口径真实）。
   - 唯一失败项：`tests.test_import_autobatch::test_cancel_does_not_auto_restart`（`AssertionError: 未在 30s 内产生 1 个 item`，`time="31.979s"`，并发 worker 下 CPU 争抢超时）。
   - 7 项 skipped 均为合理环境条件跳过（3 个真实 RAR 样本缺失、无随包 `models/`、本机已装 LibreOffice/Office 跳过不可用分支、缺真实 7z 原包）。
2. **唯一失败项复跑 JUnit（`git_text_rework_002c\full_pytest\rerun_autobatch.xml`）**：
   - `tests="1" errors="0" failures="0" skipped="0" time="3.346"`（testcase `time="2.941s"`）。**轻微报告出入记录**：第 20 号报告写为 `2.05s PASS`，实际 XML 为 testcase `2.941s` / suite `3.346s`，结论仍为 PASS。
3. **本轮独立小范围回归（`git_text_accept_003r\targeted_junit.xml`）**：
   - `pytest tests/test_rework_002c_tasks_and_analytics.py tests/test_rework_002c_privacy_and_deadlines.py tests/test_rework_002b_extra_b_race.py` → **`28 passed, 0 failed`（61.52s，隔离目录）**。
   - **未重复运行**：全仓 pytest、已通过的掌握度 6 场景浏览器 E2E。
4. **旧测试断言调整审计**：
   - `tests/test_teacher_grading.py:222-241`、`tests/test_teacher_module.py:489-496`、`tests/test_teacher_student_fusion.py:241-248`：合法夹具调整以适配 P1-03/04 跨课授权校验，原核心断言未削弱。
   - `tests/test_rework_002a_assignments_and_publish.py:451-467`、`tests/test_rework_002a1_dedupe_and_publish_recovery.py:307-318,753-757,1061-1064`、`tests/test_rework_002b_extra_b_race.py:232-248,306-322`：均符合 N-01「逻辑归档替代物理 DELETE」的新业务契约，且新增校验物理行保留、`archive_reason` 与 `rows_preserved is True`，未削弱数据完整性与并发安全断言。

---

## 5. 新发现与留待第四阶段项（不扩展本轮范围）

- **需阻断/返工修复（`002-D` 小修）**：
  1. **N-04（BLOCKER / P1）**：统一 `services/teaching_data.py:_parse_target_student_ids` 与 `assignment_targets_student` 严格对齐 `resolve_assignment_target_scope`（fail-closed），确保 `assignment_service` / `quiz_service` / `plan_adjustment` / `class_analytics` / `learning_service` 全链路对 7 类输入判断完全一致，并补充跨模块回归用例。
  2. **N-05（P2）**：旧库升级添加 `manual_teacher_deadline` 时，需兼容存量 `teacher_deadline`（例如迁移期回填或区分来源，避免无活跃作业或发布较晚作业时静默放松/清空历史人工教师截止约束），并补旧库升级单测。
  3. **F-03（未验证补齐）**：返工后在真实教师 UI 补充一次损坏 PPTX / 建索引失败 → 显示失败原因 → 点击「重试」的闭环验证。
- **记录至第四阶段（非阻断）**：
  - 既有：`F-04`（`list_my_courses` 非目标生计数）、`F-05`（`office_converter.cleanup`）、`N-07`（`teaching_data` 导入去副作用、`test_isolation_guard.py` `?immutable=1`）。
  - 本轮补充观察：`paper_builder.build_preview`（`:48`）选题未按草稿/定向权限过滤（涉及范围超出 N-02 教材元数据隐藏）；`quiz_service.persist_questions` 返回 `to_public` 未显式传 `check_visibility=True`（出题落库非学生查询入口）。

---

## 6. 最终结论

- **验收结论**：**`C. 驳回，仍有实质性阻断问题`**
- **是否建议正式签收第二、三阶段**：**否**（待修复 `N-04` 权限扩大与跨模块分歧、`N-05` 旧库人工教师截止兼容性，并补验 `F-03` 失败重试 UI 路径后，再做极小范围复核与签收）。
- **是否启动第四阶段**：**否**。完成后停止，等待项目总指挥 Codex 审阅。
