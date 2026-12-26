"""P1-2c / P1-3 / P1-4 后端回归：知识点 ID 选题、可答优先、历史单列与重练视图。

覆盖：
- 旧 GET /api/quiz/questions（无新参数）仍走 list_questions_for_point 且保持旧响应；
- practice=1 / kp_id 走 list_practice_questions：kp_id 权威、学科/KP 归属校验、
  无 kp_id 仅唯一精确/归一化名称、旧无 ID 题仅唯一规范名兼容；
- answerable 在 LIMIT 前优先（最近 20 题已做、更旧第 21 题未做仍能取到）；
- history_questions 单列并带脱敏的最新 attempt 摘要；
- empty / exhausted / invalid_kp / ambiguous_kp；
- review 显式重练可提交，submit 自动标 review / after_reveal，旧 attempt 不重置；
- 学科读权限与答案隔离不变；查询失败走 HTTP error，不伪装空题。
"""

import json
import os
import sqlite3
import sys
import unittest
import uuid
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from fastapi.testclient import TestClient

from tests.fixtures_isolated import IsolatedDataTestCase, register_and_login

SUBJECT = "数学练习"
OTHER_SUBJECT = "物理练习"


class PracticeTestBase(IsolatedDataTestCase):
    SUBJECTS = (SUBJECT, OTHER_SUBJECT)

    def setUp(self):
        super().setUp()
        from api.app import app
        from services import auth_service

        self.client = TestClient(app, raise_server_exceptions=False)
        self.token = register_and_login("practice_student")
        self.other_token = register_and_login("practice_other_student")
        self.user_id = auth_service.get_user_id_by_token(self.token)
        self.other_user_id = auth_service.get_user_id_by_token(self.other_token)

    # ---------- 请求辅助 ----------

    def h(self, token=None):
        return {"X-User-Token": token or self.token}

    def get_questions(self, params, token=None):
        query = {"subject_id": SUBJECT}
        query.update(params)
        return self.client.get("/api/quiz/questions", headers=self.h(token), params=query)

    def answer(self, question_id, answer="A", token=None, subject=SUBJECT):
        resp = self.client.post("/api/quiz/answer", headers=self.h(token), json={
            "question_id": question_id,
            "user_answer": answer,
            "subject_id": subject,
            "client_token": "ans-" + uuid.uuid4().hex,
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()["data"]

    def answer_via_practice(self, question_id, answer="A", token=None, subject=SUBJECT):
        """走学生端 PracticeCard 实际使用的 /api/tutor/practice/answer。"""
        resp = self.client.post("/api/tutor/practice/answer", headers=self.h(token), json={
            "subject_id": subject,
            "question_id": question_id,
            "answer": answer,
            "client_token": "prac-" + uuid.uuid4().hex,
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()["data"]["attempt"]

    # ---------- 数据辅助 ----------

    def make_kp(self, name, subject=SUBJECT):
        from services import learning_data
        kp_id = learning_data.ensure_knowledge_point(subject, name, source="pytest")
        self.assertTrue(kp_id, name)
        return kp_id

    def add_questions(self, kp_name, stems, subject=SUBJECT):
        """通过真实 persist_questions 建题（带规范 kp_id + 选项 ID），返回题目 ID 列表。"""
        from services import quiz_service
        payload = [{
            "type": "single_choice",
            "question": stem,
            "options": ["A. 正确选项", "B. 错误选项"],
            "answer": "A",
            "explanation": "测试解析-不得下发",
            "full_score": 2,
        } for stem in stems]
        rows = quiz_service.persist_questions(subject, kp_name, payload, source="pytest")
        self.assertEqual(len(rows), len(stems))
        return [row["id"] for row in rows]

    def add_legacy_question(self, name, stem, subject=SUBJECT, kp_id=""):
        """模拟旧库中 knowledge_point_id 为空、只有 knowledge_point_name 的题。"""
        from services import learning_data
        qid = "q_legacy_" + uuid.uuid4().hex[:10]
        conn = learning_data._get_db()
        try:
            conn.execute(
                """INSERT INTO quiz_questions
                   (id, subject_id, knowledge_point_id, knowledge_point_name, question_type,
                    stem, options_json, correct_option_id, reference_answer, explanation,
                    version, source, content_hash, created_at, full_score)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (qid, subject, kp_id, name, "single_choice", stem,
                 json.dumps([{"id": "A", "text": "正确选项"},
                             {"id": "B", "text": "错误选项"}], ensure_ascii=False),
                 "A", "A", "旧题解析-不得下发", 1, "legacy", uuid.uuid4().hex,
                 learning_data._now(), 2.0))
            conn.commit()
        finally:
            conn.close()
        return qid

    def stamp_created(self, question_ids, start_day=1):
        """固定题目 created_at，便于验证 created_at desc 排序（2026-01-01 起逐日递增）。"""
        from services import learning_data
        conn = learning_data._get_db()
        try:
            for i, qid in enumerate(question_ids):
                conn.execute("UPDATE quiz_questions SET created_at=? WHERE id=?",
                             (f"2026-01-{start_day + i:02d}T10:00:00", qid))
            conn.commit()
        finally:
            conn.close()

    def assert_no_answers(self, payload):
        raw = json.dumps(payload, ensure_ascii=False)
        for forbidden in ("correct_option_id", "reference_answer", "explanation",
                          "correct_option_text", "reference_steps",
                          "测试解析-不得下发", "旧题解析-不得下发"):
            self.assertNotIn(forbidden, raw)


# =====================================================================
# 一、旧接口兼容：无新参数仍走 list_questions_for_point + 旧响应
# =====================================================================

class LegacyQuestionsEndpointTests(PracticeTestBase):

    def test_legacy_call_keeps_old_shape_and_still_calls_list_questions_for_point(self):
        self.make_kp("去括号")
        self.add_questions("去括号", ["旧响应题一"])
        with mock.patch("services.quiz_service.list_questions_for_point",
                        return_value=[{"id": "sentinel"}]) as old_query:
            resp = self.get_questions({"knowledge_point": "去括号"})
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["data"], {"questions": [{"id": "sentinel"}]})
        old_query.assert_called_once_with(SUBJECT, "去括号", self.user_id, 20)

    def test_legacy_call_with_practice_zero_keeps_old_response_shape(self):
        from services import quiz_service
        self.make_kp("去括号")
        qids = self.add_questions("去括号", ["旧响应题一", "旧响应题二"])
        with mock.patch("services.quiz_service.list_questions_for_point",
                        wraps=quiz_service.list_questions_for_point) as old_query:
            resp = self.get_questions({"knowledge_point": "去括号", "practice": 0})
        self.assertEqual(resp.status_code, 200, resp.text)
        old_query.assert_called_once()
        data = resp.json()["data"]
        self.assertEqual(set(data.keys()), {"questions"})
        self.assertEqual({q["id"] for q in data["questions"]}, set(qids))
        self.assertTrue(all(q["attempt"] is None for q in data["questions"]))
        self.assert_no_answers(data)

    def test_practice_or_kp_id_enters_new_selection_without_calling_old_path(self):
        kp_id = self.make_kp("去括号")
        self.add_questions("去括号", ["新选题题一"])
        with mock.patch("services.quiz_service.list_questions_for_point") as old_query:
            r1 = self.get_questions({"knowledge_point": "去括号", "practice": 1})
            r2 = self.get_questions({"kp_id": kp_id})
        old_query.assert_not_called()
        for resp in (r1, r2):
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()["data"]
            self.assertEqual(data["mode"], "answerable")
            self.assertEqual(data["state"], "ready")
            self.assertEqual(data["kp"]["knowledge_point_id"], kp_id)
            self.assertEqual(
                {"mode", "state", "kp", "requested", "questions", "history_questions",
                 "counts", "warnings"}, set(data.keys()))

    def test_legacy_call_without_any_kp_returns_400_not_fake_empty(self):
        resp = self.get_questions({})
        self.assertEqual(resp.status_code, 400, resp.text)
        self.assertFalse(resp.json()["success"])


# =====================================================================
# 二、KP ID 权威 & 名称严格解析
# =====================================================================

class KpIdResolutionTests(PracticeTestBase):

    def test_kp_id_beats_contradictory_name(self):
        kp_bracket = self.make_kp("去括号")
        self.make_kp("整式化简")
        q_bracket = self.add_questions("去括号", ["去括号-题1", "去括号-题2"])
        q_simplify = self.add_questions("整式化简", ["整式化简-题1"])
        resp = self.get_questions({
            "kp_id": kp_bracket, "knowledge_point": "整式化简", "practice": 1})
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()["data"]
        self.assertEqual(data["mode"], "answerable")
        self.assertEqual(data["state"], "ready")
        self.assertEqual(data["kp"], {"knowledge_point_id": kp_bracket,
                                      "knowledge_point": "去括号"})
        self.assertEqual(data["requested"], {"kp_id": kp_bracket,
                                             "knowledge_point": "整式化简"})
        self.assertEqual({q["id"] for q in data["questions"]}, set(q_bracket))
        for q in data["questions"]:
            self.assertEqual(q["knowledge_point_id"], kp_bracket)
            self.assertNotIn(q["id"], q_simplify)
        self.assertTrue(any("kp_id" in w and "不一致" in w for w in data["warnings"]))
        self.assert_no_answers(data)

    def test_invalid_or_cross_subject_kp_id_never_falls_back_to_name(self):
        kp_here = self.make_kp("整式化简")
        q_here = self.add_questions("整式化简", ["本学科-整式化简题"])
        kp_other = self.make_kp("整式化简", subject=OTHER_SUBJECT)
        q_other = self.add_questions("整式化简", ["外学科-整式化简题"], subject=OTHER_SUBJECT)
        for bad_kp in (kp_other, "kp_not_exists"):
            resp = self.get_questions({
                "kp_id": bad_kp, "knowledge_point": "整式化简", "practice": 1})
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()["data"]
            self.assertEqual(data["state"], "invalid_kp", data)
            self.assertEqual(data["mode"], "answerable")
            self.assertIsNone(data["kp"])
            self.assertEqual(data["questions"], [])
            self.assertEqual(data["history_questions"], [])
            self.assertEqual(data["counts"], {"total": 0, "answerable": 0, "history": 0})
            self.assertEqual(data["requested"],
                             {"kp_id": bad_kp, "knowledge_point": "整式化简"})
            self.assertTrue(data["warnings"])
            raw = json.dumps(data, ensure_ascii=False)
            self.assertNotIn(q_here[0], raw)
            self.assertNotIn(q_other[0], raw)
        # 反向：用 SUBJECT 的 KP ID 查 OTHER_SUBJECT（同名 KP 存在）也必须 invalid_kp
        resp = self.client.get("/api/quiz/questions", headers=self.h(), params={
            "subject_id": OTHER_SUBJECT, "kp_id": kp_here,
            "knowledge_point": "整式化简", "practice": 1})
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()["data"]
        self.assertEqual(data["state"], "invalid_kp")
        self.assertIsNone(data["kp"])
        self.assertNotIn(q_here[0], json.dumps(data, ensure_ascii=False))
        self.assertNotIn(q_other[0], json.dumps(data, ensure_ascii=False))

    def test_name_only_unique_exact_match_and_no_substring_fallback(self):
        kp = self.make_kp("去括号")
        qids = self.add_questions("去括号", ["名称解析-题1"])
        ok = self.get_questions({"practice": 1, "knowledge_point": "去括号"})
        self.assertEqual(ok.status_code, 200, ok.text)
        data = ok.json()["data"]
        self.assertEqual(data["state"], "ready")
        self.assertEqual(data["kp"], {"knowledge_point_id": kp, "knowledge_point": "去括号"})
        self.assertEqual({q["id"] for q in data["questions"]}, set(qids))
        for bad_name in ("去括", "括号", "去括号进阶"):
            resp = self.get_questions({"practice": 1, "knowledge_point": bad_name})
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()["data"]
            self.assertEqual(data["state"], "ambiguous_kp", bad_name)
            self.assertIsNone(data["kp"])
            self.assertEqual(data["questions"], [])
            self.assertEqual(data["history_questions"], [])
            self.assertEqual(data["counts"], {"total": 0, "answerable": 0, "history": 0})
            self.assertTrue(data["warnings"])

    def test_missing_name_and_kp_id_gives_ambiguous_kp(self):
        resp = self.get_questions({"practice": 1})
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()["data"]
        self.assertEqual(data["state"], "ambiguous_kp")
        self.assertIsNone(data["kp"])
        self.assertEqual(data["questions"], [])

    def test_alias_conflict_makes_name_ambiguous_but_kp_id_still_authoritative(self):
        from services import learning_data
        kp1 = self.make_kp("去括号")
        kp2 = self.make_kp("去括号进阶")
        self.add_questions("去括号", ["去括号-题"])
        self.add_questions("去括号进阶", ["去括号进阶-题"])
        self.assertTrue(learning_data.add_knowledge_point_alias(SUBJECT, kp2, "去括号"))
        resp = self.get_questions({"practice": 1, "knowledge_point": "去括号"})
        data = resp.json()["data"]
        self.assertEqual(data["state"], "ambiguous_kp")
        self.assertIsNone(data["kp"])
        self.assertEqual(data["questions"], [])
        self.assertTrue(any("多个" in w for w in data["warnings"]))
        # kp_id 仍可用，且只返回该 KP 的题
        by_id = self.get_questions({"practice": 1, "kp_id": kp1})
        self.assertEqual(by_id.json()["data"]["state"], "ready")
        self.assertEqual(by_id.json()["data"]["kp"]["knowledge_point_id"], kp1)
        self.assertEqual(len(by_id.json()["data"]["questions"]), 1)

    def test_legacy_no_id_rows_only_compatible_by_unique_canonical_name(self):
        from services import learning_data
        kp = self.make_kp("去括号")
        kp_other = self.make_kp("整式化简")
        q_new = self.add_questions("去括号", ["规范ID-新题"])[0]
        q_legacy = self.add_legacy_question("去括号", "旧无ID-规范名-题")
        q_legacy_norm = self.add_legacy_question("去括号。", "旧无ID-归一化规范名-题")
        q_legacy_prefix = self.add_legacy_question("去括", "旧无ID-子串名-题")
        q_legacy_alias = self.add_legacy_question("括号运算", "旧无ID-别名-题")
        self.assertTrue(learning_data.add_knowledge_point_alias(SUBJECT, kp, "括号运算"))
        q_other = self.add_questions("整式化简", ["整式化简-新题"])[0]

        resp = self.get_questions({"practice": 1, "kp_id": kp, "limit": 20})
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()["data"]
        self.assertEqual(data["state"], "ready")
        ids = {q["id"] for q in data["questions"]}
        self.assertEqual(ids, {q_new, q_legacy, q_legacy_norm})
        self.assertNotIn(q_legacy_prefix, ids)
        self.assertNotIn(q_legacy_alias, ids)
        self.assertNotIn(q_other, ids)
        self.assertEqual(data["counts"], {"total": 3, "answerable": 3, "history": 0})

        # 查其他 KP 不会把「去括号」的旧无 ID 题带出去
        other = self.get_questions({"practice": 1, "kp_id": kp_other}).json()["data"]
        self.assertEqual(other["counts"]["total"], 1)
        self.assertEqual({q["id"] for q in other["questions"]}, {q_other})

        # 旧名称只做唯一精确：子串不会解析到 KP，更不会带出旧题
        sub = self.get_questions({"practice": 1, "knowledge_point": "去括"})
        self.assertEqual(sub.json()["data"]["state"], "ambiguous_kp")
        self.assertEqual(sub.json()["data"]["questions"], [])

    def test_legacy_no_id_row_excluded_when_canonical_name_is_ambiguous(self):
        from services import learning_data
        kp1 = self.make_kp("去括号")
        kp2 = self.make_kp("去括号进阶")
        self.add_questions("去括号", ["去括号-规范题"])
        q_legacy = self.add_legacy_question("去括号", "旧无ID-歧义名-题")
        self.assertTrue(learning_data.add_knowledge_point_alias(SUBJECT, kp2, "去括号"))
        resp = self.get_questions({"practice": 1, "kp_id": kp1})
        data = resp.json()["data"]
        self.assertEqual(data["state"], "ready")
        ids = {q["id"] for q in data["questions"]}
        self.assertNotIn(q_legacy, ids)
        self.assertEqual(data["counts"]["total"], 1)
        self.assertTrue(any("旧题" in w and "已排除" in w for w in data["warnings"]))


# =====================================================================
# 三、可答优先（LIMIT 之前）& history 单列
# =====================================================================

class AnswerableSelectionTests(PracticeTestBase):

    def test_answerable_priority_before_limit_when_20_newest_attempted_and_21st_older_unattempted(self):
        kp = self.make_kp("极限")
        qids = self.add_questions("极限", [f"极限题-{i:02d}" for i in range(1, 22)])
        self.stamp_created(qids, 1)  # qids[0] 最旧，qids[-1] 最新
        attempted = qids[1:]  # 最近（最新）20 题全部做过，最旧的第 21 题未做
        for qid in attempted:
            self.answer(qid, "A")

        resp = self.get_questions({"practice": 1, "kp_id": kp, "limit": 20})
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()["data"]
        self.assertEqual(data["state"], "ready")
        self.assertEqual(data["counts"], {"total": 21, "answerable": 1, "history": 20})
        self.assertEqual([q["id"] for q in data["questions"]], [qids[0]])
        self.assertIsNone(data["questions"][0]["attempt"])
        self.assertIsNone(data["questions"][0]["latest_attempt"])
        self.assertEqual(data["questions"][0]["attempt_count"], 0)
        self.assertEqual({q["id"] for q in data["history_questions"]}, set(attempted))
        self.assertEqual(len(data["history_questions"]), 20)
        self.assertTrue(all(q["attempt"] is not None for q in data["history_questions"]))
        self.assertTrue(all(q["attempt_count"] == 1 for q in data["history_questions"]))
        self.assert_no_answers(data)

    def test_answerable_newest_first_and_limited_but_counts_are_full(self):
        kp = self.make_kp("数列")
        qids = self.add_questions("数列", ["数列题-1", "数列题-2", "数列题-3"])
        self.stamp_created(qids, 1)
        data = self.get_questions({"practice": 1, "kp_id": kp, "limit": 2}).json()["data"]
        self.assertEqual(data["state"], "ready")
        self.assertEqual([q["id"] for q in data["questions"]], [qids[2], qids[1]])
        self.assertEqual(data["counts"], {"total": 3, "answerable": 3, "history": 0})

    def test_answerable_is_per_student_and_history_uses_latest_sanitized_attempt(self):
        kp = self.make_kp("集合")
        q1, q2 = self.add_questions("集合", ["集合题-1", "集合题-2"])
        # 另一学生的作答不影响当前学生的可答/历史
        self.answer(q1, "A", token=self.other_token)
        fresh = self.get_questions({"practice": 1, "kp_id": kp}).json()["data"]
        self.assertEqual(fresh["state"], "ready")
        self.assertEqual({q["id"] for q in fresh["questions"]}, {q1, q2})
        self.assertEqual(fresh["counts"], {"total": 2, "answerable": 2, "history": 0})
        self.assertEqual(fresh["history_questions"], [])

        first = self.answer(q1, "B")   # 首次独立作答：错
        self.assertFalse(first["is_correct"])
        self.assertEqual(first["attempt_kind"], "independent")
        second = self.answer(q1, "A")  # 重做：对 → review
        self.assertTrue(second["is_correct"])
        self.assertEqual(second["attempt_kind"], "review")

        after = self.get_questions({"practice": 1, "kp_id": kp}).json()["data"]
        self.assertEqual(after["state"], "ready")
        self.assertEqual([q["id"] for q in after["questions"]], [q2])
        self.assertEqual(after["counts"], {"total": 2, "answerable": 1, "history": 1})
        self.assertEqual(len(after["history_questions"]), 1)
        hist = after["history_questions"][0]
        self.assertEqual(hist["id"], q1)
        self.assertEqual(hist["attempt_count"], 2)
        self.assertIsNotNone(hist["attempt"])
        self.assertEqual(hist["attempt"], hist["latest_attempt"])
        self.assertEqual(hist["attempt"]["attempt_id"], second["attempt_id"])
        self.assertEqual(hist["attempt"]["id"], second["attempt_id"])
        self.assertEqual(hist["attempt"]["attempt_no"], 2)
        self.assertEqual(hist["attempt"]["attempt_kind"], "review")
        self.assertTrue(hist["attempt"]["is_correct"])
        self.assertEqual(hist["attempt"]["user_answer"], "A")
        self.assertIn("user_answer_text", hist["attempt"])
        self.assertNotIn("correct_option_id", hist["attempt"])
        self.assertNotIn("explanation", hist["attempt"])
        self.assertNotIn("reference_answer", hist["attempt"])
        self.assert_no_answers(after)


# =====================================================================
# 四、状态：empty / exhausted 与 review 显式重练
# =====================================================================

class PracticeStateAndReviewTests(PracticeTestBase):

    def test_empty_kp_returns_empty_state_with_kp_object(self):
        kp = self.make_kp("空知识点")
        resp = self.get_questions({"practice": 1, "kp_id": kp})
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()["data"]
        self.assertEqual(data["state"], "empty")
        self.assertEqual(data["mode"], "answerable")
        self.assertEqual(data["kp"], {"knowledge_point_id": kp, "knowledge_point": "空知识点"})
        self.assertEqual(data["questions"], [])
        self.assertEqual(data["history_questions"], [])
        self.assertEqual(data["counts"], {"total": 0, "answerable": 0, "history": 0})
        self.assertTrue(data["warnings"])
        review = self.get_questions(
            {"practice": 1, "kp_id": kp, "view": "review"}).json()["data"]
        self.assertEqual(review["state"], "empty")
        self.assertEqual(review["mode"], "review")
        self.assertEqual(review["questions"], [])

    def test_all_answered_returns_exhausted_with_history_only(self):
        kp = self.make_kp("已做完")
        q1, q2 = self.add_questions("已做完", ["已做-题1", "已做-题2"])
        self.answer(q1, "A")
        self.answer(q2, "B")
        resp = self.get_questions({"practice": 1, "kp_id": kp, "limit": 20})
        data = resp.json()["data"]
        self.assertEqual(data["state"], "exhausted")
        self.assertEqual(data["questions"], [])
        self.assertEqual(data["counts"], {"total": 2, "answerable": 0, "history": 2})
        self.assertEqual(len(data["history_questions"]), 2)
        self.assertEqual(data["history_questions"][0]["id"], q2)  # 最新作答在前
        self.assertTrue(data["warnings"])
        self.assert_no_answers(data)
        # limit 也作用于 history_questions，counts 仍为全量
        limited = self.get_questions({"practice": 1, "kp_id": kp, "limit": 1}).json()["data"]
        self.assertEqual(limited["state"], "exhausted")
        self.assertEqual(len(limited["history_questions"]), 1)
        self.assertEqual(limited["counts"], {"total": 2, "answerable": 0, "history": 2})

    def test_review_without_any_attempts_is_empty(self):
        kp = self.make_kp("未练过")
        self.add_questions("未练过", ["未练-题1"])
        resp = self.get_questions({"practice": 1, "kp_id": kp, "view": "review"})
        data = resp.json()["data"]
        self.assertEqual(data["mode"], "review")
        self.assertEqual(data["state"], "empty")
        self.assertEqual(data["questions"], [])
        self.assertEqual(data["history_questions"], [])
        self.assertEqual(data["counts"], {"total": 1, "answerable": 1, "history": 0})
        self.assertTrue(any("已作答" in w for w in data["warnings"]))

    def test_review_returns_attempted_questions_and_submit_marks_review_or_after_reveal(self):
        kp = self.make_kp("重练")
        q1, q2 = self.add_questions("重练", ["重练-题1", "重练-题2"])
        first = self.answer(q1, "A")
        self.assertEqual(first["attempt_kind"], "independent")
        self.answer(q2, "B")

        data = self.get_questions(
            {"practice": 1, "kp_id": kp, "view": "review"}).json()["data"]
        self.assertEqual(data["mode"], "review")
        self.assertEqual(data["state"], "ready")
        self.assertEqual(data["counts"], {"total": 2, "answerable": 0, "history": 2})
        self.assertEqual([q["id"] for q in data["questions"]], [q2, q1])  # 最近作答在前
        review_q2 = next(q for q in data["questions"] if q["id"] == q2)
        self.assertIsNone(review_q2["attempt"])                 # 不锁提交
        self.assertIsNotNone(review_q2["latest_attempt"])        # 仍可看上轮结果
        self.assertFalse(review_q2["latest_attempt"]["is_correct"])
        self.assertEqual(review_q2["latest_attempt"]["attempt_kind"], "independent")
        self.assertEqual(review_q2["attempt_count"], 1)
        self.assertEqual(len(data["history_questions"]), 2)
        self.assertTrue(all(h["attempt"] is not None for h in data["history_questions"]))
        self.assert_no_answers(data)

        # 显式重练：未看答案 → review；不重置旧 attempt，也不伪造独立首次
        redo = self.answer_via_practice(q1, "A")
        self.assertEqual(redo["attempt_kind"], "review")
        self.assertEqual(redo["attempt_no"], 2)
        self.assertTrue(redo["is_correct"])
        after_redo = self.get_questions({"practice": 1, "kp_id": kp}).json()["data"]
        self.assertEqual(after_redo["state"], "exhausted")
        self.assertEqual(after_redo["counts"], {"total": 2, "answerable": 0, "history": 2})
        self.assertEqual(after_redo["history_questions"][0]["id"], q1)
        newest = after_redo["history_questions"][0]["attempt"]
        self.assertEqual(newest["attempt_kind"], "review")
        self.assertEqual(newest["attempt_no"], 2)
        self.assert_no_answers(after_redo)

        # 看答案后重练 → after_reveal（不是新的独立首次）
        reveal = self.client.post(f"/api/quiz/reveal/{q2}", headers=self.h())
        self.assertEqual(reveal.status_code, 200, reveal.text)
        after_reveal = self.answer_via_practice(q2, "A")
        self.assertEqual(after_reveal["attempt_kind"], "after_reveal")
        self.assertEqual(after_reveal["attempt_no"], 2)
        final = self.get_questions({"practice": 1, "kp_id": kp}).json()["data"]
        self.assertEqual(final["counts"], {"total": 2, "answerable": 0, "history": 2})
        self.assertEqual(final["history_questions"][0]["id"], q2)
        self.assertEqual(final["history_questions"][0]["attempt"]["attempt_kind"], "after_reveal")
        self.assertEqual(final["history_questions"][0]["attempt"]["attempt_no"], 2)
        self.assertTrue(final["history_questions"][0]["attempt"]["revealed_answer"])

    def test_invalid_view_falls_back_to_answerable_with_warning(self):
        kp = self.make_kp("视图")
        self.add_questions("视图", ["视图-题1"])
        data = self.get_questions(
            {"practice": 1, "kp_id": kp, "view": "whatever"}).json()["data"]
        self.assertEqual(data["mode"], "answerable")
        self.assertEqual(data["state"], "ready")
        self.assertTrue(any("view" in w for w in data["warnings"]))


# =====================================================================
# 五、查询失败 HTTP error（不伪装空题）
# =====================================================================

class PracticeQueryFailureTests(PracticeTestBase):

    def test_database_error_becomes_structured_500_not_empty_state(self):
        kp = self.make_kp("故障")
        with mock.patch("services.quiz_service._get_db",
                        side_effect=sqlite3.OperationalError("database is locked")):
            resp = self.get_questions({"practice": 1, "kp_id": kp})
        self.assertEqual(resp.status_code, 500, resp.text)
        body = resp.json()
        self.assertFalse(body["success"])
        self.assertEqual(body["error_type"], "database_error")
        self.assertIsNone(body["data"])
        self.assertNotIn('"empty"', resp.text)

    def test_service_exception_is_http_500_not_fake_empty(self):
        kp = self.make_kp("故障")
        with mock.patch("services.quiz_service.list_practice_questions",
                        side_effect=RuntimeError("boom")):
            resp = self.get_questions({"practice": 1, "kp_id": kp})
        self.assertEqual(resp.status_code, 500)
        self.assertNotIn('"empty"', resp.text)
        self.assertNotIn('"questions": []', resp.text)


# =====================================================================
# 六、读权限 & 答案隔离不变
# =====================================================================

class PracticePermissionTests(IsolatedDataTestCase):
    SUBJECTS = ()

    def setUp(self):
        super().setUp()
        from api.app import app
        from services import auth_service, learning_data, quiz_service

        self.client = TestClient(app, raise_server_exceptions=False)
        self.teacher_token = register_and_login("practice_scope_teacher")
        teacher_id = auth_service.get_user_id_by_token(self.teacher_token)
        auth_service.grant_role(teacher_id, auth_service.ROLE_TEACHER, reason="practice-scope")
        self.member_token = register_and_login("practice_scope_member")
        self.outsider_token = register_and_login("practice_scope_outsider")

        resp = self.client.post("/api/teacher/courses", headers=self.h(self.teacher_token),
                                json={"title": "练习选题权限课程"})
        self.assertEqual(resp.status_code, 200, resp.text)
        course = resp.json()["data"]
        self.course_id = course["id"]
        self.subject_id = course["subject_id"]
        resp = self.client.post(f"/api/teacher/courses/{self.course_id}/classes",
                                headers=self.h(self.teacher_token), json={"name": "练习选题权限班"})
        self.assertEqual(resp.status_code, 200, resp.text)
        klass = resp.json()["data"]
        resp = self.client.post("/api/student/courses/join", headers=self.h(self.member_token),
                                json={"code": klass["join_code"]})
        self.assertEqual(resp.status_code, 200, resp.text)

        self.kp_id = learning_data.ensure_knowledge_point(
            self.subject_id, "权限知识点", source="pytest")
        rows = quiz_service.persist_questions(self.subject_id, "权限知识点", [{
            "type": "single_choice",
            "question": "权限测试题：1+1=?",
            "options": ["A. 2", "B. 3"],
            "answer": "A",
            "explanation": "权限测试解析-不得下发",
            "full_score": 1,
        }], source="pytest")
        self.question_id = rows[0]["id"]

    def h(self, token=None):
        return {"X-User-Token": token or self.member_token}

    def test_member_can_read_outsider_403_anonymous_401(self):
        params = {"subject_id": self.subject_id, "kp_id": self.kp_id, "practice": 1}
        r_member = self.client.get("/api/quiz/questions", headers=self.h(), params=params)
        self.assertEqual(r_member.status_code, 200, r_member.text)
        data = r_member.json()["data"]
        self.assertEqual(data["state"], "ready")
        self.assertEqual(data["kp"]["knowledge_point_id"], self.kp_id)
        raw = json.dumps(data, ensure_ascii=False)
        for forbidden in ("correct_option_id", "reference_answer", "explanation",
                          "权限测试解析-不得下发"):
            self.assertNotIn(forbidden, raw)

        r_outsider = self.client.get("/api/quiz/questions",
                                     headers=self.h(self.outsider_token), params=params)
        self.assertEqual(r_outsider.status_code, 403, r_outsider.text)
        r_anon = self.client.get("/api/quiz/questions", params=params)
        self.assertEqual(r_anon.status_code, 401, r_anon.text)

        # 旧分支同样受权限保护
        old_params = {"subject_id": self.subject_id, "knowledge_point": "权限知识点"}
        r_old_out = self.client.get("/api/quiz/questions",
                                    headers=self.h(self.outsider_token), params=old_params)
        self.assertEqual(r_old_out.status_code, 403, r_old_out.text)
        # 越权请求不会进入选题服务（更不会返回题目）
        with mock.patch("services.quiz_service.list_practice_questions") as svc:
            r_blocked = self.client.get("/api/quiz/questions",
                                        headers=self.h(self.outsider_token), params=params)
        self.assertEqual(r_blocked.status_code, 403, r_blocked.text)
        svc.assert_not_called()

    def test_teacher_can_read_course_subject(self):
        params = {"subject_id": self.subject_id, "kp_id": self.kp_id, "practice": 1}
        resp = self.client.get("/api/quiz/questions",
                               headers=self.h(self.teacher_token), params=params)
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["data"]["state"], "ready")


if __name__ == "__main__":
    unittest.main()
