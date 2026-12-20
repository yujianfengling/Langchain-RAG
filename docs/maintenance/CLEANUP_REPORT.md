# CLEANUP_REPORT — 工程质量治理：审计、精简与架构优化

- 分支：`refactor/master-cleanup-performance`（worktree `D:/Document/Langchain-RAG-cleanup`）
- 基线：`3919f6c`（= origin/master，2026-12-04）；治理日期：2026-12-20
- 约束遵守：未改 master 原工作树与 redesign/teacher-workflow；未推送；未动用户数据（测量/验收全部在隔离副本）。

## 1. 审计范围与方法

全量阅读前端 97 个源文件、后端 192 个模块、140 个测试文件；三路并行只读审计（前端/后端/RAG-AI）+  lead 业务一致性专项。
静态分析（自写 AST/引用图脚本 + ruff + eslint + tsc）只产生候选；所有删除均经六向交叉验证：
静态引用、动态 import、路由/装饰器注册、配置引用、测试引用、redesign 分支引用。

## 2. 量化基线（优化前）

| 指标 | 值 | 口径 |
|---|---|---|
| 后端有效代码 | 52,981 行 / 192 文件 | 去空行/纯注释 |
| 前端有效代码 | 27,476 行 / 97 文件 | 同上 |
| 测试代码 | 22,731 行 / 140 文件 | 同上 |
| >100 行函数 | 67 个 | AST 统计 |
| Python 直接依赖 | 39 | requirements.txt |
| npm 直接依赖 | 14 + 12 dev | package.json |
| 测试 | 1225 项（7 环境跳过） | pytest -n 4，208s |
| eslint | 2 error + 1 warning | 基线 |

## 3. 已删除（全部经交叉验证）

### 后端
| 对象 | 理由 | 验证 |
|---|---|---|
| `services/adaptive_retriever.py` 整模块 | 生产 0 调用；个性化实际由 teaching_context 承担 | 全仓引用图 + redesign 核查；test_phase1_hardening 的无效 mock 同步移除 |
| `chat_service.quick_chat` + 未用 import 块 | 调试入口，无生产/脚本调用 | grep 全仓；test_chat_service 对应用例移除 |
| `rag_service.rebuild_knowledge_base` | 先删后建危险死代码（真实重建走 knowledge_service staging+回滚） | 0 调用；rag/__init__ 导出同步删 |
| `rag_service.get_subject_retriever` | 签名错误必崩（FAISSVectorStore 当 collection_name 传） | 0 调用 |
| `rag_service.get_knowledge_base_info` | Chroma 遗留 `_collection` 恒 0 | 0 调用；真实统计走 get_knowledge_base_stats |
| `rag_service.rerank_documents` | 旧精排，已被 reranker.rerank + post_fusion 取代 | 0 生产调用；test_embedding_load_mode 两用例迁移/移除 |
| `prompts.get_education_user_prompt / get_education_prompt_with_history / _format_history` | 0 调用；with_history 文案与实现不符（复制残留） | 双分支核查；__init__ 导出同步删 |
| `llm.LLMWrapper.stream` | 非流式冒充流式，0 调用 | 生产走 provider.chat_stream/stream_with_tools |
| `config/models.py` mimo-vision 条目 + MODEL_PROVIDERS 同名 | MODEL_CONFIG 无此键，构造必抛错 | get_available_models 靠 except 兜底 |
| `assignment_service._student_answered_any` | 批量化后无调用 | grep 0 |
| `requirements.txt` pypdf | 全仓 0 import（PDF 走 pdfplumber/PyMuPDF） | AST 扫描 |
| `scripts/mouse_halo.py` | 录屏鼠标光圈调试脚本，与产品无关 | 0 引用；git 历史可恢复 |

### 前端
| 对象 | 理由 | 验证 |
|---|---|---|
| `api/education.ts` / `api/learning.ts` | 双分支 0 import（旧 UI 已下线） | import 图解析式核查 |
| `api/models.ts` switchModel/getAvailableModels/getCurrentModel + types 3 个死接口 | 模型切换已走 /models/status + 每请求 model；死导出 0 调用 | 双分支核查 |
| `AnimateMotion` 7 个死导出 | 双分支 0 引用（MessageBubble/SkeletonCard 保留） | 逐符号词边界核查 |
| `tutor.css` 35 条死规则 + `chrome.css` 1 条 | 类名在 TSX 0 引用，排除动态拼接/antd 运行时类 | 规则级解析删除，含活类的复合规则保守保留后再人工核实删除 |
| 根目录 `vite.svg` | Vite 模板遗留，0 引用 | public/ 副本保留 |

