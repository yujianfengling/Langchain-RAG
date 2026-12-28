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
2) 本地无密钥开发测试（ruff / pytest / check_docs.py）vs 完整功能运行（.env / check_first_run.py）的区别；
3) 当前需要注意的未解决风险与安全红线；
4) docs/tasks/ 下我可以从哪里找任务并按什么流程交付。
```

---

## 2. 组员领取任务并开发

```text
请先阅读 AGENTS.md、CONTRIBUTING.md 以及任务文档 docs/tasks/〈T-XXX-任务名〉.md（如任务文件不在当前 master，请先确认派发方指定的分支与路径）。
核实当前 Git 分支和未提交改动，从包含该任务文件的最新基线创建本地跟踪分支 〈feature|fix|chore〉/〈T-XXX-任务名〉，在任务文件中填写负责人、起始基线 SHA 和分支名。
本轮只处理任务文档规定的范围与验收标准，不改动他人任务文件，不并发修改 docs/integration/PROJECT_HANDOFF.md。
完成后请严格按顺序执行：
1) 运行 ruff、隔离 pytest 及必要的 lint/build/check_docs.py；
2) 先更新 docs/tasks/〈T-XXX-任务名〉.md（记录起始基线 SHA、修改内容、验证结果与遗留风险，不要求填入本次提交自身的哈希）；
3) git status --short → git add <本任务相关代码与测试文件> docs/tasks/〈T-XXX-任务名〉.md → git diff --cached --stat → git diff --cached --check；
4) 提交并推送至我的任务分支，最后用 git rev-parse HEAD 与 git ls-remote origin 核验远端版本，并给出 PR 摘要。
```

---

## 3. 组员交付成果（PR / 分支交接）

```text
请整理当前任务分支 〈分支名〉 的交付内容，对照 docs/tasks/〈T-XXX-任务名〉.md 和 .github/PULL_REQUEST_TEMPLATE.md，严格按顺序执行：
1) 先更新任务文档中的「实际修改内容、验证结果（区分实跑/历史复用/未验证）、遗留问题、接手建议」（不填写尚未生成的本次提交自身哈希）；
2) 再检查工作区并暂存代码与任务文档：git status --short → git add <任务相关代码/测试文件> docs/tasks/〈T-XXX-任务名〉.md；
3) 检查暂存内容与规范：git diff --cached --stat → git diff --cached --check，确认无密钥、真实学生数据、数据库、个人绝对路径或临时产物；
4) 提交并推送至任务分支，用 git rev-parse HEAD 与 git ls-remote origin 核验远端已包含本次提交；
5) 输出可直接粘贴到 Pull Request 的标题、说明及本次最终提交 SHA。
未经我明确要求，不要强推、不要直接合入 master。
```

---

## 4. 集成负责人接收、审查与合并

```text
你是本轮集成负责人。请先阅读 AGENTS.md、CONTRIBUTING.md 和 docs/integration/PROJECT_HANDOFF.md。
审查组员交付的分支 〈origin/分支名〉 及对应任务记录 docs/tasks/〈T-XXX-任务名〉.md：
1) 执行 git fetch origin，用 git ls-remote 与 git log --oneline master..origin/〈分支名〉 确认实际交付版本 SHA；
2) 使用独立工作树或新本地验证分支检出交付版本（例如 git worktree add ../review-〈T-XXX〉 --detach origin/〈分支名〉，或 git switch -c verify/〈T-XXX〉 --track origin/〈分支名〉，避免用 checkout -B 覆盖已有分支），核对 git rev-parse HEAD 等于交付版本，绝不误测旧 master；
3) 检查 diff --stat 与任务记录，确认未越界修改公共模块、未混入敏感/临时文件；
4) 在隔离数据目录复跑受影响的 ruff、pytest（禁止 unittest discover）、check_docs.py 及必要构建；
5) 明确区分阻断问题与非阻断建议；若无阻断，按我的授权合入 master，将任务状态标记为「已完成」，并统一更新 docs/tasks/README.md 索引与 docs/integration/PROJECT_HANDOFF.md。
```

---

## 5. 中途交接 / 异常中断恢复

```text
【交给即将离开的原组员】
请将当前未完成工作做安全中途交接，严格按顺序执行：
1) 先更新 docs/tasks/〈T-XXX-任务名〉.md（将状态标为「进行中（待接手）」，写清起始基线 SHA、已完成/未完成、验证结果、卡点与下一步，不填尚未生成的交接提交哈希）；
2) git status --short → git add <改动文件> docs/tasks/〈T-XXX-任务名〉.md → git diff --cached --stat → git diff --cached --check；
3) 用 wip: 前缀提交并推送到远端任务分支，核验 git ls-remote origin 后输出分支名与最终交接提交 SHA。

【交给新接手人 / 恢复执行者】
请先执行 git fetch origin，创建或切换到对应**本地跟踪分支**（本地尚无该分支时用 git switch -c 〈分支名〉 --track origin/〈分支名〉；本地已有则 git switch 〈分支名〉 && git pull --ff-only origin 〈分支名〉；避免停留在 detached HEAD 继续开发）。
核对 git rev-parse HEAD 与交接记录后，阅读 AGENTS.md、docs/tasks/〈T-XXX-任务名〉.md 及 docs/integration/PROJECT_HANDOFF.md（不依赖原组员聊天记录）。
首先将任务文件中的负责人更新为你自己、状态改为「进行中」，再向我简述：1) 已完成且已验证的部分；2) 剩余待办；3) 是否存在脏数据或后台进程；然后从断点继续完成。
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
