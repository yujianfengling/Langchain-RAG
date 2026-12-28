---
name: zhixue-test
description: 根据实际 Git 变更范围选择最小且充分的静态检查、隔离 pytest、前端构建与文档检查方案。适用于改完代码或文档准备自验、判断要不要跑全仓测试、确认 EDU_DATA_DIR 与 xdist 隔离方式时。
---

# zhixue-test · 分层验证与数据隔离

遵循 [AGENTS.md](../../../AGENTS.md) 与 [技术约定](../../../docs/development/TECHNICAL_CONVENTIONS.md) §0–§2、§9。

## 何时使用

- 刚改完文档、脚本、前端页面或后端服务，不确定要跑哪些测试。
- 准备决定是否需要运行昂贵的全仓 `pytest tests -n 4`。
- 排查并行/隔离导致的假失败或担心污染正式 `data/`。

## 变更 → 最小充分检查矩阵

先运行 `git status --short` 和 `git diff --name-only` 确认实际改动文件，按最高风险类别选组合：

| 变更类型 | 必跑检查（按由快到慢顺序） | 暂不重跑 |
|---|---|---|
| **纯文档 / 模板 / Skill / 导航** | `python scripts/check_docs.py --all`；改了 `scripts/check_docs.py` 则加 `python -m ruff check scripts/check_docs.py tests/test_check_docs.py` 和 `python -m pytest tests/test_check_docs.py` | 业务 pytest、前端 build、E2E |
| **学生作答 / 错题 / 掌握度 / 档案 / 复习** | `python -m ruff check .` → `python -m pytest tests/test_phase1_hardening.py tests/test_mastery_rebuild.py tests/test_rework_002b_mastery_evidence_clinic.py`（再加改动模块对应单测） | 与改动无关的导入/语音/PPTX 测试 |
| **教师权限 / 定向作业 / 讲评 / 组卷 / 题库** | `python -m ruff check .` → `python -m pytest tests/test_rework_002d_scope_deadline_paper.py tests/test_rework_002c_tasks_and_analytics.py tests/test_rework_002c_privacy_and_deadlines.py tests/test_teacher_module.py tests/test_teacher_grading.py tests/test_teacher_student_fusion.py` | 除非改到共享解析/索引，否则不跑全仓 |
| **页面索引 / PPTX / 资料导入 / RAG** | `python -m ruff check .` → `python -m pytest tests/test_page_index.py tests/test_rework_002b_page_index_and_static.py tests/test_pptx_loader.py`（如改导入再加 `tests/test_import_autobatch.py tests/test_import_fencing.py`） | 全仓并发压测 |
| **前端页面 / 组件 / 路由 / API 封装** | `cd frontend && npm run lint && npm run build`（PowerShell 遇策略限制用 `npm.cmd`）；若改交互或跳转，配合 `zhixue-e2e` 跑真实浏览器 | 与前端无关的后端长测试 |
| **发版 / 阶段归档 / 跨多模块集成** | 由主代理或集成负责人**统一后台执行一次** `python -m pytest tests -n 4`（先确认 worker 隔离，禁用 `-n auto`） | 禁止多代理同时各跑一次全量 |

## 必须遵守的隔离红线

1. **只用 `python -m pytest`，严禁 `python -m unittest discover`**（后者不加载 `tests/conftest.py`，会写脏正式 `data/`）。
2. 默认不设 `EDU_DATA_DIR` 时，`tests/conftest.py` 自动隔离到仓库同级 `git_text_test_data/` 并为 xdist worker 分 `worker-gw*` 子目录。
3. 显式指定 `EDU_DATA_DIR` 时：不得指向正式 `data/`；单目录必须串行运行，避免并发建列冲突。
4. 自动化测试禁用外网（`conftest.py` 强制 `WEB_SEARCH_ENABLED=false`），不得擅自消耗真实模型额度。
5. 并行出现零星超时/争抢失败时，先单独串行复跑该失败用例，再区分并发抖动、旧夹具过期与真实回归。

## 输出格式（汇报时必填）

1. **实际变更分类与命中风险**（引用具体改动文件）。
2. **本轮实跑命令与结果**（通过/失败/耗时/JUnit 路径）。
3. **显式 SKIP 与环境耦合项**（为何跳过，不伪装成 PASS）。
4. **未覆盖范围与风险说明**（例如：未跑全仓、未做浏览器 E2E、未验真实模型）。
