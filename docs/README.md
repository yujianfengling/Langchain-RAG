# 文档总导航（docs/README.md）

> 按「当前有效规范 / 开发与运维 / 协作与任务 / 阶段验收 / 历史归档与调研」统一导航。
> 每类信息只有一个权威来源，避免重复维护或被过期文档误导。

---

## 1. 当前权威入口（新成员 / AI 接手先看这里）

| 文档 | 唯一权威职责 |
|---|---|
| [../README.md](../README.md) | 项目简介、当前真实技术栈与快速开始 |
| [../AGENTS.md](../AGENTS.md) | 通用 AI 协作入口（跨工具、无模型绑定） |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | 真人组员上手、分支模型、PR 审查与交接流程 |
| [integration/PROJECT_HANDOFF.md](integration/PROJECT_HANDOFF.md) | **唯一的当前全局项目状态**、风险与下一步 |
| [ROADMAP.md](ROADMAP.md) | 总体方向与阶段路线图（Phase 1–7） |
| [../CHANGELOG.md](../CHANGELOG.md) | 正式版本与验收标签变更记录 |

---

## 2. 当前有效规范与技术契约

| 文档 | 内容 |
|---|---|
| [development/TECHNICAL_CONVENTIONS.md](development/TECHNICAL_CONVENTIONS.md) | 工程经验、测试隔离、模块不变量、历史踩坑（原 `AGENTS.md` §0–§13） |
| [CREDENTIALS.md](CREDENTIALS.md) | 密钥读取顺序、历史暴露评估、轮换步骤与卫生检查 |
| [IMPORT_API_CONTRACT.md](IMPORT_API_CONTRACT.md) | 资料导入 API 与能力清单冻结契约 |
| [FORMAT_SUPPORT.md](FORMAT_SUPPORT.md) | 支持格式清单（单一来源 `rag/formats.py`） |
| [EVAL_GATE.md](EVAL_GATE.md) | 检索黄金集与忠实度 CI 门禁（`.github/workflows/eval-gate.yml`） |

---

## 3. 多 AI 适配、任务与协作模板

| 文档 | 内容 |
|---|---|
| [agents/MULTI_AI_ADAPTERS.md](agents/MULTI_AI_ADAPTERS.md) | Antigravity、Codex、Claude Code、Cursor、DSH 等适配入口与实测范围 |
| [agents/WORKFLOW_TEMPLATES.md](agents/WORKFLOW_TEMPLATES.md) | 新人接手、领任务、交付、集成合并、中断恢复、换 AI 工具 6 类模板 |
| [tasks/README.md](tasks/README.md) | 任务分配、双向交接与各文档权威边界 |
| [tasks/TASK_TEMPLATE.md](tasks/TASK_TEMPLATE.md) | 独立任务记录模板 |
| [../.github/PULL_REQUEST_TEMPLATE.md](../.github/PULL_REQUEST_TEMPLATE.md) | Pull Request 描述与自检模板 |
| [../.agents/skills/zhixue-test/SKILL.md](../.agents/skills/zhixue-test/SKILL.md) 等 4 项 | 仓库级共用 Skills（`zhixue-test` / `zhixue-e2e` / `zhixue-review` / `zhixue-handoff`） |
| [../CLAUDE.md](../CLAUDE.md) · [../.cursor/rules/project.mdc](../.cursor/rules/project.mdc) | 轻量工具适配入口（均指向 `AGENTS.md`） |

---

## 4. 开发、部署、评测与试用指南

