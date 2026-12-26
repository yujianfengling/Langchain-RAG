# 11 第一阶段返工修复报告（独立验收 P0/P1/P2 反例）

> 日期：2026-12-26　基线：`master @ 8d81947` + 第一阶段未提交工作区　状态：保留全部未提交成果，**未 commit / 未 push / 暂不进入第二阶段**。
> 对账对象：`E:/WORKBUDDY/Game/git_text_e2e_review_1798254881080/验收报告.md` 与同目录 `DSH返工提示词.md`。
> 旧一轮证据保留：`git_text_e2e_phase1_shots/data`、`git_text_e2e_review_1798254881080` 未改动（旧 shots 最新 mtime 11:07、reviewer 65 文件最新 11:25）。本轮新证据全部在 `E:/WORKBUDDY/Game/git_text_e2e_rework_runs/`（每次新建 `run-<时间>-<hex>/`，含 `data|shots|manifest|logs` 与 `LATEST.json`）及 `E:/WORKBUDDY/Game/git_text_e2e_rework_20261226/`（报告/全量 JUnit/bench 日志）。未触碰正式 `data/` 与 `git_text_release`，未调用真实模型或外网。

## 1. 返工总览

| 编号 | 结论 | 修复摘要 | 验证数字 |
|---|---|---|---|
| **P0-1** 教师切学生对象错位 | **已修，反例全过** | keyed 快照（class/student/assignment/days）+ 身份校验 + loading/error/mismatch 隐藏旧详情与禁用操作 + identity/target 同源弹窗 + 提交前后校验 + 父级关闭旧 attempts | 独立反例脚本 **56/56 PASS**；新 run 121635-b1356c；错位写请求 0；A 记录不变 |
| **P0-2** 种子脚本误删风险 | **已修，守卫 20 项过** | 专用根 + 根/run 双 marker + 每次全新 run；显式 `--reset-owned` 才可清理自有目录；拒父级/仓库/正式库/release/reviewer/旧 phase1/已有非空/空/相对/链接；manifest 限 run 内；runner/CJS 同 run 强制 | `tests/test_e2e_seed_guard.py` **20 passed**；违规 CLI exit 2 且未删除；旧证据 mtime 未变 |
| **P1-1** after_reveal 冲掉错证据 | **已修** | `is_countable_mastery_attempt` → 先筛资格再每题最新；统一 mastery / learning_evidence；after_reveal 不更新最近有效证据/复习时间；after_reveal 无复习/记忆副作用 | 反例 0.5 / 独立错 1 / 有效 2 / 历史 3；新增 8+6 用例；独立 probes 54/54 |
| **P1-2** 三类 ID 错绑 | **已修** | contained 仅弱候选（不绑 graph/map、保留 candidates）；严格下游；档案 URL node/kp 矛盾纠正提示；练习 kpId 权威、旧名仅唯一精确、错链忽略、invalid_kp 不按名回退 | 新映射 6 用例；练习选择 23 用例；student 47/47；verifier 独立 URL/ID 组全过 |
| **P1-3** 已做完只剩历史回放 | **已修** | 可答题在 LIMIT 前优先、history 单列只读；全部做完显示 exhausted；可显式重练（review/after_reveal，无假独立首次）或显式 AI 变式 | 21 题（20 做+第 21）→ 返回第 21 题；review attempt_no=2/kind=review；47/47 |
| **P1-4** 失败自动 stream / 假“已记录” | **已修** | loading/error/empty/exhausted/ready 分流；查询失败不 stream、可重试；返回条 idle→graded/pending 仅成功确认后；双击 1 POST；pending 不显示答错 | 503→0 stream；空库点击 AI 才 1 次；未答不称已记录；双击 1 POST；verifier P14 15/15 |
| **P1-5** 未评估点越多越慢 | **已修** | 按请求批量 latest/映射/别名/先修；单点证据焦点快照只算目标+必要先修，不全课重算；不裁未评估点 | 6→60→150：三接口连接/SELECT **完全常数**；evidence payload 一致；新增 3 用例；38/38 独立 bench |
| **P2** 体验细节 | **已修** | 去重复“需优先巩固”；清技术字段；历史卡孤立 0 根因修复；390 标题不截；新增“查看证据”定位（实测证据 top=132px） | student 47/47 含 R04–R11；verifier P2 组；旧 144 含 M01–M05 |

**最终回归**：全量 pytest `1318 testcases：1311 passed + 7 skipped，0 failed / 0 errors`（JUnit `tests=1332` 含 14 subtests，236.9s，exit 0）；Ruff / ESLint / tsc / Vite build 全 0；最终 dist `12:07:05`；最终后端冻结 `12:08:32`（测试文件 `12:10:41`）、前端源码 `12:05:59`。**旧 144 + 韧性 15 + 旧 40 保留全过；新增 teacher-identity 56、student-rework 47、verifier 独立检查均通过**（详见第 10 节）。

## 2. P0-1 教师切换学生：对象绑定与操作一致性

