"""P4-01 Pillar 2 regression & security tests:
- GET /api/knowledge/{subject_id}/pages/status 学生端过滤 teacher_only（不泄露私有文件名/页数/进度）
- GET /api/knowledge/{subject_id}/pages/resolve 权威解析：
  - 区分 ready(pdf) / ready(page_index) / index_not_ready / deleted
  - 多文件同名隔离：m:<old_id> 删除后即使存在同名新文件也返回 deleted，绝不静默跳转
  - 跨课程同名文件按 subject_id 严格隔离
  - 授课教师 / 非本课教师 / 在班学生 / 外部学生四角色权限隔离
- 讲评方案生成 + 教材出处保留 + 发布定向补弱作业隔离回归
"""

from __future__ import annotations

import uuid
from unittest import mock

import fitz
from fastapi.testclient import TestClient

from api.app import app
from services import (
    auth_service,
    knowledge_service,
    mastery_service,
    page_index,
    quiz_service,
    teaching_data as td,
    teaching_service,
)


def _register_and_login(client: TestClient, username: str, display_name: str = "测试用户") -> tuple[str, dict]:
    reg = client.post(
        "/api/auth/register",
        json={"username": username, "password": "Password123!", "display_name": display_name},
    )
    assert reg.status_code == 200, reg.text
    uid = reg.json()["data"]["id"]
    lg = client.post("/api/auth/login", json={"username": username, "password": "Password123!"})
    assert lg.status_code == 200, lg.text
    return uid, {"X-User-Token": lg.json()["data"]["token"]}


def _make_pdf_bytes(lines: list[str]) -> bytes:
    doc = fitz.open()
    for text in lines:
        p = doc.new_page()
        p.insert_text((72, 72), text)
    raw = doc.tobytes()
    doc.close()
    return raw


