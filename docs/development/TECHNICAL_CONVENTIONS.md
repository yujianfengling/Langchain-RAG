# 技术约定与工程经验（专题文档）

> 本文由原 `AGENTS.md` 第 0–13 节迁移整理而来，完整保留项目历史踩坑、模块契约与关键不变量。
> 通用协作规则见 [AGENTS.md](../../AGENTS.md)；组员开发与 Git 协作见 [CONTRIBUTING.md](../../CONTRIBUTING.md)。
> 最后整理：2026-12-28（第 3.5 阶段）。

---

## 0. 执行效率铁律

**总耗时 ≈ 往返次数 × 单次往返成本。** 优化"单条命令有多快"的收益，远小于"少跑几次、同时跑几件"。

### 四条硬规矩

1. **昂贵操作后台跑，同时推进其他独立工作**
   ```bash
   # 正确：后台运行全量测试（先确认 worker 数据目录隔离），同时做只读审查或文档检查
   python -m pytest tests -n 4
   ```
2. **先小样本验证，通过再跑全量；全量只跑一次**
   ```bash
   python -m pytest tests/test_<改动模块>.py -k "关键用例"
   ```
3. **相互独立的操作并发执行**（并行读文件、并行跑独立检查、并行委派不冲突的子任务）。
4. **已启动的后台耗时任务不要轻易 kill**——若最终仍需要该结果，中途杀掉只会白等。

### 两条配套习惯

5. **外部 API 中间结果落盘缓存，跨轮次复用**（如 `data/cache/image_descriptions/`）；改 Vision 提示词或解析逻辑时必须升 `VISION_PROMPT_VERSION`。
6. **反馈顺序**：`ruff`（0.1s）→ 单文件/相关测试（秒级）→ 后台全量（发版/归档前统一一次）。

---

## 1. 测试与反馈回路

| 目的 | 命令 | 备注 |
|---|---|---|
| 静态检查（未定义/未导入等） | `python -m ruff check .` | 当前 `services/`、`api/`、`rag/` 为 0 告警，请保持 0 |
| 单文件测试 | `python -m pytest tests/test_xxx.py` | 1–10 秒 |
| 相关回归 | `python -m pytest tests/test_a.py tests/test_b.py` | 日常推荐 |
| 全量（串行） | `python -m pytest tests` | 发版/签收前 |
| 全量（并行） | `python -m pytest tests -n 4` | 需 `pytest-xdist` |

- `pytest.ini` 的 `slow/integration/vision` 只是分类标签，**不会自动排除测试**；需要跳过时显式加 `-m "not slow"`。
- **并行前确认数据隔离**：`tests/conftest.py` 仅在未设置 `EDU_DATA_DIR`（使用仓库同级默认 `git_text_test_data/`）时自动给 xdist worker 分配独立子目录。显式指定其他 `EDU_DATA_DIR` 时，单目录应串行运行或为每个 worker 分配独立目录。多个代理同时启动的 pytest 也不能共用可写测试库（否则易触发 `duplicate column name` 等并发建表冲突）。
- 并行下遇到偶发超时/争抢失败，先串行复跑确认，不要直接判为产品回归。
- **`-n auto` 不一定安全**：多个 worker 同时加载 torch/transformers 可能耗尽内存导致 worker 崩溃（`node down: Not properly terminated`）。推荐使用 `-n 4` 或串行。
- **测试一律不打外网**：`conftest.py` 强制将 `WEB_SEARCH_ENABLED` 置为 `false`；验证联网降级路径时 mock `services.web_search_service`。

---

## 2. 必须用 pytest，不能用 unittest

```bash
python -m pytest tests        # 唯一正确方式
python -m unittest discover   # 禁止：不加载 conftest.py
```

`unittest discover` 不加载 `tests/conftest.py`，会导致：
1. 测试数据写进正式 `data/` 目录（污染真实库）；
2. `VISION_MIN_IMAGE_BYTES` / `VISION_MIN_IMAGE_PIXELS` / `WEB_SEARCH_ENABLED` 未按测试约定设置，产生大量假失败。

`conftest.py` 会在 `EDU_DATA_DIR` 指向正式 `data/` 时直接退出（exit 2），这是有意保护，不要绕开。

---

## 3. 环境准备与常见依赖坑

```bash
python -m pip install -r requirements.txt
```

环境重建时最常漏装的两个依赖：
- `pytest`（缺失无法跑测试）
- `jieba`（缺失会静默回退字符级分词，导致 BM25 检索质量下降且无报错）

静态检查工具：`python -m pip install ruff`（或使用独立工具环境中的 ruff）。

---

## 4. 密钥与配置

