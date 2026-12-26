# 10 个人学情档案 × 知识图谱阶段一：实现与验收（初审记录）

> **返工更新（2026-12-26）**：独立验收后已按 P0/P1/P2 返工；最新行为、证据、数字以 [11 返工修复报告](11_PROFILE_GRAPH_PHASE1_REWORK.md) 为准。本文保留第一阶段初审记录；其中 `contained` 自动采用、旧全量/性能/旧 E2E 等陈述已被返工记录修正。

> 日期：2026-12-26　基线：`master @ 8d81947`　状态：工作区改动，未 commit / 未 push / 未部署。
> 配套文档：[09 隔离 E2E 验收记录](09_PROFILE_GRAPH_E2E.md)（144 项可重复真实浏览器 E2E）。
> 隔离证据（仓库外）：`E:/WORKBUDDY/Game/git_text_e2e_phase1_shots/`（`e2e-report.json`、`resilience-report.json`、`performance-measurement.json`、32 张 PNG）、`E:/WORKBUDDY/Game/git_text_e2e_phase1_data/`、`E:/WORKBUDDY/Game/git_text_e2e_phase1_pytest/`（全量 JUnit / 日志）。未使用正式 `data/`，未进入 `git_text_release`，未调用真实模型或外网。

## 1. 交付结论

| 工作包 | 结论 | 已交付能力 | 主要验收依据 |
|---|---|---|---|
| A 统一学情数据与展示判定 | **完成** | 档案/图谱共用 `classify_learning_state`；latest_view 有效 0 保留、旧行回退累计；近期/全历史口径分离；多点保守聚合；待评估不伪造 0；`wrong_count` 与错题本 `mistake_count` 分开；`priority_target` 与 `next_action` 语义分离 | 新测试 30 项（统一判定/状态矩阵/聚合/API）；E2E A01–A09、C1 |
| B 知识点映射、三类 ID 与边界 | **完成** | 严格映射优先级与候选/歧义；`kp_id`、`graph_node_id`、`map_node_id` 三套 ID 全链路；`node_id` 只表示学习路线节点；证据严格归属 KP；教师/学生答案与权限边界；图谱重建/失效节点处理 | 映射单测、API 验收、E2E A03–A08/C2/C3/D1/D2、韧性 R07/R08/R12/R13 |
| C 学生端档案与图谱深度联动 | **完成** | 首屏主焦点/主行动/真实证据；图谱选中节点与证据同步、URL 深链；针对性练习、作答、回流刷新；失败/无图/失效节点/大图折叠/移动端状态 | E2E C1/C1b/C2/C3/B/N/M 全部 PASS；韧性 R01–R14 全部 PASS |
| D 教师端联动与现场补测回流 | **完成** | 教师档案图谱视图、行级精确证据、原答卷/步骤/评分点、补测目标规范 KP、补测全量聚合、正式成绩/练习分离、改判刷新链路、权限校验 | E2E D1、D2 全部 PASS；P01–P13 权限；新 API 测试；`test_knowledge_evidence_phase1.py` |

**本轮不做/保持原状**：用户说明中独立维护的「班级完成率按整学科」问题未改；`StepDiffDrawer` 首个分歧之后参考步不渲染的既有行为未改（D1 断言按实际行为）；不改默认模型配置；不改旧 `scripts/e2e/e2e-integration.cjs`，旧 40 项 E2E 本轮未重跑。

