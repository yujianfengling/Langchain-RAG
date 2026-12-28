# 17 阶段二、三返工批次 002-A 报告（权限隔离、诚实揭晓与定向作业闭环）

> 日期：2026-12-27  
> 基线：`master @ ca71bf1`（未提交，**禁止提交或推送**）  
> 状态：**002-A 开发与自验完成，待总指挥审阅**（不得视为二、三阶段已通过或已签收；未启动第四阶段）。  
> 范围依据：[第 16 号独立复验报告](16_PHASE23_INDEPENDENT_REVIEW.md) 指定的 7 项 P1（`P1-03`～`P1-09`）与 5 项关联 P2（`P2-01`、`P2-05`、`P2-06`、`P2-07`、`P2-12`），以及相关 `P2-14` 定向派发浏览器覆盖。

---

## 1. 逐项缺陷处理明细

| 编号 | 修改前复现结果 | 根因 | 修复方案 | 关键修改文件 | 修改后验证结果 | 证据路径 | 剩余风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **P1-03** 题目揭晓权限隔离 | 同班学生 B 调 `POST /api/quiz/reveal/{q_draft}` 返回 `200` 泄露 `"B"` / `"DRAFT_SECRET"` | `reveal_answer`、`generate_variant`、`list_questions_for_point`、`list_practice_questions` 仅校验学科读权限，忽略 `teaching.db` 作业绑定（`draft`/跨班/定向）与软删标记 | 在 `services/quiz_service.py` 新增统一服务端判定 `check_question_access` 及批量辅助 `_assignment_bindings_map` / `_filter_accessible_question_ids`：校验归属、学科读权限、软删状态及作业绑定（未绑定=允许个人练习/公开题库；绑定≥1 作业=任一 `published/closed` 且在班且目标含本人即允许；仅 `draft`/他班/非目标=403，零副作用）；`get_wrong_question_detail` 兼容历史已作答软删题 | `services/quiz_service.py`、`api/routes/quiz.py` | **已修复通过**（`test_p103_check_question_access_matrix_and_listings`） | `git_text_rework_002a/integration/junit.xml` | 已同步调整 2 处依赖旧宽松行为的历史测试夹具（见 §2） |
| **P1-04** 跨课程作答与提交权限 | 外班用户传本人 `subject_id` 调 `POST /api/tutor/practice/answer` 返回 `200` 并落库；`POST /api/quiz/answer` 无权限校验直接返回答案 `"A"` | `submit_attempt` 未校验 `subject_id == q["subject_id"]` 及题目访问权；`practice_answer` 把所有异常压成 `400` | `submit_attempt` 在任何幂等/任务/会话/DB 写入前强制调用 `check_question_access(..., action="answer")`；`api/routes/tutor.py` `practice_answer` 显式校验并按 `404/403/400/500` 映射 | `services/quiz_service.py`、`api/routes/quiz.py`、`api/routes/tutor.py` | **已修复通过**（`test_p104_cross_course_and_draft_submit_denied_zero_side_effects`，拒绝后零作答/掌握度/任务/事件副作用） | `git_text_rework_002a/integration/junit.xml` | `api/routes/agent.py` 复用 `submit_attempt`，自动继承该保护 |
| **P1-05** 揭晓记录写入失败导致诚实计分失效 | `emit_event` 抛 `db lock` 时仍返回 `"A"` 且 `has_revealed` 为 `false`；DB 读异常吞错返回 `False` | `reveal_answer` 使用两步 `PENDING`→`DONE` 且吞掉异常；`has_revealed` 仅查 `DONE` 且读异常 fail-open；`submit_attempt` 在写锁外读 `has_revealed` | `services/learning_events.py` 新增单连接单事务 `record_event_sync_done`（`INSERT ... ON CONFLICT DO UPDATE SET status='DONE'`）；`reveal_answer` 失败则拒绝返回答案（500）；`has_revealed` 查 `DONE/PENDING` 且读异常抛 `database_error`；`list_wrong_questions` 异常 fail-closed；`submit_attempt` 将判重/计次/`has_revealed`/落库包入 `BEGIN IMMEDIATE`（AI 判分留锁外） | `services/learning_events.py`、`services/quiz_service.py`、`api/routes/quiz.py` | **已修复通过**（重复幂等、写失败不泄答案、读失败不写 `independent`、并发揭晓+提交一致性全过） | `git_text_rework_002a/integration/junit.xml` | 无 |
| **P1-06** 非目标学生错误计入缺交 | 原边界 `test_p3_nonrecipient_profile` 失败：非目标生 C 的 `history` 含 `unanswered_count: [1]` | `student_profile_detail` 遍历全班 `published/closed` 作业，未检查 `assignment_targets_student`，且 `cls_pack` 用全班成员 | 按 `td.assignment_targets_student(a, student_id)` 过滤 `valid_assigns`；仅对命中的作业用定向 `scoped_members` 计算 `all_tids` 与 `class_rate` | `services/class_analytics.py` | **已修复通过**（原反例 `test_p3_nonrecipient_profile` PASS；浏览器 `D1`/`D3` 实机截图核验无缺交） | `boundaries_after/boundaries.xml`、`browser_targeted_2/shots/rw002a-04-teacher-profile-and-analytics.png` | 无 |
| **P1-07** 定向作业泄露其他学生信息 | 原边界 `test_p3_targeted_only_own_scope` 失败：学生 A 详情含学生 B ID | `assignment_service.assignment_for_student` 使用 `{**assignment}` 全量展开 | 改为显式学生安全白名单（移除 `target_student_ids`、`source_review_plan_id`、`created_by`），仅暴露安全布尔字段 `targeted` | `services/assignment_service.py` | **已修复通过**（原反例 `test_p3_targeted_only_own_scope` PASS；浏览器 `C1` 验证 A 的 API 无 B/C ID） | `boundaries_after/boundaries.xml`、`browser_targeted_2/e2e.log` | 无 |
| **P1-08** 空目标名单意外整班群发 | 传 `target_student_ids: []` 落库为 `null`，发布覆盖全班 2 人、`targeted: false` | `validate_target_students` 与 `_parse_target_student_ids` 将空数组折叠为 `None` | 明确区分 `None`（整班）、非空有效列表（定向）、`[]`/全空白（400 拒绝）、更新未传（`_UNSET` 保留原范围）；`PUT` 通过 `model_fields_set` 区分省略与显式 `null`；`publish`/`_publish_stats_batch`/`assignment_targets_student` 统一判 `is not None`（损坏 `"[]"` fail-closed） | `services/assignment_service.py`、`services/teaching_data.py`、`api/routes/teacher.py` | **已修复通过**（`test_p1_08_empty_target_student_ids_rejected_and_put_semantics`） | `git_text_rework_002a/integration/junit.xml` | 历史 DB 中 `NULL` 整班作业 100% 兼容 |
| **P1-09** 作业草稿更新非原子 | 原边界 `test_p3_invalid_update_is_atomic` 失败：返回 `400` 前 `question_ids` 已被改为 `[qalt]` | `update_assignment` 先调 `set_assignment_questions` 落库，再校验 `title` 与 `target_student_ids` | 全部参数先校验完再写入；新增 `td.update_assignment_atomic` 在单个 `BEGIN IMMEDIATE` SQLite 事务内原子更新 `assignments` 与 `assignment_questions`，异常回滚 | `services/assignment_service.py`、`services/teaching_data.py` | **已修复通过**（原反例 `test_p3_invalid_update_is_atomic` PASS；DB 异常回滚测试 PASS） | `boundaries_after/boundaries.xml`、`git_text_rework_002a/integration/junit.xml` | 无 |
| **P2-01** 补弱推荐误纳入非目标生或满分生 | 原边界 `test_p3_followup_scope[common]` 推荐 `['A','C']`、`[pretest]` 推荐 `['A','B','C']` | `generate_review_plan` 误传全班 `student_ids` 而非 `scoped_student_ids`，且 `pretest` 仅凭 `<2` 题就把满分生 B 拉入推荐 | 统一用 `effective_student_ids`；追踪失分/待评/未答优先题集合，排除 `full_score_students`；保护 `tb_raw` JSON 解析并切 `get_question_admin` 防脏出处崩坏 | `services/review_plan_service.py` | **已修复通过**（原反例 `[common]`/`[pretest]` 均 PASS；`test_p2_01` PASS） | `boundaries_after/boundaries.xml`、`git_text_rework_002a/integration/junit.xml` | `find_textbook_sources` 留待 002-B（`P1-02`） |
| **P2-05** 教材出处字段隐私与异常数据 | 嵌套 `answer` 被 `persist_questions` 写入；畸形 JSON `"{bad"` 使 `list_wrong_questions` 崩溃 | 无嵌套键白名单、学生端未校验 `teacher_only` 源文档、`to_public`/`list_wrong_questions` 直接 `json.loads` | 在 `services/learning_data.py` 新增 `sanitize_textbook_source`（安全 JSON 解析、白名单仅留 6 公开字段、200 字截断、保留 0/1 基契约、`check_visibility=True` 对非教师屏蔽 `teacher_only` 的 `m:`/`f:`/文件名，未登记离线摘录保留）；接入 `persist_questions`、`to_public`、`list_wrong_questions`、`learning_evidence` | `services/learning_data.py`、`services/quiz_service.py`、`services/learning_evidence.py` | **已修复通过**（`test_p205_sanitize_textbook_source_and_visibility_and_malformed_json`） | `git_text_rework_002a/integration/junit.xml` | `student_feedback.py` 经 `serialize_evidence_attempt` 自动生效；`teacher_grading.py` 仅教师可见；`to_public` 其余 JSON 列解析防护可后续按需补齐 |
| **P2-06** 班级分析定向范围、时间窗与重复任务 | 未来截止日作业在 `_task_completion` 返回 `0`；`question_wrong_students`/`assignment_list`/`compare_classes` 用全班名单；`learning_tasks` 无唯一索引 | 分析漏过 `scoped_student_ids`；`_task_completion` 硬用 `planned_date BETWEEN` 漏未来截止日作业；`create_teacher_task` 为 SELECT+INSERT | `question_wrong_students`、`_class_assignment_list_and_trends`、`compare_classes` 统一按作业目标学生收敛；`_task_completion` 增加 `OR (planned_date > ? AND COALESCE(substr(created_at,1,10),'') <= ?)`；`learning_service` 迁移去重并建部分唯一索引 `idx_unique_teacher_assignment_task` + `IntegrityError` 幂等回查 | `services/class_analytics.py`、`services/learning_service.py` | **已修复通过**（专项测试及 E2E `D2` 分母=1、DB 查验唯一索引已生效） | `git_text_rework_002a/integration/junit.xml`、`browser_targeted_2` DB 查验 | 无 |
| **P2-07** 补弱发布校验与孤儿草稿 | 目标生全部退班仍发布成功（0 任务）；`due_date` 非法时留下孤儿草稿 | `publish_review_plan_as_assignment` 先建草稿再由 `publish` 校验；`publish` 未拦截 0 目标与全失败 | `publish` 拦截 0 有效目标生（400，保留草稿）及全失败（保持草稿）；`publish_review_plan_as_assignment` 预校验 `due_date`/`estimated_minutes`/`qids`/有效目标生后再建草稿，若 `publish` 失败则调用 `td.delete_assignment_draft` 做跨库补偿清理；`api/routes/teacher.py` 返回诚实人数文案 | `services/assignment_service.py`、`services/teaching_data.py`、`services/review_plan_service.py`、`api/routes/teacher.py` | **已修复通过**（`test_p2_07_publish_validation_compensation_and_honest_message`） | `git_text_rework_002a/integration/junit.xml` | 跨库（`teaching.db` + `learning.db`）采用补偿清理而非 2PC：若 `publish` 在部分学生任务写入后才抛异常，已建 `learning.db` 任务可能需人工/重放收敛 |
| **P2-12** 发布弹窗勾选状态与空推荐列表 | 弹窗重渲染重置勾选；服务端返回 `[]` 时错误回退拉入 `observation_pretests` | `useEffect` 依赖 `[pubOpen, weakCandidates]`；判空条件 `serverList.length > 0`；Alert 恒写「每位学生」 | 用 `prevPubOpenRef` 仅在 `false→true` 初始化；改用 `Array.isArray(serverList)`（仅 `undefined/null` 兜底兼容旧方案）；Alert 文案按模式显示「已选定的 N 名目标学生」 | `frontend/src/components/Teacher/fusion/ReviewPlanPanel.tsx` | **已修复通过**（`npm run lint`/`build` 零告警；浏览器 `B1`/`B2` 修改标题与时长后勾选态与文案稳定保留） | `browser_targeted_2/shots/rw002a-01-targeted-modal-preserved.png` | 无 |
| **P2-14（定向部分）** E2E 盲区补齐 | 原 E2E 未验目标/非目标差异、弹窗保留、禁请求监听未挂教师页 | 测试脚本覆盖不足 | 新增 `scripts/e2e/e2e-rework-002a-targeted.cjs`（3 学生分层闭环 + API/UI 隔离 + 403 + 教师档案与分母=1 + 师生双端禁调 LLM 监听） | `scripts/e2e/e2e-rework-002a-targeted.cjs`（新增） | **已通过：21 PASS / 0 FAIL** | `browser_targeted_2/e2e.log`、`shots/rw002a-*.png` | 剩余 P2-14（真实 PDF/页面图、`excluded_count`、映射持久化与解绑）留待 002-B |

