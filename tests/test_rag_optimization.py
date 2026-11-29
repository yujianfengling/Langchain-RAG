"""RAG 检索全链路优化专项测试。

锁定以下核心能力，防止后续改动静默退化：
1. 多轮指代与省略查询改写（历史主题词继承 + 节点主题兜底，且不篡改完整独立问题）
2. 对比/并列复杂问题子查询拆解与双侧召回保障
3. BM25 查询侧口语虚词剥离、章节标题加权与引擎内范围下推（allowed_sources）
4. BGE 中文检索模型非对称查询指令前缀（仅 embed_query 加前缀，embed_documents 不变）
5. 向量检索单次查询内的自适应软阈值挽救（救回边缘相关，拦截低分无关）
6. 多信号轻量精排与 3-gram Jaccard 近重复抑制（多样化证据优先）
7. 同源相邻分块窗口补全（Small-to-Big）与 `【上下文】` 双重前缀去重
"""

from unittest import mock

from langchain_core.documents import Document

from rag import bm25_retriever, embedding, hybrid_retriever, query_processor, rag_service
from services import ai_service


def test_conversational_query_rewrite_resolves_anaphora_and_keeps_standalone():
    history = [
        {"role": "user", "content": "请问莫尔库仑强度准则的定义是什么？"},
        {"role": "assistant", "content": "莫尔库仑准则描述剪切强度与正应力的线性关系。"},
    ]
    rewritten = query_processor.rewrite_conversational_query("它的适用条件和局限性有哪些？", history)
    assert "莫尔" in rewritten or "强度准则" in rewritten
    assert rewritten.endswith("它的适用条件和局限性有哪些？")

    # 独立完整的新问题不应强行拼接上一轮主题
    standalone = "单轴抗压强度实验对试件高径比有什么要求？"
    assert query_processor.rewrite_conversational_query(standalone, history) == standalone

    # 伴学节点兜底：无历史但正在学某节点时，指代提问自动锚定节点主题
    anchored = query_processor.rewrite_conversational_query("公式里的系数怎么理解？", fallback_topic="欧拉公式")
    assert anchored.startswith("欧拉公式 ")


def test_complex_comparison_query_decomposition_recalls_both_sides(monkeypatch):
    subs = query_processor.decompose_complex_query("请对比单轴抗压强度和三轴压缩强度的区别与联系")
    assert subs == ["单轴抗压强度", "三轴压缩强度"]
    assert query_processor.decompose_complex_query("什么是单轴抗压强度") == []

    docs = [
        Document(page_content="单轴抗压强度是指无侧限条件下岩石试件破坏时的最大压应力。",
                 metadata={"file_name": "ch3.pdf", "page": 1, "chunk_index": 0}),
        Document(page_content="三轴压缩强度反映岩石在围压作用下的承载能力，随围压增大而提高。",
                 metadata={"file_name": "ch3.pdf", "page": 5, "chunk_index": 8}),
        Document(page_content="单轴抗压强度实验通常采用圆柱体标准试件。",
                 metadata={"file_name": "ch3.pdf", "page": 2, "chunk_index": 1}),
    ]
    bm25 = bm25_retriever.BM25Retriever(docs)
    monkeypatch.setattr(hybrid_retriever, "_vector_search", lambda *a, **k: ([], "faiss_index_missing"))
    monkeypatch.setattr(hybrid_retriever, "_bm25_retrievers", {"rock_sub": bm25})

    results = hybrid_retriever.retrieve(
        "请对比单轴抗压强度和三轴压缩强度的区别",
        subject_id="rock_sub",
        top_k=2,
        candidate_k=2,
        use_graph=False,
    )
    diag = hybrid_retriever.get_retrieval_diagnostics()
    assert diag["sub_queries"] == ["单轴抗压强度", "三轴压缩强度"]
    joined = "\n".join(r["content"] for r in results)
    assert "单轴抗压强度" in joined and "三轴压缩强度" in joined


