# 19 第二、三阶段第 003 号独立复验报告

> 复验日期：2026-12-27  
> 复验对象：`E:\WORKBUDDY\Game\git_text` · `master @ ca71bf1`（含 002-A、002-A.1、002-B 全部未提交成果）  
> 复验角色：独立质量验收负责人（执行项目总指挥 Codex 第 003 号指令；**未修改任何产品实现或已有测试断言，未提交、未推送、未打标签，未启动第四阶段，零付费外部模型调用**）  
> 总结论：**`C. 驳回验收，待定向返工`**。原第 16 号报告的 **10 项 P1 主体与 14 项 P2 大部分已关闭**，1,397/1,397 全量 pytest（核对既有 JUnit）、8/8 边界反例、掌握度全部 6 场景（1,186/1,186 checks）、融合集成 E2E（40/40）、**真实 3 页带图 PPTX 经 LibreOffice 导入转换与浏览器预览**、**KP 映射跨重启/重建持久化**及完整端到端教学流程均实测通过；**但本轮独立复验新确认 1 项跨库悬空引用阻断缺陷（D.2）、1 项高影响教师页面 URL `section` 丢失与重建缺陷（F-01）及 6 项具体 P2 残留/新缺陷**，需完成小范围定向返工后再签收。

---

## 1. 实际 Git 现场与未提交成果

| 项目 | 实测结果 |
| --- | --- |
| 分支与 HEAD | `master...origin/master`，`ca71bf1`（《完成阶段》，父提交 `bb7797e` / `phase1-profile-graph-20261226`） |
| 未提交修改（tracked） | **32 个文件**（`git diff --stat`：`+2411 / -499` 行，另含本轮更新 `docs/integration/PROJECT_HANDOFF.md`） |
| 未跟踪新增（untracked） | **13 个**（接手时：3 份报告 `16/17/18` + 2 个 E2E 脚本 `e2e-rework-002{a-targeted,b-full}.cjs` + 8 个 `tests/test_rework_002*.py`）；本轮新增本报告后共 **14 个** |
| 与任务书差异说明 | 任务书预计“约 12 个新增文件”，实际接手现场为 **13 个**（3 份文档 + 2 个 E2E + 8 个专项测试） |
| `git_text_release/` | `LastWriteTime = 2026/11/25 18:21:50`（零写入） |
| 正式 `data/` 洁净度核查 | `learning_loop.db` 等 13 个 `*.db` 与全部 0 字节 `*.db-wal` 未写入（11 个 `*.db-shm` 为 002-B 期间 `test_isolation_guard.py:39` `?mode=ro` 触碰）。**如实披露**：本轮 Core Audit 子代理做一次只读签名检查时漏设 `EDU_DATA_DIR`，因 `services/teaching_data.py:335` 在模块导入时自动执行 `_init_db()`，导致 `data/teaching.db` 的 `LastWriteTime` 更新为 `2026/12/27 22:05:13`；已用 `file:...?mode=ro&immutable=1` 复核确认 **`table_count: 14, nonzero: {}, total_rows: 0`**（零业务行写入）。 |
| 后台进程与端口 | 验收结束后核查 `8131`–`8142` 端口无残留监听进程 |

---

## 2. 缺陷逐项验收矩阵（P1-01..P1-10、P2-01..P2-14、002-A.1、Extra A/B）

> 验证方式图例：**【独立实跑】** 本轮在隔离环境实际执行脚本/API/浏览器；**【代码审查】** 逐行核对 diff 与源码；**【历史复用】** 核对 002-B 留存 JUnit/日志未重跑；**【未验证】** 受条件限制未实测。

### 2.1 原 10 项 P1