---

## 2. 既有测试夹具同步说明（按 AGENTS.md §7）

因 `P1-03`/`P1-04` 正式收紧了服务端题目访问与跨课作答权限，两处依赖旧宽松行为的测试夹具同步更新（**保留原业务断言意图，未降低任何断言标准**）：
1. `tests/test_teacher_student_fusion.py:241-248`：二班学生 `s4` 此前直接提交仅挂在一班作业下的 `q2`；改为先向二班发布含 `q2` 的合法作业并传 `source_task_id`，继续验证两班共同题对比。
2. `tests/test_teacher_grading.py:222-241`：非本课程学生 `student_b` 此前直接调 `submit_attempt` 造跨班作答记录；改为直接落库一条跨班历史作答，继续验证教师改判与明细查询的班级越界拦截。

---

## 3. 本轮实际验证结果（零在线模型调用、零正式库污染）

| 检查项 | 命令 / 范围 | 结果 | 证据路径 |
| --- | --- | --- | --- |
| 静态检查 | `venv\Scripts\python.exe -m ruff check .` | **PASS（0 告警）** | 命令输出 `All checks passed!` |
| 前端 Lint & 构建 | `npm.cmd run lint`（`--max-warnings 0`）& `npm.cmd run build` | **PASS（0 错 0 警）** | `task-165`（28.62s） |
| 集成后端回归（8 文件） | 3 个新专项 + `test_teacher_student_fusion` + `test_teacher_grading` + `test_phase2_error_clinic_and_scaffold` + `test_phase3_textbook_subgroup_mapping` + `test_knowledge_evidence_phase1` | **42 passed, 0 failed** | `E:\WORKBUDDY\Game\git_text_rework_002a\integration\junit.xml` |
| 既有相关后端回归（分组实跑） | Group A：`test_phase1_hardening`(35)、`test_teacher_api`(27)、`test_after_reveal_side_effects_rework`(6)、`test_profile_practice_selection`(23)、`test_assignment_attribution`(9)、`test_assignment_source_label`(3)、`test_trial_permission_guards`(33)、`test_question_bank`(4)；Group B：`test_teacher_module`(33) | **全部通过**（上述 2 个夹具调整项已在集成回归转绿） | Group A/B 任务日志 |
| Codex 原 8 项边界反例复跑 | 放行回环阻断外网，重跑 `test_boundaries.py` | **7 passed, 1 failed**（仅 `test_p2_five_excluded_count` 按预期失败，对应 002-B 的 `P1-01`） | `E:\WORKBUDDY\Game\git_text_rework_002a\boundaries_after\boundaries.xml` |
| 离线真实浏览器定向 E2E | `e2e-rework-002a-targeted.cjs`（socket 级阻断外网 + 禁用 `local_secrets.json`，`No model keys: 4`） | **21 PASS / 0 FAIL**（4 张截图人工核验通过） | `E:\WORKBUDDY\Game\git_text_rework_002a\browser_targeted_2\e2e.log`、`shots/` |
| 隔离数据库行级核查 | `teaching.db` `assignments` + `learning.db` `learning_tasks` + `idx_unique_teacher_assignment_task` | **PASS**（定向作业仅写目标生 A 1 行，B/C 为 0 行；唯一索引已建立） | `E:\WORKBUDDY\Game\git_text_rework_002a\audit_db.py` 输出 |
| 正式库防污染核查 | `data/`、`git_text_release/` | **零修改**（时间戳仍为 2026-12-26 17:06 / 2026-11-25 18:21） | PowerShell 实测 |

