# 15 第三阶段收官：课件原页定位 × 分层补弱派发 × 映射治理与步骤全览 × 工程清理

> 日期：2026-12-26　基线：`master @ bb7797e`（标签 `phase1-profile-graph-20261226`）+ 第二阶段未提交工作区
> 状态：**DSH 已完成阶段二 + 阶段三全部增量开发、工程清理、全量 1,370 项 Pytest 与三套隔离浏览器 E2E 验收，待独立复验与用户签收**。

---

## 1. 四项交付概览

在[第二阶段](14_PHASE2_CLINIC_SCAFFOLD.md)（证据口径分列 + 图谱错因诊所 + 阶梯引导与诚实看解析 + 离线同考点巩固）基础上，一次性补齐师生高频真实痛点并清理历史工程债：

| 编号 | 模块 | 解决的问题与交付能力 |
|---|---|---|
| **①** | **错题与图谱证据直达课件原页对照** | `learning_evidence`、`student_feedback`、`quiz_service.list_wrong_questions` 完整透传脱敏 `textbook_source` 元数据（零标准答案泄露）；新增通用 `TextbookPageDrawer.tsx`，支持 PDF 二进制 + `PdfCanvasViewer` 页级/框级高亮、`page_index` 页面图（WebP）与原文摘录三级平滑回退及上下翻页，接入图谱证据面板（作答卡 + 错题本）与伴学 `PracticeCard`。 |
| **②** | **按薄弱学生精准分层派发补弱 + 班级完成率口径修正** | `assignments` 幂等新增 `target_student_ids_json` 列；`assignment_service` / `review_plan_service` 支持整班派发（默认兼容）与仅向失分/待补测学生精准分层派发（自动排除本次优先题全对的满分生），同班非目标学生列表不可见、直连 `403` 且不物化陪跑任务；`class_analytics._task_completion` 修正为严格统计本班已发布/已关闭作业任务（绝不混入学生私人复习任务或跨班任务），分层作业分母严格对齐目标学生数。 |
| **③** | **待确认知识点映射一键认领 + 步骤对比展开完整参考步** | `graph_bridge` 新增 `list_course_kp_mappings`、`set_explicit_kp_graph_mapping`（原子写回图谱节点 `knowledge_point_ids` 并即时清理 `_GRAPH_MEM_CACHE`），教师端新增 `GET/POST /api/teacher/courses/{id}/kp-mappings` 与 `KpMappingDrawer.tsx`（挂载于班级学情「知识点与图谱」），一键认领 `contained`/`ambiguous` 候选并支持可逆解绑；`stepDiff.ts` & `StepDiffDrawer.tsx` 默认保持阶段一首分歧对齐契约不变，新增一键展开首分歧点后的其余完整参考步骤。 |
| **④** | **工程卫生清理（[AGENTS.md](../../AGENTS.md) §8 落地）** | 六向引用核查确认 0 生产调用后，按方案一物理删除重复视觉处理器 `rag/multimodal/pdf/processors/vision_processor.py`（PDF 视觉统一走 `MultimodalEnricher`），同步收敛 `test_processors.py` 与 `test_trial_permission_guards.py`；`api/app.py` 的 `@app.on_event("startup")` 迁移至 FastAPI `lifespan` 上下文管理器，消除测试启动弃用告警。 |

---

## 2. 关键安全与兼容契约

1. **加法兼容、零破坏**：`assignments.target_student_ids_json` 为空时完全等价于既有整班作业；`StepDiffDrawer` 默认折叠后续参考步，第一阶段 `D1_07` / `D1_08` 断言零改动全过；`wrong_questions` 仅增补脱敏 `textbook_source`（已在 `tests/test_knowledge_evidence_phase1.py` 同步更新白名单注释并校验不含任何答案字段）。
2. **权限严格闭环**：
   - 分层定向作业对同班非目标学生返回 `403`（不泄露题目、不补建任务、不计缺交）；传入非本班在读学生 ID 创建/发布作业返回 `400`。
   - `/api/teacher/courses/{course_id}/kp-mappings` 强制 `require_course_teacher` 校验，学生与非本课教师访问均返回 `403`。
   - `TextbookPageDrawer` 读取原文件与页面图继续走 `require_subject_read` + `_student_visible_names`，`teacher_only` 草稿文件绝不向学生泄露原件。

---

## 3. 新增与修改文件清单（阶段二 + 阶段三合计）

