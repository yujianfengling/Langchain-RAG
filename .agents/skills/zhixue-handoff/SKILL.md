---
name: zhixue-handoff
description: 处理任务领取、开发交接、异常中断恢复、分支交付或集成收口。适用于无聊天记录接手、需要更新任务记录并安全执行暂存/提交/推送/远端核验、或明确区分个人任务文档与全局交接职责时。
---

# zhixue-handoff · 无聊天记录安全交接

遵循 [AGENTS.md](../../../AGENTS.md)、[CONTRIBUTING.md](../../../CONTRIBUTING.md) 与 [docs/tasks/README.md](../../../docs/tasks/README.md)。人工可直接复制的指令见 [WORKFLOW_TEMPLATES.md](../../../docs/agents/WORKFLOW_TEMPLATES.md)。

## 权威职责边界（避免并发冲突）

- **`docs/tasks/<编号>-<简述>.md`**：由该任务负责人维护；只改自己的任务文件。
- **`docs/tasks/README.md` 索引行 & `docs/integration/PROJECT_HANDOFF.md`**：**仅集成负责人 / 主代理**在合并或签收时统一维护。
- **`docs/ROADMAP.md`**：总体方向与阶段规划，仅总指挥/集成负责人按用户决策更新。

## 场景 A：领取任务或中途接手（零聊天记录）

1. 先核实 Git 现场，保护所有已有未提交改动：
   ```bash
   git rev-parse --show-toplevel
   git rev-parse --short HEAD
   git status --short --branch -uall
   git fetch origin
   ```
2. **创建/切换本地跟踪分支**（严禁停留在 detached HEAD 继续开发，严禁用 `checkout -B` 覆盖既有分支）：
   - 已有本地分支：`git switch <分支名> && git pull --ff-only origin <分支名>`
   - 本地尚无该分支：`git switch -c <分支名> --track origin/<分支名>`
3. 阅读 `AGENTS.md`、`docs/integration/PROJECT_HANDOFF.md` 与对应 `docs/tasks/<编号>-<简述>.md`。
4. **第一时间**在任务记录中将 `负责人` 更新为自己、`状态` 改为 `进行中`，核对起始基线 SHA、已完成项、验证结果与剩余待办。

## 场景 B：中途离开或完成交付（严格顺序）

1. **先更新任务记录**（中途交接标为 `进行中（待接手）`，完成交付标为 `待复核`）：
   - 写清起始基线 SHA、已完成 vs 未完成、实际改动文件与公共模块影响、验证命令与结果（区分实跑/历史复用/未验证）、已知风险与下一步。
   - **不要求在文档内填写“包含本次提交自身”的提交哈希**（避免循环引用）。
2. **再检查工作区并仅暂存任务相关文件**（避免盲目 `git add -A`）：
   ```bash
   git status --short
   git add <本任务相关代码与测试文件> docs/tasks/<编号>-<简述>.md
   ```
3. **暂存后、提交前核验**：
   ```bash
   git diff --cached --stat
   git diff --cached --check
   ```
   确认无密钥、`.env`、`*.db`、真实学生数据、个人绝对路径或无关改动；改动文档时先跑 `python scripts/check_docs.py`。
4. **仅在当前已获授权时提交与推送**：
   ```bash
   git commit -m "<type>(<任务编号>): <简述>"
   git push -u origin <任务分支>
   git rev-parse HEAD
   git ls-remote origin refs/heads/<任务分支>
   ```
5. 将**分支名、最终提交 SHA、验收方法与剩余问题**通过 PR 或消息交回；不得擅自合入 `master`、强推或宣布“用户已正式签收”。

## 场景 C：集成负责人收口

按 `zhixue-review` 在独立工作树/新本地验证分支核对交付 SHA 与交叉影响后，经授权合入 `master` → 将任务记录标为 `已完成` → 同步更新 `docs/tasks/README.md` 索引与 `docs/integration/PROJECT_HANDOFF.md`。
