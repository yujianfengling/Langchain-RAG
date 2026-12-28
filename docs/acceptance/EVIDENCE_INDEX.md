# 阶段验收证据便携索引（EVIDENCE_INDEX）

> 目的：让不同电脑上的组员与集成负责人无需访问原开发者本机仓外目录，也能查清历史验收结论、测试覆盖与本地复现方式。
> 本文件不包含任何个人绝对路径、真实学生数据或密钥。
> 更新日期：2026-12-28。

---

## 1. 正式签收里程碑与仓库内报告

| 阶段 | Git 标签 / 提交 | 验收结论 | 仓库内权威报告 |
|---|---|---|---|
| 第一阶段：个人学情档案与知识图谱融合 | `phase1-profile-graph-20261226`（`bb7797e`） | 用户已正式签收 | [../integration/13_PHASE1_ACCEPTANCE.md](../integration/13_PHASE1_ACCEPTANCE.md) |
| 第二阶段：错因诊断、阶梯引导、同考点巩固 | `phase23-acceptance-20261228`（`f31b694`） | 用户已正式签收（B 级有条件通过） | [../integration/14_PHASE2_CLINIC_SCAFFOLD.md](../integration/14_PHASE2_CLINIC_SCAFFOLD.md) · [../integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md](../integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md) |
| 第三阶段：课件原页、分层补弱、教师讲评闭环 | `phase23-acceptance-20261228`（`f31b694`） | 用户已正式签收（B 级有条件通过） | [../integration/15_PHASE3_FULL_CLOSURE.md](../integration/15_PHASE3_FULL_CLOSURE.md) · [../integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md](../integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md) |

---

## 2. 仓外历史原始证据的脱敏摘要（不可跨机直连，仅作来源说明）

在第二、三阶段开发与独立复验期间，大型 JUnit XML、临时 SQLite 隔离库、E2E 截图与日志均落盘在仓库同级隔离目录（不纳入 Git 提交，避免仓库膨胀）。其脱敏结论如下：

| 批次 | 仓外目录名（相对仓库父目录） | 关键结果摘要 | 对应仓库报告 |
|---|---|---|---|
| `002-A` / `002-A.1` | `git_text_rework_002a/`、`git_text_rework_002a1/` | 权限隔离、定向发布、去重与恢复专项测试及靶向 E2E 通过 | `17_PHASE23_REWORK_A.md` |
| `002-B` | `git_text_rework_002b/` | 全仓 `1397 passed, 0 failed, 7 skipped`；边界 8/8；集成 52/52 | `18_PHASE23_REWORK_B.md` |
| `003` 独立复验 | `git_text_accept_003/` | 掌握度 6 场景 `1186/1186`、教学融合 `40/40`、真实 PPTX 3 页翻页 `24/24`、KP 映射跨重启/重建 `15/15`、完整流程 `B.1` `14/14`；检出 `N-01..N-07` 与 `F-01..F-05` | `19_PHASE23_FINAL_REVIEW.md` |
| `002-C` 定向返工 | `git_text_rework_002c/` | 修复 `N-01..N-06`、`F-01..F-03`；教师路由/搜索/抽屉 `S01–S10` PASS；全仓 `1420 passed, 1 timeout(串行 PASS), 7 skipped` | `20_PHASE23_REWORK_C.md` |
| `003-R` 定向复验 | `git_text_accept_003r/` | 复验通过 `N-01/02/03/06` 与 `F-01/02`；复现阻断 `N-04`（异常名单 fail-open）与 `N-05`（旧库人工截止） | `21_PHASE23_TARGETED_FINAL_REVIEW.md` |
| `002-D` 收尾修复 | `git_text_rework_002d/` | 提取 `services/assignment_scope.py`、`N-05` 来源迁移、组卷导出鉴权、`F-03` 失败重试与损坏 PPTX 拦截（`9/9` PASS）；关联回归 `106 passed` | `22_PHASE23_REWORK_D.md` |
| `003-F` 最终复核 | `git_text_accept_003f/` | `N-04` HTTP 校验无强转、组卷矩阵全过、核实 `N-05` 同日碰撞边界；全仓 `1434 passed, 1 failed(旧 fake-pptx 夹具), 7 skipped` | `23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md` |
| 归档收尾修正 | `git_text_accept_003f/` | 修正 `tests/test_page_index.py` 旧假夹具并新增伪造/不完整 PPTX 拒绝用例；Ruff 全过，关联回归 `20 passed` | `CHANGELOG.md` · `PROJECT_HANDOFF.md` |

---

## 3. 测试分类：可直接复现 vs 需要额外环境准备

### 3.1 任何装好 `requirements.txt` 的电脑可直接复现（无 API Key、无外网）

