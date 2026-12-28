# 第二、三阶段返工批次 002-B 开发与自验报告

> 日期：2026-12-27 · 基线提交：`ca71bf1`（未提交、未推送、未打标签）· 状态：**002-B 开发及自验完成，待 003 独立复验**。
>
> 依据：[第 16 号独立复验报告](16_PHASE23_INDEPENDENT_REVIEW.md)、[第 17 号返工报告（含 §7 002-A.1）](17_PHASE23_REWORK_A.md) 及总指挥 Codex 下达的 002-B 返工指令。本报告不宣布第二、三阶段通过或签收，不启动第四阶段。

---

## 1. 各缺陷编号与处理状态

| 编号 | 模块 | 严重度 | 处理状态 | 关键修复与验证 |
| --- | --- | --- | --- | --- |
| `P1-01` | 掌握度证据一致性 | P1 | 已修复并自验 | 统一 `excluded_count` 至学生学情反馈、学生知识图谱、学生证据详情、教师知识图谱、教师证据详情五处口径；原 8 项边界反例 **8/8 通过** |
| `P1-02` | 教材原页定位 | P1 | 已修复并自验 | 明确 `page_index` 为 **1 基**、题库与讲评出处为 **0 基 `page` + 1 基 `display_page`**；修复 `list_document_pages` 缺 `snippet`/`has_image`、`find_textbook_sources` 字段错配、前端 `TextbookPageDrawer`/`PdfCanvasViewer` 页码与翻页上下限 |
| `P1-10` | 知识点映射治理 | P1 | 已修复并自验 | 新增 `learning_loop.db` 专用表 `kp_graph_mappings`，`set_explicit_kp_graph_mapping` 不再写入公共图谱 JSON；支持重建后失效检测 `stale_mapping` 与跨课隔离；Phase 1 `G01`/`G03` 通过 |
| `P2-02` | 掌握度证据一致性 | P2 | 已修复并自验 | 看解析后答对/自评对不再消除原有真实错误证据；同秒作答按 `rowid` 零填充确定性排序 |
| `P2-03` | 掌握度证据一致性 | P2 | 已修复并自验 | 修复 `_sync_node_from_attempt` 与 `practice/answer` 后诊断对 `after_reveal`/提示/待判分状态读取与累计回退误判；暴露 `used_hint` |
| `P2-04` | 掌握度证据一致性 | P2 | 已修复并自验 | 修复未评估子节点在图谱叠加层聚合时丢失 `excluded_count` 与 `source_attempt_count` |
| `P2-08` | 错因诊所 | P2 | 已修复并自验 | 统一 `is_correct = 0` 过滤与教师改判后同步口径；`load_kp_attempt_rows` 支持 `limit`/`offset` |
| `P2-09` | 错因诊所 UI | P2 | 已修复并自验 | 证据面板展示 `excluded_count`/`pending_count`；历史错答支持加载更多（`10 → 30 → 100`）；未知/空旧错因编码可重标；改判答对后隐藏陈旧错因；补标/刷新不清空已展开列表 |
| `P2-10` | 同考点巩固练习 | P2 | 已修复并自验 | `PracticeCard` 按知识点与题目重置交互状态；复习模式题库耗尽后点击「同考点题库巩固」正确重置作答态而不卡死（修复 E2E 实测捕获的 `loading` 闪烁误清提示缺陷）；不自动触发付费出题/看答案 |
| `P2-11` | 映射抽屉 UI | P2 | 已修复并自验 | `KpMappingDrawer` 切换课程清空旧状态、过滤空白 `graph_node_id`、解绑后清空草稿并刷新、展示 `stale_mapping` 标签与说明 |
| `P2-13` | 静态资源路由 | P2 | 已修复并自验 | `api/app.py` 注册 `.svg` MIME (`image/svg+xml`)，`_spa_fallback` 优先安全返回 `dist/` 内真实静态文件并拦截目录穿越与越界符号链接，保留 SPA 与 `/api` 404 |
| `P2-14` | 浏览器 E2E 覆盖 | P2 | 已补齐并自验 | 新增 `scripts/e2e/e2e-rework-002b-full.cjs`（**45/45 PASS**），覆盖 `/vite.svg`、私有课件隔离、`excluded_count`/`pending_count`、>10 条补标保持、PDF 3 页翻页、WebP 3 页渲染、缺图摘录回退、复习巩固重置、映射认领→刷新→解绑→刷新与公共图谱 SHA-256 不变 |
| Extra A | 002-A.1 补充核查 | P2 | 确认存在并修复 | `review_plan_service` 复用已有草稿时对比目标名单、标题、截止日期、预计时长与题目列表：无残留任务则原子更新草稿，有残留任务则明确拒绝静默覆盖并返回 `conflict` |
| Extra B | 002-A.1 补充核查 | P2 | 确认存在并修复 | `learning_service` 将 `BEGIN IMMEDIATE` 前移至 `_collect_referenced_task_ids` 之前，锁内复核同库与跨库引用并 fail-safe 回滚 |

