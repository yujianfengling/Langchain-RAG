# 知学 AI 教育平台｜当前项目交接

> 更新日期：2026-12-28 · 第一阶段已正式签收（`bb7797e` / `phase1-profile-graph-20261226`）；第二、三阶段已正式签收并归档（`f31b694` / `phase23-acceptance-20261228`，[第 23 号报告](23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md)）。
> 当前阶段：**第 3.5 阶段「工程治理、多 AI 适配与团队协作体系建设」**（独立分支 `chore/phase35-engineering-governance`），状态：**「第 3.5 阶段开发及自主验收完成，待总指挥复核」**（未合入 `master`、未推送、未打标签，暂不启动第四阶段）。

## 版本与工作区现场

- 稳定主线：`master` @ `f31b694`（远端 `origin/master` 与标签 `phase23-acceptance-20261228` 已对齐）。
- 治理分支：`chore/phase35-engineering-governance`（基于 `f31b694` 创建；仅包含文档治理、跨 AI 适配、团队模板与检查脚本，未改动业务源码或部署配置）。
- 正式 `data/teaching.db` 与仓外历史证据目录均零写入。

## 第 3.5 阶段完成内容与入口导航

- **统一入口与文档体系**：重写 [README.md](../../README.md)、新增 [docs/README.md](../README.md)、[docs/ROADMAP.md](../ROADMAP.md)、[docs/acceptance/EVIDENCE_INDEX.md](../acceptance/EVIDENCE_INDEX.md)，更新 [CHANGELOG.md](../../CHANGELOG.md)；对 `PROJECT_STATUS.md`、`ACCEPTANCE.md`、`PROGRESS.md`、`DEMO_GUIDE.md` 补充历史/归档标注并清除现行指南中的个人绝对路径。
- **通用 AI 入口与跨工具适配**：将 `AGENTS.md` 从 451 行精简重构为无特定工具/模型绑定的通用协作入口；原 §0–§13 技术不变量完整迁入 [TECHNICAL_CONVENTIONS.md](../development/TECHNICAL_CONVENTIONS.md)；新增 [MULTI_AI_ADAPTERS.md](../agents/MULTI_AI_ADAPTERS.md)、[WORKFLOW_TEMPLATES.md](../agents/WORKFLOW_TEMPLATES.md) 及轻量入口 [CLAUDE.md](../../CLAUDE.md)、[.cursor/rules/project.mdc](../../.cursor/rules/project.mdc)。
- **组员协作与任务交接体系**：新增 [CONTRIBUTING.md](../../CONTRIBUTING.md)、[docs/tasks/README.md](../tasks/README.md)、[TASK_TEMPLATE.md](../tasks/TASK_TEMPLATE.md)、[PULL_REQUEST_TEMPLATE.md](../../.github/PULL_REQUEST_TEMPLATE.md) 与零依赖检查工具 `scripts/check_docs.py`。

## 验证与已知边界

- `python scripts/check_docs.py --all`：28 个有效文档/模板 0 断链、0 个人绝对路径、0 疑似密钥（含按新组员盲测返工清理的 5 份专题指南）。
- `ruff check scripts/check_docs.py` 与 `tests/test_credentials_hygiene.py`（7/7）均通过。
- 隔离环境团队交接演练：在临时本地 Git 仓库验证「新组员阅读入口 → 建分支 → 小改动 → 任务记录 → 负责人接收审查合并」闭环（不推送真实 GitHub，不碰正式库）。
- **未验证的工具**：`Claude Code`、`Cursor` 仅完成轻量入口文件配置，未在本机安装实测；重构后的去绑定 `AGENTS.md` 未在 `DSH` 重新实测。
- **历史已披露边界（保留跟踪）**：`N-05` 存量旧库同日碰撞边界（升级前需备份核查）、`CREDENTIALS.md` 历史密钥轮换（对外部署前置阻塞）、`TEST_DATA_INVENTORY.md` 历史残留数据清理（需单独授权）。

## 下一步可执行动作

1. 由项目总指挥 Codex 复核分支 `chore/phase35-engineering-governance` 的第 3.5 阶段治理成果及隔离交接演练结论。
2. 获用户正式签收后，按指令合入 `master`（可选打标签）并正式启动第四阶段（总体规划见 [ROADMAP.md](../ROADMAP.md)）。
