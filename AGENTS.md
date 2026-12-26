# AGENTS.md — 给 AI 协作者的项目约定

> 本仓库由 AI agent 协作开发（人负责决策与验收）。
> 最后更新：2026-12-26
> **DSH 和 Codex 每次新会话先读 [项目交接文档](docs/integration/PROJECT_HANDOFF.md)。每阶段结束必须更新交接，并主动提醒用户是否换对话。**

## 开发流程与会话交接（先读）

### 接手 → 开发 → 验收

1. **接手**：看用户最新指令和交接文档，运行 `git rev-parse --show-toplevel`、`git rev-parse --short HEAD`、`git status --short --branch -uall`。对照当前阶段、未提交改动与待办，只读相关差异和证据。文档与现场不符时核实并纠正，保护已有成果。不要照搬历史工作树、端口或测试库。
2. **分工**：用户决定目标与签收，Codex 制定验收标准并独立复验，DSH 主代理负责技术决策、分工、审查与交付。每个改动范围指定一位写入负责人。修缺陷先复现，补失败用例，再修改实现。
3. **验证**：按第 0、1、2、9 节先小样本后相关回归。交互改动走真实页面，核对请求与落库。需要全量时由主代理统一安排一次，子代理复用结果。独立复验优先验证原反例和新增边界。区分本轮实跑、历史结果和未验证项。
4. **收尾**：DSH 完成开发或返工后先更新交接，标为「待独立复验」。Codex 复验后回写结论、剩余问题和下一步。用户签收后才标为「已签收」。受阻、中断或准备换会话时也要保存当前进度，不能把未完成写成通过。

### 每阶段必做的交接

- 由当轮负责人维护唯一的当前状态文件 [docs/integration/PROJECT_HANDOFF.md](docs/integration/PROJECT_HANDOFF.md)。子代理向主代理交摘要，避免多人并写。文件缺失时按下列字段补建。
- 更新日期、阶段与验收状态、分支与 HEAD、未提交成果、关键决策与文件入口、验证结果与证据路径、未解决风险、下一步可执行动作及通过标准。未结束的后台任务要注明检查方式，避免重复启动。
- **覆盖过时的当前状态，保留仍有效的待办**。历史细节放阶段报告并链接，交接正文尽量控制在一两屏。禁止贴入密钥、令牌、真实学生数据、大段代码或原始日志。
- 结束前重读交接并检查链接、文件状态。最终回复必须给出交接路径、是否已更新、建议继续还是换对话及原因。若无法写入，明确说明并在回复中提供可复制的交接摘要。

### 主动提醒用户换对话（DSH 和 Codex 均执行）

| 触发时机 | 主动建议 |
|---|---|
| 准备进入独立新阶段、大范围返工，或更换主模型 / 服务商 | 先落实交接，提醒用户开新对话，从交接文档继续 |
| 当前单次输入上下文约 20～30 万 Token、频繁压缩或明显重复探索 | 在最近的安全节点提醒评估换对话。这个区间是观察值，不能用累计用量代替 |
| 同一问题仍在定位、小修、刚完成开发后的定向复测 | 建议沿用当前对话，避免丢失现场。独立任务可单独新建轻量子会话 |

提醒是建议，不自行中断运行中的任务，不因达到阈值停工等确认。建议换对话时附上可复制的接手语句，并把目标替换为本次实际下一步：

> 请在当前项目仓库先读 AGENTS.md 和 docs/integration/PROJECT_HANDOFF.md，核实 Git 状态并保留未提交成果。本轮只处理〈下一步目标〉，按交接中的验收标准验证并更新交接。

### DSH 动态选择模型与推理强度

主代理按每项任务的复杂度、错误代价与验证难度自主选模型和推理强度。尊重用户显式指定的模型与档位。当前桌面主模型为 Kimi K3.1 Pro（`xhigh`），默认子模型为 DeepSeek V4.1 Flash。以下为起点，可按任务调整：

| 任务 | 建议模型 | `reasoning_effort` |
|---|---|---|
| 文件定位、日志摘取、文案和局部样式 | Flash | `low` |
| 常规前后端开发、回归测试、浏览器验收 | Flash | `high` |
| 掌握度等核心算法、复杂缺陷、权限和数据一致性审查 | Flash | `max` |
| 跨模块架构决策、难以验证的高风险变更、独立深度审查 | Kimi Pro | `xhigh`，必要时 `max` |

