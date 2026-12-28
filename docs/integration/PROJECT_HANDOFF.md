# 知学 AI 教育平台｜当前项目交接

> 更新日期：2026-12-28 · 第一阶段已正式签收（`bb7797e` / `phase1-profile-graph-20261226`）；第二、三阶段已正式签收并归档（`f31b694` / `phase23-acceptance-20261228`，[第 23 号报告](23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md)）。
> 当前阶段：**第 3.5 阶段「工程治理、多 AI 适配与团队协作体系建设」**（独立分支 `chore/phase35-engineering-governance`），状态：**「第 3.5 阶段总指挥复核意见已处理，待最终签收」**（未合入 `master`、未推送远端、未打新标签，暂不启动第四阶段）。

## 版本与工作区现场

- 稳定主线：`master` @ `f31b694`（远端 `origin/master` 与标签 `phase23-acceptance-20261228` 已对齐，已正式结项）。
- 治理分支：`chore/phase35-engineering-governance`（基于 `f31b694` 创建；仅含文档治理、跨 AI 适配、团队模板、检查工具与 E2E 可移植化修正，未改变业务功能）。
- 正式 `data/teaching.db` 与仓外历史证据目录均零写入。

## 本轮第 3.5 阶段收尾返工摘要

- **团队 Git 协作与中途交接流程统一**：在 [AGENTS.md](../../AGENTS.md)、[CONTRIBUTING.md](../../CONTRIBUTING.md)、[WORKFLOW_TEMPLATES.md](../agents/WORKFLOW_TEMPLATES.md)、[docs/tasks/README.md](../tasks/README.md)、[TASK_TEMPLATE.md](../tasks/TASK_TEMPLATE.md) 与 [PULL_REQUEST_TEMPLATE.md](../../.github/PULL_REQUEST_TEMPLATE.md) 补齐 `git add <任务相关文件>`、修正「暂存后、提交前」检查顺序、明确不要求文档自引用提交哈希、规范集成负责人检出实际交付 SHA 验证及任务完整生命周期。
- **跨电脑复现能力补强**：新增 `scripts/e2e/make_rgb_pptx.py`（复用 `python-pptx`）；移除 `scripts/e2e/e2e-rework-002c-teacher-ui.cjs` 与 `scripts/e2e/_e2e_run_path.cjs` 的硬编码本机路径；在 [EVIDENCE_INDEX.md](../acceptance/EVIDENCE_INDEX.md) 明确区分“无密钥直接可复现测试”与“需额外环境准备的 E2E/评测”。
- **技术规范遗漏补齐**：对照 `f31b694:AGENTS.md` 在 [TECHNICAL_CONVENTIONS.md](../development/TECHNICAL_CONVENTIONS.md) §13 恢复合并得分率公式、数据库加法扩展表/列与幂等升级、讲评方案三段论 → 补弱作业 → `learning_tasks` 物化链、`to_public()` 安全字段白名单、题库评分点校验/锁定/软删/物理删规则与已清理/保留接口说明。
- **文档检查增强**：升级 `scripts/check_docs.py`（自动发现 `docs/development/`、`docs/agents/`、`docs/tasks/`、`docs/acceptance/`；通用个人路径正则；禁止本地 `file://` 与越出仓库根链接），配套 `tests/test_check_docs.py` 正反例单测。
- **最终三克隆两段式交接演练**：方法与边界已记录于 [EVIDENCE_INDEX.md](../acceptance/EVIDENCE_INDEX.md) §4（本地 bare 仓库隔离执行，零真实 GitHub 推送）。

## 未验证边界与保留风险

- `Claude Code`、`Cursor` 仅完成薄入口配置，未在本机安装实测；去绑定版 `AGENTS.md` 未在 `DSH` 重新实测。
- 隔离演练未覆盖真实 GitHub PR UI、分支保护规则或第二台物理电脑。
- 历史已披露边界（保留跟踪）：`N-05` 存量旧库同日碰撞边界（升级前须备份核查）、`CREDENTIALS.md` 历史密钥轮换（对外部署前置阻塞）、`TEST_DATA_INVENTORY.md` 历史残留清理（需单独授权）。

## 下一步可执行动作

1. 由用户/总指挥确认第 3.5 阶段最终签收。
2. 获授权后合入 `master`、推送（及可选打标签），再启动第四阶段（见 [ROADMAP.md](../ROADMAP.md)）。