---

## 2. 修复前失败证据与根因

全部修改前 TDD 失败日志保存在 `E:\WORKBUDDY\Game\git_text_rework_002b\`（只读保留）：

- **A 组（掌握度、证据与错因）**：`sub_a_pre_fix.log` → **`8 failed, 1 passed`**。
  - 根因：`learning_evidence.py` / `mastery_service.py` / `student_feedback.py` / `graph_bridge.py` 各自计算或遗漏 `excluded_count`；`quiz_service.py` 在 `after_reveal` 与自评对分支误将原错题出队或未区分 `pending`/提示；`api/routes/tutor.py` 后诊断存在累计字段回退；同秒作答排序不稳定。
- **B 组（教材页码、静态资源、Extra A）**：`sub_b_red.log` → **`7 failed, 1 passed`**。
  - 根因：`page_index.py` 使用 1 基 `page_no` 且返回键为 `page`/`page_image_url`，而 `review_plan_service.find_textbook_sources` 读取不存在的 `page_no`/`image_url` 且按 0 基直接透传，`question_bank_service.list_course_page_index_pages` 误做 `page + 1`；`list_document_pages` 缺 `snippet`/`has_image`；`api/app.py` `_spa_fallback` 对 `/vite.svg` 返回 `index.html`；`review_plan_service` 命中已有 `draft` 时直接复用而忽略重新提交的参数。
- **C 组（KP 映射持久化、P2-04、P2-08）**：`sub_c_pre_fix.log` → **`4 failed`**。
  - 根因：`set_explicit_kp_graph_mapping` 直接写公共图谱 JSON 文件，破坏第一阶段 `G01`/`G03`；图谱叠加层在子节点未评估（但存在排除证据）时丢弃 `excluded_count`；错因链未严格限定 `is_correct = 0`；`KpMappingDrawer` 切换课程/解绑存在状态残留。
- **D 组 / 主代理 E2E 集成捕获的新真实缺陷**：
  1. `services/graph_bridge.py:1449-1456`：`missing_specs` 循环原先跳过无有效证据但有 `excluded_count` / `source_attempt_count` 的节点，导致 A 组 1 项集成用例失败；主代理已修复。
  2. `frontend/src/components/TutorWorkspace/index.tsx:232-239`：点击「同考点题库巩固」调用 `tp.onRetry()` 时状态短暂经历 `review → loading → review`，原 `if (tp?.state !== 'review')` 在 `loading` 闪烁期提前清除了 `reviewConsolidateNotice` 横幅；由 `e2e-rework-002b-full.cjs` 真实浏览器实测捕获，主代理已修复并重新构建前端。
  3. 原始 `test_boundaries.py`（`E:\WORKBUDDY\Game\git_text_review_ca71bf1_20261227`）在 002-A 后为 `7 passed, 1 failed`（仅 `test_p2_five_excluded_count`）；002-B 修复后为 **`8 passed, 0 failed`**。

---

## 3. 实际修改文件与技术决策

### 关键技术决策

1. **统一页码基准边界（`P1-02`）**：
   - `services/page_index.py` 内部及对外接口保持 **1 基**（`page: 1..total_pages`），补齐 `snippet` 与 `has_image`。
   - `services/question_bank_service.py` 与 `services/review_plan_service.find_textbook_sources` 在出口边界统一转换为 **0 基 `page = page_no - 1`** + **1 基 `display_page = page_no`**（遵循 `AGENTS.md §12`）。
   - `TextbookPageDrawer.tsx` 显式区分 1 基展示/请求页码，请求 `/pages/image?page=${curPage1}`，严禁全局机械加减 1。
2. **显式 KP 映射独立持久化（`P1-10`）**：
   - 在 `learning_loop.db` 新增 `kp_graph_mappings` 表（`PRIMARY KEY (subject_id, knowledge_point_id)`，写入使用 `BEGIN IMMEDIATE`）。
   - 公共图谱 JSON 文件在认领与解绑期间**永不修改**；遗留 JSON 显式属性仅作只读兜底。
   - 公共图谱重建后若目标节点已删除，接口返回 `stale_mapping=true` 及 `stale_graph_node_id`/`stale_graph_node_label`，由教师在抽屉重绑或解除。
3. **跨库边界与并发安全（Extra A & Extra B）**：
   - 维持现有 `teaching.db` ↔ `learning.db` ↔ `learning_loop.db` 架构，不引入 2PC；
   - Extra A 在复用草稿前校验全部参数与 `count_teacher_tasks_for_assignment`，零残留则 `update_assignment_atomic`，有残留或检查失败则明确报错拒绝静默覆盖；
   - Extra B 在 `_ensure_teacher_task_unique_index` 与 `delete_orphan_teacher_tasks` 中先获取 `BEGIN IMMEDIATE` 写锁再执行 `_collect_referenced_task_ids` 与删除，并将跨库查询异常视为不可删除（回滚中止）。

### 本批次涉及文件（含 002-A / 002-A.1 累计见 §9）

- **002-B 后端修改**：`api/app.py`、`api/routes/teacher.py`、`api/routes/tutor.py`、`services/mastery_service.py`、`services/learning_evidence.py`、`services/student_feedback.py`、`services/quiz_service.py`、`services/page_index.py`、`services/question_bank_service.py`、`services/review_plan_service.py`、`services/graph_bridge.py`、`services/learning_service.py`
- **002-B 前端修改**：`frontend/src/api/teacher.ts`、`frontend/src/components/KnowledgeGraph/learningState.ts`、`frontend/src/components/TextbookPageDrawer.tsx`、`frontend/src/components/PdfViewer/PdfCanvasViewer.tsx`、`frontend/src/components/Teacher/fusion/KpMappingDrawer.tsx`、`frontend/src/components/LearningEvidence/index.tsx`、`frontend/src/components/TutorWorkspace/PracticeCard.tsx`、`frontend/src/components/TutorWorkspace/index.tsx`、`frontend/src/pages/ProfilePage.tsx`
- **002-B 新增测试与验收脚本**：
  - `tests/test_rework_002b_mastery_evidence_clinic.py`
  - `tests/test_rework_002b_page_index_and_static.py`
  - `tests/test_rework_002b_kp_mapping_and_graph.py`
  - `tests/test_rework_002b_extra_b_race.py`
  - `scripts/e2e/e2e-rework-002b-full.cjs`
  - （同步在 `scripts/e2e/e2e-rework-002a-targeted.cjs` 第 284 行补充 `&days=30`，规避 `App.tsx` 既有 `/teacher` `routeKey` 首帧补参重建，详见 §8。）

---

## 4. 代码变更与兼容性说明

- **掌握度契约零回归**：独立证据权重 1、每题最近一次有效复习权重 0.5、`after_reveal` 不计掌握且不消除原有错题、待判分不计错/零分、正式成绩与个人练习/现场补测严格分离。已由原始 `e2e-mastery-review-consistency.cjs --scenario wrong`（170/170 项检查）及 `e2e-profile-graph.cjs`（144/144）双重验证。
- **公共图谱与历史数据兼容**：遗留图谱 JSON 上的显式映射仍可只读生效；未建 `kp_graph_mappings` 的旧库启动时自动建表，无损兼容。
- **静态资源与 SPA 兼容**：仅在请求路径严格解析于 `dist/` 根目录内且指向真实文件时直接返回静态文件（修正 `.svg` MIME），路径穿越（`..`、反斜杠、空字节、绝对路径、越界符号链接）一律 404，其余非后端前缀路由继续回退 `index.html`。
- **题库与讲评接口兼容**：`question_bank_service` 与 `review_plan_service.find_textbook_sources` 均保留 `page`（0 基）与 `display_page`（1 基）字段，字段语义与 `AGENTS.md §12` 一致。

---

## 5. 各专项、浏览器与全量测试结果

### 5.1 静态检查与前端构建

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| Python 静态检查 | `ruff check .` | `All checks passed!`（0 错误 / 0 告警） |
| 前端 Lint & TS & 生产构建 | `npm.cmd run lint --max-warnings 0`、`npm.cmd run build` | 全部通过（最终构建 `built in 17.06s`，0 错误 / 0 告警） |

### 5.2 专项与集成后端测试

| 测试集 | 结果 | 证据路径 |
| --- | --- | --- |
| A 组修复后专项 | **9 passed**（27.53s） | `E:\WORKBUDDY\Game\git_text_rework_002b\sub_a_post_fix_rework_file.log` |
| B 组修复后专项 | **8 passed**（9.72s） | `E:\WORKBUDDY\Game\git_text_rework_002b\sub_b_green_final.log` |
| C 组修复后关联回归 | **18 passed**（41.39s） | `E:\WORKBUDDY\Game\git_text_rework_002b\sub_c_post_fix.log` |
| 全部 8 个 002-A/A.1/B 返工文件集成 | **52 passed, 0 failed, 0 skipped** | `E:\WORKBUDDY\Game\git_text_rework_002b\integration\rework_all.xml` |
| Codex 原始 8 项边界反例（允许 loopback、禁外网） | **8 passed, 0 failed**（6.20s） | `E:\WORKBUDDY\Game\git_text_rework_002b\boundaries_8of8\boundaries.xml` |

### 5.3 真实浏览器 E2E 回归（全部离线，`No model keys: 4`，socket 阻断外网）

| 验收脚本 | 结果 | 备注与关键断言 |
| --- | --- | --- |
| `e2e-rework-002b-full.cjs` | **45 PASS / 0 FAIL** | `/vite.svg` `200 image/svg+xml len=267`；私有课件学生 `403/403/403` / 教师 `200`；`excluded=2 次 pending=0 次`；加载更多 `count=13` 且补标保持 `13`；PDF 第 1/2/3 页 Canvas 翻页及上下限禁用；WebP 第 1/2/3 页独立字节/尺寸（`420x280`/`500x320`/`580x360`，`754`/`858`/`1156` bytes）；缺图回退摘录；复习巩固重置 `submitCount=3`；KP 认领→刷新→解绑→刷新且公共图谱 SHA-256 严格不变；零禁止请求、零页面错误 |
| `e2e-rework-002a-targeted.cjs` | **21 PASS / 0 FAIL** | 定向派发、非目标生隔离、`analytics` 分母=1、学生 B 档案不含定向作业、零禁止请求、零报错（注：首跑复现 `App.tsx` `/teacher` `routeKey` 补参重建竞态，详见 §8） |
| `e2e-phase2-clinic-scaffold.cjs` | **26 PASS / 0 FAIL** | 阶梯提示零泄答、`after_reveal` 不虚增、错因诊所、教材原页、步骤展开与分层补弱全通过 |
| `e2e-profile-graph.cjs`（Phase 1 主回归） | **144 PASS / 0 FAIL** | 含 `G01_public_graph_file_unchanged_after_all_flows`、`G02`/`G03`、`D2_*` 现场补测隔离、`P01`-`P13`、`N01`-`N07`、`M01`-`M05` |
| `e2e-mastery-review-consistency.cjs --scenario wrong` | **170 / 170 checks PASS（exit 0）** | 使用本机 `node v24.15.0`（支持 `node:sqlite`）完整运行原脚本；`source-and-dist-unchanged-during-test`、`teacher-evidence-and-graph-match-student-final`、零控制台/页面错误 |

### 5.4 全仓 `pytest`（首次运行即零失败，无补跑掩盖）

- 命令（于保留 `.git` 与 UTF-8 中文文件名的 `E:\WORKBUDDY\Game\git_text` 执行，未设 `EDU_DATA_DIR` 以启用 `tests/conftest.py` 默认 xdist worker 独立目录 `git_text_test_data/worker-gwN`，`WEB_SEARCH_ENABLED=false` 且模型 Key 置无效占位符）：
  ```powershell
  python -m pytest tests -n 4 --junitxml=E:\WORKBUDDY\Game\git_text_rework_002b\full_pytest\full.xml
  ```
- **首次运行结果**：`1397 passed, 7 skipped, 8 warnings, 14 subtests passed in 240.72s (0:04:00)`，退出码 `0`。
  - JUnit XML：`tests="1418" failures="0" errors="0" skipped="7" time="240.656"`（含 subtests 计数口径差异）。
- **7 项跳过原因（全部为环境样本/组件条件跳过）**：
  1. `test_archive_service.py:192` — 缺少真实 RAR 样本 `rar_samples/seektest.rar`
  2. `test_archive_service.py:206` — 缺少加密 RAR 样本 `rar_samples/rar5-hpsw.rar`
  3. `test_archive_service.py:217` — 缺少 solid RAR 样本 `rar_samples/unicode.rar`
  4. `test_import_service.py:80` — 本机已安装 Office 转换组件，跳过不可用分支
  5. `test_embedding_load_mode.py:89` — 当前环境无随项目分发的 `models/` 目录
  6. `test_office_converter.py:58` — 本机已安装 LibreOffice，跳过强制不可用分支
  7. `test_import_resilience.py:467` — 真实原包不存在（非本机环境）
- **警告**：8 条均为既有 `langchain-community` / `HuggingFaceEmbeddings` 弃用告警（非本轮引入）。
- **正式库安全核查**：`git_text_release/` 时间戳 `2026/11/25 18:21:50` 完全未变；`data/` 下全部 14 个 `*.db` 与 11 个 0 字节 `*.db-wal` 时间戳未变；仅 `tests/test_isolation_guard.py:39` 执行只读快照（`?mode=ro`）时 SQLite 在 `21:38:34` 触碰了 11 个 `*.db-shm` 共享内存索引文件（零数据写入，该用例本身已断言正式库逐库 SHA-256 与行数完全不变）。

---

## 6. 实际请求、数据库及截图证据路径

- **002-B 综合证据目录**：`E:\WORKBUDDY\Game\git_text_rework_002b\`
  - 全量 pytest：`full_pytest\full.xml`、`full_pytest\full.log`
  - 集成与边界：`integration\rework_all.xml`、`boundaries_8of8\boundaries.xml`
  - 002-B 增强版浏览器 E2E：`browser_002b_full_final_2\{e2e.log,server.log,data\,shots\}`
    - 截图已逐张人工目检：
      - `shots\rw002b-01-evidence-excluded-and-load-more.png`（展开 >10 条、错因补标提示、课件原页入口）
      - `shots\rw002b-02-textbook-pdf-page3.png`（PDF 第 3 页 / 共 3 页蓝色块与 `Page 3: Worked Examples`，下一页禁用）
      - `shots\rw002b-03-textbook-webp-page3.png`（WebP 第 3 页 / 共 3 页蓝色幻灯片图与真实文本摘录）
      - `shots\rw002b-04-practice-review-consolidate-reset.png`（题库耗尽重置提示与干净可重新作答状态）
      - `shots\rw002b-05-kp-mapping-persisted.png`（`一次方程` 刷新后仍保持「显式匹配 → 一元一次方程」及「解除显式绑定」）
  - 002-A 定向派发回归：`browser_002a_regression_final\{e2e.log,server.log,shots\}`
  - Phase 2 回归：`browser_phase2_regression\{e2e.log,server.log,shots\}`
  - Phase 1 主回归：`profile_graph_runs\run-20261227-212353-05e70b\{shots\e2e-report.json,logs\e2e.log}`
  - 旧掌握度一致性回归：`mastery_review_runs\run-20261227-212403-7114fc\review-consistency\wrong\{e2e-report.json,01..06-*.png}`
- **只读历史证据（未修改）**：
  - `E:\WORKBUDDY\Game\git_text_review_ca71bf1_20261227\`
  - `E:\WORKBUDDY\Game\git_text_rework_002a\`
  - `E:\WORKBUDDY\Game\git_text_rework_002a1\`

---

## 7. 两项补充核查（Extra A & Extra B）的复现与处理结论

1. **Extra A：失败后更改派发名单/参数重新发布**
   - **结论**：风险**真实存在**。修复前 `review_plan_service.publish_review_plan_as_assignment` 在 `find_assignment_by_review_plan` 命中 `draft` 时直接复用原草稿，忽略新提交的 `target_student_ids`、标题、截止日期、预计时长与题目列表（见 `sub_b_red.log` 中 2 项失败用例）。
   - **修复与验证**：比对全部 5 类发布参数。参数未变则幂等复用；参数变化且 `count_teacher_tasks_for_assignment == 0` 则调用 `td.update_assignment_atomic` 原子更新草稿后再发布；若存在残留任务或检查异常，明确抛错拒绝静默覆盖或误派发。已在 `tests/test_rework_002b_page_index_and_static.py` 全部通过（同参数复用、变更无残留原子更新、变更有残留拒绝）。
2. **Extra B：去重和清理期间新增引用的并发一致性**
   - **结论**：风险**真实存在**（同库 `learning.db` 的 `task_adjustments` / `plan_adjustments` 可在原无锁检查与 `BEGIN IMMEDIATE DELETE` 之间插入）。
   - **修复与验证**：在 `_ensure_teacher_task_unique_index` 与 `delete_orphan_teacher_tasks` 中将 `BEGIN IMMEDIATE` 前移至引用检查之前，在写锁内紧邻 `DELETE` 前复核同库与 `learning_loop.db` 全部引用；任何跨库查询异常一律回滚中止（0 行删除）。真实线程并发写 `task_adjustments` 与钩子注入 `task_adjustments`/`quiz_attempts` 反例均见 `tests/test_rework_002b_extra_b_race.py`（全部通过）。
   - **诚实边界**：SQLite 无法在单次本地事务中跨独立数据库文件（`learning.db` ↔ `learning_loop.db`）同时加原子锁；当前方案已完全消除同库竞态并将跨库窗口压缩至锁内紧邻删除前复核，若需彻底零窗口需未来统一单库或引入分布式事务协议。

---

## 8. 未解决风险与未验证边界

1. **`App.tsx` `/teacher` `routeKey` 首帧补参重建竞态（既有问题，建议纳入第四阶段）**：
   - `frontend/src/App.tsx:90-92` 仅对 `/me` 与 `/student` 固定 `routeKey = location.pathname`，对 `/teacher` 仍使用 `location.pathname + location.search`。当访问缺少 `&days=30` 的教师学情 URL 时，首帧 `onContextChange` 补写 `&days=30` 会触发 `AnimatePresence` 卸载重建整个 `TeacherPage`（实测 `StudentProfileDrawer` 在打开后 35ms 被销毁，同时重复拉取 `courses`/`classes`/`analytics`）。因原注释明确要求暂不改动 `/teacher` 契约，本批次未动 `App.tsx`，仅在 `e2e-rework-002a-targeted.cjs` 显式携带 `&days=30` 并记录待第四阶段统一治理。
2. **PPTX 页面图来源边界**：
   - 002-B 增强版浏览器 E2E 中 PDF（3 页彩色标识文档）通过 PyMuPDF 真实生成并经 `/api/.../materials` 真实上传；PPTX 的 3 页 WebP 页面图与缺图课件摘录因无真实带图 PPT 原稿夹具，使用 Pillow + `page_index` 写入隔离库，**不等同于真实 Office/LibreOffice 导入全链路浏览器验收**（LibreOffice 转换本身已在全仓 pytest `test_office_converter.py::test_real_legacy_ppt_conversion_extracts_fact` 中实测通过）。
3. **旧掌握度一致性 E2E 仅执行了 `wrong` 单场景**：
   - 受耗时与范围控制，本轮在 Node `v24.15.0` 上实跑了 `--scenario wrong`（170/170 通过），其余 5 个场景（`correct`、`all-reviews`、`all-answered`、`wrong-correct`、`correct-wrong`）留待 `003` 独立复验按需抽测或全跑。
4. **截图动画偏移（非功能缺陷）**：
   - `rw002b-01`、`rw002b-05` 因 `waitForSelector` 后立即截图，Ant Design Drawer 滑入动画尚未结束，视觉上略有横向偏移，功能与数据断言均完整通过。
5. **跨库非 2PC 边界与 `data/*.db-shm`**：
   - `teaching.db` ↔ `learning.db` ↔ `learning_loop.db` 仍采用补偿清理 + 幂等恢复 + 读侧过滤；`tests/test_isolation_guard.py:39` 读取正式库未使用 `?immutable=1`，会在只读校验时触碰 `*.db-shm`（建议第四阶段改为 `immutable=1` 或只读副本）。
6. **既有 `langchain-community` 弃用告警与 7 项样本缺失跳过**：见 §5.4，非本轮回归。

---

## 9. Git 工作区状态

- 分支：`master...origin/master`，HEAD：`ca71bf1`（未提交、未推送、未创建标签）。
- 累计未提交修改（含 002-A + 002-A.1 + 002-B）：32 个 tracked 文件（`+2401 / -499` 行，另加本报告与 `PROJECT_HANDOFF.md` 更新）：
  - `api/{app.py, routes/quiz.py, routes/teacher.py, routes/tutor.py}`
  - `services/{assignment_service, class_analytics, graph_bridge, learning_data, learning_events, learning_evidence, learning_service, mastery_service, page_index, question_bank_service, quiz_service, review_plan_service, student_feedback, teaching_data}.py`
  - `frontend/src/{api/teacher.ts, pages/ProfilePage.tsx, components/KnowledgeGraph/learningState.ts, components/LearningEvidence/index.tsx, components/PdfViewer/PdfCanvasViewer.tsx, components/Teacher/fusion/KpMappingDrawer.tsx, components/Teacher/fusion/ReviewPlanPanel.tsx, components/TextbookPageDrawer.tsx, components/TutorWorkspace/PracticeCard.tsx, components/TutorWorkspace/index.tsx}`
  - `tests/{test_teacher_grading, test_teacher_module, test_teacher_student_fusion}.py`
  - `docs/integration/PROJECT_HANDOFF.md`
- 新增未跟踪文件：
  - `docs/integration/{16_PHASE23_INDEPENDENT_REVIEW, 17_PHASE23_REWORK_A, 18_PHASE23_REWORK_B}.md`
  - `scripts/e2e/{e2e-rework-002a-targeted, e2e-rework-002b-full}.cjs`
  - `tests/test_rework_002a_{quiz_access_and_reveal, assignments_and_publish, analytics_and_scope}.py`
  - `tests/test_rework_002a1_dedupe_and_publish_recovery.py`
  - `tests/test_rework_002b_{mastery_evidence_clinic, page_index_and_static, kp_mapping_and_graph, extra_b_race}.py`

---

## 10. 各代理分工、模型、耗时与可获取费用统计

| 代理 | 会话 ID | 模型（`reasoning_effort`） | 负责范围 | 时段与耗时 | Token / 费用 |
| --- | --- | --- | --- | --- | --- |
| A 组 | `5d6bd8c4-abd8-40a8-9b0b-d420fa2fcaa9` | `pro`（未公布／未确认） | `P1-01`、`P2-02`、`P2-03`、`P2-08` 后端与专项测试 | `11:12:50`–`11:21:42`（约 8m52s） | 未知（平台未暴露） |
| B 组 | `18771766-dd6f-4119-ba47-9d2d7971aeed` | `pro`（未公布／未确认） | `P1-02`、`P2-13`、Extra A 与专项测试 | `11:12:58`–`11:18:40`（约 5m42s） | 未知 |
| C 组 | `dd7bbc83-7d72-40da-87d0-b9bba2d71aac` | `pro`（未公布／未确认） | `P1-10`、`P2-11`、`P2-04`、`P2-08` 图谱/错因与专项测试 | `11:13:04`–`11:20:25`（约 7m21s） | 未知 |
| D 组 | `39432ddf-8891-44c7-a29f-d537ad08b3cd` | `flash`（未公布／未确认） | Extra B、`P2-09`/`P2-10` 前端与 `e2e-rework-002b-full.cjs`（写完所有文件后于 `11:21:50` 遇 429 配额上限） | `11:13:12`–`11:21:50`（约 8m38s） | 未知 |
| 主代理 | 当前主会话 | 主代理默认模型（未公布／未确认） | 架构分工、`graph_bridge` / `learningState` / `teacher.ts` / `TutorWorkspace` 集成修复、5 套浏览器 E2E、全仓 `pytest -n 4`、`002a` `routeKey` 根因排查、报告与交接 | 全程 | 未知 |

> 说明：本批次所有测试与浏览器验收全程离线运行，**零付费外部模型调用**。
