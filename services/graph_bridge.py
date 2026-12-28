"""
知识图谱桥接层（Graph Bridge）

打通 `rag/knowledge_graph` 与学习主链路，消除知识图谱孤岛：
1. 实体对齐：把掌握度/错题/班级学情/学习路线中的知识点名，映射到图谱概念节点（纯本地、确定性、零 LLM 调用）。
2. 前置知识溯因：沿图谱先修/推导/定义/包含边 + 学习路线 prerequisites DAG 反向 1–2 跳，
   定位“表层错题”背后是否由未掌握的前置概念引起，且只引用真实统计数字。
3. 学情热力图叠加：
   - 学生视角：掌握度（最新口径）+ BKT 概率 + FSRS 记忆保持率 + 错题数 + 路线节点映射
   - 教师视角：班级错误率 + 样本量 + 涉及学生 + 样本门槛（严格遵守 enough_data 口径）
4. 轻量 GraphRAG 检索扩展：零额外 LLM、毫秒级内存查表，输出 1 跳扩展概念与精炼关系三元组，
   供混合检索（hybrid_retriever）与伴学 Agent（tutor_tools）使用。
"""

from __future__ import annotations

import re
from collections import deque
from datetime import date, timedelta
from typing import Any, Dict, List, Optional, Set, Tuple

from utils.logger import logger

# 边方向约定（与 KnowledgeGraph/index.tsx 一致）：
# - DEPEND_TO_BASE: source 依赖/属于 target（target 是前置或上位概念）
# - BASE_TO_DERIVED: source 推导/定义/包含 target（source 是前置或上位概念）
_DEPEND_TO_BASE = {"前置条件", "属于", "应用"}
_BASE_TO_DERIVED = {"推导", "定义", "包含"}
_CORE_EXPANSION_RELATIONS = _DEPEND_TO_BASE | _BASE_TO_DERIVED | {"相关", "举例"}

_RELATION_ROLE_LABELS = {
    "前置条件": "先修前置",
    "推导": "推导基础",
    "定义": "定义基础",
    "包含": "上位概念",
    "属于": "所属上位",
    "应用": "基础理论",
    "map_prereq": "学习路线先修",
}

# 可靠先修关系（只有这些能用于「先修缺口」诊断；相关/包含/举例/应用/属于只用于
# 图谱拓扑与解锁计数，不能证明学不会是因为前置没掌握）。
_RELIABLE_PREREQ_RELATIONS = {"前置条件", "推导", "定义", "map_prereq"}

_PUNCT_RE = re.compile(r"[\s\u3000，。、；：！？,.;:!?·\-—_（）()\[\]【】「」“”‘’\"'`]+")
_PAREN_RE = re.compile(r"[（(][^）)]*[）)]")


def normalize_concept(name: str) -> str:
    """概念名归一化：去括号注释、空白与标点，统一小写。"""
    text = str(name or "").strip().lower()
    text = _PAREN_RE.sub("", text)
    text = _PUNCT_RE.sub("", text)
    return text


def _char_bigrams(text: str) -> Set[str]:
    if len(text) < 2:
        return {text} if text else set()
    return {text[i:i + 2] for i in range(len(text) - 1)}


def _token_overlap(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    ga, gb = _char_bigrams(a), _char_bigrams(b)
    if not ga or not gb:
        return 0.0
    inter = len(ga & gb)
    union = len(ga | gb)
    return inter / union if union else 0.0


_GRAPH_MEM_CACHE: Dict[Tuple[str, str], Tuple[float, int, Dict[str, Any]]] = {}


def invalidate_graph_cache(subject_id: Optional[str] = None) -> None:
    """清理图谱内存缓存（显式修改图谱映射或重建图谱后调用，避免同毫秒 mtime 命中旧缓存）。"""
    if not subject_id:
        _GRAPH_MEM_CACHE.clear()
        return
    stale = [k for k in _GRAPH_MEM_CACHE if k[1] == subject_id]
    for k in stale:
        _GRAPH_MEM_CACHE.pop(k, None)


def _ensure_kp_graph_mappings_table(conn: Any) -> None:
    """确保课程显式知识点→图谱节点映射表存在（不污染公共图谱 JSON）。"""
    conn.execute(
        """CREATE TABLE IF NOT EXISTS kp_graph_mappings (
             subject_id TEXT NOT NULL,
             knowledge_point_id TEXT NOT NULL,
             graph_node_id TEXT NOT NULL,
             graph_node_label TEXT,
             updated_by TEXT,
             updated_at TEXT NOT NULL,
             PRIMARY KEY (subject_id, knowledge_point_id)
           )"""
    )


def _load_explicit_kp_mappings(subject_id: str, conn: Any = None) -> Dict[str, Dict[str, Any]]:
    """批量读取某学科的教师显式知识点映射（只读；表尚未创建时返回空字典）。"""
    sid = str(subject_id or "").strip()
    if not sid:
        return {}
    from services import learning_data
    own_conn = conn is None
    if own_conn:
        conn = learning_data._get_db()
    try:
        exists = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='kp_graph_mappings'"
        ).fetchone()
        if not exists:
            return {}
        rows = conn.execute(
            """SELECT subject_id, knowledge_point_id, graph_node_id, graph_node_label, updated_by, updated_at
               FROM kp_graph_mappings WHERE subject_id=?""",
            (sid,),
        ).fetchall()
        return {
            str(r["knowledge_point_id"]): {
                "subject_id": str(r["subject_id"]),
                "knowledge_point_id": str(r["knowledge_point_id"]),
                "graph_node_id": str(r["graph_node_id"]),
                "graph_node_label": r["graph_node_label"],
                "updated_by": r["updated_by"],
                "updated_at": r["updated_at"],
            }
            for r in rows
            if r["knowledge_point_id"] and r["graph_node_id"]
        }
    except Exception as e:
        logger.debug(f"读取显式知识点映射失败 subject={sid}: {e}")
        return {}
    finally:
        if own_conn:
            conn.close()


def _get_explicit_kp_mapping(subject_id: str, kp_id: Optional[str]) -> Optional[Dict[str, Any]]:
    """读取单个知识点在指定学科下的教师显式映射（严格按 subject_id 隔离，只读）。"""
    sid = str(subject_id or "").strip()
    kid = str(kp_id or "").strip()
    if not sid or not kid:
        return None
    from services import learning_data
    conn = learning_data._get_db()
    try:
        exists = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='kp_graph_mappings'"
        ).fetchone()
        if not exists:
            return None
        row = conn.execute(
            """SELECT subject_id, knowledge_point_id, graph_node_id, graph_node_label, updated_by, updated_at
               FROM kp_graph_mappings WHERE subject_id=? AND knowledge_point_id=?""",
            (sid, kid),
        ).fetchone()
        if not row or not row["graph_node_id"]:
            return None
        return {
            "subject_id": str(row["subject_id"]),
            "knowledge_point_id": str(row["knowledge_point_id"]),
            "graph_node_id": str(row["graph_node_id"]),
            "graph_node_label": row["graph_node_label"],
            "updated_by": row["updated_by"],
            "updated_at": row["updated_at"],
        }
    except Exception as e:
        logger.debug(f"读取单个显式知识点映射失败 subject={sid} kp={kid}: {e}")
        return None
    finally:
        conn.close()


def list_course_kp_mappings(subject_id: str) -> Dict[str, Any]:
    """列出学科全部知识点的图谱映射状态与候选节点（供教师端映射治理工作台使用）。"""
    from services import learning_data
    graph = load_subject_graph(subject_id)
    raw_nodes = (graph or {}).get("nodes") or []
    nodes_meta = [
        {
            "id": str(n.get("id") or n.get("label") or ""),
            "label": str(n.get("label") or n.get("id") or ""),
            "type": n.get("type") or "concept",
        }
        for n in raw_nodes
        if isinstance(n, dict) and str(n.get("id") or n.get("label") or "").strip()
    ]
    kp_rows = [
        r for r in (learning_data.list_knowledge_points(subject_id) or [])
        if str(r.get("name") or "").strip() and str(r.get("name") or "").strip() != "待确认"
    ]
    ctx = build_mapping_context(subject_id, graph=graph, kp_rows=kp_rows)
    items: List[Dict[str, Any]] = []
    bound_n = 0
    pending_n = 0
    unmatched_n = 0
    for r in kp_rows:
        kid = str(r.get("id") or "")
        kname = str(r.get("name") or "").strip()
        m = resolve_knowledge_point_mapping(
            subject_id, kid, label=kname, graph=graph, context=ctx)
        ms = m.get("match_status") or "unmatched"
        is_bound = is_auto_bound_match(ms) and bool(m.get("graph_node_id"))
        needs_conf = bool(m.get("needs_confirmation")) or ms in ("ambiguous", "contained", "stale_mapping")
        is_explicit = bool(m.get("is_explicit")) or ms == "explicit"
        if is_bound:
            bound_n += 1
        elif needs_conf:
            pending_n += 1
        else:
            unmatched_n += 1
        items.append({
            "knowledge_point_id": kid,
            "knowledge_point": kname,
            "match_status": ms,
            "graph_node_id": m.get("graph_node_id"),
            "graph_node_label": m.get("graph_node_label"),
            "needs_confirmation": needs_conf,
            "is_bound": is_bound,
            "is_explicit": is_explicit,
            "stale_mapping": bool(m.get("stale_mapping")),
            "stale_graph_node_id": m.get("stale_graph_node_id"),
            "stale_graph_node_label": m.get("stale_graph_node_label"),
            "candidates": m.get("graph_match_candidates") or [],
        })
    order_rank = {
        "stale_mapping": 0,
        "ambiguous": 1,
        "contained": 2,
        "unmatched": 3,
        "explicit": 4,
        "alias": 5,
        "normalized": 6,
        "exact": 7,
    }
    items.sort(key=lambda x: (order_rank.get(x["match_status"], 9), x["knowledge_point"]))
    return {
        "subject_id": subject_id,
        "has_graph": bool(nodes_meta),
        "nodes": nodes_meta,
        "items": items,
        "summary": {
            "total": len(items),
            "bound": bound_n,
            "pending_confirmation": pending_n,
            "unmatched": unmatched_n,
            "actionable": pending_n + unmatched_n,
        },
    }


def set_explicit_kp_graph_mapping(
    subject_id: str,
    kp_id: str,
    graph_node_id: Optional[str] = None,
    *,
    updated_by: Optional[str] = None,
) -> Dict[str, Any]:
    """将知识点显式绑定到指定图谱节点（或传空解除显式绑定）。

    仅持久化至 learning_loop.db 的 kp_graph_mappings 专用表（BEGIN IMMEDIATE 原子写入），
    绝不修改公共知识图谱 JSON 文件。
    """
    from services import learning_data
    from services.teaching_data import TeachingError

    subject_id = str(subject_id or "").strip()
    kp_id = str(kp_id or "").strip()
    target_nid = str(graph_node_id or "").strip() or None
    clean_updated_by = str(updated_by or "").strip() or None
    if not subject_id or not kp_id:
        raise TeachingError("缺少知识点参数", "invalid_request")
    kp = learning_data.get_knowledge_point(kp_id)
    if not kp or kp.get("subject_id") != subject_id:
        raise TeachingError("知识点不存在或不属于当前课程", "not_found")
    kp_name = str(kp.get("name") or "").strip()
    if not kp_name or kp_name == "待确认":
        raise TeachingError("待确认知识点不可绑定图谱节点", "invalid_request")

    target_label: Optional[str] = None
    if target_nid:
        graph = load_subject_graph(subject_id)
        nodes = (graph or {}).get("nodes") if isinstance((graph or {}).get("nodes"), list) else []
        if not nodes:
            raise TeachingError("当前课程尚未生成知识图谱，请先生成图谱后再绑定", "invalid_request")
        target_node = None
        for n in nodes:
            if isinstance(n, dict) and str(n.get("id") or n.get("label") or "") == target_nid:
                target_node = n
                break
        if target_node is None:
            raise TeachingError("目标图谱节点不存在", "not_found")
        target_label = str(target_node.get("label") or target_node.get("id") or target_nid)

    conn = learning_data._get_db()
    try:
        if not conn.in_transaction:
            conn.execute("BEGIN IMMEDIATE")
        _ensure_kp_graph_mappings_table(conn)
        if target_nid:
            conn.execute(
                """INSERT INTO kp_graph_mappings
                   (subject_id, knowledge_point_id, graph_node_id, graph_node_label, updated_by, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(subject_id, knowledge_point_id) DO UPDATE SET
                       graph_node_id=excluded.graph_node_id,
                       graph_node_label=excluded.graph_node_label,
                       updated_by=excluded.updated_by,
                       updated_at=excluded.updated_at""",
                (subject_id, kp_id, target_nid, target_label, clean_updated_by, learning_data._now()),
            )
        else:
            conn.execute(
                "DELETE FROM kp_graph_mappings WHERE subject_id=? AND knowledge_point_id=?",
                (subject_id, kp_id),
            )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    invalidate_graph_cache(subject_id)
    resolved = resolve_knowledge_point_mapping(subject_id, kp_id, label=kp_name)
    return {
        "knowledge_point_id": kp_id,
        "knowledge_point": kp_name,
        "match_status": resolved.get("match_status"),
        "graph_node_id": resolved.get("graph_node_id"),
        "graph_node_label": resolved.get("graph_node_label"),
        "needs_confirmation": bool(resolved.get("needs_confirmation")),
        "is_explicit": bool(resolved.get("is_explicit")),
        "stale_mapping": bool(resolved.get("stale_mapping")),
        "stale_graph_node_id": resolved.get("stale_graph_node_id"),
        "stale_graph_node_label": resolved.get("stale_graph_node_label"),
        "candidates": resolved.get("graph_match_candidates") or [],
    }


