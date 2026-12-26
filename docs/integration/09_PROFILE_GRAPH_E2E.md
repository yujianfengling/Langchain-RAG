# 09 个人学情档案 × 知识图谱 阶段一：隔离 E2E 验收记录（真实浏览器）

> **返工后的路径变化（2026-12-26）**：P0-2 后默认每次创建专用根下的全新 run：`E:/WORKBUDDY/Game/git_text_e2e_rework_runs/run-<时间>-<hex>/`，其下 `data|shots|manifest|logs`，`LATEST.json` 指向最新 run；不再默认清空或复用旧的 `git_text_e2e_phase1_data/shots`（旧证据只读保留）。最新命令：`run_profile_graph_e2e.ps1 -SeedOnly` 只建新 run 并 seed，`-RunDir <abs>` 复用；`E2E_RUN_DIR`/`E2E_SEED_MANIFEST`/`E2E_SHOT_DIR` 必填并须同 run。以下 1–7 节保留第一次验收轮的旧路径与记录（当时 144 PASS），最终返工轮见 [11 返工报告](11_PROFILE_GRAPH_PHASE1_REWORK.md)。

> 验收日期：2026-12-26
> 验收方式：Playwright（复用 `frontend/node_modules/playwright`）+ 系统 Microsoft Edge（`channel: 'msedge'`）＋ 隔离 uvicorn + 隔离 SQLite/JSON 数据。
> **最终结果（冻结版 dist 11:06:10）：144 PASS / 0 FAIL / 144 total**（详见 `E2E 报告`）。
> 补充的异常/竞态/大图韧性验证（15 项）与当前版本性能观测见 `10_PROFILE_GRAPH_PHASE1.md`；其报告和截图同在本截图目录。
> 本文件记录可重复的 seed / 启动方式、种子故事、断言清单、截图、发现过的缺陷与复跑注意事项。

---

## 1. 产物与边界

| 文件 | 作用 |
|---|---|
| `scripts/e2e/e2e-profile-graph.cjs` | 新增隔离 E2E：Playwright + 系统 Edge；先做 API 契约断言，再跑真实浏览器 C1/C1b/C2/C3、B 隔离、D1/D2、权限、无图谱、390px。 |
| `scripts/e2e/seed_profile_graph_e2e.py` | 隔离种子生成器（真实业务表 + 真实图谱 JSON / 学习路线；不调用真实模型）。 |
| `scripts/e2e/run_profile_graph_e2e.ps1` | 一键运行器：清空隔离目录 → seed → 启动隔离 uvicorn → `/health` → **模型 Key 门禁** → 跑 E2E → 停后端 → 输出报告路径。 |
| `docs/integration/09_PROFILE_GRAPH_E2E.md` | 本文件。 |

**不改**应用源码、**不改**既有的 `scripts/e2e/e2e-integration.cjs`、**不写**项目正式 `data/`、**不碰** `git_text_release`、不动真实密钥或默认模型。

**隔离位置（均在仓库 `git_text/` 之外）**

- 数据目录：`E:\WORKBUDDY\Game\git_text_e2e_phase1_data`（`EDU_DATA_DIR`）
- 截图 / 报告：`E:\WORKBUDDY\Game\git_text_e2e_phase1_shots`
- 端口：`127.0.0.1:8013`
- 种子 manifest：`<数据目录>\e2e_seed_manifest.json`
- E2E 报告：`<截图目录>\e2e-report.json`；Console 记录：`<截图目录>\e2e-console.log`
- 后端日志：`<数据目录>\e2e_server.stdout.log` / `e2e_server.stderr.log`

---

## 2. 运行方式

### 2.1 一键运行（推荐，重置种子 + 隔离服务 + 真实浏览器）

```powershell
cd E:\WORKBUDDY\Game\git_text
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\e2e\run_profile_graph_e2e.ps1
```