1. **查档位**。每个新会话首次使用某条模型路由前，调用 `list_subagent_models`，同时传入 `provider` 和 `model`。Flash 使用 `qwen-token-plan-cn` / `deepseek-v4.1-flash`，Kimi 使用 `ark` / `kimi-k3.1-pro`。只传提供商无法确认档位。复用会话内的查询结果，配置变化或参数被拒绝时再查。
2. **显式委派**。支持模型选择的新建子代理工具必须一起传 `provider`、`model`、`reasoning_effort`。例如算法审查可用 `{"provider":"qwen-token-plan-cn","model":"deepseek-v4.1-flash","reasoning_effort":"max"}`。按实际任务逐项选档，避免全部默认或全部最高。
3. **遇到限制**。仅选工具实际公布的档位。若工具不支持指定强度或未公布等级，说明限制，按需改用获准且可用的模型或沿用默认值，记录为「未指定／未确认」。不要把缺少字段等同于关闭思考，不擅改用户配置，不为调整档位中断在途任务。
4. **核验与交付**。出现反复失败、跨模块冲突或高风险判断时提高后续任务的强度，简单验证可降低。交付时简列各子代理的职责、模型、请求档位及选择理由；如有实际生效记录则核对，不把请求档位当作服务端确认。

### 并发与 Token 优化
- 当前子代理并发上限为 4，按独立任务需要调度，不必用满。新任务优先新建轻量子代理，只传目标、文件范围、接口约定和验收条件。延续同一排障现场时可复用旧代理。
- 先用 `rg`、局部差异和函数范围定位。大型测试输出与浏览器报告落盘，回传结论、失败片段和路径。避免反复全文扫描、重复建库、多个代理跑同一套测试或整段转发历史。
- 阶段复盘优先看交付质量、实际耗时与套餐 Credits。能取到时按模型分列请求数、未缓存输入、缓存读取和输出。缺失则注明未知，不为统计重读全部会话。缓存读取计入总量，单看累计 Token 无法判断费用。无固定 Token 硬上限，不牺牲验证质量。

---

## 0. 执行效率铁律（最重要，先读这条）

**总耗时 ≈ 往返次数 × 单次往返成本。**
你优化"单条命令有多快"的收益，远小于"少跑几次、同时跑几件"。

以下是真实踩坑数据（2026-10-02 一次 14 分钟的任务复盘）：

| 我做的事 | 单次 | 次数 | 小计 |
|---|---|---|---|
| 跑完整测试套件 | 259 秒 | **3 次** | **~13 分钟** |
| 重建知识库（逐张调 API） | 75 秒 | **4 次** | **~5 分钟** |

也就是说：14 分钟里 13 分钟在**等我自己重复跑的测试**，而机器并不慢。

### 四条硬规矩

**1. 昂贵操作一律后台跑，且同一轮里继续干别的**

```bash
# ✅ 正确：后台起全量测试，本轮继续做别的
python -m pytest tests -n 4  # 后台运行，先确认 worker 数据目录隔离
# 期间去写代码/跑 ruff/看单文件测试

# ❌ 错误：前台等 259 秒，什么也不做
pytest tests
```

**2. 每次改完先小样本验证，通过才全量；全量只跑一次**

```bash
# ✅ 先 2~3 个样本确认逻辑对，再跑全量
pytest tests/test_<改动模块>.py -k "两三个用例"

# ❌ 错误：改一个字段就整本重建/全量重跑
```

实测教训：曾为一个字段改动**整本重建 4 次**（每次 75 秒）。其中 3 次本可用 2~3 条样本代替。

**3. 相互独立的操作，同一轮并发发出，不要一个一个来**

一次消息里可以同时发多个工具调用。装依赖 + 跑耗时分析 + 读文件是独立的，应并发。
每个往返都有固定成本（生成 + 执行 + 上下文重读），往返次数才是主要矛盾。

**4. 一旦起了后台任务，不要因为"可能用不上"就杀掉**

