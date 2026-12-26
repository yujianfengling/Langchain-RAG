"""专项测试：课件原页出处透传 + 分层补弱派发与班级完成率口径 + 待确认知识点映射认领 + 工程收尾。"""

from __future__ import annotations

import json
import uuid
import warnings
from pathlib import Path

from fastapi.testclient import TestClient

from api.app import app
from config.path_config import get_data_dir
from rag.vector_store import _safe_dir_name
from services import (
    auth_service,
    learning_data,
    learning_evidence,
    learning_service,
    quiz_service,
    student_feedback,
)


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> None:
    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps({"subject_id": subject, "nodes": nodes, "edges": edges or []}, ensure_ascii=False),
        encoding="utf-8",
    )


def _register_and_login(client: TestClient, username: str, display_name: str) -> tuple[str, dict]:
    reg = client.post(
        "/api/auth/register",
        json={"username": username, "password": "Pass12345!", "display_name": display_name},
    )
    assert reg.status_code == 200, reg.text
    uid = reg.json()["data"]["id"]
    lg = client.post("/api/auth/login", json={"username": username, "password": "Pass12345!"})
    assert lg.status_code == 200, lg.text
    return uid, {"X-User-Token": lg.json()["data"]["token"]}


def test_textbook_source_passthrough_and_lifespan_no_dead_vision_processor():
    """错题与证据详情完整透传教材页码元数据且不泄题；vision_processor 已物理删除且无 app on_event 弃用告警。"""
    repo_root = Path(__file__).resolve().parents[1]
    assert not (repo_root / "rag" / "multimodal" / "pdf" / "processors" / "vision_processor.py").exists()
    assert app.router.lifespan_context is not None

    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", DeprecationWarning)
        with TestClient(app) as client:
            sfx = uuid.uuid4().hex[:8]
            t_id, h_t = _register_and_login(client, f"p3_tb_t_{sfx}", "周老师")
            auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
            s_id, h_s = _register_and_login(client, f"p3_tb_s_{sfx}", "王同学")

            cr = client.post("/api/teacher/courses", headers=h_t, json={"title": f"课件定位课_{sfx}"})
            assert cr.status_code == 200
            course_id = cr.json()["data"]["id"]
            subject_id = cr.json()["data"]["subject_id"]
            cls = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
            assert client.post("/api/student/courses/join", headers=h_s, json={"code": cls["join_code"]}).status_code == 200

            kp_id = learning_data.ensure_knowledge_point(subject_id, "去括号法则", source="teacher")
            tb_meta = {
                "doc_id": "f:代数讲义.pdf",
                "file_name": "代数讲义.pdf",
                "page": 2,
                "display_page": 3,
                "snippet": "括号前是负号时，去掉括号和负号后括号内各项都变号。",
            }
            qs = quiz_service.persist_questions(
                subject_id,
                "去括号法则",
                [
                    {
                        "type": "single_choice",
                        "question": "去括号：-(x - 4) 的结果是？",
                        "options": ["-x + 4", "-x - 4", "x - 4", "x + 4"],
                        "answer": "A",
                        "explanation": "详见讲义第 3 页。",
                        "textbook_source": tb_meta,
                    }
                ],
                kp_id=kp_id,
            )
            q_id = qs[0]["id"]
            ans = client.post(
                "/api/tutor/practice/answer",
                headers=h_s,
                json={"subject_id": subject_id, "question_id": q_id, "answer": "B", "client_token": f"tb-{sfx}"},
            )
            assert ans.status_code == 200

            stu_ev = learning_evidence.get_student_knowledge_point_evidence(s_id, subject_id, kp_id)
            tea_ev = learning_evidence.get_teacher_knowledge_point_evidence(t_id, cls["id"], s_id, kp_id)
            fb = student_feedback.get_student_feedback_summary(s_id, subject_id)
            fb_kp = next(p for p in fb["knowledge_points"] if p["knowledge_point_id"] == kp_id)

            assert stu_ev["attempts"][0]["textbook_source"] == tb_meta
            assert stu_ev["wrong_questions"][0]["textbook_source"] == tb_meta
            assert "correct_option_id" not in stu_ev["attempts"][0]
            assert tea_ev["attempts"][0]["textbook_source"] == tb_meta
            assert fb_kp["recent_evidence"][0]["textbook_source"] == tb_meta

    on_event_warns = [w for w in caught if "on_event is deprecated" in str(w.message)]
    assert len(on_event_warns) == 0