| 编号 | 原始反例 | 对应修复位置 | 开发方已有证据 | 本轮独立验证方式 | 实际结果 | 是否关闭 | 剩余风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **P1-01** | `excluded_count` 五处视图不一致（`[0,0,1,0,1]`） | `mastery_service.py:705-767,1008-1076`、`student_feedback.py:313,444`、`graph_bridge.py:1452,1497,1538,1597,1626,1706`、`learning_evidence.py:291,540,645,978` | `boundaries_8of8` 8/8；`rework_all` 52/52；`e2e-rework-002b-full` 45/45 | 【独立实跑】`sub1_core/test_boundaries.py` + `verify_repro_003.py` + 浏览器 B.1 | 五处实测 **`[1, 1, 1, 1, 1]`**；`test_p2_five_excluded_count` PASS | **已关闭** | 无 |
| **P1-02** | `TextbookPageDrawer` 读 `page_no`、传 `curPage1-1`（第 1 页 404/错位/翻页无上限）；题库多 `+1`；讲评出处恒空 | `page_index.py:730-755`、`question_bank_service.py:640-665`、`review_plan_service.py:41-60`、`TextbookPageDrawer.tsx`、`PdfCanvasViewer.tsx` | `rework_all` 52/52；`e2e-rework-002b-full`（PDF+合成 WebP） | 【独立实跑】C.1 真实 3 页带图 PPTX 经 LibreOffice 导入转换 + 题库接口 + 浏览器翻页；`sub1_core` `mocked_status_qb_pages` | `page_index` 为 1 基 `page`；题库与讲评为 0 基 `page` + 1 基 `display_page`；浏览器第 1/2/3 页红/绿/蓝精准对应且上下限禁用；无图文档降级显示摘录 | **已关闭** | 新发现 UI/流程完善项：`MaterialsPanel.tsx` 未含 `.pptx/.ppt` `accept` 与一键建索引入口（见 F-03）及临时 PDF 未清理（F-05） |
| **P1-03** | 学生 B 调 `POST /api/quiz/reveal/{q_draft}` 返回 `200` 泄露草稿答案 | `services/quiz_service.py:519-705`（`check_question_access` + `_assignment_bindings_map`）、`api/routes/quiz.py` | `rework_all` 52/52 | 【独立实跑】`verify_repro_003.py` + 【代码审查】 | 草稿题 reveal → `403`、非目标生 reveal → `403`、软删题 reveal → `404`（零答案/解析泄露） | **已关闭** | 无 |
| **P1-04** | 跨课 `practice/answer` 返回 `200`；`quiz/answer` 无鉴权泄露答案 | `services/quiz_service.py:807-820`、`api/routes/tutor.py:489-515`、`api/routes/quiz.py:75-103` | `rework_all` 52/52 | 【独立实跑】`verify_repro_003.py` | 跨课 `POST /api/tutor/practice/answer` → `403` 且 DB 0 行；`POST /api/quiz/answer` 无登录 `401`、局外人/草稿题 `403` | **已关闭** | 无 |
| **P1-05** | `reveal_answer` 写事件失败仍返回答案（fail-open），`has_revealed=false` | `services/learning_events.py:436-501`（`record_event_sync_done`）、`services/quiz_service.py:705-755,890-970` | `rework_all` 52/52 | 【独立实跑】`verify_repro_003.py` | 写锁抛错 → `500` 不返答案且 `has_revealed=false`；读锁抛错 → `500`（0 行写入）；正常揭晓→提交落 `after_reveal` | **已关闭** | 无 |
| **P1-06** | 非目标生在教师学生档案被算 `unanswered_count: 1` | `services/class_analytics.py:1560-1595` | `boundaries_8of8`；`e2e-rework-002a-targeted` 21/21 | 【独立实跑】`sub1_core/test_boundaries.py` + B.1 真实浏览器非目标生核查 | `test_p3_nonrecipient_profile` PASS；B.1 非目标生 `history` 仅 1 条正式作业 | **已关闭** | 低级关联项：非目标生「我的课程」卡片 `assignment_count` 未过滤（见 F-04） |
| **P1-07** | 学生定向作业详情透传全部 `target_student_ids` 等内部字段 | `services/assignment_service.py:737-765` | `boundaries_8of8`；`e2e-rework-002a-targeted` | 【独立实跑】`sub1_core/test_boundaries.py` + B.1 API 核查 | `test_p3_targeted_only_own_scope` PASS；学生甲响应无学生乙 ID，仅含安全布尔值 `targeted` | **已关闭** | 无 |
| **P1-08** | `target_student_ids: []` 静默转为整班群发 | `assignment_service.py:239-255,414-456`、`teaching_data.py:973-1025`、`api/routes/teacher.py:848-865` | `rework_all` 52/52 | 【独立实跑】`verify_repro_003.py` + 【代码审查】 | create/PUT `[]` 均 `400`；PUT 省略保留原名单、显式 `null` 切回整班 | **主路径已关闭（残留 P2）** | `class_analytics.py:92,337` 对损坏 `"[]"` 仍 fail-open（见新缺陷 **N-04**） |
| **P1-09** | `update_assignment` 返回 `400` 前已覆写草稿 `question_ids` | `assignment_service.py:414-460`、`teaching_data.py:1208-1280` | `boundaries_8of8` | 【独立实跑】`sub1_core/test_boundaries.py` | `test_p3_invalid_update_is_atomic` PASS | **已关闭** | 无 |
| **P1-10** | `set_explicit_kp_graph_mapping` 写脏公共图谱 JSON，重建丢失 | `services/graph_bridge.py:84-475`（`kp_graph_mappings` 独立表） | `rework_all` 52/52；Phase 1 `G01`/`G03`；`e2e-rework-002b-full` | 【独立实跑】C.2 浏览器认领 → 刷新 → **停服重启 uvicorn** → 图谱重建（保留/移除节点）→ 解绑 → 刷新 | 认领/解绑前后公共图谱 SHA-256 严格不变（`88b5060e...`）；重启后恢复；删节点后正确返回 `stale_mapping=true` 且 `graph_node_id=null`；跨课隔离正常 | **已关闭** | 无 |