def test_bm25_stopword_filtering_and_scoped_allowed_sources():
    docs = [
        Document(page_content="老师请问一下今天详细的课堂讨论安排是什么", metadata={"file_name": "noise.txt"}),
        Document(page_content="剪胀效应是指岩石在剪切变形过程中体积发生膨胀的现象。",
                 metadata={"file_name": "rock.pdf", "section": "剪胀效应"}),
    ]
    retriever = bm25_retriever.BM25Retriever(docs)
    # 即使提问带有大量“老师请问一下详细讲讲”口语词，核心词“剪胀效应”仍必须稳居第一
    hits = retriever.search("老师你好，请问一下能不能详细讲讲剪胀效应是什么呀？", top_k=2)
    assert hits and "剪胀效应" in hits[0]["document"].page_content

    # 引擎内范围过滤只返回指定文件
    scoped = retriever.search("剪胀效应 课堂", top_k=5, allowed_sources={"rock.pdf"})
    assert len(scoped) == 1
    assert scoped[0]["document"].metadata["file_name"] == "rock.pdf"


def test_bge_zh_query_instruction_applied_only_to_queries(monkeypatch):
    seen_queries = []
    seen_docs = []

    class FakeHF:
        def __init__(self, **kwargs):
            pass

        def embed_query(self, text):
            seen_queries.append(text)
            return [1.0, 0.0]

        def embed_documents(self, texts):
            seen_docs.extend(texts)
            return [[1.0, 0.0] for _ in texts]

    with mock.patch("langchain_community.embeddings.HuggingFaceEmbeddings", FakeHF):
        emb = embedding.BatchedHuggingFaceEmbeddings(
            model_name="/snapshots/abc123",
            logical_model_name="BAAI/bge-small-zh-v1.5",
        )
        emb.embed_query("什么是欧拉公式")
        emb.embed_documents(["欧拉公式描述细长压杆临界力。"])

    assert seen_queries[0] == embedding.BGE_ZH_QUERY_INSTRUCTION + "什么是欧拉公式"
    assert seen_docs[0] == "欧拉公式描述细长压杆临界力。"


def test_vector_adaptive_soft_threshold_rescues_borderline_and_blocks_noise(monkeypatch):
    class FakeStore:
        def count(self):
            return 2

        def similarity_search(self, query, k=4, with_scores=False, score_threshold=None):
            return [
                (Document(page_content="边缘高相关释义", metadata={"file_name": "a.pdf"}), 0.42),
                (Document(page_content="无关噪声", metadata={"file_name": "b.pdf"}), 0.21),
            ]

    monkeypatch.setattr("rag.embedding.get_embedding_model", lambda: object())
    monkeypatch.setattr(hybrid_retriever.GlobalFAISS, "get", lambda *a, **k: FakeStore())

    rescued, err = hybrid_retriever._vector_search("同义改写提问", "subj_soft", top_k=3, threshold=0.50)
    assert err is None
    assert len(rescued) == 1
    assert rescued[0]["document"].page_content == "边缘高相关释义"
    assert hybrid_retriever.get_retrieval_diagnostics()["threshold_relaxed"] is True


def test_post_fusion_deduplicates_near_identical_chunks():
    items = [
        {"document": Document(page_content="二叉树的前序遍历访问顺序为：先访问根节点，再前序遍历左子树，最后前序遍历右子树。",
                              metadata={"file_name": "ppt.pdf", "page": 1}),
         "score": 0.032, "retrieval_type": "hybrid"},
        {"document": Document(page_content="二叉树的前序遍历访问顺序为：先访问根节点，再前序遍历左子树，最后前序遍历右子树！",
                              metadata={"file_name": "notes.docx", "page": 2}),
         "score": 0.031, "retrieval_type": "hybrid"},
        {"document": Document(page_content="前序遍历的非递归实现借助显式栈保存待回溯节点，时间复杂度为 O(n)。",
                              metadata={"file_name": "book.pdf", "page": 8}),
         "score": 0.025, "retrieval_type": "vector"},
    ]
    ranked = query_processor.post_fusion_rerank_and_diversify("二叉树前序遍历", items, top_k=2)
    assert len(ranked) == 2
    # 第二条应选互补的非递归复杂度内容，而非几乎逐字重复的副本
    assert "非递归实现" in ranked[1]["document"].page_content