实测教训：曾主动 `kill` 掉一个 `-n auto` 的全量测试，理由是"已经有 ruff 了"，
结果最后仍然需要那次结果 → 白等一次 259 秒。**不确定就先让它跑完。**

### 两条配套习惯

**5. 调外部 API 的中间结果必须落盘缓存，跨轮次复用**
重建流程里逐张识图 75 秒，其中 74 秒在调 API。改一个非识图字段时，
缓存命中可以让重建降到 3 秒。本项目已有 `data/cache/image_descriptions/`，
**改 Vision 逻辑时记得升 `VISION_PROMPT_VERSION`**（见第 5 节）。

**6. 反馈顺序：`ruff`（0.1s）→ 单文件测试（秒级）→ 后台全量（最后）**
不要第一步就全量。

### 一句话自检

> 在我发出这一轮之前：**有没有本可并行的被我串行化了？有没有本可只跑一次的被我跑了两次？**

---

## 1. 先把反馈回路跑快

这个项目最容易浪费时间的不是写代码，是**等测试**。
完整测试套件 1225 项（2026-12-20 实测，`-n 4` 约 208 秒）。请按下面顺序用工具，不要每改一行就跑全量。

| 目的 | 命令 | 耗时 |
|---|---|---|
| 查"用了没导入"这类崩坏 bug | `python -m ruff check .` | **0.1 秒** |
| 跑单个测试文件 | `python -m pytest tests/test_xxx.py` | 1–10 秒 |
| 跑相关几个文件（**推荐日常**） | `python -m pytest tests/test_a.py tests/test_b.py` | 数秒~数十秒 |
| 全量（发版前） | `python -m pytest tests` | ~260 秒 |
| 全量 + 并行 | `python -m pytest tests -n 4` | 显著快于串行（需 `pytest-xdist`） |

**纪律**：改完先 `ruff`，再跑**相关文件**，最后才全量。不要一开始就全量。

> 注意：`pytest.ini` 里的 `slow/integration/vision` 只是**分类标签**，
> 不会自动排除测试。要跳过得显式写 `-m "not slow"`。

**并行前先确认数据隔离**：`tests/conftest.py` 只在默认测试目录下自动为 xdist worker
分配独立子目录。显式指定其他 `EDU_DATA_DIR` 时，单个共享目录应串行运行，或先为每个 worker
独立分配目录。多个代理同时启动的 pytest 会话也不能共用可写测试库。曾实测共享新库并发建列触发
`duplicate column name: role_source`。

> 若看到并行下零星失败，先怀疑并发干扰（串行复跑确认），**不要直接当成回归**。

⚠️ **但 `-n auto` 不一定安全**（2026-10-02 实测）：worker 数 = CPU 核数，而每个 worker
都要加载 torch / transformers，核多时会**把内存吃爆**。日志里出现
`[gwNN] node down: Not properly terminated` 就是 worker 被杀，此时**结果不可信**
（会伴随一堆 F，看着像回归其实不是）。稳妥用法是限制 worker 数（如 `-n 4`）或串行；
只有确认机器空闲时才用 `-n auto`。

**测试一律不打外网**：`conftest.py` 把 `WEB_SEARCH_ENABLED` 置为 `false`。
要验证联网降级路径的用例，自己 mock `services.web_search_service`。

---

## 2. 必须用 pytest，不能用 unittest

```bash
python -m pytest tests        # ✅ 唯一正确方式
python -m unittest discover   # ❌ 会出问题，见下
```

**原因（我亲自踩过）**：`tests/conftest.py` 通过 `pytest_configure` 做数据隔离，
把 `EDU_DATA_DIR` 指向独立测试目录（默认仓库同级的 `git_text_test_data/`，
使用默认目录并行时再按 worker 细分），并把 `VISION_MIN_IMAGE_BYTES` 设为 0
（否则测试用的合成小图会被"过小图片"过滤跳过），同时把 `WEB_SEARCH_ENABLED`
置为 `false`（测试不打外网）。

`unittest discover` **不会加载 `conftest.py`**，后果：
1. **测试数据写进正式 `data/` 目录**（污染真实库）；
2. 产生大量假失败 —— 我曾因此误报"73 个测试失败"，实际只有 8 个。