### 2.2 原 14 项 P2

| 编号 | 原始问题摘要 | 对应修复位置 | 开发方已有证据 | 本轮独立验证方式 | 实际结果 | 是否关闭 | 剩余风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **P2-01** | 讲评方案 `common`/`pretest` 误纳入非目标生或满分生 | `review_plan_service.py:126-380` | `boundaries_8of8` | 【独立实跑】`sub1_core/test_boundaries.py` | `[common]`/`[pretest]` 均 PASS | **已关闭** | 无 |
| **P2-02** | `after_reveal` 答对误移除原错题；`rowid` 未补零 | `quiz_service.py:1698-1740`、`student_feedback.py:181-196` | `rework_all` 52/52 | 【独立实跑】`verify_repro_003.py` + B.1 浏览器 | 原错题保留（`before=True, after=True`），`recovered_questions=0`，`printf('%012d', rowid)` 生效；B.1 `stillHasQ1Wrong=true` | **已关闭** | 无 |
| **P2-03** | `_sync_node_from_attempt` 字段错读且将 `pending` 当答错 | `api/routes/tutor.py:526-590`、`quiz_service.py:1124` | `rework_all` 52/52 | 【独立实跑】`verify_repro_003.py` | `pending` 保持 `passed`；`after_reveal` 与 `used_hint=True` 从 `new` 仅变 `practicing` 不升 `passed` | **已关闭** | 无 |
| **P2-04** | 图谱聚合丢弃 `unassessed` 子节点 `excluded_count` | `graph_bridge.py:1452,1597,1626` | `rework_all` 52/52 | 【独立实跑】`verify_repro_003.py` | 混合节点（1 已评估 + 1 未评估仅排除）实测 `excluded_count=1`、`status=developing` | **已关闭** | 无 |
| **P2-05** | `textbook_source` 无嵌套白名单且暴露 `teacher_only` 摘录/文件名 | `learning_data.py:129-265`、`quiz_service.py:231,417,1289,1343,1642,1770`、`learning_evidence.py:201,900` | `rework_all` 52/52 | 【独立实跑】`verify_repro_003.py` | 入库剥离嵌套秘密、`list_questions_for_point` 隐藏 `teacher_only`、畸形 JSON 容错均通过；**但 `GET /api/student/assignments` 与 `/{id}` 仍泄露 `teacher_only` 文档 `doc_id`/`file_name`/`snippet`** | **未完全关闭（P2）** | 见新缺陷 **N-02** |
| **P2-06** | `class_analytics` 漏定向范围、未来截止日时间窗、无唯一索引 | `class_analytics.py:92,337,348-358,577-594,1245-1265,1331-1340`、`learning_service.py:227-370` | `rework_all` 52/52；`e2e-rework-002a-targeted` | 【独立实跑】`verify_repro_003.py` + `verify_module_d.py` | 主路径通过；**但发现损坏 `"[]"` fail-open（N-04）与双引用重复任务下 `_task_completion` 重复计行（N-06）** | **部分关闭（P2）** | 见 **N-04**、**N-06** |
| **P2-07** | 补弱发布校验过晚留孤儿草稿；目标退班仍发布 0 任务 | `assignment_service.py:285-355`、`review_plan_service.py:461-590`、`api/routes/teacher.py:1144-1160` | `rework_all` 52/52 | 【独立实跑】`verify_module_d.py` (D.1) | 预校验、0 目标拦截、补偿清理、诚实人数文案均有效；**但 `plan_adjustment.set_constraints` 拒绝更晚 `due_date` 且失败清理未回滚 `teacher_deadline`** | **主体关闭（残留 P2）** | 见新缺陷 **N-05** |
| **P2-08** | 错因诊所统计与 `student_feedback`/学习链口径不一；改判后显旧错因 | `learning_evidence.py:299-325`、`student_feedback.py:113-130,820-835`、`graph_bridge.py:2244-2248` | `rework_all` 52/52；`e2e-rework-002b-full` | 【代码审查】+ B.1 浏览器错因补标 | 三处均按错答过滤并对接 `master_error_label` / `_truthy_correct`（P3：`graph_bridge.py:2247` 用 SQL `is_correct = 0`） | **已关闭** | 低级 SQL 类型边界（P3） |
| **P2-09** | `LearningEvidence` >10 条不可达补标、未知编码不可重标、缺 `excluded/pending` | `LearningEvidence/index.tsx`、`ProfilePage.tsx:1752` | `e2e-rework-002b-full` 45/45 | 【代码审查】+ 【历史复用】+ B.1 就地补标 | 展示 `excluded_count`/`pending_count`、`10→30→100` 加载更多、`!error_label` 可重标、补标保展开、补 `onRefresh` | **已关闭** | 无 |
| **P2-10** | `PracticeCard` 缺 `key`/重置、复习巩固卡住、`findNextUnansweredId` 不校 KP | `PracticeCard.tsx`、`TutorWorkspace/index.tsx:221-239,1690-1790,1978` | `e2e-rework-002b-full` 45/45 | 【代码审查】+ B.1 浏览器实跑「同考点题库巩固」 | `sameKnowledgePoint` 严格匹配 KP、含 `practiceRetryNonce`、`loading` 闪烁不误清横幅；B.1 重练切换正常 | **已关闭** | 无 |
| **P2-11** | `KpMappingDrawer` 残留草稿/跨课残留/`load()` 吞 `onChanged` | `KpMappingDrawer.tsx:53-98,181-235` | `e2e-rework-002b-full` 45/45 | 【独立实跑】C.2 浏览器实操认领/失效/解绑/刷新 | 切课重置、过滤空白 ID、解绑清草稿、展示 `stale_mapping` 均生效 | **已关闭** | 无 |
| **P2-12** | `ReviewPlanPanel` 弹窗重渲染重置勾选、空推荐误回退 | `ReviewPlanPanel.tsx:118-149,406-413` | `e2e-rework-002a-targeted` 21/21 | 【独立实跑】模块 E 弹窗输入+勾选观察 2s + B.1 发布 | 仅 `false→true` 初始化、`Array.isArray(serverList)` 不再误回退、标题与勾选保持 | **已关闭** | 注：`b1_03` 截图捕获到 Radio 圆点切换动画中间帧，DB 实际为定向派发 |
| **P2-13** | `_spa_fallback` 吞掉 `/vite.svg`（返回 `index.html`） | `api/app.py:553-595` | `e2e-rework-002b-full` 45/45 | 【独立实跑】`verify_repro_003.py` | `/vite.svg` → `200 image/svg+xml` 269B 逐字节匹配；`..`、`%2e%2e`、反斜杠、空字节、盘符、`/api/does-not-exist-003` 全 `404`；`/profile` SPA `200` | **已关闭** | 无 |
| **P2-14** | 原二三阶段 E2E 盲区 | `scripts/e2e/e2e-rework-002{a-targeted,b-full}.cjs` | 21/21 + 45/45 | 【独立实跑】本轮补齐真实 PPTX LibreOffice、KP 映射重启、掌握度剩余 5 场景、`e2e-integration.cjs`、模块 E 与 B.1 | 全链路盲区均已完成独立实跑 | **已关闭** | 见新增 **F-01**～**F-05** |

