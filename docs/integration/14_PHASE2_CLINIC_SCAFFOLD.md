# 14 第二阶段：图谱驱动「错因诊所 × 阶梯引导 × 同考点巩固闭环 + 证据口径分列」

> 日期：2026-12-26　基线：`master @ bb7797e`（`phase1-profile-graph-20261226`）
> 状态：**DSH 已完成开发与定向/隔离浏览器自验，待独立复验与用户签收**。

---

## 1. 阶段目标与解决的问题

在第一阶段「个人学情档案 × 知识图谱融合」签收底座上，补齐学生从「定位薄弱点」到「真正把题练会、证据透明可查」的核心闭环，同时落地第一阶段交接记录中的非阻断改进建议：

| 模块 | 解决的问题 | 交付能力 |
|---|---|---|
| **证据口径分列**（阶段一交接建议项落地） | 原图谱与证据面板仅显示「有效证据（独立作答数）」，学生重练或看解析重做后难以一眼看清复习与排除项如何影响掌握度 | 后端 `learning_evidence` / `graph_bridge` / `student_feedback` 统一输出 `review_count`、`excluded_count` 与 `attempt_breakdown`（独立证据 / 有效复习 / 看答案后练习 / 待判分）；保持 `evidence_count = 独立作答数` 既有契约不变，前端分列展示「有效证据（权重 1）」「有效复习（权重 0.5）」与「看答案后练习（不计掌握）」 |
| **图谱错因诊所** | 作业或历史练习答错时若未标记错因，进入知识图谱证据面板后无法补标，也缺少单知识点的错因聚合与改进策略 | 后端新增 `summarize_kp_error_clinic`（单知识点错答数、已标/未标数、错因占比与确定性改进建议）；学生端证据面板支持对未标错因的错答卡**现场一键补标**并实时刷新错因诊所（保留展开态不跳回折叠），师生证据面板同步可见 |
| **阶梯引导与诚实看解析** | 伴学 `PracticeCard` 原先无阶梯提示与显式看解析入口，且 `/api/tutor/practice/answer` 未透传 `used_hint` / `student_steps`；`/api/quiz/reveal/{id}` 缺少学科读权限校验 | ① 已录教师提示的题逐级展开 `hints`，未录提示的题由 `build_scaffold_hints` 生成零答案泄露的苏格拉底两步自检引导，提交时如实记录 `used_hint` 并在证据卡展示「用过提示」标签；② 显式点击「卡住了，先看解析」先校验 `require_subject_read`（外班学生 403），展开参考答案与诚实声明，随后提交自动记 `after_reveal`，绝不虚增掌握度 |
| **离线优先的同考点巩固闭环** | 答错或看解析重做后原先「再练一道」直接走在线流式出题，无模型 Key 或题库尚有同考点题时体验割裂 | `PracticeCard` 与 `TutorWorkspace` 新增「巩固下一道同考点题 / 同考点题库巩固」离线题库优先路径，先引导完成当前知识点的其他未答/复测题真实检验掌握，AI 变式出题保持显式按需触发 |

---

## 2. 范围边界与不变契约

1. **掌握度算法零回退**：完全沿用 `services/mastery_service.py` 签收口径（独立权重 `1`、每题最新有效复习权重 `0.5`、`after_reveal` 与自评答对不计入、有效零分保留、待判分不计零）。
2. **零自动模型/揭晓请求**：进入伴学针对性练习页、展开阶梯提示、普通提交作答均**不自动触发** `/api/quiz/reveal/*`、`/api/tutor/stream` 或 `/api/quiz/variant`；仅用户显式点击对应按钮时触发。
3. **权限与答案隔离**：`to_public()` 与 `build_scaffold_hints()` 仅读取公开元数据，绝不接触 `correct_option_id` / `reference_answer` / `explanation`；`POST /api/quiz/reveal/{question_id}` 新增 `require_subject_read` 校验，拦截跨课程越权读取答案。
4. **数据库无破坏性迁移**：全部复用既有 `quiz_questions`（`hints_json` / `scoring_points_json`）与 `quiz_attempts`（`used_hint` / `error_code` / `error_note` / `attempt_kind`）列，新旧代码双向兼容。

---

## 3. 变更文件清单

