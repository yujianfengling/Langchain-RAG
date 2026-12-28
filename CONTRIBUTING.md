# 团队协作与开发指南（CONTRIBUTING）

> 面向所有真人组员与使用不同电脑/AI 工具的协作者。拉取仓库后按本文即可独立完成环境搭建、领任务、开发、隔离测试、提交与交接。
> AI 协作规则见 [AGENTS.md](AGENTS.md)；当前项目状态见 [docs/integration/PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md)。

---

## 1. 新组员首次上手（10 分钟清单）

1. **克隆仓库并确认当前状态**
   ```bash
   git clone https://github.com/yujianfengling/Langchain-RAG.git
   cd Langchain-RAG
   git status --short --branch
   git log -n 5 --oneline
   ```
2. **阅读三个关键入口**（无需翻找历史聊天记录）：
   - [docs/integration/PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md) — 现在在哪个阶段、有哪些风险
   - [docs/ROADMAP.md](docs/ROADMAP.md) — 长期方向与各阶段边界
   - [docs/tasks/README.md](docs/tasks/README.md) — 去哪里找你的任务与验收标准
3. **准备 Python 环境**（推荐 Python 3.11 或 3.12；统一使用 `venv` 目录以兼容 `install.ps1` / `install.sh` / `start_production.ps1`）
   ```bash
   python -m venv venv
   # Windows PowerShell: venv\Scripts\Activate.ps1
   # Linux/macOS:        source venv/bin/activate
   python -m pip install -r requirements.txt
   ```
   > 说明：`requirements.txt` 已包含 `pytest`、`pytest-xdist` 和 `ruff`，无需单独安装。
4. **配置本地环境变量与密钥**（切勿提交 `.env` 或 `config/local_secrets.json`）
   ```bash
   # Windows: copy config\env.example .env
   # Linux/macOS: cp config/env.example .env
   ```
   至少按需填写：
   - `DEEPSEEK_API_KEY`（或改用其他 OpenAI 兼容模型；本地单测全部使用 Mock，不依赖真实 Key）
   - `TEACHER_USERS=<你的教师测试用户名>`、`ADMIN_USERS=<你的管理员测试用户名>`（教师身份默认受控开通）
   - 完整部署项与可选语音/云端 Embedding 见 [docs/DEPLOY.md](docs/DEPLOY.md) 与 [docs/CREDENTIALS.md](docs/CREDENTIALS.md)。
5. **只读自检**
   ```bash
   python tests/check_first_run.py
   ```
6. **启动前后端**
   - 终端 1（后端 `:8000`）：`python run_server.py`
   - 终端 2（前端 `:3000`）：`cd frontend && npm ci && npm run dev`
   - 若仅开发前端或只跑测试，可按需启动，避免同时占用两个 `:8000` 进程。
   - 使用隔离数据启动演示后端时，显式设置 `EDU_DATA_DIR` 指向仓库外的临时目录（如 `../my_dev_data`）。
7. **运行一次隔离验证**（确认环境健康，且不会写入正式 `data/`）：
   ```bash
   python -m ruff check .
   python -m pytest tests/test_page_index.py -q
   ```

> **Windows PowerShell 提示**：若执行 `npm` 报执行策略限制，可改用 `npm.cmd`（如 `npm.cmd run lint`、`npm.cmd run build`）。
>
> **前端测试约定**：`frontend/package.json` 当前未配置 `npm test`（Vitest/Jest）；前端改动常规验证为 `cd frontend && npm run lint && npm run build`，逻辑与端到端脚本统一放在 `tests/test_*_client.cjs`、`tests/e2e_*.js` 及 `scripts/e2e/*.cjs`（通过 `node` 运行，E2E 需指向隔离后端）。

---

## 2. 分支模型与 Git 协作规范

| 分支 | 用途 | 规则 |
|---|---|---|
| `master` | 稳定主线（含正式验收标签） | **禁止**未经授权直接推送、覆盖或强推（`--force`） |
| `feature/<任务编号>-<简述>` | 新功能开发 | 从最新 `master` 切出 |
| `fix/<任务编号>-<简述>` | 缺陷修复 | 从最新 `master` 切出 |
| `chore/<任务编号>-<简述>` | 工程治理、文档、配置、测试夹具 | 从最新 `master` 切出 |

### 标准开发流程

```bash
# 1. 同步主线（确认工作区干净或已妥善保存本地改动）
git checkout master
git pull --ff-only origin master

# 2. 创建独立任务分支
git checkout -b feature/T-001-example

# 3. 开发并同步更新你的任务记录（docs/tasks/T-001-example.md）
#    不要修改他人的任务记录，也不要并发修改 docs/integration/PROJECT_HANDOFF.md

# 4. 本地验证
python -m ruff check .
python -m pytest tests/test_<改动模块>.py
git diff --check
# 若改了前端：cd frontend && npm run lint && npm run build
# 若改了文档：python scripts/check_docs.py

# 5. 提交前检查（排除密钥、.env、*.db、临时日志、个人配置）
git status --short
git diff --cached --check

# 6. 提交并推送你自己的任务分支（推荐发起 Pull Request）
git commit -m "feat(模块): 简述改动内容"
git push -u origin feature/T-001-example
```