**根因（reviewer 定位）**：`StudentProfileDrawer` 在乙请求延迟/403 时保留甲的 `profile`，`dname` 从旧对象取，操作却用新 `studentId`；`LivePretestModal` 标题与 POST student_id 来源不同。旧仅在成功响应上做 seq，空窗期无法覆盖。答卷/改判抽屉同样可能持有旧学生行。

**修复**：
- `StudentProfileDrawer.tsx`：`identityKey = JSON[classId,studentId,assignmentId,days]`（约 L116）；`validateProfileSnapshot`（L165）校验响应 student.id、class.id、assignment_id、range；状态为 keyed snapshot，**当前 key 没有匹配快照就不渲染旧详情**；key/open 变化立即清旧 profile、旧选中节点/KP、焦点、补测/答卷子弹窗并重新加载（L307–L390）；loading/error/mismatch 三态（L1119–L1150）中禁用补测/答卷/刷新外操作；`validateReadyIdentity` / `handlePretestSaved` 以 identityKey 校验；列表行定位/答卷统一用已校验快照（L447）。
- `LivePretestModal.tsx`：`identity` 与 `target` 同源（`target.identityKey===identity.key`）；提交前二次校验 `validateIdentity`（L119–L130）；标题用 `identity.studentName`；POST 用 `submittedIdentity.studentId/classId`；响应 student_id/class_id 再校验；identity 不匹配/切换时直接 `return null`（DOM 消失，L213）。全局补测同样带当前快照。
- `StudentAttemptsDrawer.tsx`：`attemptsKey = studentId|days`（L114），keyed data/state，旧请求按 key+seq 丢弃；改判提交前验证 key 与目标仍在当前 attempts（L207–L251），响应 attempt_id 校验；行/容器/改判弹窗带 `data-student-id`；loading/error 无旧行。
- `AnalyticsPanel.tsx`/`StudentsPanel.tsx`：profileFor 的 student/class/days/assignment 变化即 `setAttemptsFor(null)`，切学生同时关旧答卷/改判。
- P2 同文件：统计口径改成中文，清理 `knowledge_points / learning_state / quiz_attempts` 字段名与“讲评重算”等不准文案。

**反例修复前后（reviewer → 本轮）**：
- 修复前 reviewer `wronguser.txt`：B 加载/403 后页面仍显示“学生：陈小甲”、50% 成绩、甲 KP 行；弹窗“现场补测 · 陈小甲”；POST body `student_id=周小乙`。未落库（拦截）。
- 修复后（`run-20261226-121635-b1356c`，56/56）：B 延迟/403/断网期间无“陈小甲/合并得分率/旧 KP 行”，无 `student-profile-drawer`，显示 `profile-loading`/`profile-error`；`profile-open-pretest`、`profile-open-attempts` 等 disabled，强制 DOM click → 0 modal / 0 write；A→B→A 迟到仍 B；A 补测弹窗/答卷+改判弹窗打开时切 B → 弹窗从 DOM 消失；B 响应四类字段（student/class/assignment/range）被篡改 → `profile-identity-mismatch`、无旧详情、0 write；unroute+refresh 均恢复 B。
- 正常 B 写：弹窗 data-student-id/name/class/assignment/KP 与标题“现场补测 · 周小乙”一致；POST body `{student_id: B, assignment_id, knowledge_point_id, knowledge_point_name: 解一元方程, judge_kind: manual, follow_up: ...}`；GET `live-pretests?student_id=B` 记录 B 1→2 且 student/class/assignment/kp 全对；A 的 records/practice_records/KP JSON 与基线完全相同。B 改判只针对 B 的 attempt，POST body `{is_correct:true, reason:...}`、响应后 B teacher.is_correct=true；A attempts 数组不变。`write_log` 总写=2，错位 pretest/regrade=0；pageerror=0。
- 报告：`run-20261226-121635-b1356c/shots/e2e-teacher-identity-report.json`（含 `write_log`、18 张 `TID-*.png`）；脚本 `scripts/e2e/e2e-profile-graph-teacher-identity.cjs`。开发期 56/0（run 115816/115504）与最终 56/0（121635）一致。

## 3. P0-2 种子/运行器隔离边界

**根因**：`_guard_data_dir` 只拒仓库内，允许仓库父目录；默认分支 `shutil.rmtree(existing)` 且 `--keep-existing` 外无 marker；PowerShell 末级名校验不保护 Python 直调。

