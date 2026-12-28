# CLAUDE.md — Claude Code 适配入口

> 本文件仅作轻量引导，**全部协作规则、安全底线、角色边界与验证流程均以 [AGENTS.md](AGENTS.md) 为唯一权威来源**，请勿在此维护重复或冲突规则。

接手前请先阅读：

1. [AGENTS.md](AGENTS.md)
2. [docs/integration/PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md)
3. [docs/development/TECHNICAL_CONVENTIONS.md](docs/development/TECHNICAL_CONVENTIONS.md)（改动代码或跑测试前）

常用仓库级 Skills（不支持自动发现时直接按路径读取）：
- `.agents/skills/zhixue-test/SKILL.md` · `zhixue-e2e` · `zhixue-review` · `zhixue-handoff`

常用命令（必须使用 `pytest`，禁止 `unittest discover`）：

- 静态检查：`python -m ruff check .`
- 相关测试：`python -m pytest tests/test_<模块>.py`
- 文档检查：`python scripts/check_docs.py`
- 前端检查：`cd frontend && npm run lint && npm run build`

*注：本适配入口已按通用契约配置，具体模型、并发与子代理调度以当前环境实际支持为准。*
