# api/routes/tutor.py
# 统一伴学接口（2026-10-07 统一伴学改造）
#
# 一个入口 + 多种能力：同一学习会话内完成 提问 → 讲解 → 地图 → 节点练习 → 成果保存。
# 会话与轮次的事件全部落库，刷新/重连可用 after_seq 重放，取消有明确状态。

import asyncio
import json
import threading
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from api.deps import require_current_user, require_subject_read
from api.schemas.tutor_schema import (
    ArtifactCreate, ArtifactUpdate, MapGenerateRequest, MindboardSaveRequest,
    MindmapRequest, NodeStatusRequest, PracticeAnswerRequest, TutorSessionUpdate,
    TutorStreamRequest, WhiteboardRequest,
)
from services import (artifacts_service, auth_service, knowledge_map, material_scope,
                      tutor_agent, tutor_session)
from utils.logger import logger

router = APIRouter()


# =====================================================================
# 统一运行入口（SSE）
# =====================================================================

def _sse(event: dict) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


async def _tutor_stream_async(request: TutorStreamRequest, user_id: str, role: str):
    """
    同步生成器 → asyncio.Queue → SSE。

    取消传播与既有 chat_stream 一致：客户端断开 → 生成器被取消 → finally 置 stop_event
    → worker 关闭上游生成器，不再产生 token。
    """
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue(maxsize=64)
    stop_event = threading.Event()
    holder = {"turn_id": None, "partial": "", "terminal": False}
    from services import turn_execution as tx

    def _safe_put(item):
        if item:
            holder['turn_id'] = item.get('turn_id') or holder['turn_id']
            if item.get('type') == 'delta': holder['partial'] += item.get('content') or ''
        if stop_event.is_set():
            end(tutor_session.STATE_CANCELLED, '客户端已断开')
            return
        future = asyncio.run_coroutine_threadsafe(queue.put(item), loop)
        while not stop_event.is_set():
            try:
                future.result(timeout=.1)
                return
            except TimeoutError: continue
            except Exception: return
        future.cancel()

    def end(status, reason):
        turn_id = holder['turn_id']
        if not turn_id: return
        execution = tx.get(turn_id)
        if execution: execution.cancel('timeout' if status == tutor_session.STATE_FAILED else 'cancelled')
        tutor_session.finish_turn(turn_id, status, answer=holder['partial'], error=reason)

    def _worker():
        gen = None
        try:
            gen = tutor_agent.stream_turn(
                user_id, request.subject_id, request.message,
                ability=request.ability or tutor_session.ABILITY_CHAT,
                guidance_mode=request.guidance_mode,
                selected_doc_ids=request.doc_ids,
                node_id=(request.node_id if "node_id" in request.model_fields_set
                         else tutor_session.NODE_UNSET),
                conversation_id=request.conversation_id,
                model=request.model,
                role=role,
                cancel_check=stop_event.is_set,
            )
            for event in gen:
                if stop_event.is_set():
                    return
                _safe_put(event)
            _safe_put(None)
        except Exception as e:
            logger.error(f"[TutorStream] worker 异常: {type(e).__name__}: {e}", exc_info=True)
            _safe_put({"type": "error", "message": "运行失败，请稍后重试"})
            _safe_put(None)
        finally:
            try:
                if gen is not None:
                    gen.close()
            except Exception:
                pass

    thread = threading.Thread(target=_worker, daemon=True)
    thread.start()
    try:
        while True:
            try:
                event = await asyncio.wait_for(queue.get(), timeout=0.5)
            except asyncio.TimeoutError:
                turn_id = holder['turn_id']
                execution = tx.get(turn_id) if turn_id else None
                try:
                    if execution: execution.check()
                except (tx.TurnCancelled, tx.TurnTimeout) as e:
                    status = tutor_session.STATE_FAILED if isinstance(e, tx.TurnTimeout) else tutor_session.STATE_CANCELLED
                    end(status, str(e))
                    yield _sse({'type':'error', 'message':str(e), 'cancelled':status==tutor_session.STATE_CANCELLED})
                    holder['terminal'] = True
                    break
                continue
            if event is None:
                end(tutor_session.STATE_FAILED, '响应流提前结束，未收到终态')
                yield _sse({'type':'error','message':'响应流提前结束，未收到完整回答'})
                holder['terminal'] = True
                break
            if event.get('type') == 'error':
                end(tutor_session.STATE_CANCELLED if event.get('cancelled') else tutor_session.STATE_FAILED,
                    event.get('message') or '生成失败')
            yield _sse(event)
            if event.get('type') in ('done','error'):
                holder['terminal'] = True
                break
    finally:
        if not holder['terminal']:
            end(tutor_session.STATE_CANCELLED, '客户端断开，生成已中断')
        stop_event.set()
        thread.join(timeout=0)


