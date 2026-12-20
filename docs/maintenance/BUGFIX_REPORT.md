# BUGFIX_REPORT — 根因、影响、修复与回归验证

分支 `refactor/master-cleanup-performance`，基线 `3919f6c`。所有修复均在隔离环境验证；回归测试见 TEST_REPORT。

## P0

### B-01 作业作答归属错误（串作业/串练习/改判丢失/虚假完成）
- **根因**：`assignment_service._student_attempt_map` / `_student_answered_any` 仅按 `user_id + question_id` 查 `quiz_attempts`，无作业/任务范围。`complete_assignment_task` 据此判定完成。
- **影响**（任务书 A-F 全部证实）：同题两次作业互相串答案；自主练习计入教师作业；错题重做改写历史作业结果；教师改判被 newer 练习作答掩盖；未作答作业可被标记完成；同课程多班互相影响。
- **修复**：归属口径改为 `source_task_id ∈ 本作业任务`（前端自功能诞生即携带任务 ID，真实数据兼容）；列表/详情/统计/完成共用 `_student_attempts_grouped` 单一实现；批量化消除 N+1。
- **验证**：新增 `tests/test_assignment_attribution.py` A-H 9 用例（含跨班隔离、改判回流、迟入班）；E2E 链路 C 全过（C2-C7）。

### B-02 迟入班学生无作业任务（无法归属、永远无法完成）
- **根因**：`join_class_by_code` 不物化已发布作业的任务；publish 只对当时在班学生生效。
- **修复**：入班时 `materialize_published_tasks` 补建（幂等）；`assignment_for_student` 对存量迟入班自愈；发布/补建共用 `_ensure_student_task`。
- **验证**：test_G/G2；E2E C2（发布后入班，tasks=1，作答完成成功）。

### B-03 MaterialsPage 条件调用 Hooks → 刷新/深链白屏
- **根因**：`if (ctx.status==='loading') return 骨架屏` 之后才调用两个 useMemo；loading→ready 前后 hooks 数量不一致，React 抛错；全站无 ErrorBoundary → 整树卸载。eslint rules-of-hooks 2 error 直接命中。
- **修复**：useMemo 移到提前返回之前。
- **验证**：eslint 该文件 0 错；E2E E1 连续切换含资料页无崩溃。redesign 已自行重构修复，融合时取其版本。

## P1

### B-04 增量入库删除 BM25 磁盘索引 → 混合检索静默退化纯向量（RAG-07）
- **根因**：`add_documents_to_store` 追加 FAISS 后 `clear_index` 删 BM25 pkl；新内容永远进不了 BM25，直到手动重建。违背 FAISS/BM25 条目一致 invariant。
- **修复**：同步向 BM25 追加并持久化；缺失/分词器版本不符/条目不一致时按 FAISS 全量语料自愈重建；保留 build_id 对齐。返回键 bm25_invalidated→bm25_synced。
- **验证**：test_incremental_ingest 更新 + 新增 2 用例（同步命中/重启存活/自愈）；redesign 同链函数保留。

### B-05 流式中途网络错误重试重播已输出内容（RAG-01）
- **根因**：`_iter_stream` 的 yield 在重试循环内；已输出若干块后失败 → 从头重发同一请求 → 前端收到重复全文。
- **修复**：`yielded_any` 标记；已输出后禁止重试，抛结构化错误终止（上层发 error 事件，保留已生成部分）。
- **验证**：代码路径审查 + test_chat_service/test_runtime_responsiveness 全过。

### B-06 chat 停止生成/断开后上游继续生成计费（RAG-02）+ 队满丢 delta（RAG-21）
- **根因**：stop_event 只在事件间隙检查；首 token 等待期无法中断；chat 未绑 Execution；put_nowait 队满抛 QueueFull 丢块。
- **修复**：chat worker 绑定 Execution，_iter_stream 注册上游 response + 每行 check；断开 finally 主动 cancel（daemon 线程 close）；入队改 run_coroutine_threadsafe 阻塞背压（与 tutor 一致）。
- **验证**：test_tutor_cancellation/test_runtime_responsiveness（含 client_abort 用例）全过；E2E E3 停止按钮生效。