### 2.3 002-A.1 两项补修与 002-B Extra A / Extra B

| 编号 | 原始问题 | 修复位置 | 开发方证据 | 本轮独立验证方式 | 实际结果 | 是否关闭 | 剩余风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **002-A.1 #1 / Extra B** | 历史任务去重误删引用行；检查到 DELETE 期间新增引用 | `learning_service.py:130-370,1160-1245` | `rework_002a1` 12/12；`rework_002b_extra_b_race` | 【独立实跑】`verify_module_d.py` (D.2 确定性跨库并发钩子) | **同库安全**（`task_adjustments` 写阻塞）；**跨库失败**：`_ensure_teacher_task_unique_index` 与 `delete_orphan_teacher_tasks` 均确定性制造**悬空 `source_task_id`** | **未关闭（BLOCKER/P1）** | 见 **N-01** |
| **002-A.1 #2 / Extra A** | 跨库发布部分失败补偿；复用草稿忽略更改后的名单/参数 | `assignment_service.py`、`review_plan_service.py:505-585` | `rework_002a1` 12/12；`rework_002b_page_index_and_static` | 【独立实跑】`verify_module_d.py` (D.1a/D.1b) | 无残留原子更新并只发 C；有残留抛 `conflict` 拒绝静默覆盖；零重复作业/任务 | **主体关闭（附 P2）** | `teacher_deadline` 未回滚见 **N-05**；草稿残留任务被 `?bucket=` 暴露见 **N-03** |