**已知未验证/残余风险**（不是「失败」）：真实在线模型未调用（无 Key 门禁，针对性练习只用已存在题目）；教师快速切换产生的旧响应未单独做延迟注入（学生时间范围的旧响应竞态已注入验证，教师端有请求 seq 与 API 权限覆盖）；未做同一隔离样本的基线（8d81947）网络/耗时插桩，因此不报告性能提升百分比。详见 `9。

## 2. 统一判定与数据口径（A）

### 2.1 唯一展示判定

- 唯一入口：`services/mastery_service.py` 的 `effective_learning_metrics` / `is_review_due` / `classify_learning_state`；`student_feedback`、`graph_bridge` overlay、`class_analytics`、`learning_evidence` 全部复用，不再各自复制阈值。
- `latest_view` 优先（每题最新一次有效作答）；缺失时回退累计视图；`mastery_level=0` 用 `is not None` 判断，不当成「无数据」。
- 判定顺序（二者一致）：**无有效证据 → `unassessed` 未评估**；薄弱（`<0.5`，或答错过且 `<0.65`）→ `weak` 优先巩固；FSRS 到期/低保持率（`<0.78` 或 2 天内到期）且非薄弱 → `forgetting` 待复习；存在未评估子项 → `developing` 巩固中并写原因；全部子项已评估且跨天巩固且 `>=0.7` → `mastered` 已巩固；其余 → `developing`。
- 同日连续答对不是「已巩固」：`developing` + 固定原因（2026-12-26 首轮实测 A1 修复前档案 `developing`/「暂过待复测」而图谱 `mastered`/「已巩固」；修复后二者均 `developing`/「巩固中」，证据 3、`spaced_review=false`）。跨天/间隔复测才允许 `mastered`（`long_term_confirmed=true`）。
- 多点聚合（同一图谱节点的多个 KP，如「整式化简」+「合并同类项」）：有未评估子项不判已巩固；任一 `weak` 则 `weak`；任一 `forgetting` 则 `forgetting`；全有点且均长期确认才 `mastered`；`mastery` 取已评估子项的最低值；`knowledge_point_links` / `unassessed_children_count` 给出依据。
- `wrong_count` 是独立答错次数；错题本数量单独为 `mistake_count`，测试锁定旧 `max(wrong_count, mistake_count)` 合并不再存在。
- 只读读取未评估 KP 不写库；全学科 KP（哪怕无 `knowledge_mastery` 行）在反馈与图谱中都有「未评估」子项/点。

### 2.2 `priority_target` 与 `next_action`（甲最终口径）

- `priority_target` = 按统一 stage 排序后的第一个完整档案点：**整式化简**（优先巩固，掌握估计 0.25，独立错 2，证据 2）。首屏主卡以它为主焦点，并显示最近 2 条真实作答（`a-5b`、`x+2`，均为错）。
- `next_action` = 下一步语义化主 CTA：**先补前置：去括号**（`kind=prereq`，`concept=去括号`）；`focus_knowledge_point_id` / `focus_graph_node_id` / `focus_map_node_id` 指向它服务的当前薄弱点 **整式化简**（`gn_simplify` / `map_simplify`），不把 CTA 目标与焦点混为一谈。
- 乙：`priority_target` / `next_action` 均为 **解一元方程**（1 错，weak），不串甲的数据（E2E B01/B02）。
- 排序确定性（验收中发现的真实缺陷已修）：`root_causes` 曾按 `knowledge_mastery.updated_at` 的记录顺序取首项，导致「先补前置」在「去括号」与「整式化简」间漂移（同一种子两次运行出现两次 E2E A08/C1/C1b 5 项波动）。现在 `student_feedback.py` 在生成 `next_action` 前按 `(mastery_level, -wrong_count, knowledge_point)` 显式排序；新增 `test_priority_and_next_action_are_deterministic_regardless_of_mastery_row_order`：人为把「解一元方程」的 `updated_at` 调新，仍断言 `root_causes[0]=整式化简`、`priority_target=整式化简`、`next_action=先补前置：去括号`、`focus_graph_node_id=g_simplify`。

## 3. 映射、三类 ID 与证据边界（B）

### 3.1 三套 ID 链路（最终轮 manifest 实测）

| 知识点（KP） | `knowledge_point_id`（知识库稳定 ID） | `graph_node_id`（个人图谱节点） | `map_node_id`（学习路线节点） |
|---|---|---|---|
| 去括号 | `kp_c7404507b57e` | `gn_bracket` | `map_bracket` |
| 整式化简 | `kp_04a3dbec0459` | `gn_simplify` | `map_simplify` |
| 解一元方程 | `kp_9eb5fd206d24` | `gn_equation` | `map_equation` |

（其余 3 个 KP 也均有全不相同的三套 ID；E2E A03/A04 统计 18 个 ID 全部唯一。）

- 入口：`knowledge_point_id` 是事实归属与证据查询的稳定主键；学习路线仍只认 `map_node_id`（`node_id` 不再写图谱 ID）；图谱选中只认 `graph_node_id`。`graph_bridge.resolve_knowledge_point_mapping` 从 `knowledge_map` / `knowledge_nodes` / 别名 / explicit link 生成映射及 `match_status`、`graph_match_candidates`。
- 严格映射优先级：**explicit > exact > normalized > alias > contained**；仅前四层可自动绑定。**contained 仅保留为弱候选**：`graph_node_id`/`map_node_id` 为 `None`、候选与 score 保留、`needs_confirmation=true`，不得自动绑定图谱/路线或触发先修/补弱/补测（返工后）。最高优先级多候选 → `ambiguous` 并列出候选，绝不静默挑一个；无候选 `unmatched`；学习路线 `map_*` 只取 map 节点（**绝不把 chapter 误当 map**）。
- 宽松的 GraphRAG `match_concept_to_node` / `align_labels_to_graph` 保留原样，避免影响既有检索。
- 先修诊断只采信可靠先修关系（`前置条件` / `推导` / `定义` / `map_prereq`），`相关` / `包含` / `举例` 不会把节点判成薄弱先修；`unlocks` 学习路线仍按全拓扑（含包含边）计算，保持原测试契约。先修条目同时带 `kp_id`、`knowledge_point_id`、`graph_node_id`、`map_node_id`。
- 旧数据兼容：`knowledge_point_id` 为空的历史作答只有「完整知识点名称全等」才回退，不做子串/题干匹配；旧补测记录以 `practice_unlinked_count` 明确披露；图谱重建后旧 `graph_node_id` 失效会在 UI 明示「原选中的图谱节点已失效（图谱可能已更新）」，保留该 KP 证据并可一键清除失效定位，不会永远停在「正在定位…」。

### 3.2 证据与边界

- 学生证据：`GET /api/student/knowledge-points/{kp_id}/evidence?subject_id=&limit=10`（新增）；服务端 `require_subject_read`，只能本人/本课程；按 `kp_id` 精确过滤。只返回脱敏 `recent_evidence`：题干、作答文本、对错、`attempt_kind`、`attempt_no`、`counted_in_mastery` 等；**不含正确答案、参考步骤、评分点、教师身份**；教师改判意见仅给脱敏后的类型/标签/备注。
- 教师证据：`GET /api/teacher/classes/{cid}/students/{sid}/knowledge-points/{kp_id}/evidence?limit=10`（新增）；校验教师对本课程/班级的双权限、学生确实在该班且在该课程有数据；可含教师视角的参考步骤、评分点、错因、全部现场补测记录与 `practice_summary`、教学建议；学生不可访问教师接口（403）。
- `attempts` 与 `evidence` 分离：`attempts_total` 是全部作答条数；`evidence_count` 只计「每题最新一次有效作答」（含自评/改判生效后的口径）；补测、草稿不算。
- 现场补测只写既有 `live_pretest_records`（`teaching.db`），**绝不写 `quiz_attempts`，不改正式成绩/排名/掌握度**；`record_live_pretest` 现在校验 `knowledge_point_id` 属于本课程学科并回写规范 KP 名、`assignment_id` 属于本班、`original_attempt_id` 属于该生同学科，无效抛 `TeachingError` 且不写库。
- 班级 profile 的 `statistics_scope` 明示「本次作业/时间范围正式成绩」与「全历史长期掌握」口径不同；原 `completion` 按整学科的独立问题未改。

## 4. 端到端链路与接口（C/D）

### 4.1 学生端（已验证的完整闭环）

1. `/me?subject=...&days=30` → `GET /api/student/feedback` → 首屏主卡 `priority_target`=整式化简（优先巩固）+ 最近 2 条真实作答 + `next_action` CTA「先补前置：去括号」。
2. 点击 CTA → `/student?subject=...&kp=去括号&node=map_bracket&action=prereq&graphNode=gn_bracket&kpId=...&days=30`；`action` 为一次性参数，消费后立即 `replace` 移除（URL 保留 subject/kp/node 等回跳信息）；使用已有题 `去括号：-2(x - 3) 的结果是？`，不发 `/tutor/stream` 或生成请求。
3. 真实作答 → `POST /api/tutor/practice/answer` → 写 `quiz_attempts` 练习记录 → 重算 mastery/FSRS → 返回 `/me?...tab=graph&node=gn_bracket&kp=kp...`。
4. 图谱 → `GET /api/student/knowledge-graph`（全学科 KP overlay，含未评估子项）；右栏证据 → 新 evidence 接口（或 feedback 的 `recent_evidence`）；证据的「巩固练习：去括号」→ 一次性 `action=adaptive_quiz` → `/student` 已有题 → 作答 → 再回 `/me` 图谱 tab，选中节点与证据保持/刷新。
5. 图谱 tab / 节点切换：`KnowledgeGraph` 受控 `focusedGraphNodeId`、`onNodeSelect`、`onGraphLoaded`、`hidePopup`；图中节点/下拉/URL/右栏证据同一选择逻辑；节点→KP→证据双向往返；切 tab 不重挂子页；**同一学科切 7/30/90 天不再卸载/重建公共图谱**（仅刷新反馈/统计/错题/成果/记忆 5 个接口）；`App.tsx` 的 `/me`、`/student` routeKey 改为只看 pathname，查询变化不再整页重挂（修复 C1b/C3 状态丢失）。
6. 异常与边界（韧性 R01–R14 全部 PASS）：反馈失败明确报错、不伪装未评估；个人热力失败回退课程概念图并标注「个人掌握暂不可用」且不展示伪个人状态；双失败显示可重试错误；失效节点明示；旧响应晚到不覆盖新周期；26 节点大图的隐藏目标自动展开 2 跳邻域（20/26 聚焦），切层级树仍选中目标；无图课程显示 graph-empty；390px 无横向溢出。

### 4.2 教师端（D1/D2）

1. 教师工作台学生索引 → 档案抽屉；首屏可见学生名/课程/统计口径；四分区与中文明细保留，新增「长期掌握（全历史）」列（只展示后端 `display_status_label`，不重算阈值）。
2. 列表行「在图谱中查看」只带该行 `graph_node_id`；无 `graph_node_id` 时不强选错误节点，显示 `graph_match_candidates` 候选（无节点候选禁用）与提示；图谱视图在宽抽屉内两栏（可换行），复用同一个 `KnowledgeGraph`（`classId/studentId`）与共用 `LearningEvidence`（`mode=teacher`）。
3. 「看原答卷」按行 `initialKpId`/`initialKpName` 精确筛选：有 ID 必须严格等；旧行无 ID 仅完整名称全等回退；手动输入只接受 KP ID 或完整名称全等。原答卷保留改判、步骤 diff、评分点、教师理由、改判历史；D1 证据 `去括号` 1 条负号错误 `3x-6-2x-6=x-12`，参考步骤/学生步骤/评分点可见。
4. 教师证据面板 →「现场补测」弹窗：显示当前/先修 KP 名称+ID；`KnowledgeGraphAction` 的 prereq 优先用先修项自身 `kp_id`，缺 ID 时不乱开补测；practice/adaptive_quiz/review 用当前 KP；保存 `record_live_pretest` 校验 + 防双提交；保存后档案/图谱/补测计数刷新且不丢当前节点与 KP。
5. 现场补测结果：教师图谱 `practice_summary_by_kp` / `practice_scope` 累计（不只前 100 条，`limit=None` 内部聚合；历史遗留补测按全名精确回退），`practice_unlinked_count` 明示未关联条数；档案 `practice_count` 同步；学生反馈 `practice_pretest_feedback` 收到脱敏建议（无 `teacher_id`/`teacher_user_id`）、`is_formal_score=false`；同学 B 不受影响；刷新后记录仍在；正式成绩/排名/attempts/evidence 均不变。

### 4.3 新增/扩展接口清单

| 接口 | 变化 | 权限/说明 |
|---|---|---|
| `GET /api/student/knowledge-points/{kp_id}/evidence` | 新增 | `require_subject_read`；本人、本课程；`subject_id` 必填；默认 limit 10；脱敏、无答案；支持旧行全名精确回退 |
| `GET /api/teacher/classes/{cid}/students/{sid}/knowledge-points/{kp_id}/evidence` | 新增 | 教师须为本课程教师且学生在该班；含参考步骤/评分点/补测全量聚合/教学建议 |
| `GET /api/student/feedback` | 响应加法扩展 | `priority_target`、`display_summary`、`statistics_scope`、每点 `display_status*`/`status_reason`/`long_term_confirmed`/`evidence_scope`/`recent_evidence`/`recommended_action`/`mistake_count`/三类 ID/候选；`next_action.focus_*`；保留旧 `stage/stage_label`、`next_action` 语义 |
| `GET /api/teacher/classes/{cid}/students/{sid}/graph` | 响应加法扩展 | 全学科 KP、`knowledge_point_links`（含未评估）、`learning_state` 统一判定字段、`practice_summary_by_kp`/`practice_scope`/`practice_unlinked_count` |
| 教师 profile / analytics / student feedback | 响应加法扩展 | `statistics_scope`、每 KP 映射、长期学习状态、推荐动作；保留旧字段；不改变旧完成率算法 |
| 既有 `record_live_pretest`（API 路径未变） | 行为收紧 | 校验 kp/assignment/original attempt 归属；规范 KP 名回写；无效拒绝且不写库；只写 `live_pretest_records` |

**无数据库结构迁移**：本轮未新增表/列；复用既有 `knowledge_points`、`knowledge_point_aliases`、`knowledge_map`、`knowledge_nodes`、`live_pretest_records`、`mastery` 等字段；`list_live_pretest_records` 增加 `limit=None` 无限参数仅内部聚合使用，旧默认行为保留。旧客户端忽略新增响应字段即可。

## 5. 变更清单、兼容与回退

### 5.1 修改（22 个 tracked 文件，`git diff --stat`：+4279/-658）

- **后端**：`services/mastery_service.py`、`services/graph_bridge.py`、`services/student_feedback.py`、`services/teaching_data.py`、`services/review_plan_service.py`、`services/class_analytics.py`；`api/routes/student.py`、`api/routes/teacher.py`。
- **前端**：`frontend/src/App.tsx`、`api/student.ts`、`api/teacher.ts`、`pages/ProfilePage.tsx`、`pages/StudentLearningPage.tsx`、`components/KnowledgeGraph/index.tsx`、`components/Teacher/AnalyticsPanel.tsx`、`Teacher/StudentAttemptsDrawer.tsx`、`Teacher/StudentsPanel.tsx`、`Teacher/fusion/LivePretestModal.tsx`、`Teacher/fusion/StudentProfileDrawer.tsx`、`components/TutorWorkspace/index.tsx`、`components/TutorWorkspace/PracticeCard.tsx`、`index.css`。
- 说明：`class_analytics` 只做加法与 scope 明示，不动既有五状态/得分率/完成率；`learning_data` 无需改动；未改默认模型配置。

### 5.2 新增

- 服务：`services/learning_evidence.py`（约 1000 行：范围/有效证据/脱敏序列化/快照/KP 状态/推荐动作/学生教师证据/补测聚合）。
- 前端：`frontend/src/components/LearningEvidence/index.tsx`（学生/教师共用证据面板）、`frontend/src/components/KnowledgeGraph/learningState.ts`（只做展示映射，**不重算阈值**）。
- 测试（7 个新文件，30 个新用例）：`tests/test_profile_spaced.py`（1，原始回归）、`test_profile_graph_phase1.py`（11）、`test_profile_mapping_phase1.py`（5）、`test_knowledge_evidence_phase1.py`（6）、`test_profile_state_matrix_acceptance.py`（4）、`test_profile_mapping_aggregation_acceptance.py`（2）、`test_profile_graph_phase1_api_acceptance.py`（1）。
- E2E/测量/文档：`scripts/e2e/e2e-profile-graph.cjs`、`seed_profile_graph_e2e.py`、`run_profile_graph_e2e.ps1`、`e2e-profile-graph-resilience.cjs`、`measure-profile-graph.cjs`；`docs/integration/09_PROFILE_GRAPH_E2E.md`、本文件。

### 5.3 回退方式

- 本轮全部在未提交工作区：`git diff` 可审计；要回退已修改 tracked 文件，在确认无其他并行改动后用 `git restore <上述文件>`（本报告未执行）；新增文件可删除（服务 `learning_evidence.py`、两个前端新目录/文件、7 个测试、5 个 e2e 脚本、2 个新文档）。不要用 `git reset --hard` / `git clean`；不要触碰正式 `data/`。
- 无 schema 迁移，回退代码无需回滚数据库；隔离 E2E 数据在仓库外可随时重建（seeding 会清空隔离目录，安全守卫拒绝仓库内路径）。
- 回退后 `frontend/dist` 需重新 build；旧 API 兼容字段仍在，但新前端字段缺失时按既有降级分支处理（如候选为空、非个人图谱显示公共概念图）。

## 6. 修复前后真实对比

| 场景 | 修复/改动前（实测） | 修复后（最终实测） |
|---|---|---|
| A1 同日 3 次答对（正应力） | `tests/test_profile_spaced.py` 首轮失败：档案 `developing`/「暂过待复测」，图谱 `mastered`/「已巩固」；`AssertionError ... assert 'mastered' == 'developing'` | 两处均 `developing`/「巩固中」，`evidence_count=3`，`spaced_review=false`；同一测试通过（跨日才 `mastered`，`long_term_confirmed` 仅长期确认才 true） |
| C3 学生针对性练习（去括号） | 答前证据 1、掌握 1/3≈33.3%、独立错 1、优先巩固、正式 A 作答 7 | 答对后证据 2、掌握 0.5、独立错 1、仍优先巩固且长期未确认；正式成绩/排名不变，学生总 attempts 7→8（新增练习，非正式作业归属）；回 `/me` 图谱仍选去括号且新证据出现，reload 保持 |
| D2 教师现场补测（去括号） | 补测计数/档案 `practice_count`=1，学生反馈 1 条补测建议；正式 attempts=8、evidence=2、mastery 不变 | 保存后计数 1→2（图谱 `practice_summary count=2,total=2`），reload 仍在且新观察可见；教师/学生界面均显示 2 条；学生页面无教师身份；同学 B 为 0 且无 A 文本；正式成绩/排名/attempts 仍不变；证据/掌握度不被补测污染 |
| 图谱节点失效（韧性） | 旧 URL `node=gn_removed_by_rebuild` 永久显示「正在定位所选节点…」（R07 首轮 FAIL，missing=0） | 图谱加载完成后明示「原选中的图谱节点已失效（图谱可能已更新）」，提供「清除失效定位」；清除后保留该 KP 证据（R07/R08 PASS） |
| 大图隐藏目标（韧性） | 未覆盖 26 节点大图折叠 | 目标不在默认 20 节点核心时自动展开聚焦邻域（20/26），目标高亮选中；切层级树仍 `data-node-id=deep_target`（R12/R13 PASS） |
| 快速切换日期（性能/一致性） | 切换 90 天时整页 loading 会卸载 Tabs → 重建图谱，实测 7 个 API（含 KG+evidence） | 保留已挂载页签/图谱：切 90 天只发 5 个近期数据接口，不发 KG/evidence 请求；tab 往返额外 0 请求；旧 `days=7` 延迟响应不覆盖新周期（R09） |
| `next_action` 排序（验收中新增） | 同一种子两次运行出现「先补前置：去括号」/「先补前置：整式化简」漂移，导致 A08/C1/C1b 5 项 E2E 波动 | `root_causes` 显式排序后两次整跑稳定为「先补前置：去括号」，`priority_target=整式化简`；新增回归用例锁定（人为调新另一行 `updated_at` 仍稳定） |

**同一隔离种子最终轮**：`subject=course_645d55f3b6`、`class=class_97b74078ed7b`、`assignment=asg_df82883ca43f`、6 KP / 6 图节点 / 5 边 / 9 正式题 / 12 条历史作答 / 2 条预置补测；学生 A=陈小甲、B=周小乙、教师=林老师；公共图谱 SHA-256 `e9cbca4725e3a735…` 全程未变且无个人字段。

## 7. 验收矩阵

| 项 | 结果 | 证据/边界 |
|---|---|---|
| A1 统一判定 | **PASS** | A1 原始回归、统一状态矩阵、跨日/同日/遗忘/0 分/无证据；E2E C1/C2 同值 |
| A2 状态覆盖与边界 | **PASS** | 新测试 + 既有 `test_phase1_hardening` / `test_mastery_rebuild` 等定向通过；E2E 六状态 |
| A3 证据、自评与改判口径 | **PASS** | 自评/改判/重做/有效证据单测 + API 验收；E2E 教师改判未跑 UI（改判路径由既有测试与 API 测试覆盖） |
| B1 三类 ID 与跳转往返 | **PASS** | E2E A03/A04、C1 CTA → student → answer → `/me` 图谱选中 → 证据；URL 双向；`node_id` 不含图 ID |
| B2 严格映射/歧义/重建/多 KP/无路线 | **PASS** | `test_profile_mapping_phase1` + 聚合验收 + 韧性 R07/R08/R12/R13；部分为 service 级，无全 UI 全组合穷举 |
| C1 首屏主卡真实数据 | **PASS** | E2E C1_01–C1_08、B01/B02；priority_target/next_action/真实证据 |
| C2 隔离、一致性与竞态 | **PASS** | A/B 两学生数据、跨学科/权限 403、公共图谱文件不变；R09 旧响应不覆盖；tab 往返 0 请求、切日期不重建图；教师端请求 seq 代码与 D1/D2 API 隔离，教师快速切换旧响应未单独注入 |
| C3 失败/无图/失效/大图/移动 | **PASS** | E2E C3、N、M 全部；R01–R14 全部（反馈 503、个人图 503→公共图、双 503、失效节点、大图 26 节点、树图保持）；无 pageerror |
| D1 教师档案与图谱联动 | **PASS** | E2E D1_01–D1_09（行级定位、图谱弱项、原答卷精确筛选、步骤 diff、评分点、理由） |
| D2 补测、权限与回流 | **PASS** | E2E D2_00–D2_15、P01–P13；教师/学生不同身份；未授权 POST 不写库；跨学生不泄漏；正式成绩/掌握度不变 |
| 与基线性能对比 | **NOT VERIFIED** | 未在同一样例对 8d81947 做等效的网络/耗时插桩；仅记录当前绝对值（`8.4），不计算提升百分比 |
| 真实在线模型 | **NOT VERIFIED** | 按要求模型 Key 门禁全 false；针对性练习只用已有题；不触发出题/流式模型 |
| 旧 `e2e-integration.cjs` 40 项 | **NOT RE-RUN** | 本轮只跑新增 144 项 E2E + 15 项韧性 + 测量脚本；未宣称旧 40 项通过 |

