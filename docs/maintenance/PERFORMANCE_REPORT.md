# PERFORMANCE_REPORT — 优化前后真实性能对比

## 测量方法

- 环境：Intel Core Ultra 9 185H / 32GB / Windows；Python 3.14.5（venv D:/Document/langchain-rag-venv）；Node 24。
- **torch 2.14.1+cpu（CUDA 不可用）**，faiss-cpu；EMBEDDING_DEVICE=auto 已生效但本机无 CUDA torch。
- 后端 API：同一测量脚本（perf/measure_server.py），选择性复制 demo_data（DB+索引+学科清单，约 150MB）到隔离目录，重置测量账号口令；uvicorn 单进程；每 API 5 次取中位数；冷启动=进程启动到 /health/ready 200。
- 优化前=主仓库 master@3919f6c 未改动代码；优化后=cleanup worktree。各测 2 轮取均值（第 1 轮曾受并发测量干扰，已单独重测消除）。
- RAG 检索：固定 8 题问题集（perf/measure_rag.py，基于示例课程_数据结构与算法，含负对照），每题 3 次取中位数；冷启动含模型加载。
- 首屏：dist/index.html 直接引用的 /assets/* 体积合计。
- 原始数据：perf/server-baseline.json、server-baseline2.json、server-after.json（8012/8013 两轮）、rag-baseline.json、rag-after.json、first_view.py 输出。

## 对比表

| 指标 | 优化前 | 优化后 | 变化 | 验证方法 |
|---|---|---|---|---|
| 学生作业列表 API | 189.7ms（196.7/182.6） | 31.3ms（25.7/36.8） | **−83%** | 5 次中位×2 轮，N+1 批量化 |
| 学生任务 API | 20.3ms（13.1/27.4） | 9.6ms（10.4/8.8） | −53% | 同上 |
| 教师课程列表 API | 89.2ms（101.6/76.7） | 71.8ms（65.4/78.1） | −20% | 同上 |
| 班级学情 API | 28.4ms（25.3/31.5） | 21.8ms（13.0/30.6） | −23% | 同上 |
| 学生首页 API | 29.2ms | 25.8ms | −12% | 同上 |
| 会话历史 API | 7.1ms | 5.8ms | −18% | 同上 |
| 学科列表 API | 100.9ms | 107.8ms | 持平（噪声内） | 同上 |
| /health/ready 热 | 6.7ms | 6.6ms（首轮 26.6 为干扰值） | 持平 | 同上 |
| 后端冷启动到 ready | 11.2s（10.55/11.94） | 12.5s（15.1 干扰/12.5） | **无显著变化**（±10% 机器噪声） | 进程启动计时×2 轮 |
| RAG 热检索（8 题中位） | 1.9–2.9ms | 2.2–3.0ms | 持平（小索引，毫秒级） | 每题 3 次中位 |
| RAG 冷首检（含模型加载） | 935ms | 1106ms | 持平（模型加载主导，波动） | 单次 |
| 首屏资源体积 | 988.2KB | 988.4KB | 持平（+0.02%） | index.html 引用合计 |
| 前端构建产物总量 | 见 build-baseline.log | 见 build-final.log | 持平（死代码本被 tree-shake） | vite build |
| 流式渲染 setState 频率 | 每 token 一次（整列表） | 60ms 批处理（≈16/s 上限） | 与 token 速率解耦 | 代码级（FE-02） |
| ECharts 交互重建 | 每次展开/聚焦 dispose+init | 实例复用，仅 setOption | 消除整图重建 | 代码级（FE-03） |
| 视觉增强发布 | N 图=N 次整库重建 | 同学科每批 1 次 | N→1 | test_import_vision_batch |
| tutor SSE 事件 DB 开销 | 每事件 connect+3DDL+WAL+补列 | 每路径一次初始化 | 高频路径去冗余 | 代码级（RAG-05/22） |
| 典型问答模型调用 | 1 LLM + 1 混合检索（+0~1 摘要） | 不变 | 未降低质量换性能 | rag-ai 审计调用点计数 |
| 典型问答 Token | 简洁准则每轮重复进 user（~500 字） | system 唯一权威；详细模式去冲突重复 | 详细模式每轮省 ~500 字 | RAG-08 |

## 典型业务 DB 查询次数（代码级）

| 业务 | 优化前 | 优化后 |
|---|---|---|
| 学生作业列表（M 作业×Q 题） | ~M×(3+Q) 次（逐作业回查+逐题公开视图+逐作业任务/作答） | 5 次批量（作业列表/题目映射/题目公开视图/任务/作答）+ 少量班级课程缓存 |
| 教师作业列表+发布统计（M 作业×S 学生） | ~M×(2+2S) 次 | 题目映射/公开视图/成员(按班去重)/任务 multi/作答 pairs 各 1 次 |
| 增量入库 | FAISS 追加 + BM25 删除 | FAISS 追加 + BM25 追加/自愈（单查询族） |

## 硬件与资源（阶段八）

- **关键发现：本机 torch 为 CPU 构建（2.14.1+cpu，torch.version.cuda=None）**，RTX 4060 Laptop 未被利用。
  设备选择逻辑已健全（EMBEDDING_DEVICE=auto 探测 cuda/mps，失败回退 CPU 并告警；torch 线程限半核）。
  安装 CUDA 版 torch 属环境变更（任务禁止擅自安装不同 CUDA 环境），**留待用户决策**；预期收益：BGE 推理与建库嵌入显著加速。
- faiss-cpu（IndexFlatL2，余弦等价计算正确）；小索引下检索毫秒级，GPU 非瓶颈。
- 模型生命周期：BGE 单例双检锁+失败冷却；GlobalFAISS 指纹新鲜度+失效；import 期不加载模型（启动 15s 延迟后台预热）。
- 缓存无界项已治理（摘要节流字典上限）；磁盘缓存（embedding/token/vision）为有意只增设计，未动（记录长期增长）。
- 资源释放：SSE 断开主动 close 上游；ECharts 卸载 dispose；轮询/监听器清理核查无泄漏（前端审计 §4）。

## 诚实声明

- 冷启动无显著改善（未把启动耗时转移到首次操作；预热机制保持原样）。
- 首屏体积无下降（路由懒加载早已存在；本轮死代码多在不达标模块，本就被 tree-shake）。
- RAG 热检索在小 demo 索引上本就毫秒级，缓存治理的收益在大库/多学科/并发场景（代码级消除整库重复加载）。
- AI 首字响应耗时未单独量化对比（避免大规模付费调用；E2E 实测流式问答正常完成，停止即时生效）。标记为未测量。
- 测量期间机器负载波动导致 ±10~30% 单次噪声，关键结论（作业列表 −83%）经两轮独立重测确认。