def test_targeted_subgroup_remedial_assignment_and_strict_class_completion():
    """分层派发补弱仅触达薄弱学生、非目标生 403 且不计入缺交；班级完成率不混入学生私人计划任务。"""
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t = _register_and_login(client, f"p3_sub_t_{sfx}", "林老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    s_weak_id, h_weak = _register_and_login(client, f"p3_weak_{sfx}", "薄弱甲")
    s_good_id, h_good = _register_and_login(client, f"p3_good_{sfx}", "已掌握乙")
    s_other_id, _ = _register_and_login(client, f"p3_other_{sfx}", "外班丙")

    course = client.post("/api/teacher/courses", headers=h_t, json={"title": f"分层补弱课_{sfx}"}).json()["data"]
    course_id, subject_id = course["id"], course["subject_id"]
    cls = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t, json={"name": "实验班"}).json()["data"]
    class_id = cls["id"]
    for h in (h_weak, h_good):
        assert client.post("/api/student/courses/join", headers=h, json={"code": cls["join_code"]}).status_code == 200

    # 已掌握乙有 1 个系统自动生成的个人错题复习任务（无 assignment_id）——绝不能污染班级作业完成率
    from datetime import date
    kp_personal = learning_data.ensure_knowledge_point(subject_id, "个人预习考点", source="student")
    personal_tid = learning_service.create_auto_review_task(
        s_good_id, subject_id, kp_personal, "个人预习考点", date.today().isoformat(), "个人自主复习"
    )
    assert personal_tid is not None

    # 尚未发布任何班级作业时：班级完成率 total 应为 0（不被私人任务污染）
    an0 = client.get(f"/api/teacher/classes/{class_id}/analytics", headers=h_t).json()["data"]
    assert an0["task_completion"]["total"] == 0
    assert an0["task_completion"]["completed"] == 0

    # 录入题目并发布全班首次小测：薄弱甲答错，已掌握乙答对并完成任务
    q = client.post(
        f"/api/teacher/courses/{course_id}/questions",
        headers=h_t,
        json={
            "knowledge_point": "合并同类项",
            "type": "single_choice",
            "question": "3a - 5a 等于？",
            "options": ["-2a", "2a", "-8a", "8a"],
            "answer": "A",
            "full_score": 2,
        },
    ).json()["data"]

    asg1 = client.post(
        f"/api/teacher/courses/{course_id}/assignments",
        headers=h_t,
        json={"class_id": class_id, "title": "随堂一测", "question_ids": [q["id"]]},
    ).json()["data"]
    assert client.post(f"/api/teacher/assignments/{asg1['id']}/publish", headers=h_t).status_code == 200

    weak_task1 = client.get(f"/api/student/assignments/{asg1['id']}", headers=h_weak).json()["data"]["my_tasks"][0]["id"]
    good_task1 = client.get(f"/api/student/assignments/{asg1['id']}", headers=h_good).json()["data"]["my_tasks"][0]["id"]

    client.post(
        "/api/quiz/answer",
        headers=h_weak,
        json={"question_id": q["id"], "user_answer": "B", "source_task_id": weak_task1, "client_token": f"w1-{sfx}"},
    )
    client.post(
        "/api/quiz/answer",
        headers=h_good,
        json={"question_id": q["id"], "user_answer": "A", "source_task_id": good_task1, "client_token": f"g1-{sfx}"},
    )
    assert client.post(f"/api/student/assignments/{asg1['id']}/complete", headers=h_good).status_code == 200

    # 此时班级只发布了 1 份全班作业（2 人）：完成率严格是 1/2 = 0.5（未混入乙的 2 个私人任务）
    an1 = client.get(f"/api/teacher/classes/{class_id}/analytics", headers=h_t).json()["data"]
    assert an1["task_completion"]["total"] == 2
    assert an1["task_completion"]["completed"] == 1
    assert an1["task_completion"]["ratio"] == 0.5

    # 生成讲评方案 → 推荐分层补弱名单应精确只包含薄弱甲
    rp = client.post(
        f"/api/teacher/classes/{class_id}/review-plans",
        headers=h_t,
        json={"assignment_id": asg1["id"], "strategy": "common", "budget": 3},
    ).json()["data"]
    rec_targets = rp["plan"]["recommended_target_students"]
    assert [x["user_id"] for x in rec_targets] == [s_weak_id]

    # 传入外班学生 ID 分层发布 → 400 拦截
    bad_pub = client.post(
        f"/api/teacher/review-plans/{rp['id']}/publish",
        headers=h_t,
        json={"title": "越界派发", "target_student_ids": [s_weak_id, s_other_id]},
    )
    assert bad_pub.status_code == 400

    # 仅分层派发给薄弱甲
    ok_pub = client.post(
        f"/api/teacher/review-plans/{rp['id']}/publish",
        headers=h_t,
        json={"title": "定向补弱练习", "target_student_ids": [s_weak_id]},
    )
    assert ok_pub.status_code == 200, ok_pub.text
    rem_asg = ok_pub.json()["data"]["assignment"]
    assert rem_asg["target_student_ids"] == [s_weak_id]

    # 薄弱甲可见 2 份作业；已掌握乙只见 1 份，且直接请求定向补弱详情返回 403
    weak_list = client.get("/api/student/assignments", headers=h_weak).json()["data"]["assignments"]
    good_list = client.get("/api/student/assignments", headers=h_good).json()["data"]["assignments"]
    assert {a["id"] for a in weak_list} == {asg1["id"], rem_asg["id"]}
    assert {a["id"] for a in good_list} == {asg1["id"]}
    assert client.get(f"/api/student/assignments/{rem_asg['id']}", headers=h_good).status_code == 403

    # 查看该定向补弱作业的班级学情：参与分母为 1 人（已掌握乙不被误算为缺交未作答）
    an_rem_before = client.get(
        f"/api/teacher/classes/{class_id}/analytics?assignment_id={rem_asg['id']}",
        headers=h_t,
    ).json()["data"]
    assert an_rem_before["participation"]["student_count"] == 1
    assert an_rem_before["participation"]["class_total_student_count"] == 2
    assert an_rem_before["score_summary"]["unanswered_count"] == 1
    assert an_rem_before["task_completion"]["total"] == 1

    # 薄弱甲完成定向补弱并标记完成 → 定向作业完成率 1/1，且原一测正式得分率维持 50% 不被篡改
    rem_task_id = client.get(f"/api/student/assignments/{rem_asg['id']}", headers=h_weak).json()["data"]["my_tasks"][0]["id"]
    client.post(
        "/api/quiz/answer",
        headers=h_weak,
        json={"question_id": q["id"], "user_answer": "A", "source_task_id": rem_task_id, "client_token": f"w2-{sfx}"},
    )
    assert client.post(f"/api/student/assignments/{rem_asg['id']}/complete", headers=h_weak).status_code == 200

    an_rem_after = client.get(
        f"/api/teacher/classes/{class_id}/analytics?assignment_id={rem_asg['id']}",
        headers=h_t,
    ).json()["data"]
    assert an_rem_after["task_completion"]["completed"] == 1
    assert an_rem_after["score_summary"]["score_rate"] == 1.0

    an_orig = client.get(
        f"/api/teacher/classes/{class_id}/analytics?assignment_id={asg1['id']}",
        headers=h_t,
    ).json()["data"]
    assert an_orig["score_summary"]["score_rate"] == 0.5