> 本机执行策略默认禁止直接 `& .\scripts\e2e\run_profile_graph_e2e.ps1`（`PSSecurityException`），请用上面的
> `-ExecutionPolicy Bypass -File` 形式；也可用 PowerShell 7：`pwsh -NoProfile -File ...`。
> 脚本文件为 **UTF-8 with BOM**（Windows PowerShell 5.1 才能正确解析中文，编辑时请保留 BOM）。

常用开关：

| 开关 | 含义 |
|---|---|
| （无） | **清空并重置**隔离数据目录 → seed → 启动服务 → 跑完整 E2E |
| `-SkipSeed` | 复用现有隔离种子（**仅当种子仍是未被作答/补测修改的初始状态**） |
| `-SeedOnly` | 只重置种子后退出（注意：`-Seed` 会被 PowerShell 前缀匹配成 `-SeedOnly`，请写全名） |
| `-SkipBuildCheck` | 跳过“dist 是否新于 src”的前置检查（见 §7 并发构建坑） |
| `-BuildFrontend` | 跑批前先 `npm run build`（约 31s） |
| `-Port 8013` / `-DataDir ...` / `-ShotDir ...` | 覆盖端口 / 隔离目录（目录名/位置受安全守卫约束，不能落在仓库内） |

### 2.2 单独运行 E2E（已有隔离服务时）

```powershell
$env:E2E_BASE_URL='http://127.0.0.1:8013'
$env:E2E_SHOT_DIR='E:\WORKBUDDY\Game\git_text_e2e_phase1_shots'
$env:E2E_SEED_MANIFEST='E:\WORKBUDDY\Game\git_text_e2e_phase1_data\e2e_seed_manifest.json'
node .\scripts\e2e\e2e-profile-graph.cjs
```

单独 seed（隔离进程，`EDU_DATA_DIR` 指向隔离目录）：

```powershell
venv\Scripts\python.exe .\scripts\e2e\seed_profile_graph_e2e.py --data-dir E:\WORKBUDDY\Game\git_text_e2e_phase1_data
```

### 2.3 安全门禁（重要）

1. **seed/运行器把 `EDU_DATA_DIR` 固定到隔离目录**，seed 拒绝仓库内路径/正式 `data/`/`git_text_release`，并在必要时只清空隔离目录。
2. **绝不调用真实模型或外网**：子进程里 `WEB_SEARCH_ENABLED=false`，`DEEPSEEK_API_KEY` / `MIMO_API_KEY` / `DASHSCOPE_API_KEY` / `TAVILY_API_KEY` 设为 `e2e-disabled-xxx`。
   - ⚠️ **踩过的坑**：PowerShell / .NET 把环境变量设成 **空串** 会被删除，随后 `dotenv(override=False)` 会把项目 `.env` 的真实 key 加载回来（`/api/models/status` 显示 `has_api_key=true`）。必须用含 `xxx` 的无效占位符（`config.models._is_valid_api_key` 会拒绝）。
   - runner 在 `/health` 通过后 **再次校验 `/api/models/status`：任一模型 `has_api_key=true` 直接 abort**；E2E 里还有 `S04_no_real_model_keys` 复核（实测 4 个模型全 false）。
   - C3 的针对性练习只走已有题 `GET /api/quiz/questions` + `POST /api/tutor/practice/answer`，不触发出题/流式模型；E2E 通过请求日志断言无 `/tutor/stream|/quiz/variant|generate_quiz` 请求。

---

## 3. 种子故事（可重复；每次重置后 ID 会变，一切以 manifest 为准）

**最终验收轮 manifest 实测**：`subject=course_645d55f3b6`、`class=class_97b74078ed7b`、`assignment=asg_df82883ca43f`。

### 3.1 账号 / 课程 / 班级

