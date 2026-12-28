# 可复制协作指令模板（WORKFLOW_TEMPLATES）

> 把尖括号 `〈...〉` 替换为实际内容后，直接发送给任意 AI 编程工具即可（无需依赖过往聊天记录）。
> 配合 [AGENTS.md](../../AGENTS.md) 与 [CONTRIBUTING.md](../../CONTRIBUTING.md) 使用。

---

## 1. 新人首次接手项目

```text
请先阅读仓库根目录的 README.md、AGENTS.md、CONTRIBUTING.md、docs/integration/PROJECT_HANDOFF.md 和 docs/ROADMAP.md。
然后执行只读 Git 检查（git rev-parse --show-toplevel、git rev-parse --short HEAD、git status --short --branch）。
不要修改任何代码或文件。请用简短清单告诉我：
1) 当前项目阶段与最近已签收标签；
2) 本地启动前后端与安全运行 pytest 的步骤；
3) 当前需要注意的未解决风险与安全红线；
4) docs/tasks/ 下我可以从哪里找任务并按什么流程交付。
```

---

## 2. 组员领取任务并开发

```text
请先阅读 AGENTS.md、CONTRIBUTING.md 以及任务文档 docs/tasks/〈T-XXX-任务名〉.md。
核实当前 Git 分支和未提交改动，确认工作区干净或先保护已有改动。
按规范从最新 master 创建分支 〈feature|fix|chore〉/〈T-XXX-任务名〉。
本轮只处理该任务文档规定的范围与验收标准，不改动其他人的任务文件，不并发修改 docs/integration/PROJECT_HANDOFF.md。
完成后请：
1) 运行 ruff、相关 pytest（隔离数据目录）及必要的 lint/build/文档检查；
2) 更新 docs/tasks/〈T-XXX-任务名〉.md 记录修改内容、验证结果与遗留风险；
3) 检查 git diff --check 并确保不含密钥、.env、*.db 或个人绝对路径，给我汇报提交与 PR 摘要。
```

---

## 3. 组员交付成果（PR / 分支交接）

```text
请整理当前任务分支 〈分支名〉 的交付内容，对照 docs/tasks/〈T-XXX-任务名〉.md 和 .github/PULL_REQUEST_TEMPLATE.md：
1) 检查 git status、git diff --stat master...HEAD 和 git diff --cached --check；
2) 确认只包含本任务相关文件，无密钥、真实学生数据、数据库或临时产物；
3) 更新任务文档中的「实际修改内容、验证结果（区分实跑/历史复用/未验证）、遗留问题、接手建议」；
4) 输出可直接粘贴到 Pull Request 的标题与说明。
未经我明确要求，不要强推、不要直接合入 master。
```

---

## 4. 集成负责人接收、审查与合并

```text
你是本轮集成负责人。请先阅读 AGENTS.md、CONTRIBUTING.md 和 docs/integration/PROJECT_HANDOFF.md。
审查组员交付的分支 〈origin/分支名〉 及对应任务记录 docs/tasks/〈T-XXX-任务名〉.md：
1) 检查相对 master 的提交清单与 diff --stat，核实是否越界修改公共模块或混入敏感/临时文件；
2) 在隔离数据目录复跑受影响的 ruff、pytest（禁止 unittest discover）与必要的构建/文档检查；
3) 明确区分阻断问题与非阻断建议；若无阻断，按我的授权将分支合入 master 并统一更新 docs/integration/PROJECT_HANDOFF.md；
4) 若存在冲突或风险，停止合并并给出最小修复清单与证据。
```

---

## 5. 异常中断 / 中途交接恢复

```text
上一轮任务中途暂停或中断。请先阅读 AGENTS.md、docs/tasks/〈T-XXX-任务名〉.md（如有）及 docs/integration/PROJECT_HANDOFF.md。
执行 git status --short --branch -uall 和 git log -n 5 --oneline，核实实际代码与未提交成果，保护所有本地改动，不要回滚或删除未知文件。
请向我核对：
1) 已完成且已验证的部分；
2) 尚未完成或中断处；
3) 是否有未结束的后台进程或脏测试数据；
然后直接从断点继续完成剩余验收标准，不要重复已完成的大型测试。
```

---

## 6. 更换 AI 工具或换电脑续接

```text
我刚刚切换了 AI 工具 / 电脑，请不要假设任何历史聊天上下文。
首先阅读仓库根目录 AGENTS.md、docs/integration/PROJECT_HANDOFF.md、docs/agents/MULTI_AI_ADAPTERS.md 和对应任务文档 〈docs/tasks/T-XXX-任务名.md 或 无〉。
核实你当前环境是否支持原生子代理、Python/Node 环境与 Git 状态（严格遵守测试数据隔离与不修改全局 AI 配置）。
若不支持子代理，请如实说明并按单代理方式推进。
然后简述你理解的当前状态、下一步计划与验证方案，并按授权目标开始执行。
```
