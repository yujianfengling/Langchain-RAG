# 16 第二、三阶段独立复验报告（`ca71bf1`）

> 复验日期：2026-12-27  
> 复验对象：`E:\WORKBUDDY\Game\git_text` · `master` HEAD `ca71bf18be7080677b5120bf911447864864a26a`（短哈希 `ca71bf1`，提交说明《完成阶段》，父提交 `bb7797e` / 标签 `phase1-profile-graph-20261226`）  
> 复验角色：开发主代理（按项目总指挥 Codex 指令执行只读独立复验，**未修改任何产品实现，未提交或推送**）  
> 总结论：**不建议签收第二、三阶段；暂不具备进入第四阶段开发条件。** 共核实 **P0: 0、P1: 10、P2: 14（含若干工程/体验与既有遗留边界）、P3: 6+**（其中多项已在隔离数据库与真实 HTTP/API 调用中直接复现）。

---

## 1. Git 现场与文档纠偏

| 项目 | 文档原记录 | 实测现场 |
| --- | --- | --- |
| 当前分支 | `master`（跟踪 `origin/master`） | `master...origin/master`（一致） |
| 阶段一签收提交 | `bb7797e` / `phase1-profile-graph-20261226` | `bb7797e`（一致） |
| 阶段二+三提交 | `6bc504a`（[PROJECT_HANDOFF.md](PROJECT_HANDOFF.md) 旧版） | **`6bc504a` 在仓库中不存在**（`git cat-file -t 6bc504a` 返回 `fatal: Not a valid object name 6bc504a`）；实际 HEAD 为 **`ca71bf1`**（2026-12-26 19:28:51 +0800，37 个文件变更，+3119 / -437） |
| 工作区状态 | 仅 `PROJECT_HANDOFF.md` 待提交 | 复验启动前工作区干净；本轮仅新增本报告并更新 `PROJECT_HANDOFF.md` |
| 阶段二+三状态 | 旧交接文档误写「已签收」 | 纠正为 **独立复验未通过，待返工修复后再复验与用户签收** |
| 正式数据与发布目录 | 零污染 | 实测 `data/` 最近修改为 `2026/12/26 17:06:57`，`git_text_release/` 最近修改为 `2026/11/25 18:21:50`，均零写入 |

---

## 2. 接手 Codex 已有隔离验证的查明结果

### 2.1 全量 `pytest`（`E:\WORKBUDDY\Game\git_text_backend_review_ca71bf1_20261227_101322`）
- 未重复启动；已等 Codex 后台进程自然结束并生成 `full.xml`（耗时 `408.75s` / `0:06:48`，已确认无残留 pytest 进程）。
- **接手成果核对**：
  - `ruff.log`：`All checks passed!`（0 告警）
  - `sample.xml`：`5 passed, 0 failed, 0 errors`（14.89s）
  - `target.xml`：`89 passed`（XML 含子测试计数，日志为 `86 passed, 1 warning, 3 subtests passed`，39.68s）
  - `full.log` / `full.xml`：`1340 passed, 8 skipped, 4 failed, 14 subtests passed, 8 warnings`（XML `tests=1366, failures=4, errors=0, skipped=8`）
- **4 项全量失败原因已查明（全部为 tar 解包环境问题，非产品缺陷）**：
  1. `test_credentials_hygiene.py::test_git_tracked_files_contain_no_keylike_string`：`git ls-files` 返回 128（`ca71bf1.tar` 解压目录无 `.git/`）。
  2. `test_credentials_hygiene.py::test_local_secrets_file_is_gitignored`：`git check-ignore` 返回 128（同上，无 `.git/`）。
  3. `test_eval_gate.py::test_golden_set_is_complete`：Windows 解包 `ca71bf1.tar` 时 UTF-8 中文文件名乱码（`01_二叉树的定义与性质.txt` → `01_浜屽弶鏍戠殑瀹氫箟涓庢€ц川.txt`）。
  4. `test_eval_gate.py::test_current_retrieval_passes_gate_and_baseline`：同上乱码文件名导致 `recall_at_5=0.0`。
