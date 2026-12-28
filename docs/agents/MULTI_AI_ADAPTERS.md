# 多 AI 编程工具适配指南

> 原则：**共享一份权威规范（[AGENTS.md](../../AGENTS.md)）+ 各工具轻量适配入口**，避免维护多份相互矛盾的规则。
> **不擅自修改用户全局 AI 软件配置**，所有适配均为仓库级文件。
> 更新日期：2026-12-28（第 3.5 阶段）。

---

## 1. 支持与验证状态矩阵（诚实标注）

| 工具 | 仓库适配入口 | 原生子代理 / 工作流支持 | 当前验证范围 |
|---|---|---|---|
| **Antigravity** | 直接读取 `AGENTS.md`（含技能/工作流时可按需调用） | 支持原生子代理、并行委派与独立上下文子代理 | **已实测**：本轮第 2/3 阶段复核与第 3.5 阶段治理执行 |
| **Codex** | 直接读取 `AGENTS.md` | 视具体版本而定（无子代理时走单代理回退） | **部分历史协作实测**：第 1–3 阶段承担总指挥与独立复验指令 |
| **Claude Code** | [CLAUDE.md](../../CLAUDE.md)（轻量指针，指向 `AGENTS.md`） | 若支持 Task/Subagent 可按 `AGENTS.md` §5 并行委派 | **仅完成入口文件配置，未在本机安装实测** |
| **Cursor** | [.cursor/rules/project.mdc](../../.cursor/rules/project.mdc)（轻量指针，指向 `AGENTS.md`） | 视模式/版本而定；不支持时走单代理回退 | **仅完成规则文件配置，未在本机安装实测** |
| **DSH** | 直接读取 `AGENTS.md` | 视环境而定（原有绑定 DSH/Kimi/Qwen 档位的规则已解除） | **历史阶段使用过；重构后的去绑定版未重新实测** |
| **其他 AI 工具** | 手动让其先读 `AGENTS.md` + `docs/integration/PROJECT_HANDOFF.md` | 若不支持子代理，严格走单代理顺序执行 | **通用文本契约，未逐一实测** |

> 说明：凡未在本机安装或未重新验证的工具，一律标为「未实测」，不得宣称已全量实测兼容。

---

## 2. 适配方式设计原则

1. **单一规则源**：所有协作底线、测试隔离、Git 安全、权限不变量只写在 `AGENTS.md` 和 `docs/development/TECHNICAL_CONVENTIONS.md` 中。
2. **薄适配入口**：`CLAUDE.md` 和 `.cursor/rules/project.mdc` 仅保留 ≤20 行的加载指令与常用命令摘要，**严禁把整本 `AGENTS.md` 复制粘贴进去**。
3. **解除工具/模型硬绑定**：
   - 不在仓库规范中写死某个供应商名、私有 API 路由、特定模型名或固定推理强度字段（如旧版的 `ark`/`qwen-token-plan-cn`/`list_subagent_models`/`reasoning_effort`）。
   - 具体模型和推理档位由**当前工具实际能力、用户偏好与任务风险等级**决定：
     - 轻量任务（定位、文案、局部文档）：快速/轻量模型即可；
     - 常规开发与回归：主力均衡模型；
     - 高风险审查（权限隔离、数据库迁移、跨库并发、核心算法）：最强推理能力 + 独立复核。

---

## 3. 子代理 vs 单代理执行模式

### 3.1 工具支持原生子代理时
- 主代理先拆解出**无写入冲突**的独立任务：
  - 适合并行：只读全仓盘点、文档断链审查、互不重叠的模块/测试开发、独立视角代码审查、模拟陌生组员接手演练。
  - 不适合并行：同时修改同一文件、同时写同一个可写 SQLite 测试库、同时运行多份全仓 pytest 或重负载浏览器 E2E。
- 每个写入目录/文件指定**唯一写入负责人**。
- 给子代理的提示只需含：目标、允许修改范围、关键接口契约、验证与交付要求。

### 3.2 工具不支持子代理时（单代理回退）
- 如实告知用户当前环境无子代理能力（**不得虚构委派**）。
- 按同一拆解顺序串行推进：盘点 → 小范围复现/设计 → 实现 → 静态检查与小样本测试 → 汇总验证 → 文档与交接更新。
- 涉及高风险变更时，在单代理内补充显式自检清单（越权测试、回滚路径、正式库隔离），必要时请项目总指挥或另一名成员二次复核。

---

## 4. 仓库级 Skills 与可复用工具

已采用通用 `.agents/skills/<名称>/SKILL.md` 目录结构，与 Antigravity、Codex 共用同一份规则源；不支持自动发现的工具可按路径直接读取：

- `zhixue-test`：[../../.agents/skills/zhixue-test/SKILL.md](../../.agents/skills/zhixue-test/SKILL.md)（分层回归与隔离检查）
- `zhixue-e2e`：[../../.agents/skills/zhixue-e2e/SKILL.md](../../.agents/skills/zhixue-e2e/SKILL.md)（真实浏览器走查与依赖预检）
- `zhixue-review`：[../../.agents/skills/zhixue-review/SKILL.md](../../.agents/skills/zhixue-review/SKILL.md)（交付 SHA 审查与风险清单）
- `zhixue-handoff`：[../../.agents/skills/zhixue-handoff/SKILL.md](../../.agents/skills/zhixue-handoff/SKILL.md)（无聊天记录领取/交接/收口）

配套通用工具（零工具私有绑定）：
- `CLAUDE.md` 与 `.cursor/rules/project.mdc`（薄适配入口）
- `scripts/check_docs.py`（跨工具通用的文档链接、越界/`file://`、个人路径与密钥形态检查，已自动覆盖 `.agents/skills/`）
- [WORKFLOW_TEMPLATES.md](WORKFLOW_TEMPLATES.md)（可直接复制到任意 AI 聊天的 6 类人工协作指令模板）