**修复（`scripts/e2e/seed_profile_graph_e2e.py`）**：
- 专用根 `DEFAULT_RUN_ROOT = 仓库父/git_text_e2e_rework_runs`（L368）；根 marker `.e2e-run-root.json`、run marker `.e2e-owned-run.json`（tool/schema/kind 校验）；默认每次新建 `run-YYYYMMDD-HHMMSS-<6hex>/{data,shots,manifest,logs}`（`create_new_run_dir`）；成功才更新 `LATEST.json`。
- 显式 `--data-dir`：仅全新/空目录允许；已有非空拒绝并提示 `--reset-owned`。`--reset-owned` 仅接受 `<root>/run-*/data`（或 `--run-dir` 的 `run-*`），必须 root marker + run marker + 真实路径、非 symlink/junction（含祖先/树内扫描）；删前复核；其他路径绝不进入删除函数。保留的探针名 `_guard_data_dir`（L787）现在拒绝仓库父目录。
- `manifest` 必须落在本次 run 边界；拒绝相对/空/链接/manifest 越界；PowerShell runner 同步改 `-RunRoot/-RunDir/-SeedOnly/-SkipSeed`，移除旧 `-DataDir/-ShotDir` 和清空 shot 行为；主/韧性/measure 新 CJS 强制 `E2E_RUN_DIR`（经 `_e2e_run_path.cjs`），输出同 run；新增 `run_legacy_e2e.ps1` 处理旧 40 的独立 run/随机 seed 账号授权。
- 旧 `git_text_e2e_phase1_*` 和 `git_text_e2e_review_*` 被明确列为只读保护；本轮未清空。实测旧 shots 36 文件最新 11:07、reviewer 65 文件最新 11:25 未变。
- 测试：`tests/test_e2e_seed_guard.py` **20 passed**（16 函数+4 参数化，全 `tmp_path` + spy `shutil.rmtree`）：默认唯一 owned run 且保留旧 run；父级/祖先/仓库区拒绝且删除函数未调用；正式 data/release/reviewer/旧 phase1 拒绝；已有非空 data 拒绝；`--reset-owned` 需双 marker+专属布局；树内 symlink/junction 拒绝并保留目标；manifest 越界拒绝；显式新/空目录可用；正常 reset 自有目录成功。违规 CLI exit 2，未删除。
- 报告：`git_text_e2e_rework_20261226/P0-2_E2E_RUNNER_REPORT.md`。新 run：121454-d31041（主组）、121635-b1356c（教师）、121721-6ce592（学生）、121801-5004f1（旧 40）。

## 4. P1-1 每题最新“有效”作答（after_reveal 归历史）

**根因**：旧 `compute_latest_evidence_mastery` 先对全部已判分按每题取最新，再过滤自评对/after_reveal → 看答案后答对把旧独立错挤出 latest；`compute_latest_effective_ids` 同问题；`record_evidence` excluded 分支仍写 `last_evidence_at=now`；`rebuild` 同样写；after_reveal 答错还会创建/合并复习任务与刷新 weak 推断。

**修复**：
- `mastery_service.py`：`is_countable_mastery_attempt`（L293：is_correct 空/after_reveal 等 excluded/自评答对排除；自评答错、valid_zero、independent/review 保留）；`latest_countable_attempts`（L327：先过滤，再按 (attempt_no,rowid) 每题最新）；`build_latest_view_from_rows`（L643）纯计算：history 全量（含 after_reveal），latest_* / `latest_last_evidence_at` / first-last_correct 只来自有效 latest；`compute_latest_evidence_mastery`（L775）复用；`record_evidence`（L412）excluded 不改 `last_evidence_at`/first/last；`rebuild_point_from_attempts` 复用资格判定并取有效最近证据时间；批量 L741 供 P1-5。
- `learning_evidence.py`：`attempt_counts_in_mastery`（L78）委托 mastery 单源；`compute_latest_effective_ids`（L95）调 `latest_countable_attempts` → after_reveal/自评对不再 latest_effective/counted；旧独立错仍是该题最新有效。
- `learning_handlers.py`：`_handle_quiz_attempt_review`（L69）与 `_handle_quiz_attempt_memory`（L162）对 after_reveal 提前 return → 不新建/合并/关闭复习待办，不改 due/merged_count/reason/source/updated_at，不写/撤 weak 推断；独立/review 原行为保留。

**反例前后（reviewer probes → 本轮）**：
- 修复前：两题独立一对一错 → mastery **0.5**、有效 2、独立错 1、历史 2；故意看错题答案再答对 → after_reveal 后 **0.6667 / 有效 1 / 独立错 0 / 历史 3**。
- 修复后：after_reveal 答对 → **mastery 0.5 / latest_evidence_count 2 / 独立对 1 / 独立错 1 / history 3**；`latest_last_evidence_at` 保持答前时刻（独立 probes 实测 before=after）；after_reveal 只进历史，不计 latest_effective；推荐仍为基于旧错证据的弱项建议。
- 新增测试：`tests/test_profile_effective_evidence_rework.py` 8 个（两题反例对/错、last_evidence、待办不关闭、自评单向从严、pending、valid_zero、review 0.5、教师改判、旧行回退）；`tests/test_after_reveal_side_effects_rework.py` 6 个（无待办不新建、有 pending due/merged 不变、weak 推断不刷新、after_reveal 对仍留待办/推断、independent/review 原行为）。
- 保留通过：`test_phase1_hardening.py`（35）、`test_mastery_rebuild.py`（8）及 33 文件 296 passed 宽回归；verifier `rework_probes.py` P1-1 项 54/54。

## 5. P1-2 三类 ID 与规范知识点全链路

### 5.1 P1-2a contained 仅弱候选（`graph_bridge.py`）

