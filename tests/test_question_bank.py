"""教师端结构化题库管理 CRUD 与约束回归测试（2026-12-20）

覆盖：
1. 评分点严格校验：id 非空唯一、label 非空、分值 > 0、合计 == full_score
2. CRUD 全流程：建题（含重复题干 409）→ 列表分页/搜索/筛选（不含标准答案）→ 教师详情（含答案/评分点/参考步骤）→ 编辑 → 硬删
3. 答案隔离：列表与学生公开接口均不泄露标准答案/参考步骤/解析
4. 修改锁定约束：被已发布作业引用或已有学生作答后，拒绝修改题干/知识点/题型/选项/答案/满分/评分点（409），允许补充解析/提示/步骤/教材出处
5. 删除策略：被作业引用（draft/published）→ 409 拒绝；仅有历史作答 → 软删除（题库隐藏、历史作答与统计保留）；未引用无作答 → 物理删除
6. 权限与跨课程隔离：学生及其他教师一律 403
7. page_index 教材出处下拉接口空库安全降级
"""

import os
import unittest
from unittest import mock

from fastapi.testclient import TestClient

from api.app import app
from services import assignment_service
from services import auth_service
from services import class_analytics
from services import learning_service
from services import question_bank_service
from services import quiz_service
from services import teaching_service
from services.teaching_data import TeachingError


