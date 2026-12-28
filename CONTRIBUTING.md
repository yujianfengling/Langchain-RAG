# 团队协作与开发指南（CONTRIBUTING）

> 面向所有真人组员与使用不同电脑/AI 工具的协作者。拉取仓库后按本文即可独立完成环境搭建、领任务、开发、隔离测试、提交与交接。
> AI 协作规则见 [AGENTS.md](AGENTS.md)；当前项目状态见 [docs/integration/PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md)。

---

## 1. 新组员首次上手（区分“无密钥本地开发测试”与“完整功能运行”）

1. **克隆仓库并确认当前状态**
   ```bash
   git clone https://github.com/yujianfengling/Langchain-RAG.git
   cd Langchain-RAG
   git status --short --branch
   git log -n 5 --oneline
   ```
2. **阅读三个关键入口**（无需翻找历史聊天记录）：
   - [docs/integration/PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md) — 当前阶段、最新验收标签与全局风险
   - [docs/ROADMAP.md](docs/ROADMAP.md) — 长期方向与各阶段边界
   - [docs/tasks/README.md](docs/tasks/README.md) — 任务创建、领取与交接规则
3. **准备 Python 环境**（推荐 Python 3.11 或 3.12；统一使用 `venv` 目录以兼容 `install.ps1` / `install.sh` / `start_production.ps1`）
   ```bash
   python -m venv venv
   # Windows PowerShell: venv\Scripts\Activate.ps1
   # Linux/macOS:        source venv/bin/activate
   python -m pip install -r requirements.txt
   ```
   > 说明：`requirements.txt` 已包含 `pytest`、`pytest-xdist`、`ruff` 和 `python-pptx`，无需单独安装。
4. **按用途区分密钥配置**
   - **仅本地开发与运行 Mock 自动化测试**：**不需要真实 API 密钥**（单测使用 Mock 且 `conftest.py` 强制禁用外网）。
   - **完整功能运行（真实 AI 问答、出题、教案、视觉识图）**：复制模板为 `.env`（切勿提交 `.env` 或 `config/local_secrets.json`）：
     ```bash
     # Windows: copy config\env.example .env
     # Linux/macOS: cp config/env.example .env
     ```
     至少填写 `DEEPSEEK_API_KEY`（及调试教师端所需的 `TEACHER_USERS` / `ADMIN_USERS`）；可选 `DASHSCOPE_API_KEY`（视觉/云端 Embedding）、`TAVILY_API_KEY`（联网补题）。历史密钥风险与轮换见 [docs/CREDENTIALS.md](docs/CREDENTIALS.md)。
5. **只读 / 部署前自检（适用范围说明）**
   - `python tests/check_first_run.py` 面向**完整功能运行/部署**准备：会检查默认文本模型 API 密钥（**无密钥时返回退出码 1**），并向目标数据目录（`EDU_DATA_DIR` 或默认 `data/`）写入并立即删除一个 `.write_probe` 文件以探测可写性（不会建表或写业务数据，建库测试在系统临时目录完成）。
   - **无密钥本地开发验证**无需运行 `check_first_run.py`，直接执行第 7 步的基础检查即可。
6. **安装前端依赖（Node.js 18+）与启动服务**
   ```bash
   cd frontend
   npm ci
   npm run dev     # 开发端口 :3000，代理 /api 至 :8000
   ```
   另开终端启动后端（端口 `:8000`）：
   ```bash
   # 开发/人工调试建议先指定仓库外隔离数据目录
   # Windows PowerShell: $env:EDU_DATA_DIR="..\my_dev_data"
   # Linux/macOS:        export EDU_DATA_DIR="../my_dev_data"
   python run_server.py
   ```
   完整单机部署、离线 BGE 与可选语音说明见 [docs/DEPLOY.md](docs/DEPLOY.md)。
7. **运行一次隔离验证**（确认环境健康且不会写入正式 `data/`）：
   ```bash
   python -m ruff check .
   python -m pytest tests/test_page_index.py -q
   python scripts/check_docs.py
   ```

> **Windows PowerShell 提示**：若执行 `npm` 报执行策略限制，可改用 `npm.cmd`（如 `npm.cmd run lint`、`npm.cmd run build`）。
>
> **前端测试约定**：`frontend/package.json` 当前未配置 `npm test`（Vitest/Jest）；前端改动常规验证为 `cd frontend && npm run lint && npm run build`，逻辑与端到端脚本统一放在 `tests/test_*_client.cjs`、`tests/e2e_*.js` 及 `scripts/e2e/*.cjs`（通过 `node` 运行，E2E 需指向隔离后端及对应依赖，见 [docs/acceptance/EVIDENCE_INDEX.md](docs/acceptance/EVIDENCE_INDEX.md)）。

