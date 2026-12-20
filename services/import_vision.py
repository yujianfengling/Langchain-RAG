"""Durable image enhancement items in the import database.

A lease fences workers; a subject mutation lock covers source validation and
paired index publication. Item IDs in index metadata make crash replay idempotent.

2026-11-04 批处理改造：run_pending 一次领取一批（IMPORT_VISION_BATCH_SIZE，
默认 8）待增强项，整批只提交一次 enrich_images 调用——批内内容哈希去重与
VISION_MAX_CONCURRENCY 并发由此真正生效（此前逐条串行单张调用，二者均失效，
384 张图 = 384 次串行 API 调用）。每行仍保留独立租约、来源校验与发布边界。
"""
import hashlib
import json
import os
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from pathlib import Path
from services.subject_mutation import subject_mutation
from utils.logger import logger

_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix='import-vision')
_REMOTE = ThreadPoolExecutor(max_workers=1, thread_name_prefix='import-vision-call')
LEASE_SECONDS = 60
MAX_ATTEMPTS = 3


def _batch_size() -> int:
    """单次 run_pending 合并提交视觉调用的行数（默认 8）。"""
    try:
        return max(1, int(os.getenv("IMPORT_VISION_BATCH_SIZE", "8")))
    except (TypeError, ValueError):
        return 8


def connect():
    from services import import_service as imp
    imp._init_db()
    c = imp._connect()
    c.execute('''CREATE TABLE IF NOT EXISTS import_vision_items (
      id TEXT PRIMARY KEY, job_id TEXT, subject_id TEXT, source TEXT, sha TEXT,
      document TEXT, result TEXT, state TEXT DEFAULT 'pending', attempts INTEGER DEFAULT 0,
      owner TEXT, heartbeat REAL, error TEXT, remote_started INTEGER DEFAULT 0,
      remote_returned INTEGER DEFAULT 0, updated REAL)''')
    c.commit()
    return c


def source_sha(subject_id, source):
    from config.path_config import get_subjects_dir
    base = Path(get_subjects_dir()).resolve() / subject_id
    path = (base / source).resolve()
    if not path.is_relative_to(base.resolve()) or not path.is_file(): return ''
    return hashlib.sha256(path.read_bytes()).hexdigest()


def enqueue(job_id, subject_id, docs):
    with subject_mutation(subject_id), connect() as c:
        for doc in docs:
            meta = dict(doc.metadata)
            source = meta.get('source') or ''
            sha = meta.get('source_content_sha') or ''
            # Missing version is not silently upgraded to the current file version.
            ident = hashlib.sha256((job_id + source + sha + str(meta.get('image_path'))).encode()).hexdigest()
            c.execute('''INSERT OR IGNORE INTO import_vision_items
              (id,job_id,subject_id,source,sha,document,updated) VALUES(?,?,?,?,?,?,?)''',
              (ident, job_id, subject_id, source, sha,
               json.dumps({'page_content':doc.page_content,'metadata':meta},ensure_ascii=False),time.time()))
    return _POOL.submit(run_pending, job_id)


def stopped(job_id):
    from services import import_service as imp
    if imp._is_cancelled(job_id): return 'cancelled'
    if imp._is_pause_requested(job_id): return 'paused'
    return None


def owned(c, ident, owner):
    return c.execute('SELECT 1 FROM import_vision_items WHERE id=? AND owner=? AND state=?',
                     (ident,owner,'running')).fetchone() is not None


def update(ident, owner, **fields):
    fields['updated'] = time.time()
    with connect() as c:
        c.execute('UPDATE import_vision_items SET '+','.join(k+'=?' for k in fields)+
                  ' WHERE id=? AND owner=? AND state=\'running\'',
                  (*fields.values(),ident,owner))