## 4. 重复实现合并（单一权威实现）

| 重复 | 合并到 |
|---|---|
| describeError 三份逐字节相同（MaterialsPage/TasksPage/UploadDropzone） | `utils/errors.ts` |
| formatBytes 两份行为不一致（import.ts / Teacher/common.tsx） | `utils/format.ts`（选项保留各自显示契约） |
| 作业作答归属逻辑（列表/详情/统计各一套查询） | `_student_attempts_grouped` 单一归属实现 + 批量助手 |
| 发布/入班任务物化（publish 内联） | `_ensure_student_task` 共用 |
| 教育 prompt 准则（system 与 user 内嵌两套冲突） | system 消息唯一权威（按简洁/详细二选一） |
| TasksPage 内联 /plan/adjustments 三处 | planAgent.ts 封装 |
| 三处并发重复拉取（课程×2/学科×2） | `utils/dedup.ts` 在途去重 |

## 5. 架构与质量优化

- **作业链路批量化**：学生作业列表/教师作业列表/发布统计从 N+1（逐作业×逐题×逐学生）改为每类数据一次批量查询（新增 get_questions_public_map / assignment_questions_map / find_teacher_tasks_map / find_teacher_tasks_multi）。
- **流式取消统一**：chat 链路绑定 turn_execution.Execution（与 tutor 同机制），断开即主动 close 上游；SSE 入队改阻塞背压（不再丢 delta）。
- **DB 初始化治理**：19 个模块 busy_timeout 先于 WAL；tutor_session/usage_ledger/agent_runtime 建表/WAL 每路径一次（双检锁）；种子账号 INSERT OR IGNORE 竞态安全。
- **检索缓存治理**：全学科检索/read_source 走 GlobalFAISS；BM25 加载双检锁；ASCII 路径跳过 temp 复制；增量入库 BM25 同步追加（不再删库）。
- **前端渲染治理**：流式 delta 60ms 批处理 + MarkdownText memo + 稳定引用回调；ECharts 实例生命周期与数据更新分离；CourseContext value memo；轮询 setTimeout 链 + 防重入。
- **配置一致性**：精排状态如实报告 RERANK_ENABLED；chunk_min_length 兜底统一 90；结构化生成显式 max_tokens=4096。

## 6. 融合保护名单（禁删，redesign/teacher-workflow 依赖）

- 组件：CollapsiblePanel、UserProfileDashboard（redesign ProfilePage/SettingsPage 活引用）；ChatBox 簇 13 文件暂缓（ChatMessageItem 被 redesign 修改，App.tsx 注释明示保留旧 UI）；CoursePrepPanel 暂缓（redesign M）。
- API 导出：student.getMastery/getKnowledgeTracing、authState.getUser（redesign 活引用）。
- 后端：add_documents_to_store（redesign agent.py:481 同链，AGENTS.md 历史事故函数）；knowledge_service._build_index_with_rollback 契约未动。
- 依赖：playwright（redesign 14 个 e2e）、highlight.js（ChatBox 簇）。
- 工具：rag/evaluation.py（0 引用但保留为测量工具）。
- index.css 死选择器（9 个）留待融合后清理（redesign M）。

## 7. 保留未动（记录原因）

- `/api/models/switch` 空操作端点：前端已不调用，但属公开 API，下线需产品决策（兼容性优先）。
- `/api/education/*`、`/api/learning/*` 路由：有测试覆盖，前端封装已删；路由下线待融合决策。
- VisionProcessor 双套视觉之一（AGENTS.md §8 待决策项）：测试仍覆盖，未擅删。
- learning_loop 旧回调：模块部分存活（progress-summary 在用），整体去留待融合。
- FE-17 活文件大面积死导出（agent.ts 24 个等）：旧 UI 恢复预期未定，且部分被保留的 ChatBox 簇引用，融合后统一清理。
- FE-21 大列表分页：需真实数据规模佐证；相关面板多为 redesign M。
- FE-11 日期格式化 6+ 变体：涉及文件多为 redesign M，融合后统一。
- RAG-11 预算计数口径、RAG-18 LRU/细锁、RAG-26/27/29 视觉/云端嵌入小开销：见 BUGFIX/PERFORMANCE 报告遗留项。

## 8. 净变化

78 文件改动，+1,025 / −1,875 行（净 −850）；删除 6 文件，新增 4 文件（utils/dedup、utils/errors、utils/format、tests/test_assignment_attribution）。
前端构建产物与首屏体积基本持平（死代码本就被 tree-shaking；收益在运行时行为与可维护性）。