### 2.4 已修改旧测试文件 diff 审计

| 文件 | 变更性质 | 核查结论 |
| --- | --- | --- |
| `tests/test_teacher_grading.py:222-241` | P1-03/04 后跨班学生不能调 `submit_attempt`，改为直接插入跨班历史作答记录 | **合法夹具调整**，原断言（`regrade_attempt` 抛 `forbidden`、`list_student_attempts` 抛 `TeachingError`）未削弱 |
| `tests/test_teacher_module.py:489-496` | 为 B 班补发含 `qid` 的合法作业以满足 P1-03 后再连错 5 次 | **合法夹具调整**，原下钻隔离与去重断言（`wrong_count==1, attempt_count==1`）未削弱 |
| `tests/test_teacher_student_fusion.py:241-248` | 为二班发布含 `q2` 的合法作业并传 `source_task_id=t4` | **合法夹具调整**，原共同题对比断言（`common_question_count==1`、`rows` 非空）未削弱，更贴合真实归属 |

---

## 3. 新增边界反例与本轮实发现缺陷

| 编号 | 级别 | 模块 | 问题与最小复现 | 证据位置 |
| --- | --- | --- | --- | --- |
| **N-01** | **BLOCKER / P1** | D.2（跨库并发） | `_ensure_teacher_task_unique_index` 与 `delete_orphan_teacher_tasks` 在 `_collect_referenced_task_ids` 返回后、执行 `DELETE FROM learning_tasks` 前，另一线程/进程向 `learning_loop.db` 提交有效 `quiz_attempts.source_task_id`，物理删除被引用任务并**制造真实悬空 `source_task_id`**（前者还错误建立唯一索引 `index_created: true`）。 | `services/learning_service.py:283-325,1216-1230`；`sub1_core/module_d_results.json`（双 `DANGLING_REFERENCE_CREATED: true`） |
| **F-01** | **P1（高）** | E（教师端 `routeKey`） | `App.tsx:90-92` 对 `/teacher` 将 `location.search` 纳入 `routeKey`。点击「④ 班级学情与学生情况」后 `AnalyticsPanel` 补写 `days=30`/`classId` 会**覆盖丢失 URL 中的 `section=analytics`**（或从「③ 作业」切入时残留 `section=assignments`），导致 **F5 刷新跳回「① 班级与邀请码」**；不含 `days` 直达触发整页双挂载（`appPageMountCount=2`）与 50% 冗余请求（12 vs 8）；抽屉打开期间任何 `updateUrlParams` 改写均会销毁抽屉。 | `frontend/src/App.tsx:90-92`、`sub3_real_flows/e_report.json`、`shots_e/` |
| **N-02** | **P2** | A / P2-05 | `GET /api/student/assignments` 与 `GET /api/student/assignments/{id}` 调用 `to_public` 未传 `check_visibility=True`，仍向学生泄露 `teacher_only` 文档的 `doc_id`/`file_name`/`snippet`；另 `sanitize_textbook_source` 未拦截无 `f:` 前缀的裸 `doc_id`。 | `assignment_service.py:509,618`、`quiz_service.py:482,501`、`learning_data.py:246-250`；`sub1_core/repro_003_results.json` |
| **N-03** | **P2** | D.3（学生任务入口） | `GET /api/student/tasks?bucket=todo|today|overdue|completed` 直接调用 `learning_service.list_tasks`，绕过了 `get_task_buckets` 的草稿/缺失作业过滤（无 `bucket` 隐藏，带 `bucket=todo/today` 暴露）；且 `_init_db()` 重启不清理残留草稿任务。 | `api/routes/student.py:49-54`、`learning_service.py:852-892`；`sub1_core/module_d_results.json` |
| **N-04** | **P2** | A / P1-08 & P2-06 | `class_analytics._assignment_scope_context`（`:92`）与 `:337` 用真值判断而非 `is not None`，DB 存在损坏 `"[]"` 时会 fail-open 扩大为**整班**（与 `assignment_targets_student` 的 fail-closed 矛盾）。 | `services/class_analytics.py:92,337`；`sub1_core/repro_003_results.json` |
| **N-05** | **P2** | D.1 / P2-07 | `plan_adjustment.set_constraints`（`:156-158`）单调拒绝 `teacher_deadline > current`：① 第二份截止日更晚的作业无法发布；② 定向发布 `[A, B]` 失败清理 A 任务时未回滚写入 A 的 `teacher_deadline`。 | `services/plan_adjustment.py:156-158`、`assignment_service.py:377-384`；`sub1_core/module_d_results.json` |
| **F-02** | **P2** | E（题库搜索） | 在「课程题库与评分点」搜索框按 Enter 写入 `qSearch` 时，`routeKey` 重建导致整页卸载、**输入框失焦**（`activeTag="BODY"`）并重复查询 2 次。 | `frontend/src/App.tsx:90-92`、`sub3_real_flows/shots_e/e2c_bank_search_routekey.png` |
| **F-03** | **P2** | C.1（资料上传 UI） | `MaterialsPanel.tsx:161` `<input type="file" accept>` 未包含 `.pptx`/`.ppt`；且 `POST /api/teacher/courses/{id}/materials` 不自动建 `page_index`，界面亦无「建立页面索引」按钮。 | `sub3_real_flows/shots_c1/c1_teacher_materials_panel.png` |
| **N-06** | **P2（低）** | D.3（重复任务统计） | 双引用重复教师任务存在时，`_task_completion` 直接 `COUNT(*)` 得 `1/2=0.5`，与 `publish_stats.task_completed_count=0`（`all(...)`）口径不一致。 | `services/class_analytics.py:577,584`；`sub1_core/module_d_results.json` |
| **F-04** | **P3** | B.1（课程卡片计数） | `teaching_service.py:326` `list_my_courses` 未按 `assignment_targets_student` 过滤，非目标生课程卡片显示「已布置作业：2 次」（列表与 403 详情隔离正常）。 | `sub3_real_flows/shots_b1/b1_04_nontarget_student_b.png` |
| **F-05** | **P3** | C.1（临时文件清理） | `page_index.build_document_page_index` 调用 `office_converter.convert` 后未调 `cleanup`，`office_convert_tmp/` 残留转换 PDF 副本。 | `sub3_real_flows/data_pptx/office_convert_tmp/` |
| **N-07** | **P3** | 工程卫生 | `services/teaching_data.py:335` 模块导入顶层执行 `_init_db()`；`paper_builder.py:102` 调 `to_public` 未传 `check_visibility=True`；`test_isolation_guard.py:39` 读取正式库未使用 `?immutable=1`。 | 本轮核查实测 |