@router.post("/tutor/stream")
async def tutor_stream(request: TutorStreamRequest,
                       user_id: str = Depends(require_current_user)):
    """统一伴学：一轮提问，流式返回阶段、工具调用、引用、成果与最终回答。"""
    if not (request.message or "").strip():
        raise HTTPException(status_code=400, detail="请输入内容")
    await require_subject_read(request.subject_id, user_id)
    try:
        tutor_session.resolve_node(user_id, request.subject_id,
            request.node_id if "node_id" in request.model_fields_set else tutor_session.NODE_UNSET)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    role = auth_service.get_role(user_id)
    return StreamingResponse(
        _tutor_stream_async(request, user_id, role),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive",
                 "X-Accel-Buffering": "no"},
    )


@router.post("/tutor/whiteboard")
async def generate_whiteboard(request: WhiteboardRequest,
                              user_id: str = Depends(require_current_user)):
    """把知识点生成一张结构化白板（场景 JSON，前端用 SVG 渲染）。"""
    await require_subject_read(request.subject_id, user_id)
    from services import whiteboard_service
    try:
        node_id = tutor_session.resolve_node(user_id, request.subject_id,
            request.node_id if "node_id" in request.model_fields_set else tutor_session.NODE_UNSET)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    node = knowledge_map.get_node(request.subject_id, node_id) if node_id else None
    scope = material_scope.build_scope(user_id, request.subject_id, request.doc_ids)
    try:
        data = await run_in_threadpool(
            whiteboard_service.generate_scene, request.topic, "", request.model,
            request.template, request.subject_id, user_id, scope,
            (node or {}).get("label"))
    except whiteboard_service.WhiteboardError as e:
        raise HTTPException(status_code=400, detail=e.message)
    return {"success": True, "data": data, "message": "白板已生成"}


@router.post("/tutor/mindmap")
async def generate_tutor_mindmap(request: MindmapRequest,
                                 user_id: str = Depends(require_current_user)):
    """把"这一页课件"整理成一版可编辑的思维导图树（前端 MindBoard 渲染，学生可自行修改）。"""
    await require_subject_read(request.subject_id, user_id)
    from services import mindmap_board_service
    scope = material_scope.build_scope(user_id, request.subject_id)
    try:
        data = await run_in_threadpool(
            mindmap_board_service.generate_mindmap,
            request.subject_id, user_id, request.file_name, request.page,
            request.topic, request.model, scope)
    except mindmap_board_service.MindmapError as e:
        raise HTTPException(status_code=400, detail=e.message)
    return {"success": True, "data": data, "message": "思维导图已生成"}


@router.get("/tutor/mindboard")
async def load_mindboard(subject_id: str, key: str = "free",
                         user_id: str = Depends(require_current_user)):
    """取学生自己的白板板书存档；没有存档时 data 为 null。"""
    await require_subject_read(subject_id, user_id)
    from services import mindboard_store
    data = await run_in_threadpool(mindboard_store.load_board, user_id, subject_id, key)
    return {"success": True, "data": data, "message": "ok"}


@router.put("/tutor/mindboard")
async def save_mindboard(request: MindboardSaveRequest,
                         user_id: str = Depends(require_current_user)):
    """覆盖式保存学生自己的白板板书（导图 + 标注 + 拖拽位置）。"""
    await require_subject_read(request.subject_id, user_id)
    from services import mindboard_store
    try:
        data = await run_in_threadpool(
            mindboard_store.save_board, user_id, request.subject_id, request.key, request.data)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"success": True, "data": data, "message": "板书已存档"}


# =====================================================================
# 统一上下文与会话
# =====================================================================

