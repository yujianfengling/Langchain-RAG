# 12 掌握度重练语义最终修复与验收记录

> 日期：2026-12-26　基线：`master @ 8d81947` + 第一阶段未提交工作区　状态：**DSH 已完成实现与自验，待 Codex 第三次独立复验 / 用户签收**。
> 本轮未 commit、未 push、未启动第二阶段、未调用 Kimi / 在线模型；保留上一轮全部工作区修改与历史证据。
> 对账对象：[PROJECT_HANDOFF.md](PROJECT_HANDOFF.md)、[复验与单项修复单](../../../git_text_independent_review_1798267689016/复验与单项修复单.md) 与 [11 返工报告](11_PROFILE_GRAPH_PHASE1_REWORK.md)。

## 1. 结论速览

| 项目 | 结果 |
|---|---|
| 原反例「一对一错再错」 | **已修**：50% → 44.44%，独立答错仍为 1、有效证据 2、状态仍为「优先巩固」；再错多次仍 44.44%。 |
| 原反例「两题全错再错」 | **已修**：25% → 22.22%，独立答错保留 2。 |
| 全部题均重练 / 全部 pending | **不再回退累计视图**；最新视图权威；`source_attempt_count=0` 的无源旧行才回退累计。 |
| 先错后对、先对后错、跨天复习、after_reveal、自评从严、教师改判 | 数值与口径见第 4 节；全部有服务层或 pytest 证据。 |
| 推荐/教学建议正向文案泄漏（审查新发现） | **已修**：`review_wrong>0` 的 developing 不再输出「近期表现良好 / 已通过间隔复测」，建议回到基础巩固。 |
| 合并同类项图谱节点定位 | **已查明是验收脚本误用接口**：图谱节点顶层无 `knowledge_point_id`、无 `recommended_action`；稳定归属只在 `node.learning_state.knowledge_point_links[]`。已按稳定 ID + 节点 ID 双校验修正脚本，未按名称或首项凑数。 |
| 浏览器验收 | 全新隔离 seed 的 6 个场景 + `wrong --repeats 4`：**1467 PASS / 0 FAIL**；每场景 6 张截图、真实 POST 与 SQL 一行一次、0 外部请求 / 0 禁用请求 / 0 控制台与页面错误。 |
| 全量 pytest | **1342 passed + 7 skipped + 14 subtests passed，0 failed / 0 errors**（`-n 4`，221.53s；JUnit `tests=1363`）。 |
| 旧浏览器回归复跑 | main 144、韧性 15、teacher-identity 56、student-rework 47、verifier 176、legacy 40 **全部 PASS**；measure exit 0。 |
| Ruff / diff | `ruff check .` All checks passed；`git diff --check` exit 0。 |

本轮实现与自验使用 **DeepSeek V4.1 Flash**，未调用 Kimi。两名只读子代理：`algo-reviewer`（Flash / max，审查掌握度算法与测试）、`e2e-auditor`（Flash / high，对照源码与真实响应审查浏览器脚本）；它们只读核查并回报问题，写入均由主代理完成。

## 2. 原缺陷与最终算法

**旧实现的根因**（`services/mastery_service.py`）：
- `latest_countable_attempts` 先对同题取最新一条（不分独立/复习），普通 review 会替换掉同题 independent 锚点；`_compute_level` 又把 review 权重降为 0.5。
- 于是「一对一错 50%、独立错 1」在错题再答错后变成「有效证据 1、独立错 0、复习错 1」，平滑分升到 57.14%，状态从「优先巩固」变「巩固中」并出现「近期表现良好」；两题全错再错同样 25% → 28.57%。
- 全部题都被重练时 latest 失去 independent，旧读取口径又回退累计值，造成跳变。