- 根因：`_strict_match_entities` 把唯一 contained 作为中等置信自动采用，`resolve…` 填 graph/map node id；下游 `diagnose` 子串借用、`_lookup_metric` 子串匹配、`build_class_graph_overlay` `align_labels_to_graph` 会把“定积分”挂到“不定积分”。
- 修复：`_AUTO_BIND_LAYERS = explicit/exact/normalized/alias`（L185）；contained 唯一候选保留 `match_status='contained'`、候选+score，但 `graph_node_id/graph_node_label/map_node_id/map_node_label = None`，`needs_confirmation/map_needs_confirmation=true`；多候选仍 ambiguous；显式/精确/归一化/别名自动绑定不变。`_lookup_metric` 只归一化全名；`diagnose_prerequisites` 删子串兜底；`build_class_graph_overlay` 改逐 KP 严格 resolve。
- 反例：仅“不定积分”节点 → “定积分”：`graph_node_id=None、map_node_id=None、match_status=contained、graph_match_candidates=[{不定积分, score 0.75}]、needs_confirmation=true`；导数↔偏导数 score 0.6667 同理；不产生 prerequisite_gap/先补前置；班级 overlay 的不定积分保持 unassessed；explicit/别名/归一化仍绑定、多点一节点保留。
- 测试：`tests/test_profile_mapping_rework.py` 6 个（先红后绿：修复前 6 failed）；迁移旧断言 3 处（`test_profile_mapping_phase1.py`、`test_profile_mapping_aggregation_acceptance.py`、`test_graph_bridge_and_feedback.py`，改严非放宽）；15 文件 106 passed。报告：`REPORT_P1-2a_mapping-backend.md`。
- 学生端同步：`learningState.ts` 的 isGraphCovered 排除 contained、新增候选标签“包含匹配（候选，待确认）”；`LearningEvidence` graphNotCovered 含 contained 并显示候选/待确认提示，不自动绑定节点/先修；`openGraphForPoint` 有 kpId 时不再按名称兜底高亮。

### 5.2 P1-2b 档案 URL 矛盾（`ProfilePage.tsx`）

- 修复：图谱加载完成后按 node 权威校验 kp 是否属于该节点 links；不匹配 → 自动 `replace` 纠正为所选节点主 KP（或解除错位），显示 `data-testid="profile-url-notice"`“链接中的知识点与所选图谱节点不一致，已按所选图谱节点纠正为「去括号」的证据”；多点节点合法切换保留；无节点时 kp 可在证据面板单看；旧 `外部选中` 错位不再出现；含失效节点、无图/未映射提示。
- 反例实测（student R01–R03）：原始 `/me?...tab=graph&node=gn_bracket&kp=kp_simplify` → URL 被纠正为 `node=gn_bracket&kp=kp_bracket`，selected=去括号，evidence=去括号，`external=false`，通知显示；不产生“图谱高亮去括号、证据整式化简”。

### 5.3 P1-2c 练习 URL / 题目查询 / 回跳

- 后端 `quiz_service.list_practice_questions`（L1190）与 `api/routes/quiz.py`（L204）：`kp_id` 优先并校验学科/KP；无 `kp_id` 时仅本学科唯一精确/归一化（含别名）名称；旧无 ID 行只在该规范名唯一归属该 KP 时兼容；kp_id 不存在/学科不符 → `invalid_kp`，绝不按名称回退；名称缺失/不唯一/多义 → `ambiguous_kp`（不取题）；子串/contained 不做；旧无新参数路径仍调 `list_questions_for_point`，旧响应 `{questions}` 不变（`test_system_audit_guards` mock 仍过）。
- 前端 `StudentLearningPage.tsx`：kpId 权威，名称为错时提示“链接中的知识点名称与所选知识点不一致，已按知识点 ID 使用「去括号」”；graphNode/node 与 KP 链不一致 → 忽略并提示，返回使用修正后的 node/kp；invalid_kp 不按名取题；旧名仅唯一精确/归一化恢复。
- 反例实测（student R12–R14/R20–R24；verifier ids）：`URL kpId=去括号、graphNode=gn_bracket、node=map_bracket、kp=整式化简` → 实际请求 `/api/quiz/questions?subject_id=...&practice=1&view=answerable&limit=20&kp_id=<去括号>`，显示去括号题，返回 `/me?...node=gn_bracket&kp=<去括号>`；invalid_kp 只发 `kp_id=invalid`，无结果不 stream；ambiguous_kp 明确提示。
- 写入/先修/补测：题目与作答归属由服务端 q 的 kp_id/规范名决定；先修动作优先用先修自身的 kp_id（缺 ID 不补测）；`record_live_pretest` 校验学科 KP/班级/学生/原作答；教师证据/补测相关仍走原权限与答案隔离（旧 144 P/T/D 全过）。

## 6. P1-3 可答题优先、历史单列、已做完可操作

**根因**：旧 `list_questions_for_point` `ORDER BY created_at DESC LIMIT 20` 后才读 attempt；前端以 `questions.length>0` 判就绪，`PracticeCard` 对带 `attempt` 的题永久禁用提交 → 已做 2 题时 2 张历史卡、0 可提交按钮。