### B-07 tutor 调整建议幂等键恒定 → 永远返回首次陈旧建议（RAG-03）
- **根因**：`_t_propose_adjustment` 键=`tutor:{user}:{subject}`，不含任务/截止指纹。
- **修复**：改用 agent_runtime._task_fingerprint（待办任务+生效截止）。
- **验证**：test_tutor_core/test_tutor_read_tools 全过。

### B-08 教育 prompt 整段重复进 user + 简洁/展开指令冲突（RAG-08）
- **根因**：get_education_prompt_with_context 首项内嵌 system 全文；详细模式 system(展开) 与 user 内嵌(简洁 200~450 字) 冲突。
- **修复**：user prompt 不再内嵌准则；system 按 detail_level 二选一（简洁版准则升为 system 权威）。
- **验证**：test_chat_service/test_source_evidence 全过；E2E A3/E2 回答正常。

### B-09 get_embedding_for_index 无锁改写进程环境变量（RAG-10）
- **根因**：local 分支临时置 EMBEDDING_PROVIDER=local，并发线程为云端索引选编码器时读到 local。
- **修复**：get_embedding_model 增加 provider_override 参数，杜绝 env 改写。
- **验证**：test_embedding_load_mode/test_vector_store 全过。

### B-10 tutor 每条 SSE 事件新建连接+3 DDL+WAL（RAG-05）；usage_ledger/agent_runtime 同模式（RAG-22）
- **修复**：每 DB 路径一次初始化（双检锁），busy_timeout 每连接保留。
- **验证**：test_tutor_core/test_tutor_cancellation/test_learning_resume/test_usage_ledger 全过。

### B-11 每张后台增强图触发一次整库重建（RAG-04）
- **修复**：publish_many 按学科合批（一次加载+一次原子重建）；行级所有权/停止/源版本检查保留；崩溃重放行与批失败路径不丢发布。
- **验证**：test_import_vision_batch（合批断言）/test_import_vision_lifecycle（边界/重放/去重）全过。

### B-12 结构化生成默认 2048 token 截断风险（RAG-12）
- **修复**：generate_quiz/smart_note/降级出题显式 max_tokens=4096。
- **验证**：test_note_service/test_quiz_prewarm 全过；E2E B6 出题成功。

## P2