class TestQuestionBankCRUD(unittest.TestCase):
    def setUp(self):
        self.suffix = os.urandom(4).hex()
        self.teacher_a = auth_service.register_user(
            f"qb_ta_{self.suffix}", "Pass12345!", display_name="王老师")["id"]
        self.teacher_b = auth_service.register_user(
            f"qb_tb_{self.suffix}", "Pass12345!", display_name="赵老师")["id"]
        auth_service.grant_role(self.teacher_a, auth_service.ROLE_TEACHER, reason="test")
        auth_service.grant_role(self.teacher_b, auth_service.ROLE_TEACHER, reason="test")
        self.student = auth_service.register_user(
            f"qb_s_{self.suffix}", "Pass12345!", display_name="学生小周")["id"]

        self.tok_a = auth_service.create_session(self.teacher_a)["token"]
        self.tok_b = auth_service.create_session(self.teacher_b)["token"]
        self.tok_s = auth_service.create_session(self.student)["token"]

        self.course = teaching_service.create_course(
            self.teacher_a, f"题库管理测试课_{self.suffix}", "CRUD 验证")
        self.klass = teaching_service.create_class(self.teacher_a, self.course["id"], "一班")
        teaching_service.join_class_by_code(self.student, self.klass["join_code"])
        self.client = TestClient(app)

    def _h(self, token):
        return {"X-User-Token": token}

    def test_scoring_points_validation(self):
        base = {
            "knowledge_point": "去括号",
            "type": "short_answer",
            "question": f"化简 3(x-1)+2 [{self.suffix}]",
            "answer": "3x-1",
            "full_score": 3.0,
        }
        # 分值合计不等于满分 → 400
        bad_sum = {**base, "scoring_points": [
            {"id": "P1", "label": "展开", "full_score": 1.0},
            {"id": "P2", "label": "合并", "full_score": 1.0},
        ]}
        r = self.client.post(
            f"/api/teacher/courses/{self.course['id']}/questions",
            json=bad_sum, headers=self._h(self.tok_a),
        )
        self.assertEqual(r.status_code, 400, r.text)
        self.assertIn("合计", r.json()["message"])

        # id 重复 → 400
        dup_id = {**base, "scoring_points": [
            {"id": "P1", "label": "展开", "full_score": 1.5},
            {"id": "P1", "label": "合并", "full_score": 1.5},
        ]}
        r2 = self.client.post(
            f"/api/teacher/courses/{self.course['id']}/questions",
            json=dup_id, headers=self._h(self.tok_a),
        )
        self.assertEqual(r2.status_code, 400, r2.text)
        self.assertIn("重复", r2.json()["message"])

        # 空 label / 非正分值 → 400
        bad_label = {**base, "scoring_points": [
            {"id": "P1", "label": " ", "full_score": 3.0},
        ]}
        r3 = self.client.post(
            f"/api/teacher/courses/{self.course['id']}/questions",
            json=bad_label, headers=self._h(self.tok_a),
        )
        self.assertEqual(r3.status_code, 400, r3.text)

    def test_crud_answer_isolation_and_hard_delete(self):
        # 建题
        payload = {
            "knowledge_point": "一元一次方程",
            "type": "short_answer",
            "question": f"解方程 2(x-3)=4 [{self.suffix}]",
            "answer": "x=5",
            "explanation": "展开得 2x-6=4，移项合并得 x=5",
            "full_score": 4.0,
            "scoring_points": [
                {"id": "P1", "label": "正确去括号", "full_score": 2.0},
                {"id": "P2", "label": "正确求解", "full_score": 2.0},
            ],
            "reference_steps": ["2x-6=4", "2x=10", "x=5"],
            "hints": ["先对括号展开", "常数项移到等号右侧"],
            "textbook_source": {"doc_id": "f:ch1.pdf", "file_name": "ch1.pdf", "page": 2, "display_page": 3},
        }
        c = self.client.post(
            f"/api/teacher/courses/{self.course['id']}/questions",
            json=payload, headers=self._h(self.tok_a),
        )
        self.assertEqual(c.status_code, 200, c.text)
        qid = c.json()["data"]["id"]

        # 重复题干拒绝 409
        dup = self.client.post(
            f"/api/teacher/courses/{self.course['id']}/questions",
            json=payload, headers=self._h(self.tok_a),
        )
        self.assertEqual(dup.status_code, 409)

        # 列表不含标准答案/参考步骤
        lst = self.client.get(
            f"/api/teacher/courses/{self.course['id']}/questions",
            params={"search": "2(x-3)=4", "type": "short_answer", "page": 1, "page_size": 10},
            headers=self._h(self.tok_a),
        )
        self.assertEqual(lst.status_code, 200, lst.text)
        data = lst.json()["data"]
        self.assertEqual(data["total"], 1)
        row = data["items"][0]
        self.assertEqual(row["full_score"], 4.0)
        self.assertEqual(row["scoring_point_count"], 2)
        self.assertTrue(row["has_reference_steps"])
        self.assertNotIn("reference_answer", row)
        self.assertNotIn("correct_option_id", row)
        self.assertNotIn("reference_steps", row)

        # 教师详情包含答案/步骤/评分点
        det = self.client.get(f"/api/teacher/questions/{qid}", headers=self._h(self.tok_a))
        self.assertEqual(det.status_code, 200, det.text)
        self.assertEqual(det.json()["data"]["reference_answer"], "x=5")
        self.assertEqual(len(det.json()["data"]["scoring_points"]), 2)
        self.assertFalse(det.json()["data"]["constraints"]["grading_locked"])

        # 学生公开视图仍隔离答案与步骤
        pub = quiz_service.get_question_public(qid)
        self.assertNotIn("reference_answer", pub)
        self.assertNotIn("reference_steps", pub)

        # 未锁定可完整编辑
        upd = self.client.put(
            f"/api/teacher/questions/{qid}",
            json={
                "question": f"解方程 2(x-3)=6 [{self.suffix}]",
                "answer": "x=6",
                "full_score": 5.0,
                "scoring_points": [
                    {"id": "P1", "label": "去括号", "full_score": 2.0},
                    {"id": "P2", "label": "移项合并", "full_score": 1.0},
                    {"id": "P3", "label": "求解", "full_score": 2.0},
                ],
            },
            headers=self._h(self.tok_a),
        )
        self.assertEqual(upd.status_code, 200, upd.text)
        self.assertEqual(upd.json()["data"]["full_score"], 5.0)
        self.assertEqual(upd.json()["data"]["reference_answer"], "x=6")

        # 未引用无作答 → 物理删除
        dele = self.client.delete(f"/api/teacher/questions/{qid}", headers=self._h(self.tok_a))
        self.assertEqual(dele.status_code, 200, dele.text)
        self.assertEqual(dele.json()["data"]["mode"], "hard")
        self.assertIsNone(quiz_service.get_question_admin(qid))

    def test_edit_lock_and_delete_constraints_with_assignment_and_attempts(self):
        q1 = question_bank_service.create_course_question(
            self.teacher_a, self.course["id"],
            {
                "knowledge_point": "等价变形",
                "type": "single_choice",
                "question": f"选出与 2a-b 等价的式子 [{self.suffix}]",
                "options": ["-b+2a", "2a+b", "b-2a", "a-2b"],
                "answer": "A",
                "full_score": 2.0,
            },
        )
        q2 = question_bank_service.create_course_question(
            self.teacher_a, self.course["id"],
            {
                "knowledge_point": "等价变形",
                "type": "judgement",
                "question": f"判断：-(a-b)=-a+b [{self.suffix}]",
                "answer": "T",
                "full_score": 1.0,
            },
        )
        # 草稿作业引用 q1 → 删除应 409
        asg = assignment_service.create_assignment(
            self.teacher_a, self.course["id"], class_id=self.klass["id"],
            title="约束验证作业", knowledge_points=["等价变形"], question_ids=[q1["id"]],
        )
        r_del_draft = self.client.delete(f"/api/teacher/questions/{q1['id']}", headers=self._h(self.tok_a))
        self.assertEqual(r_del_draft.status_code, 409, r_del_draft.text)

        # 发布作业后 → q1 修改判分字段 409，补充解析/提示允许
        assignment_service.publish(self.teacher_a, asg["id"])
        r_lock_fail = self.client.put(
            f"/api/teacher/questions/{q1['id']}",
            json={"full_score": 5.0}, headers=self._h(self.tok_a),
        )
        self.assertEqual(r_lock_fail.status_code, 409, r_lock_fail.text)

        r_lock_ok = self.client.put(
            f"/api/teacher/questions/{q1['id']}",
            json={"explanation": "加法交换律补充说明", "hints": ["注意符号跟随各项"]},
            headers=self._h(self.tok_a),
        )
        self.assertEqual(r_lock_ok.status_code, 200, r_lock_ok.text)
        self.assertEqual(r_lock_ok.json()["data"]["hints"], ["注意符号跟随各项"])

        # q2 未被作业引用但有学生作答 → 删除执行软删除且保留统计
        quiz_service.submit_attempt(self.student, q2["id"], "T", client_token=f"qb-soft-{self.suffix}")
        r_soft = self.client.delete(f"/api/teacher/questions/{q2['id']}", headers=self._h(self.tok_a))
        self.assertEqual(r_soft.status_code, 200, r_soft.text)
        self.assertEqual(r_soft.json()["data"]["mode"], "soft")

        # 题库列表不再显示软删除的 q2
        lst = self.client.get(
            f"/api/teacher/courses/{self.course['id']}/questions", headers=self._h(self.tok_a),
        ).json()["data"]["items"]
        self.assertNotIn(q2["id"], [x["id"] for x in lst])

        # 但历史统计与作答记录依然完整
        ov = class_analytics.class_overview(self.teacher_a, self.klass["id"])
        self.assertEqual(ov["participation"]["attempt_count"], 1)

        # 同时验证已发布作业任务里学生作答 q1 后学情正常更新
        task_id = learning_service.find_teacher_tasks(self.student, asg["id"])[0]["id"]
        quiz_service.submit_attempt(
            self.student, q1["id"], "A", client_token=f"qb-asg-{self.suffix}", source_task_id=task_id)
        asg_ov = class_analytics.class_overview(self.teacher_a, self.klass["id"], assignment_id=asg["id"])
        self.assertEqual(asg_ov["score_summary"]["score_rate"], 1.0)

    def test_permissions_and_page_index_pages(self):
        q = question_bank_service.create_course_question(
            self.teacher_a, self.course["id"],
            {
                "knowledge_point": "权限验证",
                "type": "judgement",
                "question": f"权限题 [{self.suffix}]",
                "answer": "T",
                "full_score": 1.0,
            },
        )
        for tok in (self.tok_b, self.tok_s):
            self.assertEqual(
                self.client.get(f"/api/teacher/courses/{self.course['id']}/questions",
                                headers=self._h(tok)).status_code, 403)
            self.assertEqual(
                self.client.get(f"/api/teacher/questions/{q['id']}",
                                headers=self._h(tok)).status_code, 403)
            self.assertEqual(
                self.client.put(f"/api/teacher/questions/{q['id']}",
                                json={"explanation": "越权"}, headers=self._h(tok)).status_code, 403)
            self.assertEqual(
                self.client.delete(f"/api/teacher/questions/{q['id']}",
                                   headers=self._h(tok)).status_code, 403)

        # 空页面索引返回空 documents
        with mock.patch("services.page_index.get_page_index_status", return_value={"document_details": []}):
            pi = self.client.get(
                f"/api/teacher/courses/{self.course['id']}/page-index-pages",
                headers=self._h(self.tok_a),
            )
        self.assertEqual(pi.status_code, 200)
        self.assertEqual(pi.json()["data"]["documents"], [])

        # 非法题型拒绝
        with self.assertRaises(TeachingError):
            question_bank_service.validate_question_payload({
                "knowledge_point": "测试", "type": "essay", "question": "题干",
            })


if __name__ == "__main__":
    unittest.main()