```bash
# 静态检查、文档检查与凭据卫生
python -m ruff check .
python scripts/check_docs.py
python -m pytest tests/test_check_docs.py tests/test_credentials_hygiene.py

# 第二、三阶段核心专项回归（conftest.py 自动隔离数据目录，禁止 unittest discover）
python -m pytest \
  tests/test_rework_002d_scope_deadline_paper.py \
  tests/test_rework_002c_tasks_and_analytics.py \
  tests/test_rework_002c_privacy_and_deadlines.py \
  tests/test_rework_002b_page_index_and_static.py \
  tests/test_page_index.py \
  tests/test_pptx_loader.py

# 归档/发版前全仓测试（单次执行，xdist 自动按 worker 隔离；缺失可选样本的用例会自动 SKIP）
python -m pytest tests -n 4
```

### 3.2 需要额外环境准备的验证（不承诺“拉下来裸机即跑”）

| 验证类别 | 额外依赖与前提 | 代表脚本与关键环境变量 |
|---|---|---|
| 前端静态检查与构建 | Node.js 18+ 且已在 `frontend/` 执行 `npm ci` | `cd frontend && npm run lint && npm run build` |
| 教师端路由/搜索/PPTX 页面索引 E2E | ① 已构建 `frontend/dist`；② 安装 Playwright（`frontend` devDependencies）与 Microsoft Edge（或设 `E2E_BROWSER_CHANNEL=chromium`）；③ **LibreOffice**（真 PPTX 转 PDF）；④ 隔离 `EDU_DATA_DIR` 启动后端，并设 `TEACHER_USERS` 包含测试教师账号 | `scripts/e2e/e2e-rework-002c-teacher-ui.cjs`（`E2E_BASE_URL`、`E2E_TEACHER_USER`、`E2E_SHOT_DIR`；未设 `E2E_PPTX_PATH` 时自动调用 `scripts/e2e/make_rgb_pptx.py` 在临时目录生成 3 页红/绿/蓝样本） |
| `002-A` / `002-B` 靶向 E2E | 同上（Playwright + Edge/Chromium + 隔离后端 + `TEACHER_USERS`） | `scripts/e2e/e2e-rework-002a-targeted.cjs`、`scripts/e2e/e2e-rework-002b-full.cjs`（均需 `E2E_BASE_URL`，具体账号参数见脚本顶部注释） |
| 掌握度一致性六场景 E2E | 同上，且需 **Node >= 22.16**（使用内置 `node:sqlite`）与 seeded run | `scripts/e2e/e2e-mastery-review-consistency.cjs`（`E2E_BASE_URL`、`E2E_BROWSER_CHANNEL`、`E2E_EXPECTED_SEED`） |
| 真实模型 / 联网 / 语音评测 | 真实 `DEEPSEEK_API_KEY`（或 `DASHSCOPE_API_KEY` / `TAVILY_API_KEY`）及可选本地语音服务 | `tests/eval/run_eval.py`（必须指向隔离 `EDU_DATA_DIR`，详见 [../TEACHING_EVAL.md](../TEACHING_EVAL.md)） |
| 真实 RAR / 7z / 随包 Embedding 测试 | 外部样本文件或本地模型目录 | 缺失时 pytest 自动显式 `SKIP`，不视为失败 |

---

## 4. 第 3.5 阶段隔离团队交接演练记录

- **演练方式**：在仓库外临时目录构建本地 bare Git 仓库（基于治理分支快照，**绝不推送真实 GitHub `origin`，绝不操作正式 `data/`**），模拟完整三克隆两段式交接：
  1. `member_a` 从本地 bare 远端克隆，创建任务分支，完成部分改动与任务记录（只记录起始基线 SHA），`git add` → `git diff --cached --check` → `commit` → `push` 至本地 bare 远端后模拟离开；
  2. `member_b` 使用**全新独立克隆**（零未提交状态、无聊天记录），`git fetch origin` 检出 `member_a` 的远端任务分支，确认代码、进度、验证记录与剩余待办，补完剩余工作并提交推送；
  3. `integrator` 拉取远端并**显式检出待验分支**（核对 `HEAD` 等于交付 SHA），运行 `scripts/check_docs.py` 验证通过后 `--no-ff` 合并、更新模拟 `PROJECT_HANDOFF.md` 并推送回本地 bare 远端；
  4. `member_c` 使用**第三个全新克隆**拉取最新主线，验证能同时看到最终任务成果与更新后的全局交接。
- **验证结论（2026-12-28 实测通过，快照基线 `811323c`）**：
  - `setup` 创建并分配任务 `T-101`（`a94e3a8`）；
  - `member_a` 建分支完成第 1 步并推送交接（`d943574`）；
  - `member_b` 全新克隆准确恢复（`HEAD == d943574`、`STEP1_BY_MEMBER_A` 与待办可见），完成第 2 步并推送（`3a82b89`）；
  - `integrator` 拉取并显式检出 `verify/T-101`（`HEAD == 3a82b89`），`scripts/check_docs.py` 自动发现新增任务文档（**29/29 通过**），`--no-ff` 合并并更新模拟全局交接后推送（`2ff88ae`）；
  - `member_c` 第三个全新克隆拉取 `2ff88ae`，确认两步成果与全局交接更新均可见，`check_docs.py` **29/29 通过**；真实 GitHub `origin` 零推送。
- **演练边界**：仅覆盖本地 Git 协议、文档与流程闭环；未在真实 GitHub PR UI、分支保护规则或第二台物理电脑上实测。