- **补跑核实**：在真实 git 检出 `E:\WORKBUDDY\Game\git_text`（隔离 `EDU_DATA_DIR=...rerun_4\db`）单独重跑上述两个文件，**全部通过**（`12 passed`，无失败）。
- **警告记录**：`full.log` 仅见第三方 `langchain-community` / `HuggingFaceEmbeddings` 弃用告警，无 FastAPI `on_event("startup")` 弃用告警。

### 2.2 浏览器验证（`E:\WORKBUDDY\Game\ca71bf1_browser_0b2b8757`）
- 第一阶段主回归（`phase1.log`）：**144 PASS / 0 FAIL / 144 total**。
- 二三阶段启动校验 `AssertionError: vite.svg` **已查明原因（属于既有真实低优先级缺陷，非阶段二/三新引入）**：
  - `api/app.py:560-572` 仅将 `/assets` 挂载为 `StaticFiles`，兜底路由 `_spa_fallback` 未检查 `(_DIST_DIR / full_path).is_file()`，无条件返回 `index.html`。
  - 实测 `GET /vite.svg` 返回 `200 OK`、`Content-Type: text/html; charset=utf-8`、长度 `479` 字节（即 `index.html`），而磁盘 `frontend/dist/vite.svg` 为 `269` 字节 SVG。
  - `git diff bb7797e ca71bf1 -- api/app.py` 仅修改了 `lifespan`，未触及静态托管逻辑。