def publish_many(subject_id, items):
    """同学科增强结果合并发布：一次语料加载 + 一次原子重建。

    items: [(row, doc, owner)]。行级所有权/停止/源版本检查逐条保留，
    只把"加载语料+重建索引"从每图一次合并为每学科每批一次
    （此前 N 张后台增强图 = N 次整库重建，大库下分钟级冗余）。
    """
    from rag.vector_store import load_vector_store, _safe_dir_name, read_index_meta
    from rag.embedding import get_embedding_for_index
    from services import knowledge_service as ks
    from config.path_config import get_vector_store_dir
    # Same boundary used by deletion/replacement and index rebuilds.
    with subject_mutation(subject_id), connect() as c:
        accepted = []
        for row, doc, owner in items:
            if not owned(c,row['id'],owner): continue
            state = stopped(row['job_id'])
            if state:
                update(row['id'],owner,state=state)
                continue
            if not row['sha'] or source_sha(subject_id,row['source']) != row['sha']:
                update(row['id'],owner,state='filtered',error='source version changed or deleted')
                continue
            accepted.append((row,doc,owner))
        if not accepted:
            return
        path = str(Path(get_vector_store_dir()) / _safe_dir_name(subject_id))
        meta = read_index_meta(path)
        if not meta: raise RuntimeError('Text index is unavailable; enhancement cannot replace it')
        store = load_vector_store(embeddings=get_embedding_for_index(meta), persist_dir=path)
        if store is None: raise RuntimeError('Text index could not be loaded')
        existing = {d.metadata.get('enhancement_item_id') for d in store.documents}
        new_docs = []
        for row, doc, owner in accepted:
            if row['id'] not in existing:
                doc.metadata['enhancement_item_id'] = row['id']
                new_docs.append(doc)
                existing.add(row['id'])
        if new_docs:
            # Existing staging/paired publish + rollback, never mutate the live FAISS in place.
            ks._build_index_with_rollback(subject_id, [*store.documents,*new_docs])
        for row, doc, owner in accepted:
            update(row['id'],owner,state='succeeded',error=None)


def publish(row, doc, owner):
    """单行发布（兼容直接调用）；内部走与批量相同的发布路径。"""
    publish_many(row['subject_id'], [(row, doc, owner)])


def run_pending(job_id=None):
    from langchain_core.documents import Document
    from rag.enrichment.multimodal_enricher import MultimodalEnricher
    with connect() as c:
        rows=c.execute('SELECT * FROM import_vision_items WHERE state IN (\'pending\',\'running\',\'retry\',\'paused\')'+
                       (' AND job_id=?' if job_id else '')+
                       ' ORDER BY updated', (job_id,) if job_id else ()).fetchall()

    # 1) 分批领取：同批行合并成一次 enrich_images 调用（去重+并发生效）
    claimed=[]
    for row in rows:
        if len(claimed)>=_batch_size():
            break
        state=stopped(row['job_id'])
        if state:
            with connect() as c:
                c.execute("UPDATE import_vision_items SET state=?,updated=? WHERE id=? AND (state!='running' OR heartbeat<?)",
                          (state,time.time(),row['id'],time.time()-LEASE_SECONDS))
            continue
        owner=uuid.uuid4().hex
        with subject_mutation(row['subject_id']), connect() as c:
            changed=c.execute('''UPDATE import_vision_items SET owner=?,heartbeat=?,state='running',
              attempts=attempts+1,updated=? WHERE id=? AND attempts<? AND
              (state IN ('pending','retry','paused') OR (state='running' AND heartbeat<?))''',
              (owner,time.time(),time.time(),row['id'],MAX_ATTEMPTS,time.time()-LEASE_SECONDS)).rowcount
            if not changed:
                c.execute("UPDATE import_vision_items SET state='failed',error='retry limit reached' WHERE id=? AND attempts>=? AND (state!='running' OR heartbeat<?)",
                          (row['id'],MAX_ATTEMPTS,time.time()-LEASE_SECONDS))
                continue
        row=dict(row); row['_owner']=owner
        claimed.append(row)

    # 2) 崩溃重放行（已有 result）：无需视觉调用，直接收尾
    to_publish=[]
    for row in [r for r in claimed if r['result']]:
        doc=_finalize(row, Document(**json.loads(row['result'])), row['_owner'])
        if doc is not None: to_publish.append((row,doc,row['_owner']))

    # 3) 视觉调用批：来源预检 + 派发前围栏检查，整批一次提交
    batch=[]
    for row in [r for r in claimed if not r['result']]:
        owner=row['_owner']
        # Reject obsolete source before spending money, then recheck at publication.
        if not row['sha'] or source_sha(row['subject_id'],row['source']) != row['sha']:
            update(row['id'],owner,state='filtered',error='source version changed or deleted')
            continue
        doc=Document(**json.loads(row['document']))
        if not Path(doc.metadata.get('image_path','')).is_file():
            update(row['id'],owner,state='failed',error='Persisted image is missing')
            continue
        with subject_mutation(row['subject_id']), connect() as c:
            if not owned(c,row['id'],owner):
                continue
            state=stopped(row['job_id'])
            if state:
                update(row['id'],owner,state=state)
                continue
            update(row['id'],owner,remote_started=1)
        row['_doc']=doc
        batch.append(row)

    if not batch:
        _publish_grouped(to_publish)
        return
    future=_REMOTE.submit(MultimodalEnricher().enrich_images,
                          [row['_doc'] for row in batch])
    while True:
        try:
            enriched=future.result(timeout=10)
            break
        except TimeoutError:
            for row in batch:
                update(row['id'],row['_owner'],heartbeat=time.time())
        except Exception as e:
            # 批级失败：与逐条语义一致，已领取的行直接判 failed（不再重试）
            logger.exception(f'Vision batch failed: {e}')
            for row in batch:
                update(row['id'],row['_owner'],state='failed',error=str(e)[:1000])
            _publish_grouped(to_publish)
            return
    for row, doc in zip(batch, enriched):
        update(row['id'],row['_owner'],remote_returned=1, result=json.dumps(
            {'page_content':doc.page_content,'metadata':doc.metadata},ensure_ascii=False))
    for row, doc in zip(batch, enriched):
        d=_finalize(row, doc, row['_owner'])
        if d is not None: to_publish.append((row,d,row['_owner']))
    _publish_grouped(to_publish)


