# 02 功能融合矩阵（Feature Matrix）

| 能力 | 来源 | 融合后落地位置 | 真实数据源 | 状态 |
|---|---|---|---|---|
| 课程/班级/邀请码/成员管理 | `master` | `ClassesPanel` | `teaching.db` | 保留 |
| 课程资料与知识库构建/回滚 | `master` | `MaterialsPanel` | `teaching.db` + FAISS/BM25 | 保留 |
| AI 教案与版本管理 | `master` | `LessonPlansPanel` | `teaching.db` | 保留 |
| 作业发布/归属隔离/迟入班补建 | `master` | `AssignmentsPanel` + `assignment_service` | `teaching.db` + `learning.db` | 保留并扩展 `purpose`/`source_review_plan_id` |
| 五状态统计与合并口径得分率 | `redesign` 思路 → `master` 实现 | `class_analytics.class_overview` + `AnalyticsPanel` | `quiz_attempts` + `quiz_questions` | 已融合 |
| 按单次作业独立统计 + 历次走势 | `redesign` 思路 → `master` 实现 | `AnalyticsPanel` 作业筛选 + `assignment_trends` | `source_task_id` 严格归属 | 已融合 |
| 学生得分率分段分布 | `redesign` `ExamOverview` | `AnalyticsPanel` ECharts 柱状图 | `score_bands` | 已融合 |
| 学生得分率并列同名次排名 | `redesign` `ClassRanking` | `fusion/ClassRanking.tsx` | `ranking` | 已融合 |
| 两班共同题对比（全部/仅共同题） | `redesign` `BarCompare` | `fusion/BarCompare.tsx` | `GET /teacher/courses/{id}/analytics/compare` | 已融合 |
| 薄弱知识点→题目→学生→答卷下钻 | `master` + `redesign` | `AnalyticsPanel` + `getQuestionStudents` | `GET /teacher/classes/{id}/analytics/questions/{qid}/students` | 已融合 |
| 四分区个人学情档案（正式/练习分离） | `redesign` `StudentProfile` | `fusion/StudentProfileDrawer.tsx` | `GET /teacher/classes/{id}/students/{sid}/profile` | 已融合 |
| 解题步骤 diff（单调等价对齐） | `redesign` `StepDiffDrawer` + `stepDiff.ts` + `expr.ts` | `fusion/StepDiffDrawer.tsx` + `StudentAttemptsDrawer` | `quiz_attempts.student_steps_json` + `quiz_questions.reference_steps_json` | 已融合 |
| 评分点与部分得分改判 | `redesign` 思路 → `master` 扩展 | `teacher_grading.regrade_attempt` + `StudentAttemptsDrawer` | `attempt_scoring_points` + `quiz_attempts.score` | 已融合 |
| 三段论讲评方案（优先/暂缓/补测观察） | `redesign` `review_plan.py` / `ReviewPlanPanel` | `services/review_plan_service.py` + `fusion/ReviewPlanPanel.tsx` | `teaching.db: review_plans`（非 localStorage） | 已融合 |
| 讲评方案一键发布补弱作业→学生任务闭环 | 融合新增 | `POST /teacher/review-plans/{id}/publish` | `assignments` + `learning_tasks` | 已融合 |
| 现场补测与分步提示（不改正式成绩） | `redesign` `LivePretest` / `PracticeHints` | `fusion/LivePretestModal.tsx` + `fusion/PracticeHints.tsx` | `teaching.db: live_pretest_records`（非 localStorage） | 已融合 |
| URL 上下文持久化（刷新不丢状态） | `redesign` `teacherContext` | `TeacherPage.tsx` searchParams | `courseId/classId/assignmentId/days/section/view` | 已融合 |
| 游客设备绑定登录（`/auth/guest`） | `redesign` | — | — | **舍弃**（安全风险） |
| 官方赛题 bundle 与防外发策略 UI | `redesign` | — | — | **不挂载主线**（按产品决策） |
| AI 备课助教 | `master` | `TutorAssistantPanel` | `master` 知识库 + LLM | 保留 |