**修复**：
- 服务端 `list_practice_questions`：先解析规范 KP，再在 LIMIT 前把当前学生无 attempt 的题排前（`NOT EXISTS` / 排序逻辑）；`questions` 只放可答题，`history_questions` 另列（含最新 attempt 摘要，脱敏）；`counts.total/answerable/history` 全量；state `ready/exhausted/empty/invalid_kp/ambiguous_kp`；`view=review` 返回历史题供重练（`attempt=null` 不锁输入、`latest_attempt` 保留上次摘要）；`limit` 分别截 questions/history_questions，counts 不截。
- 21 题回归（`test_profile_practice_selection`）：21 题中最近 20 题已做、仅更旧第 21 题未做 → `state=ready、questions=[第21题]、history=20、counts={total:21,answerable:1,history:20}`（证明 LIMIT 前优先）。
- 前端 `StudentLearningPage` 状态机：loading / ready / review / error / empty / exhausted / invalid_kp / ambiguous_kp；只 ready/review 渲染可提交 `PracticeCard`；history 在 `TutorWorkspace` 单列只读（“已做过的题（只读）”）；全部做完 → “「去括号」的题目已全部作答 … 可重练已做过的题（按复测记录，不冒充独立首次作答），或让 AI 生成新的变式练习；系统不会自动调用 AI。” + `重练已做过的题` + `生成变式练习（AI）`；重练请求 `view=review`，提交后服务端自动 `attempt_kind=review`（未看答案，`attempt_no=2`）或 `after_reveal`（已看答案），独立首次 `attempt_no=1` 保留，不重置、不伪造新题；无答案状态仍可重练或明确选择 AI，AI 不可用有错误与返回/重试退路。
- 模型不可用退路（R-14 截图）：空库点击“生成变式练习（AI）”（仅点击 1 次 stream，mock 拦截）后显示“模拟模型不可用（e2e 拦截，未调用真实模型）”与“返回学情档案”，无假题/无自动重试；空库未点击时 stream=0。
- 实测：student R33–R39 / R41：全部做完后 review 入口、counts、只读 history、review 提交 `kind=review no=2 ok=0`、原 `independent no=1 ok=1` 保留；返回档案 node/kp 保持；旧 144 的 C1b/C3/M04 通过。

## 7. P1-4 查询失败分流与“已记录”真实性

**根因**：旧 catch 把题查询失败当“无已存题”→ `fallbackAction` 自动发 `initialPrompt` → TutorWorkspace auto stream；返回条在仅有 `returnTo` 时无条件写“作答已真实记录”；PracticeCard 把 `is_correct=null` 当作答错。

**修复**：
- `StudentLearningPage`：`questionState` 记录状态与错误；请求失败保留 error（“题目查询失败…查询失败不等于没有题目，也不会自动调用 AI 生成；请重试”）；不再把失败/空库当自动 prompt；无已存题/已做完只显示显式按钮。需要模型仅在用户点击“生成变式练习（AI）”时以 nonce 触发一次 `send`；未点击 0 stream。
- `TutorWorkspace/index.tsx`：`answerReceipt` 由 `answerPractice` 成功响应生成（仅当本轮服务端确认），返回条 `data-record-status = idle | pending | graded`；idle 文案“尚未提交本轮作答；未提交内容不会记入学习证据”；graded “本次作答已记录（已判分：答对/答错）…”；pending “本次作答已记录，待判分…”。未答返回不声称已记录；重复点击由 `PracticeCard` submittingRef + client_token 稳定防重只 1 POST。
- `PracticeCard.tsx`：`toCorrectFlag` 统一数字/布尔；`verdictLabel`（答对/答错/待判分）+ `data-verdict`（correct/wrong/pending）；`is_correct=null` 显示中性 info + ClockCircle 图标“待判分”，不再显示“答错本次”；`reviewMode` 允许重练、显示“本次复测”；`prior` 与孤立 `0` 修复（原 `is_correct=0` 数字被 `&&` 渲染为裸 0）。
- 实测：student R15/R23/R26 idle；R25 503→error+重试，0 stream；R16/未点 AI 0 stream；R33 全部做完 0 auto stream；R29/R30 双击仅 1 POST 且 client_token 稳定；R32/38 成功后才 graded；verifier P14 15/15 含提交 `pending_self_eval` 的简答题 → `practice-result[data-verdict=pending]` 含“待判分”、不含“答错本次”；返回条 pending；同期错题 graded wrong 正确。

## 8. P1-5 批量预取与单点证据焦点化

**根因**：每个 KP 都新开连接：`resolve_knowledge_point_mapping` 内 `get_knowledge_point`；无 mastery 行逐点 `compute_latest_evidence_mastery`；`diagnose` 逐次 `list_knowledge_points`；单点 evidence 重算整课 `build_learning_snapshot`。