def load_subject_graph(subject_id: str) -> Optional[Dict[str, Any]]:
    """安全加载学科知识图谱（带 (mtime, size) 校验的内存缓存，避免每次检索重复读盘解析 JSON）。"""
    if not subject_id:
        return None
    try:
        import os
        from config.path_config import get_data_dir
        from rag.vector_store import _safe_dir_name

        data_root = str(get_data_dir())
        gpath = os.path.join(data_root, "knowledge_graph", f"{_safe_dir_name(subject_id)}.json")
        cache_key = (data_root, subject_id)
        try:
            st = os.stat(gpath)
            fp = (st.st_mtime, st.st_size)
        except OSError:
            _GRAPH_MEM_CACHE.pop(cache_key, None)
            fp = None

        if fp is not None:
            cached = _GRAPH_MEM_CACHE.get(cache_key)
            if cached is not None and cached[0] == fp[0] and cached[1] == fp[1]:
                return cached[2]

        from rag.knowledge_graph import load_knowledge_graph
        graph = load_knowledge_graph(subject_id)
        if not graph or not isinstance(graph.get("nodes"), list):
            _GRAPH_MEM_CACHE.pop(cache_key, None)
            return None
        if fp is not None:
            if len(_GRAPH_MEM_CACHE) > 32:
                _GRAPH_MEM_CACHE.clear()
            _GRAPH_MEM_CACHE[cache_key] = (fp[0], fp[1], graph)
        return graph
    except Exception as e:
        logger.debug(f"加载学科知识图谱跳过 subject={subject_id}: {e}")
        return None


