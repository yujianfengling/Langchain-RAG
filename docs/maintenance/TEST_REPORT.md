# TEST_REPORT — 自动化测试、业务验收与剩余风险

## 1. 自动化测试

| 检查 | 结果 | 说明 |
|---|---|---|
| 后端全量 pytest（-n 4） | **1225 项：1219 通过 / 0 失败 / 0 错误 / 6 环境跳过**（最终轮 242s，junit-final.xml） | 中段一轮曾 1 失败（test_demo_readiness mock 旧入口，已同步修复）；RAG-33 尝试触发契约冲突已回退 |
| 新增回归 tests/test_assignment_attribution.py | 9/9 PASS | 作业归属 A-H 场景（串作业/练习/重做/改判/完成/跨班/迟入班/幂等） |
| test_incremental_ingest（更新+新增） | PASS | BM25 同步追加/重启存活/自愈重建 |
| test_import_vision_batch（更新） | PASS | 同学科合批一次发布断言 |
| ruff check . | All checks passed | 保持清零约定 |
| 前端 tsc --noEmit | 0 错 | 基线亦 0 错 |
| 前端 eslint --max-warnings 0 | **0 错 0 警** | 基线 2 错 1 警（MaterialsPage 条件 hooks + TutorWorkspace 多余依赖）已修 |
| 前端生产构建 | PASS（21.3s） | 产物体积与基线持平 |

7 项环境跳过（与基线一致，非本轮引入）：真实 RAR 样本×3、DEEPSEEK_API_KEY（测试会话不配付费键）、本地 models/ 目录、真实原理解析器、LibreOffice/Office 转换。

## 2. 真实业务验收（Playwright + 系统 Edge，隔离服务器 8011 + demo 数据副本）

脚本：perf/e2e-governance.cjs；最终轮 **34 PASS / 0 FAIL / 1 BLOCKED**（logs/e2e-final.log，截图 shots/）。

| 链路 | 覆盖 | 结果 |
|---|---|---|
| A 学生学习 | UI 登录→学习页→AI 问答流式（引用角标）→任务页→学情档案 | PASS（A5 练习入口 BLOCKED：需知识点节点上下文，出题能力已由 B6 验证） |
| B 教师教学 | UI 登录→建课程→建班级→上传资料→重建知识库→AI 出题→建作业→发布→课程列表→学情接口 | 全 PASS |
| C 师生联动 | 发布后学生入班→自动获得任务→作答→完成→教师见作答→改判→学生见改判回流→统计一致→作业页渲染 | 全 PASS（C2-C8，归属修复核心验收） |
| D AI 知识库 | 上传标记资料→重建→提问命中来源（sources=1）→删除→再问来源不含已删资料 | 全 PASS |
| E 长期稳定性 | 连续切换 6 页→多轮指代追问→停止生成→换账号→不串课程数据→控制台无运行时错误 | 全 PASS |

验收中确认的产品行为：幂等令牌跨轮重复提交返回既有结果（正确）；/api/chat 顶层响应形状；教师级作答端点按学生首个匹配班级解析（跨班场景应用班级范围端点）。

## 3. 数据库兼容性

- 无 schema 结构变更；全部为加法/查询层改动。quiz_attempts.source_task_id、learning_tasks.assignment_id 为既有字段，本轮启用其归属语义。
- 历史数据兼容：真实数据中作业作答自功能诞生即携带任务 ID（前端 29e1fa3 起）；无任务的自主练习不计入作业（业务规则 B）。
- 存量迟入班学生：打开作业时自愈补建任务（test_G2）。
- BM25 增量同步对旧索引：分词器版本不符时按 FAISS 全量自愈重建（test_bm25_survives_reload_and_self_heals）。
- 隔离验证：所有测量/E2E 在 demo_data 选择性副本上进行，用户原始数据与主仓库 data/ 未写入。

## 4. 性能对比

见 PERFORMANCE_REPORT.md。核心：学生作业列表 −83%（N+1 批量化，两轮独立重测确认）；冷启动/首屏/RAG 热检索持平（无倒退）。

## 5. 剩余问题与风险

| 项 | 级别 | 说明 |
|---|---|---|
| torch CPU 构建，RTX 4060 未利用 | 环境决策 | 设备逻辑已就绪；装 CUDA torch 需用户批准（任务禁止擅自变更 CUDA 环境） |
| RAG-11 预算计数口径 | P1 遗留 | max_llm_calls 只数轮次/工具步；建议 usage_ledger 差值口径，融合后实施 |
| RAG-33 覆盖上传陈旧窗口 | P2 遗留 | chat 重建前可能召回旧版本（既有行为，有"请重新构建"提示）；统一校验与历史内容保护契约冲突，已回退 |
| FE-04/05/17 死代码簇/死导出 | P2 遗留 | 融合保护与旧 UI 恢复预期未定，名单见 CLEANUP §6/§7 |
| FE-21 大列表分页 | P2 遗留 | 需真实数据规模佐证 |
| RAG-18 LRU/细锁、RAG-26/27/29 视觉小开销 | P2 遗留 | 契约敏感/改动面控制，融合后统筹 |
| /api/models/switch 空操作端点 | 待决策 | 前端已不调用；公开 API 下线需产品决策 |
| 演示数据残留 r6_ui_test 引用 | 环境数据 | 非代码回归；前端如实报错 |
| A5 练习 UI 入口 | 验收限制 | 需知识点节点上下文；出题/判分链路已由 B6/C3 与既有测试覆盖 |

## 6. 测试纪律声明

- 未删除失败测试掩盖问题：test_demo_readiness 的 mock 入口随实现同步（意图不变）；test_embedding_load_mode 两个用例针对已删除的死函数，随死代码移除（理由见 CLEANUP）；test_material_scope 的 mock 随 RAG-33 回退还原。
- 未放宽正确业务断言：归属测试断言全部为加强（新增 A-H）；统计口径断言保持与原始记录一致。
- PASS/FAIL/BLOCKED 如实区分；未执行项（AI 首字耗时量化对比）明确标记未测量。