| 角色 | 用户名 | 显示名 | 说明 |
|---|---|---|---|
| 授权教师 | `e2e_teacher` | 林老师 | `grant_role(teacher)`，课程 owner |
| 未授权教师 | `e2e_teacher_unauth` | 吴老师 | 有 teacher 角色，但不是本课程教师 → 403 |
| 学生甲 | `e2e_student_a` | 陈小甲 | 入班；主故事主角（整式化简优先薄弱 + 去括号负号错误） |
| 学生乙 | `e2e_student_b` | 周小乙 | 入班；不同历史（符号规则已巩固、解一元方程薄弱） |
| 未入班学生 | `e2e_student_unauth` | 赵同学 | 不在 A 班 → 403；运行 N 阶段时加入“无图谱对照班”验证 graph-empty |

测试口令由 seed 每次随机生成（也可用 `E2E_TEST_PASSWORD` 覆盖），只写入仓库外的隔离 manifest；不写入源码、截图或报告。课程《七年级整式运算 E2E 课程》→ 1 个班《七年级(1)班》→ 2 名入班学生。
运行中额外创建《无图谱对照课程 E2E》+ 班（仅用于无图谱状态 N01–N07，不写任何图谱 JSON）。

### 3.2 六知识点 / 图谱 / 学习路线（三套 ID 全不同）

| 知识点 | knowledge_point_id（示例轮） | graph_node_id | map_node_id |
|---|---|---|---|
| 符号规则 | `kp_...`（随机） | `gn_symbol_rules` | `map_symbol_rules` |
| 去括号 | `kp_...` | `gn_bracket` | `map_bracket` |
| 整式化简 | `kp_...` | `gn_simplify` | `map_simplify` |
| 合并同类项 | `kp_...` | `gn_combine` | `map_combine` |
| 解一元方程 | `kp_...` | `gn_equation` | `map_equation` |
| 移项 | `kp_...` | `gn_transpose` | `map_transpose` |

- 图谱 JSON 通过 `rag.vector_store._safe_dir_name(subject_id)` 写入隔离 `<数据目录>\knowledge_graph\<safe>.json`（6 nodes / 5 edges，纯结构字段，无掌握度/个人状态）。
- **边方向（`推导` = source 先修基础 → target 后继概念）**：
  `符号规则 → 去括号 → 整式化简 → 解一元方程`；`合并同类项 → 整式化简`；`移项 → 解一元方程`。
- 学习路线（`learning_map.db: learning_maps`）：6 个 `level=point` 节点，prerequisites 与图谱一致（去括号←符号规则；整式化简←去括号+合并同类项；解一元方程←整式化简+移项）。
- 映射默认 **exact（按唯一原始名称）**；验收断言 `knowledge_point_id / graph_node_id / map_node_id` 18 个 ID 互不重复、`match_status=exact`、`map_match_status=exact`。
- 公共图谱文件收尾校验：sha256 与 seed 时一致；仅 `subject_id,nodes,edges,stats`；节点仅 `id,label,type,content,weight,tags,source,created_at`；无 `learning_state` 等个人字段；无学生姓名/个人证据。

### 3.3 题目（10 题：9 题正式作业 + 1 题去括号针对性练习）

经 `question_bank_service.create_course_question` 真实创建（走校验/持久化）；正式作业 9 题（20 分）经 `assignment_service.create_assignment → publish` 发布并物化两名学生 `learning_tasks`：

- 符号规则：`sign_1`（简答，2 分，`-(-2x+3)`）、`sign_2`（单选，2 分）
- 去括号：`bracket_1`（简答，3 分，`3(x-2)-2(x-3)`；2 个评分点 + 3 条参考步骤 + 提示）、`bracket_practice`（单选，2 分，`-2(x-3)`，**不在正式作业里**，仅作针对性练习已有题）
- 整式化简：`simplify_1`（简答，3 分）、`simplify_2`（单选，2 分）
- 合并同类项：`combine_1`（单选，2 分）、`combine_2`（单选，2 分）
- 解一元方程：`equation_1`（单选，2 分）、`equation_2`（单选，2 分）

