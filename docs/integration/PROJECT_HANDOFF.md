# 知学 AI 教育平台｜当前项目交接

> 更新日期：2026-12-28
> - 第一阶段：`phase1-profile-graph-20261226`（`bb7797e`）— **用户已正式签收**
> - 第二、三阶段：`phase23-acceptance-20261228`（`f31b694`）— **用户已正式签收**（B 级有条件通过）
> - **第 3.5 阶段（工程治理、多 AI 适配与团队协作体系建设）**：`phase35-governance-20261228`（已合入 `master`）— **用户已正式签收**（终审 A-）
> - **下一阶段**：**「第四阶段规划准备，尚未正式启动」**。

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

1. 由项目负责人与总指挥共同确认**第四阶段范围、优先级与首批任务清单**（候选方向见 [ROADMAP.md](../ROADMAP.md)）。
2. 在启动第四阶段前，由集成负责人将首批任务记录创建于 `docs/tasks/` 并推送至 `master`，再由组员或执行 AI 从最新 `master` 开分支领取执行。