提交说明建议采用简洁前缀：`feat:`、`fix:`、`refactor:`、`test:`、`docs:`、`chore:`，正文写清**改了什么、为什么、怎么验证**。

---

## 3. 任务归属、写入责任与公共模块协调

1. **写入责任唯一化**：每个任务在 `docs/tasks/` 中明确负责人和涉及的文件范围；两名组员不得在未协商的情况下同时重构同一文件。
2. **避免争抢全局交接文件**：
   - 组员在自己的**任务文档**（`docs/tasks/<任务编号>-<简述>.md`）或 PR 描述中更新进度和交接；
   - **`docs/integration/PROJECT_HANDOFF.md` 仅由集成负责人统一维护**（在合并阶段成果或签收时更新）。
3. **公共模块变更先沟通**：以下模块被全站多处复用，改动前须在任务记录中说明影响范围并同步通知相关组员与总指挥：
   - 数据库 schema 与迁移（`services/learning_data.py`、`services/teaching_data.py`、`services/plan_adjustment.py`）
   - 权限与范围（`api/deps.py`、`services/teaching_access.py`、`services/assignment_scope.py`、`services/quiz_service.py`）
   - 统一学情与掌握度（`services/class_analytics.py`、`services/mastery_service.py`、`services/graph_bridge.py`）
   - 测试隔离与全局配置（`tests/conftest.py`、`config/settings.py`、`config/models.py`）
   - 前端路由与全局 API（`frontend/src/App.tsx`、`frontend/src/api/*`）

---

## 4. 远端更新、未提交成果与冲突处理

- **开始新任务或准备提 PR 前**：先 `git fetch origin`，检查 `origin/master` 是否已前进。
- **本地有未提交改动且需要切分支/同步**：先 `git status` 确认内容，提交到自己的任务分支或使用 `git stash push -u -m "wip: 原因"` 暂存，**严禁**使用 `git reset --hard` 或 `git clean -fd` 丢弃未核查的改动。
- **分支落后 `origin/master`**：优先在**自己的任务分支**执行 `git rebase origin/master` 或 `git merge origin/master` 解决冲突，重跑受影响测试后再推送（如已推送且 rebase 过，先与团队确认再决定是否 `--force-with-lease`，首选 `merge` 避免重写共享历史）。
- **遇到无法安全判断的业务冲突**：停止合并，保留冲突上下文，在任务记录中列清冲突文件与双方意图，交由总指挥或人类负责人拍板。

---

## 5. 集成负责人接收、审查与合并清单

收到组员分支或 PR 后，集成负责人按以下顺序处理（无需向组员索要原始 AI 聊天记录）：

1. 拉取分支并查看相对 `master` 的提交与差异：
   ```bash
   git fetch origin
   git log --oneline master..origin/<分支>
   git diff --stat master...origin/<分支>
   ```
2. 阅读组员的任务文档或 PR 描述，核对：
   - 改动范围是否越界、是否混入密钥 / `.env` / `*.db` / 个人绝对路径 / 无关文件；
   - 是否遵循 [AGENTS.md](AGENTS.md) 与 [技术约定](docs/development/TECHNICAL_CONVENTIONS.md)（测试隔离、权限 fail-closed、无削弱断言）；
   - 验证结果是否诚实区分实跑、历史复用和未验证边界。
3. 在隔离数据目录复跑受影响的检查与测试；阶段汇合时统一跑一次全仓 `python -m pytest tests -n 4`。
4. 审查通过后合入 `master`（建议 `--no-ff` 或 GitHub PR 合并，保留清晰记录），同步更新 `docs/integration/PROJECT_HANDOFF.md`。

---

## 6. 任务中途交接与无聊天记录恢复

若组员因请假、换电脑、换 AI 工具需要把未完成工作交给他人：

1. 将当前可保存改动提交到任务分支（可用 `wip:` 前缀）并推送至个人远端分支（如尚未推送且无法推送，须明确告知集成负责人本地提交所在机器）。
2. 更新对应 `docs/tasks/<任务编号>-<简述>.md`，写清：
   - 当前分支与最新 commit SHA；
   - 已完成 vs 未完成清单；
   - 已验证通过项与失败/未验证项（附复现命令）；
   - 已知坑、卡点及建议下一步动作。
3. 接手人只需拉取分支 + 阅读任务文档 + 照 [docs/agents/WORKFLOW_TEMPLATES.md](docs/agents/WORKFLOW_TEMPLATES.md) 模板启动，即可无缝续接。

---

## 7. 安全与合规红线

- 禁止提交真实学生信息、真实 API Key、`.env`、`config/local_secrets.json`、`data/*.db`（含 `-wal`/`-shm`）、本机缓存目录或临时测试报告。
- 禁止用 `python -m unittest discover` 运行测试，禁止将 `EDU_DATA_DIR` 指向正式 `data/`。
- 禁止擅自修改 GitHub 仓库权限、分支保护或团队成员共享密钥。