> 简答题的种子历史作答采用 `grade_status=teacher_regraded` + `teacher_is_correct/teacher_reason`（真实教师批阅口径），并用 `student_steps` / `scoring_detail_json` / `attempt_scoring_points` 记录步骤与评分点；**不调用 AI 判分**。历史作答直接写入 `quiz_attempts`（带真实 `source_task_id` 归属正式作业），再调用 `mastery_service.rebuild_point_from_attempts` 重算，目的是**固定跨日日期**（`created_at`）并保证状态可重复；C3 的作答则是真实 UI → `/api/tutor/practice/answer` → 后端判分落库。

### 3.4 甲 / 乙的学情故事（seed 后、C3/D2 动作前）

| 知识点 | 学生甲 陈小甲 | 学生乙 周小乙 |
|---|---|---|
| 符号规则 | 未评估（0 证据） | 已巩固（2 对、跨日 6d/2d，long_term=true） |
| 去括号 | 优先巩固（1 错；`x-12`，负号未变号；3 步；教师评语） | 巩固中（1 对，5d 前） |
| 整式化简 | **优先巩固（2 错；priority_target）** | 巩固中（1 对，4d 前） |
| 合并同类项 | 已巩固（2 对、跨日 5d/2d；long_term=true、spaced=true） | 未评估 |
| 解一元方程 | 待复习（2 对、跨日 16d/12d；FSRS 低保持率 ret=0.6232） | 优先巩固（1 错，1d 前） |
| 移项 | 未评估 | 未评估 |

- 甲：`priority_target = 整式化简`（weak，2 条证据，graph_node=`gn_simplify`）；`next_action = 先补前置：去括号`（kind=`prereq`，target 去括号自己的 kp/graph/map ID，另带 `focus_graph_node_id=gn_simplify`）。
- 乙：`next_action = 巩固练习：解一元方程`（concept=`解一元方程`，graph=`gn_equation`）。
- 甲另有 `prerequisite_diagnosis`：整式化简 weak 先修=去括号；unassessed 先修=符号规则（路径 `符号规则 → 去括号 → 整式化简`）。
- 现场补测（seed，独立于 `quiz_attempts`）：甲-去括号（`mid_wrong`，含观察/建议）；乙-整式化简（`combine_wrong`）。学生端只收到脱敏字段（`id/course_title/knowledge_point_name/judge_kind/supports/follow_up/created_at/is_formal_score=false`，无 `teacher_id`）。
- FSRS 遗忘卡：甲 `解一元方程`（stability=1.5、last_review=-10d、due=-3d → ret≈0.6232 < 0.78）；其余无卡。
- 种子规模：5 账号、1 课程、1 班、6 知识点、6 图谱节点、5 边、6 路线节点、10 题、9 正式作业题、12 条历史作答（甲 7、乙 5）、2 条现场补测、1 张 FSRS 卡。

---

## 4. 验收编号与最终结果

**最终轮（2026-12-26 11:06:23–11:06:59 本地，dist 11:06:10）**：`144 PASS / 0 FAIL`，`0 pageerror`，`0 unexpected console error`（仅 2 条无图谱状态的预期噪声：404 + 知识库不存在）。报告见截图目录 `e2e-report.json`。

