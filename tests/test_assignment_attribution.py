"""
作业作答归属回归测试（2026-12-20 工程质量治理）

锁定本轮确认的归属缺陷修复：作业只统计 source_task_id 属于本作业任务的作答。
A 同一题用于两次作业，第一次答案不得计入第二次
B 自主练习（无任务）不得计入教师作业
C 错题重做不得改写历史作业结果
D 教师改判必须回流到作业视图
E 未作答/练习代答的作业不得标记完成
F 同课程不同班（共学科）作答互不影响
G 迟入班学生入班即补建任务；存量迟入班打开作业时自愈
H 发布幂等、统计口径与真实记录一致

全部走真实服务路径（与 test_teacher_module 同夹具），数据完全隔离。
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tests.fixtures_isolated import IsolatedDataTestCase


class AttributionBase(IsolatedDataTestCase):
    SUBJECTS = ("数据结构",)

    def setUp(self):
        super().setUp()
        from services import (auth_service, teaching_service, teaching_data,
                              quiz_service, learning_service, assignment_service)
        self.auth = auth_service
        self.ts = teaching_service
        self.td = teaching_data
        self.quiz = quiz_service
        self.learning = learning_service
        self.asg = assignment_service
        self.teacher = self._new_user("attr_teacher", teacher=True)
        self.s1 = self._new_user("attr_stu1")
        self.s2 = self._new_user("attr_stu2")

    def _new_user(self, name, teacher=False):
        u = self.auth.register_user(name, "test-pass-123")
        if teacher:
            self.auth.grant_role(u["id"], self.auth.ROLE_TEACHER)
        return u["id"]

    def make_course_class(self, title="归属测试课"):
        course = self.ts.create_course(self.teacher, title, "测试")
        klass = self.ts.create_class(self.teacher, course["id"], "一班")
        return course, klass

    def make_questions(self, course, n=1):
        qs = self.quiz.persist_questions(
            subject_id=course["subject_id"], knowledge_point_name="二叉树遍历",
            questions=[{"type": "single_choice", "question": f"前序遍历第{i+1}题？",
                        "options": ["根左右", "左根右"], "answer": "根左右",
                        "explanation": "前序：根左右"} for i in range(n)],
            source="test")
        return [q["id"] for q in qs]

    def make_assignment(self, course, klass, qids, title="遍历练习"):
        a = self.td.create_assignment(
            course["id"], klass["id"], course["subject_id"], self.teacher,
            title=title, due_date="2026-12-31", question_ids=qids)
        self.asg.publish(self.teacher, a["id"])
        return self.td.get_assignment(a["id"])

    def task_of(self, uid, assignment_id):
        tasks = self.learning.find_teacher_tasks(uid, assignment_id)
        assert tasks, f"学生 {uid} 应有作业 {assignment_id} 的任务"
        return tasks[0]["id"]

    def answer(self, uid, qid, correct=True, token=None, task=None):
        q = self.quiz.get_question_public(qid)
        opt = q["options"][0 if correct else 1]["id"]
        return self.quiz.submit_attempt(
            uid, qid, opt, client_token=token or f"attr-{uid}-{qid}-{task}-{correct}",
            source_task_id=task)

    def attempt_id_of(self, uid, qid, task):
        conn = self.quiz._get_db()
        try:
            row = conn.execute(
                "SELECT id FROM quiz_attempts WHERE user_id=? AND question_id=? "
                " AND source_task_id=? ORDER BY attempt_no DESC", (uid, qid, task)).fetchone()
            return row["id"] if row else None
        finally:
            conn.close()

    def stats_of(self, course, assignment_id):
        items = self.asg.list_teacher_assignments(self.teacher, course["id"])
        return next(a for a in items if a["id"] == assignment_id)["publish_stats"]


class TestAssignmentAttribution(AttributionBase):

    def test_A_same_question_two_assignments_no_leak(self):
        course, klass = self.make_course_class()
        self.td.add_member(klass["id"], course["id"], self.s1)
        qid = self.make_questions(course)[0]
        a1 = self.make_assignment(course, klass, [qid], "第一次作业")
        t1 = self.task_of(self.s1, a1["id"])
        self.answer(self.s1, qid, task=t1)

        a2 = self.make_assignment(course, klass, [qid], "第二次作业")
        t2 = self.task_of(self.s1, a2["id"])
        self.assertNotEqual(t1, t2)

        d2 = self.asg.assignment_for_student(self.s1, a2["id"])
        self.assertEqual(d2["results"], {}, "第一次作业的答案不得计入第二次作业")
        listed = {a["id"]: a for a in self.asg.list_student_assignments(self.s1)}
        self.assertEqual(listed[a2["id"]]["submitted"], 0)
        self.assertEqual(listed[a1["id"]]["submitted"], 1)
        from services.teaching_data import TeachingError
        with self.assertRaises(TeachingError):
            self.asg.complete_assignment_task(self.s1, a2["id"])
        self.assertEqual(self.stats_of(course, a2["id"])["answered_student_count"], 0)
        self.assertEqual(self.stats_of(course, a1["id"])["answered_student_count"], 1)
        self.assertEqual(self.asg.complete_assignment_task(self.s1, a1["id"])["completed_tasks"], 1)

    def test_B_practice_not_counted_into_assignment(self):
        course, klass = self.make_course_class()
        self.td.add_member(klass["id"], course["id"], self.s1)
        qid = self.make_questions(course)[0]
        a = self.make_assignment(course, klass, [qid])
        self.answer(self.s1, qid, task=None)   # 自主练习，无任务
        d = self.asg.assignment_for_student(self.s1, a["id"])
        self.assertEqual(d["results"], {}, "自主练习不得计入教师作业")
        from services.teaching_data import TeachingError
        with self.assertRaises(TeachingError):
            self.asg.complete_assignment_task(self.s1, a["id"])
        self.assertEqual(self.stats_of(course, a["id"])["answered_student_count"], 0)
        # 之后在作业内真实作答 → 正常计入并可完成
        t = self.task_of(self.s1, a["id"])
        self.answer(self.s1, qid, task=t, token="in-assignment")
        self.assertEqual(len(self.asg.assignment_for_student(self.s1, a["id"])["results"]), 1)
        self.assertEqual(self.asg.complete_assignment_task(self.s1, a["id"])["completed_tasks"], 1)

    def test_C_review_redo_keeps_assignment_result(self):
        course, klass = self.make_course_class()
        self.td.add_member(klass["id"], course["id"], self.s1)
        qid = self.make_questions(course)[0]
        a = self.make_assignment(course, klass, [qid])
        t = self.task_of(self.s1, a["id"])
        self.answer(self.s1, qid, correct=False, task=t)
        before = self.asg.assignment_for_student(self.s1, a["id"])["results"][qid]
        self.assertFalse(before["is_correct"])
        # 错题重做（复习入口，不带作业任务）答对
        self.answer(self.s1, qid, correct=True, task=None, token="redo-1")
        after = self.asg.assignment_for_student(self.s1, a["id"])["results"][qid]
        self.assertFalse(after["is_correct"], "错题重做不得改写历史作业结果")
        self.assertEqual(after["attempt_no"], before["attempt_no"])

    def test_D_teacher_regrade_flows_into_assignment(self):
        from services import teacher_grading
        course, klass = self.make_course_class()
        self.td.add_member(klass["id"], course["id"], self.s1)
        qid = self.make_questions(course)[0]
        a = self.make_assignment(course, klass, [qid])
        t = self.task_of(self.s1, a["id"])
        self.answer(self.s1, qid, correct=False, task=t)
        att = self.attempt_id_of(self.s1, qid, t)
        self.assertIsNotNone(att)
        teacher_grading.regrade_attempt(self.teacher, klass["id"], att, True, "思路正确，选项笔误")
        r = self.asg.assignment_for_student(self.s1, a["id"])["results"][qid]
        self.assertTrue(r.get("teacher_regraded"))
        self.assertTrue(r["is_correct"], "改判后的生效判定必须回流到作业视图")
        self.assertEqual(r["teacher_reason"], "思路正确，选项笔误")
        self.assertFalse(r["orig_is_correct"])

    def test_E_partial_answers_cannot_complete(self):
        course, klass = self.make_course_class()
        self.td.add_member(klass["id"], course["id"], self.s1)
        qids = self.make_questions(course, 2)
        a = self.make_assignment(course, klass, qids)
        t = self.task_of(self.s1, a["id"])
        from services.teaching_data import TeachingError
        with self.assertRaises(TeachingError):
            self.asg.complete_assignment_task(self.s1, a["id"])
        self.answer(self.s1, qids[0], task=t)
        with self.assertRaises(TeachingError) as ctx:
            self.asg.complete_assignment_task(self.s1, a["id"])
        self.assertIn("1", str(ctx.exception))
        self.answer(self.s1, qids[1], task=t, token="second-q")
        self.assertEqual(self.asg.complete_assignment_task(self.s1, a["id"])["completed_tasks"], 1)

    def test_F_cross_class_isolation(self):
        course, klass1 = self.make_course_class()
        klass2 = self.ts.create_class(self.teacher, course["id"], "二班")
        self.td.add_member(klass1["id"], course["id"], self.s1)
        self.td.add_member(klass2["id"], course["id"], self.s2)
        qid = self.make_questions(course)[0]
        a1 = self.make_assignment(course, klass1, [qid], "一班作业")
        a2 = self.make_assignment(course, klass2, [qid], "二班作业")
        self.answer(self.s1, qid, task=self.task_of(self.s1, a1["id"]))
        self.assertEqual(self.asg.assignment_for_student(self.s2, a2["id"])["results"], {})
        self.assertEqual(self.stats_of(course, a2["id"])["answered_student_count"], 0)
        self.assertEqual(self.stats_of(course, a1["id"])["answered_student_count"], 1)
        # 同一学生同时在两个班：一班的答案不得计入二班作业
        self.td.add_member(klass2["id"], course["id"], self.s1)
        d = self.asg.assignment_for_student(self.s1, a2["id"])
        self.assertEqual(d["results"], {})

    def test_G_late_join_gets_tasks_and_can_complete(self):
        course, klass = self.make_course_class()
        self.td.add_member(klass["id"], course["id"], self.s1)
        qid = self.make_questions(course)[0]
        a = self.make_assignment(course, klass, [qid])
        # s2 发布时不在班；之后走真实入班流程
        self.assertEqual(self.learning.find_teacher_tasks(self.s2, a["id"]), [])
        self.ts.join_class_by_code(self.s2, klass["join_code"])
        t2 = self.task_of(self.s2, a["id"])   # 入班即补建
        self.answer(self.s2, qid, task=t2)
        self.assertEqual(self.asg.complete_assignment_task(self.s2, a["id"])["completed_tasks"], 1)
        self.assertEqual(self.stats_of(course, a["id"])["task_completed_count"], 1)

    def test_G2_legacy_late_joiner_self_heals_on_open(self):
        course, klass = self.make_course_class()
        self.td.add_member(klass["id"], course["id"], self.s1)
        qid = self.make_questions(course)[0]
        a = self.make_assignment(course, klass, [qid])
        # 模拟存量迟入班（绕过入班补建钩子，如修复上线前的数据）
        self.td.add_member(klass["id"], course["id"], self.s2)
        self.assertEqual(self.learning.find_teacher_tasks(self.s2, a["id"]), [])
        d = self.asg.assignment_for_student(self.s2, a["id"])
        self.assertEqual(len(d["my_tasks"]), 1, "打开作业时应自愈补建任务")
        t2 = d["my_tasks"][0]["id"]
        self.answer(self.s2, qid, task=t2)
        self.assertEqual(self.asg.complete_assignment_task(self.s2, a["id"])["completed_tasks"], 1)

    def test_H_publish_idempotent_stats_consistent(self):
        course, klass = self.make_course_class()
        self.td.add_member(klass["id"], course["id"], self.s1)
        self.td.add_member(klass["id"], course["id"], self.s2)
        qid = self.make_questions(course)[0]
        a = self.make_assignment(course, klass, [qid])
        again = self.asg.publish(self.teacher, a["id"])
        self.assertTrue(again["already_published"])
        self.assertEqual(len(self.learning.find_teacher_tasks(self.s1, a["id"])), 1)
        for uid in (self.s1, self.s2):
            t = self.task_of(uid, a["id"])
            self.answer(uid, qid, task=t)
            self.asg.complete_assignment_task(uid, a["id"])
        st = self.stats_of(course, a["id"])
        self.assertEqual(st["student_count"], 2)
        self.assertEqual(st["answered_student_count"], 2)
        self.assertEqual(st["task_completed_count"], 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