## 8. 验证记录

### 8.1 静态检查与构建

- `venv/Scripts/python.exe -m ruff check .` → **All checks passed!**（0）
- `git diff --check` → **exit 0**（已清理 `frontend/src/index.css` 文件末尾多余空行）
- `cd frontend; npm.cmd run lint` → **exit 0**（`--max-warnings 0`）
- `cd frontend; npx.cmd tsc --noEmit` → **exit 0**
- `cd frontend; npm.cmd run build` → **exit 0**，最终 build **11:06:10**（16.49s）；未加 `manualChunks`；保留路由级懒加载；`dist/index.html` 仅引用 `/assets/index-RRPkUAo-.js`（990.88 kB / gzip 322.99 kB）。

### 8.2 pytest（venv，conftest 隔离，禁止 unittest）

- **基线 A1**：修复前 `tests/test_profile_spaced.py::test_same_day_success_needs_spaced_review_in_both_views` 1 failed；修复后通过（断言未改）。
- **最终定向 16 个相关文件**：**108 passed**（`tests/test_profile_spaced.py`、`test_profile_kg_chain.py`、`test_profile_graph_p1.py`、`test_graph_bridge_and_feedback.py`、`test_mastery_rebuild.py`、`test_phase1_hardening.py`、`test_teacher_grading.py`、`test_teacher_student_fusion.py`、`test_assignment_attribution.py`、`test_teaching_context_privacy.py`、`test_profile_graph_phase1.py`、`test_profile_mapping_phase1.py`、`test_knowledge_evidence_phase1.py`、`test_profile_state_matrix_acceptance.py`、`test_profile_mapping_aggregation_acceptance.py`、`test_profile_graph_phase1_api_acceptance.py`）；退出码 0。
- **全量最终一轮**（最终后端代码，含 `root_causes` 排序修复与新增回归）：`venv/Scripts/python.exe -m pytest tests -q -n 4 --tb=short --junitxml=...` → **exit 0**，**1252 个用例：1245 passed + 7 skipped；0 failed / 0 errors**；JUnit `tests=1266`（含 14 个 `subtests`）、耗时 **271.1s**（约 4 分 31 秒）。7 个 skip 全为既有环境项（缺 RAR 样本 3、缺本地 models 目录 1、LibreOffice/Office 不可用 2、缺真实原始文件 1）。日志/JUnit：`E:/WORKBUDDY/Game/git_text_e2e_phase1_pytest/pytest-final.log|xml`。
- 前一轮全量（排序修复前最终后端）曾为 1244 passed + 14 subtests + 7 skipped / 0 failed / 0 errors（约 345s）；排序修复后已重跑全量并在上条给最终数字。修复后额外的反馈相关旧测试（`test_phase2_agent`、`test_learning_loop_phase1`、`test_recheck_spacing`、`test_teaching_context_mastery_basis`）55 passed。