---

## 4. 本轮实跑测试、历史复用与未验证项

### 4.1 历史证据核对（未重跑全仓 pytest）
- 002-B 全仓 `pytest`（`E:\WORKBUDDY\Game\git_text_rework_002b\full_pytest\full.xml` & `full.log`）：**`tests="1418" errors="0" failures="0" skipped="7" time="240.656"`**（`1397 passed, 7 skipped, 8 warnings, 14 subtests passed`）。7 项 skipped 均为真实 RAR 样本缺失、本机已装 LibreOffice 跳过不可用分支、缺随包 `models/` 等环境条件跳过。
- 002-B `boundaries_8of8/boundaries.xml`：`tests="8" failures="0" errors="0"`；`integration/rework_all.xml`：`tests="52" failures="0" errors="0"`。
- 002-B 既有 `e2e-mastery-review-consistency.cjs --scenario wrong`：170/170 PASS（exit 0）。

### 4.2 本轮独立实跑（零付费外部模型，全隔离目录）

| 项目 | 范围 / 命令 | 结果 |
| --- | --- | --- |
| 原 8 项边界反例独立复跑 | `sub1_core/test_boundaries.py`（禁外网放行回环） | **8 passed, 0 failed**（6.77s） |
| 模块 A 独立反例脚本 | `sub1_core/verify_repro_003.py` | **17 PASS / 4 FAIL**（含 1 项夹具缺行补验通过 + 3 项真实新缺陷 N-02/N-03/N-04） |
| 模块 D 一致性与跨库并发 | `sub1_core/verify_module_d.py` | **6 PASS / 6 FAIL**（实测确认 N-01 双悬空引用、N-03、N-05、N-06） |
| 掌握度 5 剩余场景浏览器 E2E（Node `v24.15.0`） | `correct`(198/198)、`all-reviews`(232/232)、`all-answered`(194/194)、`wrong-correct`(199/199)、`correct-wrong`(193/193) | **1,016 / 1,016 PASS**（5 场景全部 exit 0，零控制台/页面错误；含 002-B `wrong` 合计 **6 场景 1,186/1,186**） |
| 原融合与题库浏览器 E2E | `scripts/e2e/e2e-integration.cjs` | **40 PASS / 0 FAIL**（exit 0，11 张 PNG，零运行期错误） |
| 模块 C.1 真实 3 页带图 PPTX 导入 + LibreOffice + 预览 | `python-pptx` 生成 → `/materials` 上传 → `/pages/build` → `soffice.exe` 转 PDF → WebP 渲染 → 浏览器翻页/降级/隔离 | **24 / 24 PASS**（记录 F-03、F-05） |
| 模块 C.2 KP 映射治理与重启/重建 | 认领 → 刷新 → **停服重启 uvicorn** → 重建（保留/删节点）→ 歧义/跨课隔离 → 解绑 → 刷新 | **15 / 15 PASS** |
| 模块 E 教师端真实入口与 `routeKey` | 首页进入、缺 `days`、带 `days=30`、刷新返回、题库搜索、弹窗/抽屉 2s 观察 | **实测确认 F-01（P1）与 F-02（P2）** |
| 模块 B.1 完整端到端教学流程 | 建课建班→出题发布→作答→原卷评分点改判→错因补标→阶梯提示与看解析→同考点巩固→讲评方案→定向派发→双生隔离→正式成绩核对 | **14 / 14 PASS**（记录 F-04） |