| 组 | 检查数 | 内容 | 结果 |
|---|---|---|---|
| S / A / B / K / E / T（API 契约） | 6+12+6+3+15+6 = 48 | 种子/隔离/无模型 Key；A/B 反馈状态、映射、证据计数、priority_target、next_action；图谱 overlay；学生证据（含无答案泄漏/无 teacher_id）；教师 graph/profile/attempts/analytics 基线 | 全 PASS |
| C1 `/me` 首屏 | 7 | priority_target=整式化简（优先巩固；2 条错题证据；最近 2 条 real attempts；a-5b / x+2）；CTA=先补前置：去括号；无反馈错误态 | 全 PASS |
| C1b 主 CTA 跳转 | 3 | action=prereq、kp=去括号、node=map_bracket、graphNode=gn_bracket、kpId；已有去括号题（非模型出题） | 全 PASS |
| C2 图谱 × 证据 | 9 | open-graph 聚焦 gn_simplify；状态 优先巩固/2 条；路径 `符号规则 → 去括号 → 整式化简`；点先修去括号→gn_bracket（1 条 x-12 负号错题）；再点符号规则→未评估/空证据；DOM 下拉切回 | 全 PASS |
| C3 针对性练习 → 真作答 → 返回 | 16 | 证据主操作 `巩固练习：去括号` → action=adaptive_quiz（URL log）→ action 一次性移除；已有题；选 B `-2x + 6` 提交走 `/tutor/practice/answer` 答对；`attempts_total 1→2`，`evidence_count 1→2`，`mastery 0.3333→0.5`，仍 weak、`long_term_confirmed=false`；返回 /me 保留 gn_bracket+kp；刷新仍在；正式 score_summary/ranking 不变（甲 attempts 7→8 仅练习） | 全 PASS |
| B 隔离（UI） | 3 | 乙首屏=解一元方程；无甲的证据文本；乙去括号图为 巩固中/1 对、无 x-12 | 全 PASS |
| D1 教师档案 → 图谱 → 原答卷/步骤 | 9 | 档案索引（class-ranking）；打开甲档案（profile-student-header）；`profile-kp-locate-<kp>` → graph focused=gn_bracket、selectedKp=kp；证据/practice count=1；看原答卷按 kpId 过滤；`attempt-row` 含 x-12/负号/2 个评分点；步骤 diff「首个分歧在第 2 步」、参考 3 步/学生 3 步；关抽屉后上下文保持 | 全 PASS |
| D2 现场补测 & 分离 | 16 | 从当前去括号证据 `evidence-pretest` 打开 modal（target=去括号+kpId）；填 intermediate/final/note → 保存；`practice-summary-count 1→2`、`profile-practice-count data-count 1→2`；focus/kp 保持；graph API `practice_summary_by_kp.count=2` / `practice_counts_by_kp_id=2` / 旧按名=2 / scope.total=2；`practice_records 1→2`；attempts/evidence 未被补测改动；正式 score_summary/ranking/答题数保存前后及与 preflight 快照完全一致；刷新后 count=2、新 note 仍在且节点选中；学生重进 `evidence-practice-feedback` 2 条（含新 note），无 teacher_id；乙不串数据 | 全 PASS |
| P 权限 | 13 | 未授权教师（非本课程）analytics/profile/graph/evidence/补测 403；学生调教师接口 403；未入班学生 feedback/evidence 403；教师看非本班学生 403；未授权补测 POST 403 且未写入（A pretests 仍 2） | 全 PASS |
| N 无图谱状态 | 7 | 真创建无图谱课程+班并让未入班学生加入：feedback.has_knowledge_graph=false、graph.exists=false、points=0；UI `graph-empty` 可见、无崩溃、无 pageerror；原 A 班权限仍 403 | 全 PASS |
| M 390px 窄屏 | 5 | 390×844：priority card/primary action 在视口内；无横向溢出（scrollWidth=390）；主 CTA 到 targeted-practice 可达；练习也无横向溢出 | 全 PASS |
| G / E 收尾 | 5 | 公共图谱文件 sha256 不变 & 无个人字段；0 pageerror；0 unexpected console error（过滤已知无害：favicon/404 资源/知识库不存在） | 全 PASS |

**核心 PASS 证据（摘自报告）**

