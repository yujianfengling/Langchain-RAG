# Changelog

All notable changes to this project will be documented in this file.

## [phase35-governance-20261228] - 2026-12-28

### 第 3.5 阶段正式签收（工程治理、多 AI 适配与团队协作体系建设）

- 重构精简通用协作入口 `AGENTS.md`（去工具/模型硬绑定），原 §0–§13 有效技术约定与第 13 节融合契约完整迁入 `docs/development/TECHNICAL_CONVENTIONS.md`。
- 建立统一文档导航 `docs/README.md`、长期路线图 `docs/ROADMAP.md`、便携证据索引 `docs/acceptance/EVIDENCE_INDEX.md` 与历史归档提示横幅，更新 `README.md`。
- 新增跨工具轻量入口（`CLAUDE.md`、`.cursor/rules/project.mdc`）、`docs/agents/MULTI_AI_ADAPTERS.md` 及 6 类可复制指令模板 `docs/agents/WORKFLOW_TEMPLATES.md`。
- 新增真人组员协作指南 `CONTRIBUTING.md`、任务模板 `docs/tasks/`、PR 模板 `.github/PULL_REQUEST_TEMPLATE.md`，统一 `git add` → 暂存检查 → 提交/推送/核验、本地跟踪分支交接、负责人与状态维护流程。
- 新增 `scripts/check_docs.py`（自动发现有效协作目录、通用个人路径检测、拦截本地 `file://` 与越界引用）、`tests/test_check_docs.py` 与可移植 PPTX 合成脚本 `scripts/e2e/make_rgb_pptx.py`，移除 `e2e-rework-002c-teacher-ui.cjs` 与 `_e2e_run_path.cjs` 的硬编码本机路径。
- 完成本地隔离多克隆交接演练与陌生组员盲测返工；**终审 A-，用户已正式签收**，标签：`phase35-governance-20261228`。下一阶段：**第四阶段规划准备，尚未正式启动**。
- [当前项目交接](docs/integration/PROJECT_HANDOFF.md) · [证据索引](docs/acceptance/EVIDENCE_INDEX.md)

## [phase23-acceptance-20261228] - 2026-12-28

### 第二、三阶段正式签收

- **第二阶段（错因诊所、阶梯提示与同考点巩固）** 与 **第三阶段（课件原页定位、分层补弱与教师讲评闭环）** 经 `003-F` 最终独立复核（B 级有条件通过）并获用户正式签收归档，标签：`phase23-acceptance-20261228`（提交 `f31b694`）。
- 统一作业定向学生范围语义至纯函数模块 `services/assignment_scope.py`（DB 读取 fail-closed、API 写入严格拒绝非法类型与空白成员）。
- 教师任务去重与孤儿清理全面改为逻辑归档（`archived_at` / `archive_reason`），消除跨库竞态下的悬空 `source_task_id`，完整保留历史正式成绩。
- `plan_constraints` 幂等迁移区分历史人工截止日期与作业同步来源，支持多作业独立收紧/释放与学生防延后保护（已知边界 `N-05`：旧表同日碰撞无法事后区分，存量库升级前需备份核查）。
- 补齐组卷预览与 Word 答案导出的服务端权限校验（学生及非本课教师导出 `403`）、私有教材元数据脱敏（`check_visibility=True`）。
- 修复教师端 URL 路由重建与题库搜索失焦（`F-01` / `F-02`）；支持 PPT/PPTX 动态上传与页面索引构建/失败重试（`F-03`），新增 `.pptx` OOXML ZIP 完整性校验，并将 `tests/test_page_index.py` 旧假夹具替换为合法样本。
- [最终复核报告](docs/integration/23_PHASE23_FINAL_ACCEPTANCE_REVIEW.md) · [当前项目交接](docs/integration/PROJECT_HANDOFF.md)

## [phase1-profile-graph-20261226] - 2026-12-26

### 第一阶段正式签收

- 个人学情档案与知识图谱共用学情判定，支持从优先目标进入练习并回看证据。
- 教师可从学生行定位图谱及原答卷，现场补测、练习与正式成绩分离。
- 修复同题重练覆盖独立证据、重复答错引起掌握度异常及复习后建议不一致的问题。
- [签收记录与验证边界](docs/integration/13_PHASE1_ACCEPTANCE.md) · [当前项目交接](docs/integration/PROJECT_HANDOFF.md)