另：`conftest.py` 会**拒绝**在 `EDU_DATA_DIR` 指向正式数据目录时运行（直接 `SystemExit(2)`）。
这是有意的保护，不要绕开。

---

## 3. 环境准备

```bash
python -m pip install -r requirements.txt
```

`requirements.txt` 里已声明但常被漏装的两个（**AI 环境重建时容易丢**）：
- `pytest` —— 不装则完全无法跑测试
- `jieba` —— BM25 词级分词的依赖；缺失会自动回退字符级，导致检索质量下降且无报错

静态检查：`python -m pip install ruff`

---

## 4. 密钥与配置

- **绝不把密钥写进任何被 git 跟踪的文件。** 历史教训：`config/models.py` 曾内置真实密钥
  并推到远端，清理时需重写历史（详见 `docs/CREDENTIALS.md`）。
- 密钥只有两个来源：`.env`（已 gitignore）或 `config/local_secrets.json`（已 gitignore）。
- 新增可配项时，**必须同时确认读取路径真的生效**。本项目有过多次"配置项存在但从未被读取"：
  `CHUNK_SIZE`/`RAG_TOP_K`/`EMBEDDING_DEVICE` 都曾长期无效（均已修复：前两者读 settings.rag，
  `EMBEDDING_DEVICE` 由 `_detect_device()` 生效，auto 探测 cuda/mps，2026-12-20 核实）。
  遗留坑：`RAG_USE_RERANK` 不控制真实 Cross-Encoder 精排（真实开关是 `RERANK_ENABLED`，默认关），
  状态页已改为如实报告 `reranker.enabled()`。
  **验证方法**：改完 `.env` 后打印实际生效值，别只看配置定义。

---

## 5. 视觉（识图）链路：三处容易断的地方

课件图片是这个系统的主要信息源，链路较长，改动时注意：

1. **`VISION_MODE`**（`.env`）：`ocr` 会**完全跳过**识图。图片型课件（扫描版 PDF/PPT 截图）
   必须设 `vision`，否则图片里的正文永远进不了知识库。
2. **提供方选择**：顺序为 `deepseek > mimo > qwen`，并带**凭证探活**。
   注意 **"key 存在" ≠ "key 可用"** —— MiMo 的 key 常在但会返回 401，
   若只按"key 非空"挑选，失效凭证会把可用凭证挡住。
3. **增强必须在合并之前**：PDF 抽取是**逐元素**的，而 `merge_small` 只保留块首元素的 metadata。
   若先合并再增强，`image`/`table`/`formula` 的 `modality` 会被覆盖，
   结果是**大量图片只有块首那一张被识别**（实测 90 张只识别了 1 张）。
   因此走 `DocumentAdapter.adapt(..., pre_merge_hook=...)`。

`is_content` 字段贯穿整条链路，任一层忘记透传，噪声过滤就会静默失效。
排查时按这个顺序看：`extract_text_from_image` → `process_image_to_document` →
`QwenVisionProvider.analyze_image` → `MultimodalEnricher._enrich_image_document`。

**缓存版本**：改动 Vision 提示词或解析逻辑后，必须升 `VISION_PROMPT_VERSION`
（`rag/enrichment/multimodal_enricher.py`），否则旧缓存会继续生效、改动看不到效果。

---

## 6. 索引与知识库

- 索引目录：`data/vector_store/<safe_dir_name>/`（中文 subject_id 会 base64 编码，
  因为 FAISS 的 C++ 层**要求整个路径为 ASCII**，仅文件名 ASCII 不够）。
- 每个索引目录有 `meta.json`（模型/维度/分块参数）。**同一个索引目录**换 embedding 模型后必须**重建**，
  否则维度相同但语义空间不同 → 静默返回无关结果。
- **切换"默认"编码器不等于换掉已有库**（2026-10-28）：`meta.embedding_provider` 记录了
  建库时用的是 `local`(BGE 512) 还是 `dashscope`(v4 1024)，查询走
  `get_embedding_for_index(meta)` 按 meta 选编码器。所以把 `EMBEDDING_PROVIDER`
  的默认值从 cloud 改回 local，只影响**新建**的库，旧库继续用与它匹配的那套；
  反过来说，**不要**靠改默认值去"修"一个 meta 与编码器不匹配的库——只会降级 BM25。