- `A11`：甲 `priority_target=整式化简`（weak、evidence=2、wrong=2、graph=`gn_simplify`）；`A08` next_action=`prereq 去括号`；`A12` 路径 `符号规则 → 去括号 → 整式化简`。
- `C3_06`：真实 UI 提交返回 `is_correct=true`，`attempt_id=att_4f61d992cc94`；`C3_09` `evidence_count=2, mastery_level=0.5, wrong_count=1`；`C3_10` `display_status=weak, long_term_confirmed=false`。
- `C3_15`：正式 `score_summary/ranking` 与 preflight 快照一致；甲 attempts 7→8（练习未归正式作业）。
- `D2_07`：补测前后 `score_summary/ranking/teacher attempts/student attempts` 完全一致（attempts=8，A pretests 2）。
- `D2_14`：学生重进 `evidence-practice-feedback` 展示 2 条观察（含「现场再测：先写 -2(x-3)=-2x+6 再合并…」），无 teacher_id。
- `G01`：公共图谱最终 sha256 `57a8156b8fdc8f26…` 与 seed 一致；`G02` 无个人字段。
- 模型 Key 门禁：4 个模型 `has_api_key=false`；请求日志无流式/生成请求。

---

## 5. 截图与报告

目录：`E:\WORKBUDDY\Game\git_text_e2e_phase1_shots`（24 张 + 报告 + console）：

| 截图 | 说明 |
|---|---|
| `C1-01-profile-first-screen.png` | 甲 /me 首屏：最值得学=整式化简 + 先补前置：去括号 CTA + 2 条错题依据 |
| `C1b-01-primary-cta-targeted-practice.png` | 主 CTA → /student?action=prereq… → 已有去括号题 |
| `C2-01-graph-simplify-selected.png` | 图谱聚焦 gn_simplify + 2 条证据 + 先修路径 |
| `C2-02-graph-bracket-evidence.png` | 点先修去括号：gn_bracket + 1 条负号错题 + 现场补测观察 |
| `C2-03-graph-symbol-unassessed.png` | 点先修符号规则：未评估/空证据 |
| `C2-04-graph-back-bracket.png` | DOM 节点下拉切回去括号 |
| `C3-01-targeted-practice.png` | 已有去括号题（单选）针对性练习 |
| `C3-02-practice-answered.png` | 选 -2x+6 → 答对本次（含解析） |
| `C3-03-profile-returned-updated.png` | 返回档案：仍选中 gn_bracket；evidence_count=2；长期巩固未确认 |
| `C3-04-profile-returned-reload.png` | 刷新后仍选中且证据为最新 |
| `B-01-student-b-profile.png` / `B-02-student-b-bracket-graph.png` | 乙首屏=解一元方程；乙去括号=巩固中、1 对（无甲数据） |
| `D1-01`…`D1-05` | 教师档案索引 → 甲档案 → 图谱定位 → 原答卷（kpId 过滤）→ 步骤 diff |
| `D2-00`…`D2-03` | 补测 modal → 保存后 count=2 且节点保持 → 刷新后仍 2 → 学生重进脱敏建议 |
| `N-01-no-graph-state.png` | 无图谱真实状态（graph-empty） |
| `M-01-mobile-390-profile.png` / `M-02-mobile-390-practice.png` | 390px 首屏与练习 |
| `e2e-report.json` / `e2e-console.log` | 144 条逐项 PASS/FAIL 明细、seed 摘要、console 记录；完整运行日志 |

---

## 6. 发现过的缺陷 / 修复（均由对应 owner 修复，E2E 复验通过）

1. **App.tsx `routeKey` 把 query 纳入页面 key（严重）**：`/me`、`/student` 任何 URL 查询变化都会卸载重挂 → C1b/C3 的 `action` 一次性消费后丢 targeted 状态（停在空白 loading/默认页）；图谱节点/页签变化重挂导致证据被清空重拉、ECharts 重建、截图抓到 loading（C2_02/B09 竞态）。
   - 修复：lead 将 `/me` 与 `/student` 的 `routeKey` 改成只用 `pathname`（其他路由不变）。
   - 复验：C1b_01–03、C2_01–09、C3_00–15 全 PASS。
