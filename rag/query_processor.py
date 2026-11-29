"""RAG 查询理解与候选后处理模块（零额外 LLM 延迟，纯确定性增强）。

解决检索链路的四类高频痛点：
1. 多轮指代与省略消解：如上轮问“莫尔-库仑强度准则”，本轮问“它的适用条件是什么？”，
   自动从最近历史提取核心主题词补全检索查询（不影响发给大模型的原始问题）。
2. 口语噪音剥离与核心短语提取：剥离“老师你好/请问能不能详细讲讲”等非检索寒暄词，
   保留学科实词、公式符号、章节号与引号概念，防止 BM25 被高频虚词稀释。
3. 对比/并列型复杂问题拆解：如“单轴抗压强度和三轴压缩强度的区别”，拆出子概念查询，
   避免单一向量只召回其中一侧概念导致回答半边缺失。
4. 轻量多信号精排与近重复抑制（MMR 思想）：在未开启 2GB Cross-Encoder 的默认环境下，
   结合 RRF 共识分、精确短语命中、章节标题匹配、意图-模态对齐（公式/定义/图表）及
   3-gram Jaccard 多样性惩罚，提升 top_k 的信息密度与精准度。
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

# 仅作用于查询侧的高频功能词/口语词（绝不修改文档侧持久化的 BM25 语料，保证索引 100% 兼容）
QUERY_STOPWORDS: Set[str] = {
    "的", "了", "吗", "呢", "吧", "呀", "啊", "哦", "嘛", "呗", "哈",
    "是", "有", "在", "和", "与", "或", "及", "把", "被", "给", "让", "对", "向", "往", "从",
    "什么", "怎么", "如何", "为什么", "为何", "哪些", "哪个", "哪里", "多少", "几", "怎样",
    "请问", "老师", "同学", "你好", "您好", "谢谢", "麻烦", "能不能", "可以", "能否", "帮我",
    "帮忙", "一下", "一点", "一些", "详细", "简单", "通俗", "讲讲", "说说", "介绍", "解释",
    "回答", "告诉", "知道", "我想", "请问一下", "是什么", "有哪些", "怎么理解", "意思",
    "这个", "那个", "这些", "那些", "它", "它们", "他", "他们", "这", "那",
}

_POLITE_PREFIX_RE = re.compile(
    r"^(?:(?:老师|同学|你好|您好|嗨|請問一下|请问一下|请教一下|想问一下|帮我看一下|帮我看下|"
    r"請問|请问|麻烦|能不能|能否|可以|帮我|请帮我|我想问|我想知道|想请教|一下)"
    r"[，,、\s]*)+",
    re.IGNORECASE,
)
_TRAILING_NOISE_RE = re.compile(r"[？?！!。，,、；;：:\s]+$")

# 触发多轮主题继承的指代词或光秃属性追问词
_ANAPHORA_RE = re.compile(
    r"(?:^|[^\u4e00-\u9fff])(?:它|它们|他|他们|这个|这种|该|上述|上面|前面|刚才|其中|这里|公式里|式子中|那|那么)"
    r"|(?:^(?:为什么|怎么推导|怎么证明|怎么算|举个例子|能举个例子|适用条件|局限性|优缺点|区别是什么|物理意义|几何意义|单位是什么))"
)

# 对比/多实体拆解模式（使用非贪婪量词 `+?`，避免把“的区别与联系”前半段吃进第二个实体名）
_COMPARE_PATTERNS = (
    # “对比/比较 A 和 B (的...)”
    re.compile(
        r"^(?:请|帮我|试)?(?:对比|比较|区分|辨析|简述|分析)?\s*"
        r"([\u4e00-\u9fffA-Za-z0-9_\-·]{2,20}?)\s*(?:和|与|跟|同|以及|及|vs|VS)\s*"
        r"([\u4e00-\u9fffA-Za-z0-9_\-·]{2,20}?)\s*(?:的)?(?:区别|异同|不同|差异|联系|关系|优缺点|对比|比较)"
    ),
    # “A、B 和 C 分别...”
    re.compile(
        r"([\u4e00-\u9fffA-Za-z0-9_\-·]{2,18}?)[、，,]\s*"
        r"([\u4e00-\u9fffA-Za-z0-9_\-·]{2,18}?)\s*(?:和|与|以及|及)\s*"
        r"([\u4e00-\u9fffA-Za-z0-9_\-·]{2,18}?)\s*(?:的)?(?:分别|各自|有什么区别|异同|定义)"
    ),
)

_QUOTED_TERM_RE = re.compile(r"[「『“\"'《]([^」』”\"'》]{2,28})[」』”\"'》]")
_FORMULA_INTENT_RE = re.compile(r"(?:公式|方程|表达式|算式|计算|求解|推导|单位|符号|系数)")
_DEFINITION_INTENT_RE = re.compile(r"(?:是什么|定义|概念|含义|本质|物理意义|指什么|叫做)")
_VISUAL_INTENT_RE = re.compile(r"(?:图|表|曲线|示意图|流程图|结构图|实验装置|横坐标|纵坐标)")
_STEP_INTENT_RE = re.compile(r"(?:推导|证明|步骤|过程|例题|求解|怎么算|如何计算)")
_CONTEXT_PREFIX_RE = re.compile(r"^【上下文】[^\n]*\n+")


def strip_context_prefix(text: str) -> str:
    """剥离入库时附加的 `【上下文】...\\n` 确定性前缀，还原干净的原文内容。"""
    if not text:
        return ""
    return _CONTEXT_PREFIX_RE.sub("", text, count=1).strip()


def clean_doc_content(doc: Any) -> str:
    """优先取 metadata.original_content（但若正文已拼接邻块则直接剥前缀保留完整内容）。"""
    raw = str(getattr(doc, "page_content", "") or "")
    meta = getattr(doc, "metadata", None) or {}
    if isinstance(meta, dict) and not meta.get("neighbor_expanded"):
        orig = meta.get("original_content")
        if isinstance(orig, str) and orig.strip():
            return orig.strip()
    return strip_context_prefix(raw)


def clean_query_text(query: str) -> str:
    """去除首尾寒暄包装与多余标点，保留完整学科表达。"""
    q = (query or "").strip()
    if not q:
        return ""
    cleaned = _POLITE_PREFIX_RE.sub("", q)
    cleaned = _TRAILING_NOISE_RE.sub("", cleaned).strip()
    return cleaned or q


def filter_query_tokens(tokens: Sequence[str]) -> List[str]:
    """过滤查询分词中的高频虚词/口语词；若全部被过滤则安全回退原 tokens。"""
    if not tokens:
        return []
    kept = [
        t for t in tokens
        if t and t not in QUERY_STOPWORDS and not (len(t) == 1 and t in "的了吗呢吧呀啊是有在和与或")
    ]
    return kept if kept else list(tokens)


def extract_core_terms(text: str, max_terms: int = 6) -> List[str]:
    """从问题中提取高区分度的学科核心词/短语（引号词优先，其次中英文实词）。"""
    if not text:
        return []
    out: List[str] = []
    seen: Set[str] = set()

    def _add(term: str) -> None:
        t = term.strip()
        if len(t) < 2 or t in QUERY_STOPWORDS or t in seen:
            return
        seen.add(t)
        out.append(t)

    # 1) 显式书名号/引号括出的概念
    for m in _QUOTED_TERM_RE.finditer(text):
        _add(m.group(1))

    # 2) 英文缩写、公式符号、章节编号（如 BKT、FSRS、P_cr、第3章）
    for m in re.finditer(r"(?:第\s*\d+\s*[章节课]|[A-Za-z][A-Za-z0-9_\-]{1,15})", text):
        _add(m.group(0))

    # 3) jieba 实词切分
    cleaned = clean_query_text(text)
    try:
        from .bm25_retriever import _tokenize_chinese
        toks = filter_query_tokens(_tokenize_chinese(cleaned, mode="word"))
    except Exception:
        toks = re.findall(r"[\u4e00-\u9fff]{2,8}|[A-Za-z0-9_]{2,12}", cleaned)

    # 优先较长的复合专业词（>=2 字）
    for tok in sorted(toks, key=lambda x: (-min(len(x), 6), toks.index(x))):
        if len(tok) >= 2:
            _add(tok)
        if len(out) >= max_terms:
            break
    return out[:max_terms]


def rewrite_conversational_query(
    question: str,
    history: Optional[Sequence[Dict[str, Any]]] = None,
    fallback_topic: Optional[str] = None,
) -> str:
    """多轮指代与省略补全：当本轮问题含指代词或过短缺主语时，补入最近一轮的核心主题词。

    只用于检索侧查询，绝不篡改发给大模型的用户原话。
    """
    q = (question or "").strip()
    if not q:
        return q

    core_now = extract_core_terms(q, max_terms=4)
    has_anaphora = bool(_ANAPHORA_RE.search(q))
    is_bare_short = len(clean_query_text(q)) <= 10 and len(core_now) <= 1

    if not (has_anaphora or is_bare_short):
        return q

    carry_terms: List[str] = []
    if history:
        # 倒序扫描最近 2 条用户提问提取核心实体
        user_msgs: List[str] = []
        for msg in reversed(list(history)):
            if not isinstance(msg, dict):
                continue
            if str(msg.get("role") or "").lower() == "user":
                content = str(msg.get("content") or "").strip()
                if content and content != q:
                    user_msgs.append(content)
                if len(user_msgs) >= 2:
                    break
        for prev_q in user_msgs:
            for term in extract_core_terms(prev_q, max_terms=3):
                if term not in q and term not in carry_terms:
                    carry_terms.append(term)
            if len(carry_terms) >= 3:
                break

    if not carry_terms and fallback_topic:
        ft = str(fallback_topic).strip()
        if ft and ft not in q:
            carry_terms.append(ft)

    if not carry_terms:
        return q

    prefix = " ".join(carry_terms[:3])
    return f"{prefix} {q}"


def decompose_complex_query(query: str) -> List[str]:
    """识别“对比 A 和 B”或并列多概念提问，返回 2~3 个聚焦子查询；普通单点问题返回 []。"""
    q = clean_query_text(query)
    if len(q) < 6:
        return []
    for pat in _COMPARE_PATTERNS:
        m = pat.search(q)
        if m:
            parts = []
            for grp in m.groups():
                if not grp:
                    continue
                term = _POLITE_PREFIX_RE.sub("", grp).strip().rstrip("的")
                if len(term) >= 2 and term not in QUERY_STOPWORDS and term not in parts:
                    parts.append(term)
            if len(parts) >= 2:
                return parts[:3]
    return []


def needs_neighbor_expansion(query: str) -> bool:
    """判断问题是否倾向需要完整推导/例题/步骤上下文。"""
    return bool(_STEP_INTENT_RE.search(query or "") or _FORMULA_INTENT_RE.search(query or ""))


def _char_trigrams(text: str) -> Set[str]:
    compact = re.sub(r"\s+", "", text or "")[:600]
    if len(compact) < 3:
        return {compact} if compact else set()
    return {compact[i:i + 3] for i in range(len(compact) - 2)}


def _jaccard(a: Set[str], b: Set[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    return inter / float(len(a | b))


def post_fusion_rerank_and_diversify(
    query: str,
    fused_items: List[Dict[str, Any]],
    top_k: int,
    *,
    preserve_primary_score: bool = False,
    dup_threshold: float = 0.82,
) -> List[Dict[str, Any]]:
    """多信号轻量精排 + 近重复多样性控制（< 1ms，零外部模型依赖）。

    - `preserve_primary_score=True`（如已跑完 Cross-Encoder）：保持 Cross-Encoder 主序，
      仅将与前面已选 chunk 高度重复（3-gram Jaccard > dup_threshold）的近似副本后置。
    - `preserve_primary_score=False`（默认 RRF 后）：在严格尊重多路共识（RRF 主分）的基础上，
      融合精确核心词覆盖、章节标题命中、公式/定义/图表模态匹配与原始余弦分做微调精排，再做去重。
    """
    if len(fused_items) <= 1:
        return fused_items[:top_k]

    q_raw = (query or "").strip()
    core_terms = extract_core_terms(q_raw, max_terms=6)
    want_formula = bool(_FORMULA_INTENT_RE.search(q_raw))
    want_def = bool(_DEFINITION_INTENT_RE.search(q_raw))
    want_visual = bool(_VISUAL_INTENT_RE.search(q_raw))

    scored_rows: List[Tuple[float, int, Dict[str, Any]]] = []
    for idx, item in enumerate(fused_items):
        doc = item.get("document")
        content = clean_doc_content(doc) if doc is not None else strip_context_prefix(str(item.get("content") or ""))
        meta = (getattr(doc, "metadata", None) if doc is not None else item.get("metadata")) or {}
        if not isinstance(meta, dict):
            meta = {}

        if preserve_primary_score:
            rank_score = float(item.get("rerank_score") if item.get("rerank_score") is not None else item.get("score", 0.0))
        else:
            base_rrf = float(item.get("score") or 0.0)
            orig_scores = item.get("original_scores") or {}
            vec_sim = float(orig_scores.get("vector") or (item.get("score") if item.get("retrieval_type") == "vector" else 0.0) or 0.0)

            # 注意增量幅度设计：单路 RRF 第 1 名约为 1/61 ≈ 0.01639，双路共识约为 0.032+。
            # 所有特征奖励总上限控制在 ~0.008 以内，确保双路共识始终优先于单路噪声，
            # 同时在同档候选内部精准拉开高相关段落与标题匹配段落。
            bonus = 0.0
            content_lower = content.lower()
            heading_text = f"{meta.get('parent_headings') or ''} {meta.get('section') or ''}".lower()

            if core_terms:
                body_hits = sum(1 for t in core_terms if t.lower() in content_lower)
                head_hits = sum(1 for t in core_terms if t.lower() in heading_text)
                bonus += 0.0035 * (body_hits / len(core_terms))
                if head_hits > 0:
                    bonus += min(0.0028, 0.0016 * head_hits)

            # 完整清洗后短查询若整句逐字出现在正文中，给予精确短语微奖励
            clean_q = clean_query_text(q_raw).lower()
            if 2 <= len(clean_q) <= 18 and clean_q in content_lower:
                bonus += 0.0020

            modality = str(meta.get("modality") or meta.get("type") or "text").lower()
            if want_formula and (modality == "formula" or "=" in content or "$$" in content or "\\" in content):
                bonus += 0.0012
            if want_def and any(kw in content for kw in ("是指", "定义为", "称为", "定义：", "概念：")):
                bonus += 0.0010
            if want_visual and modality in ("image", "table"):
                bonus += 0.0015

            # 向量余弦相似度细粒度破平局（[0, 1] -> 最多 +0.0015）
            if 0.0 < vec_sim <= 1.0:
                bonus += 0.0015 * vec_sim

            rank_score = base_rrf + bonus

        scored_rows.append((rank_score, -idx, item))

    scored_rows.sort(key=lambda r: (r[0], r[1]), reverse=True)
    ordered = [r[2] for r in scored_rows]

    # 近重复抑制：把高度雷同的 chunk 放到备选池尾部，优先让不同角度的证据进入 top_k；
    # 若总候选不足 top_k，仍从备选尾部补齐，绝不无故少返回结果。
    selected: List[Dict[str, Any]] = []
    selected_grams: List[Set[str]] = []
    deferred: List[Dict[str, Any]] = []

    for item in ordered:
        if len(selected) >= top_k:
            break
        doc = item.get("document")
        content = clean_doc_content(doc) if doc is not None else str(item.get("content") or "")
        grams = _char_trigrams(content)
        is_dup = any(_jaccard(grams, prev_g) >= dup_threshold for prev_g in selected_grams)
        if is_dup:
            deferred.append(item)
        else:
            selected.append(item)
            selected_grams.append(grams)

    if len(selected) < top_k and deferred:
        need = top_k - len(selected)
        selected.extend(deferred[:need])

    return selected[:top_k]


__all__ = [
    "QUERY_STOPWORDS",
    "strip_context_prefix",
    "clean_doc_content",
    "clean_query_text",
    "filter_query_tokens",
    "extract_core_terms",
    "rewrite_conversational_query",
    "decompose_complex_query",
    "needs_neighbor_expansion",
    "post_fusion_rerank_and_diversify",
]