def test_teacher_kp_mapping_governance_bind_and_unbind():
    """待确认（contained / unmatched）知识点确认前不自动绑图谱；教师一键绑定后师生图谱即时归位且可逆解绑。"""
    client = TestClient(app)
    sfx = uuid.uuid4().hex[:8]
    t_id, h_t = _register_and_login(client, f"p3_map_t_{sfx}", "赵老师")
    t2_id, h_t2 = _register_and_login(client, f"p3_map_t2_{sfx}", "他课老师")
    auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="test")
    auth_service.grant_role(t2_id, auth_service.ROLE_TEACHER, reason="test")
    s_id, h_s = _register_and_login(client, f"p3_map_s_{sfx}", "孙同学")

    course = client.post("/api/teacher/courses", headers=h_t, json={"title": f"映射治理课_{sfx}"}).json()["data"]
    course_id, subject_id = course["id"], course["subject_id"]
    cls = client.post(f"/api/teacher/courses/{course_id}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
    assert client.post("/api/student/courses/join", headers=h_s, json={"code": cls["join_code"]}).status_code == 200

    _write_graph(
        subject_id,
        [
            {"id": "gn_simplify_full", "label": "整式化简", "type": "skill", "weight": 4},
            {"id": "gn_factor_base", "label": "因式分解", "type": "concept", "weight": 3},
        ],
    )
    # "化简" 与 "整式化简" 构成 2/4=0.5 contained 弱候选（默认挂起 needs_confirmation=True）
    kp_contained = learning_data.ensure_knowledge_point(subject_id, "化简", source="teacher")
    kp_unmatched = learning_data.ensure_knowledge_point(subject_id, "完全平方", source="teacher")

    # 权限校验：学生与非本课教师访问 403
    assert client.get(f"/api/teacher/courses/{course_id}/kp-mappings", headers=h_s).status_code == 403
    assert client.get(f"/api/teacher/courses/{course_id}/kp-mappings", headers=h_t2).status_code == 403

    ov0 = client.get(f"/api/teacher/courses/{course_id}/kp-mappings", headers=h_t).json()["data"]
    assert ov0["summary"]["actionable"] == 2
    it_c = next(x for x in ov0["items"] if x["knowledge_point_id"] == kp_contained)
    assert it_c["match_status"] == "contained"
    assert it_c["needs_confirmation"] is True
    assert it_c["graph_node_id"] is None
    assert it_c["candidates"][0]["graph_node_id"] == "gn_simplify_full"

    # 教师一键确认绑定 "化简" -> gn_simplify_full，"完全平方" -> gn_factor_base
    b1 = client.post(
        f"/api/teacher/courses/{course_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_contained, "graph_node_id": "gn_simplify_full"},
    )
    b2 = client.post(
        f"/api/teacher/courses/{course_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_unmatched, "graph_node_id": "gn_factor_base"},
    )
    assert b1.status_code == 200 and b2.status_code == 200
    assert b1.json()["data"]["match_status"] == "explicit"
    assert b1.json()["data"]["graph_node_id"] == "gn_simplify_full"
    assert b1.json()["data"]["needs_confirmation"] is False

    # 学生端图谱立即感知新绑定（内存缓存已自动失效）
    stu_g = client.get(f"/api/student/knowledge-graph?subject_id={subject_id}", headers=h_s).json()["data"]
    node_sim = next(n for n in stu_g["graph"]["nodes"] if n["id"] == "gn_simplify_full")
    assert any(l["knowledge_point_id"] == kp_contained for l in node_sim["learning_state"]["knowledge_point_links"])

    # 解除显式绑定可逆恢复到 contained 待确认状态
    ub = client.post(
        f"/api/teacher/courses/{course_id}/kp-mappings",
        headers=h_t,
        json={"kp_id": kp_contained, "graph_node_id": None},
    )
    assert ub.status_code == 200
    assert ub.json()["data"]["match_status"] == "contained"
    assert ub.json()["data"]["graph_node_id"] is None