> 注：按总指挥指令，全仓 `pytest tests` 留到 **002-B** 集成完成后由主代理统一运行一次。本批次未发现新增严重缺陷。

---

## 4. 未提交文件清单

- 修改（16 个）：`api/routes/quiz.py`、`api/routes/teacher.py`、`api/routes/tutor.py`、`docs/integration/PROJECT_HANDOFF.md`、`frontend/src/components/Teacher/fusion/ReviewPlanPanel.tsx`、`services/assignment_service.py`、`services/class_analytics.py`、`services/learning_data.py`、`services/learning_events.py`、`services/learning_evidence.py`、`services/learning_service.py`、`services/quiz_service.py`、`services/review_plan_service.py`、`services/teaching_data.py`、`tests/test_teacher_grading.py`、`tests/test_teacher_student_fusion.py`
- 新增（6 个）：`docs/integration/16_PHASE23_INDEPENDENT_REVIEW.md`、`docs/integration/17_PHASE23_REWORK_A.md`、`scripts/e2e/e2e-rework-002a-targeted.cjs`、`tests/test_rework_002a_analytics_and_scope.py`、`tests/test_rework_002a_assignments_and_publish.py`、`tests/test_rework_002a_quiz_access_and_reveal.py`
- 构建产物：`frontend/dist` 已随 `npm run build` 更新（gitignore 未跟踪）。