- **绝不把密钥写进任何 Git 跟踪文件**。历史暴露范围与轮换步骤见 [CREDENTIALS.md](../CREDENTIALS.md)。
- 密钥来源优先级：**环境变量 / `.env`（已 gitignore） > `config/local_secrets.json`（已 gitignore）**；代码内 `_BUILTIN_API_KEYS` 必须保持为空字典 `{}`。
- 新增可配项时，必须确认**真实读取路径生效**，并用测试或日志验证生效值（历史上 `CHUNK_SIZE`、`RAG_TOP_K`、`EMBEDDING_DEVICE` 都曾存在“定义未读取”问题）。
- 已知遗留开关说明：`RERANK_ENABLED`（默认关）控制真实 Cross-Encoder 精排，`RAG_USE_RERANK` 不控制它；状态页如实报告 `reranker.enabled()`。

---

## 5. 视觉（识图）链路关键不变量

1. **`VISION_MODE`**（`.env`）：设为 `ocr` 会**完全跳过**识图；图片型课件（扫描版 PDF/PPT 截图）须设 `vision`。
2. **提供方选择**：顺序为 `deepseek > mimo > qwen`，并带凭证探活（“key 存在” ≠ “key 可用”）。
3. **增强必须在合并之前**：PDF 抽取是逐元素的，`merge_small` 只保留块首元素 metadata。先合并会覆盖 `image`/`table`/`formula` 的 `modality`（曾导致 90 张图只识出 1 张）。必须走 `DocumentAdapter.adapt(..., pre_merge_hook=...)`。
4. **`is_content` 透传**：链路 `extract_text_from_image` → `process_image_to_document` → `QwenVisionProvider.analyze_image` → `MultimodalEnricher._enrich_image_document` 任一层漏传都会使噪声过滤静默失效。
5. **缓存版本**：改动 Vision 提示词或解析逻辑后必须升 `VISION_PROMPT_VERSION`（`rag/enrichment/multimodal_enricher.py`）。

---

## 6. 索引与知识库

- 索引目录：`data/vector_store/<safe_dir_name>/`（中文 `subject_id` 会 base64 编码，因 FAISS C++ 层要求完整路径为 ASCII）。
- 每个索引目录含 `meta.json`（模型/维度/分块参数）。**同一索引目录**换 embedding 模型后必须重建。
- **按 `meta.embedding_provider` 选编码器**：`get_embedding_for_index(meta)` 支持新旧索引并存（`local` BGE 512 维 vs `dashscope` v4 1024 维）；不要靠改默认 `EMBEDDING_PROVIDER` 来“修”不匹配的旧库。
- **重建使用「备份 → 构建 → 成功删备份 / 失败回滚」**（`services/knowledge_service.py`），禁止先 `rmtree` 再构建。
- 删除知识库/文档后必须失效内存缓存（`GlobalFAISS.invalidate` + `hybrid_retriever.clear_index`）。
- **FAISS 与 BM25 条目数必须一致**：BM25 占位保留是有意设计（见 `bm25_retriever.add_documents`），不要“优化”掉。
- **增量入库同步 BM25**：`add_documents_to_store` 追加 FAISS 后向 BM25 同步追加并持久化（缺失/版本不符/条目不一致时按 FAISS 全量语料自愈重建），返回 `bm25_synced`。

---

## 7. 改代码时的约定

- **保持既有测试契约**：若必须改变公开契约，同一次提交里更新受影响的测试，并在注释说明原因。
- **不要为了变绿而削弱断言**：区分「测试写错了 / 旧夹具过期」与「实现回归」。
- **用脚本批量改文件时**：判据用完整旧文本（`if new in s and old not in s`），替换前 `assert s.count(old) == 1`，改完必须复核文件（禁止用短字符串做幂等判断）。
- **`try/except` 禁止吞掉 `ImportError`**。调用外部函数前确认其真实存在，新增功能必须配测试。
- **静默降级必须打日志**，不得伪装成成功。
- **前端拆包以实测首屏为准**：把 `dist/index.html` 引用的全部 `/assets/*.js` 相加衡量，不凭直觉加粗粒度 `manualChunks`（曾导致首屏从 874 KB 涨到 1580 KB）；当前通过路由级 `lazy` + `Suspense` 优化。

---

## 8. 已知未完成项与历史遗留（不要误以为是 bug）