@router.get("/tutor/resume")
async def get_resume(user_id: str = Depends(require_current_user)):
    """首页/登录共用的只读位置入口；不触发模型或生成任务。"""
    notice = None
    for subject_id in tutor_session.recent_subjects(user_id):
        try:
            from services.subject_service import get_subject, SubjectServiceError
            try:
                get_subject(subject_id)
            except SubjectServiceError:
                notice = "上次学习的学科已删除，已返回可访问的学习位置。"
                continue
            await require_subject_read(subject_id, user_id)
        except HTTPException as exc:
            if exc.status_code not in (403, 404):
                raise
            notice = "上次学习的学科已删除或无访问权限，已返回可访问的学习位置。"
            continue
        return {"success": True, "data": {"subject_id": subject_id, "notice": notice}}
    return {"success": True, "data": {"subject_id": None, "notice": notice}}


@router.get("/tutor/session")
async def get_session(subject_id: str = Query(...),
                      user_id: str = Depends(require_current_user)):
    await require_subject_read(subject_id, user_id)
    context = tutor_session.load_context(user_id, subject_id)
    notice = None
    try:
        context['current_node_id'] = tutor_session.resolve_node(
            user_id, subject_id, context.get('current_node_id'))
    except ValueError:
        context['current_node_id'] = None
        notice = "上次知识点已失效，已回到当前学科；历史消息仍保留。"
    scope = material_scope.build_scope(
        user_id, subject_id, (context.get("material_scope") or {}).get("selected_doc_ids"))
    materials = material_scope.list_scope_materials(user_id, subject_id)
    return {
        "success": True,
        "data": {
            "context": context,
            "notice": notice,
            "scope": material_scope.scope_to_public(scope),
            "materials": [
                {"doc_id": m["doc_id"], "file_name": m["file_name"], "status": m.get("status"),
                 "source": m.get("source"), "material_id": m.get("material_id")}
                for m in materials
            ],
            "abilities": [
                {"key": tutor_session.ABILITY_CHAT, "label": "资料问答"},
                {"key": tutor_session.ABILITY_EXPLAIN, "label": "引导讲解"},
                {"key": tutor_session.ABILITY_PRACTICE, "label": "练习检测"},
                {"key": tutor_session.ABILITY_MAP, "label": "知识地图"},
                {"key": tutor_session.ABILITY_ORGANIZE, "label": "学习整理"},
            ],
            "guidance_modes": [
                {"key": tutor_session.GUIDANCE_DIRECT, "label": "直接回答"},
                {"key": tutor_session.GUIDANCE_SOCRATIC, "label": "引导我"},
            ],
        },
    }


@router.put("/tutor/session")
async def put_session(request: TutorSessionUpdate,
                      user_id: str = Depends(require_current_user)):
    await require_subject_read(request.subject_id, user_id)
    patch = {}
    for field in ("ability", "guidance_mode", "node_id", "conversation_id", "goal",
                  "deadline", "daily_minutes"):
        value = getattr(request, field)
        if value is not None:
            patch[field] = value
    # 未提供保留；显式 null 表示用户新建空对话，不能恢复旧会话。
    if "conversation_id" in request.model_fields_set:
        patch["conversation_id"] = request.conversation_id
    if "node_id" in request.model_fields_set:
        try:
            patch["current_node_id"] = tutor_session.resolve_node(
                user_id, request.subject_id, request.node_id)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
    patch.pop("node_id", None)
    if request.doc_ids is not None:
        tutor_session.set_material_scope(user_id, request.subject_id, request.doc_ids)
    # 空 patch 也是明确进入该学科；GET 恢复路径不调用此写入口。
    tutor_session.update_context(user_id, request.subject_id, **patch)
    context = tutor_session.load_context(user_id, request.subject_id)
    scope = material_scope.build_scope(
        user_id, request.subject_id, (context.get("material_scope") or {}).get("selected_doc_ids"))
    return {"success": True, "data": {"context": context,
                                      "scope": material_scope.scope_to_public(scope)}}


@router.get("/tutor/turns")
async def list_turns(subject_id: Optional[str] = None, limit: int = 30,
                     node_id: Optional[str] = None,
                     conversation_id: Optional[str] = None,
                     user_id: str = Depends(require_current_user)):
    if subject_id:
        await require_subject_read(subject_id, user_id)
    # node_id 给定时只返回该知识点的轮次：学生点某个知识点，右侧要显示它以前讲过什么
    # conversation_id 给定时只返回该会话的轮次（"继续这个会话"，2026-10-31）
    turns = tutor_session.list_turns(user_id, subject_id, limit,
                                     node_id=node_id, conversation_id=conversation_id)
    # 题目挂在产生它的那一轮下面——历史里写着"已出 3 道题"，题就该在那条消息下，
    # 而不是另起一块（那样删了历史题还在，说不通）。
    from services import quiz_service
    qmap = await run_in_threadpool(quiz_service.questions_by_turns,
                                   [t.get("id") for t in turns], user_id)
    for t in turns:
        t["questions"] = qmap.get(t.get("id"), [])
    return {"success": True, "data": {"turns": turns}}


