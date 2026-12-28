# P4-01 · 从学生错题到教师讲评

**交给负责第四阶段产品开发的组员。** 你独立负责本次功能交付，可以自行决定技术方案、开发顺序、工具和提交粒度。下面是产品目标、可验收的结果和协作边界。正常开发无需逐项找负责人确认。

| 项目 | 约定 |
|---|---|
| 状态 | 待复核 |
| 负责人 | Antigravity（第四阶段产品开发执行主代理） |
| 任务分支 | `feature/p4-learning-loop` |
| 起始版本 | `62e5eb5cfef5b5a523ed8fe2c62448130990c0f3` |
| 最近更新 | 2026-12-28 |
| 交付方式 | 同一任务分支，完成后交付分支名、最终提交 SHA、验收方法和剩余问题 |

首次接手可在空目录下使用以下命令获取派发版本。已有仓库时先保护本地改动，按 [接手指南](../../CONTRIBUTING.md) 获取同名本地跟踪分支。中途续接以实际任务分支和最新交接记录为准，不回退到起始版本。

```bash
git clone --branch feature/p4-learning-loop https://github.com/yujianfengling/Langchain-RAG.git
cd Langchain-RAG
git status --short --branch
git rev-parse HEAD
```

## 期望看到的结果

一名学生从任务列表找到昨天做错的题，重练后能解释自己的学情变化。老师从这道题回到教材对应页，讲评后发布补弱作业。学生再次进入时能区分老师布置的任务和自己的练习，还能带走一份基于真实记录的诊断简报。

以下三项属于同一份交付。优先保证学生重练与证据准确，其次是教师原页对照，最后是简报。某项受阻时可以继续其他部分，在本页写清剩余问题即可。

### 学生能回到正确的题，并看懂结果

- [x] 从“任务与复习”和个人档案的“待清错题”都能找到目标错题。原题重做、同考点练习和查看解析的意图清楚。两门课有同名知识点、从全部学科进入或当前学科不同，仍能定位正确的题与学科。
- [x] 进入重练不会自动揭晓答案。学生主动查看解析后，后续练习保留既有证据语义。重练不改写正式作业成绩，已产生的历史作答可回看。
- [x] 完成后能返回来源，看到与服务端记录一致的错题状态、作答结果和下一步。学习成果有可用的查看或回到来源入口。刷新、返回、重复点击不会重复交卷或擅自触发模型出题。
- [x] 题目已移除、无权访问、资料失效或网络故障时，学生能理解原因并安全返回或重试。缺少证据、未作答和待评分不当作零分。

### 教师能从题目直接核对课件原页

- [x] 教师在课程题库与讲评方案中都能从有效教材出处打开对应文件和页码，翻页后返回仍能继续原来的筛选、讲评或操作。
- [x] 多文件同名、第一页与末页、无出处、索引未就绪或资料删除时，页面能正确定位或给出明确提示，不跳到其他教材。
- [x] 以授课教师、非本课教师和学生分别验证访问范围。前端和直接请求均不泄露受限教材或答案。原有讲评及发布补弱作业流程仍可用。

### 学生能带走一份个人学情诊断简报

- [x] 学生可以从自己的档案生成可打印或保存为 PDF 的简报。至少包含学科、数据范围、关键学习证据、薄弱点及可执行的复习建议。
- [x] 使用已有可见数据，在前端生成，不增加模型调用。数字与档案一致，样本不足时讲清局限。切换学科或账号不会混入上一次查看的数据。
- [x] 正常、有少量记录和无记录三种场景均可理解，打印没有关键内容截断。简报不带他人信息、未授权答案或教师私有资料。

## 有用的现状线索

以下来自准备前的静态阅读，实际行为以复现结果为准。若某项已经满足，保留原实现并说明证据。

