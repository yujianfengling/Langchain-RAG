# 知学 AI 教育平台｜当前项目交接

> 更新日期：2026-12-26 · 阶段二与阶段三收官成果**已签收并提交至 `master`（`6bc504a`）**；第四阶段「全站最后一公里体验与稳定性打磨」4 项可执行待办已写入下方，下一会话直接按序执行。

## 版本与工作区现场

- 分支：`master`（跟踪 `origin/master`），阶段二+三已提交 HEAD：`6bc504a`（《完成阶段》，前序第一阶段基线为 `bb7797e` / [`phase1-profile-graph-20261226`](https://github.com/yujianfengling/Langchain-RAG/tree/phase1-profile-graph-20261226)，详见 [第一阶段签收记录](13_PHASE1_ACCEPTANCE.md)、[第二阶段报告](14_PHASE2_CLINIC_SCAFFOLD.md)、[第三阶段收官报告](15_PHASE3_FULL_CLOSURE.md)）。
- 当前工作区：仅本交接文档 `docs/integration/PROJECT_HANDOFF.md` 更新待提交；`6bc504a` 已完整纳入以下阶段二+三成果：
  - **图谱证据分列与错因诊所 / 阶梯引导**：`services/learning_evidence.py`、`services/graph_bridge.py`、`services/student_feedback.py`、`services/quiz_service.py`（`build_scaffold_hints` 零泄题脚手架）、`api/routes/quiz.py`（`reveal` 补齐 `require_subject_read`）、`api/routes/tutor.py`、`frontend/src/components/LearningEvidence/index.tsx`、`frontend/src/components/KnowledgeGraph/index.tsx`、`frontend/src/components/TutorWorkspace/PracticeCard.tsx` & `index.tsx`。
  - **课件原页高亮对照**：新增 `frontend/src/components/TextbookPageDrawer.tsx`（PDF 画布高亮 → `page_index` 页面图 → 原文摘录三级平滑回退），证据面板作答卡、错题本与伴学练习卡均可一键直达原页。
  - **分层补弱派发与完成率口径**：`services/teaching_data.py`（`assignments.target_student_ids_json` 幂等迁移）、`services/assignment_service.py`、`services/review_plan_service.py`、`services/class_analytics.py`（`_task_completion` 严格只计本班正式作业任务，分层作业按目标学生计分母且非目标生不可见/直连 `403`）、`frontend/src/components/Teacher/fusion/ReviewPlanPanel.tsx`。
  - **待确认知识点映射认领 & 步骤全览**：`GET/POST /api/teacher/courses/{course_id}/kp-mappings` + 新增 `frontend/src/components/Teacher/fusion/KpMappingDrawer.tsx`（挂载于 `AnalyticsPanel.tsx` 知识点与图谱页）；`stepDiff.ts` & `StepDiffDrawer.tsx` 默认折叠、支持一键展开首分歧后的完整参考步骤。
  - **工程清理**：物理删除 0 生产调用的 `rag/multimodal/pdf/processors/vision_processor.py` 并收敛 `test_processors.py` / `test_trial_permission_guards.py`；`api/app.py` 迁移至 FastAPI `lifespan`；`frontend/dist` 已同步重新构建。
  - **新增测试与脚本**：`tests/test_phase2_error_clinic_and_scaffold.py`、`tests/test_phase3_textbook_subgroup_mapping.py`、`scripts/e2e/e2e-phase2-clinic-scaffold.cjs`。
- 后台任务：**无运行中后台进程或服务**（所有隔离验收 `uvicorn` 均已退出并清理临时目录，正式 `data/` 零改动）。

## 必须保持的核心契约

- 掌握度与证据口径不变：独立证据权重 `1`（`evidence_count` 仍表示独立作答数）、每题最新有效复习权重 `0.5`（单列 `review_count`）、`after_reveal` 与不采信自评不计入掌握度、待判分不计零分、现场补测与正式成绩严格分离。
- 权限与零自动外部调用不变：进入练习、展开提示、普通提交均不自动触发 `/api/quiz/reveal/*`、`/api/tutor/stream` 或 `/api/quiz/variant`；`teacher_only` 课件原件、标准答案及跨班/非定向作业均对无权学生严格隔离。

## 本轮实跑验证与环境边界

- **本轮实跑通过**：
  - 静态与构建：`ruff check .` 0 告警；`npm run lint`（`--max-warnings 0`）0 错 0 警；`npm run build` 通过；`git diff --check` 通过。
  - 全量 Pytest（隔离目录 `git_text_test_data/`）：**全仓 1,370 项测试 1,364 passed / 6 skipped / 0 failed**（注：Windows PowerPoint 桌面单实例 COM 用例 `tests/test_office_converter.py` 在 `-n 4` 多进程并发抢占 COM 时偶发冲突，按 [AGENTS.md](../../AGENTS.md) §1 串行复跑 100% 通过）。
  - 三套隔离真实浏览器 E2E（Playwright + Edge，禁用全部在线模型 Key）：`scripts/e2e/e2e-phase2-clinic-scaffold.cjs` **26 PASS / 0 FAIL**（含 4 张新增 UI 截图人工核验）；`scripts/e2e/run_profile_graph_e2e.ps1` **144 PASS / 0 FAIL**；`scripts/e2e/e2e-integration.cjs` **40 PASS / 0 FAIL**。
- **未验证 / 环境边界**：本轮在无在线大模型 Key 下验证离线确定性链路，未实调在线 API 生成 AI 变式题；`scripts/e2e/e2e-mastery-review-consistency.cjs` 依赖 Node ≥ 22.16（`node:sqlite`），本机当前 Node 为 `v20.18.0`（对应后端一致性套件 `tests/test_mastery_review_consistency.py` 31 项已全过）。

## 下一步可执行动作与通过标准（第四阶段：最后一公里体验与稳定性打磨）

> 说明：用户在提交阶段二+三成果后，新会话先 `git log -1` 核实最新 HEAD，再按序推进以下 4 项精修：

1. **打通「任务与复习」与「待清错题 / 学习成果」跳转闭环**
   - 入口：`frontend/src/pages/TasksPage.tsx`、`frontend/src/pages/StudentLearningPage.tsx`、`frontend/src/pages/ProfilePage.tsx`、`services/quiz_service.py`（核对 `list_wrong_questions` 返回 `knowledge_point_id`）。
   - 目标：修复 `TasksPage` 点「开始复习 / 重做错题 / 再做一次」缺少 `action=review|practice` 与稳定 `kpId` 导致伴学页未自动拉起 `PracticeCard` 的断点；为 `TasksPage` 与 `ProfilePage`「错题与成果」中的待清错题接入 `TextbookPageDrawer`（一键看课件原页）与跳回图谱节点定位；让「最近学习成果」可点击跳回伴学打开对应笔记/学习路线。
2. **教师课堂讲评与题库列表接入「课件原页同屏对照」**
   - 入口：`frontend/src/components/Teacher/fusion/ReviewPlanPanel.tsx`、`frontend/src/components/Teacher/QuestionBankPanel.tsx`、复用 `frontend/src/components/TextbookPageDrawer.tsx`。
   - 目标：将讲评方案优先讲评题与题库列表中的静态「教材第 X 页」标签升级为可点击原页预览按钮，支持课堂讲评与答辩演示同屏滑出 PDF 原页/摘录。
3. **学生个人学情档案「一键导出学情与图谱诊断简报」**
   - 入口：`frontend/src/pages/ProfilePage.tsx`（纯前端基于当前已加载的权威 `feedback` + `graphNodes` + `wrongs` 生成，零额外模型调用）。
   - 目标：新增轻量「导出学情诊断简报（Markdown）」按钮，结构化汇总当前学科掌握分布、薄弱先修根因、高频错因诊所建议、待清错题出处与到期复习清单。
4. **底层并发与测试环境两处小刺根治**
   - 入口：`services/office_converter.py`、`tests/conftest.py`。
   - 目标：为 Windows Office COM 转换在进程内 `_COM_LOCK` 之外增加跨进程文件锁，根治 `pytest -n 4` 多 worker 并发抢占 PowerPoint COM 偶发失败；将 `tests/conftest.py` 事件循环探活升级为 Python 3.12 无弃用告警写法。
- **第四阶段通过标准**：`ruff check .`、`npm run lint --max-warnings 0`、`npm run build` 全零告警；新增第四阶段专项测试与隔离浏览器 E2E 覆盖上述 1～3 链路且全过；`pytest tests -n 4` 全量一次零失败（含 `test_office_converter.py` 并行无冲突）且无 `conftest.py` 事件循环 `DeprecationWarning`。