@router.get("/tutor/conversations")
async def list_conversations(subject_id: str = Query(...), limit: int = 50,
                             user_id: str = Depends(require_current_user)):
    """历史抽屉的**会话列表**（2026-10-31）：按 conversation_id 聚合，
    附最早一条用户消息作标题/预览。旧的无会话散轮单独返回并标只读——
    它们可以查看但不能续聊，如实标示。"""
    await require_subject_read(subject_id, user_id)
    conversations, loose = await run_in_threadpool(
        _list_conversations_and_loose, user_id, subject_id, limit)
    return {"success": True, "data": {"conversations": conversations, "loose_turns": loose}}


def _list_conversations_and_loose(user_id: str, subject_id: str, limit: int):
    return (tutor_session.list_conversations(user_id, subject_id, limit),
            tutor_session.list_loose_turns(user_id, subject_id, limit=20))


@router.delete("/tutor/turns/{turn_id}")
async def delete_turn(turn_id: str,
                      user_id: str = Depends(require_current_user)):
    """
    删除一条历史轮次。

    **只删对话历史**；题库里的题目与作答记录不受影响——错题本、复习安排与掌握度
    都由作答记录推导，不能因为清理历史就被抹掉。
    """
    ok = await run_in_threadpool(tutor_session.delete_turn, turn_id, user_id)
    if not ok:
        raise HTTPException(status_code=404, detail="记录不存在或无权删除")
    return {"success": True, "data": {"deleted": turn_id}}


@router.get("/tutor/turns/{turn_id}")
async def get_turn(turn_id: str, after_seq: int = 0,
                   user_id: str = Depends(require_current_user)):
    turn = tutor_session.get_turn(turn_id, user_id)
    if not turn:
        raise HTTPException(status_code=404, detail="轮次不存在")
    return {"success": True,
            "data": {"turn": turn, "events": tutor_session.list_events(turn_id, after_seq)}}


@router.post("/tutor/turns/{turn_id}/cancel")
async def cancel_turn(turn_id: str, user_id: str = Depends(require_current_user)):
    ok = tutor_session.request_cancel(turn_id, user_id)
    return {"success": ok, "data": {"cancelled": ok}}


# =====================================================================
# 知识地图与节点
# =====================================================================

def _current_scope(user_id: str, subject_id: str, doc_ids):
    return material_scope.build_scope(user_id, subject_id, doc_ids)


@router.get("/tutor/map")
async def get_map(subject_id: str = Query(...),
                  user_id: str = Depends(require_current_user)):
    await require_subject_read(subject_id, user_id)
    context = tutor_session.load_context(user_id, subject_id)
    scope = material_scope.build_scope(
        user_id, subject_id, (context.get("material_scope") or {}).get("selected_doc_ids"))
    data = knowledge_map.map_with_progress(user_id, subject_id)
    stale = bool(data and data.get("source_signature") != scope.get("signature"))
    return {"success": True, "data": {"map": data, "scope": material_scope.scope_to_public(scope),
                                      "stale": stale,
                                      "status_labels": knowledge_map.STATUS_LABELS}}


@router.post("/tutor/map/generate")
async def generate_map(request: MapGenerateRequest,
                       user_id: str = Depends(require_current_user)):
    await require_subject_read(request.subject_id, user_id)
    scope = _current_scope(user_id, request.subject_id, request.doc_ids)
    subject_name = ""
    try:
        from services import subject_service
        subject_name = (subject_service.get_subject(request.subject_id) or {}).get("name") or ""
    except Exception:
        subject_name = ""
    data = await run_in_threadpool(
        knowledge_map.generate_map, user_id, request.subject_id, scope,
        subject_name, request.model, request.force)
    return {"success": True, "data": {"map": data, "scope": material_scope.scope_to_public(scope)}}