- [任务页](../../frontend/src/pages/TasksPage.tsx) 会把错题 ID 放入 `task` 参数。[伴学页](../../frontend/src/pages/StudentLearningPage.tsx) 主要读取学科、知识点与动作，需检查具体题号能否抵达。
- [档案页](../../frontend/src/pages/ProfilePage.tsx) 已有错题与成果。[作答服务](../../services/quiz_service.py) 中查看错题解析会登记答案已揭晓，须与普通重做区分。
- [题库](../../frontend/src/components/Teacher/QuestionBankPanel.tsx) 和 [讲评方案](../../frontend/src/components/Teacher/fusion/ReviewPlanPanel.tsx) 已显示教材出处，可参考现有 [原页预览](../../frontend/src/components/TextbookPageDrawer.tsx)。
- 相关资料见 [准备记录](P4-PREP.md)、[技术约定](../development/TECHNICAL_CONVENTIONS.md) 和 [验证条件](../acceptance/EVIDENCE_INDEX.md)。

## 分工与合并边界

本阶段你是上述功能的唯一开发负责人，可改相关前后端、接口和测试，按需做小范围重构。涉及共享接口时保留已有调用方式并记录影响。全仓目录迁移、评分或掌握度规则重定、破坏性数据库迁移、全站换肤、第五阶段效果追踪另行决定。遇到这类决策先保留兼容行为，说明选项，继续可独立完成的工作。

负责人负责共享 Skills、仓库规范、全局交接、任务索引与最终合并。你维护本页和任务范围内的成果，只向任务分支交付。发现主线更新时先比较影响，涉及业务取舍的冲突留给集成负责人。不要覆盖已有工作、强推、合入 `master` 或打发布标签。

## 如何验收和交回

用隔离的模拟课程串起一次完整流程。至少能复现“做错 → 原题重练 → 档案回看 → 教师核对原页 → 发布补弱 → 指定学生收到、其他学生不可见 → 学生导出简报”。保留与改动相符的回归用例、真实页面结果及必要的请求或保存结果核对。仅提交脱敏摘要和可复现的方法，区分实跑、历史结果和未验证项。

离开或交付前先更新下表，与成果一起提交到任务分支。中途交接标为“进行中（待接手）”，完成后标为“待复核”。最终 SHA 在推送后发给负责人，无需反写进这次提交。

