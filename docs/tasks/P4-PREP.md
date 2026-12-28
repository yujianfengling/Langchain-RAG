# P4-PREP · 负责人侧的第四阶段准备

| 项目 | 约定 |
|---|---|
| 负责人 | 项目负责人本机，负责仓库、共享工具和派发 |
| 状态 | 已完成（待发布至 `master` 并创建 `feature/p4-learning-loop`） |
| 准备分支 | `chore/phase4-prep`，起点为 `master @ f471d00`（3.5 签收版） |
| 交给组员的任务 | [P4-01 · 学生复习、教师讲评与诊断简报](P4-01-learning-loop.md) |

**交付目标**　组员只需拿到一个仓库地址和一个分支名，就能独立工作到可验收。准备和产品开发分开承担。项目负责人离开期间，组员无需等候日常技术决策。

## 准备范围

在当前准备分支保护已有任务书和交接修改。对照 [协作规范](../../AGENTS.md)、[技术约定](../development/TECHNICAL_CONVENTIONS.md)、[适配说明](../agents/MULTI_AI_ADAPTERS.md) 和 [验收证据索引](../acceptance/EVIDENCE_INDEX.md) 完成下表。已有脚本和规范优先复用。

| 仓库级 Skill | 在什么情况下使用 | 可核验的结果 |
|---|---|---|
| `zhixue-test` | 根据实际变更安排回归 | 能区分纯文档、学生作答和教师权限改动，选出相关检查，说明隔离方式和未覆盖项，避免多人重复跑全仓 |
| `zhixue-e2e` | 需要验证真实页面、请求或保存结果 | 确认测试身份、隔离数据、端口、浏览器和样本可用。能记录操作与预期差异，依赖缺失明确标为未验证 |
| `zhixue-review` | 审查分支或提交 | 对准交付 SHA，检查跨用户或跨课程数据、答案提前暴露、正式成绩与练习混用等风险，按影响给出证据与复现条件 |
| `zhixue-handoff` | 领取、中断、接手或交付 | 能从任务文件恢复范围与进度。先更新任务记录，再与改动一起暂存、检查。仅按当次授权提交或推送，交付版本在提交后核实 |

- 每个入口用 `.agents/skills/<名称>/SKILL.md`，含 `name` 和明确触发条件的 `description`。用相对路径引用现有资源。同步精简的发现入口和适配说明，让不支持自动发现的工具也能按路径读取。保留 [人工协作模板](../agents/WORKFLOW_TEMPLATES.md)。
- 整理范围限于上述入口、必要的工具与测试、失效引用、重复的当前指引和本次派发文档。保留历史验收资料，不搬迁业务目录，不改正式数据、全局软件设置或 GitHub 权限。
- 用隔离数据走查学生端和教师端主要页面，重点核实“重做错题”能否回到原题、教师点击教材来源能否看到原页。简记困惑点、失败路径和可复现步骤，截图放在仓库外。未验证的说明原因。
- 盘点两条流程的共享接口和容易同时改动的文件，归纳可以局部拆分的职责、依赖和回归范围。结果精简写在本页末尾。准备期只做分析，具体实现由组员决定。

## 准备验收与派发

1. 对每个 Skill 用一个实际场景检查能否识别任务、找到脚本并给出正确结果。覆盖纯文档改动、隔离页面走查、指定提交审查和无聊天记录接手。涉及工具改动时做相应的小样本验证。记录自动识别、手动读取和未验证的区别。
2. 派发前同步本页、[任务索引](README.md)、[交接](../integration/PROJECT_HANDOFF.md)、[路线图](../ROADMAP.md) 和根目录阶段提示。准备工作与产品任务分列，将 [P4-01](P4-01-learning-loop.md) 标为“待领取”。不提前宣布产品验收通过。
3. 按 [贡献指南](../../CONTRIBUTING.md) 排除个人配置、凭据、真实数据、生成物和大段日志。获授权后，在本地候选提交的干净副本检查 4 个入口、链接、任务书和必要文件均来自 Git。验证组员可仅凭仓库读懂交付范围。
4. **发布须有负责人当次授权。** 核对远端最新主线、差异和目标分支。只合入已核验的准备成果。以实际发布的 `master` 提交为起点，新建同一提交的远端 `feature/p4-learning-loop`。远端任务分支已存在时先查交付记录，绝不覆盖或重置。主线有新工作时保留对方成果，无法安全整合则保留准备分支并说明原因。
5. 核对远端两个引用与准备提交一致，从远端新克隆任务分支，检查本地跟踪关系及交接入口。交付消息给出仓库地址、任务分支、完整基线 SHA 和任务书路径。若发布或克隆失败，报告实际已完成的步骤。无需新标签，不代组员开发或推送业务改动。

