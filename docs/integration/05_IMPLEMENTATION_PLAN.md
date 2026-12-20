# 05 实施记录（Implementation Log）

本文件记录本次融合实际执行的关键步骤与改动范围（非空计划）。

## 阶段一：环境与基线
- 核实 `origin/master = 64733a7`、`origin/redesign/teacher-workflow = c023605`、`merge-base = 3ad7ae7`。
- 发现本机系统级 `PYTHONPATH=D:\Lib\site-packages`（pydantic 1.x 会遮蔽 venv），所有 Python/pytest/uvicorn 均显式移除该变量。
- 基于 `master` 创建独立 worktree `D:\项目\RAG\Langchain-RAG-integration` 与分支 `feature/teacher-student-integration`。
- 使用 `uv` 在 `D:\项目\RAG\venv-integration` 创建 Python 3.12 隔离环境，先装 `torch==2.16.0+cpu`，再装 `requirements.txt` 其余 147 个包；`frontend/node_modules` 通过目录联接复用（`package.json` 无变更）。

## 阶段二：数据层加法迁移
- `services/learning_data.py`：`quiz_questions` 新增 5 列，`quiz_attempts` 新增 5 列，新增 `attempt_scoring_points` 表；新增五状态常量及 `derive_attempt_score_and_status()` 统一推导函数。
- `services/teaching_data.py`：`assignments` 新增 `source_review_plan_id` / `purpose`；新增 `review_plans`、`live_pretest_records` 两张表及配套 CRUD。
- `services/quiz_service.py`：`persist_questions` / `to_public` / `submit_attempt` / `self_evaluate` 兼容可选分值、评分点、参考步骤、学生步骤、提示、教材出处；严格保持答案隔离。
- `services/teacher_grading.py`：支持可选 `score` / `scoring_detail` 部分得分改判与范围校验，并同步写入 `attempt_scoring_points`。

## 阶段三：后端统一服务与路由
- `services/class_analytics.py`：扩展 `class_overview(assignment_id=...)`（严格沿用 `source_task_id` 归属）、`score_summary`（五状态 + 合并得分率）、`score_bands`、`ranking`（并列同名次）、`assignment_trends`；新增 `question_wrong_students`、`compare_classes`、`student_profile_detail`。
- `services/review_plan_service.py`：新增基于真实作答与现场补测的三段论讲评方案生成、落库、一键发布为补弱作业，以及 `live_pretest_records` 读写和 `page_index` 教材出处检索。
- `api/routes/teacher.py`：新增 9 个融合接口并升级 `RegradeRequest`；`_student_row` 补齐 `class_id`、`course_id`。
- `api/routes/quiz.py`：`SubmitAnswerRequest` 增加可选 `student_steps`。

## 阶段四：前端融合与样式隔离
- `frontend/src/api/teacher.ts`：补齐全部融合接口 TypeScript 类型与调用封装。
- 新增 `frontend/src/components/Teacher/fusion/`：`expr.ts`、`stepDiff.ts`、`teacherFusion.css`（`.tf-` 作用域）、`PracticeHints.tsx`、`StepDiffDrawer.tsx`、`LivePretestModal.tsx`、`BarCompare.tsx`、`ClassRanking.tsx`、`StudentProfileDrawer.tsx`、`ReviewPlanPanel.tsx`。
- 升级 `StudentAttemptsDrawer.tsx`、`AnalyticsPanel.tsx`、`StudentsPanel.tsx`、`TeacherPage.tsx`（含 URL 参数上下文持久化与「⑤ 讲评方案与补测」页签）。

## 阶段五：死代码清理
- 经六向引用核查确认 0 外部引用后删除：
  - `frontend/src/components/ChatBox/`（`index.tsx`、`ChatMessageItem.tsx`、`ChatBox.css`）
  - `frontend/src/components/Teacher/CoursePrepPanel.tsx`
  - `frontend/src/components/CollapsiblePanel/`
  - `frontend/src/components/UserProfileDashboard/`
  - `api/routes/models.py` 中 0 调用的空操作端点 `POST /api/models/switch` 及 `SwitchModelRequest`
- 保留仍被测试或主线引用的 `/api/education/*`、`/api/learning/*`、`add_documents_to_store`、`rag/evaluation.py`、`playwright`。
