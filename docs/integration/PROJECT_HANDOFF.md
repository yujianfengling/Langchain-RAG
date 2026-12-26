# 知学 AI 教育平台｜当前项目交接

> 2026-12-26 · 第一阶段「个人学情档案与知识图谱融合」已通过第三次独立复验，用户已正式签收。下一步在新会话中规划第二阶段，目标待用户选定。

## 版本与接手

- 分支 `master`，签收时 HEAD 为 [`phase1-profile-graph-20261226`](https://github.com/yujianfengling/Langchain-RAG/tree/phase1-profile-graph-20261226) 指向的提交，父提交 `8d81947`。第一阶段代码、测试、脚本及文档随标签归档，无待合入的阶段成果或待续跑的验收任务。
- 先读 [AGENTS.md](../../AGENTS.md)，运行 `git rev-parse --show-toplevel`、`git rev-parse --short HEAD` 和 `git status --short --branch -uall`。如已产生后续改动，请保留并核对与签收版本的差异。
- [签收记录与复跑方法](13_PHASE1_ACCEPTANCE.md) 汇总最终结论。历史材料按需查看 [隔离环境](09_PROFILE_GRAPH_E2E.md)、[首次交付](10_PROFILE_GRAPH_PHASE1.md)、[返工](11_PROFILE_GRAPH_PHASE1_REWORK.md)、[掌握度修复](12_MASTERY_REVIEW_FINAL_FIX.md)。早期报告的提交和验收状态仅代表当时现场。

## 后续开发须保持的行为

- `services/mastery_service.py` 与 `services/learning_evidence.py` 保留每题独立证据和最近一次有效复习，权重分别为 1 和 0.5。重复练习不会覆盖独立作答或无限累加。看答案后作答仅留历史，待判分不计零分，有效的 0 必须保留。自评只采信改错方向。
- `services/student_feedback.py` 区分优先巩固目标与下一步动作。学生可先练前置知识点，再回到图谱核验证据。最新复习出错后，建议与状态均应体现仍需巩固。
- `services/graph_bridge.py` 区分知识点、图谱节点和地图节点 ID。按 `node.learning_state.knowledge_point_links[]` 核实归属，歧义时保留候选。教师看原卷和长期学情时保持权限隔离，练习及现场补测不进入正式作业成绩。

## 验收与边界

- 全量 pytest 1342 通过、7 跳过。DSH 掌握度浏览器断言 1467 项、旧流程 478 项通过。独立复验定向测试 110 项、浏览器断言 232 + 176 项通过，7 次实提交对应 7 行记录，师生五处显示一致。详见签收记录。
- 未验证在线模型、真实跨日及高并发。图谱“有效证据”只统计独立作答，可考虑单列复习数。此项为非阻断建议，尚未排入第二阶段。

## 下一步

新会话先比较候选方向，由用户确定目标。规划完成的标准是明确目标用户、核心使用流程、范围边界、验收样例和风险，然后再按用户决定安排开发。继续使用隔离数据与离线测试，保护正式 `data/`、`git_text_release` 和历史证据。