2. **教师档案抽屉 body 不含学生名**：D1 等待 `student-profile-drawer` 内文本「陈小甲」超时（姓名在 antd Drawer header，不在 body）。
   - 修复：teacher-ui 在 body 顶部加 `data-testid="profile-student-header"`（学生名/课程/范围），并把 list 抽屉宽度调为 `min(1080px,96vw)`（原 920 下「在图谱中查看」列需横向滚动）。
   - 复验：D1_01–09 全 PASS。
3. **无图谱状态的 404 被当成加载错误**：学生端在无图谱学科显示加载失败而非空态。
   - 修复：student-ui 把 `graph-empty` 作为空状态（不再当错误），并补 `ForgettingAlert graph_node_id`。
   - 复验：N_01–07 PASS（仅保留 2 条已知无害 console 噪声；与既有 e2e 过滤口径一致）。
4. **`graph-selected-node` 先写 URL node-id、文本仍是「正在定位所选节点…」的竞态**：E2E 读文本时拿到占位。
   - 修复：student-ui 让 `data-node-id` 在图谱实际解析到节点后才写入；E2E 也改为先等节点文本再断言。
5. **种子/运行脚本一度把模型 Key 设为空串导致 dotenv 真实 Key 渗漏**：`/api/models/status` 显示 `has_api_key=true`。
   - 修复（e2e-runner）：改用无效占位符 `e2e-disabled-xxx`（含 `xxx` 被 `_is_valid_api_key` 拒绝），runner 加模型 Key 门禁 + E2E `S04` 复核。**不修改真实 .env / 默认模型 / 应用源码**。
6. **E2E 脚本断言与实际业务口径对齐（非应用缺陷）**：
   - `D1_07`：`stepDiff.buildDiff` 在首个分歧后把后续学生步标 `after` 且不渲染参考第 3 步 → 改为断言第 2 步同时出现 学生 `-2(x - 3) = -2x - 6` 与 参考 `-2(x - 3) = -2x + 6（括号前是负号，各项都变号）`、`首个分歧`、参考 3 步/学生 3 步；不再错误要求参考第 3 步文本。
   - `D2_05`：C3 已为去括号新增 1 条正确练习 attempt（evidence=2），补测不改变 attempts/evidence → 改为在 D2 phase 内单独取 `evNow` 比较（不依赖 C3 state，避免连带失败）。
   - `P13`：断言“未授权教师补测 403 不写入”需以待验收轮次的实际种子为基线（seed=2、D2 后=2；重跑前必须重置种子，否则计数会漂移）。
   - `priority_target` 主故事对齐：甲首屏「当前最值得学=整式化简（gn_simplify、2 条证据）」、主 CTA / 图谱打开焦点分别是 去括号 / 整式化简；path 展示 `符号规则 → 去括号 → 整式化简`。

---

## 7. 复跑注意 / 已知边界