| ID | 问题 | 修复 | 验证 |
|---|---|---|---|
| B-13 | 19 个 DB 助手 WAL 先于 busy_timeout，首切 WAL 无等待 | 顺序交换 | 全量回归 |
| B-14 | _seed_legacy_account SELECT-then-INSERT 并发撞唯一约束 | INSERT OR IGNORE + rowcount 日志 | 全量回归（xdist 收集不再报错） |
| B-15 | 学习事件幂等键 abs(hash(question)) 跨进程不稳定（RAG-38） | sha256 稳定哈希 | test_phase1_hardening |
| B-16 | tutor 历史跨会话取 60 轮再过滤，多会话丢历史（RAG-30） | SQL 层 conversation_id 过滤；删死常量 HISTORY_TURNS | test_tutor_core |
| B-17 | 无 tiktoken 时 len//4 低估中文 token 4~8 倍（RAG-32①） | len//2 保守兜底 | test_context_budget 相关 |
| B-18 | 摘要节流字典无界增长（RAG-20） | 1024 上限淘汰最旧 | 代码审查 |
| B-19 | mimo-vision 死提供方构造必抛错（RAG-34） | 移除条目 | test_default_model_switch |
| B-20 | tutor 降级回答事件不落库+死 return（RAG-35） | 经 emit 落库；删 unreachable | test_tutor_core |
| B-21 | 精排状态页误报（RAG_USE_RERANK 不控制真实精排，RAG-24） | 状态如实报告 reranker.enabled()；配置注释标明遗留 | test_contextual_rerank |
| B-22 | chunk_min_length 兜底 90/120 分叉（RAG-25） | 统一 90 + docstring | test_rag_optimization |
| B-23 | chat 检索缺资料有效性纵深（RAG-33） | **尝试后回退**：统一进 get_rag_context 会误伤未登记历史内容（既有契约 test_unknown_filename_in_course_subject_is_kept 保护）；chat 删除防护由可见性过滤承担，覆盖上传陈旧窗口为已知限制 | test_trial_permission_guards 全过 |
| B-24 | 全学科检索绕过缓存+加载旁挂目录（RAG-06） | GlobalFAISS.get + is_index_sidecar 过滤 | test_rag_service |
| B-25 | read_source 每次整库磁盘加载（RAG-09） | GlobalFAISS.get 缓存 | test_demo_readiness（mock 入口同步）/test_tutor_read_tools |
| B-26 | search_pages 全取 blocks_json 大字段（RAG-23） | 两阶段：打分只读 text，top_k 回查整行 | test_page_index |
| B-27 | BM25 并发首查重复加载（RAG-19 部分） | 双检锁 | test_vector_store |
| B-28 | FAISS 冷加载 ASCII 路径也无条件 temp 复制（RAG-18 部分） | isascii() 直读 | test_vector_store/test_incremental_ingest |
| B-29 | UploadDropzone 轮询每次更新重建 interval+无防重入（FE-20） | setTimeout 链+在途标志+卸载守卫 | tsc/eslint |
| B-30 | send useCallback 多余依赖 ability（FE-22） | 移除（state 只写不读，保留 setter） | eslint 0 警 |
| B-31 | @ant-design/icons 幽灵依赖（FE-14） | package.json 显式 ^5.6.1（与实装一致） | npm install/build |
| B-32 | add_documents_to_store 用冻结路径常量（RAG-36 部分） | _vector_store_dir() 运行时解析 | test_incremental_ingest（patch 同步） |

## 审计驳回项（核实后不是 bug）

- RAG-32②「select_recent 把 assistant 追加到 dropped 尾部破坏时序」：追加位置恰为时间顺序正确位置（被折叠 assistant 紧跟 dropped 末尾 user），insert(0) 反而会破坏。未改。
- 后端「模块级循环依赖」告警：核实为函数级惰性 import（项目有意模式），非模块级循环。未改。
- backend-audit 零引用符号清单大量误报（装饰器注册/自模块调用/事件回调），未作为删除依据。

## 遗留未修（记录原因）

- RAG-11 预算计数口径（max_llm_calls 只数轮次/工具步，不数工具内部真实调用）：需跨 ai_service/agent_runtime/tutor_agent 的计数契约改造，建议以 usage_ledger 差值为准，融合后统一实施。
- RAG-18 GlobalFAISS FIFO→LRU/细粒度锁：行为契约敏感（redesign 26 处引用），本轮只做 ASCII 直读；LRU 待融合后。
- RAG-26/27/29 视觉单例锁/双 MD5/超时线程滞留/云端查询缓存：P2 小开销，未动以控制改动面。
- RAG-31 工具定义预算 6000 字符截断：当前最大 4598 字符未触顶，潜在低估，记录监控。
- RAG-36 其余模块级冻结路径：生产 env 启动前固定不触发；全面运行时化需同步大量测试 patch，融合后统一。
- FE-04/05/17 死代码簇与活文件死导出：融合保护/旧 UI 恢复预期未定，融合后清理（名单见 CLEANUP §6/§7）。
- FE-21 大列表分页：需数据规模佐证。
- 演示数据残留引用已删学科 r6_ui_test（环境数据问题，非代码回归；前端已如实报错）。
- RAG-33 覆盖上传陈旧窗口：chat 路径在重建前可能召回旧版本内容（既有行为，提示"请重新构建"）；统一有效性校验与历史内容保护契约冲突，回退保留现状，融合后统筹。