def test_p4_pages_status_and_resolve_three_role_access_and_edge_cases():
    mastery_service._get_db().close()
    sfx = uuid.uuid4().hex[:8]
    with TestClient(app) as client:
        t1_id, h_t1 = _register_and_login(client, f"p4t_owner_{sfx}", "授课教师")
        t2_id, h_t2 = _register_and_login(client, f"p4t_other_{sfx}", "非本课教师")
        auth_service.grant_role(t1_id, auth_service.ROLE_TEACHER, reason="p4_test")
        auth_service.grant_role(t2_id, auth_service.ROLE_TEACHER, reason="p4_test")
        s1_id, h_s1 = _register_and_login(client, f"p4t_s1_{sfx}", "在班学生")
        s_out_id, h_out = _register_and_login(client, f"p4t_out_{sfx}", "外部学生")

        c1 = client.post("/api/teacher/courses", headers=h_t1, json={"title": f"课程1_{sfx}"}).json()["data"]
        c2 = client.post("/api/teacher/courses", headers=h_t1, json={"title": f"课程2_{sfx}"}).json()["data"]
        cls1 = client.post(f"/api/teacher/courses/{c1['id']}/classes", headers=h_t1, json={"name": "1班"}).json()["data"]
        assert client.post("/api/student/courses/join", headers=h_s1, json={"code": cls1["join_code"]}).status_code == 200

        sub1 = c1["subject_id"]
        sub2 = c2["subject_id"]

        pub_name = f"public_{sfx}.pdf"
        priv_name = f"secret_teacher_{sfx}.pdf"
        pptx_name = f"unindexed_{sfx}.pptx"
        same_name = f"shared_{sfx}.pdf"

        # 上传两份 PDF（一公一私）到课程 1，一份同名但页数不同的 PDF 到课程 2，一份未建页 PPTX 到课程 1
        with mock.patch.object(knowledge_service, "rebuild_subject_knowledge", return_value={"ok": True}):
            m_pub = teaching_service.upload_material(
                t1_id, c1["id"], _make_pdf_bytes(["Public P1", "Public P2"]), pub_name, visibility="students",
            )
            m_priv = teaching_service.upload_material(
                t1_id, c1["id"], _make_pdf_bytes(["Teacher Secret P1"]), priv_name, visibility="teacher_only",
            )
            teaching_service.upload_material(
                t1_id, c1["id"], b"fake-pptx-bytes", pptx_name, visibility="students",
            )
            m_same_old = teaching_service.upload_material(
                t1_id, c1["id"], _make_pdf_bytes(["Course1 Old P1", "Course1 Old P2"]), same_name, visibility="students",
            )
            teaching_service.upload_material(
                t1_id, c2["id"], _make_pdf_bytes(["Course2 P1", "Course2 P2", "Course2 P3"]), same_name, visibility="students",
            )

        # 为课程 1 的两份 PDF 与课程 2 的同名 PDF 建立页面索引（绕开损坏 fake pptx）
        page_index.build_document_page_index(
            sub1, knowledge_service.get_subject_document_path(sub1, pub_name), material_id=m_pub["id"],
        )
        page_index.build_document_page_index(
            sub1, knowledge_service.get_subject_document_path(sub1, priv_name), material_id=m_priv["id"],
        )
        page_index.build_document_page_index(
            sub2, knowledge_service.get_subject_document_path(sub2, same_name),
        )

        # ---- 1) /pages/status 三角色隔离：学生绝不看到 teacher_only 文件名与页数 ----
        st_teacher = client.get(f"/api/knowledge/{sub1}/pages/status", headers=h_t1)
        assert st_teacher.status_code == 200
        t_names = {d["file_name"] for d in st_teacher.json()["data"]["document_details"]}
        assert pub_name in t_names and priv_name in t_names

        st_student = client.get(f"/api/knowledge/{sub1}/pages/status", headers=h_s1)
        assert st_student.status_code == 200
        s_data = st_student.json()["data"]
        s_names = {d["file_name"] for d in s_data["document_details"]}
        assert pub_name in s_names
        assert priv_name not in s_names
        assert s_data["documents"] == 1
        assert s_data["pages"] == 2

        assert client.get(f"/api/knowledge/{sub1}/pages/status", headers=h_t2).status_code == 403
        assert client.get(f"/api/knowledge/{sub1}/pages/status", headers=h_out).status_code == 403

        # ---- 2) /pages/resolve 三角色权限与状态区分 ----
        # 授课教师解析公开与私有 PDF → ready / pdf
        r_t_priv = client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_t1,
            params={"doc_id": f"m:{m_priv['id']}", "file_name": priv_name, "page": 1},
        )
        assert r_t_priv.status_code == 200
        assert r_t_priv.json()["data"]["status"] == "ready"
        assert r_t_priv.json()["data"]["mode"] == "pdf"
        assert r_t_priv.json()["data"]["total_pages"] == 1

        # 学生解析 teacher_only（无论用 f: 还是 m:）→ 403
        assert client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_s1,
            params={"doc_id": f"f:{priv_name}", "file_name": priv_name},
        ).status_code == 403
        assert client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_s1,
            params={"doc_id": f"m:{m_priv['id']}"},
        ).status_code == 403
        # 非本课教师 & 外部学生 → 403
        assert client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_t2,
            params={"doc_id": f"f:{pub_name}"},
        ).status_code == 403
        assert client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_out,
            params={"doc_id": f"f:{pub_name}"},
        ).status_code == 403

        # 授课教师解析未建页 PPTX → index_not_ready（明确不是 deleted）
        r_pptx = client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_t1,
            params={"doc_id": f"f:{pptx_name}", "file_name": pptx_name},
        )
        assert r_pptx.status_code == 200
        assert r_pptx.json()["data"]["status"] == "index_not_ready"

        # 跨课程同名文件按 subject_id 隔离（课程 2 有 3 页，课程 1 旧版 2 页）
        r_c2 = client.get(
            f"/api/knowledge/{sub2}/pages/resolve",
            headers=h_t1,
            params={"doc_id": f"f:{same_name}"},
        )
        assert r_c2.status_code == 200
        assert r_c2.json()["data"]["total_pages"] == 3

        # ---- 3) 同课删除旧 material 后上传同名新文件：旧 m:<old_id> 必须返回 deleted，绝不静默跳去新文件 ----
        old_mat_id = m_same_old["id"]
        with mock.patch.object(knowledge_service, "rebuild_subject_knowledge", return_value={"ok": True}):
            teaching_service.delete_material(t1_id, c1["id"], old_mat_id)
            m_same_new = teaching_service.upload_material(
                t1_id, c1["id"], _make_pdf_bytes(["Course1 New Only 1 Page"]), same_name, visibility="students",
            )
        assert m_same_new["id"] != old_mat_id

        r_old_ref = client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_t1,
            params={"doc_id": f"m:{old_mat_id}", "file_name": same_name},
        )
        assert r_old_ref.status_code == 200
        assert r_old_ref.json()["data"]["status"] == "deleted"

        # 新 m:<new_id>（即使不带 file_name）可准确解析到新文件
        r_new_ref = client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_t1,
            params={"doc_id": f"m:{m_same_new['id']}"},
        )
        assert r_new_ref.status_code == 200
        assert r_new_ref.json()["data"]["status"] == "ready"
        assert r_new_ref.json()["data"]["file_name"] == same_name

        # ---- 4) 删除资料后 /pages/resolve 返回 deleted，/documents/{fn}/pages 报"已删除或不存在"而非"请先建立索引" ----
        ghost_name = f"deleted_{sfx}.pdf"
        r_del = client.get(
            f"/api/knowledge/{sub1}/pages/resolve",
            headers=h_t1,
            params={"doc_id": f"f:{ghost_name}", "file_name": ghost_name},
        )
        assert r_del.status_code == 200
        assert r_del.json()["data"]["status"] == "deleted"

        r_pages_del = client.get(
            f"/api/knowledge/{sub1}/documents/{ghost_name}/pages",
            headers=h_t1,
        )
        assert r_pages_del.status_code == 404
        assert "删除" in r_pages_del.json()["detail"] or "不存在" in r_pages_del.json()["detail"]

        # ---- 5) 题库与讲评接口三角色权限隔离 + 覆盖上传清除旧 page_index ----
        assert client.get(f"/api/teacher/courses/{c1['id']}/questions", headers=h_t2).status_code == 403
        assert client.get(f"/api/teacher/courses/{c1['id']}/questions", headers=h_s1).status_code == 403
        assert client.get(f"/api/teacher/classes/{cls1['id']}/review-plans", headers=h_t2).status_code == 403
        assert client.get(f"/api/teacher/classes/{cls1['id']}/review-plans", headers=h_s1).status_code == 403

        # 覆盖上传 pub_name 后，旧 2 页 page_index 已被失效清空（避免展示旧版课件页图）
        with mock.patch.object(knowledge_service, "rebuild_subject_knowledge", return_value={"ok": True}):
            teaching_service.upload_material(
                t1_id, c1["id"], _make_pdf_bytes(["Replaced P1"]), pub_name, visibility="students",
            )
        assert page_index.list_document_pages(sub1, f"f:{pub_name}")["pages"] == []
        # 并且 td.get_material 仍保留稳定 ID
        assert td.get_material(m_pub["id"]) is not None


