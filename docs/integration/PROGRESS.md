# 融合进度追踪（PROGRESS）

> **[已归档 / 历史进度]** 本文记录 2026-12-20 教师端×学生端融合初期进度，**不再维护最新状态**。
> 当前唯一权威状态见 [PROJECT_HANDOFF.md](PROJECT_HANDOFF.md)。

- 基线：`master @ 64733a7`，`redesign/teacher-workflow @ c023605`，`merge-base @ 3ad7ae7`
- 隔离工作树：`D:\项目\RAG\Langchain-RAG-integration`（`feature/teacher-student-integration`）
- 隔离 Python 3.12 环境：`D:\项目\RAG\venv-integration`（`torch==2.16.0+cpu`）

## 已完成
- [x] 环境准备与分支/热点核实（11 个冲突热点 + 保护名单）
- [x] 加法数据库迁移（`learning_data.py`、`teaching_data.py`、`quiz_service.py`、`teacher_grading.py`）
- [x] 统一学情扩展与讲评方案/现场补测服务（`class_analytics.py`、`review_plan_service.py`、`api/routes/teacher.py`、`api/routes/quiz.py`）
- [x] 前端融合组件与工作台升级（`expr.ts`、`stepDiff.ts`、`StepDiffDrawer`、`PracticeHints`、`LivePretestModal`、`BarCompare`、`ClassRanking`、`StudentProfileDrawer`、`ReviewPlanPanel`、`StudentAttemptsDrawer`、`AnalyticsPanel`、`StudentsPanel`、`TeacherPage`）
- [x] 死代码清理（`ChatBox/`、`CoursePrepPanel.tsx`、`CollapsiblePanel/`、`UserProfileDashboard/`、`POST /api/models/switch`）
- [x] `ruff check .` = 0；`npm run lint` = 0 错 0 警；`npm run build` = PASS
- [x] 定向回归 123/123 PASS；新增融合回归 5/5 PASS；全量 `pytest tests -n 4` = **1230 项（1223 PASS / 0 FAIL / 7 环境跳过）**
- [x] Playwright + Edge 融合闭环 E2E = **25 PASS / 0 FAIL**（并修复 `compareClasses` 403、补弱标题题数不一致、抽屉弹窗 `zIndex` 三个问题）
- [x] 全部 7 份 `docs/integration/` 文档及 `AGENTS.md` §13 已落盘
- [x] 最终 polish 构建（`lint` 0 错 0 警 + `tsc && vite build` 20.57s）通过，并在 `feature/teacher-student-integration` 完成本地提交（第 1 轮已合入 `master @ f9d544a` 并清理分支与 worktree）

## 第 2 轮：结构化题目管理与收尾清理（2026-12-20，未提交待用户审阅）
- [x] 补全后端结构化题目 CRUD API 与严格校验（`services/question_bank_service.py`、`api/routes/teacher.py`：列表/详情/新建/编辑锁定/删除约束/`page-index-pages`）
- [x] 接入教师端 `QuestionBankPanel`（`TeacherPage` `prep=bank`）与草稿作业「从题库选题」（`AssignmentsPanel`），修复 CSS 路径与 ESLint 警告
- [x] 收尾清理：删除 `DashboardPanel.tsx`，移除 `highlight.js`（含 `package-lock.json` 与 `.hljs`）；核实保留 `/api/education/*`、`/api/learning/*`（有测试/脚本依赖）
- [x] 本轮验证：`ruff` 0；`test_question_bank.py` 4/4；全量 `pytest tests -n 4` = **1238 项（1232 PASS / 0 FAIL / 0 ERROR / 6 环境跳过，235.17s）**；`npm run lint` 0 错 0 警；`npm run build` 23.54s PASS；Playwright E2E = **35 PASS / 0 FAIL**
- [x] 新增验收文档 `docs/integration/08_QUESTION_BANK.md`（未自动提交/推送，保留在 `master` 工作区）
