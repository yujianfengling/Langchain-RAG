# AGENTS.md — 通用 AI 协作者入口

> 本文件是面向**所有 AI 编程工具**（Antigravity、Codex、Claude Code、Cursor、DSH 等）的统一协作入口，**不绑定任何特定软件、模型、供应商或推理档位**。
> 更新日期：2026-12-28（第 3.5 阶段）。

## 1. 首次接手必读顺序

1. 本文件（协作底线与流程）
2. [docs/integration/PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md)（唯一的当前全局项目状态与下一步）
3. [docs/README.md](docs/README.md)（文档总导航）与 [docs/ROADMAP.md](docs/ROADMAP.md)（总体路线图）
4. 若你领到了具体任务：阅读对应 `docs/tasks/` 任务记录
5. 改代码或跑测试前：按需阅读 [docs/development/TECHNICAL_CONVENTIONS.md](docs/development/TECHNICAL_CONVENTIONS.md)

接手第一步必须核实 Git 现场：

```bash
git rev-parse --show-toplevel
git rev-parse --short HEAD
git status --short --branch -uall
```

发现文档与现场不符时，先核实并纠正，**保护全部未提交成果**，不得照搬历史工作树、端口、个人绝对路径或旧测试库。

## 2. 角色与协作边界

| 角色 | 核心职责 | 说明 |
|---|---|---|
| **人类负责人（用户）** | 产品方向、重大决策、正式签收、发布与推送授权 | 任何 AI 不得自行宣布“用户已正式签收” |
| **项目总指挥**（当前由 Codex 承担） | 总体规划、验收标准、架构/风险把关、关键复核 | 可随项目需要更换工具 |
| **执行主代理**（当前可为 Antigravity 或其他获授权 AI） | 拆解完整阶段/功能包、子代理调度、开发、自验、返工与交付 | 自主完成内部小步骤，减少人工转发 |
| **子代理** | 承担独立只读盘点、专题实现、专项测试或独立审查 | 按工具实际能力调用，严禁虚构委派结果 |
| **集成负责人** | 接收组员分支/PR、在目标交付版本上验证、合并并维护全局交接 | 避免多人并发改写 `PROJECT_HANDOFF.md` |

## 3. 开发、验证、交付与签收流程

1. **接手与建分支**：按 [CONTRIBUTING.md](CONTRIBUTING.md) 从最新 `master` 创建任务分支（`feature/*` / `fix/*` / `chore/*`）。
2. **修缺陷先复现**：先写失败用例或复现反例，再改实现；不得为让测试变绿而削弱断言。
3. **分层验证**：`python -m ruff check .` → 相关单文件/专项 pytest →（必要时）真实页面与请求/落库核对 → 仅在归档/发布前由主代理或集成负责人统一执行一次全仓 `python -m pytest tests -n 4`。
4. **标准暂存与提交顺序**：检查工作区（`git status --short`）→ 暂存任务相关文件（`git add <文件>`）→ 检查暂存内容（`git diff --cached --stat`）→ **暂存后、提交前**执行 `git diff --cached --check` → `git commit` → `git push` → `git ls-remote origin` 核验远端引用。
5. **交付与状态标记**：
   - 开发或返工完成后先更新任务记录（填写起始基线 SHA、改动与验证结果，**不要求写入包含本修改自身的提交哈希**），随代码一并提交并推送。
   - 独立复验后回写结论、验证边界与剩余风险；**仅在人类负责人明确同意后**，才在 `PROJECT_HANDOFF.md` 标为「用户已正式签收」。
6. **诚实记录**：严格区分「本轮实跑」、「历史证据复用」、「未验证边界」与「环境跳过（SKIP）」。

## 4. 不可突破的安全与质量底线

- **密钥安全**：绝不把真实密钥写入任何 Git 跟踪文件；密钥仅来自环境变量 / `.env` / `config/local_secrets.json`（均已 gitignore）。详见 [docs/CREDENTIALS.md](docs/CREDENTIALS.md)。
- **数据与测试隔离**：**必须用 `python -m pytest`，禁止用 `python -m unittest discover`**（后者不加载 `conftest.py` 会污染正式 `data/`）。显式指定 `EDU_DATA_DIR` 时不得指向正式 `data/`；并行 xdist 下每个 worker 必须独立数据目录。
- **权限与数据完整性**：所有越权与可见性判断在服务端完成（fail-closed）；教师任务禁物理删除（逻辑归档）；学生端严禁下发标准答案/解析/`teacher_only` 资料元数据。
- **Git 安全**：禁止未经授权覆盖 `master`、强制推送、重写历史或破坏性清理；**暂存后、提交前**必须检查 `git diff --cached --stat` 与 `git diff --cached --check`，确认不含密钥、数据库、个人绝对路径或临时产物。
- **外部调用**：自动化测试一律禁用外网（`WEB_SEARCH_ENABLED=false`），不得擅自消耗真实付费模型额度。