def test_p4_review_plan_textbook_source_and_targeted_remedial_publish():
    mastery_service._get_db().close()
    sfx = uuid.uuid4().hex[:8]
    with TestClient(app) as client:
        t_id, h_t = _register_and_login(client, f"p4rp_t_{sfx}", "讲评老师")
        auth_service.grant_role(t_id, auth_service.ROLE_TEACHER, reason="p4_test")
        s1_id, h_s1 = _register_and_login(client, f"p4rp_s1_{sfx}", "失分生")
        s2_id, h_s2 = _register_and_login(client, f"p4rp_s2_{sfx}", "已掌握生")

        course = client.post("/api/teacher/courses", headers=h_t, json={"title": f"代数_{sfx}"}).json()["data"]
        cls = client.post(f"/api/teacher/courses/{course['id']}/classes", headers=h_t, json={"name": "一班"}).json()["data"]
        assert client.post("/api/student/courses/join", headers=h_s1, json={"code": cls["join_code"]}).status_code == 200
        assert client.post("/api/student/courses/join", headers=h_s2, json={"code": cls["join_code"]}).status_code == 200

        sub_id = course["subject_id"]
        tb_src = {
            "doc_id": f"f:algebra_{sfx}.pdf",
            "file_name": f"algebra_{sfx}.pdf",
            "page": 1,
            "display_page": 2,
            "snippet": "合并同类项法则",
        }
        q = quiz_service.persist_questions(sub_id, "合并同类项", [{
            "type": "single_choice",
            "question": f"讲评原题_{sfx}: 2a + 3a = ?",
            "options": ["5a", "6a"],
            "answer": "A",
            "explanation": "系数相加得 5a",
            "textbook_source": tb_src,
        }])[0]["id"]

        # s1 答错，s2 答对
        assert client.post("/api/tutor/practice/answer", headers=h_s1, json={
            "subject_id": sub_id, "question_id": q, "answer": "B", "client_token": f"rp-s1-{sfx}",
        }).status_code == 200
        assert client.post("/api/tutor/practice/answer", headers=h_s2, json={
            "subject_id": sub_id, "question_id": q, "answer": "A", "client_token": f"rp-s2-{sfx}",
        }).status_code == 200

        # 生成讲评方案 → 优先讲评包含教材出处（0 基 page=1, 1 基 display_page=2）
        gen = client.post(f"/api/teacher/classes/{cls['id']}/review-plans", headers=h_t, json={
            "strategy": "common",
            "budget": 3,
            "days": 30,
            "include_live_pretest": True,
        })
        assert gen.status_code == 200, gen.text
        plan_rec = gen.json()["data"]
        priority_items = plan_rec["plan"]["priority_items"]
        assert len(priority_items) >= 1
        hit = next(it for it in priority_items if it["question_id"] == q)
        assert hit["textbook_source"]["file_name"] == f"algebra_{sfx}.pdf"
        assert hit["textbook_source"]["page"] == 1
        assert hit["textbook_source"]["display_page"] == 2

        # 一键发布为定向补弱作业（仅 s1）
        pub = client.post(f"/api/teacher/review-plans/{plan_rec['id']}/publish", headers=h_t, json={
            "title": f"补弱巩固_{sfx}",
            "target_student_ids": [s1_id],
            "estimated_minutes": 15,
        })
        assert pub.status_code == 200, pub.text
        asg_id = pub.json()["data"]["assignment"]["id"]

        # s1 收到且 purpose=remedial, targeted=True；s2 不可见
        s1_list = client.get("/api/student/assignments", headers=h_s1).json()["data"]["assignments"]
        s1_hit = next((a for a in s1_list if a["id"] == asg_id), None)
        assert s1_hit is not None
        assert s1_hit["purpose"] == "remedial"
        assert s1_hit["targeted"] is True

        s2_list = client.get("/api/student/assignments", headers=h_s2).json()["data"]["assignments"]
        assert all(a["id"] != asg_id for a in s2_list)
        assert client.get(f"/api/student/assignments/{asg_id}", headers=h_s2).status_code == 403