### 8.3 真实浏览器 E2E

- **`run_profile_graph_e2e.ps1` 最终整跑**（2026-12-26 11:06:23–11:06:59 本地；dist 11:06:10；seed 重置）：**144 PASS / 0 FAIL / 144 total**；0 pageerror；0 unexpected console error（仅 2 条无图谱课程的预期 404 噪声）。覆盖 A、C1/C1b/C2/C3、B、D1、D2、P、N、M、G（公共图谱未变）全段；见 `e2e-report.json` / `e2e-console.log`。
- **补充韧性 `e2e-profile-graph-resilience.cjs`**：**15 PASS / 0 FAIL / 15 total**（R00–R14）；失败注入走 Playwright 路由拦截，不需要改业务代码；26 节点大图在独立新增课程中创建，非正式数据。见 `resilience-report.json`。
- 截图共 **32 张**（E2E 24 + 韧性 7 + 测量 1）；关键截图见 `10 链接。模型 Key 门禁每轮均验证 4 个模型 `has_api_key=false`（`e2e-disabled-xxx` 占位，不改 `.env`）。
- 注意：`run_profile_graph_e2e.ps1` 会清空隔离截图目录；全量 pytest JUnit 已另存 `git_text_e2e_phase1_pytest/`。E2E 测试账号口令由 seed 每次随机生成并只写入仓库外 manifest（`E2E_TEST_PASSWORD` 可覆盖），不在源码/文档/截图/报告中。

### 8.4 当前版本性能观测（绝对值；无可靠基线对照）

- 环境：Windows 11 `10.0.22631`，Intel Core Ultra 9 185H（22 逻辑核），31.6 GB RAM，Node v24.15.0，Edge 130.0.2849.56，1440×1000，headless；本机隔离 uvicorn + 本地 SQLite/JSON（无真实模型/外网）；样本：6 KP / 6 图节点 / 5 边 / 9 正式题 / A 学生 7 条初始作答 + 预置补测 2。
- 方法：`scripts/e2e/measure-profile-graph.cjs` 用 Playwright 记录 `request` 与 `performance.getEntriesByType("resource")`，测 `/me` 首屏到 `profile-priority-kp` 可见、主卡进入图谱到 `evidence-attempts` 可见；完整原始结果 `performance-measurement.json`。
- **`/me` 首屏（30 天）**：到主卡可读 **1006 ms**；**11 次 API 请求**（9 个不同端点；含 health/ready×2、auth/me×2：课程/学科/反馈/统计/错题/成果/记忆）；`/me` 本次加载 28 个 JS resource，`transferSize` 合计约 **2.90 MB**（其中共享 chunk `learningState-*.js` 1.13 MB、入口 `index-*.js` 0.99 MB、markdown 0.37 MB；均为此前已存在的大依赖/共享块，本轮未加 manualChunks 也未做包体优化）。
- **从主卡进入图谱并加载证据**：到 `evidence-attempts` **428 ms**；新增 **3 次 API 请求**（`/student/knowledge-graph`、`knowledge-points/{kp}/evidence`，其中 1 个重复/预检，2 个不同路径）。
- **切换 tab 再回图谱**：**0 次 API 请求**（keep-alive，无重复拉取）。
- **图谱打开时切 90 天**：**5 次 API 请求**（feedback/quiz stats/wrong/artifacts/memory），**不再请求 KG/evidence**（未保留挂载前为 7 次且重建图谱）；旧请求晚到不覆盖新周期（R09）。
- 以上为单机一次观测，不是统计分布；**未做 8d81947 同一样例的等效测量，因此没有「性能提升百分比」**，不能把本表当作前后对比。当前首屏 JS 总量偏大是既有共享依赖问题，建议列为后续性能项。

### 8.5 接口/隔离样例（最终轮，脱敏）

- 学生 A `priority_target`：`knowledge_point=整式化简`、`display_status=weak`、`display_status_label=优先巩固`、`mastery_level=0.25`、`evidence_count=2`、`wrong_count=2`、`match_status=exact`、`map_node_id=map_simplify`；`next_action.label=先补前置：去括号`、`kind=prereq`、`focus_knowledge_point_id=kp_04a3dbec0459`、`focus_graph_node_id=gn_simplify`。
- 学生证据：`去括号` 首选 `recent_evidence` 含错题 `3x-6-2x-6=x-12` 与 `error_note=负号错误…`，无 `reference_answer`/`reference_steps`/`scoring_detail`/教师 ID；教师同 KP 的 evidence 含上述答案侧字段与两条补测聚合（不泄漏学生隐私字段）；未授权教师/学生 403。
- 权限：P01–P13 全部 PASS；未授权 POST 被拒且 A 的 `live_pretest_records` 仍为 2（不写库）；跨课程/跨学生访问 403。完整原始响应仅在仓库外 E2E 数据目录（非正式数据、无真实密钥）。

## 9. 未验证、缺口与下一阶段建议

1. **性能前后对比**：只测当前绝对值（`8.4），无可比基线；不报告提升比例。若需对比，应在同一个 seed 数据上对 8d81947 与当前 build 各跑同一插桩脚本 3 次取中位数。
2. **真实模型**：按要求禁用 Key/联网，未验证真实 LLM 判分、出题与流式 tutor；针对性练习走已有题 + 真实 `practice/answer`/mastery 重算。
3. **教师快速切换的旧响应注入**：学生时间范围竞态、教师端 API 权限/隔离与请求 seq 已有；未单独做教师 UI 快速切换延迟注入的 Playwright 用例。
4. **旧 E2E**：未重跑 `scripts/e2e/e2e-integration.cjs` 的 40 项；新增 144 + 15 项不替代旧套件回归。
5. **现有独立问题**：班级完成率按整学科统计未改（用户说明独立维护）；`StepDiffDrawer` 首个分歧后剩余参考步不渲染为既有行为（本轮未改，D1_07 按实际断言）。
6. **包体/首屏**：`/me` 首屏当前实测加载 ~2.90 MB JS（共享依赖为主），本轮未做拆包/按需裁剪（严禁随意 manualChunks，AGENTS 教训）。建议后续以路由/组件按需加载与 ECharts 按需注册来优化，并以基线对比证明。
7. **环境 skip**：全量 7 个 skip 为既有环境项（RAR 样本、本地模型、Office、原始文件）；不是本轮回归。
8. **后续产品决策**：`student_feedback.build_profile_generation_directive` 的旧阈值是否继续统一复用（本轮核心展示/API 已统一；未改该 directive 以免影响旧调用）；映射歧义候选是否允许教师手工指定；大图 >100 节点性能与折叠策略压测。

## 10. 可复核入口

- 一键 E2E：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e/run_profile_graph_e2e.ps1`（无需先手动 seed；会重置隔离数据与截图目录）。
- 补充韧性：启动隔离服务后运行 `node scripts/e2e/e2e-profile-graph-resilience.cjs`（需要已有 seed；会创建额外大图课程，均在仓库外数据目录）。完整前提/命令/截图清单见 [09 E2E](09_PROFILE_GRAPH_E2E.md)。
- 当前性能：启动隔离服务后 `node scripts/e2e/measure-profile-graph.cjs`。
- 隔离证据目录：`E:/WORKBUDDY/Game/git_text_e2e_phase1_shots/`；关键截图：`C1-01-profile-first-screen.png`、`C2-01-graph-simplify-selected.png`、`C2-02-graph-bracket-evidence.png`、`C3-02-practice-answered.png`、`C3-03-profile-returned-updated.png`、`D1-03-teacher-graph-bracket-evidence.png`、`D1-05-teacher-step-diff.png`、`D2-01-after-pretest-count2.png`、`D2-03-student-reentry-pretest.png`、`R-01-feedback-error.png`、`R-04-stale-node-state.png`、`R-06-large-graph-target.png`。