| 文档 | 内容与说明 |
|---|---|
| [DEPLOY.md](DEPLOY.md) | **推荐**：单机部署、离线 Embedding、教师身份开通、轻量语音配置 |
| [CLOUD_EMBEDDING.md](CLOUD_EMBEDDING.md) | 可选阿里云百炼 `text-embedding-v4` 配置与新旧索引兼容 |
| [LOCAL_SPEECH.md](LOCAL_SPEECH.md) | 本地语音识别（FunASR）安装、实测与手机宽度验证边界（UI/脚本引用） |
| [DEMO_GUIDE.md](DEMO_GUIDE.md) | 首次自检与七步演示指南（*安装与启动以 `DEPLOY.md` 为准*） |
| [DEMO_SCRIPT.md](DEMO_SCRIPT.md) | 5–8 分钟现场演示脚本 |
| [TEACHER_MODULE.md](TEACHER_MODULE.md) | 教师端初版设计说明（*12 月融合后契约以 `TECHNICAL_CONVENTIONS.md` §13 为准*） |
| [TEACHING_EVAL.md](TEACHING_EVAL.md) | 47 项教学效果评测集运行与试用评估说明（CLI/评测集引用） |
| [TRIAL_PACKAGE.md](TRIAL_PACKAGE.md) | 小班试用方案手册（导出脚本引用） |
| [TRIAL_RUNBOOK.md](TRIAL_RUNBOOK.md) | 试用期一页版操作清单 |
| [TRIAL_RESULTS_TEMPLATE.md](TRIAL_RESULTS_TEMPLATE.md) | 试用结果记录空模板 |

---

## 5. 阶段验收与证据索引

| 文档 / 目录 | 说明 |
|---|---|
| [acceptance/EVIDENCE_INDEX.md](acceptance/EVIDENCE_INDEX.md) | **便携证据索引**：第一至三阶段签收记录及仓外历史证据的脱敏摘要与复现方式 |
| [integration/13_PHASE1_ACCEPTANCE.md](integration/13_PHASE1_ACCEPTANCE.md) | 第一阶段正式签收记录（`phase1-profile-graph-20261226`） |
| [integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md](integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md) | 第二、三阶段最终独立验收复核（`003-F`，`phase23-acceptance-20261228`） |
| `docs/integration/01..22_*.md` | 融合架构、第一至三阶段开发/返工/复验全链路报告（按编号保留，不移动） |
| `docs/maintenance/*.md` | 2026-12-20 工程治理与清理报告（Bugfix / Cleanup / Performance / Test / 融合交接） |
| `docs/reports/*.md` | 2026-10 月末升级、中期演示、进度与学生端验收报告 |

---

## 6. 已过期文档与历史过程/调研记录（只读参考，勿作现行指令）

> 以下文档保留原路径以兼容历史引用，**均不代表当前项目最新状态**。

- **已被现行文档取代（顶部已加归档提示）**：
  - [PROJECT_STATUS.md](PROJECT_STATUS.md)（09–10 月状态快照，现行状态见 `integration/PROJECT_HANDOFF.md`）
  - [ACCEPTANCE.md](ACCEPTANCE.md)（10-05 收尾验收快照）
  - [integration/PROGRESS.md](integration/PROGRESS.md)（12-20 融合早期进度）
  - [reports/2026-10-31-demo-recording-script.md](reports/2026-10-31-demo-recording-script.md)（早期录屏脚本，与 `DEMO_SCRIPT.md` 重叠）
- **历史过程、复盘与早期阶段报告**：
  - `PHASE1_LEARNING_LOOP.md`、`PHASE2_LEARNING_AGENT.md`、`FIRST_USE_REVIEW.md`、`MERGE_REVIEW_teacher.md`、`REBUILD_PROGRESS.md`、`HANDOVER_2026-10-28.md`、`AUTH_FIX.md`、`IMPORT_TIMEOUT_RCA.md`、`INCREMENTAL_IMPORT.md`、`TRIAL_FIX_LOG.md`、`TEST_DATA_INVENTORY.md`、`THIRD_PARTY_REUSE.md`、`FEATURE_BETS_2026.md`
- **调研参考（代码注释直接引用）**：
  - [research/deeptutor-runtime-architecture.md](research/deeptutor-runtime-architecture.md)
  - [research/learning-flow-and-knowledge-map.md](research/learning-flow-and-knowledge-map.md)

---

## 7. 文档治理维护提示

- 改动任何规范文档、模板或内部链接后，运行 `python scripts/check_docs.py` 检查断链和个人绝对路径。
- 发现仓外历史路径或旧环境记录留在历史报告里属于正常存档，但**当前有效指南、模板和脚本不得依赖任何人的个人电脑绝对路径**。
