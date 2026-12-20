# 08 结构化题目管理与收尾清理（Question Bank）

> 完成日期：2026-12-20  
> 仓库状态：`D:\项目\RAG\Langchain-RAG` 的 `master` 分支（基于 `f9d544a`），改动保持未提交状态，由用户自行审阅、提交与推送（未新建分支或 worktree）。

## 1. 范围与合理性取舍

本轮在融合成果（`f9d544a`）之上补全结构化题目 CRUD、教师端题库管理 UI、草稿作业从题库选题联动，并完成死代码与依赖收尾清理。按既有项目约定，跳过以下不合理/重复要求：

| 原指令项 | 处理方式 | 依据 |
|---|---|---|
| 新建 `feature/question-bank-management` 分支/worktree 并自动合入推送 `master+feature` | 跳过 | 按用户要求直接在 `master` 工作，不创建分支，不自动提交或推送 |
| 重新 clone、重建 venv、`npx playwright install msedge` | 跳过 | 复用现有仓库、`D:\项目\RAG\venv-integration`、`frontend/node_modules` 与系统 Edge |
| 删除本地 `feature/teacher-student-integration` 分支 | 跳过 | 第 1 轮收尾时已删除本地与远端分支 |
| 下线 `/api/education/*` 与 `/api/learning/*` | 保留 | 经六向核查仍有测试与校验脚本依赖（见第 4 节），且 `/api/learning/plans/generate` 无替代端点 |
| 新增第 4 种数据库题型 `structured` | 未新增 | 保持 `learning_data.QUESTION_TYPES = ("single_choice", "judgement", "short_answer")`，任意题型均可携带满分/评分点/参考步骤/提示/教材出处等结构化字段 |

## 2. 后端 API 与约束