- **重建不要"先删后建"**：曾有实现先 `rmtree` 再构建，构建失败就永久丢库。
  现在 `services/knowledge_service.py` 用「备份 → 构建 → 成功删备份 / 失败回滚」。
- 删除知识库/文档后必须让**内存缓存失效**（`GlobalFAISS.invalidate` + `hybrid_retriever.clear_index`），
  否则进程不重启就会继续返回已删内容。
- FAISS 与 BM25 的条目数**必须一致**。BM25 会丢弃分词为空的文档，
  因此占位保留是有意设计（见 `bm25_retriever.add_documents`），不要"优化"掉。
- **增量入库同步 BM25（2026-12-20）**：`add_documents_to_store` 追加 FAISS 后向 BM25
  同步追加并持久化（缺失/版本不符/条目不一致时按 FAISS 全量语料自愈重建），
  返回 `bm25_synced`。此前用 `clear_index` 删 BM25 磁盘索引"保持一致"，实际让混合检索
  静默退化为纯向量——不要改回删除语义。

---

## 7. 改代码时的约定

- **保持既有测试契约**：若必须改变公开契约（如函数签名/调用时机），
  同一次提交里更新受影响的测试，并在注释说明**为什么**变。
- **不要为了让测试变绿而改断言**：区分「测试写错了」与「实现回归了」。
  若判定是测试对环境有耦合（例如断言某个 provider 的文案），
  在提交信息里写清，并优先让断言反映"应有的行为"。
- **用脚本改文件时，幂等判断绝不能用短字符串**（同一个坑我连续踩了三次）：
  比如 `if 'node_id: nodeId' in s: print('已改过')` —— 这个串会匹配到文件**别处**
  的同名写法（注释、别的函数），于是脚本以为改过了、**直接跳过，改动静默丢失**。
  最坏的结果是"提交里看着做了、实际没生效"（本项目真发生过一次）。
  正确做法：
  1. 判据用**待替换的完整旧文本**（`if new in s and old not in s`），不要用片段；
  2. 替换前 `assert s.count(old) == 1`，不为 1 就报错退出；
  3. **改完必须复核文件**（grep / read 一次），不要只信脚本打印的"已改过"。
- `try/except` 不要吞掉 `ImportError`。本项目有过静默吞掉 ImportError 导致
  整个功能（**知识点增量入库**）永久失效、且无任何报错的案例：
  `knowledge_expander` 长期调用一个**从未被实现**的 `add_documents_to_store`，
  ImportError 被 `except Exception` 吞掉，功能坏了一年都没人发现。
  该函数已于 2026-10-02 补上，并有回归测试 `tests/test_incremental_ingest.py` 锁定。
  **教训**：调用外部函数前先确认它存在；新增功能必须配测试，否则静默失效无从察觉。
- 新增"静默降级"分支时**必须打日志**，且降级不应伪装成成功。
- **前端拆包要实测首屏，别凭直觉加 `manualChunks`**（2026-10-02 实测打脸）：
  按包名粗粒度把 react / antd / framer-motion / echarts 拆成 vendor chunk 后，
  首屏从 **874 KB 涨到 1580 KB（+81%）**——单独成 chunk 后 Rollup 保留了
  antd 大量未被使用的代码，tree-shaking 失效。
  **真正的优化是路由级懒加载**（`src/App.tsx` 的 `lazy` + `Suspense`，
  首屏 3.94MB → 874KB）。要动拆包，先量首屏：把 `dist/index.html` 里所有
  `/assets/*.js` 加起来，**只看最大的那个文件会得出错误结论**。

---

## 8. 已知未完成项（不要误以为是 bug）