def match_concept_to_node(label: str, nodes: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """把单个知识点/查询词对齐到最匹配的图谱节点（无可靠匹配返回 None）。"""
    norm = normalize_concept(label)
    if len(norm) < 2 or not nodes:
        return None

    best_node: Optional[Dict[str, Any]] = None
    best_score = 0.0

    for node in nodes:
        nlabel = str(node.get("label") or node.get("id") or "")
        nnorm = normalize_concept(nlabel)
        if len(nnorm) < 2:
            continue
        if norm == nnorm:
            return node
        # 子串包含：要求较短词至少 2 字符且占比合理，避免单字或泛词误配
        if norm in nnorm or nnorm in norm:
            shorter = min(len(norm), len(nnorm))
            longer = max(len(norm), len(nnorm))
            score = 0.72 + 0.25 * (shorter / longer)
            if score > best_score:
                best_score = score
                best_node = node
            continue
        ov = _token_overlap(norm, nnorm)
        if ov >= 0.45 and ov > best_score:
            best_score = ov
            best_node = node

    return best_node


def align_labels_to_graph(
    labels: List[str],
    nodes: List[Dict[str, Any]],
) -> Tuple[Dict[str, str], Dict[str, List[str]]]:
    """
    批量对齐：返回 (label -> node_id, node_id -> [labels])。
    """
    label_to_node: Dict[str, str] = {}
    node_to_labels: Dict[str, List[str]] = {}
    for raw in labels:
        label = str(raw or "").strip()
        if not label or label == "待确认":
            continue
        hit = match_concept_to_node(label, nodes)
        if not hit:
            continue
        nid = str(hit.get("id") or hit.get("label") or "")
        if not nid:
            continue
        label_to_node[label] = nid
        bucket = node_to_labels.setdefault(nid, [])
        if label not in bucket:
            bucket.append(label)
    return label_to_node, node_to_labels


# ============ 严格映射（阶段一：档案 × 图谱 × 学习路线） ============
# 宽松 match_concept_to_node / align_labels_to_graph 保留给 GraphRAG 检索；
# 面向档案/图谱联动的映射必须走这里的严格规则，禁止静默选第一个候选。

_MATCH_LAYERS = ("explicit", "exact", "normalized", "alias", "contained")
_MAP_MATCH_LAYERS = ("exact", "normalized", "alias", "contained")

# P1-2a：只有可靠层允许自动填写 graph_node_id / map_node_id。
# contained 仅作弱候选：保留 match_status 与候选列表，但两类 ID 必须为 None；
# 是否采用必须由用户/上游确认（绝不把「定积分」自动绑到「不定积分」）。
_AUTO_BIND_LAYERS = frozenset({"explicit", "exact", "normalized", "alias"})


def is_auto_bound_match(match_status: Optional[str]) -> bool:
    """严格映射结果是否已自动绑定（contained / ambiguous / unmatched 均未绑定）。"""
    return str(match_status or "") in _AUTO_BIND_LAYERS


def _entity_alias_values(node: Dict[str, Any]) -> List[str]:
    """节点自带的别名（knowledge_point_aliases 为主，兼容 aliases/alias）。"""
    out: List[str] = []
    for key in ("knowledge_point_aliases", "aliases", "alias"):
        val = node.get(key)
        if isinstance(val, str) and val.strip():
            out.append(val.strip())
        elif isinstance(val, (list, tuple, set)):
            out.extend(str(x).strip() for x in val if str(x or "").strip())
    return out


def _explicit_kp_ids(node: Dict[str, Any]) -> Set[str]:
    ids: Set[str] = set()
    single = node.get("knowledge_point_id")
    if single is not None and str(single).strip():
        ids.add(str(single).strip())
    many = node.get("knowledge_point_ids")
    if isinstance(many, (list, tuple, set)):
        ids.update(str(x).strip() for x in many if str(x or "").strip())
    return ids


def _strict_match_entities(
    label: str,
    entities: List[Dict[str, Any]],
    *,
    kp_id: Optional[str],
    aliases: Optional[List[str]],
    id_getter,
    label_getter,
    allow_explicit: bool = True,
):
    """返回 (最高优先级层, 该层候选实体列表, 候选分数映射)。

    层优先级：explicit > exact > normalized > alias > contained。
    只要最高层有多个候选，调用方即判 ambiguous 并清空自动匹配 ID。
    """
    lab = str(label or "").strip()
    norm = normalize_concept(lab)
    alias_norm = {normalize_concept(a) for a in (aliases or []) if normalize_concept(str(a))}
    entities = [e for e in (entities or []) if isinstance(e, dict)]

    if allow_explicit and kp_id:
        wanted = str(kp_id).strip()
        hits = [e for e in entities if wanted in _explicit_kp_ids(e)]
        if hits:
            return "explicit", hits, {}

    if lab:
        hits = [e for e in entities if str(label_getter(e) or "").strip() == lab]
        if hits:
            return "exact", hits, {}

    if norm:
        hits = [e for e in entities
                if normalize_concept(str(label_getter(e) or "")) == norm]
        if hits:
            return "normalized", hits, {}

    if norm or alias_norm:
        hits = []
        for e in entities:
            ename_norm = normalize_concept(str(label_getter(e) or ""))
            e_alias_norm = {normalize_concept(a) for a in _entity_alias_values(e)
                            if normalize_concept(a)}
            if ((norm and norm in e_alias_norm)
                    or (ename_norm and ename_norm in alias_norm)
                    or (alias_norm and e_alias_norm and (alias_norm & e_alias_norm))):
                hits.append(e)
        if hits:
            return "alias", hits, {}

    # contained：仅在唯一包含、较短名 >= 2 字且占比 >= 0.5 时自动采用（中等置信）
    if len(norm) >= 2:
        scored = []
        for e in entities:
            ename_norm = normalize_concept(str(label_getter(e) or ""))
            if len(ename_norm) < 2 or ename_norm == norm:
                continue
            if norm in ename_norm or ename_norm in norm:
                shorter = min(len(norm), len(ename_norm))
                longer = max(len(norm), len(ename_norm))
                ratio = shorter / longer if longer else 0.0
                if shorter >= 2 and ratio >= 0.5:
                    scored.append((e, round(ratio, 4)))
        if scored:
            return "contained", [e for e, _ in scored], {id_getter(e): s for e, s in scored}

    return "unmatched", [], {}


def _graph_candidate(node: Dict[str, Any], layer: str, score: Optional[float] = None) -> Dict[str, Any]:
    nid = str(node.get("id") or node.get("label") or "")
    nlabel = str(node.get("label") or nid)
    item = {
        "graph_node_id": nid,
        "graph_node_label": nlabel,
        "label": nlabel,
        "match_status": layer,
    }
    if score is not None:
        item["score"] = score
    return item


def match_knowledge_point_to_graph(
    label: str,
    nodes: List[Dict[str, Any]],
    *,
    kp_id: Optional[str] = None,
    aliases: Optional[List[str]] = None,
    allow_explicit: bool = True,
) -> Dict[str, Any]:
    """把知识点严格映射到图谱节点（阶段一契约 §2）。

    返回字段：graph_node_id / graph_node_label / match_status / graph_match_candidates /
    needs_confirmation（P1-2a 修订）。
    - 最高优先级层多个候选 → match_status=ambiguous 且 graph_node_id=None（不静默选第一个）；
    - 无候选 → unmatched；
    - contained（唯一包含、较短名 >=2 字、占比 >=0.5，候选带分数）仅作弱候选：
      match_status 保留 contained、候选全部保留且 needs_confirmation=True，
      但 graph_node_id / graph_node_label 必须为 None，绝不自动绑定；
    - explicit / exact / normalized / alias 仍自动采用（explicit 来自节点
      knowledge_point_id / knowledge_point_ids 只读兼容字段，稳定 ID 优先）。
    """
    layer, hits, scores = _strict_match_entities(
        label, nodes or [], kp_id=kp_id, aliases=aliases,
        id_getter=lambda n: str(n.get("id") or n.get("label") or ""),
        label_getter=lambda n: str(n.get("label") or n.get("id") or ""),
        allow_explicit=allow_explicit,
    )
    if not isinstance(label, str):
        label = str(label or "")
    if layer == "unmatched":
        return {
            "label": label.strip(),
            "graph_node_id": None, "graph_node_label": None,
            "match_status": "unmatched", "graph_match_candidates": [],
            "candidate_count": 0, "needs_confirmation": False,
        }
    # 同层去重（极少数图谱可能把节点 id 重复写两次）
    seen: Set[str] = set()
    deduped: List[Dict[str, Any]] = []
    for n in hits:
        nid = str(n.get("id") or n.get("label") or "")
        if nid in seen:
            continue
        seen.add(nid)
        deduped.append(n)
    candidates = [_graph_candidate(n, layer, scores.get(str(n.get("id") or n.get("label") or "")))
                  for n in deduped]
    unique = len(candidates) == 1
    match_status = layer if unique else "ambiguous"
    auto_bound = bool(unique and layer in _AUTO_BIND_LAYERS)
    node = deduped[0] if auto_bound else None
    nid = str(node.get("id") or node.get("label") or "") if node else None
    nlabel = str(node.get("label") or nid) if node else None
    return {
        "label": label.strip(),
        "graph_node_id": nid,
        "graph_node_label": nlabel,
        "match_status": match_status,
        "graph_match_candidates": candidates,
        "candidate_count": len(candidates),
        "needs_confirmation": bool(candidates) and not auto_bound,
    }


def _map_candidate(node: Dict[str, Any], layer: str, score: Optional[float] = None) -> Dict[str, Any]:
    nid = str(node.get("node_id") or "")
    nlabel = str(node.get("label") or nid)
    item = {
        "map_node_id": nid,
        "map_node_label": nlabel,
        "label": nlabel,
        "match_status": layer,
    }
    if score is not None:
        item["score"] = score
    return item


def _match_knowledge_point_to_map(
    label: str,
    map_nodes: List[Dict[str, Any]],
    *,
    aliases: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """学习路线严格匹配（排除 chapter；同名路线节点多个时 ambiguous）。

    P1-2a：contained 只给 map_match_candidates（map_match_status 可保持 contained），
    map_node_id / map_node_label 必须为 None 待确认；explicit/exact/normalized/alias 才自动绑定。
    """
    eligible = [n for n in (map_nodes or [])
                if isinstance(n, dict) and n.get("node_id")
                and str(n.get("level") or "") != "chapter"]
    layer, hits, scores = _strict_match_entities(
        label, eligible, kp_id=None, aliases=aliases,
        id_getter=lambda n: str(n.get("node_id") or ""),
        label_getter=lambda n: str(n.get("label") or n.get("node_id") or ""),
        allow_explicit=False,
    )
    if layer == "unmatched":
        return {
            "map_node_id": None, "map_node_label": None,
            "map_match_status": "unmatched", "map_match_candidates": [],
            "map_needs_confirmation": False,
        }
    seen: Set[str] = set()
    deduped: List[Dict[str, Any]] = []
    for n in hits:
        nid = str(n.get("node_id") or "")
        if nid in seen:
            continue
        seen.add(nid)
        deduped.append(n)
    candidates = [_map_candidate(n, layer, scores.get(str(n.get("node_id") or "")))
                  for n in deduped]
    unique = len(candidates) == 1
    auto_bound = bool(unique and layer in _AUTO_BIND_LAYERS)
    node = deduped[0] if auto_bound else None
    return {
        "map_node_id": str(node.get("node_id")) if node else None,
        "map_node_label": str(node.get("label") or node.get("node_id")) if node else None,
        "map_match_status": layer if unique else "ambiguous",
        "map_match_candidates": candidates,
        "map_needs_confirmation": bool(candidates) and not auto_bound,
    }


def _resolve_graph_match(
    label: str,
    nodes: List[Dict[str, Any]],
    *,
    kp_id: Optional[str],
    aliases: Optional[List[str]],
    explicit_mapping: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """按优先级解析知识点→图谱节点：专用表显式映射 > 旧 JSON 只读字段 > 自动严格匹配。"""
    if explicit_mapping and explicit_mapping.get("graph_node_id"):
        target_nid = str(explicit_mapping["graph_node_id"]).strip()
        target_node = None
        for n in (nodes or []):
            if not isinstance(n, dict):
                continue
            if str(n.get("id") or n.get("label") or "") == target_nid:
                target_node = n
                break
        if target_node is not None:
            nid = str(target_node.get("id") or target_node.get("label") or "")
            nlabel = str(target_node.get("label") or nid)
            return {
                "label": str(label or "").strip(),
                "graph_node_id": nid,
                "graph_node_label": nlabel,
                "match_status": "explicit",
                "graph_match_candidates": [_graph_candidate(target_node, "explicit")],
                "candidate_count": 1,
                "needs_confirmation": False,
                "is_explicit": True,
                "stale_mapping": False,
                "stale_graph_node_id": None,
                "stale_graph_node_label": None,
            }
        # 显式目标节点已不在当前图谱（图谱重建/删除节点）→ 绝不绑定幽灵节点，给出 stale_mapping 告警与自动候选
        auto = match_knowledge_point_to_graph(
            label, nodes or [], kp_id=kp_id, aliases=aliases, allow_explicit=False,
        )
        return {
            "label": str(label or "").strip(),
            "graph_node_id": None,
            "graph_node_label": None,
            "match_status": "stale_mapping",
            "graph_match_candidates": auto.get("graph_match_candidates") or [],
            "candidate_count": auto.get("candidate_count") or 0,
            "needs_confirmation": True,
            "is_explicit": True,
            "stale_mapping": True,
            "stale_graph_node_id": target_nid,
            "stale_graph_node_label": explicit_mapping.get("graph_node_label") or target_nid,
        }

    g = match_knowledge_point_to_graph(
        label, nodes or [], kp_id=kp_id, aliases=aliases,
    )
    g["is_explicit"] = g.get("match_status") == "explicit"
    g["stale_mapping"] = False
    g["stale_graph_node_id"] = None
    g["stale_graph_node_label"] = None
    return g


def build_mapping_context(
    subject_id: str,
    *,
    graph: Optional[Dict[str, Any]] = None,
    learning_map: Optional[Dict[str, Any]] = None,
    kp_rows: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """P1-5：按请求一次预取映射所需数据（KP 行 + 别名 + 显式映射表 + 图 + 学习路线）。

    只读：一次列表查询 + 一次别名查询 + 一次显式映射查询，不逐点 get_knowledge_point。
    将返回值作为 `context=` 传给 resolve_knowledge_point_mapping 即可保持返回键完全一致。
    """
    from services import learning_data
    subject_id = str(subject_id or "")
    if graph is None and subject_id:
        graph = load_subject_graph(subject_id)
    if learning_map is None and subject_id:
        try:
            from services import knowledge_map
            learning_map = knowledge_map.get_map(subject_id)
        except Exception as e:
            logger.debug(f"读取学习路线失败 subject={subject_id}: {e}")
            learning_map = None
    rows = list(kp_rows) if kp_rows is not None else (
        learning_data.list_knowledge_points(subject_id) if subject_id else [])
    kp_by_id: Dict[str, Dict[str, Any]] = {}
    kp_by_norm: Dict[str, Dict[str, Any]] = {}
    aliases_by_id: Dict[str, List[str]] = {}
    explicit_mappings: Dict[str, Dict[str, Any]] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        rid = row.get("id")
        nm = str(row.get("name") or "")
        if rid:
            kp_by_id[rid] = row
        nn = learning_data.normalize_kp_name(nm)
        if nn:
            kp_by_norm[nn] = row
        if rid and row.get("aliases"):
            aliases_by_id.setdefault(rid, []).extend(
                str(a) for a in (row.get("aliases") or []) if str(a).strip())
    if subject_id:
        conn = learning_data._get_db()
        try:
            for arow in conn.execute(
                "SELECT knowledge_point_id, alias FROM knowledge_point_aliases "
                "WHERE subject_id=?", (subject_id,)).fetchall():
                kid = arow["knowledge_point_id"]
                a = arow["alias"]
                if kid and a and a not in aliases_by_id.setdefault(kid, []):
                    aliases_by_id[kid].append(a)
            explicit_mappings = _load_explicit_kp_mappings(subject_id, conn=conn)
        except Exception as e:
            logger.debug(f"预取知识点别名/显式映射失败 subject={subject_id}: {e}")
        finally:
            conn.close()
    return {
        "subject_id": subject_id,
        "graph": graph,
        "learning_map": learning_map,
        "kp_rows": rows,
        "kp_by_id": kp_by_id,
        "kp_by_norm": kp_by_norm,
        "aliases_by_id": aliases_by_id,
        "explicit_mappings": explicit_mappings,
    }


def _resolve_mapping_using_context(
    subject_id: Optional[str],
    kp_id: Optional[str],
    *,
    label: Optional[str],
    graph: Optional[Dict[str, Any]],
    learning_map: Optional[Dict[str, Any]],
    aliases: Optional[List[str]],
    context: Dict[str, Any],
) -> Dict[str, Any]:
    """context 路径的映射解析：语义与逐点 resolve 完全一致，但不读库。"""
    from services import learning_data
    subject_id = subject_id or str(context.get("subject_id") or "")
    if graph is None:
        graph = context.get("graph")
    if learning_map is None:
        learning_map = context.get("learning_map")
    kp_row: Optional[Dict[str, Any]] = None
    if kp_id:
        kp_row = (context.get("kp_by_id") or {}).get(kp_id)
    if not label:
        label = (kp_row or {}).get("name") or ""
    label = str(label or "").strip()
    if aliases is None:
        aliases = list((context.get("aliases_by_id") or {}).get(kp_id or "") or [])
    if not kp_row and subject_id and label:
        target_norm = learning_data.normalize_kp_name(label)
        row = (context.get("kp_by_norm") or {}).get(target_norm)
        if row:
            kp_row = row
            kp_id = kp_id or row.get("id")
            if not aliases:
                aliases = list((context.get("aliases_by_id") or {}).get(kp_id or "") or [])
    if aliases is None:
        aliases = []
    explicit_mapping = (
        (context.get("explicit_mappings") or {}).get(kp_id)
        if kp_id else None
    )
    g = _resolve_graph_match(
        label, (graph or {}).get("nodes") or [],
        kp_id=kp_id, aliases=aliases, explicit_mapping=explicit_mapping,
    )
    m = _match_knowledge_point_to_map(
        label, (learning_map or {}).get("nodes") or [], aliases=aliases,
    )
    return {
        "knowledge_point_id": kp_id,
        "knowledge_point": label,
        "graph_node_id": g["graph_node_id"],
        "graph_node_label": g["graph_node_label"],
        "match_status": g["match_status"],
        "graph_match_candidates": g["graph_match_candidates"],
        "map_node_id": m["map_node_id"],
        "map_node_label": m["map_node_label"],
        "map_match_status": m["map_match_status"],
        "map_match_candidates": m["map_match_candidates"],
        "needs_confirmation": bool(g.get("needs_confirmation", False)),
        "map_needs_confirmation": bool(m.get("map_needs_confirmation", False)),
        "is_explicit": bool(g.get("is_explicit", False)),
        "stale_mapping": bool(g.get("stale_mapping", False)),
        "stale_graph_node_id": g.get("stale_graph_node_id"),
        "stale_graph_node_label": g.get("stale_graph_node_label"),
    }


def resolve_knowledge_point_mapping(
    subject_id: str,
    kp_id: Optional[str],
    *,
    label: Optional[str] = None,
    graph: Optional[Dict[str, Any]] = None,
    learning_map: Optional[Dict[str, Any]] = None,
    aliases: Optional[List[str]] = None,
    context: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """统一解析一个知识点的图谱/学习路线映射与候选（只读，不新建知识点）。

    返回档案点可直接展开的字段：graph_node_id, graph_node_label, match_status,
    graph_match_candidates, map_node_id, map_node_label, map_match_status,
    map_match_candidates, needs_confirmation / map_needs_confirmation,
    is_explicit / stale_mapping / stale_graph_node_id / stale_graph_node_label，
    另附 knowledge_point_id / knowledge_point 便于下游使用。
    P1-2a：contained 仅弱候选——match_status 仍可为 contained，但两类 ID 均为 None，
    候选保留在 *_match_candidates 中，needs_confirmation=True。
    P1-5：批量调用可传 context=build_mapping_context(...)，复用已预取的 KP/别名/显式映射/图数据；
    逐点调用（context=None）的返回结构、键与值完全一致。
    """
    if context is not None:
        return _resolve_mapping_using_context(
            subject_id, kp_id, label=label, graph=graph,
            learning_map=learning_map, aliases=aliases, context=context,
        )
    kp_row: Optional[Dict[str, Any]] = None
    if kp_id:
        try:
            from services import learning_data
            kp_row = learning_data.get_knowledge_point(kp_id)
        except Exception as e:
            logger.debug(f"读取知识点别名失败 kp={kp_id}: {e}")
    if not label:
        label = (kp_row or {}).get("name") or ""
    label = str(label or "").strip()
    if aliases is None:
        aliases = list((kp_row or {}).get("aliases") or [])
    if not kp_row and subject_id and label:
        try:
            from services import learning_data
            target_norm = learning_data.normalize_kp_name(label)
            for row in learning_data.list_knowledge_points(subject_id) or []:
                if learning_data.normalize_kp_name(row.get("name") or "") == target_norm:
                    kp_row = row
                    kp_id = kp_id or row.get("id")
                    if not aliases:
                        kp_row = learning_data.get_knowledge_point(kp_id) or kp_row
                        aliases = list(kp_row.get("aliases") or [])
                    break
        except Exception as e:
            logger.debug(f"按名称回查知识点映射失败 label={label}: {e}")
    if graph is None and subject_id:
        graph = load_subject_graph(subject_id)
    if learning_map is None and subject_id:
        try:
            from services import knowledge_map
            learning_map = knowledge_map.get_map(subject_id)
        except Exception as e:
            logger.debug(f"读取学习路线失败 subject={subject_id}: {e}")
            learning_map = None
    explicit_mapping = (
        _get_explicit_kp_mapping(subject_id, kp_id)
        if subject_id and kp_id else None
    )
    g = _resolve_graph_match(
        label, (graph or {}).get("nodes") or [],
        kp_id=kp_id, aliases=aliases, explicit_mapping=explicit_mapping,
    )
    m = _match_knowledge_point_to_map(
        label, (learning_map or {}).get("nodes") or [], aliases=aliases,
    )
    return {
        "knowledge_point_id": kp_id,
        "knowledge_point": label,
        "graph_node_id": g["graph_node_id"],
        "graph_node_label": g["graph_node_label"],
        "match_status": g["match_status"],
        "graph_match_candidates": g["graph_match_candidates"],
        "map_node_id": m["map_node_id"],
        "map_node_label": m["map_node_label"],
        "map_match_status": m["map_match_status"],
        "map_match_candidates": m["map_match_candidates"],
        "needs_confirmation": bool(g.get("needs_confirmation", False)),
        "map_needs_confirmation": bool(m.get("map_needs_confirmation", False)),
        "is_explicit": bool(g.get("is_explicit", False)),
        "stale_mapping": bool(g.get("stale_mapping", False)),
        "stale_graph_node_id": g.get("stale_graph_node_id"),
        "stale_graph_node_label": g.get("stale_graph_node_label"),
    }


def _build_prereq_adjacency(
    graph: Optional[Dict[str, Any]],
    learning_map: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, List[Tuple[str, str]]], Dict[str, List[Tuple[str, str]]], Dict[str, str]]:
    """
    构建概念前置依赖图（融合知识图谱边 + 学习路线 prerequisites DAG）。

    Returns:
        upstream: concept_label -> [(prereq_label, relation)]   # 学 concept 前需要掌握谁
        downstream: concept_label -> [(dependent_label, relation)]  # 掌握 concept 后支撑谁
        norm_to_canonical: normalized -> canonical display label
    """
    upstream: Dict[str, List[Tuple[str, str]]] = {}
    downstream: Dict[str, List[Tuple[str, str]]] = {}
    norm_to_canonical: Dict[str, str] = {}
    seen_pairs: Set[Tuple[str, str, str]] = set()

    def _register(name: str) -> str:
        clean = str(name or "").strip()
        norm = normalize_concept(clean)
        if not norm:
            return clean
        if norm not in norm_to_canonical:
            norm_to_canonical[norm] = clean
        return norm_to_canonical[norm]

    def _add_dep(dependent: str, foundation: str, relation: str) -> None:
        dep = _register(dependent)
        base = _register(foundation)
        if not dep or not base or dep == base:
            return
        key = (dep, base, relation)
        if key in seen_pairs:
            return
        seen_pairs.add(key)
        upstream.setdefault(dep, []).append((base, relation))
        downstream.setdefault(base, []).append((dep, relation))

    if graph:
        node_labels = {
            str(n.get("id") or ""): str(n.get("label") or n.get("id") or "")
            for n in (graph.get("nodes") or [])
        }
        for nlabel in node_labels.values():
            _register(nlabel)
        for edge in (graph.get("edges") or []):
            src = node_labels.get(str(edge.get("source") or ""), str(edge.get("source") or ""))
            tgt = node_labels.get(str(edge.get("target") or ""), str(edge.get("target") or ""))
            rel = str(edge.get("relation") or "").strip()
            if rel in _DEPEND_TO_BASE:
                _add_dep(src, tgt, rel)
            elif rel in _BASE_TO_DERIVED:
                _add_dep(tgt, src, rel)

    if learning_map:
        by_id = {
            str(n.get("node_id") or ""): str(n.get("label") or "")
            for n in (learning_map.get("nodes") or [])
        }
        for node in (learning_map.get("nodes") or []):
            label = str(node.get("label") or "")
            _register(label)
            for pid in (node.get("prerequisites") or []):
                plabel = by_id.get(str(pid), "")
                if plabel:
                    _add_dep(label, plabel, "map_prereq")

    return upstream, downstream, norm_to_canonical


def _lookup_metric(
    concept: str,
    metrics_by_label: Dict[str, Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """严格查找某概念的学情指标：仅归一化全名精确匹配（含去括号说明/空白）。

    P1-2a：不再做子串包含兜底——旧逻辑会把「定积分」的弱证据挪给先修概念
    「不定积分」，等于用 contained 关系证明先修缺口，必须关闭。
    """
    if concept in metrics_by_label:
        return metrics_by_label[concept]
    target_norm = normalize_concept(concept)
    if not target_norm:
        return None
    for label, metric in metrics_by_label.items():
        if normalize_concept(label) == target_norm:
            return metric
    return None


def prerequisite_labels_for(
    target_label: str,
    graph: Optional[Dict[str, Any]] = None,
    learning_map: Optional[Dict[str, Any]] = None,
    *,
    max_hops: int = 2,
) -> List[str]:
    """返回 target 的可靠先修概念名（1..max_hops 跳，与 diagnose_prerequisites 同口径）。

    P1-5 单点证据只用「目标 + 必要先修子集」重算指标，不再为全部未评估点批量算
    latest；本函数为子集范围提供与诊断一致的先修概念（严格关系/全名相等）。
    """
    upstream, _, norm_to_canon = _build_prereq_adjacency(graph, learning_map)
    canonical = norm_to_canon.get(normalize_concept(target_label))
    if not canonical:
        return []
    out: List[str] = []
    visited: Set[str] = {canonical}
    queue: deque = deque()
    for prereq, rel in upstream.get(canonical, []):
        if rel in _RELIABLE_PREREQ_RELATIONS and prereq not in visited:
            visited.add(prereq)
            queue.append((prereq, 1))
    while queue:
        concept, depth = queue.popleft()
        out.append(concept)
        if depth < max_hops:
            for nxt, rel in upstream.get(concept, []):
                if rel in _RELIABLE_PREREQ_RELATIONS and nxt not in visited:
                    visited.add(nxt)
                    queue.append((nxt, depth + 1))
    return out


def diagnose_prerequisites(
    target_label: str,
    metrics_by_label: Dict[str, Dict[str, Any]],
    *,
    subject_id: Optional[str] = None,
    graph: Optional[Dict[str, Any]] = None,
    learning_map: Optional[Dict[str, Any]] = None,
    max_hops: int = 2,
    mode: str = "student",
    mapping_context: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    对单个薄弱/待诊断概念沿前置依赖做 1–2 跳溯因。

    metrics_by_label 约定：
    - student 模式：{"mastery_level": float|None, "evidence_count": int, "wrong_count": int, "bkt_p_known": float|None}
    - class 模式：{"wrong_rate": float|None, "attempt_count": int, "wrong_count": int, "enough_data": bool, "kp_id": str|None}
    """
    if mapping_context is not None:
        if graph is None:
            graph = mapping_context.get("graph")
        if learning_map is None:
            learning_map = mapping_context.get("learning_map")
    if graph is None and subject_id:
        graph = load_subject_graph(subject_id)
    if learning_map is None and subject_id:
        try:
            from services import knowledge_map
            learning_map = knowledge_map.get_map(subject_id)
        except Exception:
            learning_map = None

    upstream, downstream, norm_to_canonical = _build_prereq_adjacency(graph, learning_map)
    # 诊断遍历使用「可靠先修」子集；_build_prereq_adjacency 的全局拓扑语义保持不变
    # （unlocks_count / downstream 仍基于完整关系，包含边继续贡献解锁数）。
    reliable_upstream: Dict[str, List[Tuple[str, str]]] = {
        dep: [(base, rel) for base, rel in bases if rel in _RELIABLE_PREREQ_RELATIONS]
        for dep, bases in upstream.items()
    }
    reliable_upstream = {k: v for k, v in reliable_upstream.items() if v}
    canonical = norm_to_canonical.get(normalize_concept(target_label))
    # P1-2a：只接受图谱/路线节点名的归一化全名相等（exact/normalized）。
    # 不再用宽松 match_concept_to_node 子串兜底——那等于让 contained 弱候选
    # （如「定积分」↔「不定积分」）自动触发先修诊断，属于被禁止的自动先修动作。

    if not canonical or canonical not in reliable_upstream:
        return {
            "target": target_label,
            "matched_concept": canonical,
            "has_graph_links": False,
            "root_cause_type": "no_graph_link",
            "weak_prerequisites": [],
            "unassessed_prerequisites": [],
            "solid_prerequisites": [],
            "downstream_concepts": (
                [d for d, _ in downstream.get(canonical, [])[:4]] if canonical else []
            ),
            "summary": None,
        }

    # BFS 反向遍历 1..max_hops 跳
    queue: deque[Tuple[str, int, List[str], str]] = deque()
    visited: Set[str] = {canonical}
    for prereq, rel in reliable_upstream.get(canonical, []):
        if prereq not in visited:
            visited.add(prereq)
            queue.append((prereq, 1, [prereq, canonical], rel))

    weak_prereqs: List[Dict[str, Any]] = []
    unassessed_prereqs: List[Dict[str, Any]] = []
    solid_prereqs: List[Dict[str, Any]] = []

    kp_lookup: Dict[str, Dict[str, Any]] = {}
    if mapping_context is not None:
        from services import learning_data as _ld
        for row in mapping_context.get("kp_rows") or []:
            nm = str(row.get("name") or "").strip()
            if not nm:
                continue
            kp_lookup[normalize_concept(nm)] = row
            kp_lookup[_ld.normalize_kp_name(nm)] = row
    elif subject_id:
        try:
            from services import learning_data as _ld
            for row in _ld.list_knowledge_points(subject_id) or []:
                nm = str(row.get("name") or "").strip()
                if not nm:
                    continue
                kp_lookup[normalize_concept(nm)] = row
                kp_lookup[_ld.normalize_kp_name(nm)] = row
        except Exception as e:
            logger.debug(f"诊断读取知识点失败 subject={subject_id}: {e}")

    while queue:
        concept, depth, path, rel = queue.popleft()
        metric = _lookup_metric(concept, metrics_by_label) or {}
        rel_label = _RELATION_ROLE_LABELS.get(rel, rel)

        # 先修条目也带三类 ID，供前端跳转到先修自己的知识点/图谱节点/学习路线节点。
        kp_id = metric.get("kp_id") or metric.get("knowledge_point_id")
        if not kp_id:
            row = kp_lookup.get(normalize_concept(concept))
            kp_id = row.get("id") if row else None
        identity = {
            "kp_id": kp_id,
            "knowledge_point_id": kp_id,
            "graph_node_id": metric.get("graph_node_id"),
            "map_node_id": metric.get("map_node_id"),
            "match_status": metric.get("match_status"),
        }
        if identity["graph_node_id"] is None or identity["map_node_id"] is None:
            mapping = metric.get("mapping")
            if not isinstance(mapping, dict):
                try:
                    mapping = resolve_knowledge_point_mapping(
                        subject_id or "", kp_id, label=concept,
                        graph=graph, learning_map=learning_map,
                        context=mapping_context,
                    )
                except Exception as e:
                    logger.debug(f"先修条目映射补全跳过 concept={concept}: {e}")
                    mapping = None
            if isinstance(mapping, dict):
                identity["kp_id"] = kp_id or mapping.get("knowledge_point_id")
                identity["knowledge_point_id"] = identity["kp_id"]
                identity["graph_node_id"] = (identity["graph_node_id"]
                                              if identity["graph_node_id"] is not None
                                              else mapping.get("graph_node_id"))
                identity["map_node_id"] = (identity["map_node_id"]
                                            if identity["map_node_id"] is not None
                                            else mapping.get("map_node_id"))
                identity["match_status"] = (identity["match_status"]
                                            or mapping.get("match_status"))

        if mode == "class":
            wrong_rate = metric.get("wrong_rate")
            attempts = int(metric.get("attempt_count") or 0)
            enough = bool(metric.get("enough_data"))
            entry = {
                "concept": concept,
                "depth": depth,
                "relation": rel,
                "relation_label": rel_label,
                "path": path,
                "wrong_rate": wrong_rate,
                "attempt_count": attempts,
                "wrong_count": int(metric.get("wrong_count") or 0),
                "enough_data": enough,
            }
            entry.update(identity)
            if metric and attempts > 0 and wrong_rate is not None:
                if wrong_rate >= 0.4:
                    weak_prereqs.append(entry)
                else:
                    solid_prereqs.append(entry)
            else:
                unassessed_prereqs.append(entry)
        else:
            mastery = metric.get("mastery_level")
            evidence = int(metric.get("evidence_count") or 0)
            wrong = int(metric.get("wrong_count") or 0)
            entry = {
                "concept": concept,
                "depth": depth,
                "relation": rel,
                "relation_label": rel_label,
                "path": path,
                "mastery_level": mastery,
                "evidence_count": evidence,
                "wrong_count": wrong,
                "bkt_p_known": metric.get("bkt_p_known"),
            }
            entry.update(identity)
            if metric and mastery is not None and evidence > 0:
                if mastery < 0.6 or wrong > 0 and mastery < 0.7:
                    weak_prereqs.append(entry)
                else:
                    solid_prereqs.append(entry)
            else:
                unassessed_prereqs.append(entry)

        if depth < max_hops:
            for nxt, nxt_rel in reliable_upstream.get(concept, []):
                if nxt not in visited:
                    visited.add(nxt)
                    queue.append((nxt, depth + 1, [nxt] + path, nxt_rel))

    # 排序：先近后远，先更薄弱
    if mode == "class":
        weak_prereqs.sort(key=lambda x: (x["depth"], -(x["wrong_rate"] or 0)))
    else:
        weak_prereqs.sort(key=lambda x: (x["depth"], x["mastery_level"] if x["mastery_level"] is not None else 1.0))

    if weak_prereqs:
        root_type = "prerequisite_gap"
        top_names = "、".join(
            f"「{p['concept']}」"
            + (
                f"（错误率 {round((p['wrong_rate'] or 0) * 100)}%）"
                if mode == "class" and p.get("wrong_rate") is not None
                else (
                    f"（掌握度 {round((p['mastery_level'] or 0) * 100)}%）"
                    if mode == "student" and p.get("mastery_level") is not None
                    else ""
                )
            )
            for p in weak_prereqs[:2]
        )
        summary = f"前置知识存在薄弱环节：{top_names}，建议先巩固前置概念再攻克「{target_label}」。"
    elif solid_prereqs:
        root_type = "application_or_error"
        solid_names = "、".join(f"「{p['concept']}」" for p in solid_prereqs[:2])
        summary = f"前置概念（{solid_names}）已有较好基础，卡点更可能出在「{target_label}」本身的应用、公式或审题环节。"
    else:
        root_type = "unverified_prerequisite"
        un_names = "、".join(f"「{p['concept']}」" for p in unassessed_prereqs[:2])
        summary = f"前置概念（{un_names}）尚无作答证据，建议先做 1–2 题排查前置基础是否稳固。"

    return {
        "target": target_label,
        "matched_concept": canonical,
        "has_graph_links": True,
        "root_cause_type": root_type,
        "weak_prerequisites": weak_prereqs[:5],
        "unassessed_prerequisites": unassessed_prereqs[:5],
        "solid_prerequisites": solid_prereqs[:5],
        "downstream_concepts": [d for d, _ in downstream.get(canonical, [])[:4]],
        "summary": summary,
    }


def _effective_mastery(point: Dict[str, Any]) -> Tuple[Optional[float], int, int]:
    """兼容旧调用：统一从 mastery_service 的有效口径取 (level, evidence_count, wrong_count)。"""
    from services import mastery_service
    metrics = mastery_service.effective_learning_metrics(point)
    return (
        metrics["mastery_level"],
        int(metrics["evidence_count"] or 0),
        int(metrics["wrong_count"] or 0),
    )


def build_student_graph_overlay(user_id: str, subject_id: str) -> Dict[str, Any]:
    """
    学生视角：在学科知识图谱上叠加真实个人掌握状态、BKT、FSRS 保持率与前置溯因。

    阶段一（档案 × 图谱联动）：
    - 纳入全部学科知识点（没有 mastery 行的也作为未评估子项，只读不写库）；
    - 严格映射后才挂接节点，不再用宽松子串对齐做「真实贡献」归属；
    - 每个节点 learning_state 带统一 display_status / status_reason 与
      knowledge_point_links（含未评估子项），计数用有效 latest 口径，
      wrong_count=独立答错次数，mistake_count=错题本题目数（按题目去重）。
    """
    graph = load_subject_graph(subject_id)
    if not graph:
        return {
            "exists": False,
            "subject_id": subject_id,
            "graph": None,
            "summary": {
                "total_nodes": 0, "covered_nodes": 0, "weak_count": 0,
                "developing_count": 0, "mastered_count": 0,
                "forgetting_count": 0, "unassessed_count": 0,
            },
            "root_causes": [],
        }

    from services import (
        fsrs_scheduler,
        knowledge_map,
        knowledge_tracing,
        learning_data,
        learning_evidence,
        mastery_service,
        quiz_service,
    )

    points = mastery_service.list_mastery(user_id, subject_id) or []
    bkt_data = knowledge_tracing.estimate_user(subject_id, user_id) or {}
    bkt_by_norm = {
        normalize_concept(p["knowledge_point"]): p
        for p in (bkt_data.get("points") or [])
        if p.get("knowledge_point")
    }
    fsrs_cards = fsrs_scheduler.list_cards(user_id, subject_id) or []
    fsrs_by_kp_id = {c["knowledge_point_id"]: c for c in fsrs_cards if c.get("knowledge_point_id")}
    wrongs = quiz_service.list_wrong_questions(user_id, subject_id) or []
    kp_rows = learning_data.list_knowledge_points(subject_id) or []

    lmap = knowledge_map.get_map(subject_id)
    map_nodes = (lmap or {}).get("nodes") or []
    today = date.today()
    today_str = today.isoformat()
    # P1-5：一次预取 KP/别名/图/学习路线，本请求所有点的严格映射都复用该 context。
    mapping_ctx = build_mapping_context(
        subject_id, graph=graph, learning_map=lmap, kp_rows=kp_rows)

    # 5.1) 全学科知识点（mastery 行 + 无 mastery 行的学科 KP）
    kp_by_norm: Dict[str, Dict[str, Any]] = {}
    for row in kp_rows:
        nn = learning_data.normalize_kp_name(row.get("name") or "")
        if nn:
            kp_by_norm[nn] = row
    specs: List[Dict[str, Any]] = []
    seen_ids: Set[str] = set()
    seen_names: Set[str] = set()
    for p in points:
        kp_name = str(p.get("knowledge_point") or "").strip()
        if not kp_name or kp_name == "待确认":
            continue
        kp_id = p.get("knowledge_point_id") or None
        if not kp_id:
            row = kp_by_norm.get(learning_data.normalize_kp_name(kp_name))
            kp_id = row.get("id") if row else None
        name_key = learning_data.normalize_kp_name(kp_name)
        if (kp_id and kp_id in seen_ids) or name_key in seen_names:
            continue
        specs.append({"kp_id": kp_id, "kp_name": kp_name, "point": p})
        if kp_id:
            seen_ids.add(kp_id)
        seen_names.add(name_key)
    for row in kp_rows:
        kp_id = row.get("id")
        kp_name = str(row.get("name") or "").strip()
        if not kp_name or kp_name == "待确认":
            continue
        name_key = learning_data.normalize_kp_name(kp_name)
        if (kp_id and kp_id in seen_ids) or name_key in seen_names:
            continue
        # 无 mastery 行但有作答的历史点：稍后按请求一次批量补算 latest（不再逐点查库）
        specs.append({"kp_id": kp_id, "kp_name": kp_name, "point": None})
        if kp_id:
            seen_ids.add(kp_id)
        seen_names.add(name_key)

    # 5.1b) 批量补算「无 mastery 行但已有作答」的未评估点（只读，不写库）
    missing_specs = [s for s in specs if s.get("point") is None and s.get("kp_id")]
    if missing_specs:
        try:
            views = mastery_service.compute_latest_evidence_mastery_batch(
                user_id, subject_id,
                [{"kp_id": s["kp_id"], "kp_name": s["kp_name"]} for s in missing_specs],
            )
            for s, lv in zip(missing_specs, views):
                if (
                    lv.get("latest_mastery_level") is not None
                    or int(lv.get("latest_excluded_count") or 0) > 0
                    or int(lv.get("source_attempt_count") or 0) > 0
                ):
                    s["point"] = {"knowledge_point": s["kp_name"],
                                  "knowledge_point_id": s["kp_id"], "latest_view": lv}
        except Exception as e:
            logger.debug(f"批量补算最新证据视图失败，未评估点保持未评估: {e}")

    # 5.2) 逐知识点有效指标 + 统一判定 + 严格映射
    recs: List[Dict[str, Any]] = []
    metrics_by_label: Dict[str, Dict[str, Any]] = {}
    for spec in specs:
        kp_name = spec["kp_name"]
        kp_id = spec["kp_id"]
        point = spec["point"] or {}
        eff = mastery_service.effective_learning_metrics(point)
        mapping = resolve_knowledge_point_mapping(
            subject_id, kp_id, label=kp_name, graph=graph, learning_map=lmap,
            context=mapping_ctx,
        )
        kp_id = kp_id or mapping.get("knowledge_point_id")
        bkt = bkt_by_norm.get(normalize_concept(kp_name))
        card = fsrs_by_kp_id.get(kp_id or "") if kp_id else None
        ret = card.get("retrievability") if card else None
        due = card.get("due") if card else None
        lvl = eff["mastery_level"]
        ev = eff["evidence_count"]
        is_forgetting = bool(
            ev > 0 and lvl is not None
            and mastery_service.is_review_due(ret, due, lvl, today=today)
        )
        child_cls = mastery_service.classify_learning_state(
            eff, is_forgetting=is_forgetting,
        )
        rec = {
            "knowledge_point": kp_name,
            "knowledge_point_id": kp_id,
            "kp_id": kp_id,
            "mastery_level": lvl,
            "evidence_count": ev,
            "correct_count": eff["correct_count"],
            "wrong_count": eff["wrong_count"],
            "review_count": int(eff["review_correct_count"] or 0) + int(eff["review_wrong_count"] or 0),
            "review_correct_count": eff["review_correct_count"],
            "review_wrong_count": eff["review_wrong_count"],
            "excluded_count": int(eff.get("excluded_count") or 0),
            "mistake_count": learning_evidence.count_mistake_questions(wrongs, kp_id, kp_name),
            "consolidated": eff["consolidated"],
            "spaced_review": eff["spaced_review"],
            "first_correct_at": eff["first_correct_at"],
            "last_correct_at": eff["last_correct_at"],
            "last_evidence_at": eff["last_evidence_at"],
            "display_status": child_cls["display_status"],
            "display_status_label": child_cls["display_status_label"],
            "status_reason": child_cls["status_reason"],
            "is_unassessed": child_cls["display_status"] == "unassessed",
            "match_status": mapping.get("match_status"),
            "mapping": mapping,
            "bkt_p_known": bkt.get("p_known") if bkt else None,
            "bkt_confidence": bkt.get("confidence") if bkt else None,
            "retrievability": ret,
            "due_date": due,
            "lapses": card.get("lapses") if card else 0,
        }
        recs.append(rec)
        metrics_by_label[kp_name] = rec

    # 5.3) 严格映射：只有唯一/明确匹配的 kp 才贡献给节点（不静默取第一个）
    recs_by_node: Dict[str, List[Dict[str, Any]]] = {}
    for rec in recs:
        gid = rec["mapping"].get("graph_node_id")
        if gid:
            recs_by_node.setdefault(str(gid), []).append(rec)

    def _link_of(r: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "knowledge_point_id": r.get("knowledge_point_id") or "",
            "knowledge_point": r["knowledge_point"],
            "mastery_level": (round(r["mastery_level"], 4)
                              if r["mastery_level"] is not None else None),
            "evidence_count": r["evidence_count"],
            "correct_count": r["correct_count"],
            "wrong_count": r["wrong_count"],
            "review_count": r["review_count"],
            "review_correct_count": r["review_correct_count"],
            "review_wrong_count": r["review_wrong_count"],
            "excluded_count": r["excluded_count"],
            "mistake_count": r["mistake_count"],
            "display_status": r["display_status"],
            "display_status_label": r["display_status_label"],
            "status_reason": r["status_reason"],
            "match_status": r.get("match_status"),
            "is_unassessed": r["is_unassessed"],
        }

    nodes = [dict(n) for n in (graph.get("nodes") or [])]
    _, downstream_adj, norm_to_canon = _build_prereq_adjacency(graph, lmap)

    counts = {
        "total_nodes": len(nodes),
        "covered_nodes": 0,
        "weak_count": 0,
        "developing_count": 0,
        "mastered_count": 0,
        "forgetting_count": 0,
        "unassessed_count": 0,
    }
    root_causes: List[Dict[str, Any]] = []

    for node in nodes:
        nid = str(node.get("id") or "")
        nlabel = str(node.get("label") or nid)
        node_recs = recs_by_node.get(nid, [])
        matched_kps = [r["knowledge_point"] for r in node_recs]
        links = [_link_of(r) for r in node_recs]
        assessed = [r for r in node_recs if not r["is_unassessed"]]

        # 同时关联学习路线节点，点击图谱节点可以直接定位到伴学路线（严格映射：同名多个不自动绑）
        nnorm = normalize_concept(nlabel)
        canon_self = norm_to_canon.get(nnorm, nlabel)
        down_list = [d for d, _ in downstream_adj.get(canon_self, [])]
        node_map = _match_knowledge_point_to_map(nlabel, map_nodes)
        map_node_id = node_map.get("map_node_id")

        if not assessed:
            counts["unassessed_count"] += 1
            unassessed_n = len(node_recs)
            bkt_vals = [r["bkt_p_known"] for r in node_recs if r.get("bkt_p_known") is not None]
            node["learning_state"] = {
                "status": "unassessed",
                "status_label": "未评估",
                "display_status": "unassessed",
                "display_status_label": "未评估",
                "status_reason": "暂无独立作答证据，尚未评估。",
                "long_term_confirmed": False,
                "mastery_level": None,
                "bkt_p_known": (round(min(bkt_vals), 4) if bkt_vals
                                else (bkt_by_norm.get(nnorm) or {}).get("p_known")),
                "bkt_confidence": (bkt_by_norm.get(nnorm) or {}).get("confidence"),
                "evidence_count": 0,
                "correct_count": 0,
                "wrong_count": 0,
                "review_count": 0,
                "review_correct_count": 0,
                "review_wrong_count": 0,
                "excluded_count": sum(int(r.get("excluded_count") or 0) for r in node_recs),
                "mistake_count": sum(r["mistake_count"] for r in node_recs),
                "retrievability": None,
                "due_date": None,
                "consolidated": False,
                "spaced_review": False,
                "unassessed_children_count": unassessed_n,
                "has_unassessed_children": unassessed_n > 0,
                "evidence_scope": "all_history",
                "matched_kps": matched_kps,
                "knowledge_point_links": links,
                "map_node_id": map_node_id,
                "unlocks_count": len(down_list),
                "downstream_concepts": down_list[:4],
                "prerequisite_diagnosis": None,
            }
            continue

        counts["covered_nodes"] += 1
        # 多知识点映射到同一概念节点：(a) mastery_level=min(已评估子项)；
        # (b) 任一已评估子项薄弱→weak；否则遗忘→forgetting；
        # (c) 只有全部子项有证据、均长期巩固且无未评估子项时才 mastered；
        # (d) 有未评估子项→developing，并在 status_reason 说明（不判已巩固）。
        mastery_level = min(r["mastery_level"] for r in assessed if r["mastery_level"] is not None)
        total_ev = sum(r["evidence_count"] for r in assessed)
        total_correct = sum(r.get("correct_count") or 0 for r in assessed)
        total_wrong = sum(r["wrong_count"] for r in assessed)
        total_review_correct = sum(r["review_correct_count"] for r in assessed)
        total_review_wrong = sum(r["review_wrong_count"] for r in assessed)
        total_excluded = sum(int(r.get("excluded_count") or 0) for r in node_recs)
        total_mistake = sum(r["mistake_count"] for r in node_recs)
        consolidated = all(r["consolidated"] for r in assessed)
        spaced_review = all(r.get("spaced_review") for r in assessed)
        bkt_vals = [r["bkt_p_known"] for r in assessed if r["bkt_p_known"] is not None]
        bkt_val = min(bkt_vals) if bkt_vals else (bkt_by_norm.get(nnorm) or {}).get("p_known")
        ret_vals = [r["retrievability"] for r in assessed if r["retrievability"] is not None]
        ret_val = min(ret_vals) if ret_vals else None
        due_vals = [r["due_date"] for r in assessed if r.get("due_date")]
        due_val = min(due_vals) if due_vals else None

        unassessed_children = len(node_recs) - len(assessed)
        # 逐子项判断是否到期（保守：任一已评估子项到期即触发 forgetting）
        child_forgetting = any(
            (r["mastery_level"] is not None and r["evidence_count"] > 0
             and mastery_service.is_review_due(
                 r.get("retrievability"), r.get("due_date"), r.get("mastery_level"), today=today))
            for r in assessed
        )
        agg_metrics = {
            "mastery_level": mastery_level,
            "evidence_count": total_ev,
            "correct_count": total_correct,
            "wrong_count": total_wrong,
            "review_correct_count": total_review_correct,
            "review_wrong_count": total_review_wrong,
            "consolidated": consolidated,
            "spaced_review": spaced_review,
        }
        cls = mastery_service.classify_learning_state(
            agg_metrics,
            is_forgetting=child_forgetting or (
                mastery_service.is_review_due(ret_val, due_val, mastery_level, today=today)
            ),
            has_unassessed_children=unassessed_children > 0,
            unassessed_children_count=unassessed_children,
        )
        status = cls["display_status"]
        status_label = cls["display_status_label"]
        counts_key = {
            "weak": "weak_count", "forgetting": "forgetting_count",
            "mastered": "mastered_count", "developing": "developing_count",
        }.get(status)
        if counts_key:
            counts[counts_key] += 1

        prereq_diag = None
        if status in ("weak", "forgetting"):
            prereq_diag = diagnose_prerequisites(
                nlabel, metrics_by_label, subject_id=subject_id,
                graph=graph, learning_map=lmap, mode="student",
                mapping_context=mapping_ctx,
            )
            if prereq_diag.get("root_cause_type") == "prerequisite_gap":
                root_causes.append({
                    "concept": nlabel,
                    "knowledge_point_id": (node_recs[0].get("knowledge_point_id")
                                           if node_recs else None),
                    "mastery_level": round(mastery_level, 4),
                    "wrong_count": total_wrong,
                    "weak_prerequisites": prereq_diag["weak_prerequisites"],
                    "summary": prereq_diag["summary"],
                })

        node["learning_state"] = {
            "status": status,
            "status_label": status_label,
            "display_status": status,
            "display_status_label": status_label,
            "status_reason": cls["status_reason"],
            "long_term_confirmed": cls["long_term_confirmed"],
            "mastery_level": round(mastery_level, 4),
            "bkt_p_known": round(bkt_val, 4) if bkt_val is not None else None,
            "bkt_confidence": (bkt_by_norm.get(nnorm) or {}).get("confidence"),
            "evidence_count": total_ev,
            "correct_count": total_correct,
            "wrong_count": total_wrong,
            "review_count": total_review_correct + total_review_wrong,
            "review_correct_count": total_review_correct,
            "review_wrong_count": total_review_wrong,
            "excluded_count": total_excluded,
            "mistake_count": total_mistake,
            "retrievability": ret_val,
            "due_date": due_val,
            "overdue": bool(due_val and str(due_val)[:10] < today_str),
            "consolidated": consolidated,
            "spaced_review": spaced_review,
            "first_correct_at": min(
                (r["first_correct_at"] for r in assessed if r.get("first_correct_at")),
                default=None,
            ),
            "last_correct_at": max(
                (r["last_correct_at"] for r in assessed if r.get("last_correct_at")),
                default=None,
            ),
            "last_evidence_at": max(
                (r["last_evidence_at"] for r in assessed if r.get("last_evidence_at")),
                default=None,
            ),
            "unassessed_children_count": unassessed_children,
            "has_unassessed_children": unassessed_children > 0,
            "evidence_scope": "all_history",
            "matched_kps": matched_kps,
            "knowledge_point_links": links,
            "map_node_id": map_node_id,
            "unlocks_count": len(down_list),
            "downstream_concepts": down_list[:4],
            "prerequisite_diagnosis": prereq_diag,
        }

    root_causes.sort(key=lambda r: (r["mastery_level"], -r["wrong_count"]))
    recommended_chain = build_personalized_learning_chain(
        user_id, subject_id, graph=graph, learning_map=lmap, max_steps=4,
        mastery_points=points, mapping_context=mapping_ctx,
    )
    return {
        "exists": True,
        "subject_id": subject_id,
        "graph": {**graph, "nodes": nodes},
        "summary": counts,
        "root_causes": root_causes[:6],
        "recommended_chain": recommended_chain,
    }


def build_class_graph_overlay(
    teacher_id: str,
    class_id: str,
    days: int = 30,
) -> Dict[str, Any]:
    """
    教师视角：在课程知识图谱上叠加班级错误率热力与前置知识溯因。
    严格复用 class_analytics.class_overview 的权限检查与样本量门槛。
    """
    from services import class_analytics, knowledge_map

    overview = class_analytics.class_overview(teacher_id, class_id, days=days)
    subject_id = overview.get("subject_id") or ""
    graph = load_subject_graph(subject_id)
    if not graph:
        return {
            "exists": False,
            "class_id": class_id,
            "subject_id": subject_id,
            "enough_data": bool(overview.get("enough_data")),
            "graph": None,
            "summary": {
                "total_nodes": 0, "covered_nodes": 0, "high_error_count": 0,
                "medium_error_count": 0, "low_error_count": 0,
                "insufficient_count": 0, "unassessed_count": 0,
            },
            "root_causes": [],
        }

    lmap = knowledge_map.get_map(subject_id)
    kp_stats = overview.get("knowledge_points") or []
    kp_by_label: Dict[str, Dict[str, Any]] = {}
    for k in kp_stats:
        label = str(k.get("knowledge_point") or "").strip()
        if not label or label in ("未标注知识点", "待确认"):
            continue
        kp_by_label[label] = {
            "kp_id": k.get("knowledge_point_id"),
            "knowledge_point": label,
            "attempt_count": int(k.get("attempt_count") or 0),
            "wrong_count": int(k.get("wrong_count") or 0),
            "wrong_rate": k.get("wrong_rate"),
            "student_count": int(k.get("student_count") or 0),
            "enough_data": bool(k.get("enough_data")),
        }

    nodes = [dict(n) for n in (graph.get("nodes") or [])]
    # P1-2a：班级热力只接受严格映射（explicit/exact/normalized/alias）；
    # contained 仅候选——不能把「定积分」的班级错误率挂到「不定积分」节点上。
    node_to_kps: Dict[str, List[str]] = {}
    for label, rec in kp_by_label.items():
        try:
            mapping = resolve_knowledge_point_mapping(
                subject_id, rec.get("kp_id"), label=label,
                graph=graph, learning_map=lmap,
            )
        except Exception as e:
            logger.debug(f"班级图谱严格映射跳过 kp={label}: {e}")
            continue
        gid = str(mapping.get("graph_node_id") or "")
        if gid:
            bucket = node_to_kps.setdefault(gid, [])
            if label not in bucket:
                bucket.append(label)

    counts = {
        "total_nodes": len(nodes),
        "covered_nodes": 0,
        "high_error_count": 0,
        "medium_error_count": 0,
        "low_error_count": 0,
        "insufficient_count": 0,
        "unassessed_count": 0,
    }
    root_causes: List[Dict[str, Any]] = []

    for node in nodes:
        nid = str(node.get("id") or "")
        nlabel = str(node.get("label") or nid)
        matched_kps = node_to_kps.get(nid, [])
        recs = [kp_by_label[k] for k in matched_kps if k in kp_by_label]

        if not recs:
            counts["unassessed_count"] += 1
            node["class_state"] = {
                "status": "unassessed",
                "status_label": "暂无作答",
                "attempt_count": 0,
                "wrong_count": 0,
                "wrong_rate": None,
                "student_count": 0,
                "enough_data": False,
                "kp_id": None,
                "matched_kps": [],
                "prerequisite_diagnosis": None,
            }
            continue

        counts["covered_nodes"] += 1
        attempts = sum(r["attempt_count"] for r in recs)
        wrongs = sum(r["wrong_count"] for r in recs)
        students = max(r["student_count"] for r in recs)
        wrong_rate = round(wrongs / attempts, 3) if attempts else None
        enough = any(r["enough_data"] for r in recs) or attempts >= class_analytics.MIN_ATTEMPTS_FOR_CONCLUSION
        # 主下钻 KP：挑错得最多的那个
        primary = max(recs, key=lambda r: (r["wrong_count"], r["attempt_count"]))

        if not enough:
            status, status_label = "insufficient", "样本不足"
            counts["insufficient_count"] += 1
        elif wrong_rate is not None and wrong_rate >= 0.45:
            status, status_label = "high_error", "高频薄弱"
            counts["high_error_count"] += 1
        elif wrong_rate is not None and wrong_rate >= 0.25:
            status, status_label = "medium_error", "存在分化"
            counts["medium_error_count"] += 1
        else:
            status, status_label = "low_error", "整体较好"
            counts["low_error_count"] += 1

        prereq_diag = None
        if status in ("high_error", "medium_error"):
            prereq_diag = diagnose_prerequisites(
                nlabel, kp_by_label,
                graph=graph, learning_map=lmap, mode="class",
            )
            if prereq_diag.get("root_cause_type") == "prerequisite_gap":
                root_causes.append({
                    "concept": nlabel,
                    "kp_id": primary.get("kp_id"),
                    "wrong_rate": wrong_rate,
                    "wrong_count": wrongs,
                    "attempt_count": attempts,
                    "weak_prerequisites": prereq_diag["weak_prerequisites"],
                    "summary": prereq_diag["summary"],
                })

        node["class_state"] = {
            "status": status,
            "status_label": status_label,
            "attempt_count": attempts,
            "wrong_count": wrongs,
            "wrong_rate": wrong_rate,
            "student_count": students,
            "enough_data": enough,
            "kp_id": primary.get("kp_id"),
            "kp_name": primary.get("knowledge_point"),
            "matched_kps": matched_kps,
            "prerequisite_diagnosis": prereq_diag,
        }

    root_causes.sort(key=lambda r: (-(r["wrong_rate"] or 0), -r["wrong_count"]))
    return {
        "exists": True,
        "class_id": class_id,
        "subject_id": subject_id,
        "enough_data": bool(overview.get("enough_data")),
        "range": overview.get("range"),
        "graph": {**graph, "nodes": nodes},
        "summary": counts,
        "root_causes": root_causes[:6],
    }


def expand_query_with_graph(
    query: str,
    subject_id: str,
    *,
    max_hops: int = 1,
    max_neighbors: int = 5,
    graph: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    轻量 GraphRAG 检索扩展（零 LLM 调用，毫秒级）。

    从问题中匹配知识图谱概念节点，沿语义边做 1 跳扩展，返回：
    - matched_nodes: 命中的图谱概念名
    - neighbor_nodes: 扩展出的强相关概念名
    - relations: 命中的子图三元组列表
    - expanded_query: 用于二次召回的精炼查询词（无匹配时为空串）
    - context_block: 可注入提示词的精炼概念关系说明（含原文摘录摘要）
    """
    empty = {
        "matched_nodes": [],
        "neighbor_nodes": [],
        "relations": [],
        "expanded_query": "",
        "context_block": "",
    }
    q_norm = normalize_concept(query)
    if len(q_norm) < 2 or not subject_id:
        return empty
    if graph is None:
        graph = load_subject_graph(subject_id)
    if not graph:
        return empty

    nodes = graph.get("nodes") or []
    edges = graph.get("edges") or []
    if not nodes:
        return empty

    by_id = {str(n.get("id") or ""): n for n in nodes}
    # 1) 在问题中查找命中的图谱实体（优先长概念，按权重排序）
    matched_ids: List[str] = []
    scored_hits: List[Tuple[int, float, str]] = []
    for n in nodes:
        nid = str(n.get("id") or "")
        nlabel = str(n.get("label") or nid)
        nnorm = normalize_concept(nlabel)
        if len(nnorm) < 2:
            continue
        if nnorm in q_norm:
            scored_hits.append((len(nnorm), float(n.get("weight") or 1.0), nid))
    if not scored_hits:
        # 兜底：当问题很短且整体与某节点高度重合时
        hit = match_concept_to_node(query, nodes)
        if hit and hit.get("id"):
            scored_hits.append((len(normalize_concept(hit.get("label") or "")), 1.0, str(hit["id"])))
    if not scored_hits:
        return empty

    scored_hits.sort(key=lambda x: (-x[0], -x[1]))
    matched_ids = [nid for _, _, nid in scored_hits[:3]]
    matched_set = set(matched_ids)

    # 2) BFS 扩展 1..max_hops 跳核心语义边
    neighbor_scores: Dict[str, float] = {}
    relations: List[Dict[str, Any]] = []
    seen_rel: Set[Tuple[str, str, str]] = set()
    frontier = set(matched_ids)
    visited = set(matched_ids)

    for _ in range(max(1, min(max_hops, 2))):
        next_frontier: Set[str] = set()
        for e in edges:
            src = str(e.get("source") or "")
            tgt = str(e.get("target") or "")
            rel = str(e.get("relation") or "").strip()
            if rel and rel not in _CORE_EXPANSION_RELATIONS:
                continue
            w = float(e.get("weight") or 1.0)
            bonus = 1.5 if rel in (_DEPEND_TO_BASE | _BASE_TO_DERIVED) else 1.0
            if src in frontier and tgt in by_id:
                rk = (src, rel, tgt)
                if rk not in seen_rel:
                    seen_rel.add(rk)
                    relations.append({
                        "source": str(by_id[src].get("label") or src),
                        "relation": rel,
                        "target": str(by_id[tgt].get("label") or tgt),
                        "weight": w,
                    })
                if tgt not in visited:
                    next_frontier.add(tgt)
                    neighbor_scores[tgt] = max(neighbor_scores.get(tgt, 0.0), w * bonus)
            elif tgt in frontier and src in by_id:
                rk = (src, rel, tgt)
                if rk not in seen_rel:
                    seen_rel.add(rk)
                    relations.append({
                        "source": str(by_id[src].get("label") or src),
                        "relation": rel,
                        "target": str(by_id[tgt].get("label") or tgt),
                        "weight": w,
                    })
                if src not in visited:
                    next_frontier.add(src)
                    neighbor_scores[src] = max(neighbor_scores.get(src, 0.0), w * bonus)
        visited.update(next_frontier)
        frontier = next_frontier

    top_neighbors = sorted(
        neighbor_scores.items(),
        key=lambda kv: (-kv[1], -float(by_id[kv[0]].get("weight") or 1.0)),
    )[:max_neighbors]
    neighbor_labels = [str(by_id[nid].get("label") or nid) for nid, _ in top_neighbors if nid not in matched_set]
    matched_labels = [str(by_id[nid].get("label") or nid) for nid in matched_ids if nid in by_id]

    relations.sort(key=lambda r: -(r.get("weight") or 1.0))
    relations = relations[:8]

    expanded_terms = matched_labels + neighbor_labels
    expanded_query = " ".join(expanded_terms) if neighbor_labels else ""

    lines: List[str] = []
    if relations:
        lines.append("【知识图谱关联】" + "；".join(
            f"{r['source']}—[{r['relation']}]→{r['target']}" for r in relations[:6]
        ))
    # 附上命中概念已校验的公式/定义摘录（仅取第一条，控制长度）
    for nid in matched_ids[:2]:
        node = by_id.get(nid) or {}
        excerpts = node.get("excerpts") or []
        if excerpts and isinstance(excerpts[0], dict) and excerpts[0].get("text"):
            snippet = re.sub(r"\s+", " ", str(excerpts[0]["text"])).strip()[:120]
            lines.append(f"- {node.get('label', nid)}（原文摘录）：{snippet}")

    return {
        "matched_nodes": matched_labels,
        "neighbor_nodes": neighbor_labels,
        "relations": relations,
        "expanded_query": expanded_query,
        "context_block": "\n".join(lines)[:520],
    }


def query_concept_context(
    subject_id: str,
    concept: Optional[str] = None,
    *,
    user_id: Optional[str] = None,
    depth: int = 1,
) -> Dict[str, Any]:
    """
    供 Tutor Agent 工具调用的概念图谱查询接口。
    - 传 concept：返回该概念的邻居关系、原文摘录，以及（有 user_id 时）该学生的掌握与前置诊断。
    - 不传 concept：返回图谱概览与核心枢纽概念（按度数/权重排序）。
    """
    graph = load_subject_graph(subject_id)
    if not graph:
        return {
            "exists": False,
            "note": "该学科尚未生成知识图谱，可在资料页或学情图谱页点击生成。",
        }

    nodes = graph.get("nodes") or []
    edges = graph.get("edges") or []

    if not concept or not str(concept).strip():
        degree: Dict[str, int] = {}
        for e in edges:
            degree[str(e.get("source") or "")] = degree.get(str(e.get("source") or ""), 0) + 1
            degree[str(e.get("target") or "")] = degree.get(str(e.get("target") or ""), 0) + 1
        hubs = sorted(
            nodes,
            key=lambda n: (-degree.get(str(n.get("id") or ""), 0), -float(n.get("weight") or 1.0)),
        )[:12]
        return {
            "exists": True,
            "node_count": len(nodes),
            "edge_count": len(edges),
            "core_concepts": [
                {
                    "label": h.get("label"),
                    "type": h.get("type") or "概念",
                    "degree": degree.get(str(h.get("id") or ""), 0),
                }
                for h in hubs
            ],
        }

    hit = match_concept_to_node(concept, nodes)
    if not hit:
        return {
            "exists": True,
            "found": False,
            "query": concept,
            "note": f"知识图谱中未找到与「{concept}」匹配的概念节点。",
        }

    expanded = expand_query_with_graph(
        str(hit.get("label") or concept), subject_id,
        max_hops=max(1, min(int(depth or 1), 2)),
        max_neighbors=8, graph=graph,
    )
    out: Dict[str, Any] = {
        "exists": True,
        "found": True,
        "concept": hit.get("label"),
        "type": hit.get("type") or "概念",
        "neighbors": expanded["neighbor_nodes"],
        "relations": expanded["relations"],
        "excerpts": [
            {
                "kind": ex.get("kind"),
                "text": str(ex.get("text") or "")[:240],
                "file_name": ex.get("file_name"),
                "page": ex.get("page"),
            }
            for ex in (hit.get("excerpts") or [])[:3]
            if isinstance(ex, dict) and ex.get("text")
        ],
    }

    if user_id:
        try:
            from services import mastery_service
            points = mastery_service.list_mastery(user_id, subject_id) or []
            metrics: Dict[str, Dict[str, Any]] = {}
            for p in points:
                kp_name = str(p.get("knowledge_point") or "").strip()
                if not kp_name or kp_name == "待确认":
                    continue
                lvl, ev, wrong = _effective_mastery(p)
                metrics[kp_name] = {
                    "mastery_level": lvl, "evidence_count": ev, "wrong_count": wrong,
                }
            diag = diagnose_prerequisites(
                str(hit.get("label") or concept), metrics,
                subject_id=subject_id, graph=graph, mode="student",
            )
            own = _lookup_metric(str(hit.get("label") or concept), metrics)
            out["student_mastery"] = own
            out["prerequisite_diagnosis"] = diag
        except Exception as e:
            logger.debug(f"图谱工具附带掌握度失败: {e}")

    return out


def build_personalized_learning_chain(
    user_id: Optional[str],
    subject_id: str,
    *,
    graph: Optional[Dict[str, Any]] = None,
    learning_map: Optional[Dict[str, Any]] = None,
    max_steps: int = 4,
    mastery_points: Optional[List[Dict[str, Any]]] = None,
    mapping_context: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """
    构建「知识图谱拓扑 × 个人学情档案」驱动的推荐攻克与规划链路（零 LLM 开销、100% 基于真实记录）。

    排序优先级（严格遵循认知先修顺序与记忆规律）：
    1. prereq（先补根因前置）：薄弱/遗忘知识点上游尚未掌握的图谱先修概念，优先打通阻塞链；
    2. weak_core（攻克高杠杆薄弱）：按「图谱支撑后续节点数 + 独立答错次数 + 掌握缺口」挑出核心薄弱点；
    3. forgetting_review（抗遗忘间隔复测）：FSRS 已到期或保持率偏低的概念，趁未彻底遗忘快速提取复测；
    4. next_unlock（解锁下一图谱概念）：前置已稳固、尚未评估或巩固中的下一顺位节点。
    """
    if not user_id or not subject_id:
        return []
    try:
        from services.auth_service import LEGACY_USERNAME
        if user_id == LEGACY_USERNAME or user_id == "default_user":
            return []
    except Exception:
        pass

    if mapping_context is not None:
        if graph is None:
            graph = mapping_context.get("graph")
        if learning_map is None:
            learning_map = mapping_context.get("learning_map")
    if graph is None:
        graph = load_subject_graph(subject_id)
    if learning_map is None:
        try:
            from services import knowledge_map
            learning_map = knowledge_map.get_map(subject_id)
        except Exception:
            learning_map = None

    upstream, downstream, norm_to_canon = _build_prereq_adjacency(graph, learning_map)
    map_nodes = [
        n for n in ((learning_map or {}).get("nodes") or [])
        if n.get("level") != "chapter" and n.get("label")
    ]

    def _clean_label(raw: str) -> str:
        s = str(raw or "").strip()
        if "（重点讲：" in s:
            s = s.split("（重点讲：", 1)[0].strip()
        return s

    def _unlock_cnt(label: str) -> int:
        c = norm_to_canon.get(normalize_concept(label), label)
        return len(downstream.get(c, []))

    try:
        from services import fsrs_scheduler, learning_data, mastery_service, quiz_service
        if mastery_points is not None:
            points = mastery_points
        else:
            points = mastery_service.list_mastery(user_id, subject_id) or []
        cards = fsrs_scheduler.list_cards(user_id, subject_id) or []
        if mapping_context is not None and mapping_context.get("kp_rows") is not None:
            kp_rows = mapping_context.get("kp_rows") or []
        else:
            kp_rows = learning_data.list_knowledge_points(subject_id) or []
    except Exception as e:
        logger.debug(f"构建个性化学习链读取数据跳过: {e}")
        return []
    kp_by_norm = {
        learning_data.normalize_kp_name(k.get("name") or ""): k
        for k in kp_rows if k.get("name")
    }

    # 读取近期高频错因（用于给出针对性行动说明）
    top_cause_label: Optional[str] = None
    try:
        conn = learning_data._get_db()
        try:
            learning_data.ensure_columns(conn, "quiz_attempts")
            c_rows = conn.execute(
                """SELECT error_code, COUNT(*) AS cnt FROM quiz_attempts
                   WHERE user_id=? AND subject_id=? AND is_correct = 0
                     AND error_code IS NOT NULL AND error_code != ''
                   GROUP BY error_code ORDER BY cnt DESC LIMIT 1""",
                (user_id, subject_id),
            ).fetchall()
            if c_rows:
                code = str(c_rows[0]["error_code"] or "").strip()
                top_cause_label = quiz_service.ERROR_CAUSES.get(code)
        finally:
            conn.close()
    except Exception:
        top_cause_label = None

    cards_by_kpid = {c["knowledge_point_id"]: c for c in cards if c.get("knowledge_point_id")}
    today_str = date.today().isoformat()

    metrics_by_label: Dict[str, Dict[str, Any]] = {}
    weak_candidates: List[Dict[str, Any]] = []
    forgetting_candidates: List[Dict[str, Any]] = []
    assessed_norms: Set[str] = set()
    weak_norms: Set[str] = set()

    for p in points:
        raw_kp = str(p.get("knowledge_point") or "").strip()
        if not raw_kp or raw_kp == "待确认":
            continue
        kp_clean = _clean_label(raw_kp)
        eff = mastery_service.effective_learning_metrics(p)
        lvl = eff["mastery_level"]
        ev = eff["evidence_count"]
        wrong = eff["wrong_count"]
        metrics_by_label[raw_kp] = {"mastery_level": lvl, "evidence_count": ev, "wrong_count": wrong}
        metrics_by_label[kp_clean] = {"mastery_level": lvl, "evidence_count": ev, "wrong_count": wrong}
        kn = normalize_concept(kp_clean)
        if lvl is not None and ev > 0:
            assessed_norms.add(kn)
        card = cards_by_kpid.get(p.get("knowledge_point_id") or "")
        ret = card.get("retrievability") if card else None
        due = card.get("due") if card else None

        is_forgetting = bool(
            lvl is not None and ev > 0
            and mastery_service.is_review_due(ret, due, lvl)
        )
        state_cls = mastery_service.classify_learning_state(
            eff, is_forgetting=is_forgetting,
        )
        if state_cls["display_status"] == "weak":
            weak_norms.add(kn)
            weak_candidates.append({
                "concept": kp_clean,
                "raw_kp": raw_kp,
                "knowledge_point_id": p.get("knowledge_point_id"),
                "mastery_level": round(lvl, 4),
                "wrong_count": wrong,
                "unlocks_count": _unlock_cnt(kp_clean),
            })
        elif state_cls["display_status"] == "forgetting":
            forgetting_candidates.append({
                "concept": kp_clean,
                "knowledge_point_id": p.get("knowledge_point_id"),
                "mastery_level": round(lvl, 4),
                "retrievability": ret,
                "due_date": due,
                "overdue": bool(due and due < today_str),
                "unlocks_count": _unlock_cnt(kp_clean),
            })

    chain: List[Dict[str, Any]] = []
    used_norms: Set[str] = set()

    def _push(phase: str, phase_label: str, concept: str, action: str, action_label: str,
              reason: str, mastery_val: Optional[float] = None) -> None:
        clean = _clean_label(concept)
        nn = normalize_concept(clean)
        if not clean or not nn or nn in used_norms or len(chain) >= max_steps:
            return
        used_norms.add(nn)
        # 三类 ID：node_id 仅指学习路线节点 ID；图谱节点单列 graph_node_id；
        # 稳定知识点 ID 单列 knowledge_point_id；不再把图谱节点 ID 写进 node_id。
        kp_row = kp_by_norm.get(learning_data.normalize_kp_name(clean))
        kp_id = kp_row.get("id") if kp_row else None
        if mapping_context is not None:
            mapping = resolve_knowledge_point_mapping(
                subject_id, kp_id, label=clean, graph=graph,
                learning_map=learning_map, context=mapping_context,
            )
        else:
            mapping = resolve_knowledge_point_mapping(
                subject_id, kp_id, label=clean, graph=graph, learning_map=learning_map,
                aliases=(learning_data.get_knowledge_point(kp_id) or {}).get("aliases")
                if kp_id else None,
            )
        chain.append({
            "step_no": len(chain) + 1,
            "phase": phase,
            "phase_label": phase_label,
            "concept": clean,
            "node_id": mapping.get("map_node_id"),
            "graph_node_id": mapping.get("graph_node_id"),
            "knowledge_point_id": kp_id or mapping.get("knowledge_point_id"),
            "map_node_id": mapping.get("map_node_id"),
            "match_status": mapping.get("match_status"),
            "action": action,
            "action_label": action_label,
            "reason": reason,
            "unlocks_count": _unlock_cnt(clean),
            "mastery_level": mastery_val,
            "target_error_cause": top_cause_label,
        })

    # 1) 先补根因前置：从薄弱点反查知识图谱先修缺口
    weak_candidates.sort(key=lambda w: (-w["unlocks_count"], -w["wrong_count"], w["mastery_level"]))
    for w in weak_candidates:
        diag = diagnose_prerequisites(
            w["concept"], metrics_by_label, subject_id=subject_id,
            graph=graph, learning_map=learning_map, mode="student",
            mapping_context=mapping_context,
        )
        if diag.get("root_cause_type") == "prerequisite_gap" and diag.get("weak_prerequisites"):
            pre = diag["weak_prerequisites"][0]
            pre_name = pre["concept"]
            _push(
                "prereq",
                "先补前置",
                pre_name,
                "prereq",
                "AI 补前置",
                f"它是薄弱点「{w['concept']}」的{pre.get('role') or '先修基础'}，先补齐再往后推最高效",
                pre.get("mastery_level"),
            )
            break

    # 2) 攻克高杠杆核心薄弱点（结合错因定制练习/精讲）
    for w in weak_candidates:
        if len(chain) >= max(2, max_steps - 1):
            break
        pct = round((w["mastery_level"] or 0) * 100)
        cause_hint = f"，结合近期「{top_cause_label}」倾向出变式题" if top_cause_label else ""
        unlock_hint = f"，打通后支撑后续 {w['unlocks_count']} 个概念" if w["unlocks_count"] > 0 else ""
        _push(
            "weak_core",
            "薄弱攻坚",
            w["concept"],
            "adaptive_quiz",
            "定制练题",
            f"当前掌握约 {pct}%（错 {w['wrong_count']} 次）{unlock_hint}{cause_hint}",
            w["mastery_level"],
        )

    # 3) FSRS 抗遗忘复测
    forgetting_candidates.sort(
        key=lambda f: (not f["overdue"], f["retrievability"] if f["retrievability"] is not None else 1.0)
    )
    for f in forgetting_candidates:
        if len(chain) >= max_steps:
            break
        ret_str = f"保持率 {round(f['retrievability'] * 100)}%" if f.get("retrievability") is not None else "已到复测期"
        _push(
            "forgetting_review",
            "抗遗忘复测",
            f["concept"],
            "review",
            "间隔复测",
            f"FSRS 预警（{ret_str}），2 道短题快速唤醒记忆",
            f["mastery_level"],
        )

    # 4) 图谱/学习路线下一顺位进阶解锁（挑上游先修无薄弱的核心未评估概念）
    if len(chain) < max_steps:
        all_graph_nodes = list((graph or {}).get("nodes") or [])
        cand_next: List[Tuple[int, float, str]] = []
        for n in all_graph_nodes:
            lbl = _clean_label(n.get("label") or n.get("id") or "")
            nn = normalize_concept(lbl)
            if len(nn) < 2 or nn in used_norms or nn in assessed_norms:
                continue
            canon = norm_to_canon.get(nn, lbl)
            prereqs = upstream.get(canon, [])
            if any(normalize_concept(pr) in weak_norms for pr, _ in prereqs):
                continue
            cand_next.append((_unlock_cnt(lbl), float(n.get("weight") or 1.0), lbl))
        cand_next.sort(key=lambda x: (-x[0], -x[1]))
        if cand_next and (assessed_norms or weak_candidates or forgetting_candidates):
            unlock_n, _, next_lbl = cand_next[0]
            _push(
                "next_unlock",
                "图谱进阶",
                next_lbl,
                "explain",
                "AI 精讲",
                f"先修基础已就绪" + (f"，掌握后可衔接 {unlock_n} 个关联概念" if unlock_n > 0 else "，可顺势推进新概念"),
                None,
            )
        elif not cand_next and map_nodes and (assessed_norms or weak_candidates or forgetting_candidates):
            # 只有图谱存在时，路线推进必须与当前图谱节点同名对应；图谱重建后不能跳到
            # 不相关的新路线节点（旧 ID 已失效，宁可停在这一步，也不误跳）。
            graph_norms = {
                normalize_concept(n.get("label") or n.get("id") or "")
                for n in all_graph_nodes
            }
            has_graph_nodes = bool(graph_norms)
            for mn in map_nodes:
                lbl = _clean_label(mn.get("label") or "")
                nn = normalize_concept(lbl)
                if has_graph_nodes and nn not in graph_norms:
                    continue
                if nn and nn not in used_norms and nn not in assessed_norms:
                    _push("next_unlock", "路线推进", lbl, "explain", "AI 精讲", "按课程路线顺延学习下一节点", None)
                    break

    return chain


__all__ = [
    "normalize_concept",
    "load_subject_graph",
    "match_concept_to_node",
    "align_labels_to_graph",
    "match_knowledge_point_to_graph",
    "build_mapping_context",
    "resolve_knowledge_point_mapping",
    "is_auto_bound_match",
    "prerequisite_labels_for",
    "diagnose_prerequisites",
    "build_student_graph_overlay",
    "build_class_graph_overlay",
    "expand_query_with_graph",
    "query_concept_context",
    "build_personalized_learning_chain",
]