@router.get("/tutor/map/node/{node_id}")
async def get_map_node(node_id: str, subject_id: str = Query(...),
                       user_id: str = Depends(require_current_user)):
    await require_subject_read(subject_id, user_id)
    node = knowledge_map.get_node(subject_id, node_id)
    if not node:
        raise HTTPException(status_code=404, detail="知识点不存在，地图可能已重建")
    progress = knowledge_map.list_progress(user_id, subject_id)
    artifacts = artifacts_service.list_artifacts(user_id, subject_id, None, None, limit=100)
    node["status"] = progress.get(node_id, {}).get("status", knowledge_map.STATUS_NEW)
    node["status_label"] = knowledge_map.STATUS_LABELS.get(node["status"], node["status"])
    return {"success": True, "data": {
        "node": node,
        "artifacts": [a for a in artifacts if a.get("node_id") == node_id],
        "status_labels": knowledge_map.STATUS_LABELS,
    }}


@router.post("/tutor/map/node/status")
async def set_node_status(request: NodeStatusRequest,
                          user_id: str = Depends(require_current_user)):
    await require_subject_read(request.subject_id, user_id)
    # 权威规则：passed 只能由检测结果推出，不接受直接设置。
    #
    # 例外（2026-10-03）：**学生自己上传资料的个人学科**属于自学场景，
    # 由学生自己判断"我已通过"是合理的；而老师提供的课程资料，
    # 自己声明通过就不算数了——成绩与掌握度必须可信。
    if request.status == knowledge_map.STATUS_PASSED:
        from services import teaching_access
        scope = teaching_access.subject_scope(request.subject_id)
        kind = scope.get("scope")
        # 本人创建的个人学科
        self_owned = (kind == "personal" and scope.get("owner_user_id") == user_id)
        # 没有被任何课程认领的学科（legacy）：从学生视角就是"自己整理的知识库"，
        # 没有老师参与，自己确认学会了是合理的。
        # 注意：这里曾只看 personal，导致「材料力学（个人资料）」这类
        # 无归属记录的学科被误判成老师提供的资料而拒绝（2026-10-03 修正）。
        unsupervised = (kind == "legacy")
        if not (self_owned or unsupervised):
            raise HTTPException(
                status_code=400,
                detail="这门课的资料由老师提供，是否通过要以检测结果为准，不能自己标记。"
                       "（只有你自己整理、没有绑定课程的内容，才可以手动标记为通过）")
    try:
        result = knowledge_map.set_node_status(user_id, request.subject_id,
                                               request.node_id, request.status)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {"success": True, "data": result}


# =====================================================================
# 练习作答（判分与掌握度由程序完成）
# =====================================================================

@router.post("/tutor/practice/answer")
async def practice_answer(request: PracticeAnswerRequest,
                          user_id: str = Depends(require_current_user)):
    await require_subject_read(request.subject_id, user_id)
    from services import quiz_service
    _status_map = {
        "not_found": 404,
        "forbidden": 403,
        "invalid_request": 400,
        "database_error": 500,
    }
    try:
        await run_in_threadpool(
            quiz_service.check_question_access,
            user_id,
            request.question_id,
            subject_id=request.subject_id,
            action="answer",
            require_not_deleted=True,
        )
        result = await run_in_threadpool(
            quiz_service.submit_attempt, user_id, request.question_id, request.answer,
            request.client_token, request.subject_id, None, request.conversation_id,
            request.duration_sec, request.used_hint, request.student_steps)
    except quiz_service.QuizServiceError as e:
        raise HTTPException(status_code=_status_map.get(e.error_type, 500), detail=e.message)
    node_update = None
    if request.node_id:
        node_update = _sync_node_from_attempt(user_id, request.subject_id,
                                              request.node_id, result)
    post_diagnosis = None
    if result.get("is_correct") is False and result.get("knowledge_point"):
        try:
            from services import graph_bridge, mastery_service
            kp_label = str(result.get("knowledge_point") or "").strip()
            if kp_label and kp_label != "待确认":
                pts = await run_in_threadpool(mastery_service.list_mastery, user_id, request.subject_id)
                metrics = {}
                for p in pts or []:
                    pname = str(p.get("knowledge_point") or "").strip()
                    if not pname or pname == "待确认":
                        continue
                    eff = mastery_service.effective_learning_metrics(p)
                    metrics[pname] = {
                        "mastery_level": eff["mastery_level"],
                        "evidence_count": int(eff["evidence_count"]),
                        "wrong_count": int(eff["wrong_count"]),
                    }
                diag = await run_in_threadpool(
                    graph_bridge.diagnose_prerequisites,
                    kp_label, metrics, subject_id=request.subject_id, mode="student"
                )
                if diag.get("has_graph_links"):
                    post_diagnosis = diag
        except Exception as e:
            logger.debug(f"作答后图谱前置溯因跳过: {e}")
    return {"success": True, "data": {"attempt": result, "node": node_update, "post_diagnosis": post_diagnosis}}


