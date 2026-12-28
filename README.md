# 知学 AI 教育平台（Langchain-RAG）

面向高校课程场景的**多模态 RAG 智能教学平台**，打通「资料导入与原页定位 → 知识图谱与个人学情 → 错因诊断与阶梯引导 → 教师备课、分层补弱与讲评闭环」。

- **第一阶段（个人学情档案与知识图谱融合）**：**用户已正式签收**（`phase1-profile-graph-20261226`）
- **第二、三阶段（错因诊断/巩固 + 课件原页/分层补弱/讲评闭环）**：**用户已正式签收**（`phase23-acceptance-20261228`）
- **第 3.5 阶段（工程治理、多 AI 适配与团队协作体系建设）**：**用户已正式签收**（`phase35-governance-20261228`）
- **下一阶段**：第四阶段准备（`P4-PREP`）已完成，首批任务 `P4-01`（`feature/p4-learning-loop`）**待组员领取**（见 [PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md)）

## 文档快速入口

| 我想…… | 先看这里 |
|---|---|
| 了解项目当前进度与下一步 | [docs/integration/PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md) |
| 查看长期阶段规划（Phase 1–7） | [docs/ROADMAP.md](docs/ROADMAP.md) |
| 新组员首次搭建环境、领任务、提 PR | [CONTRIBUTING.md](CONTRIBUTING.md) |
| 用 AI 编程工具协作（跨工具统一规范） | [AGENTS.md](AGENTS.md) · [docs/agents/MULTI_AI_ADAPTERS.md](docs/agents/MULTI_AI_ADAPTERS.md) |
| 查找部署、契约、评测、历史验收报告 | [docs/README.md](docs/README.md) |
| 查看版本变更记录 | [CHANGELOG.md](CHANGELOG.md) |

## 当前技术栈

- **后端**：Python 3.10+（推荐 3.11/3.12）· FastAPI · Uvicorn · SQLite（按领域分库）· Pydantic v2
- **前端**：React 18 · TypeScript · Vite 5 · Ant Design 5 · ECharts 6 · pdfjs-dist · KaTeX
- **检索与多模态**：FAISS（IndexFlatL2）+ `rank-bm25` + RRF 融合 · 本地 BGE（`BAAI/bge-small-zh-v1.5`，默认离线可用）或可选 DashScope Embedding · PyMuPDF / RapidOCR / LibreOffice（PPT/PPTX 原页索引）
- **模型与语音**：OpenAI 兼容接口统一调用（默认文本模型 `deepseek`，**代码内无任何内置 API 密钥**）；可选 DashScope 视觉与本地语音识别（ASR）

## 快速开始（摘要）

> 完整单机部署、离线模型、教师身份开通与语音说明请看 [docs/DEPLOY.md](docs/DEPLOY.md)。

1. **安装后端依赖**（统一使用 `venv` 目录，与 `install.ps1` / `start_production.ps1` 一致）：
   ```bash
   python -m venv venv
   # Windows: venv\Scripts\activate  |  Linux/macOS: source venv/bin/activate
   python -m pip install -r requirements.txt
   ```

2. **按用途选择验证或运行路径**：
   - **无密钥本地开发与基础验证**（无需 API Key，不污染正式 `data/`）：
     ```bash
     python -m ruff check .
     python -m pytest tests/test_page_index.py -q
     python scripts/check_docs.py
     ```
   - **完整功能运行 / 部署前自检**：
     ```bash
     cp config/env.example .env
     # 在 .env 中填入 DEEPSEEK_API_KEY 及初始 TEACHER_USERS / ADMIN_USERS
     python tests/check_first_run.py
     ```
     > 说明：`check_first_run.py` 会检查默认模型密钥（无密钥退出码 1），并在目标数据目录（`EDU_DATA_DIR` 或 `data/`）写入并立即删除 `.write_probe` 探测可写性（不建业务表）。历史提交曾包含旧密钥，对外部署前请按 [docs/CREDENTIALS.md](docs/CREDENTIALS.md) 完成轮换。

3. **启动后端**（端口 `8000`；开发调试建议设置仓库外隔离 `EDU_DATA_DIR`）：
   ```bash
   python run_server.py
   ```

4. **安装并启动前端**（需 Node.js 18+；开发端口 `3000`，代理 `/api` 至 `:8000`）：
   ```bash
   cd frontend
   npm ci
   npm run dev
   ```

## 仓库目录概览

```text
.
├── api/                 # FastAPI 路由、依赖与鉴权（routes/ schemas/）
├── config/              # 配置与环境变量示例（env.example、local_secrets.example.json）
├── rag/                 # 多模态文档加载、本地 OCR、向量/BM25 混合检索
├── services/            # 业务服务层（教学闭环、学情分析、定向范围、组卷、页面索引等）
├── speech_service/      # 可选本地语音识别服务（独立进程）
├── frontend/            # React + TypeScript + Vite 前端应用
├── tests/               # pytest 自动化测试、隔离守卫与评测门禁
├── scripts/             # E2E 验证与文档检查脚本（如 scripts/check_docs.py）
├── docs/                # 统一文档中心（入口见 docs/README.md）
├── AGENTS.md            # 通用 AI 协作入口
├── CONTRIBUTING.md      # 真人组员协作与交接指南
├── CLAUDE.md            # Claude Code 轻量适配入口（指向 AGENTS.md）
└── .cursor/rules/       # Cursor 轻量适配入口（指向 AGENTS.md）
```

## 许可证

MIT License（仓库根目录暂未附独立 `LICENSE` 文件，如需对外公开发布请由负责人补齐）。