| 交接内容 | 领取后维护 |
|---|---|
| 已完成及主要改动 | **1. 学生端学习与复习闭环**：<br>- 后端新增只读非揭晓单题接口 `GET /api/quiz/questions/{question_id}`（`api/routes/quiz.py`、`services/quiz_service.py`），严格走 `check_question_access(..., require_not_deleted=True)` 与 `to_public(..., check_visibility=True)`，修复 `to_public()` 对 `dict` 行漏解析 `options_json`/`hints_json`/`scoring_points_json`/`reference_steps_json` 的缺陷；不下发标准答案，不写入 `quiz_answer_revealed`，返回脱敏 `attempt_history`、`revealed` 与 `in_wrong_book`。<br>- `GET /api/quiz/wrong` 加法补充 `subject_id`、`question_type`、`deleted`、`source_channel`（教师作业 vs 自主练习）与 `source_assignment_id`；`GET /api/student/assignments` 加法补充 `subject_id`、`purpose`、`targeted`、`source_review_plan_id`。<br>- 前端重构 `TasksPage.tsx`：移除 `coveredKp` 吞掉错题的逻辑，保留全部待清错题与权威学科归属，去重教师作业物化行并按学科筛选，清晰区分 `教师补弱作业`/`教师定向作业`/`教师作业` 与自主复习/错题；新增共享组件 `WrongQuestionExplainModal.tsx`（主动查看解析前弹窗提示 `after_reveal` 证据语义，绝不提前揭晓）。<br>- 前端升级 `StudentLearningPage.tsx`、`TutorWorkspace/index.tsx`、`PracticeCard.tsx`、`SourcePanel.tsx`：支持 `?questionId=&subject=&action=redo&from=` 原题重做直达与 F5 刷新稳定保持、零自动 LLM 触发、404/403/5xx 友好回退、脱敏历史作答回看、修复提交后标准答案/参考答案/`ai_feedback` 展示及待判分非零语义、扩展 `returnTo` 白名单支持返回任务页/作业页/档案页、修复 `workspaceKey` 异步卸载重建问题。<br>- `ProfilePage.tsx` 的「待清错题」补齐原题重做/同考点练/查看解析与展开全部，「最近学习成果」新增 `ArtifactViewModal.tsx` 弹窗预览及回到伴学聚焦成果入口。<br>**2. 教师端教材原页与教学流程联动**：<br>- 后端修复安全问题：`GET /api/knowledge/{subject_id}/pages/status` 按学生可见文件名过滤 `document_details`/`active`/`documents`/`pages`/`updated_at`（堵住 `teacher_only` 元数据泄露），并将 `_student_visible_names` 异常分支收紧为 fail-closed（返回空集合）。<br>- 后端新增权威解析接口 `GET /api/knowledge/{subject_id}/pages/resolve`（`api/routes/knowledge.py`），严格区分 `ready(pdf/page_index)` / `indexing` / `index_not_ready` / `deleted` / `403`；对 `m:<material_id>` 严禁已删后静默跳往其他同名文件；`teaching_service.upload_material` 覆盖上传同步失效旧页面索引并维护 `doc_alias`，`page_index.build_page_index` 补齐 `material_id` 别名映射；`/documents/{filename}/pages` 区分已删与未建页。<br>- 前端加固 `TextbookPageDrawer.tsx` 与 `PdfCanvasViewer.tsx`（越界页码先回传总页数并提供跳回首页/末页，修复 `m:` 末页边界）；`TeacherPage.tsx` 向 `QuestionBankPanel` 与 `ReviewPlanPanel` 透传 `subjectId` 并在切课时清理题库筛选参数；两面板的教材出处（含讲评方案的优先讲评与暂缓讲评项）接入可点击原页抽屉且翻页关闭后保持原筛选/讲评状态；同时修复 1440px 下题库操作列「删除」按钮裁切及 `.quiet-notice` 与顶部拉手重叠问题。<br>**3. 个人学情诊断简报**：<br>- 新增 `frontend/src/components/StudentDiagnosticBrief/`（`briefModel.ts`、`DiagnosticBriefSheet.tsx`、`DiagnosticBriefModal.tsx`、`diagnosticBrief.css`）：纯前端零大模型调用，基于档案页已有状态生成含学科、双口径数据范围、五态分布、关键学习证据、薄弱点与错因画像、可执行复习建议的简报，完整覆盖正常 / 少量记录 / 无记录三种场景；通过 `document.body` Portal + `@media print` 绕开全站 `overflow: hidden` 实现 A4 无截断打印/保存 PDF（并附纯前端 Markdown 导出）；严格剥离标准答案、内部 ID 与私有资料，并修复 `ProfilePage.tsx` 与 `CourseContext.tsx` 切科/切账号时的脏状态残留风险。 |
| 关键决策、共享文件及兼容性 | - **共享契约向后兼容**：所有后端扩展均为加法字段或新增端点（`GET /api/quiz/questions/{question_id}`、`GET /api/knowledge/{subject_id}/pages/resolve`）；原有 `GET /api/quiz/questions` 旧签名、`POST /api/tutor/practice/answer`、`POST /api/quiz/answer`、`TextbookPageDrawer` 0/1 基页码契约与 `after_reveal` / 正式作业隔离 / 逻辑归档 / 五状态非零口径全部保持兼容，无破坏性数据库迁移。<br>- **打印方案选择**：未采用 `jsPDF` 文本接口（缺中文字体且易截断），采用原生浏览器打印 + `body` Portal + `@page` A4 规则，兼顾中文字体清晰度、自动分页与「打印 / 另存为 PDF」零依赖体验。<br>- **涉及共享文件**：`services/quiz_service.py`、`api/routes/quiz.py`、`services/assignment_service.py`、`api/routes/knowledge.py`、`services/page_index.py`、`services/teaching_service.py`、`frontend/src/api/student.ts`、`frontend/src/api/studentCourses.ts`、`frontend/src/api/tutor.ts`、`frontend/src/context/CourseContext.tsx`、`frontend/src/components/TextbookPageDrawer.tsx`、`frontend/src/components/PdfViewer/PdfCanvasViewer.tsx`、`frontend/src/components/TutorWorkspace/`、`frontend/src/pages/ProfilePage.tsx`、`frontend/src/pages/TeacherPage.tsx`、`frontend/src/index.css`。 |
| 验证环境、复现入口和结果 | **全部为本轮实跑（隔离环境，未写入正式 `data/`，零付费模型 Key，禁外网）**：<br>- **静态与文档检查**：`python -m ruff check .` → **0 错误/告警**；`python scripts/check_docs.py --all` → **34/34 PASS**；`cd frontend && npm run lint && npm run build` → **ESLint `--max-warnings 0` 0 告警，`tsc && vite build` 通过**。<br>- **新增自动化测试**：<br>  - `tests/test_p4_student_loop.py`（单题非揭晓获取、同名知识点双课隔离、重做清错 vs 看解析 `after_reveal`、正式作业成绩不被改写、软删除 404 与历史解析、定向作业字段隔离）→ **2/2 PASS**；<br>  - `tests/test_p4_teacher_textbook.py`（`pages/status` 与 `pages/resolve` 四角色权限、已删/未建页/跨课同名/旧 `m:` 不跳新文件/覆盖上传失效索引、讲评出处与定向补弱发布）→ **2/2 PASS**；<br>  - `node tests/test_diagnostic_brief_client.cjs`（无记录 / 少量记录 / 正常三场景 + 零答案/内部 ID 泄露断言）→ **PASS**。<br>- **全仓回归测试**：`python -m pytest tests -n 4 -q`（仓库同级隔离 `git_text_test_data/`）→ **全绿通过（exit 0，0 失败，6 个既有环境耦合项显式 SKIP：3 项 RAR 样本、1 项随包 models/、1 项真实原包、1 项无 Office 分支）**。<br>- **隔离真实浏览器端到端验收**：新增可移植脚本 [e2e-p4-learning-loop.cjs](../../scripts/e2e/e2e-p4-learning-loop.cjs)，针对端口 `8164` 隔离后端（仓外 temp `EDU_DATA_DIR`，清空全部 LLM Key，系统 Microsoft Edge Headless）实跑全闭环 → **42/42 PASS**（含 0 `pageerror`、0 `5xx`、0 违规 `/api/tutor/stream` 或 `/api/quiz/variant` 请求、1440px 题库删除按钮不裁切、真实生成 2 页 214 KB A4 诊断简报 PDF 且视觉核验无截断、结束后临时服务已停且端口已释放）。<br>- **独立代码审查**：按 `.agents/skills/zhixue-review/SKILL.md` 由只读审查子代理完成 A1–A5 全项核查，**0 阻断缺陷（PASS）**，并已顺手收紧其提出的 5 项非阻断细节建议。 |
| 未完成项、风险及可继续的下一步 | - **未验证边界（诚实标注）**：未在开启真实在线付费模型 / 本地语音服务（`:8100`）环境下测 AI 变式生成与语音联动；未在第二台物理电脑或真实 GitHub PR UI 实测；未对存量历史旧库快照执行迁移演练；`tests/test_learning_resume_client.cjs` 存在基线前既有图标 mock 过期（非本轮引入，未改动该历史脚本）。<br>- **已知低风险说明**：`pages/resolve` 对当前学科不存在的 `m:<id>` 返回 `200(deleted)`、对同课 `teacher_only` 的 `m:<id>` 返回 `403`（学生接口均已剥离 `teacher_only` 的 `m:<id>`，不泄露文件名与内容）；`frontend/dist` 仍保留既有大 chunk 提示（属路线图后续按需治理项）。<br>- **下一步**：等待项目负责人按 `zhixue-review` 在独立工作树复核交付 SHA，经授权后集成合入 `master` 并由负责人统一更新 `docs/tasks/README.md` 与 `docs/integration/PROJECT_HANDOFF.md`。 |