核心实现：[question_bank_service.py](file:///d:/项目/RAG/Langchain-RAG/services/question_bank_service.py)、[teacher.py](file:///d:/项目/RAG/Langchain-RAG/api/routes/teacher.py)。

| 方法与路径 | 说明 | 权限与约束 |
|---|---|---|
| `GET /api/teacher/courses/{course_id}/questions` | 分页列表（`search`/`type`/`knowledge_point`/`page`/`page_size`），排除已软删题目 | 教师权限 + 课程归属；不含 `reference_answer`、`correct_option_id`、`reference_steps` |
| `POST /api/teacher/courses/{course_id}/questions` | 新建结构化题目（复用 `persist_questions`） | 教师权限 + 课程归属；严格校验评分点；同课程同题型同题干重复返回 `409` |
| `GET /api/teacher/questions/{question_id}` | 教师视角详情（含答案、评分点、参考步骤、提示、教材出处、`constraints`） | 教师权限 + 题目所属课程归属 |
| `PUT /api/teacher/questions/{question_id}` | 编辑题目（`exclude_unset=True`） | `has_attempts` 或 `has_published_ref` 时锁定 `question`/`stem`/`knowledge_point`/`type`/`question_type`/`options`/`answer`/`full_score`/`scoring_points`（改任一项返回 `409`）；仍允许补充 `explanation`/`reference_steps`/`hints`/`textbook_source` |
| `DELETE /api/teacher/questions/{question_id}` | 删除题目 | 被任意作业引用（含草稿/已发布/已关闭）返回 `409`；无作业引用但有作答记录执行软删除（置 `deleted_at`）；无引用且无作答执行物理删除 |
| `GET /api/teacher/courses/{course_id}/page-index-pages` | 列出课程资料已建页面索引的文档与页码清单 | 读取 `services/page_index.py` 真实 0 基 `page` 与 1 基 `display_page`，不硬编码 |

### 校验与隔离规则
- **评分点校验（`validate_scoring_points`）**：`id` 非空且唯一、`label` 非空、`full_score > 0`、分值合计与题目满分误差 `≤ 1e-4`；参考步骤、分步提示、教材出处均可选，绝不编造。
- **答案隔离**：教师列表接口不返回标准答案/参考步骤；学生端继续统一经 `quiz_service.to_public()` 过滤，不泄露 `reference_answer`/`correct_option_id`/`reference_steps`。

## 3. 前端 UI 改动

- **新建 [QuestionBankPanel.tsx](file:///d:/项目/RAG/Langchain-RAG/frontend/src/components/Teacher/QuestionBankPanel.tsx)**：接入 [TeacherPage.tsx](file:///d:/项目/RAG/Langchain-RAG/frontend/src/pages/TeacherPage.tsx)「② 资料与教案备课 → 课程题库与评分点」（支持 `section=prep&prep=bank`、`section=bank` 别名及 `qSearch`/`qType`/`qPage` URL 参数同步）。
  - 列表支持搜索、题型筛选、分页，展示题干、知识点、教材出处、满分、评分点数/步骤/提示、引用与作答计数及锁定标签。
  - 新建/编辑弹窗支持动态选项与答案、满分、动态增删评分点（实时合计校验）、有序参考步骤、分步提示、从 `listCoursePageIndexPages` 读取真实教材出处页码。
  - 判分字段已锁定时展示诚实警告横幅并禁用锁定输入；被作业引用时禁用删除按钮并提示原因，未引用题经 `Popconfirm` 区分软删除/物理删除说明。
  - 样式仅追加 `.tf-qb-*` 作用域规则至 [teacherFusion.css](file:///d:/项目/RAG/Langchain-RAG/frontend/src/components/Teacher/fusion/teacherFusion.css)，学生端零污染。
  - 本轮验证期间修复两处问题：CSS 相对路径 `./teacherFusion.css` → `./fusion/teacherFusion.css`、`watchScoringPoints` `useMemo` ESLint 警告。
- **更新 [AssignmentsPanel.tsx](file:///d:/项目/RAG/Langchain-RAG/frontend/src/components/Teacher/AssignmentsPanel.tsx)**：草稿作业增加「从题库选题」弹窗，调用 `listCourseQuestions` 与 `updateAssignment`。
- **更新 [TeacherPage.tsx](file:///d:/项目/RAG/Langchain-RAG/frontend/src/pages/TeacherPage.tsx)**：`updateUrlParams` 增加参数无变化跳过 `setSearchParams` 替换保护。

## 4. 收尾清理与六向引用证据

| 清理项 | 结论 | 核查证据 |
|---|---|---|
| `frontend/src/components/Teacher/DashboardPanel.tsx` | **已删除** | 全仓 `git grep -n "DashboardPanel"` 仅命中历史文档说明，代码 0 引用 |
| `highlight.js` 依赖与 `.hljs` 样式 | **已移除** | `frontend/package.json`（-1 行）、`frontend/package-lock.json`（-10 行，含 `node_modules/highlight.js`）、`frontend/src/index.css`（移除 `.hljs`，保留 `.markdown-body pre`）；全仓代码 0 `highlight.js`/`hljs` 引用 |
| `/api/education/*` 路由 | **保留** | `tests/test_trial_permission_guards.py`（L208–217）主动覆盖其登录鉴权断言 |
| `/api/learning/*` 路由 | **保留** | 被 `test_learning_api.py`、`test_learning_loop_phase1.py`、`test_phase1_hardening.py`、`test_phase2_agent.py`、`test_runtime_responsiveness.py`、`test_system_audit_guards.py`、`verify_default_model.py` 共 7 个文件调用，且 `/api/learning/plans/generate` 无替代端点 |

## 5. 验证结果（均为本轮实测）

| 检查项 | 命令 / 路径 | 结果 |
|---|---|---|
| `ruff` 静态检查 | `python -m ruff check .` | **PASS**（0 问题） |
| 题库回归单测 | `python -m pytest tests/test_question_bank.py -v` | **PASS**（4 passed, 3.42s） |
| 全量 pytest（隔离库） | `python -m pytest tests -n 4 --junitxml=$env:TEMP\round2_full_junit.xml -q` | **PASS**（`tests=1238`, `passed=1232`, `failures=0`, `errors=0`, `skipped=6`, `235.17s`） |
| 前端 ESLint | `npm run lint`（`--max-warnings 0`） | **PASS**（0 错误 0 警告） |
| 前端构建 | `npm run build`（`tsc && vite build`） | **PASS**（23.54s） |
| 融合 + 题库管理 E2E | [e2e-integration.cjs](file:///d:/项目/RAG/Langchain-RAG/scripts/e2e/e2e-integration.cjs)（端口 8012 隔离库 + 系统 Edge） | **PASS**（**35 PASS / 0 FAIL**，零运行时页面错误） |

- **E2E 新增题库全链路断言**：`G1_qb_ui_create_visible`、`G2_qb_ui_edit_saved`、`G3_qb_list_no_answer_leak`、`G3b_create_draft_assignment`、`G3b_draft_assignment_pick_from_bank_and_publish`、`G3c_student_sees_picked_assignment`、`G3c_student_answers_picked_question`、`G3c_picked_question_visible_in_analytics`（`earned_score=1, full_score=1, score_rate=1, valid_score_count=1`）、`G3d_referenced_question_locked_and_delete_blocked`（`detail=200, edit=409, del=409`）、`G4_qb_hard_delete_unused`（`mode='hard'`）。
- **截图目检**：`06-question-bank-panel.png`（题库列表、结构化标签、引用/作答计数、锁定提示与禁用/启用删除状态正常）与 `05-student-assignments.png`（学生端正常显示全部 3 份作业，视觉无污染）均已检查。
- **6 项环境跳过明细**：3 项 RAR 样本缺失、1 项 `models/` 目录缺失、1 项真实 7z 包缺失、1 项本机已有 Office 转换组件导致不可用分支跳过。

## 6. 回退方式与遗留项

- **回退方式**：全部改动均未提交，位于工作区 `master`（基于 `f9d544a`）。如需回退单文件可执行 `git checkout -- <path>`，删除新增文件（`services/question_bank_service.py`、`frontend/src/components/Teacher/QuestionBankPanel.tsx`、`tests/test_question_bank.py`、`docs/integration/08_QUESTION_BANK.md`）。本轮未改数据库表结构，无迁移回滚成本。
- **遗留 / 需决策项**：
  1. `/api/education/*` 与 `/api/learning/*` 若未来产品确认下线，需同步迁移或清理对应的 8 个测试/校验文件。
  2. `QuestionBankPanel` 在 E2E 截图中表格最左列表头「题」字贴近左边界（约数像素），待后续窄屏/表格滚动体验优化时一并核查是否由 `scroll={{ x: 960 }}` + `fixed: 'right'` 触发。
  3. 本轮未配置付费 `DEEPSEEK_API_KEY`，E2E 中题库新录简答题的自动判分走教师改判接口 `regrade` 完成闭环验证；如需验证线上真实模型判分，可在配置密钥后复跑。
