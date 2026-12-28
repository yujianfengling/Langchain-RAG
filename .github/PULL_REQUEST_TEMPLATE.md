## 基本信息

- 任务编号 / 关联记录：`docs/tasks/〈T-XXX-简述.md 或 小修改无需独立文件〉`
- 所属阶段：〈如：第 4 阶段〉
- 分支 / 基线：`feature/ | fix/ | chore/`（基于 `master @ <base-short-sha>`）

## 改动摘要（改了什么 & 为什么）

- 〈简述改动〉

## 是否涉及公共模块

- [ ] 否
- [ ] 是（数据库 schema / 权限与范围 / 统一学情 / `conftest.py` / 全局配置 / 前端路由）：〈说明影响〉

## 验证结果（诚实区分实跑 / 历史复用 / 未验证）

- `python -m ruff check .`：〈通过 / 不涉及〉
- `python -m pytest tests/...`：〈结果〉
- `cd frontend && npm run lint && npm run build`：〈结果 / 不涉及〉
- `python scripts/check_docs.py`：〈结果 / 不涉及〉
- 未验证边界：〈如有请列明〉

## 暂存、安全与协作自检

- [ ] 仅暂存本任务相关文件（`git add <相关文件>`），并在**暂存后、提交前**执行 `git diff --cached --stat` 与 `git diff --cached --check` 通过
- [ ] 已推送至个人任务分支并用 `git ls-remote origin` 核验远端提交 SHA 与本 PR 一致
- [ ] 不含真实 API Key、`.env`、`config/local_secrets.json`、`data/*.db` 或真实学生数据
- [ ] 当前有效文档/模板不含个人电脑绝对路径或本地 `file://` 链接
- [ ] 未并发修改 `docs/integration/PROJECT_HANDOFF.md`（由集成负责人统一更新）
- [ ] 未为让测试变绿而削弱断言或跳过测试

## 遗留问题与后续接手建议

- 〈没有则写“无”〉