**修复**：
- `mastery_service`：`compute_latest_evidence_mastery_batch`（一次 SELECT 全学科已判分作答，按 `_rows_for_mastery_point` 分组）；`list_mastery` 改为 1 次 mastery 查询+1 次批量作答查询；`summarize_mastery(items=)` 复用；`get_mastery_row_for_point` 单点只读行。
- `graph_bridge`：`build_mapping_context`（L423）一次预取 KP/别名/图/路线；`resolve_knowledge_point_mapping(..., context=)` 复用（无 context 旧路径保留）；`prerequisite_labels_for`（L719）与 `diagnose` 复用 context；`build_student_graph_overlay` / `build_personalized_learning_chain` 复用批量；**保留 P1-2a 的 contained 弱候选/needs_confirmation/_lookup_metric/diagnose/class overlay 严格语义**。
- `student_feedback`：一次 `list_mastery` + 批量 latest + shared mapping context（L260/L301）；resolve/diagnose/next_action/alert/chain 共用。
- `learning_evidence`：`build_learning_snapshot(focus_kp_id)` 焦点快照只含目标+必要先修子集（L291/L320），`get_student_knowledge_point_evidence` 以 `focus_kp_id=kp_id` 调用（L827）→ 单点不全课重算；批量 latest 用于缺 mastery 行派生；不跨请求/跨用户缓存；改判走实时 DB 查询。
- 结果（`scripts/e2e/bench_profile_graph.py`；独立 EDU_DATA_DIR；每点预热 1 次取 3 次中位数；日志 `BENCH_P1-5_before.log/after.log`）：

| 规模 | feedback 连接/SELECT/中位/bytes | graph 连接/SELECT/中位/bytes | kp_evidence 连接/SELECT/中位/bytes |
|---|---|---|---|
| 6 | 21 / 27 / 50.9ms / 18656 | 19 / 23 / 42.2ms / 10687 | 23 / 33 / 50.6ms / 4319 |
| 60 | 21 / 27 / 49.5ms / 84917 | 19 / 23 / 44.7ms / 10687 | 23 / 33 / 53.8ms / 4319 |
| 150 | 21 / 27 / 59.8ms / 195350 | 19 / 23 / 51.9ms / 10687 | 23 / 33 / 55.8ms / 4319 |

- 修复前同脚本 6→60→150：feedback 59→221→491 连接 / 81→297→657 SELECT / 136.3→563.6→1285.2ms；graph 51→213→483 / 69→285→645 / 118.8→554.1→1264.0ms；kp_evidence 37→199→469 / 51→267→627 / 85.7→506.1→1138.7ms。新增 144 个无作答点后连接/SELECT **常数**；response bytes 与修复前逐规模相同；反馈 total=6/60/150、unassessed=3/57/147 全保留；单点 evidence 6 vs 150 payload 完全一致（verifier digest 也一致）。
- 测试：`tests/test_profile_batch_performance.py` 3 个（严格连接/SELECT 相等、批量 latest==逐点含旧行回退、未评估全保留+evidence 不漂移、跨用户隔离+教师改判即时刷新）；宽回归 33 文件 296 passed；verifier 独立 bench 38/38。

## 9. P2 体验与交付细节