**最终口径（唯一实现仍是 `mastery_service`，其他服务只读取）**：
1. **先判资格，再取最新**：`is_countable_mastery_attempt` 排除 `is_correct` 为空（待评分）、`after_reveal` 等 excluded 类型、`self_evaluated` 且答对（自评单向从严）；自评答错、valid_zero、independent、review 保留。
2. **独立锚点 + 每题最新有效复习**：`latest_countable_attempts` 保留该知识点全部可计入的 independent 作答，再按 `(attempt_no,rowid)` 为每题只取最新一条可计入 review。review 不顶掉独立锚点，也不会无限累罚。
3. **加权平滑**：`(1 + 独立对 + 0.5×复习对) ÷ (2 + 独立作答数 + 0.5×最新复习数)`；`evidence_count = 独立作答数`、`wrong_count = 独立答错数`、`review_wrong_count = 每题最新有效复习中答错题数`。0.0 是合法掌握度。
4. **latest_view 权威**：`build_latest_view_from_rows` 输出纯计算结果；`effective_learning_metrics` 在 latest_view 存在且（`source_attempt_count` 未知或 >0）时一律采用（哪怕值为 None/0），只有无 latest_view 或明确 `source_attempt_count=0` 才回退累计旧行。
5. **长期巩固与最新复习错互斥**：`latest_consolidated` / `latest_spaced_review` 在最新有效复习有错（`rev_wrong>0`）时为 false；独立锚点计数不改，后续复习答对可恢复。
6. **统一判定**：`classify_learning_state` 在 weak 判定时使用 `wrong_count + review_wrong_count`；`review_wrong>0` 先于 mastered / 正向 developing 分支；状态、原因、`long_term_confirmed`、`consolidated`、`spaced_review` 进入档案 / 图谱 / 证据 / 教师长期学情。
7. **推荐与教学建议一致**：weak 的推荐理由区分「独立错 N 次 / 复习错 N 次」；developing 且 `review_wrong>0` 时 `build_recommended_action` 返回 `adaptive_quiz` 巩固练习与负向原因，`build_teaching_suggestion` 同样不给正向评价。
8. **修复重试一致性**：`record_evidence` 幂等命中（`already_counted`）时不再直接返回旧增量，而是按当前作答调用 `rebuild_point_from_attempts` 校准；首次重建失败后事件重试会把存量行拉回 latest_view 口径。
9. **excluded 计数口径**：`rebuild_point_from_attempts` 只把「已判分但不可计入（after_reveal / 自评答对）」计为 excluded；待评分/未作答只计入 `source_attempt_count`，不冒充「看过答案」。

## 3. 本轮新增/调整的文件

- 产品后端：`services/mastery_service.py`（第 2 节 1–5、8–9）、`services/learning_evidence.py`（第 7 节：推荐与教学建议）。
- 掌握度回归：`tests/test_mastery_review_consistency.py`（现 31 个用例；原有 M01–M25 + 本轮新增 4 个：两题全对后复习错不泄漏正向文案、weak 建议不再称「独立错 0 次」、跨天巩固后复习错不宣称已巩固、重建失败后重试校准）。
- 新语义同步（**改严不改松**，旧断言对应旧 review 顶替口径）：`tests/test_profile_graph_phase1.py`（3 项：latest_view 无源才回退、独立对 + 复习错都保留、a3 自评/重做 latest_effective）、`tests/test_learning_loop_phase1.py`（最新一次复习答对后 review_wrong 归 0、mastery 0.4286）、`tests/test_self_eval_evidence_guard.py`（种子改用真实知识库 kp_id，符合严格 ID 过滤；非空未知 kp_id 不再按名伪造归属）。
- 浏览器验收脚本：`scripts/e2e/e2e-mastery-review-consistency.cjs`（保留原结构并修复下列断点）；新增一键隔离 runner：`scripts/e2e/run_mastery_review_e2e.ps1`（每次新 seed / 新 run-root / 新端口，禁真实 Key，结束后停服；LATEST 写 UTF-8 无 BOM）。
- 文档：本文件与 `PROJECT_HANDOFF.md`。其余上一轮未提交工作区内容全部保留，未改写历史报告与证据。

## 4. 修复前后数值（服务层实跑）