- **两套并行视觉实现**：`rag/enrichment/multimodal_enricher.py`（`MultimodalEnricher`）是生产活代码（`rag/loaders/pdf_loader.py` 调用）；`rag/multimodal/pdf/processors/vision_processor.py`（`VisionProcessor`）无生产调用，仅测试覆盖。改动视觉行为必须改活的那套。
- **环境耦合测试的 `skipUnless`**：依赖 `DASHSCOPE_API_KEY`、真实 RAR 样本、随包 `models/`、无 LibreOffice 分支的测试在缺失条件时会显式 `SKIP`，属正常现象。
- **模型切换端点**：前端「回答模型」切换已通过 `/models/status` + localStorage + 每请求 `model` 参数接通；后端 `POST /api/models/switch` 已在清理中移除或不再由前端调用（见 `PROJECT_HANDOFF.md` 与 `docs/integration/08_QUESTION_BANK.md`）。
- **掌握度对自评采取“单向从严”**：
  - 自评**答错** → 采信（撤回 AI 判的“对”，触发 `rebuild_point_from_attempts` 重算）；
  - 自评**答对** → 不采信、不触发重算（防止学生抹掉真实错误证据刷分）。
  - 改动时须同步跑 `tests/test_phase1_hardening.py` 与 `tests/test_mastery_rebuild.py`。

---

## 9. 提交前快速自检清单

```bash
python -m ruff check .                       # 保持 0 错误/告警
python -m pytest tests/test_<改动模块>.py    # 相关回归
python scripts/check_docs.py                 # 改动文档/导航时检查链接与个人路径
git diff --check                             # 代码空白/冲突检查
git status --short                           # 确认无密钥、数据库、临时产物
```

批量/阶段归档前由主代理或集成负责人统一运行一次全仓 `python -m pytest tests -n 4`。
使用 `ruff --fix` 时慎用 `--unsafe-fixes`（例如 `last_error = e` 在非流式路径仍被后续 `raise` 使用）。

---

## 10. 可观测性：外部能力状态与调用账本

- `services/capability_status.py`：运行态能力状态（llm / web_search / vision / speech），被动探活 `safe_report(CAP_X, ok, reason=...)`；`ok=None` 表示本次进程尚未调用，不等于不可用。
- `services/usage_ledger.py`：外部调用账本（按天 × 能力），仅记成功调用，落盘 `get_data_dir()/usage_ledger.db`；当日预算（`USAGE_DAILY_BUDGET_*`，0 = 不限）只拦后台预生成（`services/quiz_prewarm.py`），不拦学生交互。
- 两者经 `GET /health/ready` 下发（`external_capabilities` / `usage_today`）。
- 接入约定：`safe_report` 不得影响主流程；按“一次调用”而非重试尝试记账；流式中断 `GeneratorExit` 不得上报为降级；记账挂在 `ModelProvider.chat`/`chat_stream`，不要挂 `_call_openai_compatible_api`（被 vision 复用）。

---

## 11. 出题来源分层（禁止冒充）

`note_service.generate_quiz` 分三层降级并写入 `quiz_questions.source`：

| 层 | 条件 | `source` |
|---|---|---|
| 1 | 知识库有证据（不联网） | `knowledge_base` / `note` / `quiz` |
| 2 | 证据不足 + Tavily 可用 | `web_search`（带回素材 URL） |
| 3 | 联网不可用或未命中 | `general_knowledge` |

通用题不得冒充课程资料题；联网素材仅作素材，答案一律由模型重新推导核对。预生成（`api/routes/knowledge.py` `_schedule_quiz_prewarm`）每学科每进程仅跑一次。

---

## 12. 上下文预算与本地 OCR

### 上下文预算（chat / tutor 共用）
- 集中在 `services/context_budget.py`：历史预算 = `min(0.35×窗口, 131072)`，最近消息 60%、滚动摘要 40%；摘要撞 95% 上限时裁掉半句。
- 摘要只写 `conversations.rolling_summary` 或 `tutor_sessions.state_json`，**绝不写 `messages` 表**。
- 必须**先读历史、再 `add_message(user)`**；摘要失败不写库、不降水位。

### 本地 OCR 与页级进度
- 扫描件走 `rag/loaders/pdf_ocr.py`：`rapidocr` → `liteparse` → `pytesseract`，逐页 OCR + 页级缓存，不逐图调用付费视觉。
- `IMPORT_OCR_WORKERS` 默认 2、上限 3；每线程独立 RapidOCR 实例，每页独立打开 PDF（fitz 不跨线程共享 doc）。
- **不要改 `_parse_file` / `_parse_with_timeout` / `_parse_file_guarded` 的签名**（`test_import_autobatch.py` / `test_import_fencing.py` 直接 monkeypatch 4 元组）。
- 元数据 `page` 保持 **0 基**（`page_index` 检索接口返回 1 基 `page`）；展示统一走 `pdf_map.display_page()`。
- 改解析/章节逻辑时须同时升 `CONTEXTUAL_VERSION`、`_parse_config_signature`、`_RANGE_CACHE_SCHEMA`。

