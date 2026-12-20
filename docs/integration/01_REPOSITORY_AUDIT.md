# 01 仓库审计报告（Repository Audit）

> 审计日期：2026-12-20  
> 基线工作树：`D:\项目\RAG\Langchain-RAG`（`master`，未污染）  
> 融合工作树：`D:\项目\RAG\Langchain-RAG-integration`（`feature/teacher-student-integration`）

## 1. 分支与版本核实

| 分支 / 引用 | 实际 Commit | 核实结论 |
|---|---|---|
| `master` / `origin/master` | `64733a7` | 与任务书一致（含治理轮 4 提交 + 融合交接文档） |
| `redesign/teacher-workflow` / `origin/redesign/teacher-workflow` | `c023605` | 与任务书一致（8 个比赛提交） |
| `merge-base` | `3ad7ae7` | 与任务书一致 |
| `master` 独有改动文件 | 143 个 | 学生端 UI、角色隔离、治理修复 |
| `redesign` 独有改动文件 | 131 个 | `frontend/src/competition/*`、`competition_pipeline/*`、游客入口、比赛路由等 |

## 2. 11 个冲突热点核查（以代码为准）

| 文件 | 处理策略 |
|---|---|
| `services/auth_service.py` | 保留 `master` 正式账号 + 角色隔离 + WAL 顺序；舍弃 `redesign` 游客设备绑定（任意 device_id 授 teacher 角色存在越权风险） |
| `api/routes/auth.py` | 保留 `master` 师生角色隔离；舍弃 `/auth/guest` 路由 |
| `frontend/src/context/AuthContext.tsx` | 保留 `master` 认证代次与单点过期机制 |
| `frontend/src/api/auth.ts` | 保留 `master`，不引入游客 API |
| `frontend/src/components/UserAuth/index.tsx` | 保留 `master` 登录表单（兼容 `input[autocomplete=username]` 定位） |
| `frontend/src/components/LoginRequired/index.tsx` | 保留 `master`，舍弃游客按钮 |
| `frontend/src/components/AccountMenu/index.tsx` | 保留 `master` |
| `frontend/src/components/AppChrome/index.tsx` | 保留 `master` 导航壳 |
| `frontend/src/App.tsx` | 保留 `master` 懒加载路由与 `StudentOnly`/`TeacherOnly` 角色守卫 |
| `frontend/src/pages/TeacherPage.tsx` | **融合主阵地**：保留 `master` 工作台基座，新增「⑤ 讲评方案与补测」并补齐 URL 参数上下文持久化 |
| `frontend/src/index.css` | 保留 `master` 学生端样式零变动；新增教师融合组件样式全部以 `.tf-` 前缀作用域隔离至 `teacherFusion.css` |

## 3. 未执行/舍弃的不合理项（明确说明）

1. **重新 clone 仓库**：本机已存在完整仓库及双远端引用，改为在独立 `git worktree` 中基于 `master` 新建 `feature/teacher-student-integration` 分支。
2. **整体 `git merge redesign/teacher-workflow`**：该分支含约 21,000 行基于赛题 `bundle JSON` + `localStorage` + 游客登录的平行体系；任务书同时明确「禁止保留两套平行实现、不挂载官方赛题数据入口、舍弃游客入口」。因此采用**选择性提取核心算法与交互设计、对接 `master` 真实 SQLite/API**的融合方式。
3. **自动合并并推送 `master`**：融合改动涉及数据层与多个核心路由/面板，按工程规范保持所有提交在 `feature/teacher-student-integration` 本地验证完毕，待项目负责人审阅后决定合入与推送 `master`。
4. **安装 CUDA torch**：按要求仅安装 CPU 版 `torch==2.16.0+cpu`。
5. **下线 `/api/education/*` 与 `/api/learning/*`**：经六向核查，两路由仍被既有权限/集成测试覆盖（`test_trial_permission_guards.py`、`test_chat_conversation_integration.py`），本轮予以保留；仅下线 0 引用的空操作端点 `POST /api/models/switch`。