def _sync_node_from_attempt(user_id: str, subject_id: str, node_id: str,
                            attempt: dict) -> Optional[dict]:
    """
    用真实作答结果更新节点状态。

    - 独立作答正确且掌握度达到阈值 → passed（这是唯一能写入 passed 的地方）
    - 独立作答错误 → 已经 passed 过则 needs_review，否则 practicing
    """
    try:
        node = knowledge_map.get_node(subject_id, node_id)
        if not node:
            return None
        kp = node.get("label")
        from services import mastery_service
        mastery = mastery_service.get_mastery(user_id, subject_id, kp) if kp else {}
        eff = mastery_service.effective_learning_metrics(mastery)
        level = eff["mastery_level"]
        prev_status = knowledge_map.list_progress(user_id, subject_id).get(node_id, {}).get(
            "status", knowledge_map.STATUS_NEW)
        status = prev_status
        raw_correct = attempt.get("is_correct")
        if raw_correct is not None and raw_correct != "":
            correct = mastery_service._truthy_correct(raw_correct)
            independent = (
                attempt.get("attempt_kind") != "after_reveal"
                and not bool(attempt.get("used_hint"))
            )
            if correct and independent and level is not None and level >= 0.9:
                status = knowledge_map.STATUS_PASSED
            elif not correct:
                status = (knowledge_map.STATUS_REVIEW
                          if prev_status == knowledge_map.STATUS_PASSED
                          else knowledge_map.STATUS_PRACTICING)
            elif prev_status == knowledge_map.STATUS_NEW:
                status = knowledge_map.STATUS_PRACTICING
        if status != prev_status:
            knowledge_map.set_node_status(user_id, subject_id, node_id, status)
        return {"node_id": node_id, "status": status,
                "status_label": knowledge_map.STATUS_LABELS.get(status, status),
                "mastery_level": level}
    except Exception as e:
        logger.warning(f"根据作答更新节点状态失败: {e}")
        return None


# =====================================================================
# 学习成果
# =====================================================================

@router.get("/tutor/artifacts")
async def list_artifacts(subject_id: Optional[str] = None, kind: Optional[str] = None,
                         user_id: str = Depends(require_current_user)):
    if subject_id:
        await require_subject_read(subject_id, user_id)
    context = tutor_session.load_context(user_id, subject_id) if subject_id else {}
    scope = material_scope.build_scope(
        user_id, subject_id,
        (context.get("material_scope") or {}).get("selected_doc_ids")) if subject_id else {}
    items = await run_in_threadpool(
        artifacts_service.list_artifacts, user_id, subject_id, kind,
        scope.get("signature"), 200)
    return {"success": True, "data": {"artifacts": items}}


@router.post("/tutor/artifacts")
async def create_artifact(request: ArtifactCreate,
                          user_id: str = Depends(require_current_user)):
    await require_subject_read(request.subject_id, user_id)
    scope = _current_scope(user_id, request.subject_id, request.doc_ids)
    artifact = artifacts_service.create_artifact(
        user_id, request.subject_id, request.kind, request.title, request.content,
        node_id=request.node_id,
        source_scope={"signature": scope.get("signature"), "label": scope.get("label"),
                      "selected": material_scope.scope_to_public(scope).get("selected")},
        source_signature=scope.get("signature"), origin="user")
    return {"success": True, "data": {"artifact": artifact}}


@router.put("/tutor/artifacts/{artifact_id}")
async def update_artifact(artifact_id: str, request: ArtifactUpdate,
                          user_id: str = Depends(require_current_user)):
    artifact = artifacts_service.update_artifact(
        user_id, artifact_id, title=request.title, content=request.content)
    if not artifact:
        raise HTTPException(status_code=404, detail="成果不存在")
    return {"success": True, "data": {"artifact": artifact}}


@router.delete("/tutor/artifacts/{artifact_id}")
async def delete_artifact(artifact_id: str,
                          user_id: str = Depends(require_current_user)):
    ok = artifacts_service.delete_artifact(user_id, artifact_id)
    return {"success": ok, "data": {"deleted": ok}}
