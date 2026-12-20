# 04 前后端融合架构说明

## 1. 整体架构图

```mermaid
flowchart LR
  subgraph FE["前端（AntD + React Router 懒加载）"]
    TP["TeacherPage (URL 状态持久化)"]
    AP["AnalyticsPanel (作业筛选 / 五状态 / 分布 / 趋势 / 排名 / 两班对比 / 下钻)"]
    SP["StudentsPanel + StudentProfileDrawer (四分区档案)"]
    SAD["StudentAttemptsDrawer + StepDiffDrawer (步骤 diff / 评分点改判)"]
    LP["LivePretestModal + PracticeHints (现场补测 / 分步提示)"]
    RP["ReviewPlanPanel (预算取舍三段论 / 一键发布补弱)"]
    STU["学生端 (原体验零退化 / 接收补弱作业任务)"]
  end

  subgraph BE["后端（FastAPI 单一权威服务层）"]
    TR["api/routes/teacher.py"]
    QR["api/routes/quiz.py"]
    CA["services/class_analytics.py"]
    TG["services/teacher_grading.py"]
    RPS["services/review_plan_service.py"]
    AS["services/assignment_service.py"]
    QS["services/quiz_service.py"]
    PI["services/page_index.py"]
  end

  subgraph DB["SQLite（隔离数据目录，无 localStorage 业务存储）"]
    LL["learning_loop.db (quiz_questions / quiz_attempts / attempt_scoring_points)"]
    TD["teaching.db (assignments / review_plans / live_pretest_records)"]
    LN["learning.db (learning_tasks)"]
  end

  TP --> AP & SP & RP
  AP --> SAD & SP
  SP --> LP & SAD
  AP --> TR
  RP --> TR
  LP --> TR
  SAD --> TR
  STU --> QR
  TR --> CA & TG & RPS & AS
  QR --> QS
  CA --> LL & TD & LN
  TG --> LL
  RPS --> LL & TD & PI & AS
  AS --> TD & LN
  QS --> LL
```

## 2. 关键工程决策

1. **单一权威统计口径**：全部班级/作业/排名/对比/档案统计收口在 `services/class_analytics.py`，严格沿用治理轮 `source_task_id` 归属规则，不保留第二套前端或演示数据统计逻辑。
2. **正式成绩与练习记录隔离**：`live_pretest_records` 仅存现场补测观察记录，进入档案第 ④ 分区并可参与讲评方案重算，绝不写入 `quiz_attempts`。
3. **答案隔离不放松**：`quiz_service.to_public()` 仅透传 `full_score`、`scoring_point_labels`、`hints`、`has_reference_steps`、`textbook_source`；标准答案、`reference_steps` 与解析仍仅在提交后或授权教师端返回。
4. **样式与受限算法诚实口径**：
   - 所有新增样式封装于 `frontend/src/components/Teacher/fusion/teacherFusion.css` 并统一 `.tf-` 前缀，学生端零污染。
   - `expr.ts` 严格限于线性整式化简；超出范围的题型/步骤返回 `null`，界面显式标注「待人工核对」，绝不编造判分。
5. **URL 上下文恢复**：`TeacherPage` 将 `courseId`、`classId`、`assignmentId`、`days`、`section`、`view` 同步至 URL 查询参数，刷新与前进/后退均可恢复上下文。
