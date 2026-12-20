# 06 基线与融合验证测试报告

> 测试日期：2026-12-20  
> 运行环境：Windows + Python 3.12.12（隔离环境 `D:\项目\RAG\venv-integration`，`torch==2.16.0+cpu`）+ Node v20.18.0 + 系统 Edge（Playwright `channel: 'msedge'`）  
> 数据隔离：pytest 自动按 xdist worker 隔离目录；E2E 每次运行新建临时 `EDU_DATA_DIR` 并在 `finally` 中清理；主仓库 `data/` 零写入。

## 1. 静态检查与构建结果

| 检查项 | 命令 | 结果 |
|---|---|---|
| 后端静态检查 | `python -m ruff check .` | **PASS**（`All checks passed!`，exit 0） |
| 前端 TypeScript + ESLint | `npm run lint`（`--max-warnings 0`） | **PASS**（0 错 0 警） |
| 前端生产构建 | `npm run build`（`tsc && vite build`） | **PASS**（exit 0，仅既有大 chunk 体积提示） |
| 前端纯算法单测（`expr.ts` / `stepDiff.ts`） | `tsc` 编译后 Node 断言 | **PASS**（等价写法、非线性退回 `manual`、中间步/抄录偏差、首个分歧步与 `after` 标记全过） |

## 2. 后端自动化测试

| 套件 | 计数（来源 `--junitxml`） | 结果 |
|---|---|---|
| 定向回归（`test_assignment_attribution` / `test_teacher_module` / `test_teacher_api` / `test_phase1_hardening` / `test_isolation_and_consistency`） | 123 项：123 通过 / 0 失败 / 0 错误 / 0 跳过（97.55s） | **PASS** |
| 新增融合回归（`tests/test_teacher_student_fusion.py`） | 5 项：5 通过 / 0 失败 / 0 错误 / 0 跳过（7.99s） | **PASS** |
| **全量 `pytest tests -n 4`** | **1230 项：1223 通过 / 0 失败 / 0 错误 / 7 环境跳过**（260.92s） | **PASS**（高于 1225 项基线，零失败） |

### 7 项环境跳过明细（与基线一致，非本轮回归）
1. `tests/test_archive_service.py:192` — 需要真实 RAR 样本 `rar_samples/seektest.rar`
2. `tests/test_archive_service.py:206` — 需要真实加密 RAR 样本 `rar_samples/rar5-hpsw.rar`
3. `tests/test_archive_service.py:217` — 需要真实 solid RAR 样本 `rar_samples/unicode.rar`
4. `tests/test_embedding_load_mode.py:89` — 当前环境无随项目分发的 `models/` 目录
5. `tests/test_chat_service.py:58` — `DEEPSEEK_API_KEY` 未设置
6. `tests/test_import_resilience.py:467` — 真实原包不存在
7. `tests/test_import_service.py:80` — 本机已有 Office 转换组件，无法验证不可用分支

## 3. Playwright + Edge 真实业务 E2E（`scripts/e2e/e2e-integration.cjs`）

**最终结果：25 PASS / 0 FAIL**（`E2E_EXIT=0`）

- A1–A3：注册教师（隔离库种子赋权）与两名学生、获取令牌 — **PASS**
- B1–B4：建课程、建两班、录入结构化题（满分 3 分/评分点/参考步骤/提示/教材出处）、验证学生侧公开视图答案隔离 — **PASS**
- C1–C6：学生入班、建/发布作业、学生见作业任务、带 `student_steps` 提交作答、教师按评分点部分改判 2/3 — **PASS**
- F1：学生越权调用班级学情与讲评方案接口均返回 403 — **PASS**
- D1–D4：教师登录（「我是教师」页签）→ 合并口径得分率与五状态卡片、并列同名次排名、两班对比条形图、URL 参数刷新恢复 — **PASS**
- D5–D5b：四分区个人学情档案抽屉 → 发起现场补测 → 保存至 `练习记录` 且与正式成绩 `2/5` 严格分离 — **PASS**
- D6：打开结构化题目「步骤 diff」抽屉，高亮「首个分歧」步（此前亦已实测无步骤单选题诚实降级为「结果级对照」） — **PASS**
- E1–E3：生成三段论讲评方案（显示 `教材：代数讲义.pdf 第 5 页`）→ 一键发布补弱作业 → 学生端 `/student/assignments` 可见该补弱作业 — **PASS**
- F2：除空课程图谱预期的 404（`知识库不存在`）外，零运行时控制台错误 — **PASS**

### 本轮 E2E 发现并立即修复的真实问题
1. **P1**：`AnalyticsPanel.tsx` 调用跨班对比 `compareClasses` 时误传了单班 `assignmentId`，导致后端拦截返回 403 并阻断两班对比渲染 → 已改为按课程时间范围对比（不传单班作业 ID），复测通过。
2. **P2**：`ReviewPlanPanel.tsx` 一键发布补弱作业默认标题误用 `active.budget`（3 题）而非实际优先题数 `p.priority_items.length`（2 题） → 已修正为实际题数。
3. **P2**：`StepDiffDrawer.tsx` 与 `LivePretestModal.tsx` 显式补齐 `zIndex`（1100 / 1150），确保始终叠放在下层 Modal/Drawer 之上。

## 4. 未运行项说明
- 需真实付费 `DEEPSEEK_API_KEY` 的在线大模型问答/出题链路未在无密钥环境下运行（已如实标注 `SKIPPED`）。
- 既有全量 `e2e-governance.cjs` 脚本不在本仓库内（位于上一轮治理者的本地目录 `D:\Document\langchain-rag-work\`，全新机器无此目录）；本轮自建 `scripts/e2e/e2e-integration.cjs` 覆盖融合主闭环与权限隔离，学生端原有核心页面与师生联动 API 已由 1230 项后端 pytest + E2E 冒烟覆盖。