## [V2.3.1] - 2026-08-05

### Added
- **PDF 多模态处理 Pipeline**: 新增完整的 PDF 多模态处理流水线
  - PDF 文本提取
  - 公式识别与提取
  - 图片提取与 image_path 传递
  - 表格识别与 Markdown 结构化增强
- **Qwen Vision 图片描述**: 接入阿里云 Qwen Vision API，提供图片描述和 OCR 文字提取
- **Vision API 可靠性增强**:
  - 自动重试机制（3次指数退避）
  - 可配置超时（默认60秒）
  - 持久化缓存（MD5复合键，30天有效期）
  - 优雅降级（失败时不阻断 PDF 处理）
- **统一 Document metadata schema**: 定义 modality、description、ocr_text 等标准字段
- **混合检索**: 支持 FAISS + BM25 混合检索
- **测试覆盖**: 202 个测试用例，全部通过

### Fixed
- **Formula metadata 一致性**: 修复 formula 文档的 modality 字段被错误覆盖为 'text' 的问题
- **ImageExtractor 接口不匹配**: 修复图片提取器接口兼容性问题
- **表格增强 pipeline**: 修复表格文档的 description 和 ocr_text 字段缺失问题

### Changed
- **Vision 超时配置**: 从硬编码30秒改为可配置默认60秒
- **缓存键增强**: 添加 provider、model、prompt_version 到缓存键，确保缓存一致性
- **错误处理**: 区分超时、认证、配额等错误类型，提供用户友好信息

### Performance
- **Vision 缓存**: 第二次构建时 Vision API 新增调用为0，性能提升21倍
- **检索优化**: 平均检索时间从0.15s降至0.114s（提升24%）
- **构建优化**: PDF 加载时间从23.55s降至21.51s（提升8.7%）

### Testing
- **单元测试**: 202个测试用例，100%通过
- **集成测试**: 覆盖完整多模态 pipeline
- **性能测试**: 验证缓存机制和重试逻辑

## [V2.3.0] - 2026-08-04

### Added
- **PDF 多模态架构**: 实现 PDF 文本、公式、图片、表格的识别与提取
- **FormulaDetector**: 公式检测与提取
- **ImageDetector**: 图片检测与提取
- **TableDetector**: 表格检测与提取
- **DocumentAdapter**: 统一文档适配器
- **混合检索**: FAISS + BM25 混合检索

### Changed
- **Embedding 环境**: 升级到 sentence-transformers 5.6.0 + transformers 5.14.1
- **知识库构建**: 支持多模态文档类型

### Fixed
- **Embedding 兼容性**: 解决 sentence-transformers 与 transformers 版本兼容问题

## [V2.2.1] - 2026-08-03

### Added
- **多模态图片理解**: 支持 JPG/JPEG/PNG/WEBP 格式图片
- **Qwen Vision**: 接入阿里云通义千问视觉模型
- **OCR fallback**: 图片文字提取
- **图片描述缓存**: 基于文件 MD5 的 JSON 缓存

### Fixed
- **图片尺寸限制**: 最大 4096px，最大 4M 像素
- **错误处理**: 区分超时、认证、配额等错误类型
- **日志增强**: [Multimodal] 格式日志

### Performance
- **缓存优化**: 图片描述缓存，30天过期

## [V2.2.0] - 2026-08-02

### Added
- **RAG 核心**: 检索增强生成系统
- **FAISS 向量索引**: Facebook AI Similarity Search
- **BM25 关键词检索**: 基于 rank-bm25
- **Rerank 重排序**: 相关性重排序
- **LLM 集成**: 支持 MiMo、DeepSeek、Qwen 等模型
- **FastAPI 后端**: RESTful API 服务
- **React 前端**: 现代 Web 界面

### Changed
- **模型架构**: 统一 ModelProvider 架构
- **前端状态管理**: 使用 Zustand

---

**版本命名规则**: 主版本.次版本.修订号  
**日期格式**: YYYY-MM-DD  
**变更类型**: Added, Changed, Deprecated, Removed, Fixed, Security