---

## 5. 子代理分工与统计

> 注：本环境 `invoke_subagent` 仅提供 `inherit` / `flash_lite` / `flash` / `pro` 枚举，无 `provider` / `reasoning_effort` 参数，也不回传 Token / Credits / 费用明细，按约定记为「未公布／未确认」与「未知」。

| 子代理角色 | 会话 ID | 模型档位 | `reasoning_effort` | 负责缺陷 | 耗时 | 费用 / Token |
| --- | --- | --- | --- | --- | --- | --- |
| Group A: Quiz Auth & Reveal Fixer | `0fde9f57-b4cc-478b-add7-3f66a76c21a2` | `pro` | 未公布／未确认 | `P1-03`、`P1-04`、`P1-05`、`P2-05` | 10m37s | 未知 |
| Group B: Assignments & Publish Fixer | `3c86638c-dc6d-4b39-9079-608d6ed3000a` | `pro` | 未公布／未确认 | `P1-07`、`P1-08`、`P1-09`、`P2-01`、`P2-06` 去重、`P2-07` | 8m13s | 未知 |
| Group C: Analytics & UI Fixer | `d480bb11-0a74-4e2f-bf58-c38dcf3c3a12` | `flash` | 未公布／未确认 | `P1-06`、`P2-06` 分析与时间窗、`P2-12`、`P2-14` 定向 E2E | 4m36s | 未知 |