- **种子不是幂等追加，是“重置后重建”**：默认运行会清空隔离数据目录。`-SkipSeed` 只在种子仍是初始态（无 C3 新作答、无 D2 新补测、无 N 无图谱课程）时可用；否则 `A` 证据计数、D2 count 1→2、P13 等会因旧状态漂移。**建议每次验收都默认（重置）整跑**。
- **不要在 `npm run build` 进行中跑 E2E**：Vite 产物是带 hash 的 chunk，重建会删旧文件 → 运行中的懒加载路由会 `Failed to fetch dynamically imported module: .../assets/index-*.js`（本轮曾因 10:41:08 并发重建导致 teacher 段 D1 卡住，重跑即恢复）。跑批前请冻结 build/src；runner 有 “src 新于 dist” 的新鲜度检查，但 mtime 新不代表一定包含改动（历史上 10:36:14 的产物就没包含 10:35:54 的 App 修复），**最终以 bundle 内容/行为验证为准**；确认后可用 `-SkipBuildCheck`。
- **纯类型改动**（如 `api/student.ts` 增加可选字段）也会让 mtime 新鲜度检查提示 dist 过期；确认无运行时影响后 `-SkipBuildCheck` 即可。
- **不调用真实模型**：C1b/C3 走已有题；没有配置/凭据真实模型。若只跑无种子、无已有题的场景，`/student` 的 fallback 自动 prompt 会尝试模型（本 E2E 不覆盖该分支，且门禁会阻止真实 Key）。
- **历史作答为真实表记录但按种子直写**：为保证跨日日期/状态确定性，seed 直接写 `quiz_attempts`（附真实 `source_task_id`、评分点、步骤、教师批阅字段）并 `rebuild_point_from_attempts`；**C3 才是 UI→API 的真实新作答**。这样也避开了简答题 AI 判分（禁止真实模型）。证据/状态/统计全部由真实业务读取路径计算。
- **未跑通项**：**无**（最终轮 144/144 PASS）。此前轮次失败均已定位为并发 rebuild 或对应 owner 已修复缺陷，不属于最终未跑通项。
- **E2E 无外网请求**：所有 fetch 仅 `127.0.0.1:8013` 与页面自身静态资源；模型请求断言为空。
- **清理**：runner 结束会停止自己启动的隔离 uvicorn；E2E 自己创建的无图谱对照课程/班保留在隔离数据目录，属可重复遗留。运行结束实测 `8013 PORT_FREE`，无后台任务遗留。

---

## 8. 关键实现要点（便于维护）

- **E2E 不做“遇错即停”**：`check(id, cond, detail)` 收集全部结果，`phase(name, fn)` 捕获阶段异常并记 `PHASE_*_ERROR` 后继续后续阶段；阶段失败时保存 `debug-<phase>.png`。最终写 `e2e-report.json` 并按 FAIL 数返回 exit code（0/1）。
- **真实数据驱动**：所有 UI 断言前先由 API 取“当前真实状态”（`student/feedback`、`student/kb-graph`、`student/knowledge-points/{kp}/evidence`、`teacher/.../graph|profile|evidence|attempts|analytics`），并把它与种子期望/UI 文本交叉验证；正式口径对比用保存前后 JSON 快照（`score_summary/ranking/attempts`）。
- **稳定定位**：优先 `data-testid` + `data-*`（`graph-selected-node[data-node-id]`、`profile-graph-node-select` 原生 select、`practice-item[data-question-id]`、`attempt-row[data-attempt-id]`、`profile-kp-locate-<kpId>` 等），**不点 ECharts canvas**、不硬编码坐标；等文本/状态而不是长 sleep。
- **URL 证据**：在页面初始化时 patch `history.pushState/replaceState` 记 `window.__urlLog`，用于证明一次性 `action=prereq/adaptive_quiz` 与 subject/kp/node/graphNode/kpId 的完整跳转（之后 `action` 会被 replace 移除，刷新不重复触发）。
- **权限**：13 项 403 断言（未授权教师/学生/非本班/拒绝的补测未落库）；**隐私**：学生反馈/证据无答案字段与 teacher_id；公共图谱文件 hash+结构双校验；无图谱真实状态（不是 mock）。
- **模型 Key 门禁**：见 §2.3；安全占位符必须含 `xxx`，不能为空串。
- **无图谱课程副作用**：N 阶段会新增 1 个无图谱学科（无 knowledge_graph JSON）并让未入班学生加入其班；不影响 A 班统计与权限，重跑重置即清理。
- **BOM/compat**：`run_profile_graph_e2e.ps1` 必须保持 UTF-8 with BOM（Windows PowerShell 5.1）；执行策略用 `powershell -ExecutionPolicy Bypass -File` 或 `pwsh -File`。