---

## 13. 教师端 × 学生端融合与阶段二、三关键契约

- **单一口径**：班级/作业/排名/两班共同题对比/四分区学生档案统一在 `services/class_analytics.py`，严格沿用 `source_task_id` 归属（`learning_tasks.assignment_id`）。
- **数据库结构加法扩展与幂等升级**：
  - `quiz_questions` 加法扩展 `full_score` / `scoring_points_json` / `reference_steps_json` / `textbook_source_json` / `hints_json`；
  - `quiz_attempts` 加法扩展 `score` / `full_score` / `scoring_detail_json` / `student_steps_json` / `result_status`；
  - 新增 `attempt_scoring_points`、`review_plans`、`live_pretest_records`；
  - 旧库经 `ensure_columns` / `_ensure_assignment_columns`（及 `learning_tasks` 归档列与局部唯一索引迁移、`plan_constraints` `manual_teacher_deadline` / `teacher_deadline_origin` 迁移）幂等升级，不删改旧列语义。
- **五状态与诚实口径**：`valid_score` / `valid_zero` / `pending_grade` / `unanswered` / `not_in_scope` 严格区分；待评分/未作答/本次未测绝不按 0 分处理；**合并得分率 = 得分和 ÷ 满分和**。
- **正式成绩与练习分离**：现场补测记录写 `teaching.db: live_pretest_records`，绝不写回 `quiz_attempts`，也不依赖浏览器 `localStorage`。
- **教师讲评方案与补弱物化闭环**：`services/review_plan_service.py` 生成并落库三段论方案，发布为补弱作业后置 `assignments.source_review_plan_id` 与 `purpose='remedial'`，经 `assignment_service.publish` 物化至学生 `learning_tasks`。
- **定向作业权限单一权威**：统一经 `services/assignment_scope.py`（纯函数零 DB 副作用）。DB 读取 `parse_target_scope_raw` 仅合法 SQL `NULL` 返回整班，其余损坏/空/非数组/混入非法成员一律 fail-closed（`([], True)`）；API 写入 `validate_target_student_ids_input` 对异常输入直接抛 `ValueError`（400/422）。
- **教师任务逻辑归档**：禁止对可能被 `learning_loop.db` 引用的教师任务执行物理 `DELETE`；使用 `archived_at` / `archive_reason` 归档，局部唯一索引限定 `WHERE source='teacher_assignment' AND assignment_id IS NOT NULL AND archived_at IS NULL`，历史成绩查询传 `include_archived=True`。
- **答案与私有资料隔离**：`quiz_service.to_public(..., check_visibility=True)` 绝不下发 `reference_answer` / `explanation` / `correct_option_id` / `reference_steps`（仅返回 `has_reference_steps`、`scoring_point_labels`、`hints`、`full_score`），且按 `course_materials` 可见性剥离 `teacher_only` 来源元数据；组卷导出 Word 答案（`POST /api/quiz/paper/export`）仅限课程教师、管理员或个人学科创建者。
- **PPTX 完整性校验**：`services/page_index.py` 在转换 `.pptx` 前校验 OOXML ZIP 结构（`[Content_Types].xml` + `ppt/presentation.xml`），防止损坏/伪造文件误转为虚假成功页。
- **结构化题库管理**：统一在 `services/question_bank_service.py`，评分点校验（`id` 唯一非空、`label` 非空、`full_score > 0`、合计 == `full_score`）；有作答或被已发布作业引用时锁定判分字段（409），被任意作业引用禁删（409），仅作答记录走软删除（`deleted_at`），未用则物理删除。
- **受限算法与样式隔离**：`frontend/src/components/Teacher/fusion/expr.ts` 仅支持线性整式，超范围诚实返回 `manual`（待人工核对）；教师融合样式以 `.tf-` 前缀作用域隔离于 `teacherFusion.css`，不影响学生端。
- **已清理死代码与保留接口**：`ChatBox/`、`CoursePrepPanel.tsx`、`CollapsiblePanel/`、`UserProfileDashboard/`、`POST /api/models/switch`、`DashboardPanel.tsx`、`highlight.js`（含 `.hljs`）均已清理；`/api/education/*` 与 `/api/learning/*` 因有测试/脚本依赖而保留。
- **迁移风险提示（`N-05`）**：`plan_constraints` 升级旧库时，若历史人工 `teacher_deadline` 恰好等于历史已关闭作业 `due_date`，旧表无来源列会导致被分类为 `assignment_sync` 并在关闭后释放。存量库升级前必须先备份并人工核查同日记录。