---

## 6. 留给 002-B 的待办

- **P1**：`P1-01`、`P1-02`、`P1-10`
- **P2**：`P2-02`、`P2-03`、`P2-04`、`P2-08`、`P2-09`、`P2-10`、`P2-11`、`P2-13`
- **P2-14 剩余浏览器覆盖**：真实上传 PDF/PPT + `page_index` 预览翻页、`excluded_count` 五处一致性、映射治理迁出公共图谱后的认领/解绑/刷新持久化。
- **是否具备进入 002-B 条件**：**具备**（待项目总指挥 Codex 审阅本批 002-A 成果后启动）。

---

## 7. 002-A.1 补充审查（总指挥 Codex 退回补修）

> 日期：2026-12-27　状态：**002-A.1 定向补修与自验完成，待总指挥审阅**（未进入 002-B，未提交或推送）。

### 7.1 两项风险核实结论

**两项数据一致性风险均真实存在**，并在修改前通过隔离旧库与故障注入测试直接复现（`E:\WORKBUDDY\Game\git_text_rework_002a1\red_db\pytest_red.log`：**10 failed, 2 passed**）：

1. **风险一：历史教师任务去重可能误删被关联任务**（`services/learning_service.py:_ensure_teacher_task_unique_index`）
   - **修改前复现**：
     - `test_dedupe_kept_candidate_empty_but_other_has_attempt`：FAIL（空候选 `t_a` 被保留，带真实 `quiz_attempts` 与 `attempt_scoring_points` 的 `t_b` 被删除）。
     - `test_dedupe_both_duplicates_have_distinct_attempts_preserves_both`：FAIL（两条各有不同真实作答的任务被静默删掉一条）。
     - `test_dedupe_preserves_refs_in_review_tasks_and_task_adjustments_and_plan_adjustments`：FAIL（`review_tasks` / `task_adjustments` / `plan_adjustments` / 教师改判 `quiz_attempts` 引用的 4 条候选全部被删除）。
     - `test_dedupe_db_error_mid_migration_rolls_back`：FAIL（`CREATE UNIQUE INDEX` 抛错后先前 `DELETE` 未回滚）。
     - `test_dedupe_idempotent_on_rerun`：FAIL（冲突保留库复跑仍删掉被引用的 `tb`）。
   - **全仓引用排查结果**：`learning_tasks.id` 引用分布在 `learning.db`（`task_adjustments.task_id`、`plan_adjustments.changes_json`）与 `learning_loop.db`（`quiz_attempts.source_task_id`、`review_tasks.source_task_id`、`learning_events.idempotency_key='task_completed:<id>'`）。
