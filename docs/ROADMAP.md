# 项目长期路线图（ROADMAP）

> 本文维护**总体方向、阶段边界、依赖与验收方向**。
> 当前实时进度与风险请看 [integration/PROJECT_HANDOFF.md](integration/PROJECT_HANDOFF.md)；具体任务进展见 [tasks/README.md](tasks/README.md)。
> **约束**：标记为「候选 / 待决策」的内容与历史非阻断观察**不会自动升级**为必做需求，需经人类负责人确认后纳入对应阶段。
> 最后更新：2026-12-28。

---

## 阶段总览

| 阶段 | 名称 | 状态 | 关键标签 / 分支 |
|---|---|---|---|
| 第一阶段 | 个人学情档案与知识图谱融合 | **已正式签收** | `phase1-profile-graph-20261226`（`bb7797e`） |
| 第二阶段 | 错因诊断、阶梯引导、同考点巩固 | **已正式签收** | `phase23-acceptance-20261228`（`f31b694`） |
| 第三阶段 | 课件原页、分层补弱、教师讲评闭环 | **已正式签收** | `phase23-acceptance-20261228`（`f31b694`） |
| **第 3.5 阶段** | **工程治理、多 AI 适配与团队协作体系建设** | **用户已正式签收** | `phase35-governance-20261228` |
| 第四阶段 | 全站使用流程与稳定性打磨 | 准备完成，`P4-01` 待组员领取 | `feature/p4-learning-loop` |
| 第五阶段 | 教学干预效果追踪体系 | 规划中 | — |
| 第六阶段 | 个性化 AI 学习教练 | 规划中 | — |
| 第七阶段 | 真实教学试点、效果评估与大学生创新项目成果准备 | 规划中 | — |

---

## 已正式签收阶段

### 第一阶段：个人学情档案与知识图谱融合（已正式签收）
- 交付：学情档案与知识图谱共用学情判定、优先目标进练习与证据回看、教师从学生行定位图谱与原答卷、现场补测与正式成绩分离、掌握度重练语义修复。
- 证据：[integration/13_PHASE1_ACCEPTANCE.md](integration/13_PHASE1_ACCEPTANCE.md) · 标签 `phase1-profile-graph-20261226`。

### 第二阶段：错因诊断、阶梯引导、同考点巩固（已正式签收）
- 交付：错因诊所与就地补标、五状态与 `excluded_count` 全视图口径一致、阶梯提示与看解析后不覆盖独立证据、同考点巩固闭环。
- 证据：[integration/14_PHASE2_CLINIC_SCAFFOLD.md](integration/14_PHASE2_CLINIC_SCAFFOLD.md) · [integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md](integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md)。

### 第三阶段：课件原页、分层补弱、教师讲评闭环（已正式签收）
- 交付：PPT/PPTX/PDF 逐页原页索引与失败重试（含 OOXML 完整性校验）、`services/assignment_scope.py` 定向作业权限统一 fail-closed、教师任务逻辑归档消除跨库竞态、讲评方案发布为定向补弱作业、组卷与答案导出权限隔离。
- 验收与已披露边界（B 级有条件通过，不影响试点）：[integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md](integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md) · [acceptance/EVIDENCE_INDEX.md](acceptance/EVIDENCE_INDEX.md)。

---

## 已签收阶段（第 3.5 阶段）

### 第 3.5 阶段：工程治理、多 AI 适配与团队协作体系建设（用户已正式签收）
- **目标**：让项目脱离对个人聊天记录、个人绝对路径、特定 AI 软件或模型的依赖，支撑多名真人组员与多 AI 工具长期协作。
- **交付物**：
  - 更新后的 `README.md`、`CHANGELOG.md`、`docs/README.md`、`docs/ROADMAP.md`
  - 精简通用的 `AGENTS.md` + `docs/development/TECHNICAL_CONVENTIONS.md` + `docs/agents/MULTI_AI_ADAPTERS.md` + 轻量工具入口（`CLAUDE.md`、`.cursor/rules/project.mdc`）
  - 组员协作规范 `CONTRIBUTING.md`、任务模板 `docs/tasks/`、PR 模板 `.github/PULL_REQUEST_TEMPLATE.md`、可复制指令模板 `docs/agents/WORKFLOW_TEMPLATES.md`
  - 自动化文档检查脚本 `scripts/check_docs.py` + `tests/test_check_docs.py` + 可移植样本生成器 `scripts/e2e/make_rgb_pptx.py` + 便携证据索引 `docs/acceptance/EVIDENCE_INDEX.md`
  - 本地隔离多克隆交接演练通过（见 `docs/acceptance/EVIDENCE_INDEX.md` §4）
