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

> 说明：如在其他电脑上需要重新核验，**无需索取上述仓外原始目录**，直接按第 3 节在本地隔离环境中复跑对应测试/脚本即可。

---

## 3. 任何电脑均可直接复现的验证命令

```bash
# 1. 静态检查与文档检查
python -m ruff check .
python scripts/check_docs.py

# 2. 第二、三阶段核心专项回归（自动使用隔离测试目录，不污染 data/）
python -m pytest \
  tests/test_rework_002d_scope_deadline_paper.py \
  tests/test_rework_002c_tasks_and_analytics.py \
  tests/test_rework_002c_privacy_and_deadlines.py \
  tests/test_rework_002b_page_index_and_static.py \
  tests/test_page_index.py \
  tests/test_pptx_loader.py

# 3. 归档/发版前全仓测试（单次执行，xdist 自动按 worker 隔离）
python -m pytest tests -n 4

# 4. 前端静态检查与生产构建
cd frontend && npm run lint && npm run build

# 5. 浏览器 E2E 脚本（需提前以隔离 EDU_DATA_DIR 启动后端，详见脚本顶部注释）
#    scripts/e2e/e2e-rework-002a-targeted.cjs
#    scripts/e2e/e2e-rework-002b-full.cjs
#    scripts/e2e/e2e-rework-002c-teacher-ui.cjs
```