2. **风险二：跨库发布部分失败与恢复机制不完备**（`assignment_service.publish` / `review_plan_service.publish_review_plan_as_assignment`）
   - **修改前复现**：
     - `test_publish_partial_failure_second_student_does_not_mark_published`：FAIL（第 2 名失败后仍将作业标记为 `published`）。
     - `test_publish_mark_published_db_failure_cleans_up_new_tasks`：FAIL（`mark_assignment_published` 抛错后，`learning.db` 残留 3 个新建任务）。
     - `test_review_plan_publish_mark_plan_failure_recovers_on_retry`：FAIL（`mark_review_plan_published` 失败后重试创建了第二个重复作业）。
     - `test_publish_retry_after_partial_failure_succeeds_without_duplicates`：FAIL（首次部分失败未报错拦截）。
     - `test_publish_recovery_cleanup_failure_does_not_hide_error_or_expose_draft_task`：FAIL（未保护清理异常、未阻止删除仍有残留任务的草稿、学生任务视图未过滤指向 `draft`/缺失作业的异常任务）。

### 7.2 实际修复方案

1. **`services/learning_service.py`**：
   - 新增 `_collect_referenced_task_ids(conn, candidate_ids)`：统一核查 `task_adjustments`、`plan_adjustments`、`quiz_attempts`、`review_tasks`、`learning_events` 五处引用。
   - 重写 `_ensure_teacher_task_unique_index(conn)`：优先保留「已有引用」任务，其次 `COMPLETED`/最早时间/`id`；仅在 `BEGIN IMMEDIATE` 单事务内删除**零引用**重复候选，任意异常完整 `ROLLBACK`；若某组存在 ≥2 条被引用任务，全部保留、记录结构化冲突报告与 WARNING 并跳过创建唯一索引（绝不丢历史作答与正式成绩归属）。
   - `create_teacher_task` 改在 `BEGIN IMMEDIATE` 内先查后插（兼容 `getattr(conn, "in_transaction", False)`），即使旧库因历史冲突未建索引也不再新增重复。
   - 新增 `count_teacher_tasks_for_assignment` 与 `delete_orphan_teacher_tasks`（仅删 `TODO` 且零引用且属于指定 `assignment_id` / 本次新建 `task_ids` 的临时任务）。
   - `get_task_buckets` 批量核对 `teaching_data.get_assignment_statuses`，自动隐藏指向 `draft`/缺失作业的异常教师任务（不影响个人与自动复习任务）。