def test_neighbor_window_stitching_and_context_prefix_deduplication(monkeypatch):
    c0 = Document(
        page_content="【上下文】资料《材料力学.pdf》；章节：压杆稳定；第 10 页。\n细长中心受压直杆临界力的欧拉公式推导如下：",
        metadata={
            "file_name": "材料力学.pdf",
            "source": "材料力学.pdf",
            "section": "压杆稳定",
            "page": 9,
            "chunk_index": 0,
            "original_content": "细长中心受压直杆临界力的欧拉公式推导如下：",
        },
    )
    c1 = Document(
        page_content="【上下文】资料《材料力学.pdf》；章节：压杆稳定；第 10 页。\n代入两端铰支边界条件可得临界力 P_cr = π²EI / (μl)²。",
        metadata={
            "file_name": "材料力学.pdf",
            "source": "材料力学.pdf",
            "section": "压杆稳定",
            "page": 9,
            "chunk_index": 1,
            "original_content": "代入两端铰支边界条件可得临界力 P_cr = π²EI / (μl)²。",
        },
    )

    class DummyStore:
        documents = [c0, c1]

    safe = hybrid_retriever._safe_dir_name("mech_sub")
    monkeypatch.setitem(hybrid_retriever.GlobalFAISS._instances, safe, DummyStore())

    expanded = ai_service._expand_neighbor_window([c0], "mech_sub", "欧拉公式怎么推导")
    assert len(expanded) == 1
    assert "P_cr = π²EI / (μl)²" in expanded[0].page_content
    # 不得原地污染缓存中的原始 Document
    assert "P_cr" not in c0.page_content

    ctx_text = rag_service.build_context(expanded, numbered=True)
    assert "【上下文】" not in ctx_text
    assert "[1] 来源: 材料力学.pdf" in ctx_text
    assert "P_cr = π²EI / (μl)²" in ctx_text

    sources = ai_service.extract_sources([c0])
    assert not sources[0]["snippet"].startswith("【上下文】")


def test_sparse_bm25_subgram_recalls_compound_and_query_vector_lru_cache(monkeypatch):
    # 1) 语料里是长复合词 token，查询是二元子词或更长未登录词组合时，二元子词倒排能召回
    d1 = Document(page_content="试验测得花岗岩试件加载破坏特征。", metadata={"file_name": "a.txt"})
    d1_tokens = ["单轴抗压强度", "花岗岩"]
    d2 = Document(page_content="水准测量闭合差调整。", metadata={"file_name": "b.txt"})
    d2_tokens = ["水准测量", "闭合差"]
    bm25 = bm25_retriever.BM25Retriever.from_persisted([d1, d2], [d1_tokens, d2_tokens])

    hits_sub = bm25.search("抗压", top_k=2)
    assert hits_sub and hits_sub[0]["document"] is d1

    hits_super = bm25.search("水准测量闭合差", top_k=2)
    assert hits_super and hits_super[0]["document"] is d2

    # 2) 查询向量 LRU 缓存：重复查询只触发 1 次底层模型前向推理
    call_count = {"n": 0}

    class CountingHF:
        def __init__(self, **kwargs):
            pass

        def embed_query(self, text):
            call_count["n"] += 1
            return [0.5, 0.5]

        def embed_documents(self, texts):
            return [[0.5, 0.5] for _ in texts]

    with mock.patch("langchain_community.embeddings.HuggingFaceEmbeddings", CountingHF):
        emb = embedding.BatchedHuggingFaceEmbeddings(
            model_name="/snapshots/xyz",
            logical_model_name="BAAI/bge-small-zh-v1.5",
        )
        v1 = emb.embed_query("什么是二叉树")
        v2 = emb.embed_query("什么是二叉树")
    assert v1 == v2
    assert call_count["n"] == 1