- **后端服务与路由**
  - `services/learning_evidence.py`：新增 `ERROR_CAUSE_ADVICE`、`summarize_kp_attempt_breakdown`、`summarize_kp_error_clinic`，`serialize_evidence_attempt` 补充 `used_hint`，证据与状态输出 `review_count` / `after_reveal_count` / `excluded_count` / `attempt_breakdown` / `error_clinic`。
  - `services/graph_bridge.py`：学生/教师个人图谱节点与 `knowledge_point_links` 同步补充 `review_count` 与 `excluded_count`。
  - `services/student_feedback.py`：学生统一反馈知识点条目同步补充 `review_count` 与 `excluded_count`。
  - `services/quiz_service.py`：新增 `build_scaffold_hints`（未设教师提示时提供零答案泄露阶梯引导）；`reveal_answer` 补充 `correct_option_text`。
  - `api/routes/quiz.py`：`POST /api/quiz/reveal/{question_id}` 补齐 `require_subject_read` 学科权限校验。
  - `api/schemas/tutor_schema.py` & `api/routes/tutor.py`：`PracticeAnswerRequest` 与 `/api/tutor/practice/answer` 补齐 `used_hint`、`student_steps` 透传。
- **前端界面与接口**
  - `frontend/src/api/student.ts` & `frontend/src/api/tutor.ts`：补充 `ERROR_CAUSE_ADVICE`、`KnowledgeAttemptBreakdown`、`KnowledgeErrorClinic`、`revealAnswer` 选项文本及 `answerPractice` 的 `used_hint` / `student_steps` 类型。
  - `frontend/src/components/LearningEvidence/index.tsx`：分列展示「有效证据」「有效复习」「看答案后练习」；新增「错因诊所」聚合卡片、作答卡「用过提示」标签与学生端错答卡现场一键补标错因（补标/刷新保持历史展开状态）。
  - `frontend/src/components/KnowledgeGraph/index.tsx`：节点详情浮层在存在有效复习时并列展示 `有效复习 N 题`。
  - `frontend/src/components/TutorWorkspace/PracticeCard.tsx` & `frontend/src/components/TutorWorkspace/index.tsx`：新增逐级阶梯提示、显式「卡住了，先看解析」诚实重做面板、错因改进建议卡片，以及离线题库优先的「巩固下一道同考点题 / 同考点题库巩固」联动。
- **测试与隔离验收脚本**
  - `tests/test_phase2_error_clinic_and_scaffold.py`：覆盖脚手架提示零答案泄露、跨班 `reveal` 403 权限拦截、`used_hint` + `after_reveal` 不虚增掌握度、独立+复测后师生五处视图分列指标与错因诊所完全一致。
  - `scripts/e2e/e2e-phase2-clinic-scaffold.cjs`：Playwright + 系统 Edge 隔离真实浏览器全链路验收。

---

## 4. 本轮实跑验证结果

- **静态检查与前端构建**
  - `venv\Scripts\python.exe -m ruff check .`：**All checks passed!**（0 告警）
  - `npm run lint`（`--max-warnings 0`）：**0 错误 / 0 警告**
  - `npm run build`（`tsc && vite build`）：**PASS**
- **Pytest 回归（隔离测试目录，正式 `data/` 零写入）**
  - 新增 `tests/test_phase2_error_clinic_and_scaffold.py`：**2 passed**
  - 阶段一 + 阶段二全部 19 个关联测试套件并行回归（`-n 4`）：**173 passed, 0 failed**
- **Playwright + Edge 隔离真实浏览器 E2E（禁用全部在线模型 Key，正式 `data/` 零写入）**
  - 第二阶段闭环 `scripts/e2e/e2e-phase2-clinic-scaffold.cjs`：**21 PASS / 0 FAIL**（含外班 `reveal` 403 拦截、教师提示与无提示题苏格拉底脚手架零泄题、显式看解析 `after_reveal` 不虚增掌握度、同考点题库巩固与复测、图谱证据分列「有效证据 2 次 / 有效复习 2 题 / 看答案后练习 1 次」、证据卡现场补标错因实时更新且不重置历史展开态、师生双端分列与错因诊所一致、0 违规自动请求、0 运行时页面错误；3 张实机截图已逐张人工核验）。
  - 第一阶段档案×图谱主回归 `scripts/e2e/run_profile_graph_e2e.ps1`（隔离临时目录 + 端口 8015）：**144 PASS / 0 FAIL**（含 390px 移动端零横向溢出、权限 P01–P13、公共图谱文件不变 G01–G03）。

### 复跑命令

```powershell
Remove-Item Env:\PYTHONPATH -ErrorAction SilentlyContinue
.\venv\Scripts\python.exe -m ruff check .
.\venv\Scripts\python.exe -m pytest tests/test_phase2_error_clinic_and_scaffold.py -q
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\e2e\run_profile_graph_e2e.ps1 -RunRoot "$env:TEMP\rag_p1_verify" -Port 8015
```