2. **`services/teaching_data.py`**：新增 `find_assignment_by_review_plan` 与 `get_assignment_statuses`。
3. **`services/assignment_service.py`**：`publish` 在任一学生任务创建/约束写入失败或 `mark_assignment_published` 失败时，均拒绝标记为 `published`（保持 `draft`），对本次新建的零引用临时任务执行最佳努力清理（清理异常仅记录告警并附注，不掩盖原始失败）并诚实抛出失败名单与计数。
4. **`services/review_plan_service.py`**：发布前通过 `find_assignment_by_review_plan` 检查关联作业——若已有 `published/closed` 作业直接补链恢复（零重复作业/任务），若已有 `draft` 作业则复用；`publish` 异常时仅在确认 `count_teacher_tasks_for_assignment == 0` 时删除草稿，否则保留草稿防悬空。
5. **既有夹具同步**：`tests/test_teacher_module.py:489-496`（`TestAssignmentFlow.test_kp_detail_is_class_scoped_and_latest_only`）中 B 班学生提交仅挂在 A 班作业下的 `qid`，按 `P1-03` 权限规则为 B 班补发合法同题作业，保留原下钻隔离与去重断言。

### 7.3 验证结果与证据路径

- **TDD 修改前（红）**：`tests/test_rework_002a1_dedupe_and_publish_recovery.py` → **10 failed, 2 passed**（`E:\WORKBUDDY\Game\git_text_rework_002a1\red_db\pytest_red.log`）。
- **静态检查**：`ruff check .` → **All checks passed!（0 告警）**。
- **修改后专项与关联回归**：
  - 首轮 8 文件（`E:\WORKBUDDY\Game\git_text_rework_002a1\green\junit.xml`）：**96 passed, 2 failed**（12 项新 002-A.1 全过；抓出 `_RaceConn.in_transaction` 与 `test_teacher_module.py:491` 旧宽松夹具 2 处问题）。
  - 修复后 3 文件复跑（`E:\WORKBUDDY\Game\git_text_rework_002a1\green2\junit.xml`）：`test_rework_002a1_dedupe_and_publish_recovery.py`（12/12）+ `test_rework_002a_assignments_and_publish.py`（6/6）+ `test_teacher_module.py`（33/33）→ **51 passed, 0 failed**。
- **离线真实浏览器定向冒烟**：`e2e-rework-002a-targeted.cjs`（socket 阻断外网、`No model keys: 4`）→ **21 PASS / 0 FAIL**（`E:\WORKBUDDY\Game\git_text_rework_002a1\browser_smoke\e2e.log`）。
- **迁移前后数据一致性**：无引用重复正常合并建索引；单侧有引用自动保留有引用行；双侧有引用全部保留并报冲突（零悬空 `source_task_id` / `review_tasks` / `task_adjustments` / `plan_adjustments`）；迁移报错完整回滚；重复启动幂等；个人任务不受影响。

### 7.4 剩余风险与 002-B 准入判断

- 跨库（`teaching.db` / `learning.db`）采用**幂等 + 补偿清理 + 读侧隐藏草稿/缺失作业任务**而非 2PC：若极罕见情况下清理失败，临时任务会在 DB 短暂残留，但学生不可见且重试可收敛。
- 若历史库确实存在 ≥2 条均带真实作答的重复教师任务，唯一索引会被安全跳过（不会丢数据），新并发写入仍由 `BEGIN IMMEDIATE` 先查后插兜底。
- **是否建议进入 002-B**：**建议进入 002-B**（待项目总指挥 Codex 审阅 002-A.1 后启动）。