def _release_image_if_terminal(row):
    # Only terminal rows release their image. The database and result remain queryable.
    with connect() as c:
        final=c.execute('SELECT state FROM import_vision_items WHERE id=?',(row['id'],)).fetchone()
    if final and final['state'] in ('succeeded','filtered','skipped','cancelled'):
        p=Path(json.loads(row['document'])['metadata'].get('image_path',''))
        from config.path_config import get_data_dir
        if p.is_relative_to(Path(get_data_dir())/'deferred_vision') and p.is_file(): p.unlink()


def _finalize(row, doc, owner):
    """单行预检：停止/失败/跳过判定；可发布返回 doc，否则 None。

    发布由 run_pending 按学科合并执行（publish_many）；已终结行的图片清理在这里，
    发布成功行的清理延后到发布之后。
    """
    try:
        state=stopped(row['job_id'])
        if state:
            update(row['id'],owner,state=state)
            return None
        if doc.metadata.get('vision_status') in ('failed','timeout'):
            raise RuntimeError('Vision returned failure: '+json.dumps({k: val for k,val in doc.metadata.items() if k in ('vision_status','vision_error_type','vision_http_status','http_status','provider_used','model_used','vision_error')},ensure_ascii=False))
        if not doc.page_content.strip() or doc.metadata.get('is_content') is False:
            update(row['id'],owner,state='skipped')
            return None
        return doc
    except Exception as e:
        logger.exception(f'Image enhancement item {row["id"]} failed')
        update(row['id'],owner,state='failed',error=str(e)[:1000])
        return None
    finally:
        _release_image_if_terminal(row)


def _publish_grouped(items):
    """按学科合并发布；整批失败时逐行标 failed（update 只作用 running 行，不覆盖已终结状态）。"""
    by_subject={}
    for row,doc,owner in items:
        by_subject.setdefault(row['subject_id'],[]).append((row,doc,owner))
    for subject_id,group in by_subject.items():
        try:
            publish_many(subject_id,group)
        except Exception as e:
            logger.exception(f'Image enhancement batch publish failed: subject={subject_id}')
            for row,doc,owner in group:
                update(row['id'],owner,state='failed',error=str(e)[:1000])
        for row,doc,owner in group:
            _release_image_if_terminal(row)


def recover():
    def resume_after_lease():
        with connect() as c:
            latest=c.execute("SELECT MAX(heartbeat) FROM import_vision_items WHERE state='running'").fetchone()[0]
        if latest:
            time.sleep(max(0, latest + LEASE_SECONDS - time.time() + 0.1))
        run_pending()
    return _POOL.submit(resume_after_lease)


def status(job_id):
    with connect() as c:
        rows=c.execute('SELECT state,count(*) n FROM import_vision_items WHERE job_id=? GROUP BY state',(job_id,)).fetchall()
        errors=c.execute('SELECT id,state,error,attempts,remote_started,remote_returned FROM import_vision_items WHERE job_id=?',(job_id,)).fetchall()
    counts={r['state']:r['n'] for r in rows}
    return {'counts':counts,'total':sum(counts.values()),'filtered_by_source_check':counts.get('filtered',0),
            'items':[dict(r) for r in errors]}


def coordinated_control(fn):
    import functools
    @functools.wraps(fn)
    def wrapped(job_id, *args, **kwargs):
        from services import import_service as imp
        imp._init_db()
        with imp._connect() as c:
            row=c.execute('SELECT subject_id FROM import_jobs WHERE job_id=?',(job_id,)).fetchone()
        if row:
            with subject_mutation(row['subject_id']): return fn(job_id,*args,**kwargs)
        return fn(job_id,*args,**kwargs)
    return wrapped
