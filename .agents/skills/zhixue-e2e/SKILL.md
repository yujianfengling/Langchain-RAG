---
name: zhixue-e2e
description: 规划并执行知学 AI 教育平台的隔离真实浏览器 E2E 验证或页面走查。适用于需要检查真实 UI 交互、跳转、请求载荷、后端落库、PPTX/PDF 原页预览或前端构建产物的场景。
---

# zhixue-e2e · 隔离浏览器验收与页面走查

遵循 [AGENTS.md](../../../AGENTS.md) 与 [验收证据索引](../../../docs/acceptance/EVIDENCE_INDEX.md) §3.2。

## 何时使用

- 修改了前端路由、表单、弹窗、抽屉、重练跳转、原页对照或简报导出/打印。
- 需要用真实浏览器核对“界面操作 → 网络请求 → 服务端落库/隔离”。
- 执行阶段性页面走查，记录困惑点、失败路径与复现步骤。

## 启动前 6 项环境预检

逐项核实；任何必需依赖缺失时，**明确标为「未验证（缺依赖 X）」**，严禁伪造通过：

1. **前端产物**：`frontend/dist` 是否最新（改过前端先执行 `cd frontend && npm run build`）。
2. **Node 与 Playwright**：`node -v`（一般 ≥18；掌握度六场景脚本需 **≥22.16** 因使用 `node:sqlite`）且 `frontend/node_modules/playwright` 存在。
3. **浏览器通道**：检查系统 Microsoft Edge 或 Playwright Chromium：
   - `scripts/e2e/e2e-rework-002a-targeted.cjs` 与 `e2e-rework-002b-full.cjs` **固定 `channel: 'msedge'`**；
   - `scripts/e2e/e2e-rework-002c-teacher-ui.cjs` 与 `e2e-mastery-review-consistency.cjs` 支持 `E2E_BROWSER_CHANNEL`（默认 `msedge`，设为 `chromium` 可用自带 Chromium）。
4. **隔离数据目录与端口**：确认目标端口未被占用，启动后端时显式设置仓库外 `EDU_DATA_DIR`（禁止指向正式 `data/`），并清空或禁用真实付费模型 Key（除非本轮明确要求测真实模型）。
5. **测试账号与角色**：
   - `002-C` 教师 UI 脚本只需后端 `TEACHER_USERS` 包含 `E2E_TEACHER_USER`（默认 `e2e_teacher_002c`，脚本自动注册登录）；
   - `002-A` 需提供 `E2E_TEACHER_USER` + `E2E_TEACHER_TOKEN`；
   - `002-B` 需提供 `E2E_TEACHER_TOKEN`。
6. **可选文档转换依赖**：需要验证 `.pptx`/`.ppt` 转 PDF 原页预览时，检查本机 LibreOffice（`soffice`）。`002-C` 未设 `E2E_PPTX_PATH` 时自动调用 `scripts/e2e/make_rgb_pptx.py` 在系统临时目录生成 3 页红/绿/蓝样本。

## 执行与落盘约定

- 截图、日志、临时 SQLite 库**一律写入仓库外临时目录**（如系统 temp 或仓库同级独立目录），禁止提交进 Git。
- 走查时同时监听 `pageerror`、非预期 `4xx/5xx` 和违规外部模型请求（如 `/api/tutor/stream`、`/api/quiz/variant`）。
- 重点核验“**请求是否带正确学科/题号、是否提前泄露答案、是否改写正式成绩、切换学科/账号是否残留旧状态**”。
- 结束前**停止自己启动的临时后端进程**，核实端口已释放。

## 现有可复用脚本入口

| 脚本 | 用途 | 关键环境变量 |
|---|---|---|
| `scripts/e2e/e2e-rework-002a-targeted.cjs` | 定向补弱发布、双生隔离、禁自动调 LLM | `E2E_BASE_URL`、`E2E_TEACHER_USER`、`E2E_TEACHER_TOKEN`、`E2E_SHOT_DIR` |
| `scripts/e2e/e2e-rework-002b-full.cjs` | 私有课件隔离、翻页、巩固、KP 映射持久化 | `E2E_BASE_URL`、`E2E_TEACHER_TOKEN`、`E2E_SHOT_DIR`、`E2E_PYTHON` |
| `scripts/e2e/e2e-rework-002c-teacher-ui.cjs` | 教师端路由/搜索/抽屉 + PPTX 建索引与红绿蓝预览 | `E2E_BASE_URL`、`E2E_TEACHER_USER`、`E2E_SHOT_DIR`、`E2E_PPTX_PATH`、`E2E_BROWSER_CHANNEL` |
| `scripts/e2e/e2e-mastery-review-consistency.cjs` | 掌握度与复习一致性六场景（需 Node ≥22.16） | `E2E_BASE_URL`、`E2E_BROWSER_CHANNEL`、`E2E_EXPECTED_SEED` |

## 汇报模板

记录：测试环境（端口/隔离目录/浏览器/是否有真实模型）、已执行步骤、操作与预期差异、关键截图仓外路径、Console/网络异常，以及因缺依赖而未验证的项。