最终服务层证据：`E:\WORKBUDDY\Game\git_text_mastery_final_runs\service-final-20261226-171500\evidence\service-final.json`（全新隔离 `data/`，最终代码实跑；保留旧 `service-after-20261226-155943-971e30/` 作为历史）。

| 场景（逐步） | 修复前 | 修复后 |
|---|---|---|
| 一对一错 → 错题复习错（一次） | 57.14% / 独立错 0 / 有效 1 / 巩固中 | **44.44% / 独立错 1 / 有效 2 / 优先巩固** |
| 同上再复习错多次（最多 4 次） | 57.14% / 独立错 0 | **44.44% 持平 / 独立错 1 / 有效 2 / 优先巩固** |
| 两题全错 → 复习错 | 28.57% / 独立错 1 / 有效 1 / 巩固中 | **22.22% / 独立错 2 / 有效 2 / 优先巩固** |
| 所有题均重练（对/错/错/错） | 50 → 28.57 → 空/回退 | **50 → 44.44 → 40.0，始终 latest_view** |
| 先错后对（独立错 → 复习对） | 0.2857 | **0.3333 → 0.4286**（仍保留独立错锚点，只按 0.5 权重反映复习对） |
| 先对后错（1 独立对 → 复习错） | — | **0.5714 / weak；建议说明复习错 1 次，不再写「独立错 0 次」** |
| 两题独立对 → 重练其中一题答错 | — | **0.75 → 0.6667 / developing；状态、推荐、教学建议均无「近期表现良好 / 已通过间隔复测」** |
| 跨天独立对（0.75, mastered）→ 最新复习错 | — | **0.6667 / developing；consolidated=false、spaced_review=false、long_term_confirmed=false** |
| 看答案后重练（after_reveal） | — | 独立错 1 的 33.33% / 有效 1 / wrong 1 **前后一致**；仅 history 1→2，attempt_kind=after_reveal |

补充：`all_reviewed_correct` 逐步 66.67 → 55.56 → 60.0；`review_correct` 50 → 55.56；`two_correct_then_review_wrong` 75 → 66.67。每次快照的 `feedback` 与 `recommended_action` 的 type/label/reason 均与直接服务计算一致（`feedback match: true`）。

## 5. 浏览器验收：从断点继续到全过

### 5.1 断点与根因

交接记录的失败：`oneByKp("graph", g.graph.nodes, kpId)` 找不到节点。核对真实 `/api/student/knowledge-graph` 响应与源码后确认：**接口正确，脚本假设错误**。图谱节点顶层只有 `id/label/type/.../learning_state`；稳定知识点只在 `node.learning_state.knowledge_point_links[]`（每个 link 有 `knowledge_point_id`），图谱节点也没有 `recommended_action`（推荐只在反馈点 / 证据 / 教师证据）。因此没有放宽校验：脚本改为 `graphNodeByKp` —— 在 `learning_state.knowledge_point_links` 中按 `knowledge_point_id` 精确命中唯一节点、link 唯一且名称一致，并额外校验 `node.id === manifest.graph_node_id`（`gn_combine`）。同时移除了错误的「graphNode.recommended_action 与 feedback 比」的断言。

