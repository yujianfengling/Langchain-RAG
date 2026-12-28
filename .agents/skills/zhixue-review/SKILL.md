---
name: zhixue-review
description: 审查指定 Git 分支、提交或 PR 的代码与文档变更，聚焦跨用户/跨课程越权、答案与私有资料泄露、正式成绩与练习混用、数据库迁移及测试断言削弱等风险。适用于交付复核、集成前审查或独立验收时。
---

# zhixue-review · 目标版本独立审查

遵循 [AGENTS.md](../../../AGENTS.md) 与 [技术约定](../../../docs/development/TECHNICAL_CONVENTIONS.md) §4–§13。

## 审查第一步：对准实际交付版本（绝不误审旧分支）

```bash
git fetch origin
git ls-remote origin refs/heads/<分支名>
git log --oneline <基线>..<目标SHA或origin/分支名>
git diff --stat <基线>...<目标SHA或origin/分支名>
```

需要运行测试或检查时，优先使用独立工作树（`git worktree add ../review-<编号> --detach <目标SHA>`）或新的本地验证分支（**不要用 `checkout -B` 覆盖既有分支**），核对 `git rev-parse HEAD` 等于待审提交。

## 必查风险清单（按影响分级）

### A. 阻断级（复现即驳回）
1. **跨用户 / 跨课程 / 非目标生越权**：
   - 作业定向范围是否统一经 `services/assignment_scope.py`（SQL `NULL` 兼容整班，其余异常名单一律 fail-closed）？
   - 组卷预览/导出 Word 答案是否仅限授课教师/管理员/个人学科创建者？
   - 所有鉴权是否在服务端完成（不信任请求体 `user_id`、`is_correct`）？
2. **答案与私有资料提前泄露**：
   - 学生端及普通重练入口是否走 `quiz_service.to_public(..., check_visibility=True)`，未下发 `reference_answer`、`explanation`、`correct_option_id`、`reference_steps` 或 `teacher_only` 教材元数据？
   - “重做错题”是否误调 `get_wrong_question_detail` / `reveal_answer` 提前登记揭晓或暴露解析？
3. **正式成绩与练习混用 / 错误归属 / 重复统计**：
   - 练习、现场补测（`live_pretest_records`）是否污染 `quiz_attempts` 或改写正式作业成绩？
   - 教师任务是否改为逻辑归档（`archived_at`），无跨库物理 `DELETE`？
   - 合并得分率是否保持 `得分和 ÷ 满分和` 且五状态（`valid_score`/`valid_zero`/`pending_grade`/`unanswered`/`not_in_scope`）不把未测/未答/待评当 0 分？
4. **数据库迁移破坏历史数据 / 测试断言被削弱**：
   - 新列/新表是否加法扩展、幂等升级、兼容旧库？
   - 是否为让测试变绿而删除/放宽旧断言或无理由 `skip`？
5. **敏感信息与隔离破坏**：
   - 是否有真实 API Key、`.env`、`config/local_secrets.json`、`data/*.db`（含 `-wal`/`-shm`）、真实学生数据或个人绝对路径混入暂存/提交？

### B. 非阻断观察（登记待办，不无限返工）
- 局部代码重复、命名/注释改进、低风险历史兼容边界、非核心视觉瑕疵。

## 审查结论输出格式

1. **实际审查版本**：基线 SHA、交付 SHA、改动文件数。
2. **阻断问题（如有）**：`文件:行号` + 影响面 + 最小复现条件/命令 + 实际 vs 预期。
3. **非阻断建议（如有）**：明确标注“建议登记为后续待办，不阻断签收”。
4. **未验证范围**：如未跑浏览器 E2E、未测真实模型、未测存量旧库快照等。
5. **建议判定**：通过 / 有条件通过（写明是否影响试点） / 驳回返工。