- **签收状态**：终审 `A-`，**用户已正式签收**（标签 `phase35-governance-20261228`）。

---

## 后续规划（未启动）

### 第四阶段：全站使用流程与稳定性打磨（第四阶段规划准备，尚未正式启动）
- **依赖**：第 3.5 阶段完成并签收；团队分支与 PR 流程生效。
- **首批任务计划** · [负责人侧准备](tasks/P4-PREP.md) 完成并发布共享基线后，组员独立负责 [P4-01](tasks/P4-01-learning-loop.md)。以下三项按优先级排列，一次交付。
  - 打通「任务与复习」↔「待清错题 / 学习成果」跳转闭环。
  - 教师讲评与题库列表接入「课件原页同屏对照」。
  - 学生学情档案一键导出诊断简报（纯前端零模型调用）。
- **候选工程治理与历史非阻断观察（按需排期，不自动升级为必做）**：
  - `N-05` 存量旧库迁移保守策略开关（`always-manual`）评估（试点若含历史库需先备份核查）。
  - `paper_builder.py` 的 `viewer_user_id=None` 兼容分支收紧为默认 fail-closed 并更新旧单测。
  - 损坏 PPTX 跳过时 `course_materials.status` 与顶部横幅的状态回填一致性。
  - `F-04`（`list_my_courses` 非目标生作业计数过滤）、`F-05`（`office_converter.cleanup` 临时 PDF 清理）。
  - `N-07`（`teaching_data` 导入期 `_init_db()` 去副作用、`test_isolation_guard.py` `?immutable=1`）。
  - `office_converter.py` 跨进程文件锁、旧版二进制 `.ppt` 头校验、`tests/conftest.py` 事件循环整理、前端大 chunk 优化。
  - 历史遗留项评估：`CREDENTIALS.md` 历史密钥轮换（**对外部署前置阻塞**）、`TEST_DATA_INVENTORY.md` 正式库历史残留清理（需单独授权）。
- **验收方向**：真实浏览器关键流程无断点、静态检查与全仓测试全绿、稳定性与部署体验复核。

### 第五阶段：教学干预效果追踪体系（规划中，具体设计待定）
- **目标**：关联教师讲评方案/补弱作业/现场补测与学生后续掌握变化，形成可核验的干预追踪链。
- **候选方向**：干预前后对比口径、未完成/无证据样本诚实标注、干预记录导出。
- **依赖**：第四阶段稳定运行；严禁虚构因果提升率。

### 第六阶段：个性化 AI 学习教练（规划中，具体设计待定）
- **目标**：在已有受约束 Agent、学习记忆与计划调整能力上，提升主动引导与个性化节奏规划能力。
- **候选方向**：基于真实作答证据与掌握状态的自适应练习建议、计划风险提醒、可解释决策依据。
- **依赖**：第五阶段追踪口径就绪；保持预算控制与学生可控（可更正/删除记忆）。

### 第七阶段：真实教学试点、效果评估与大学生创新项目成果准备（规划中）
- **目标**：在真实班级/课程开展小班试用，收集真实数据并形成可追溯的效果评估与大创汇报/验收材料。
- **前置阻塞**：历史 API 密钥轮换完成、第二台电脑独立部署验证完成、知情同意与数据脱敏方案确认。
- **依赖**：参考已有模板 [TRIAL_PACKAGE.md](TRIAL_PACKAGE.md)、[TRIAL_RUNBOOK.md](TRIAL_RUNBOOK.md)、[TRIAL_RESULTS_TEMPLATE.md](TRIAL_RESULTS_TEMPLATE.md)。**严格区分自动化测试、演示模拟与真实教学成效。**