- **两套并行的视觉实现**（2026-10-02 已核实清楚哪套是活的）：
  `rag/enrichment/multimodal_enricher.py` 的 `MultimodalEnricher` 是**活的那套**
  （`rag/loaders/pdf_loader.py` 用它）；`rag/multimodal/pdf/processors/vision_processor.py`
  的 `VisionProcessor` **没有任何生产代码调用**，只有测试覆盖（`test_processors.py`、
  `test_trial_permission_guards.py`）。
  差别：前者面向 documents（图片/表格/文本分派）、走 `services/multimodal_service`
  （多提供方 + 能力状态上报）、缓存带 `VISION_PROMPT_VERSION`；后者面向图片文件/PDFElement、
  自带 `cache/vision_descriptions`、模型名写死 qwen-vision。
  **改视觉行为必须改活的那套**，否则改了没效果。
  统一方案（待决策）：① 删掉未接线的那套并迁走其测试；② 保留但明确标注未接线
  （当前已加警示注释）；③ 让 processors 变成 MultimodalEnricher 的薄封装。
- `材料力学` 课件的 PDF 文本层只有约 3,900 字符（24 页里 131 张图），
  内容量天然极低，检索效果差是**数据源**问题，不是代码问题。
- 环境耦合的测试已改为**显式跳过**（2026-10-02）：依赖 `DASHSCOPE_API_KEY` 的
  `test_explicit_model_overrides_default` 现在是 `skipUnless`，只配 DeepSeek 时会
  **SKIP 而不是假失败**。看到 SKIP 是正常的，别当成问题。
- ~~`frontend/src/components/ModelSelector` 是死组件~~ **已过时（2026-12-20 核实）**：
  ModelSelector 早在 3fdfd19 删除；"回答模型"切换自 76218dd 起已真实接通
  （TutorWorkspace 走 `/models/status` 拉列表 + localStorage 持久化 + 每请求 `model` 参数，
  后端 tutor 路由消费）。后端 `/api/models/switch` 仍是只校验不改状态的空操作，
  但前端已不再调用它（api/models.ts 对应死导出已清理）；该端点是否下线待产品决策。
- **掌握度对自评采取"单向从严"，已接线**（2026-10-02 晚）：
  `mastery_service.rebuild_point_from_attempts` 按作答记录重放，
  `quiz_service.self_evaluate` 在学生改判"答错"后调用它。
  规则是：
  - 自评**答错** → 采信。AI 判的"对"被撤回、记为"错"（学生承认不会，是真证据）；
  - 自评**答对** → 不采信、也不触发重算。**撤不掉** AI 判的那条错误证据。

  **为什么不能"完全生效"**：若自评答对也采信，学生点一下「我答对了」就能把错误证据
  抹掉——这是刷分，会毁掉整个掌握度。反之若完全不采信，就会出现"AI 判对、学生改判错，
  掌握度还显示对"的自相矛盾。单向从严同时解决这两点。
  改动时必须同时跑 `test_phase1_hardening.py`（端到端两个方向）与
  `test_mastery_rebuild.py`（口径）。

---

## 9. 快速自检清单（提交前）

```bash
python -m ruff check .                    # 0.1 秒。**当前 services/ api/ rag/ 已清零**，
                                          # 请保持 0
python -m pytest tests/test_<你改的模块>.py   # 相关文件
python -m pytest tests -n 4               # 全量（先确认 worker 数据隔离，见第 1 节）
git status --short                        # 确认没夹带临时脚本/密钥/数据文件
```

**ruff 现状（2026-10-02）**：`services/`、`api/`、`rag/` 已**清零**（此前约 25 条存量）。
清理时修掉的真问题包括：`rag/text_splitter.py` 里 `SimpleDocument` 被三个 ImportError
分支各抄了一份（已提到模块级 + 用 `TYPE_CHECKING` 声明 `Document`）、
`api/routes/models.py` 的死赋值（顺带查出"模型切换成功"是误导文案，见第 8 节）。
**保持 0。**

> 逐条核对上下文，别用 `ruff --fix --unsafe-fixes` 一把梭：`last_error = e` 在
> `model_service.py` 的流式与非流式里文本**完全相同**，但只有非流式那处会被后续
> `raise` 真正使用——误删会丢错误信息。

提交信息里写清：**改了什么、为什么、怎么验证的**。

---

## 10. 可观测性：外部能力状态与调用账本（2026-10-02 新增）

这个项目反复吃"静默降级"的亏（`knowledge_expander` 坏了一年、
`VISION_MODE=ocr` 让图片永远进不了知识库、`CHUNK_SIZE` 从未生效）。
现在有统一出口，**新增外部依赖时请接进来**，不要只写日志。