- 首屏重复状态：“优先巩固 / 需优先巩固”并存 → 只保留一个；student R06 断言仅 1 个“优先巩固”；旧 144 主卡可读（`ProfilePage.tsx` 状态文案/徽章渲染区）。
- 技术字段：首屏“最近 2 条真实 attempts”→“最近 2 条真实作答”；清除 attempts/knowledge_points/learning_state/quiz_attempts 等字段名；教师统计口径同步改中文（student R05/R07；旧 C1_03 断言按新文案更新，非放宽）。
- 历史卡末尾孤立 0：`PracticeCard.tsx` 旧用 `is_correct && …` 渲染，数字 0 成为可见文本；统一 `toCorrectFlag`（L162）与 `verdictLabel`（L164）后 0/1/null 正确映射；R19 断言历史卡无孤立 0；R31 答对卡真实反馈正常；`data-verdict` 在 L238。
- 390px：标题换行不再截断（R08/R09 实测 title scrollWidth=clientWidth=184）；工具栏可点；选中节点后显示“查看证据”按钮（`ProfilePage.tsx` L1665–L1670，`data-testid="profile-view-evidence"`）；R11 实测点击后证据面板 top 从 2828 到 132px（视口内），无横向溢出；旧 M01–M05 仍 5/5。
- 错误信息：查询失败提示+重试；教师身份失败 `profile-error` 带 forbidden/network 类型与重试；练习 pending 明确“待判分”。
- 交付完整性：见 `11 的完整 status 清单（全部未跟踪服务/组件/测试/脚本/文档均在列）。

## 10. 最终回归证据（后端冻结 12:08:32 / 前端 dist 12:07:05 后）

- **全量 pytest**（唯一一次最终轮，root 直接运行）：`EDU_DATA_DIR=E:/WORKBUDDY/Game/git_text_pytest_root_final`、`venv/Scripts/python.exe -m pytest tests -q -n 4 --tb=short` → **exit 0**；JUnit：**1318 testcases：1311 passed + 7 skipped，0 failed / 0 errors**（`tests=1332` 含 14 subtests；236.9s）。日志/JUnit：`git_text_e2e_rework_20261226/FULL_PYTEST_ROOT_FINAL.log|xml`。7 个 skip 为既有环境项（RAR 3、models 1、Office 2、原始文件 1）。
- **各 owner 定向宽回归**：backend-core 33 文件 296 passed（含 hardening/mastery/state/evidence/teacher 等）；mapping 15 文件 106 passed；quiz backend 93 passed（含旧守卫）；均独立 EDU_DATA_DIR 通过。并发注意：多个 pytest 共用默认 `git_text_test_data` 曾导致 `subjects.json` 尾部脏数据假失败，已恢复并按独立目录重跑；最终全量独占且唯一。
- **最终浏览器（e2e-runner，新 run）**：main **144/144**（run 121454-d31041，24 png；0 pageerror/2 条无图已知噪声）；resilience **15/15**（同 run；7 png）；measure exit 0（同 run：首屏 1143ms/11 API，图谱 491ms/2 API，tab 往返 0，切天数 5 个仅近期接口）；teacher-identity **56/56**（121635-b1356c，18 png）；student-rework **47/47**（121721-6ce592，17 png；requests: quiz=10、stream=1 仅显式点击、practice POST=2）；legacy 40 **40/40**（121801-5004f1，旧脚本未改+wrapper）。共 **302 项浏览器检查全过**。报告：`FINAL_FRONT_E2E_RESULTS.md` 及各 run `shots/*.json`。
- **独立 verifier（非产品 owner 的脚本）**：最终 fresh run `run-20261226-122008-d6c31d`（独立端口/数据）：独立浏览器组 **176 PASS / 0 FAIL / 0 SKIP**（p0 64、url 15、p2 14、urlid 11、p13 57、p14 15；p13 在 p14 之前）、multi fixture **6/6**、`rework_probes.py` **54/54**、`bench_profile_graph_verify.py` **38/38**，合计 **274/274**；该 run 的 `review-evidence/browser/rework-review-report.json`、`multi/`、`rework-probes-*/`、`bench-verify-*/` 为原始证据；完整说明见 `git_text_e2e_rework_20261226/VERIFIER_REPORT.md`（若尚未生成，以该 run 原始 JSON 为准）。此前一次同 run 合组浏览器跑出现 8 项顺序性 FAIL（P14 先消耗符号规则题后 P13 仍断言 ready）；分组到 fresh run 后 176/0，非产品缺陷。
- **静态/构建**：`ruff check .` → All checks passed（含全部新增脚本）；`git diff --check` → exit 0；`npm run lint` → 0；`tsc --noEmit` → 0；干净 build exit 0（最终 12:07:05，20.13s；`index-Dm6o_zal.js` 990.89 kB / gzip 323.00 kB；`StudentLearningPage-eSKSY2FV.js` 508.78 kB；未加 manualChunks）。最终前端 JS 资源总量仍约 2.9MB（既有共享依赖，不宣称优化）。
- **性能对比边界**：本轮有 P1-5 服务层同脚本前后数字（上表），不把其当浏览器端提升；浏览器首屏仅记录当前绝对值 1143ms/11 API，无同机严格 A/B，故不报告百分比。环境：Windows 11 10.0.22631，Core Ultra 9 185H 22 核，31.6GB，Node v24.15.0，Edge 130.0.2849.56，1440×1000。
- **reviewer 的并行 Git 环境失败**：reviewer 当轮全量有 2 项 `test_credentials_hygiene` 因 Git 子进程 `GIT_CONFIG_VALUE_0` 缺失失败；本轮 root 独占终轮全量（独立 EDU_DATA_DIR、-n 4）未复现（0 failed / 0 errors），未放宽密钥检查或改该测试。若后续并行再出现，按 reviewer 做法串行/4 worker 复跑失败文件并记录环境污染。
- **未验证/不声称**：真实在线模型（LLM 判分/出题/流式）未调用；生产规模并发/跨进程缓存未测；>150 点未测；旧 `e2e-integration.cjs` 已原样通过 40 项但未改它自身环境约定（用 wrapper）；未 commit/push；未做第二阶段的任何扩展。

## 11. 工作区状态与复跑入口

（最终冻结后的 `git status --short -uall`、`git diff --check`、Ruff 结果见本文件末尾附录；全部未跟踪服务/组件/测试/脚本/文档均在清单内，无临时密钥/数据/日志混入仓库。）

复跑：
- 全新 run：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e/run_profile_graph_e2e.ps1 -SeedOnly` → 读 `E:/WORKBUDDY/Game/git_text_e2e_rework_runs/LATEST.json`。
- 主 E2E：`powershell ... run_profile_graph_e2e.ps1`（新 run，默认 8013，自动 seed/启动/停服）；韧性/测量：同 run 后运行 `node scripts/e2e/e2e-profile-graph-resilience.cjs` / `measure-profile-graph.cjs`（E2E_RUN_DIR 必填）；教师/学生反例按 FINAL_FRONT_E2E_RESULTS.md 的 run_dir 约定；旧 40：`run_legacy_e2e.ps1 -RunDir <run>`（独立 run，wrapper 不改旧脚本）；P1-5：`scripts/e2e/bench_profile_graph.py`。
- 文档：本报告为主；[10 初审记录](10_PROFILE_GRAPH_PHASE1.md) 与 [09 E2E 首次记录](09_PROFILE_GRAPH_E2E.md) 已加返工说明/新路径 banner；`git_text_e2e_rework_20261226/` 保存逐项 owner 报告、FINAL_FRONT_E2E_RESULTS、VERIFIER_REPORT、bench 前后日志与全量 JUnit。