### 4.3 未验证项
- 未调用任何付费在线模型或联网出题。
- 未额外生成旧版二进制 `.ppt` / `.doc` 夹具走浏览器导入（代码层全量 pytest `test_office_converter.py::test_real_legacy_ppt_conversion_extracts_fact` 已通过）。
- 未做高并发压力测试（模块 D.2 使用确定性线程钩子证明竞态窗口可达）。

---

## 5. 证据路径汇总

- **独立复验根目录**：`E:\WORKBUDDY\Game\git_text_accept_003\`
  - 核心审计与模块 D：`sub1_core\{boundaries.xml, boundaries.log, verify_repro_003.py, repro_003_results.json, verify_module_d.py, module_d_results.json, diff_*.patch}`
  - 掌握度 5 场景：`sub2_e2e\mastery_runs\{correct,all-reviews,all-answered,wrong-correct,correct-wrong}\run-*\review-consistency\*\e2e-report.json`（各含 6 张 PNG）
  - 融合集成：`sub2_e2e\legacy_run_root\run-20261227-220447-f2ed29\{shots\legacy\*.png, logs\legacy-*.log}`
  - 真实 PPTX / KP 映射 / 教师入口 / B.1 端到端：`sub3_real_flows\{data_pptx\, data_kp_mapping\, data_module_e\, data_e2e_flow\, e_report.json, shots_c1\, shots_c2\, shots_e\, shots_b1\}`
- **关键已目检截图**：`shots_c1\c1_drawer_page{1_red,2_green,3_blue}.png`、`shots_c2\c2_2_stale_mapping.png`、`shots_b1\b1_03_teacher_targeted_publish.png`

---

## 6. 两项风险与跨库并发复核结论

1. **Extra A（失败后改名单重发）**：无残留原子更新与有残留 `conflict` 拒绝均**有效**，不静默沿用旧名单、不误派发、不重复建作业/任务；遗留副作用为 `plan_adjustment.teacher_deadline` 未回滚且阻塞更晚截止日新作业（**N-05**）。
2. **Extra B / D.2（跨库并发去重与孤儿清理）**：同库 `task_adjustments` 竞态确已消除；但跨库 `learning.db` ↔ `learning_loop.db` 下，**两处 DELETE（`_ensure_teacher_task_unique_index` 与 `delete_orphan_teacher_tasks`）均被确定性证实可产生悬空 `source_task_id`（N-01）**。
3. **双引用重复任务与恢复**：成绩汇总未重复计分（`earned=2.0, full=2.0, rate=1.0`），跳过唯一索引后 5 线程并发 `create_teacher_task` 仍保持 1 行，重启恢复 `review_plan` 补链无重复；仅 `_task_completion` 重复计行（**N-06**）及 `?bucket=` 暴露残留草稿任务（**N-03**）待修。

---

## 7. 遗留问题分级与定向返工建议（建议批次 `002-C`）

- **必修复（阻断签收）**：
  1. **N-01（BLOCKER / P1）**：停止在无跨库锁保护下对可能被 `learning_loop.db` 引用的任务执行物理 `DELETE`（优先改为软标记 `ARCHIVED`/`deleted_at` 或引入跨库文件协调锁 + 删除前/后对账恢复，避免唯一索引错误建立与悬空 `source_task_id`）。
  2. **F-01（P1 高）**：修复 `App.tsx:90-92` `/teacher` `routeKey`（固定为 `location.pathname`）及 `AnalyticsPanel` 更新 URL 时保留 `section` 参数，一并消除 **F-02** 题库搜索失焦与双挂载。
  3. **N-02（P2）**：`assignment_service.py:509,618` / `quiz_service.py:482,501`（顺带 `paper_builder.py:102`）补传 `check_visibility=True`；`sanitize_textbook_source` 覆盖无 `f:` 前缀裸 `doc_id`。
  4. **N-03（P2）**：`api/routes/student.py` / `learning_service.list_tasks` 对齐 `get_task_buckets` 的草稿/缺失作业过滤。
  5. **N-04（P2）**：`class_analytics.py:92,337` 将真值判断改为 `is not None`。
  6. **N-05（P2）**：`plan_adjustment.set_constraints` 取消对更晚截止日的无条件拒绝，并在发布失败清理任务时同步回滚该次写入的 `teacher_deadline`。
  7. **F-03（P2）**：`MaterialsPanel.tsx` 补齐 `.pptx/.ppt` `accept`，并在课程课件上传后自动异步建 `page_index` 或提供显式「建立页面索引」按钮。
- **可带入第四阶段（P2 低 / P3）**：`N-06`（`_task_completion` 去重）、`F-04`（`list_my_courses` 计数过滤）、`F-05`（`office_converter.cleanup`）、`N-07`（`teaching_data` 导入去副作用、`test_isolation_guard.py` `?immutable=1`）。

---

## 8. 签收与下一阶段准入判断

- **最终验收结论**：**`C. 驳回验收，待定向返工`**。
- **是否建议正式签收第二、三阶段**：**否**（待 `002-C` 定向返工闭环并复验 `N-01`、`F-01`、`N-02`～`N-05`、`F-03` 后，再评估签收；签收前仅可标「待用户正式签收」）。
- **是否具备进入第四阶段的条件**：**暂不具备**。保留第四至第七阶段规划不变。

---

## 9. 代理分工、模型档位、耗时与费用统计

> 注：本环境 `invoke_subagent` 仅公布 `inherit` / `flash_lite` / `flash` / `pro` 四个档位，不提供 `provider` / `reasoning_effort` 参数，也未回传 Token / Credits 明细，按约定记录为「未公布／未确认」与「未知」。

| 代理角色 | 会话 ID | 委派模型 | `reasoning_effort` | 职责 | 耗时 | Token / 费用 |
| --- | --- | --- | --- | --- | --- | --- |
| Core Audit & Concurrency Lead | `92b6a56e-f9bb-4ac0-aae1-589263638283` | `pro` | 未公布／未确认 | 模块 A（8 项边界、3 份旧测试 diff、逐项代码审计与反例脚本）+ 模块 D（跨库并发与恢复） | 约 13m22s | 未知 |
| Mastery & Integration E2E Runner | `06622edf-7a89-4e81-9c32-03a934e67d88` | `flash` | 未公布／未确认 | 掌握度剩余 5 场景（Node `v24.15.0`）+ `e2e-integration.cjs` | 约 6m08s | 未知 |
| Real Flows & PPTX E2E Verifier | `444f5b65-2284-4604-afaf-4d0caea96848` | `flash` | 未公布／未确认 | 模块 C.1（真实 PPTX LibreOffice）、C.2（KP 映射重启/重建）、E（教师入口）、B.1（完整端到端） | 约 32m08s | 未知 |
| 主验收代理 | 当前主会话 | 主代理默认 | 未公布／未确认 | 现场核实、XML 核对、分工协调、截图目检、第 19 号报告与交接更新 | 全程 | 未知 |
