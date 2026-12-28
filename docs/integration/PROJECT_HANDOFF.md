# 知学 AI 教育平台｜当前项目交接

> 更新日期：2026-12-28 · 第一阶段已正式签收（`bb7797e` / `phase1-profile-graph-20261226`）；第二、三阶段（经 `003-F` 最终独立复核，[第 23 号报告](23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md)）当前状态：**「用户已正式签收」**（接受 B 级有条件通过及已披露的非阻断技术边界）。本轮归档标签：`phase23-acceptance-20261228`。

## 版本与归档现场

- 分支：`master`（跟踪 `origin/master`），本提交归档第二、三阶段全部成果（`002-A`、`002-A.1`、`002-B`、`002-C`、`002-D` 及收尾测试夹具修正）。
- 关键新增与修复文件：含权威纯函数模块 `services/assignment_scope.py`、11 份 `tests/test_rework_002*.py`、3 份 E2E 脚本、第 16–23 号验收/返工报告，以及 `tests/test_page_index.py` 合法 PPTX 样本修正（保留生产 OOXML 校验，补伪造/不完整 PPTX 拒绝用例）。
- 正式 `data/teaching.db` 与仓库外历史证据目录（`git_text_accept_003/`、`git_text_accept_003r/`、`git_text_accept_003f/`、`git_text_rework_002*/`）均未修改。

## 验证结果摘要

- **`003-F` 基准全仓回归**（归档前 `pytest tests -n 4`）：`1434 passed, 1 failed, 7 skipped, 14 subtests passed`（`247.98s`）；Ruff 全仓 `All checks passed!`、`git diff --check` 退出码 `0`、前端 `eslint --max-warnings 0` 退出码 `0`、`tsc && vite build` 成功（`23.99s`）。
- **收尾测试修正后定向复验**：`tests/test_page_index.py::test_pptx_is_converted_before_indexing` 已改用 `tests.import_samples.make_pptx` 合法样本并新增 `test_corrupt_or_fake_pptx_rejected_before_conversion`，Ruff 与关联回归通过（详见本轮归档验证记录）。
- **历史证据复用**：掌握度六场景 `1186/1186`、教学融合 `40/40`、真实 PPTX 翻页 `24/24`、KP 映射跨重启/重建 `15/15`、`F-03` 失败重试 `9/9`、教师路由/搜索/抽屉 `S01–S10` 与端到端 `B.1`（`14/14`）。

## 已披露的非阻断风险（保留跟踪）

- **`N-05` 存量旧库同日碰撞边界**：若旧库无来源列的历史人工 `teacher_deadline` 恰好等于历史已关闭作业 `due_date`，迁移会判为 `assignment_sync` 并在关闭后释放为 `None`。存量库升级前必须先备份 `learning.db: plan_constraints`，对同日记录人工核查确认；新建库不受影响。
- **`paper_builder.py` 默认兼容分支**：`viewer_user_id=None` 仅服务旧单测 `tests/test_paper_builder.py`，无生产 HTTP 入口，后续可收紧为默认 fail-closed。
- **其余非阻断观察**：`corrupt_bad.pptx` 跳过时 `course_materials.status` 回填、`F-04`、`F-05`、`N-07`、`office_converter.py` 跨进程文件锁、旧 `.ppt` 头校验、`tests/conftest.py` 事件循环。

## 后续路线

1. **第 3.5 阶段（紧接执行）**：工程治理、多 AI 适配与团队协作体系建设（独立分支 `chore/phase35-engineering-governance`）。
2. **第四阶段**：全站使用流程与稳定性打磨（待第 3.5 阶段复核签收后启动）。
3. **第五阶段**：教学干预效果追踪体系。
4. **第六阶段**：个性化 AI 学习教练。
5. **第七阶段**：真实教学试点、效果评估与大学生创新项目成果准备。