---

## 2. 分支模型与标准 Git 提交流程

| 分支 | 用途 | 规则 |
|---|---|---|
| `master` | 稳定主线（含正式验收标签） | **禁止**未经授权直接推送、覆盖或强推（`--force`） |
| `feature/<任务编号>-<简述>` | 新功能开发 | 从最新 `master` 切出 |
| `fix/<任务编号>-<简述>` | 缺陷修复 | 从最新 `master` 切出 |
| `chore/<任务编号>-<简述>` | 工程治理、文档、配置、测试夹具 | 从最新 `master` 切出 |

### 标准开发、暂存、提交、推送与核验顺序

```bash
# 1. 同步主线（确认工作区干净或已妥善保存本地改动）
git checkout master
git pull --ff-only origin master

# 2. 创建独立任务分支
git checkout -b feature/T-001-example

# 3. 开发并更新你的任务记录（docs/tasks/T-001-example.md）
#    任务记录只写起始基线 SHA，不要求写入“包含本次提交自身”的提交哈希。

# 4. 本地验证
python -m ruff check .
python -m pytest tests/test_<改动模块>.py
git status --short
# 若改了前端：cd frontend && npm run lint && npm run build
# 若改了文档：python scripts/check_docs.py

# 5. 只暂存本任务相关文件（避免盲目 git add -A 夹带无关或敏感文件）
git add <任务相关代码文件> <相关测试文件> docs/tasks/T-001-example.md

# 6. 暂存后、提交前核对暂存内容与空白/冲突标记
git diff --cached --stat
git diff --cached --name-only
git diff --cached --check

# 7. 提交并推送到自己的远端任务分支
git commit -m "feat(模块): 简述改动内容"
git push -u origin feature/T-001-example

# 8. 核验远端分支已更新到本次提交
git rev-parse HEAD
git ls-remote origin refs/heads/feature/T-001-example
```

提交说明建议采用简洁前缀：`feat:`、`fix:`、`refactor:`、`test:`、`docs:`、`chore:`，正文写清**改了什么、为什么、怎么验证**。

---

## 3. 任务生命周期、写入责任与公共模块协调

1. **完整生命周期（避免组员找不到未共享的任务文件）**：
   - **创建与分配**：集成负责人或总指挥优先将初始任务文件 `docs/tasks/<任务编号>-<简述>.md` 提交并推送到 `master`（或随派发分支明确告知任务文件所在分支与路径）。
   - **组员领取**：组员从包含该任务文件的最新 `master`（或指定基线分支）创建独立任务分支，在自己的任务文件中登记负责人、基线 SHA 和分支名。
   - **并行更新**：每名组员只修改自己的任务文件和约定代码范围，**禁止**并发修改 `docs/integration/PROJECT_HANDOFF.md` 或他人任务文件；`docs/tasks/README.md` 索引行由集成负责人在合并时统一更新。
   - **归档收口**：合并入 `master` 后由集成负责人将该任务状态标为 `已完成` 并在 `PROJECT_HANDOFF.md` 中汇总。
2. **公共模块变更先沟通**：以下模块被全站多处复用，改动前须在任务记录中说明影响范围并通知相关组员与总指挥：
   - 数据库 schema 与迁移（`services/learning_data.py`、`services/teaching_data.py`、`services/plan_adjustment.py`）
   - 权限与范围（`api/deps.py`、`services/teaching_access.py`、`services/assignment_scope.py`、`services/quiz_service.py`）
   - 统一学情与掌握度（`services/class_analytics.py`、`services/mastery_service.py`、`services/graph_bridge.py`）
   - 测试隔离与全局配置（`tests/conftest.py`、`config/settings.py`、`config/models.py`）
   - 前端路由与全局 API（`frontend/src/App.tsx`、`frontend/src/api/*`）

---

## 4. 远端更新、未提交成果与冲突处理

- **开始新任务或准备提 PR 前**：先 `git fetch origin`，检查 `origin/master` 是否已前进。
- **本地有未提交改动且需要切分支/同步**：先 `git status` 确认内容，提交到自己的任务分支或使用 `git stash push -u -m "wip: 原因"` 暂存，**严禁**使用 `git reset --hard` 或 `git clean -fd` 丢弃未核查的改动。
- **分支落后 `origin/master`**：优先在**自己的任务分支**执行 `git merge origin/master`（避免重写已共享历史），解决冲突并重跑受影响测试后再推送。
- **遇到无法安全判断的业务冲突**：停止合并，保留冲突上下文，在任务记录中列清冲突文件与双方意图，交由总指挥或人类负责人拍板。

