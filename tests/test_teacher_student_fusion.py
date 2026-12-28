"""教师端与学生端融合回归测试（2026-12-20）

覆盖：
1. 加法迁移与旧库兼容（quiz_questions / quiz_attempts / assignments / review_plans / live_pretest_records）
2. 五状态语义与合并口径得分率（待评分/未作答/本次未测绝不按 0 分处理）
3. 评分点、部分得分、解题步骤存储与教师改判范围校验 + 答案隔离
4. 学情分析扩展：按作业归属隔离、并列同名次排名、两班共同题对比、题目→学生下钻
5. 四分区学生学情档案：正式成绩与现场补测记录严格分离
6. 讲评方案三段论（优先/暂缓/补测观察）落库 + 一键发布补弱作业 → 学生任务 → 再作答闭环
7. 权限隔离与私聊防泄露
"""

import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from services import auth_service
from services import class_analytics
from services import learning_data
from services import learning_service
from services import quiz_service
from services import review_plan_service
from services import teacher_grading
from services import teaching_data as td
from services import teaching_service
from services.teaching_data import TeachingError


class TestTeacherStudentFusion(unittest.TestCase):
    def setUp(self):
        self.suffix = os.urandom(4).hex()
        self.teacher_a = auth_service.register_user(
            f"fusion_ta_{self.suffix}", "Pass12345!", display_name="张老师")["id"]
        self.teacher_b = auth_service.register_user(
            f"fusion_tb_{self.suffix}", "Pass12345!", display_name="李老师")["id"]
        auth_service.grant_role(self.teacher_a, auth_service.ROLE_TEACHER, reason="test")
        auth_service.grant_role(self.teacher_b, auth_service.ROLE_TEACHER, reason="test")

        self.s1 = auth_service.register_user(
            f"fusion_s1_{self.suffix}", "Pass12345!", display_name="学生甲")["id"]
        self.s2 = auth_service.register_user(
            f"fusion_s2_{self.suffix}", "Pass12345!", display_name="学生乙")["id"]
        self.s3 = auth_service.register_user(
            f"fusion_s3_{self.suffix}", "Pass12345!", display_name="学生丙")["id"]
        self.s4 = auth_service.register_user(
            f"fusion_s4_{self.suffix}", "Pass12345!", display_name="学生丁")["id"]

        self.course = teaching_service.create_course(
            self.teacher_a, f"代数融合测试_{self.suffix}", "测试课程")
        self.subject_id = self.course["subject_id"]
        self.class_a = teaching_service.create_class(self.teacher_a, self.course["id"], "一班")
        self.class_b = teaching_service.create_class(self.teacher_a, self.course["id"], "二班")

        teaching_service.join_class_by_code(self.s1, self.class_a["join_code"])
        teaching_service.join_class_by_code(self.s2, self.class_a["join_code"])
        teaching_service.join_class_by_code(self.s3, self.class_a["join_code"])
        teaching_service.join_class_by_code(self.s4, self.class_b["join_code"])

        # 另一位教师的课程（用于跨课程越权验证）
        self.course_b = teaching_service.create_course(
            self.teacher_b, f"他师课程_{self.suffix}", "隔离验证")
        self.class_other = teaching_service.create_class(self.teacher_b, self.course_b["id"], "外班")

    def _create_structured_questions(self):
        return quiz_service.persist_questions(
            subject_id=self.subject_id,
            knowledge_point_name="整式化简",
            source="knowledge_base",
            questions=[
                {
                    "type": "short_answer",
                    "question": f"化简 2(a-b)+2a-5b [{self.suffix}]",
                    "answer": "4a-7b",
                    "explanation": "先去括号再合并同类项",
                    "full_score": 3.0,
                    "scoring_points": [
                        {"id": "P1", "label": "正确去括号", "full_score": 1.0},
                        {"id": "P2", "label": "正确合并同类项", "full_score": 1.0},
                        {"id": "P3", "label": "最终答案书写正确", "full_score": 1.0},
                    ],
                    "reference_steps": ["2a-2b+2a-5b", "4a-7b"],
                    "hints": ["先对 2(a-b) 分配系数", "再分别合并 a 项和 b 项"],
                    "textbook_source": {
                        "file_name": "代数讲义.pdf",
                        "page": 4,
                        "display_page": 5,
                    },
                },
                {
                    "type": "single_choice",
                    "question": f"下列哪项与 4a-7b 等价 [{self.suffix}]",
                    "options": ["-7b+4a", "4a+7b", "7b-4a", "4b-7a"],
                    "answer": "-7b+4a",
                    "explanation": "加法交换律",
                    "full_score": 2.0,
                },
            ],
        )

    def test_legacy_db_additive_migration_and_five_state_derivation(self):
        """旧表无扩展列时，幂等补列不丢数据且旧记录语义不变（待评/未答不按 0 分）。"""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "legacy_loop.db"
            conn = sqlite3.connect(db_path)
            conn.executescript("""
                CREATE TABLE quiz_questions (
                    id TEXT PRIMARY KEY, subject_id TEXT, knowledge_point_id TEXT,
                    knowledge_point_name TEXT, question_type TEXT, stem TEXT,
                    options_json TEXT, correct_option_id TEXT, reference_answer TEXT,
                    explanation TEXT, version INTEGER, source TEXT, content_hash TEXT,
                    created_at TEXT
                );
                CREATE TABLE quiz_attempts (
                    id TEXT PRIMARY KEY, user_id TEXT, subject_id TEXT, question_id TEXT,
                    knowledge_point_id TEXT, knowledge_point_name TEXT,
                    attempt_no INTEGER, attempt_kind TEXT, user_answer TEXT,
                    user_answer_text TEXT, correct_option_id TEXT, is_correct INTEGER,
                    grade_status TEXT, used_hint INTEGER, revealed_answer INTEGER,
                    duration_sec INTEGER, source_task_id TEXT, conversation_id TEXT,
                    client_token TEXT, created_at TEXT
                );
                INSERT INTO quiz_attempts VALUES
                    ('old_ok','u1','s1','q1','kp1','考点1',1,'independent','A','甲','A',1,'graded',0,0,5,NULL,NULL,'t1','2026-01-01'),
                    ('old_err','u1','s1','q2','kp1','考点1',1,'independent','B','乙','A',0,'graded',0,0,5,NULL,NULL,'t2','2026-01-01'),
                    ('old_pend','u1','s1','q3','kp1','考点1',1,'independent','文本',NULL,NULL,NULL,'pending_self_eval',0,0,5,NULL,NULL,'t3','2026-01-01');
            """)
            conn.row_factory = sqlite3.Row
            added_q = learning_data.ensure_columns(conn, "quiz_questions")
            added_a = learning_data.ensure_columns(conn, "quiz_attempts")
            self.assertIn("full_score", added_q)
            self.assertIn("scoring_points_json", added_q)
            self.assertIn("score", added_a)
            self.assertIn("result_status", added_a)
            # 第二次执行幂等
            self.assertEqual(learning_data.ensure_columns(conn, "quiz_attempts"), [])

            rows = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM quiz_attempts").fetchall()}
            conn.close()

            ok_d = learning_data.derive_attempt_score_and_status(rows["old_ok"], 1.0)
            err_d = learning_data.derive_attempt_score_and_status(rows["old_err"], 1.0)
            pend_d = learning_data.derive_attempt_score_and_status(rows["old_pend"], 2.0)
            unans_d = learning_data.derive_attempt_score_and_status(None, 2.0)

            self.assertEqual((ok_d["result_status"], ok_d["score"]), ("valid_score", 1.0))
            self.assertEqual((err_d["result_status"], err_d["score"]), ("valid_zero", 0.0))
            self.assertEqual((pend_d["result_status"], pend_d["score"]), ("pending_grade", None))
            self.assertEqual((unans_d["result_status"], unans_d["score"]), ("unanswered", None))

    def test_structured_question_answer_isolation_and_partial_regrade(self):
        """答案隔离不泄标准答案/步骤；教师可按评分点部分给分并校验边界。"""
        qs = self._create_structured_questions()
        q1_pub = qs[0]
        self.assertEqual(q1_pub["full_score"], 3.0)
        self.assertEqual(len(q1_pub["scoring_point_labels"]), 3)
        self.assertTrue(q1_pub["has_reference_steps"])
        self.assertNotIn("reference_answer", q1_pub)
        self.assertNotIn("reference_steps", q1_pub)
        self.assertNotIn("correct_option_id", q1_pub)

        # 学生提交简答题（mock LLM 返回 None → pending_self_eval，不伪造判分）
        with mock.patch("services.quiz_service.grade_short_answer_with_ai", return_value=None):
            att = quiz_service.submit_attempt(
                self.s1, q1_pub["id"], "4a+7b",
                client_token=f"st-{self.suffix}",
                student_steps=["2a-2b+2a-5b", "4a+7b"],
            )
        self.assertEqual(att["result_status"], "pending_grade")
        self.assertIsNone(att["score"])

        # 非法分值被拒绝
        with self.assertRaises(TeachingError):
            teacher_grading.regrade_attempt(
                self.teacher_a, self.class_a["id"], att["attempt_id"],
                False, "越界分值测试", score=5.0,
            )

        # 教师按评分点部分给分 2/3
        res = teacher_grading.regrade_attempt(
            self.teacher_a, self.class_a["id"], att["attempt_id"],
            False, "去括号与合并正确，最终抄录符号有误",
            scoring_detail=[
                {"point_id": "P1", "label": "正确去括号", "full_score": 1.0, "earned_score": 1.0, "ok": True},
                {"point_id": "P2", "label": "正确合并同类项", "full_score": 1.0, "earned_score": 1.0, "ok": True},
                {"point_id": "P3", "label": "最终答案书写正确", "full_score": 1.0, "earned_score": 0.0, "ok": False},
            ],
        )
        view = res["attempt"]
        self.assertEqual(view["score"], 2.0)
        self.assertEqual(view["full_score"], 3.0)
        self.assertEqual(view["result_status"], "valid_score")
        self.assertEqual(view["student_steps"], ["2a-2b+2a-5b", "4a+7b"])
        self.assertEqual(view["reference_steps"], ["2a-2b+2a-5b", "4a-7b"])
        self.assertEqual(len(view["scoring_detail"]), 3)
        self.assertEqual(view["original"]["grade_status"], "pending_self_eval")

    def test_analytics_assignment_scope_ranking_compare_and_drilldown(self):
        """作业独立统计、合并得分率、并列排名、两班共同题对比、题目→学生下钻。"""
        from services import assignment_service
        qs = self._create_structured_questions()
        q1, q2 = qs[0], qs[1]

        # 仅给一班发布含 q2 的作业（满分 2）
        asg = assignment_service.create_assignment(
            self.teacher_a, self.course["id"], class_id=self.class_a["id"],
            title="整式小测", knowledge_points=["整式化简"], question_ids=[q1["id"], q2["id"]],
        )
        assignment_service.publish(self.teacher_a, asg["id"])

        t1 = learning_service.find_teacher_tasks(self.s1, asg["id"])[0]["id"]
        t2 = learning_service.find_teacher_tasks(self.s2, asg["id"])[0]["id"]

        # s1: q2 答对（2/2），q1 自主练习（无 source_task_id）不应串入本作业
        quiz_service.submit_attempt(self.s1, q2["id"], "A", client_token=f"a1-{self.suffix}", source_task_id=t1)
        with mock.patch("services.quiz_service.grade_short_answer_with_ai", return_value=None):
            quiz_service.submit_attempt(self.s1, q1["id"], "4a-7b", client_token=f"free-{self.suffix}")

        # s2: q2 答对（2/2，与 s1 并列第 1），q1 待评分（不得按 0 分计入分母！）
        quiz_service.submit_attempt(self.s2, q2["id"], "A", client_token=f"a2-{self.suffix}", source_task_id=t2)
        with mock.patch("services.quiz_service.grade_short_answer_with_ai", return_value=None):
            quiz_service.submit_attempt(self.s2, q1["id"], "4a-7b", client_token=f"a2p-{self.suffix}", source_task_id=t2)

        # s3: 全未作答（不得参与排名、不得按 0 分计入分母！）
        ov = class_analytics.class_overview(self.teacher_a, self.class_a["id"], assignment_id=asg["id"])
        ss = ov["score_summary"]
        self.assertEqual(ss["earned_score"], 4.0)
        self.assertEqual(ss["full_score"], 4.0)
        self.assertEqual(ss["score_rate"], 1.0)
        self.assertEqual(ss["valid_score_count"], 2)
        self.assertEqual(ss["pending_count"], 1)   # s2 的 q1
        self.assertEqual(ss["unanswered_count"], 3)  # s1 的 q1（自主练习不归属）+ s3 的 q1/q2

        ranks = {r["user_id"]: r["rank"] for r in ov["ranking"]}
        self.assertEqual(ranks[self.s1], 1)
        self.assertEqual(ranks[self.s2], 1)  # 并列同名次
        self.assertIsNone(ranks[self.s3])    # 无记录不参与排名

        # 二班学生 s4 只做共同题 q2（答错 0/2）：先为二班发布含 q2 的已发布作业以满足 P1-03 题目授权校验
        asg_b = assignment_service.create_assignment(
            self.teacher_a, self.course["id"], class_id=self.class_b["id"],
            title="二班共同题测验", question_ids=[q2["id"]],
        )
        assignment_service.publish(self.teacher_a, asg_b["id"])
        t4 = learning_service.find_teacher_tasks(self.s4, asg_b["id"])[0]["id"]
        quiz_service.submit_attempt(self.s4, q2["id"], "B", client_token=f"b4-{self.suffix}", source_task_id=t4)
        cmp_all = class_analytics.compare_classes(
            self.teacher_a, self.course["id"], self.class_a["id"], self.class_b["id"], scope="common")
        self.assertEqual(cmp_all["common_question_count"], 1)
        self.assertTrue(cmp_all["rows"])

        # 下钻到具体题目→学生
        qd = class_analytics.question_wrong_students(
            self.teacher_a, self.class_a["id"], q1["id"], assignment_id=asg["id"])
        by_uid = {r["user_id"]: r for r in qd["students"]}
        self.assertEqual(by_uid[self.s1]["result_status"], "unanswered")
        self.assertEqual(by_uid[self.s2]["result_status"], "pending_grade")
        self.assertEqual(by_uid[self.s3]["result_status"], "unanswered")

    def test_profile_separation_review_plan_and_closed_loop(self):
        """个人档案分离正式/练习；讲评方案三段论 → 一键发布补弱作业 → 学生作答闭环。"""
        from services import assignment_service
        qs = self._create_structured_questions()
        q1, q2 = qs[0], qs[1]

        asg = assignment_service.create_assignment(
            self.teacher_a, self.course["id"], class_id=self.class_a["id"],
            title="基础诊断", knowledge_points=["整式化简"], question_ids=[q1["id"], q2["id"]],
        )
        assignment_service.publish(self.teacher_a, asg["id"])
        t1 = learning_service.find_teacher_tasks(self.s1, asg["id"])[0]["id"]
        t2 = learning_service.find_teacher_tasks(self.s2, asg["id"])[0]["id"]

        # s1 错 q2 + q1 记评分点失分
        quiz_service.submit_attempt(self.s1, q2["id"], "B", client_token=f"rp1-{self.suffix}", source_task_id=t1)
        with mock.patch("services.quiz_service.grade_short_answer_with_ai", return_value=None):
            a_s1_q1 = quiz_service.submit_attempt(
                self.s1, q1["id"], "4a+7b", client_token=f"rp1q-{self.suffix}", source_task_id=t1)
        teacher_grading.regrade_attempt(
            self.teacher_a, self.class_a["id"], a_s1_q1["attempt_id"], False, "符号错",
            scoring_detail=[
                {"point_id": "P1", "label": "去括号", "full_score": 1.0, "earned_score": 1.0, "ok": True},
                {"point_id": "P2", "label": "合并", "full_score": 1.0, "earned_score": 0.0, "ok": False},
                {"point_id": "P3", "label": "结果", "full_score": 1.0, "earned_score": 0.0, "ok": False},
            ],
        )
        # s2 只错 q2
        quiz_service.submit_attempt(self.s2, q2["id"], "B", client_token=f"rp2-{self.suffix}", source_task_id=t2)

        # 保存一条现场补测记录（绝不改写正式成绩）
        rec = review_plan_service.record_live_pretest(
            self.teacher_a, self.class_a["id"],
            student_id=self.s1, judge_kind="mid_wrong",
            knowledge_point_name="整式化简", question_id=q1["id"],
            intermediate_expr="2a+2b+2a-5b", final_expr="4a-3b",
            supports="现场暴露去括号符号错",
        )
        self.assertTrue(rec["id"].startswith("lpt_"))

        # 个人档案验证：正式得分率 = 1 / (3+2) = 0.2，练习记录独立存在
        prof = class_analytics.student_profile_detail(
            self.teacher_a, self.class_a["id"], self.s1, assignment_id=asg["id"])
        self.assertEqual(prof["summary"]["earned_score"], 1.0)
        self.assertEqual(prof["summary"]["full_score"], 5.0)
        self.assertEqual(len(prof["practice_records"]), 1)

        # 讲评方案（common, budget=1）：q1 有 2 处评分点失分+1 次现场错误 → 排优先；q2 暂缓；s2/s3 进观察区
        plan_common = review_plan_service.generate_review_plan(
            self.teacher_a, self.class_a["id"], assignment_id=asg["id"], strategy="common", budget=1)
        body = plan_common["plan"]
        self.assertEqual(len(body["priority_items"]), 1)
        self.assertEqual(body["priority_items"][0]["question_id"], q1["id"])
        self.assertEqual(len(body["deferred_items"]), 1)
        self.assertEqual(body["deferred_items"][0]["question_id"], q2["id"])
        obs_ids = {x["user_id"] for x in body["observation_pretests"]}
        self.assertIn(self.s3, obs_ids)
        self.assertIn(self.s2, obs_ids)

        # 一键发布为补弱作业 → 回流学生任务 → 学生再作答 → 学情更新
        pub = review_plan_service.publish_review_plan_as_assignment(
            self.teacher_a, plan_common["id"], title="符号专项补弱")
        remedial_asg = pub["assignment"]
        self.assertEqual(remedial_asg["source_review_plan_id"], plan_common["id"])
        self.assertEqual(remedial_asg["purpose"], "remedial")

        remedial_tasks = learning_service.find_teacher_tasks(self.s1, remedial_asg["id"])
        self.assertTrue(remedial_tasks, "补弱作业未物化为学生任务")

        # 模拟学生再作答并由教师确认满分 → 补弱作业学情反映 100%
        with mock.patch("services.quiz_service.grade_short_answer_with_ai", return_value=None):
            a_re = quiz_service.submit_attempt(
                self.s1, q1["id"], "4a-7b",
                client_token=f"re-{self.suffix}", source_task_id=remedial_tasks[0]["id"])
        teacher_grading.regrade_attempt(
            self.teacher_a, self.class_a["id"], a_re["attempt_id"], True, "补练完全正确")
        re_ov = class_analytics.class_overview(
            self.teacher_a, self.class_a["id"], assignment_id=remedial_asg["id"])
        self.assertEqual(re_ov["score_summary"]["score_rate"], 1.0)

    def test_permission_isolation_and_no_private_chat_leak(self):
        """越权教师、学生、跨课程对比一律拒绝；私聊原文绝不进入档案或讲评方案。"""
        from services import conversation_service
        qs = self._create_structured_questions()
        conv = conversation_service.create_conversation(self.s1, "融合私密会话")
        cid = conv["id"] if isinstance(conv, dict) else conv
        conversation_service.add_message(cid, "user", "绝密私聊内容XYZ999")

        for actor in (self.teacher_b, self.s1):
            with self.assertRaises(TeachingError):
                class_analytics.question_wrong_students(actor, self.class_a["id"], qs[0]["id"])
            with self.assertRaises(TeachingError):
                class_analytics.student_profile_detail(actor, self.class_a["id"], self.s1)
            with self.assertRaises(TeachingError):
                review_plan_service.generate_review_plan(actor, self.class_a["id"])
            with self.assertRaises(TeachingError):
                review_plan_service.record_live_pretest(
                    actor, self.class_a["id"], student_id=self.s1, judge_kind="manual")

        # 跨课程两班对比被拒
        with self.assertRaises(TeachingError):
            class_analytics.compare_classes(
                self.teacher_a, self.course["id"], self.class_a["id"], self.class_other["id"])

        prof = class_analytics.student_profile_detail(self.teacher_a, self.class_a["id"], self.s1)
        plan = review_plan_service.generate_review_plan(self.teacher_a, self.class_a["id"])
        self.assertNotIn("绝密私聊内容XYZ999", str(prof))
        self.assertNotIn("绝密私聊内容XYZ999", str(plan))
        # 确保教学数据表确实存在且独立于 formal quiz_attempts
        self.assertIsNotNone(td.get_review_plan(plan["id"]))


if __name__ == "__main__":
    unittest.main()