其余顺带修复的脚本/流程假设（均为实际跑出的失败或缺陷）：
- `/api/quiz/attempts?subject_id` 返回全学科、newest-first；student_b 种子在其他 KP 另有 5 条作答。脚本按 `knowledge_point_id` 过滤目标点后再算 history/q1/q2；「最新一次是否错答」取 `history[0]` 而不是最老一条。
- 旧验收写死了所有场景基线都是「一对一错」；`all-answered` 的基线实际是两连错（0.25 / wrong 2）。已按场景分支断言。
- 进入定向页首步缺少 `goto`；做完两题后必须点击 `targeted-review-start` 进入 `review` 才出现可提交题；现在显式点击并校验 `targeted-review-note` 含「重练模式」。
- 证据面板 >3 条时默认只渲染 3 条，脚本需点击 `evidence-history-toggle` 展开全部再逐卡校验（`data-attempt-id`、第 N 次、角色/结果标签、得分、判定）。
- `attempts` API 行字段是 `id`（不是 `attempt_id`）；返回行校验已改用 `id`。
- `advice-not-upgraded` 不能比较完整 reason（百分比变化会改变「当前掌握约 50%/44%」文本）；改为类型/标签/概念/知识点 ID 不变 + 状态不升级 + 无正向文案。
- 教学建议/教师长期状态：`teacherProfile` 带 `assignment_id` 时只含正式作业范围（练题 `source_task_id=None` 永不进入，故 `合并同类项` 行始终 0 条）；这是「正式成绩与练习分离」而非缺陷。改为校验正式 4 行分数不变（comparison 仅投影正式得分字段，排除随先修变化而合法变化的 recommended_action），教师长期状态走真实 `teacherEvidence` + `teacherGraph` 接口，并在教师抽屉「认知图谱视图」用搜索选中 `合并同类项`，核对 UI 状态 / 百分比 / 建议；教师页 `个人档案` 仍打开周小乙并显示「符号规则 已巩固」不串成 A。
- 每次进入定向页有合法 `PUT /api/tutor/session`（currentNode 写回）；报告如实记为 non-answer write，并改用「提交时刻前后 otherWrites 不增加 + 全程只允许该 PUT」及教师阶段 `otherWritesBeforeTeacher` 基线断严格只读；**不宣称全程零写请求**。
- 05 截图在 `correct` 场景的命名/时机、04 只保留最终状态一次、`report.real_posts` 与 `real_post_steps` 同步、`readMastery` 的 `profiler` DB key、`LATEST` 写 UTF-8 无 BOM、`--scenario all/both` 不适用的说明等。

### 5.2 最终实跑（全部来自最终工作区代码/脚本）

