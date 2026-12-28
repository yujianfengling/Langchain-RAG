# 知学 AI 教育平台｜当前项目交接

> 更新日期：2026-12-28
> - 第一阶段：`phase1-profile-graph-20261226`（`bb7797e`）— **用户已正式签收**
> - 第二、三阶段：`phase23-acceptance-20261228`（`f31b694`）— **用户已正式签收**（B 级有条件通过）
> - **第 3.5 阶段（工程治理、多 AI 适配与团队协作体系建设）**：`phase35-governance-20261228`（已合入 `master`）— **用户已正式签收**（终审 A-）
> - **第四阶段** · 准备工作（`P4-PREP`）已完成；产品任务 `P4-01`（`feature/p4-learning-loop`）**待组员领取**（尚未开始业务开发，未签收）。

## 第四阶段从这里接手

| 接手人 | 任务和入口 | 负责范围 |
|---|---|---|
| 项目负责人本机 | [P4-PREP · 仓库与 Skills 准备](../tasks/P4-PREP.md) | **已完成**：建设 4 个共用 Skills、完成浏览器走查与热点分析并准备派发 |
| 产品开发组员 | [P4-01 · 从学生错题到教师讲评](../tasks/P4-01-learning-loop.md) | **待领取**：从 `feature/p4-learning-loop` 接手，独立负责学生重练、教师原页对照、个人简报和相关验证 |

准备版发布后，**组员在自己的分支维护 P4-01，项目负责人维护全局交接与主线**。组员可自行决定实现方式，遇到局部阻塞继续处理其他可交付项。项目负责人离开期间暂停同范围开发，回归后以远端交付提交和任务记录为准。

## 当前权威入口

- 项目概览与快速开始：[README.md](../../README.md)
- 通用 AI 协作规范：[AGENTS.md](../../AGENTS.md) · [MULTI_AI_ADAPTERS.md](../agents/MULTI_AI_ADAPTERS.md) · [WORKFLOW_TEMPLATES.md](../agents/WORKFLOW_TEMPLATES.md)
- 真人组员协作与交接：[CONTRIBUTING.md](../../CONTRIBUTING.md) · [docs/tasks/README.md](../tasks/README.md) · [TASK_TEMPLATE.md](../tasks/TASK_TEMPLATE.md)
- 技术约定与融合契约：[TECHNICAL_CONVENTIONS.md](../development/TECHNICAL_CONVENTIONS.md)
- 总体路线图与证据索引：[ROADMAP.md](../ROADMAP.md) · [EVIDENCE_INDEX.md](../acceptance/EVIDENCE_INDEX.md) · [docs/README.md](../README.md)

## 未验证边界与保留风险（非阻断）

- `Claude Code`、`Cursor` 仅完成薄入口配置未在本机实测；去绑定版 `AGENTS.md` 未在 `DSH` 重新实测。
- 隔离演练未覆盖真实 GitHub PR UI、分支保护规则或第二台物理电脑。
- `scripts/e2e/` 下部分早期 Phase 1/掌握度脚本仍保留历史默认值/注释；按范围留待后续需要时整理。
- 既有全局风险：`CREDENTIALS.md` 历史密钥轮换（对外部署前置阻塞）、`N-05` 存量旧库同日碰撞边界（升级前须备份核查）、`TEST_DATA_INVENTORY.md` 历史残留数据清理（需单独授权）。

## 下一步可执行动作

1. 负责人按 P4-PREP 完成准备。发布前核对原有成果，发布后核对远端 `master` 和新任务分支起点一致，并用独立克隆确认可接手。以实际核验结果通知组员。
2. 组员从已创建的远端任务分支建立本地跟踪分支。已有本地工作时先核对，避免覆盖。基线取派发消息中的准备版 SHA，勿直接从 3.5 标签另起分支。
3. 组员完成后交回分支名、提交 SHA 与验证摘要。负责人复核实际交付版本和合并候选版本后，按授权合入主线，更新任务索引与本页。