- **独立复跑二三阶段浏览器 E2E**：在隔离目录 `E:\WORKBUDDY\Game\git_text_review_ca71bf1_20261227\phase23_browser\` 中，保持 `/assets/*` 与 `index.html` 严格逐字节校验（`310 matched / 1 mismatched` 仅 `vite.svg`），零模型 Key 下执行 `scripts/e2e/e2e-phase2-clinic-scaffold.cjs`：**26 PASS / 0 FAIL**（退出码 0，已人工核验全部 7 张实机截图）。

### 2.3 边界测试（`E:\WORKBUDDY\Game\git_text_boundaries_1798337630023`）
- 原 8 项初始化 `ERROR` **原因已查明（临时网络隔离脚本误拦回环地址，非产品缺陷）**：
  - 其 `conftest.py` 无条件 monkeypatch 了 `socket.socket.connect` / `connect_ex`；Windows 下 `asyncio.ProactorEventLoop._make_self_pipe()` 调用 `socket.socketpair()` 会连接 `127.0.0.1`，被 `deny_external` 拦截。
- **放行回环地址（仍阻断一切外网连接）后在独立副本重跑**：
  - 结果：**6 FAILED / 2 PASSED**（`boundaries_run/boundaries.xml`）——**暴露出 6 项真实产品缺陷！**
    - PASS：`test_p3_analytics_ok`、`test_p3_mapping_unbind_one_of_two`
    - FAIL：`test_p3_nonrecipient_profile`、`test_p3_followup_scope[common]`、`test_p3_followup_scope[pretest]`、`test_p3_targeted_only_own_scope`、`test_p3_invalid_update_is_atomic`、`test_p2_five_excluded_count`

---

## 3. 十项复验重点核查清单

| 编号 | 复验重点 | 结论 | 关键说明 |
| --- | --- | --- | --- |
| 1 | 错因诊所统计与补标是否真实有效 | **部分通过（有 P2）** | 主链路与 UI 补标可用且保留展开态；但存在 `limit=10` 历史错答不可达补标、未知旧 `error_code` 无法重标、与 `student_feedback.error_causes` / `build_personalized_learning_chain` 未对齐 `is_correct == 0`、教师改判后卡片仍显示旧错因、`bool(is_correct)` 与 `onRefresh` 缺失问题。 |
| 2 | 阶梯提示、看解析后作答记录、不虚增掌握度、不自动调外部模型 | **未通过（有 P1）** | 未发现进入页面/展开提示/普通提交自动触发 `/api/quiz/reveal/*`、`/api/tutor/stream` 或 `/api/quiz/variant`；主路径 `after_reveal` 不虚增掌握度。但存在：`reveal` 缺少草稿/定向作业/`teacher_only`/软删隔离（P1）、`practice/answer` 跨课越权与 `quiz/answer` 无权限校验（P1）、`reveal_answer` + `has_revealed` fail-open（P1）、`_sync_node_from_attempt` 误读字段且将 `pending` 当答错（P2）、`after_reveal` 答对后错题本误移除原错题（P2）。 |
| 3 | 独立作答、有效复习、排除项在师生各页面是否一致 | **未通过（有 P1）** | `evidence_count` / `review_count` 在师生五处一致；但 **`excluded_count` 在五处视图实测为 `[0, 0, 1, 0, 1]`**（学生反馈、学生图谱、教师图谱与 `class_analytics` 恒为 `0`，仅双方详情页正确）；图谱节点聚合亦漏掉 `unassessed` 子节点 `excluded_count`；UI 未展示 `excluded_count` / `pending_count`。 |
| 4 | 同考点巩固是否真实切换题目并正确落库 | **部分通过（有 P2）** | 单考点练习页下各题状态按 `q.id` 隔离，切换并提交落库正确；但 `findNextUnansweredId` 不校验 `knowledge_point_id`（聊天混题卡可能跨考点跳转），`review` 模式下 `answerable===0` 点击「同考点题库巩固」不会重置 `PracticeCard` 状态，且无 `key` 防复用。 |
| 5 | 课件原页是否实际打开正确文档和页码 | **未通过（有 P1）** | **现有 E2E 仅测了摘录兜底，未上传真实 PDF 或建 `page_index`**。实测代码：`page_index` 为 **1 基** `page_no` 且返回 `page/width/height/page_image_url`；而 `TextbookPageDrawer.tsx` 按 `page_no` 读取（全为 `undefined`）且向 `/pages/image` 传 0 基 `curPage1 - 1`（第 1 页 404，第 N 页错显示第 N-1 页，翻页上限失效为 `NaN`）；`question_bank_service.list_course_page_index_pages` 对已 1 基的 `page` 再 `+1`；`review_plan_service.find_textbook_sources` 读不存在的 `page_no` 恒返回 `[]`；`textbook_source` 缺少嵌套字段白名单且暴露 `teacher_only` 文档的 `file_name` 与 `snippet`。 |
| 6 | 分层补弱仅派发给目标学生、完成率分母正确、权限隔离 | **未通过（有 P1）** | `analytics?assignment_id=...` 分母正确（`test_p3_analytics_ok` 通过），非目标生列表不可见且直连详情 403。但：**①** 非目标生在教师学生档案仍显示 `unanswered_count: 1`；**②** 讲评方案 `common`/`pretest` 误把非目标生或满分生纳入推荐目标；**③** `GET /api/student/assignments/{id}` 向目标生泄露其他同学的 `target_student_ids`；**④** `target_student_ids: []` 静默转为整班群发；**⑤** `PUT /api/teacher/assignments/{draft}` 校验失败返回 400 前已提交 `question_ids` 变更；**⑥** `_task_completion` 默认时间窗会漏掉未来截止日作业，且 `question_wrong_students`/`compare_classes`/趋势统计未按定向范围过滤。 |
| 7 | 知识点认领、解绑、刷新后持久化是否正确 | **未通过（有 P1）** | 权限 `require_course_teacher` 校验正确，两点绑同节点后解绑其一正常（`test_p3_mapping_unbind_one_of_two` 通过），落盘并清缓存。但：**①** `set_explicit_kp_graph_mapping` 直接修改公共图谱 JSON（新增 `knowledge_point_ids`），破坏第一阶段 `G01`（哈希不变）和 `G03`（公共字段白名单）契约，且图谱重建会静默覆盖丢失教师认领，并发写固定 `.tmp` 无锁；**②** 前端 `KpMappingDrawer` 解绑后残留 `draftNodeByKp`，切换课程残留 `filter`/`data`，`load()` 报错吞掉 `onChanged` 并弹双 toast。 |
| 8 | 解题步骤展开与原有首分歧判定是否兼容 | **通过（含 P3 小瑕）** | `stepDiff.ts` 与 `StepDiffDrawer.tsx` 折叠态完整保留第一阶段 `D1_07`/`D1_08` 首分歧判定契约；展开态正确展示 `remainingRefSteps`。实测 `p3-03-stepdiff-full-ref.png` 可见参考第 2/3 步。P3：同一作答反复开关抽屉不重置展开态；出处页码同受 0/1 基假设影响。 |
| 9 | 旧视觉处理器删除与 FastAPI `lifespan` 迁移是否回归 | **基本通过（含 P2 既有缺陷）** | `vision_processor.py` 全仓零生产导入残留；`api/app.py` 已迁移至 `lifespan` 且测试零 `on_event` 告警。既有 P2：`api/app.py` `_spa_fallback` 吞掉根目录静态文件 `/vite.svg`；P3：`lifespan` 未在 shutdown 取消 15s `threading.Timer` 预热定时器；`speech_service/server.py:132` 仍有 `on_event("startup")`。 |
| 10 | 第一阶段已签收核心契约是否保持 | **部分偏移** | 掌握度权重（`1` / `0.5`）、单向从严主路径、现场补测只读隔离、第一阶段 E2E 144/144 均保持；但存在：**①** `G01`/`G03` 公共图谱文件被映射治理写脏；**②** `reveal`/`practice/answer`/`quiz/answer` 绕过答案隔离边界；**③** `_sync_node_from_attempt` 把 `is_correct=None` 当答错；**④** 既有 `self_evaluate` 返回值与部分非掌握度统计口径漂移。 |

> **未验证项说明**：本轮严格禁用付费在线模型，未实调在线 API 生成 AI 变式题或简答题 AI 判分；未在真实上传 PDF/PPT 并生成 `page_index` 的浏览器会话中验证 `PdfCanvasViewer` 与页面图渲染（由源码核对与模拟接口复现）；未验证 Node ≥ 22.16 专属脚本 `e2e-mastery-review-consistency.cjs`（本机 Node `v20.18.0`）。

---

## 4. 缺陷清单（分级、复现与修复建议）

### P1 阻断级（10 项，建议签收前必修复）

| ID | 缺陷 | 证据 / 复现 | 影响范围 | 修复建议 |
| --- | --- | --- | --- | --- |
| **P1-01** | `excluded_count` 在师生五处视图不一致（`[0, 0, 1, 0, 1]`） | `boundaries_run/boundaries.xml` (`test_p2_five_excluded_count`)：`mastery_service.effective_learning_metrics` 未返回 `excluded_count`，`student_feedback.py:437`、`graph_bridge.py:1296/1337/1505`、`learning_evidence.py:625` 恒得 `0` | 学生反馈、学生图谱、教师图谱、`class_analytics` | 在 `mastery_service` 统一计算并输出 `excluded_count`（并同步覆盖 `unassessed` 子节点聚合，见 P2-04），补五处全等断言。 |
| **P1-02** | `TextbookPageDrawer` 与 `page_index` 字段/页码基准错位（第 1 页 404、后续页偏移 1 页、翻页无上限） | 源码核对：`page_index.py:360/742-750` 返回 1 基 `page`（无 `page_no`/`has_image`/`snippet`）；`TextbookPageDrawer.tsx:32-37,141-153,174-177,221` 读 `page_no` 并传 `curPage1-1`；`question_bank_service.py:644-646` 对 1 基再 `+1`；`review_plan_service.py:44-53` 读 `page_no` 恒返回 `[]`（`results.json` 已复现） | 非 PDF/页面图回退预览、题库教材页码选择、讲评方案自动出处 | 统一全链路为 1 基 `page`（或显式字段区分 `page_index` vs `display_page`），修正 `TextbookPageDrawer`、`question_bank_service`、`review_plan_service` 契约，并补真实上传 PDF/PPT + `page_index` 的浏览器 E2E。 |
| **P1-03** | `POST /api/quiz/reveal/{id}` 缺少草稿/定向作业/`teacher_only`/软删隔离 | `extra_repro/results.json` (`repro_reveal_draft_q`)：同班学生 B 调用 `POST /api/quiz/reveal/{q_draft}` 返回 `200`，泄露答案 `"B"` 与 `"DRAFT_SECRET"` | 试题与标准答案保密边界 | 为 `reveal`（及题库列表）增加题目来源可见性校验：拦截仅属 `draft`、未指派给当前学生的定向作业、已软删及 `teacher_only` 题。 |
| **P1-04** | `POST /api/tutor/practice/answer` 跨课越权 & `POST /api/quiz/answer` 无权限校验 | `extra_repro/results.json` (`repro_cross_course_practice_answer`: `200`, 写入外班题目作答；`repro_quiz_answer_no_auth`: `200`, 泄露 `correct_option_id: "A"`) | 跨课程题目与答案隔离 | 在 `submit_attempt` 强制校验 `request.subject_id == question["subject_id"]`，并在 `POST /api/quiz/answer` 补齐 `require_subject_read(question["subject_id"], user_id)` 及作业/定向可见性校验。 |
| **P1-05** | `reveal_answer` + `has_revealed` 为 fail-open（事件写入异常仍返回答案且后续可算独立作答） | `extra_repro/results.json` (`repro_reveal_fail_open`)：模拟 `emit_event` 抛 `db lock`，日志打出「不影响返回」，仍返回 `"A"` 且 `has_revealed_after: false` | 掌握度诚实性 | 改为 fail-closed：在同一事务内原子写入已揭晓标记（`DONE`），失败时拒绝返回答案；`has_revealed` 查 `PENDING/DONE` 或独立事实表。 |
| **P1-06** | 教师学生档案将定向作业算作非目标生 `unanswered_count: 1` | `boundaries_run/boundaries.xml` (`test_p3_nonrecipient_profile`) | 教师端分层补弱学情准确性 | `class_analytics.py:1543-1577` 过滤 `td.assignment_targets_student(a, student_id)`，且同题对比/班级均率仅用目标生。 |
| **P1-07** | 学生定向作业详情泄露全部 `target_student_ids` | `boundaries_run/boundaries.xml` (`test_p3_targeted_only_own_scope`)：`assignment_service.py:684-691` 用 `{**assignment}` 透传了其他同学 ID、`source_review_plan_id`、`created_by` | 学生隐私保护 | 改用字段白名单返回（同 `list_student_assignments`），不向学生下发他人 `target_student_ids` 及内部字段。 |
| **P1-08** | `target_student_ids: []` 静默转为整班群发 | `extra_repro/results.json` (`repro_empty_targets_broadcast`)：传 `[]` 落库为 `null`，发布覆盖全班 2 人、`targeted: false` | 分层补弱误派发全班满分生 | 严格区分 `None`（整班）与 `[]`（非法空选择 → 400）；空白元素亦拒绝 400。 |
| **P1-09** | `update_assignment` 非原子：返回 400 前已覆写草稿 `question_ids` | `boundaries_run/boundaries.xml` (`test_p3_invalid_update_is_atomic`)：`assignment_service.py:380-400` 先调 `set_assignment_questions` 再校验 `target_student_ids` | 作业草稿数据一致性 | 先完成全部参数校验（题归属、`title`、`due_date`、`target_student_ids`），再在同一事务中落库更新。 |
| **P1-10** | `set_explicit_kp_graph_mapping` 直接写脏公共图谱 JSON（破 `G01`/`G03`、重建丢失、并发竞态） | `extra_repro/results.json` (`repro_kp_mapping_mutates_public_graph`)：节点新增 `knowledge_point_ids` | 第一阶段公共图谱不可变契约与持久化 | 将教师显式 KP→图谱节点映射迁出公共图谱 JSON，存入独立表/文件（如 `learning.db` / `kp_graph_mappings`），加唯一约束与并发保护，重建图谱不丢失。 |

### P2 重要级（14 项）

| ID | 缺陷 / 风险 | 位置与说明 | 修复建议 |
| --- | --- | --- | --- |
| **P2-01** | 讲评方案 `common`/`pretest` 误纳入非目标生或满分生 | `boundaries_run/boundaries.xml` (`test_p3_followup_scope[common]` 推荐 `['A','C']`、`[pretest]` 推荐 `['A','B','C']`)；根因在 `review_plan_service.py:119-125,210-213,329-346` | 统一传入 `scoped_student_ids`，并禁止把已满分学生因 `<2` 题无条件拉入补弱目标。 |
| **P2-02** | `list_wrong_questions` 与 `recovered_questions` 在 `after_reveal` 答对后移除原错题 | `extra_repro/results.json` (`repro_after_reveal_drops_wrong`: `1 → 0`)，与 `PracticeCard.tsx:445`「不会冲掉原错题」承诺矛盾；同时 `rowid` 未补零拼串 | 选择题最近状态剔除 `after_reveal` 与未采信自评，与掌握度口径对齐。 |
| **P2-03** | `_sync_node_from_attempt` 读不存在字段且将 `pending` (`None`) 判为答错 | `api/routes/tutor.py:551-561`：`attempt` 无 `after_reveal`/`used_hint` 键，且 `bool(None)` 为 `False` | 改用 `attempt_kind == "after_reveal"`、`used_hint` 真实透传，并在 `is_correct is None` 时保持待判状态。 |
| **P2-04** | 图谱聚合丢弃 `unassessed` 子节点 `excluded_count` | `services/graph_bridge.py:1396,1425` 仅对 `assessed` 求和 | 按 `node_recs` 全量求和。 |
| **P2-05** | `textbook_source` 无嵌套白名单且向学生暴露 `teacher_only` 摘录/文件名 | `quiz_service.py:222,402,1489`、`learning_evidence.py:193,859`；`list_wrong_questions` 未捕获 JSON 解析异常 | 统一走白名单净化器，入库及下发时检查源文档学生可见性；补 `try/except`。 |
| **P2-06** | `class_analytics` 多处漏过定向作业范围 & `_task_completion` 时间窗漏未来截止日作业 | `question_wrong_students` (`:1250`)、`_class_assignment_list_and_trends`、`compare_classes`；`_task_completion` 按 `planned_date` 过滤会丢掉 `due_date > today` 的已发布作业；`create_teacher_task` 无唯一索引 | 统一使用 `scoped_student_ids`，`assignment_id` 为空时按作业活跃范围统计并补唯一约束。 |
| **P2-07** | `publish_review_plan_as_assignment` 校验 `due_date` 过晚留下孤儿草稿；目标生全退班仍可发布 0 任务 | `review_plan_service.py:438-457`、`assignment_service.py:281-303` | 创建草稿前校验 `due_date`；目标为空阻止发布。 |
| **P2-08** | 错因诊所统计口径与 `student_feedback.error_causes` / 学习链不一致 | `learning_evidence.py:283-286` vs `student_feedback.py:118-130` vs `graph_bridge.py:2044-2052`；教师改判答对后卡片仍显旧错因 | 统一 `is_correct == 0` 过滤与时间窗，并改用 `_truthy_correct`；改判后隐去旧错因提示。 |
| **P2-09** | `LearningEvidence` 错答超过 10 条不可达补标、未知旧 `error_code` 无法重标、顶部未展示 `excluded_count`/`pending_count`、刷新闪屏、`ProfilePage` 缺 `onRefresh` | `LearningEvidence/index.tsx:248,382-384,413,868-900`、`ProfilePage.tsx:1745-1754` | 增加「加载更多」或筛选未标错答；判断 `!error_label`；补齐 `excluded_count`/`pending_count` 展示；改为增量刷新并稳定 `onLoaded`。 |
| **P2-10** | `PracticeCard` 缺 `key` / prop 重置、`review` 模式点「同考点题库巩固」卡住、`findNextUnansweredId` 不校验 KP | `PracticeCard.tsx:83-96,194-201`、`TutorWorkspace/index.tsx:1682-1692,1719-1730` | 传稳定 `key`（含 `retryNonce`/`subjectId`），在 `findNextUnansweredId` 强制匹配 `knowledge_point_id`。 |
| **P2-11** | `KpMappingDrawer` 解绑残留 `draftNodeByKp`、跨课残留 `filter`/`data`、`load()` 异常吞 `onChanged` | `KpMappingDrawer.tsx:41-81,178,214-228` | 操作成功后清理对应 `draftNodeByKp[kpId]`；切换 `courseId` 重置状态；解耦 `bind` 成功与 `load()` 刷新。 |
| **P2-12** | `ReviewPlanPanel` 弹窗内 `useEffect` 重置勾选状态；空推荐列表错误回退拉入 `observation_pretests` | `ReviewPlanPanel.tsx:118-149` | 仅在 `pubOpen` 从 `false → true` 初始化；服务端返回数组时不再回退兜底。 |
| **P2-13** | `api/app.py` `_spa_fallback` 吞掉根目录静态文件 `/vite.svg`（既有） | `api/app.py:560-572`；实测返回 `index.html` (479B) 而非 `vite.svg` (269B) | 在 `_spa_fallback` 先校验 `candidate = (_DIST_DIR / full_path).resolve()` 位于 `_DIST_DIR` 内且为文件时直接 `FileResponse`。 |
| **P2-14** | 现有二三阶段 E2E 存在盲区（未覆盖真实 PDF/页面图、`excluded_count`、隐私、原子更新、`KpMappingDrawer` 刷新持久化与解绑） | `scripts/e2e/e2e-phase2-clinic-scaffold.cjs` | 随返工同步补强上述断言，且把禁止请求监听器同时挂到教师页面。 |

### P3 低级 / 体验优化与既有偏移（摘录）
- `p3-04-targeted-remedial-modal.png`：选择「仅分层派发」时弹窗顶部提示及后端返回文案仍写「每位学生」（`ReviewPlanPanel.tsx:406`、`api/routes/teacher.py:1140`）。
- `p3-01-textbook-page-drawer.png`：抽屉顶部右侧「下一页」按钮略被裁切。
- `StepDiffDrawer.tsx:35-40`：关闭重开同一作答未重置 `showFullRef`；`api/routes/teacher.py:1082` 对纯空格 `graph_node_id` 返回「已绑定」实际执行了解绑。
- `api/app.py:38-41`：`lifespan` 退出时未取消 15s 延迟预热 `threading.Timer`；`speech_service/server.py:132` 仍有 `on_event("startup")`。
- `build_scaffold_hints` 对全空白 `hints_json` 返回空数组而省略 `scaffold_hints`（前端已本地兜底）；`services/quiz_service.py:1011-1012` 在 `protect_ai_verdict=True` 时仍回传请求中的 `is_correct`。
- `ERROR_CAUSE_ADVICE` 在前后端三处重复定义；`PracticeCard.focusQuestion` 仅滚动未聚焦。

---

## 5. 本轮实跑结果与证据路径

| 类型 | 命令 / 脚本 | 结果 | 证据路径 |
| --- | --- | --- | --- |
| 静态检查（接手 Codex） | `ruff check .` | PASS（0 告警） | `E:\WORKBUDDY\Game\git_text_backend_review_ca71bf1_20261227_101322\ruff.log` |
| 后端定向（接手 Codex） | `sample` + `target` | PASS（5 + 86，3 subtests） | `...\sample.xml`、`...\target.xml` |
| 全量 pytest（接手 Codex，等待自然完成） | `pytest tests -n 4` | 1340 passed, 8 skipped, 4 failed（全部为 tar 解包缺失 `.git/` 与中文名乱码） | `...\full.log`、`...\full.xml` |
| 环境失败项补跑（本轮实跑） | `test_credentials_hygiene.py` + `test_eval_gate.py`（真实 git 检出 + 隔离 DB） | **12 passed, 0 failed** | `E:\WORKBUDDY\Game\git_text_review_ca71bf1_20261227\rerun_4\rerun.log` |
| 阶段一浏览器回归（接手 Codex） | `run_profile_graph_e2e.ps1` | **144 PASS / 0 FAIL** | `E:\WORKBUDDY\Game\ca71bf1_browser_0b2b8757\phase1.log` |
| 阶段二+三浏览器 E2E（本轮实跑） | `e2e-phase2-clinic-scaffold.cjs`（隔离副本 + 零模型 Key + 严格 `/assets/*` 校验） | **26 PASS / 0 FAIL**（`vite.svg` 单项不匹配已复现） | `E:\WORKBUDDY\Game\git_text_review_ca71bf1_20261227\phase23_browser\e2e.log`、`shots\*.png` |
| Codex 8 项边界放行回环重跑（本轮实跑） | `test_boundaries.py`（仅阻断外网，放行 `127.0.0.1`） | **6 FAILED / 2 PASSED** | `E:\WORKBUDDY\Game\git_text_review_ca71bf1_20261227\boundaries_run\boundaries.xml` |
| 新增 P1/P2 独立复现脚本（本轮实跑） | `repro2.py` | **8 项场景完成实测取证** | `E:\WORKBUDDY\Game\git_text_review_ca71bf1_20261227\extra_repro\results.json` |

---

## 6. 签收与下一阶段准入判断

- **是否建议签收第二、三阶段**：**否**。存在 10 项已核实的 P1（含权限/答案泄露、fail-open、五处 `excluded_count` 不一致、非 PDF 页码偏移/404、定向补弱越界/泄露/非原子更新、公共图谱文件被写脏）以及 14 项 P2，需返工修复并补齐独立回归后再签收。
- **是否具备进入第四阶段条件**：**暂不具备**。按总指挥 Codex 既定路线，应先完成第二、三阶段返工修复并通过独立复验与用户签收，再启动第四阶段「全站使用流程与稳定性打磨」。

---

## 7. 子代理分工与统计

> 说明：本执行环境的 `invoke_subagent` 工具仅公布 `inherit` / `flash_lite` / `flash` / `pro` 四个模型档位枚举，不提供 `provider`、`reasoning_effort` 参数，也未回传精确 Token / Credits / 费用明细，按 [AGENTS.md](../../AGENTS.md) 规则如实记录为「未指定／未确认」与「未知」。

| 子代理角色 | 会话 ID | 委派模型档位 | `reasoning_effort` | 职责 | 耗时 | Token / 费用 |
| --- | --- | --- | --- | --- | --- | --- |
| Phase 2 Backend & Contract Auditor | `1bd0df48-dc2e-4572-8159-aa207c178a71` | `pro` | 未公布／未确认 | 只读深审阶段二后端、权限、五处一致性与阶段一契约 | 4m28s | 未知 |
| Phase 3 Backend & Cleanup Auditor | `abdad966-1907-4b3c-9a5d-b9ebe9fcd672` | `pro` | 未公布／未确认 | 只读深审阶段三原页/分层/映射/步骤/清理回归 | 5m18s | 未知 |
| Frontend & E2E Auditor | `0a6f9e89-1209-4047-a1a0-593df833704c` | `flash` | 未公布／未确认 | 只读深审前端组件、页面逻辑与 E2E 断言覆盖盲区 | 2m58s | 未知 |