证据根：`E:\WORKBUDDY\Game\git_text_mastery_final_browser_runs\<scenario>-<epochms>\run-*\review-consistency\<scenario>\`；汇总：`E:\WORKBUDDY\Game\git_text_mastery_final_runs\FINAL_BROWSER_SUMMARY.json`。

| 场景 / repeats | run-root | 结果 | 真实 POST / SQL | 状态迁移（mastery；状态） |
|---|---|---:|---|---|
| wrong (repeats=1) | `wrong-1798276085446` | 170 PASS / 0 FAIL | 4 / 4 行 | 0.6667 → 0.5 → 0.4444 → 0.5556；0.5/0.4444 均优先巩固 |
| correct | `correct-1798276119780` | 198 / 0 | 5 / 5 | 0.6667 → 0.5 → 0.4444 → 0.5556 → 0.4444 |
| all-reviews | `all-reviews-1798276156589` | 232 / 0 | 6 / 6 | 0.6667 → 0.5 → 0.4444 → 0.4 → 0.4 → 0.5 |
| all-answered | `all-answered-1798276199249` | 194 / 0 | 5 / 5 | 0.3333 → 0.25 → 0.2222 → 0.3 → 0.4 |
| wrong-correct | `wrong-correct-1798276236397` | 199 / 0 | 5 / 5 | 0.6667 → 0.5 → 0.4444 → 0.4 → 0.5 |
| correct-wrong | `correct-wrong-1798276274109` | 193 / 0 | 5 / 5 | 0.3333 → 0.5 → 0.4444 → 0.5 → 0.6 |
| wrong --repeats 4 | `wrong-1798276319580` | 281 / 0 | 7 / 7 | 0.6667 → 0.5 → 0.4444（连错 4 次均持平）→ 0.5556 |

**合计 1467 项 PASS / 0 FAIL**，每场景 `complete=true`、6 张指定 PNG（01-before-review / 02-review-wrong / 03-after-review / 04-evidence-history / 05-review-correct / 06-teacher-profile）、`mastery-before.json`、`mastery-after.json`、`browser.log` 全部存在。每次作答：浏览器只发 1 个 `POST /api/tutor/practice/answer`，SQLite 只增 1 行（user/subject/question/kp/attempt_kind/attempt_no/is_correct/result_status/score/full_score 全对），history/API/DOM 卡一致；`original-independent-two-are-still-independent`；正式 assignments/pretests/review_plans 表未变；外部请求 0、forbidden(reveal/stream/variant/generate) 0、控制台/页面错误 0；运行前后 `frontend/src` 与 `frontend/dist` 哈希不变。

**关键截图**：`wrong-1798276085446\...\02-review-wrong.png`（44% / 独立错 1 / 复测第 2 次答错 / 3 条历史 / 节点与证据均为合并同类项）、`05-review-correct.png`（重练答对 56%，仍优先巩固）、`06-teacher-profile.png`（教师抽屉切认知图谱、选中合并同类项，44%/56% 状态与建议来自真实证据接口）。

## 6. 回归测试与验证命令

```powershell
# Ruff（仓库全量）
.\venv\Scripts\python.exe -m ruff check .
# 本轮相关 pytest（全新 EDU_DATA_DIR；串行）
$env:EDU_DATA_DIR='E:\WORKBUDDY\Game\git_text_mastery_final_runs\pytest-final-related-b'
.\venv\Scripts\python.exe -m pytest tests\test_mastery_review_consistency.py tests\test_mastery_rebuild.py tests\test_phase1_hardening.py tests\test_profile_effective_evidence_rework.py tests\test_after_reveal_side_effects_rework.py tests\test_profile_graph_phase1.py tests\test_profile_graph_phase1_api_acceptance.py tests\test_profile_mapping_phase1.py tests\test_profile_mapping_rework.py tests\test_profile_mapping_aggregation_acceptance.py tests\test_profile_state_matrix_acceptance.py tests\test_profile_spaced.py tests\test_profile_practice_selection.py tests\test_profile_batch_performance.py tests\test_knowledge_evidence_phase1.py tests\test_learning_loop_phase1.py tests\test_self_eval_evidence_guard.py tests\test_teaching_context_mastery_basis.py tests\test_graph_bridge_and_feedback.py
# 全量一次（使用默认隔离目录，conftest 自动分 worker）
Remove-Item Env:EDU_DATA_DIR -ErrorAction SilentlyContinue
.\venv\Scripts\python.exe -m pytest tests -n 4 --junitxml=E:\WORKBUDDY\Game\git_text_mastery_final_runs\pytest-full-final\junit.xml
# 浏览器定向（每次全新 seed/端口；示例）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\e2e\run_mastery_review_e2e.ps1 -Scenario wrong -Port 8125
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\e2e\run_mastery_review_e2e.ps1 -Scenario wrong -Repeats 4 -Port 8125
```

| 验证 | 结果 | 证据 |
|---|---|---|
| 定向 pytest（4 个重点文件 + 新测试） | 56 passed；再跑 19 个相关文件 **174 passed / 0 failed**（76.75s） | 独立临时 EDU_DATA_DIR |
| **全量 pytest** | **1342 passed, 7 skipped, 14 subtests passed, 0 failed / 0 errors**，221.53s | `git_text_mastery_final_runs\pytest-full-final\junit.xml`（tests=1363, failures=0, errors=0, skipped=7）与 `pytest.log` |
| Ruff / diff | All checks passed / exit 0 | 本轮最终工作区 |
| 旧 main 144 | **144 PASS / 0 FAIL** | `git_text_e2e_rework_runs\run-20261226-171423-492b8a\shots\e2e-report.json` |
| 旧 resilience 15 + measure | **15 PASS / 0 FAIL**；measure exit 0 | 同 run `shots\resilience\resilience-report.json`、`shots\measure\performance-measurement.json` |
| 旧 teacher-identity 56 | **56 PASS / 0 FAIL** | `git_text_e2e_rework_runs\teacher-recheck-20261226-171657\run-20261226-171657-c5255e\shots\e2e-teacher-identity-report.json` |
| 旧 student-rework 47 | **47 PASS / 0 FAIL** | `git_text_e2e_rework_runs\student-recheck-20261226-171511\run-20261226-171512-d7292e\shots\student-rework-report.json` |
| 旧 verifier 176 | **176 PASS / 0 FAIL / 0 SKIP** | `git_text_e2e_rework_runs\rework-review-recheck-20261226-171550\run-20261226-171550-1730a4\shots\rework-review-report.json` |
| 旧 legacy 40 | **40 PASS / 0 FAIL** | `git_text_e2e_rework_runs\legacy-recheck-20261226-171827\run-20261226-171828-053cf2\logs\legacy-console-20261226-171842.log` |
| 新 mastery 浏览器 6+repeats | **1467 PASS / 0 FAIL** | 上表 + `FINAL_BROWSER_SUMMARY.json` |
| 服务层最终实跑 | 见第 4 节；feedback 与推荐 actions 全部一致 | `service-final-20261226-171500\evidence\service-final.json` |

旧浏览器复跑说明：旧 main 144、韧性 15、measure、teacher-identity 56、student-rework 47、verifier 176、legacy 40 均已用新代码 + 新 seed 复跑通过（合计 478 项 + measure）；旧 144 的跑法与上轮一致（新 run 171423）。旧证据目录与本轮新 run 互不覆盖。未重跑性能基准与在线模型；`tests/test_phase1_hardening.py` 的事件级重试用例仍锁「重试不重复建复习任务」。

## 7. 未验证项 / 已知边界（交 Codex 独立复验）

- 未调用在线 LLM，未验证真实在线判分 / 模型生成；浏览器全部为真实同源本地服务 + 真实 Edge + 隔离种子，禁用模型 Key 门禁通过。
- 浏览器验收是同日 seed（同一天），跨天只由纯函数 / 服务级改 `created_at` 场景覆盖，不是真实时钟跨天。
- 新 mastery 浏览器未覆盖 `after_reveal` 全流程（由 pytest M09/M10 与 service-final 的 `after_reveal` 场景覆盖）；未单独跑 `--scenario both/all`（需要共享 data；六个场景是各自全新 run 独立实跑）；每个场景只用对应 seed 数据，未验证在线并发。
- 教师端长期掌握：带 `assignment_id` 的 `teacherProfile.knowledge_points` 只含正式作业范围内尝试，练题不写 `source_task_id` 故目标行 0 条是「正式成绩与练习分离」；长期状态以 `teacherEvidence` / `teacherGraph` 与教师抽屉认知图谱视图核对；非正式补测计数仍为 0。
- `record_evidence` 重试一致性用单次重建失败 + 事件重试验证；未做高并发重试压力；`excluded_count` 现在不包含 pending（只含已判分但不可计入），需要下游 UI 若展示该字段按此口径解释。
- `e2e` 的 `PUT /api/tutor/session` 是页面 currentNode 写回，不是作答/掌握度写入；报告 `browser_api_trace.nonanswer` 如实记录 4–7 条，不应误读为零写请求。
- 全量 pytest 完成后仅修改了 `scripts/e2e/e2e-mastery-review-consistency.cjs`（脚本）与文档，Python 产品代码/测试未再改；最终冻结哈希请由 Codex 复验。未提交、未推送。

## 8. 下一步（交 Codex 第三次独立复验）

1. 核对本文件与 `PROJECT_HANDOFF.md`、`git status --short --branch -uall`，确认未提交工作区/证据路径；不要覆盖旧证据。
2. 重点复验：① 一对一错再错、两题全错再错、全部重练、先错后对、先对后错、跨天复习、after_reveal、自评/改判；② 两题全对后复习错不出现正向文案；③ 图谱节点通过 `knowledge_point_links` 稳定 ID 定位；④ 真实请求一次一 POST、一行 SQL、正式记录不变；⑤ Ruff、相关 pytest、全量 JUnit 与旧浏览器四项核心回归。
3. 通过后请在 `PROJECT_HANDOFF.md` 回写「Codex 复验结论」；未通过请按失败项退回 DSH 单点修复。不要 commit/push，直到用户签收。

— 本轮 DSH 自验完成，等待 Codex 独立验收。
