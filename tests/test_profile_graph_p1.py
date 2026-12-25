"""P1 个人学情档案 × 知识图谱联动回归测试（隔离数据目录）。"""

from __future__ import annotations

import os
import unittest
import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient

from api.app import app
from services import auth_service, student_feedback, teaching_data as td


def _login_headers(client: TestClient, username: str, password: str) -> dict:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return {"X-User-Token": resp.json()["data"]["token"]}


class TestProfileGraphP1(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(app)
        sfx = uuid.uuid4().hex[:8]
        self.pw = "Pass12345!"
        self.t1_name = f"p1_t1_{sfx}"
        self.t2_name = f"p1_t2_{sfx}"
        self.s1_name = f"p1_s1_{sfx}"
        self.s2_name = f"p1_s2_{sfx}"

        t1 = auth_service.register_user(self.t1_name, self.pw, "张老师")
        t2 = auth_service.register_user(self.t2_name, self.pw, "李老师")
        s1 = auth_service.register_user(self.s1_name, self.pw, "甲同学")
        s2 = auth_service.register_user(self.s2_name, self.pw, "乙同学")
        auth_service.grant_role(t1["id"], auth_service.ROLE_TEACHER, reason="test")
        auth_service.grant_role(t2["id"], auth_service.ROLE_TEACHER, reason="test")

        self.t1_id, self.t2_id = t1["id"], t2["id"]
        self.s1_id, self.s2_id = s1["id"], s2["id"]
        self.h_t1 = _login_headers(self.client, self.t1_name, self.pw)
        self.h_t2 = _login_headers(self.client, self.t2_name, self.pw)
        self.h_s1 = _login_headers(self.client, self.s1_name, self.pw)

        r_course = self.client.post(
            "/api/teacher/courses",
            headers=self.h_t1,
            json={"title": f"图谱联动课_{sfx}"},
        )
        self.assertEqual(r_course.status_code, 200, r_course.text)
        self.course_id = r_course.json()["data"]["id"]
        self.subject_id = r_course.json()["data"]["subject_id"]

        r_cls = self.client.post(
            f"/api/teacher/courses/{self.course_id}/classes",
            headers=self.h_t1,
            json={"name": "一班"},
        )
        self.assertEqual(r_cls.status_code, 200, r_cls.text)
        self.class_id = r_cls.json()["data"]["id"]
        self.join_code = r_cls.json()["data"]["join_code"]

        rj = self.client.post(
            "/api/student/courses/join",
            headers=self.h_s1,
            json={"code": self.join_code},
        )
        self.assertEqual(rj.status_code, 200, rj.text)

    def test_teacher_student_graph_auth_and_pretest_counts(self) -> None:
        # 记录一条现场补测（非正式成绩），验证图谱接口带出 practice_counts_by_kp
        td.create_live_pretest_record(
            course_id=self.course_id,
            class_id=self.class_id,
            student_id=self.s1_id,
            teacher_id=self.t1_id,
            knowledge_point_name="整式化简",
            judge_kind="mid_wrong",
            supports="先展开括号",
            follow_up="课后重做两道去括号练习",
        )

        # 未建图谱时应诚实返回 exists=False 且 200
        ok = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/graph",
            headers=self.h_t1,
        )
        self.assertEqual(ok.status_code, 200, ok.text)
        data = ok.json()["data"]
        self.assertFalse(data["exists"])
        self.assertEqual(data["class_id"], self.class_id)
        self.assertEqual(data["student_id"], self.s1_id)
        self.assertEqual(data["practice_counts_by_kp"].get("整式化简"), 1)

        # 有图谱时应正确透传节点叠加结果
        fake_overlay = {
            "exists": True,
            "subject_id": self.subject_id,
            "graph": {"nodes": [{"id": "n1", "label": "整式化简"}], "edges": []},
            "summary": {
                "total_nodes": 1, "covered_nodes": 1, "weak_count": 1,
                "developing_count": 0, "mastered_count": 0,
                "forgetting_count": 0, "unassessed_count": 0,
            },
            "root_causes": [],
            "recommended_chain": [],
        }
        with patch("services.graph_bridge.build_student_graph_overlay", return_value=fake_overlay):
            ok2 = self.client.get(
                f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/graph",
                headers=self.h_t1,
            )
            self.assertEqual(ok2.status_code, 200)
            self.assertTrue(ok2.json()["data"]["exists"])
            self.assertEqual(ok2.json()["data"]["graph"]["nodes"][0]["label"], "整式化简")

        # 权限隔离：学生本人/其他教师/非本班学生均不可访问该教师接口
        r_stu = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/graph",
            headers=self.h_s1,
        )
        self.assertEqual(r_stu.status_code, 403)

        r_other_teacher = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/graph",
            headers=self.h_t2,
        )
        self.assertEqual(r_other_teacher.status_code, 403)

        r_outsider = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s2_id}/graph",
            headers=self.h_t1,
        )
        self.assertIn(r_outsider.status_code, (403, 404))

    def test_student_feedback_includes_desensitized_pretest_only_for_self(self) -> None:
        td.create_live_pretest_record(
            course_id=self.course_id,
            class_id=self.class_id,
            student_id=self.s1_id,
            teacher_id=self.t1_id,
            knowledge_point_name="合并同类项",
            judge_kind="manual",
            supports="教师观察：符号容易抄反",
            follow_up="建议用下划线标记同类项",
        )
        td.create_live_pretest_record(
            course_id=self.course_id,
            class_id=self.class_id,
            student_id=self.s2_id,
            teacher_id=self.t1_id,
            knowledge_point_name="无关考点",
            judge_kind="manual",
            supports="不应泄露给 s1",
            follow_up="不应泄露给 s1",
        )

        s1_summary = student_feedback.get_student_feedback_summary(self.s1_id, self.subject_id, days=30)
        items = s1_summary.get("practice_pretest_feedback") or []
        self.assertEqual(len(items), 1)
        rec = items[0]
        self.assertEqual(rec["knowledge_point_name"], "合并同类项")
        self.assertEqual(rec["follow_up"], "建议用下划线标记同类项")
        self.assertFalse(rec["is_formal_score"])
        self.assertNotIn("teacher_id", rec)
        self.assertNotIn("created_by", rec)
        self.assertEqual(s1_summary.get("teacher_feedback"), [])

        # 确保未写入正式掌握度与作答（s1 仍无正式作答证据）
        self.assertEqual(s1_summary["summary"].get("total_points", 0), 0)


if __name__ == "__main__" and os.environ.get("EDU_DATA_DIR"):
    unittest.main()