---

## 附：最终工作区状态（root 于 2026-12-26 12:21 冻结后采集）

`git diff --check` → exit 0（无输出）；`venv\Scripts\python.exe -m ruff check .` → All checks passed!；`git diff --stat` → **27 files changed, 6506 insertions(+), 859 deletions(-)**（未含 untracked 新文件）。

```text
$ git status --short -uall
M api/routes/quiz.py
 M api/routes/student.py
 M api/routes/teacher.py
 M frontend/src/App.tsx
 M frontend/src/api/student.ts
 M frontend/src/api/teacher.ts
 M frontend/src/api/tutor.ts
 M frontend/src/components/KnowledgeGraph/index.tsx
 M frontend/src/components/Teacher/AnalyticsPanel.tsx
 M frontend/src/components/Teacher/StudentAttemptsDrawer.tsx
 M frontend/src/components/Teacher/StudentsPanel.tsx
 M frontend/src/components/Teacher/fusion/LivePretestModal.tsx
 M frontend/src/components/Teacher/fusion/StudentProfileDrawer.tsx
 M frontend/src/components/TutorWorkspace/PracticeCard.tsx
 M frontend/src/components/TutorWorkspace/index.tsx
 M frontend/src/index.css
 M frontend/src/pages/ProfilePage.tsx
 M frontend/src/pages/StudentLearningPage.tsx
 M services/class_analytics.py
 M services/graph_bridge.py
 M services/learning_handlers.py
 M services/mastery_service.py
 M services/quiz_service.py
 M services/review_plan_service.py
 M services/student_feedback.py
 M services/teaching_data.py
 M tests/test_graph_bridge_and_feedback.py
?? docs/integration/09_PROFILE_GRAPH_E2E.md
?? docs/integration/10_PROFILE_GRAPH_PHASE1.md
?? docs/integration/11_PROFILE_GRAPH_PHASE1_REWORK.md
?? frontend/src/components/KnowledgeGraph/learningState.ts
?? frontend/src/components/LearningEvidence/index.tsx
?? scripts/e2e/_e2e_run_path.cjs
?? scripts/e2e/bench_profile_graph.py
?? scripts/e2e/bench_profile_graph_verify.py
?? scripts/e2e/e2e-profile-graph-resilience.cjs
?? scripts/e2e/e2e-profile-graph-rework-review.cjs
?? scripts/e2e/e2e-profile-graph-student-rework.cjs
?? scripts/e2e/e2e-profile-graph-teacher-identity.cjs
?? scripts/e2e/e2e-profile-graph.cjs
?? scripts/e2e/measure-profile-graph.cjs
?? scripts/e2e/rework_probes.py
?? scripts/e2e/run_legacy_e2e.ps1
?? scripts/e2e/run_profile_graph_e2e.ps1
?? scripts/e2e/seed_profile_graph_e2e.py
?? services/learning_evidence.py
?? tests/test_after_reveal_side_effects_rework.py
?? tests/test_e2e_seed_guard.py
?? tests/test_knowledge_evidence_phase1.py
?? tests/test_profile_batch_performance.py
?? tests/test_profile_effective_evidence_rework.py
?? tests/test_profile_graph_phase1.py
?? tests/test_profile_graph_phase1_api_acceptance.py
?? tests/test_profile_mapping_aggregation_acceptance.py
?? tests/test_profile_mapping_phase1.py
?? tests/test_profile_mapping_rework.py
?? tests/test_profile_practice_selection.py
?? tests/test_profile_spaced.py
?? tests/test_profile_state_matrix_acceptance.py
```

**未跟踪新增交付（均在清单内）**：docs 3（09/10/11）、前端新组件 2（KnowledgeGraph/learningState.ts、LearningEvidence/index.tsx）、服务 1（learning_evidence.py）、测试 13 个（含 7 个首批 + 6 个返工新增：after_reveal_side_effects、e2e_seed_guard、profile_batch_performance、profile_effective_evidence_rework、profile_mapping_rework、profile_practice_selection）、E2E/基准/守卫脚本 13 个（含 _e2e_run_path.cjs、bench_profile_graph*.py、rework_probes.py、run_legacy_e2e.ps1、三份新反例 CJS）、已跟踪 modified 27 个。**无临时数据/截图/日志/密钥进入仓库**；所有本轮 run 与 reviewer 旧证据在仓库外。未 commit / 未 push。