### 两个模块

- `services/capability_status.py` —— 运行态能力状态（llm / web_search / vision / speech）。
  **被动探活**：调用方在真实调用后 `safe_report(CAP_X, ok, reason=...)`，
  不额外发探测请求、不花钱。`ok=None` 表示本次进程还没调用过（**不等于不可用**）。
- `services/usage_ledger.py` —— 外部调用账本（按天 × 能力）。只记**成功**的调用；
  有当日预算（`USAGE_DAILY_BUDGET_*`，0 = 不限）。落盘在 `get_data_dir()/usage_ledger.db`。

两者都经 `GET /health/ready` 下发（`external_capabilities` / `usage_today`），
前端在全局横幅（只在降级/超预算时出现）和设置页「运行状态」面板展示。

### 接入约定（踩过的坑）

- 上报**绝不能影响主流程**：用 `capability_status.safe_report(...)`（内部吞异常）。
- 记账记在"**一次调用**"层面，不是"一次尝试"：底层有重试循环，按尝试记会虚高。
- 区分"用户主动中断"与"真故障"：流式对话里客户端断开抛 `GeneratorExit`，
  **不能**上报成降级（见 `model_service.OpenAICompatibleProvider.chat_stream`）。
- 记账/上报挂在 `ModelProvider.chat` / `chat_stream` 上，**不要**挂
  `_call_openai_compatible_api`——后者被 `vision` 复用，会把识图误记成文本调用。
- 预算超限**只拦后台预生成**（`services/quiz_prewarm.py`），不拦学生交互。

### 排查入口

```bash
curl -s http://localhost:8000/health/ready
```

看 `external_capabilities.<能力>.ok / last_error` 就知道"哪一环此刻坏了、为什么"，
不用翻日志。

---

## 11. 出题的来源分层（2026-10-02 新增）

各校教材版本不同，本地知识库只覆盖学生自己上传的资料。`note_service.generate_quiz`
因此分三层降级，**每层都带来源标记**（写入 `quiz_questions.source`，前端显示成标签）：

| 层 | 条件 | source |
|---|---|---|
| 1 | 知识库有证据（**且不联网**） | `knowledge_base` / `note` / `quiz` |
| 2 | 证据不足 + Tavily 可用 | `web_search`（带回素材 URL） |
| 3 | 联网不可用或没命中 | `general_knowledge` |

**必须保持"不冒充"**：通用题不能显示成"你的资料里有这道题"。
联网素材只当素材用——Tavily 的 `include_answer` 语言不稳定（中文查询会回英文摘要），
且网页答案本身经常是错的，所以答案一律由我们自己的模型**重新推导核对**。

配置在 `.env`：`TAVILY_API_KEY` / `WEB_SEARCH_ENABLED` / `WEB_SEARCH_MAX_RESULTS` /
`WEB_SEARCH_PREGEN_POINTS` / `WEB_SEARCH_PREGEN_COUNT`。
预生成由建库/重建成功后触发（`api/routes/knowledge.py` 的 `_schedule_quiz_prewarm`），
每个学科在一个进程内只跑一次。


---

## 12. 上下文预算与本地 OCR（2026-10-28）

### 上下文（chat / tutor 共用）
- 预算逻辑集中在 `services/context_budget.py`：历史预算 = `min(0.35×窗口, 131072)`，
  最近消息 60%、滚动摘要 40%；摘要撞 95% 上限时裁掉半句。
- 摘要只写 `conversations.rolling_summary`（chat）或 `tutor_sessions.state_json`（tutor），
  **绝不写 messages 表**——多处测试断言"消息数 == 2"。
- 历史顺序必须是**先读历史、再 `add_message(user)`**；反过来会让当前问题在 prompt 里出现两次。
- 摘要失败不写库、不降水位数，本轮继续用旧摘要；长会话才触发，短会话零额外 LLM 调用。

### 本地 OCR 与页级进度
- 扫描件走 `rag/loaders/pdf_ocr.py`：`rapidocr` → `liteparse` → `pytesseract`（仅系统有二进制），
  逐页 OCR + 页级缓存；**不逐图调用付费视觉**。视觉只服务正文 PDF 的插图，且有每文档上限。