---

## 5. 集成负责人接收、验证与合并清单

收到组员分支或 PR 后，集成负责人按以下顺序处理（**确保验证的是组员实际交付版本，而非误测自己当前的旧分支**）：

1. 获取最新远端引用并确认交付版本 SHA：
   ```bash
   git fetch origin
   git ls-remote origin refs/heads/<任务分支>
   git log --oneline master..origin/<任务分支>
   git diff --stat master...origin/<任务分支>
   ```
2. 切换到**待验任务分支或隔离工作树**（不要停留在 `master` 直接跑测试，也避免用 `checkout -B` 覆盖既有验证分支）：
   ```bash
   # 方式 A：使用独立工作树（推荐，不打断当前工作区；仅只读验证可用 --detach）
   git worktree add ../review-<任务编号> --detach origin/<任务分支>
   # 方式 B：创建新的本地跟踪分支（若分支名已存在，先确认用途或换用新名称）
   git switch -c verify/<任务编号>-<日期或序号> --track origin/<任务分支>
   ```
   确认 `git rev-parse HEAD` 与远端交付版本完全一致。
3. 阅读任务文档或 PR 描述，核对是否越界修改公共模块、是否混入密钥 / `.env` / `*.db` / 个人路径 / 削弱断言。
4. 在隔离数据目录复跑受影响的 `ruff`、`pytest`、`check_docs.py` 及必要的前端 lint/build；阶段汇合时统一跑一次全仓 `python -m pytest tests -n 4`。
5. 审查通过后合入 `master`（建议 `--no-ff` 或 PR 合并），将任务记录中的状态更新为 **`已完成`**，同步更新 `docs/tasks/README.md` 索引与 `docs/integration/PROJECT_HANDOFF.md`，并清理临时验证工作树。

---

## 6. 任务中途交接与无聊天记录恢复

若组员因请假、换电脑、换 AI 工具需要把未完成工作交给他人，**必须按以下顺序让代码与任务记录都进入远端分支**：

1. 先更新 `docs/tasks/<任务编号>-<简述>.md`（**只填写起始基线 SHA，不要试图填写尚未产生的本次交接提交哈希**）：
   - 任务状态（如 `进行中（待接手）`）；
   - 已完成 vs 未完成清单；
   - 已验证通过项与失败/未验证项（附复现命令）；
   - 已知坑、卡点及建议下一步动作。
2. 暂存任务相关代码与任务记录并检查：
   ```bash
   git status --short
   git add <改动文件> docs/tasks/<任务编号>-<简述>.md
   git diff --cached --stat
   git diff --cached --check
   ```
3. 提交（未完成可使用 `wip:` 前缀）并推送到任务分支：
   ```bash
   git commit -m "wip(T-XXX): 中途交接〈简述已完成与待办〉"
   git push -u origin <任务分支>
   ```
4. 核验远端引用（`git ls-remote origin refs/heads/<任务分支>`），将**分支名与本次最终交接提交 SHA**（`git rev-parse --short HEAD` 输出）通过 PR 评论或协作消息告知接手人。
5. **接手人**必须先切换到**本地跟踪分支**继续开发（避免停留在 detached HEAD）：
   ```bash
   git fetch origin
   # 本地尚无该任务分支时：
   git switch -c <任务分支> --track origin/<任务分支>
   # 本地已有该任务分支时：
   git switch <任务分支> && git pull --ff-only origin <任务分支>
   ```
   核对 `git rev-parse HEAD` 与交接 SHA 一致后，阅读 `docs/tasks/<任务编号>-<简述>.md`，**第一时间将任务记录中的负责人更新为自己、状态改回 `进行中` 并认领剩余待办**，随后按 [docs/agents/WORKFLOW_TEMPLATES.md](docs/agents/WORKFLOW_TEMPLATES.md) 继续开发。

---

## 7. 安全与合规红线

- 禁止提交真实学生信息、真实 API Key、`.env`、`config/local_secrets.json`、`data/*.db`（含 `-wal`/`-shm`）、本机缓存目录或临时测试报告。
- 禁止用 `python -m unittest discover` 运行测试，禁止将 `EDU_DATA_DIR` 指向正式 `data/`。
- 禁止擅自修改 GitHub 仓库权限、分支保护或团队成员共享密钥。