### 核验成功后供负责人转发

将下方的版本占位符换成实际 SHA，交给负责人转发。

> 第四阶段的 P4-01 交给你独立负责。请从 [项目仓库](https://github.com/yujianfengling/Langchain-RAG) 领取 `feature/p4-learning-loop`，首次接手核对准备版 `〈完整 SHA〉`。范围和验收标准见 `docs/tasks/P4-01-learning-loop.md`，方案和节奏你定。只推任务分支，完成后把提交号、怎么验收和剩余问题发我，主线等我回来一起验收。

## 负责人回来后

按组员返回的分支及交付 SHA，在独立工作树核对实际交付内容。比较派发基线以来的两侧变更，在最新主线的集成候选版本验证交叉影响。若有冲突，按双方业务意图逐处处理，保留原提交。经负责人验收授权后统一合并，更新全局交接和任务状态。

## 准备结果

> 执行日期：2026-12-28 · 未修改任何业务源码，未操作正式 `data/`，未创建新验收标签，未提前签收第四阶段。

### 1. 已完成改动与 Skills 建设
- 新增 4 个通用仓库级 Skills（`.agents/skills/<name>/SKILL.md`，含 YAML `name`/`description` frontmatter，共用规则源）：
  - `zhixue-test`（分层验证与隔离矩阵）、`zhixue-e2e`（6 项预检与脚本表）、`zhixue-review`（交付 SHA 审查与阻断清单）、`zhixue-handoff`（无聊天记录领取/中途交接/收口）。
- 衔接更新：[AGENTS.md](../../AGENTS.md)、[MULTI_AI_ADAPTERS.md](../agents/MULTI_AI_ADAPTERS.md)、[CLAUDE.md](../../CLAUDE.md)、[.cursor/rules/project.mdc](../../.cursor/rules/project.mdc)、[docs/README.md](../README.md) 及 `scripts/check_docs.py`（自动发现 `.agents/skills`）。
- 同步更新任务索引、全局交接、路线图与 `README.md` 阶段提示；完整保留 Codex 拟定的 5 份文档。

### 2. 验证结果（诚实区分自动发现 / 手动读取 / 未验证）
- **Skills 前置校验 & 自动检查**：4 个 `SKILL.md` frontmatter 校验通过；`python scripts/check_docs.py --all` **34/34 PASS**（0 断链/越界/`file://`、0 个人绝对路径、0 疑似密钥）；`ruff check` 与 `pytest tests/test_check_docs.py`（4/4）通过。
- **Skills 实操场景验证**（由独立只读子代理完成，覆盖纯文档改动、`002-A` vs `002-C` E2E 预检差异、对 `f31b694...f471d00` 的 SHA 审查、无聊天记录接手 `P4-01`）：**4/4 通过**。
  - *诚实标注*：子代理通过**手动路径读取**调用 `.agents/skills/*/SKILL.md`；**未验证**宿主机/Codex/Claude Code/Cursor 的原生自动 Skill 发现机制。
- **隔离浏览器预检**：Node `v24.15.0`、`frontend/dist`、Playwright、Microsoft Edge、LibreOffice 均可用。

### 3. 隔离浏览器 UX 基线走查发现（仓外截图与隔离库，零 LLM 密钥，`0 pageerror / 0 httpError / 0 违规模型请求`）
- **学生端“任务与复习 → 重做错题”**：
  - 点击「开始复习」实际跳转 `/student?subject=sub_p4_prep&task=<task_id>&kp=合并同类项`——**缺少 `questionId`、`kpId` 与 `action`**，落地停在课件欢迎页（“从这份课件开始。”），未直接进入原题重练。
  - `TasksPage.tsx:286` 对错题固定写 `subjectId: null`，`go()`（`:326-343`）全部学科视角下会退回 `ctx.currentSubjectId`（有跨科错配风险）；`StudentLearningPage.tsx:183-198` 未读取 `task`/题号参数。
- **学生端“个人档案 → 待清错题 / 诊断简报”**：
  - 可见错题题干，但**无「原题重做」/「查看解析」按钮**（`api/student.ts:817` `getWrongQuestionDetail` 前端零调用），亦**无「导出诊断简报」入口**。
- **教师端“课程题库 & 讲评方案 → 课件原页对照”**：
  - `QuestionBankPanel.tsx:426-431` 与 `ReviewPlanPanel.tsx:305-312` 均仅渲染静态 `<Tag>`，**0 个可点击入口，未接入 `TextbookPageDrawer`**，且未显式展示页码（如“第 2 页”）；`TeacherPage.tsx` 亦未向两面板透传 `subjectId`。
- **附带 UI / 冷库观察**：
  - 题库表格在 `1440px` 视口下最右侧「删除」按钮略微被裁切；
  - 顶栏 `.quiet-notice` 降级提示条（未启动本地语音 `:8100` 时出现）在自动化点击测试时曾拦截左侧导航栏点击事件；
  - 冷启动脚本在未初始化 `mastery_service` 表的情况下直接调用 `submit_attempt`，日志报 `no such table: knowledge_mastery`（应用正常启动会初始化；P4-01 测试夹具须先建齐表）。

### 4. 架构观察、冲突热点与渐进式拆分建议（本轮不搬迁代码）
- **核心高频冲突大文件**：`ProfilePage.tsx`（1987 行）、`services/quiz_service.py`（1916 行）、`TutorWorkspace/index.tsx`（2314 行）、`frontend/src/api/teacher.ts`（1670 行）、`TeacherPage.tsx`（851 行）、`services/page_index.py`（998 行）。
- **关键共享契约**：`TextbookPageDrawer` 已被 `PracticeCard` / `LearningEvidence` / `MaterialsPanel` 共用（勿破坏 0/1 基页码契约）；`quiz_service.to_public()` 与 `reveal_answer()` 严格分离（普通重做走 `view="review"` 不揭晓；`get_wrong_question_detail` 会原子登记 `quiz_answer_revealed`）。
- **渐进式拆分建议（供 P4-01 参考，不强制）**：
  1. 将个人诊断简报排版与 `@media print` 样式抽为独立组件（直接消费档案页已有状态，零模型调用）；
  2. 后端 `GET /api/quiz/wrong` 加法补充 `subject_id`，新增只读不揭晓的单题获取（复用 `check_question_access` + `to_public`），前端统一透传 `?subject=&kpId=&kp=&questionId=&action=review`；
  3. `TeacherPage.tsx` 向 `QuestionBankPanel` / `ReviewPlanPanel` 透传 `subjectId`，两面板局部挂载 `<TextbookPageDrawer />`。
- **P4-01 建议最小回归清单**：`test_after_reveal_side_effects_rework.py`、`test_profile_practice_selection.py`、`test_question_bank.py`、`test_page_index.py`、`test_phase3_textbook_subgroup_mapping.py`、前端 `lint`/`build` 及隔离 E2E 闭环。

### 5. 未验证项与接手注意事项
- 未重复执行无关的全仓 pytest；未验证真实在线模型/语音服务；未在第二台物理电脑或真实 GitHub PR UI 验证。
- 准备发布时请确保 `origin/master` 与新建远端 `feature/p4-learning-loop` 指向同一提交 SHA，组员仅需从 `feature/p4-learning-loop` 开展 `P4-01`。最终推送 SHA 通过交接消息传递。