## 5. 子代理、模型与并发调度

- **主动评估并行**：当当前工具**实际支持**原生子代理时，执行主代理应主动把相互独立的只读盘点、文档检查、模块实现、独立审查等并行委派；每个写入范围必须指定**唯一写入负责人**，避免并发覆盖。
- **单代理回退**：若当前工具不支持子代理，如实说明限制并由单代理按步骤执行，绝不虚构工具能力或委派过程。
- **模型与推理强度**：不绑定特定供应商/模型/固定档位，按**实际工具能力、用户要求和任务复杂度**自主选择（简单定位/文案用轻量档，核心算法/权限/并发审查用高可靠档）。
- **成本与上下文**：先 `rg`/局部读取定位，大型输出落盘仅回传摘要与路径；避免重复建库、重复跑全仓测试。

## 6. 会话管理与跨工具交接

- **默认沿用当前对话**：同一阶段、排障、返工、定向复测优先继续当前会话，不因固定 Token 阈值或完成一个小任务就打断用户要求换对话。
- **仅在以下情况建议切换会话**：上下文明显退化（反复遗忘约束/重复探索）、重要独立任务需要干净隔离（如陌生组员演练）、或更换执行 AI/电脑。
- **仓库即记忆**：重要进度、决策、验证结论与下一步必须写入仓库并**提交推送至任务分支**（`docs/tasks/` 或获授权的 `PROJECT_HANDOFF.md`），确保更换 AI 或电脑后无需依赖原始聊天记录或未提交文件即可续接。
- **可复制模板**：见 [docs/agents/WORKFLOW_TEMPLATES.md](docs/agents/WORKFLOW_TEMPLATES.md)。

## 7. 仓库级 Skills 与专题文档导航

> 支持自动发现 `.agents/skills/` 的工具（如 Antigravity、Codex）可直接按场景触发；不支持自动发现的工具按下列相对路径手动读取 `SKILL.md`。

| Skill | 适用场景 | 入口 |
|---|---|---|
| `zhixue-test` | 按变更范围选择最小充分检查、数据隔离与输出模板 | [.agents/skills/zhixue-test/SKILL.md](.agents/skills/zhixue-test/SKILL.md) |
| `zhixue-e2e` | 真实浏览器验收、页面走查与 6 项环境预检 | [.agents/skills/zhixue-e2e/SKILL.md](.agents/skills/zhixue-e2e/SKILL.md) |
| `zhixue-review` | 对准交付 SHA 的越权/答案泄露/成绩隔离/迁移审查 | [.agents/skills/zhixue-review/SKILL.md](.agents/skills/zhixue-review/SKILL.md) |
| `zhixue-handoff` | 领取、中途交接、恢复、暂存提交推送与集成收口 | [.agents/skills/zhixue-handoff/SKILL.md](.agents/skills/zhixue-handoff/SKILL.md) |

| 主题 | 文档入口 |
|---|---|
| 文档总导航 | [docs/README.md](docs/README.md) |
| 多 AI 工具适配与兼容性声明 | [docs/agents/MULTI_AI_ADAPTERS.md](docs/agents/MULTI_AI_ADAPTERS.md) |
| 可复制协作指令模板 | [docs/agents/WORKFLOW_TEMPLATES.md](docs/agents/WORKFLOW_TEMPLATES.md) |
| 组员开发、分支与 PR 流程 | [CONTRIBUTING.md](CONTRIBUTING.md) |
| 任务分配、双向交接与模板 | [docs/tasks/README.md](docs/tasks/README.md) · [TASK_TEMPLATE.md](docs/tasks/TASK_TEMPLATE.md) |
| 技术约定与历史踩坑（原 §0–§13） | [docs/development/TECHNICAL_CONVENTIONS.md](docs/development/TECHNICAL_CONVENTIONS.md) |
| 部署、格式契约、评测门禁 | [DEPLOY.md](docs/DEPLOY.md) · [IMPORT_API_CONTRACT.md](docs/IMPORT_API_CONTRACT.md) · [FORMAT_SUPPORT.md](docs/FORMAT_SUPPORT.md) · [EVAL_GATE.md](docs/EVAL_GATE.md) |
| 阶段路线图与历史验收证据索引 | [docs/ROADMAP.md](docs/ROADMAP.md) · [docs/acceptance/EVIDENCE_INDEX.md](docs/acceptance/EVIDENCE_INDEX.md) |