- OCR 并发：`IMPORT_OCR_WORKERS` 默认 2、上限 3；每线程独立 RapidOCR 实例，
  每页任务独立打开 PDF（fitz 不跨线程共享 doc），进度按完成计数上报。
- 页级进度靠线程局部表 `_PENDING_ITEMS_BY_PATH` / `_ACTIVE_PARSE_PROGRESS` 传递，
  **不要改 `_parse_file` / `_parse_with_timeout` / `_parse_file_guarded` 的签名**
  （`test_import_autobatch.py` / `test_import_fencing.py` 直接 monkeypatch 成 4 元组）。
- 页码：metadata 的 `page` 保持 **0 基**（`test_adapters` 有断言），展示统一走
  `pdf_map.display_page()`（int +1、范围字符串逐段 +1）。
- 章节上下文来自 TOC（优先）/ 字号 / OCR 标题正则；写 `section`、`parent_headings`、`heading_level`。
- 改解析/章节逻辑时必须同时升 `CONTEXTUAL_VERSION`、`_parse_config_signature`、
  `_RANGE_CACHE_SCHEMA`，否则旧缓存会吞掉新字段。

### 索引兼容
- 本轮不重建旧索引：只影响新导入；旧 chunk 的 `contextual_version=1` 照常检索，
  查询侧按 `meta.json` 选编码器的逻辑不变。

---

## 13. 教师端 × 学生端融合约定（2026-12-20）

- **单一口径**：班级/作业/排名/两班共同题对比/四分区学生档案全部统一在 `services/class_analytics.py`，严格沿用 `source_task_id` 归属（`learning_tasks.assignment_id`）。
- **加法扩展**：`quiz_questions` 新增 `full_score`/`scoring_points_json`/`reference_steps_json`/`textbook_source_json`/`hints_json`；`quiz_attempts` 新增 `score`/`full_score`/`scoring_detail_json`/`student_steps_json`/`result_status`；新增 `attempt_scoring_points`、`review_plans`、`live_pretest_records`。旧库经 `ensure_columns` / `_ensure_assignment_columns` 幂等升级，不删改旧列语义。
- **五状态与诚实口径**：`valid_score`/`valid_zero`/`pending_grade`/`unanswered`/`not_in_scope` 严格区分；待评分/未作答/本次未测绝不按 0 分处理；合并得分率 = 得分和 ÷ 满分和。
- **正式成绩与练习记录分离**：现场补测记录写入 `teaching.db: live_pretest_records`，绝不写回 `quiz_attempts`，也不依赖浏览器 `localStorage`。
- **讲评方案闭环**：`services/review_plan_service.py` 生成并落库三段论方案，发布为补弱作业后置 `assignments.source_review_plan_id` 与 `purpose='remedial'`，经 `assignment_service.publish` 物化至学生 `learning_tasks`。
- **答案隔离**：`quiz_service.to_public()` 绝不下发 `reference_answer`/`explanation`/`correct_option_id`/`reference_steps`（仅返回 `has_reference_steps`、`scoring_point_labels`、`hints`、`full_score`）。
- **受限算法与样式隔离**：`frontend/src/components/Teacher/fusion/expr.ts` 仅支持线性整式，超出范围诚实返回 `manual`（待人工核对）；样式统一以 `.tf-` 前缀作用域隔离于 `teacherFusion.css`，不影响学生端。
- **已清理死代码**：`ChatBox/`（3 文件）、`CoursePrepPanel.tsx`、`CollapsiblePanel/`、`UserProfileDashboard/`、`POST /api/models/switch`、`DashboardPanel.tsx`、`highlight.js`（含 `.hljs`）；`/api/education/*` 与 `/api/learning/*` 仍有测试覆盖，按依赖保留。
- **结构化题库管理**：统一在 `services/question_bank_service.py`，评分点校验（`id` 唯一非空、`label` 非空、`full_score > 0`、合计 == `full_score`）；有作答或被已发布作业引用时锁定判分字段（409），被任意作业引用禁删（409），仅作答记录走软删除（`deleted_at`），未用则物理删除。

