# 03 数据模型映射与加法迁移方案

## 1. 双方数据模型逐字段映射表

| 比赛版概念/字段 | master 既有结构 | 分类 | 落地实现 |
|---|---|---|---|
| `Question.fullScore` | `quiz_questions` 无分值列 | 需加法扩展 | 新增 `quiz_questions.full_score REAL DEFAULT 1.0`（旧题默认 1.0） |
| `Question.scoringPoints` | 无 | 需加法扩展 | 新增 `quiz_questions.scoring_points_json TEXT`（无则留空，不编造） |
| `Question.referenceAnalysis`（参考步骤） | 仅 `explanation` 文本 | 需加法扩展 | 新增 `quiz_questions.reference_steps_json TEXT`（对学生 `to_public` 隐藏，仅下发 `has_reference_steps`） |
| `Question.hints` | 无 | 需加法扩展 | 新增 `quiz_questions.hints_json TEXT`（非答案元数据，供 `PracticeHints`） |
| `TextbookSource`（硬编码 B01-B08） | `page_index.db` + `pdf_map.display_page()` | 改造映射 | 新增 `quiz_questions.textbook_source_json TEXT`，并由 `review_plan_service.find_textbook_sources` 动态查询 `page_index`（0 基 `page` + 1 基 `display_page`） |
| `StudentAnswer.score / fullScore` | `quiz_attempts.is_correct`（0/1/NULL） | 需加法扩展 | 新增 `quiz_attempts.score REAL`、`quiz_attempts.full_score REAL`；旧记录通过 `derive_attempt_score_and_status()` 自动按 `is_correct` 与 `full_score` 兼容推导 |
| `ScoringPoint`（`Q015P1=1`） | 无 | 需加法扩展 | 新增 `quiz_attempts.scoring_detail_json TEXT` 与规范化表 `attempt_scoring_points` |
| `StudentAnswer.steps` | 无 | 需加法扩展 | 新增 `quiz_attempts.student_steps_json TEXT` |
| 五状态语义（有效得分/有效零分/待评分/未作答/本次未测） | 仅 `grade_status` | 需加法扩展 | 新增 `quiz_attempts.result_status TEXT` 及统一函数 `derive_attempt_score_and_status()`；待评分/未作答/本次未测绝不按 0 分处理 |
| `ReviewPlan`（原 localStorage/JSON） | 无 | 需加法扩展 | `teaching.db` 新增 `review_plans` 表，落库保存三段论方案及发布溯源 |
| `LivePretest` 练习记录（原 localStorage） | 无 | 需加法扩展 | `teaching.db` 新增 `live_pretest_records` 表，严格独立于 `quiz_attempts` |
| 补弱任务回流 | `assignments` + `learning_tasks.assignment_id` | 直接映射 + 加法扩展 | `assignments` 新增 `source_review_plan_id TEXT` 与 `purpose TEXT DEFAULT 'regular'` |
| `demoData / dataSource / bundle JSON` | 无 | 仅比赛演示 | **不引入主线** |

## 2. 加法迁移与旧库兼容保障

- 所有新增列均通过 `learning_data.ensure_columns()` 和 `teaching_data._ensure_assignment_columns()` 幂等执行，**不删表、不改写旧列语义**。
- 新表 `attempt_scoring_points`、`review_plans`、`live_pretest_records` 均使用 `CREATE TABLE IF NOT EXISTS`。
- **回滚方案**：若需回退，只需切换回 `master`（`64733a7`）；SQLite 读取侧忽略新增可空列，旧代码打开已迁移库完全兼容、无数据丢失。
- **验证证据**：`tests/test_teacher_student_fusion.py::test_legacy_db_additive_migration_and_five_state_derivation` 在隔离临时库构造老表与历史记录，验证补列幂等、旧记录不丢且五状态推导正确。