工作区合计：**29 个已跟踪修改文件 + 1 个已跟踪删除文件 + 7 个新增文件**（正式 `data/` 零写入）：

- **后端（15 个改动 + 1 个删除）**：`api/app.py`、`api/routes/quiz.py`、`api/routes/teacher.py`、`api/routes/tutor.py`、`api/schemas/tutor_schema.py`、`rag/multimodal/pdf/processors/__init__.py`、删除 `rag/multimodal/pdf/processors/vision_processor.py`、`services/assignment_service.py`、`services/class_analytics.py`、`services/graph_bridge.py`、`services/learning_evidence.py`、`services/quiz_service.py`、`services/review_plan_service.py`、`services/student_feedback.py`、`services/teaching_data.py`。
- **前端（11 个改动 + 2 个新增，含同步刷新的 `frontend/dist`）**：`frontend/src/api/student.ts`、`frontend/src/api/teacher.ts`、`frontend/src/api/tutor.ts`、`frontend/src/components/TextbookPageDrawer.tsx`（新增）、`frontend/src/components/KnowledgeGraph/index.tsx`、`frontend/src/components/LearningEvidence/index.tsx`、`frontend/src/components/Teacher/AnalyticsPanel.tsx`、`frontend/src/components/Teacher/fusion/KpMappingDrawer.tsx`（新增）、`frontend/src/components/Teacher/fusion/ReviewPlanPanel.tsx`、`frontend/src/components/Teacher/fusion/StepDiffDrawer.tsx`、`frontend/src/components/Teacher/fusion/stepDiff.ts`、`frontend/src/components/TutorWorkspace/PracticeCard.tsx`、`frontend/src/components/TutorWorkspace/index.tsx`。
- **测试、脚本与文档（3 个改动 + 5 个新增）**：`tests/test_phase2_error_clinic_and_scaffold.py`（新增）、`tests/test_phase3_textbook_subgroup_mapping.py`（新增）、`tests/test_knowledge_evidence_phase1.py`、`tests/test_processors.py`、`tests/test_trial_permission_guards.py`、`scripts/e2e/e2e-phase2-clinic-scaffold.cjs`（新增，覆盖阶段二+三全链路）、`docs/integration/14_PHASE2_CLINIC_SCAFFOLD.md`（新增）、`docs/integration/15_PHASE3_FULL_CLOSURE.md`（新增）、`docs/integration/PROJECT_HANDOFF.md`。

---

## 4. 本轮实跑验证证据

1. **静态检查与构建**：
   - `python -m ruff check .`：**PASS（0 告警）**
   - `npm run lint`（`--max-warnings 0`）：**PASS（0 错误 / 0 警告）**
   - `npm run build`（`tsc && vite build`）：**PASS**
   - `git diff --check`：**PASS（0 空白或冲突瑕疵）**
2. **全量与专项 Pytest（全部在隔离测试目录运行，正式 `data/` 零写入）**：
   - 新增 `tests/test_phase2_error_clinic_and_scaffold.py`：**2 passed**
   - 新增 `tests/test_phase3_textbook_subgroup_mapping.py`：**3 passed**（同时断言 `vision_processor.py` 已删除且 `TestClient(app)` 零 `on_event` 弃用告警）
   - 视觉清理回归 `tests/test_processors.py` + `tests/test_trial_permission_guards.py`：**49 passed**
   - 全量 `python -m pytest tests -n 4` + 串行复核 Windows PowerPoint COM 单实例用例 `tests/test_office_converter.py` 与更新后的 `tests/test_knowledge_evidence_phase1.py`：**全仓 1,370 项测试 1,364 passed / 6 skipped / 0 failed**。
3. **三套隔离真实浏览器 E2E（Playwright + 系统 Microsoft Edge，禁用全部在线模型 Key）**：
   - 阶段二+三新增全链路 `scripts/e2e/e2e-phase2-clinic-scaffold.cjs`：**26 PASS / 0 FAIL**（人工核验 `p3-01-textbook-page-drawer.png`、`p3-02-kp-mapping-drawer.png`、`p3-03-stepdiff-full-ref.png`、`p3-04-targeted-remedial-modal.png`，0 自动外部模型/揭晓请求，0 页面运行时异常）
   - 第一阶段主回归 `scripts/e2e/run_profile_graph_e2e.ps1`：**144 PASS / 0 FAIL**
   - 既有融合与题库全链路 `scripts/e2e/e2e-integration.cjs`：**40 PASS / 0 FAIL**
