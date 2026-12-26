"""阶段一：知识点证据详情 / 教师补测计数与隔离 / 现场补测不改 formal / 教师档案长期掌握。

覆盖契约 §4–§6：
- 学生证据：仅本人；按 kp_id 精确过滤，旧行仅完整名称精确回退，不混入子串/错 ID；
  学生响应脱敏（无答案/参考步骤/teacher_id），attempts_total 与 evidence_count 区分；
- 教师证据：require_class_teacher + _require_student_in_class 双校验；可看参考步骤/评分点；
  practice_records/practice_summary 仅当前知识点、当前学生；不泄露私聊/其他学生；
- 教师图谱：全部现场补测聚合（>100 条不截断）→ practice_summary_by_kp /
  practice_counts_by_kp_id / practice_unlinked_count / practice_scope；
- 现场补测校验：kp 属于课程学科、规范名回写；assignment 属于本班；original_attempt 属于该生同学科；
  失败 4xx 不写库；成功只写 live_pretest_records，不改 quiz_attempts/正式成绩/掌握度；
- 教师 profile：每个知识点带映射 + 全历史 learning_state，statistics_scope 区分正式成绩与长期掌握。
"""

from __future__ import annotations

import json
import uuid

from fastapi.testclient import TestClient

from api.app import app
from services import (
    assignment_service,
    auth_service,
    class_analytics,
    conversation_service,
    learning_data,
    learning_evidence,
    mastery_service,
    quiz_service,
    teacher_grading,
    teaching_data as td,
)
from services.teaching_data import TeachingError


def _write_graph(subject: str, nodes: list, edges: list | None = None) -> None:
    from pathlib import Path
    from config.path_config import get_data_dir
    from rag.vector_store import _safe_dir_name

    gdir = Path(get_data_dir()) / "knowledge_graph"
    gdir.mkdir(parents=True, exist_ok=True)
    (gdir / f"{_safe_dir_name(subject)}.json").write_text(
        json.dumps({"subject_id": subject, "nodes": nodes, "edges": edges or []},
                   ensure_ascii=False), encoding="utf-8")


def _login_headers(client: TestClient, username: str, password: str) -> dict:
    resp = client.post("/api/auth/login", json={"username": username, "password": password})
    assert resp.status_code == 200, resp.text
    return {"X-User-Token": resp.json()["data"]["token"]}


class TestKnowledgeEvidencePhase1:
    def setup_method(self) -> None:
        self.client = TestClient(app)
        sfx = uuid.uuid4().hex[:8]
        self.pw = "Pass12345!"
        self.t1_name, self.t2_name = f"ev_t1_{sfx}", f"ev_t2_{sfx}"
        self.s1_name, self.s2_name, self.s_other_name = (
            f"ev_s1_{sfx}", f"ev_s2_{sfx}", f"ev_other_{sfx}")
        t1 = auth_service.register_user(self.t1_name, self.pw, "王老师")
        t2 = auth_service.register_user(self.t2_name, self.pw, "李老师")
        s1 = auth_service.register_user(self.s1_name, self.pw, "甲同学")
        s2 = auth_service.register_user(self.s2_name, self.pw, "乙同学")
        so = auth_service.register_user(self.s_other_name, self.pw, "丙同学")
        auth_service.grant_role(t1["id"], auth_service.ROLE_TEACHER, reason="test")
        auth_service.grant_role(t2["id"], auth_service.ROLE_TEACHER, reason="test")
        self.t1_id, self.t2_id = t1["id"], t2["id"]
        self.s1_id, self.s2_id, self.s_other_id = s1["id"], s2["id"], so["id"]
        self.h_t1 = _login_headers(self.client, self.t1_name, self.pw)
        self.h_t2 = _login_headers(self.client, self.t2_name, self.pw)
        self.h_s1 = _login_headers(self.client, self.s1_name, self.pw)
        self.h_s2 = _login_headers(self.client, self.s2_name, self.pw)
        self.h_other = _login_headers(self.client, self.s_other_name, self.pw)

        r = self.client.post("/api/teacher/courses", headers=self.h_t1,
                             json={"title": f"证据课_{sfx}"})
        assert r.status_code == 200, r.text
        self.course_id = r.json()["data"]["id"]
        self.subject_id = r.json()["data"]["subject_id"]
        r = self.client.post(f"/api/teacher/courses/{self.course_id}/classes",
                             headers=self.h_t1, json={"name": "一班"})
        assert r.status_code == 200, r.text
        self.class_id = r.json()["data"]["id"]
        join_code = r.json()["data"]["join_code"]
        for h in (self.h_s1, self.h_s2):
            rj = self.client.post("/api/student/courses/join", headers=h,
                                  json={"code": join_code})
            assert rj.status_code == 200, rj.text

        self.kp_name = "整式化简"
        self.kp_id = learning_data.ensure_knowledge_point(self.subject_id, self.kp_name, source="test")
        self.kp2_name = "整式加减"
        self.kp2_id = learning_data.ensure_knowledge_point(self.subject_id, self.kp2_name, source="test")
        self.other_subject = "ev_other_sub_" + sfx
        self.other_kp_id = learning_data.ensure_knowledge_point(
            self.other_subject, "其他学科知识点", source="test")
        _write_graph(self.subject_id, [
            {"id": "g1", "label": self.kp_name},
            {"id": "g2", "label": self.kp2_name},
        ], [])

    # ---------- helpers ----------

    def _questions(self):
        tag = uuid.uuid4().hex[:8]
        q1 = quiz_service.persist_questions(self.subject_id, self.kp_name, [{
            "type": "single_choice",
            "question": f"【{tag}】化简 2(a-b)+2a-5b 的结果是？",
            "options": ["A. 4a-7b", "B. 4a+7b", "C. 7b-4a", "D. 4b-7a"],
            "answer": "A",
            "explanation": f"EXPLANATION_SECRET_{tag}",
        }], source="quiz")[0]
        q2 = quiz_service.persist_questions(self.subject_id, self.kp_name, [{
            "type": "short_answer",
            "question": f"【{tag}】写出 2(a-b)+2a-5b 的化简步骤。",
            "answer": f"REF_ANSWER_SECRET_{tag}",
            "explanation": f"EXPLANATION_SECRET_{tag}",
            "full_score": 2.0,
            "scoring_points": [
                {"id": "P1", "label": "正确去括号", "full_score": 1.0},
                {"id": "P2", "label": "正确合并同类项", "full_score": 1.0},
            ],
            "reference_steps": [f"REF_STEP_A_{tag}", f"REF_STEP_B_{tag}"],
        }], source="quiz")[0]
        return tag, q1, q2

    def _insert_legacy_attempt(self, *, attempt_id: str, user_id: str, kp_id: str,
                               kp_name: str, is_correct: int = 0,
                               question_id: str | None = None,
                               attempt_kind: str = "independent",
                               attempt_no: int = 1) -> None:
        conn = learning_data._get_db()
        try:
            learning_data.ensure_columns(conn, "quiz_attempts")
            conn.execute(
                """INSERT INTO quiz_attempts
                   (id, user_id, subject_id, question_id, knowledge_point_id,
                    knowledge_point_name, attempt_no, attempt_kind, is_correct,
                    grade_status, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                (attempt_id, user_id, self.subject_id,
                 question_id or f"q_legacy_{attempt_id}", kp_id, kp_name,
                 attempt_no, attempt_kind, is_correct, "graded",
                 learning_data._now()))
            conn.commit()
        finally:
            conn.close()

    # ---------- tests ----------

    def test_student_evidence_self_only_exact_filter_and_desensitized(self):
        tag, q1, q2 = self._questions()
        a1 = quiz_service.submit_attempt(self.s1_id, q1["id"], "B", f"e1-{tag}", self.subject_id)
        quiz_service.report_error_cause(a1["attempt_id"], self.s1_id,
                                        "concept_confusion", "符号抄反了")
        s2_att = quiz_service.submit_attempt(self.s2_id, q1["id"], "A", f"e2-{tag}", self.subject_id)
        with self._patch_grade(True, "AI 判对"):
            a2 = quiz_service.submit_attempt(
                self.s1_id, q2["id"], "2a-2b+2a-5b", f"e3-{tag}", self.subject_id,
                student_steps=["2a-2b+2a-5b", "4a-7b"])
        teacher_grading.regrade_attempt(
            self.t1_id, self.class_id, a2["attempt_id"], False, "漏写合并步骤")
        q3 = quiz_service.persist_questions(self.subject_id, self.kp_name, [{
            "type": "short_answer", "question": f"【{tag}】待评分题",
            "answer": "待评参考答案", "explanation": "待评解析",
        }], source="quiz")[0]
        with self._patch_grade(None):
            pending = quiz_service.submit_attempt(
                self.s1_id, q3["id"], "尚未判定", f"e4-{tag}", self.subject_id)

        url = f"/api/student/knowledge-points/{self.kp_id}/evidence"
        r = self.client.get(url, params={"subject_id": self.subject_id}, headers=self.h_s1)
        assert r.status_code == 200, r.text
        data = r.json()["data"]
        assert data["subject_id"] == self.subject_id
        assert data["knowledge_point"] == {"id": self.kp_id, "name": self.kp_name}
        assert data["mapping"]["graph_node_id"] == "g1"
        assert data["mapping"]["match_status"] == "exact"
        assert data["mapping"]["map_match_status"] == "unmatched"
        assert "graph_match_candidates" in data["mapping"]
        ls = data["learning_state"]
        for key in ("display_status", "display_status_label", "status_reason",
                    "mastery_level", "evidence_count", "correct_count", "wrong_count",
                    "mistake_count", "consolidated", "spaced_review", "first_correct_at",
                    "last_correct_at", "last_evidence_at", "bkt_p_known", "bkt_confidence",
                    "retrievability", "due_date", "overdue", "lapses"):
            assert key in ls, key
        assert ls["display_status"] == "weak" and ls["display_status_label"] == "优先巩固"
        # attempts_total=3（含待评分），有效证据=2（q1 独立错 + q2 改判错）——不能拿 attempts 当 evidence_count
        assert data["attempts_total"] == 3
        assert len(data["attempts"]) == 3
        assert ls["evidence_count"] == 2
        assert ls["wrong_count"] == 2 and ls["correct_count"] == 0
        assert ls["mastery_level"] == 0.25
        assert ls["mistake_count"] == 2
        assert data["recommended_action"]["type"] == "adaptive_quiz"
        assert data["prerequisite_diagnosis"] is None
        assert data["statistics_scope"]["mastery"] == "all_history"
        assert data["statistics_scope"]["mastery_label"] == "长期知识掌握（全部历史有效作答）"
        assert data["evidence_filter"]["knowledge_point_id"] == self.kp_id
        assert data["evidence_filter"]["legacy_name_fallback"] is False
        assert data["sources"]

        by_id = {a["attempt_id"]: a for a in data["attempts"]}
        a1v = by_id[a1["attempt_id"]]
        assert a1v["is_correct"] is False and a1v["error_code"] == "concept_confusion"
        assert a1v["error_label"] == "概念混淆" and a1v["error_note"] == "符号抄反了"
        assert a1v["latest_effective"] is True and a1v["counted_in_mastery"] is True
        a2v = by_id[a2["attempt_id"]]
        assert a2v["teacher_regraded"] is True
        assert a2v["original_is_correct"] is True
        assert a2v["teacher_is_correct"] is False
        assert a2v["teacher_reason"] == "漏写合并步骤"
        assert a2v["grade_status"] == "teacher_regraded"
        assert a2v["teacher_graded_at"]
        assert a2v["student_steps"] == ["2a-2b+2a-5b", "4a-7b"]
        a3v = by_id[pending["attempt_id"]]
        assert a3v["is_correct"] is None and a3v["result_status"] == "pending_grade"
        assert a3v["counted_in_mastery"] is False and a3v["latest_effective"] is False

        # 学生响应不得包含答案 / 参考步骤 / 解释 / 内部教师身份字段
        forbidden = {"correct_option_id", "correct_option_text", "reference_answer",
                     "reference_steps", "explanation", "teacher_id", "teacher_user_id",
                     "scoring_points"}
        for a in data["attempts"]:
            assert not (forbidden & set(a)), forbidden & set(a)
        raw = json.dumps(data, ensure_ascii=False)
        assert f"REF_ANSWER_SECRET_{tag}" not in raw
        assert f"REF_STEP_A_{tag}" not in raw and f"EXPLANATION_SECRET_{tag}" not in raw

        # 错题本仅当前 KP、不含答案（第三阶段新增脱敏课件定位元数据 textbook_source，支持直达原页对照）
        assert {w["question_id"] for w in data["wrong_questions"]} == {q1["id"], q2["id"]}
        for w in data["wrong_questions"]:
            assert set(w) == {"question_id", "stem", "error_code", "error_label",
                              "error_note", "last_attempt_at", "textbook_source"}
            assert "correct_option_text" not in w and "reference_answer" not in w

        # 只能访问本人：s2 看到的是自己的 1 条作答（不是 s1 的）
        r2 = self.client.get(url, params={"subject_id": self.subject_id}, headers=self.h_s2)
        assert r2.status_code == 200, r2.text
        d2 = r2.json()["data"]
        assert d2["attempts_total"] == 1
        assert [a["attempt_id"] for a in d2["attempts"]] == [s2_att["attempt_id"]]
        assert d2["learning_state"]["correct_count"] == 1
        assert d2["learning_state"]["evidence_count"] == 1
        assert d2["learning_state"]["display_status"] == "developing"

        # 非学科成员（未入班）→ 403；kp 不属于 subject / 不存在 → 404
        r_out = self.client.get(url, params={"subject_id": self.subject_id}, headers=self.h_other)
        assert r_out.status_code == 403, r_out.text
        r_cross = self.client.get(
            f"/api/student/knowledge-points/{self.other_kp_id}/evidence",
            params={"subject_id": self.subject_id}, headers=self.h_s1)
        assert r_cross.status_code == 404, r_cross.text
        r_missing = self.client.get(
            "/api/student/knowledge-points/kp_not_exist/evidence",
            params={"subject_id": self.subject_id}, headers=self.h_s1)
        assert r_missing.status_code == 404, r_missing.text
        r_anon = self.client.get(url, params={"subject_id": self.subject_id})
        assert r_anon.status_code in (401, 403)

        # 同 subject 的另一个知识点（无 mastery 行、无作答）→ 未评估，不按 0 分
        r_un = self.client.get(
            f"/api/student/knowledge-points/{self.kp2_id}/evidence",
            params={"subject_id": self.subject_id}, headers=self.h_s1)
        assert r_un.status_code == 200, r_un.text
        du = r_un.json()["data"]
        assert du["attempts_total"] == 0 and du["attempts"] == []
        assert du["learning_state"]["display_status"] == "unassessed"
        assert du["learning_state"]["evidence_count"] == 0
        assert du["learning_state"]["mastery_level"] is None
        assert du["mapping"]["graph_node_id"] == "g2"
        assert du["recommended_action"]["type"] == "adaptive_quiz"

    def test_legacy_rows_only_exact_full_name_fallback_not_substring_or_wrong_id(self):
        uid = uuid.uuid4().hex[:8]
        ok_id = f"att_legacy_ok_{uid}"
        name_id = f"att_legacy_name_{uid}"
        substr_id = f"att_legacy_substr_{uid}"
        wrongid_id = f"att_legacy_wrongid_{uid}"
        # 正常精确 kp_id 行
        self._insert_legacy_attempt(attempt_id=ok_id, user_id=self.s1_id,
                                    kp_id=self.kp_id, kp_name=self.kp_name,
                                    is_correct=1)
        # 旧行 kp_id 为空、全名完全相等 → 唯一允许的回退
        self._insert_legacy_attempt(attempt_id=name_id, user_id=self.s1_id,
                                    kp_id="", kp_name=self.kp_name, is_correct=0)
        # 旧行但只是子串相似 → 不得混入
        self._insert_legacy_attempt(attempt_id=substr_id, user_id=self.s1_id,
                                    kp_id="", kp_name="整式化", is_correct=0)
        # 有非空 kp_id 但属于别的知识点（即使名称写成当前 KP）→ 按 ID 精确，不得混入
        self._insert_legacy_attempt(attempt_id=wrongid_id, user_id=self.s1_id,
                                    kp_id=self.kp2_id, kp_name=self.kp_name, is_correct=0)

        url = f"/api/student/knowledge-points/{self.kp_id}/evidence"
        r = self.client.get(url, params={"subject_id": self.subject_id}, headers=self.h_s1)
        assert r.status_code == 200, r.text
        data = r.json()["data"]
        ids = {a["attempt_id"] for a in data["attempts"]}
        assert ids == {ok_id, name_id}
        assert substr_id not in ids and wrongid_id not in ids
        assert data["attempts_total"] == 2
        assert data["evidence_filter"]["legacy_name_fallback"] is True
        assert data["evidence_filter"]["legacy_name_fallback_rows"] == 1
        # 旧行回退的 attempt 的 knowledge_point_id 补为当前 KP 稳定 ID（不混成别的 KP）
        legacy = next(a for a in data["attempts"] if a["attempt_id"] == name_id)
        assert legacy["knowledge_point_id"] == self.kp_id
        # 有效证据：最新一次（旧行）为错，另有一题正 → 1 对 1 错
        assert data["learning_state"]["evidence_count"] == 2
        assert data["learning_state"]["wrong_count"] == 1
        assert data["learning_state"]["correct_count"] == 1
        # 反查 kp2：只包含 wrongid 行，不包含名称写成 kp1 的旧行
        r2 = self.client.get(
            f"/api/student/knowledge-points/{self.kp2_id}/evidence",
            params={"subject_id": self.subject_id}, headers=self.h_s1)
        ids2 = {a["attempt_id"] for a in r2.json()["data"]["attempts"]}
        assert ids2 == {wrongid_id}

    def test_teacher_evidence_permissions_answers_and_practice_scope(self):
        tag, q1, q2 = self._questions()
        a1 = quiz_service.submit_attempt(self.s1_id, q1["id"], "B", f"te1-{tag}", self.subject_id)
        s2_att = quiz_service.submit_attempt(self.s2_id, q1["id"], "A", f"te2-{tag}", self.subject_id)
        with self._patch_grade(True, "AI 判对"):
            a2 = quiz_service.submit_attempt(
                self.s1_id, q2["id"], "2a-2b+2a-5b", f"te3-{tag}", self.subject_id,
                student_steps=["2a-2b+2a-5b", "4a-7b"])
        teacher_grading.regrade_attempt(
            self.t1_id, self.class_id, a2["attempt_id"], False, "符号错",
            scoring_detail=[
                {"point_id": "P1", "label": "正确去括号", "full_score": 1.0,
                 "earned_score": 1.0, "ok": True},
                {"point_id": "P2", "label": "正确合并同类项", "full_score": 1.0,
                 "earned_score": 0.0, "ok": False},
            ])

        # 现场补测：本 KP 1 条 + 旧行唯一名称 1 条（应包含）；其他 KP / 错 ID / 其他学生排除
        common = dict(course_id=self.course_id, class_id=self.class_id, teacher_id=self.t1_id)
        rec1 = td.create_live_pretest_record(
            student_id=self.s1_id, judge_kind="mid_wrong", knowledge_point_id=self.kp_id,
            knowledge_point_name=self.kp_name, supports="现场符号错", follow_up="重做两题",
            **common)
        rec2 = td.create_live_pretest_record(
            student_id=self.s1_id, judge_kind="manual", knowledge_point_id=self.kp2_id,
            knowledge_point_name=self.kp2_name, supports="其他 KP",
            **common)
        rec3 = td.create_live_pretest_record(
            student_id=self.s1_id, judge_kind="manual", knowledge_point_name=self.kp_name,
            supports="旧行无ID", **common)
        rec4 = td.create_live_pretest_record(
            student_id=self.s1_id, judge_kind="manual", knowledge_point_id=self.kp2_id,
            knowledge_point_name=self.kp_name, supports="ID 是别的 KP",
            **common)
        rec5 = td.create_live_pretest_record(
            student_id=self.s2_id, judge_kind="manual", knowledge_point_id=self.kp_id,
            knowledge_point_name=self.kp_name, supports="其他学生",
            **common)

        # 私聊绝不应进入证据
        conv = conversation_service.create_conversation(self.s1_id, "私密会话")
        cid = conv["id"] if isinstance(conv, dict) else conv
        conversation_service.add_message(cid, "user", "绝密私聊内容_EVIDENCE_XYZ999")

        url = (f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}"
               f"/knowledge-points/{self.kp_id}/evidence")
        r = self.client.get(url, headers=self.h_t1)
        assert r.status_code == 200, r.text
        data = r.json()["data"]
        assert data["class_id"] == self.class_id
        assert data["course_id"] == self.course_id
        assert data["student_id"] == self.s1_id
        assert "绝密私聊内容_EVIDENCE_XYZ999" not in json.dumps(data, ensure_ascii=False)
        assert data["attempts_total"] == 2
        assert data["learning_state"]["display_status"] == "weak"
        assert data["teaching_suggestion"]
        # 现场补测按 ID；旧行仅唯一名称回退
        assert {x["id"] for x in data["practice_records"]} == {rec1["id"], rec3["id"]}
        assert data["practice_summary"]["count"] == 2
        assert data["practice_summary"]["latest_judge_kind"] in ("mid_wrong", "manual")
        assert data["practice_summary"]["latest_judge_label"]
        assert data["practice_summary"]["latest_record_id"] in (rec1["id"], rec3["id"])
        assert "practice_records" in data and "teaching_suggestion" in data

        # 教师可看参考步骤 / 参考答案 / 评分点 / 正确选项文本
        by_id = {a["attempt_id"]: a for a in data["attempts"]}
        q2v = by_id[a2["attempt_id"]]
        assert q2v["reference_steps"] == [f"REF_STEP_A_{tag}", f"REF_STEP_B_{tag}"]
        assert q2v["reference_answer"] == f"REF_ANSWER_SECRET_{tag}"
        assert "correct_option_id" in q2v  # 简答题无选项，字段可为 None
        assert len(q2v["scoring_points"]) == 2
        assert q2v["scoring_points"][0]["earned_score"] == 1.0
        assert q2v["scoring_points"][1]["earned_score"] == 0.0
        assert by_id[a1["attempt_id"]]["correct_option_text"] == "4a-7b"
        assert by_id[a1["attempt_id"]]["teacher_regraded"] is False

        # 权限：其他教师 / 学生本人 / 非本班学生 / 跨学科 KP / 不存在 KP → 4xx
        assert self.client.get(url, headers=self.h_t2).status_code == 403
        assert self.client.get(url, headers=self.h_s1).status_code == 403
        r_out = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s_other_id}"
            f"/knowledge-points/{self.kp_id}/evidence", headers=self.h_t1)
        assert r_out.status_code in (403, 404), r_out.text
        r_cross = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}"
            f"/knowledge-points/{self.other_kp_id}/evidence", headers=self.h_t1)
        assert r_cross.status_code == 404, r_cross.text
        r_missing = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}"
            f"/knowledge-points/kp_missing/evidence", headers=self.h_t1)
        assert r_missing.status_code == 404, r_missing.text

        # 教师看 s2：只含 s2 自己的作答与补测，不混入 s1
        r_s2 = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s2_id}"
            f"/knowledge-points/{self.kp_id}/evidence", headers=self.h_t1)
        assert r_s2.status_code == 200, r_s2.text
        d_s2 = r_s2.json()["data"]
        assert [a["attempt_id"] for a in d_s2["attempts"]] == [s2_att["attempt_id"]]
        assert {x["id"] for x in d_s2["practice_records"]} == {rec5["id"]}
        assert d_s2["practice_summary"]["count"] == 1
        assert "supports" in json.dumps(d_s2, ensure_ascii=False)

        # 学生本人证据：practice_feedback 只含 s1 当前 KP 的 2 条脱敏建议；无 teacher_id；
        # 且看不到参考步骤/scoring_points
        rs = self.client.get(
            f"/api/student/knowledge-points/{self.kp_id}/evidence",
            params={"subject_id": self.subject_id}, headers=self.h_s1)
        assert rs.status_code == 200, rs.text
        ds = rs.json()["data"]
        assert {x["id"] for x in ds["practice_feedback"]} == {rec1["id"], rec3["id"]}
        for x in ds["practice_feedback"]:
            assert "teacher_id" not in x and "created_by" not in x
            assert x["is_formal_score"] is False
        for a in ds["attempts"]:
            for key in ("reference_steps", "reference_answer", "correct_option_text",
                        "scoring_points"):
                assert key not in a
        assert "现场符号错" in json.dumps(ds, ensure_ascii=False)

    def test_live_pretest_validation_isolated_from_formal_mastery_and_counts(self):
        tag, q1, q2 = self._questions()
        a1 = quiz_service.submit_attempt(self.s1_id, q1["id"], "B", f"lp1-{tag}", self.subject_id)
        s2_att = quiz_service.submit_attempt(self.s2_id, q1["id"], "A", f"lp2-{tag}", self.subject_id)

        def _formal_snapshot():
            conn = learning_data._get_db()
            try:
                n_att = conn.execute("SELECT COUNT(*) AS c FROM quiz_attempts").fetchone()["c"]
            finally:
                conn.close()
            mastery = {}
            for p in mastery_service.list_mastery(self.s1_id, self.subject_id):
                eff = mastery_service.effective_learning_metrics(p)
                mastery[p["knowledge_point"]] = (
                    eff["mastery_level"], eff["evidence_count"],
                    eff["wrong_count"], eff["consolidated"])

            prof = class_analytics.student_profile_detail(self.t1_id, self.class_id, self.s1_id)
            return {
                "attempts": n_att,
                "mastery": mastery,
                "earned": prof["summary"]["earned_score"],
                "full": prof["summary"]["full_score"],
                "rate": prof["summary"]["score_rate"],
                "finding": prof["summary"]["finding_count"],
                "practice": prof["summary"]["practice_count"],
            }

        before = _formal_snapshot()
        pretest_url = f"/api/teacher/classes/{self.class_id}/live-pretests"
        # 1) 有效 knowledge_point_id + 误传的图谱 label → 规范名 kp_name 回写
        r_ok = self.client.post(pretest_url, headers=self.h_t1, json={
            "student_id": self.s1_id, "judge_kind": "mid_wrong",
            "knowledge_point_id": self.kp_id,
            "knowledge_point_name": "图谱节点label误传",
            "supports": "现场符号错", "follow_up": "重做两题",
        })
        assert r_ok.status_code == 200, r_ok.text
        rec = r_ok.json()["data"]
        assert rec["knowledge_point_id"] == self.kp_id
        assert rec["knowledge_point_name"] == self.kp_name
        rows_after_ok = td.list_live_pretest_records(
            self.class_id, student_id=self.s1_id, limit=None)
        assert len(rows_after_ok) == 1

        # 2) 非法引用 → 4xx 且不写库
        # 2a. KP 属于其他学科
        r_bad_kp = self.client.post(pretest_url, headers=self.h_t1, json={
            "student_id": self.s1_id, "judge_kind": "manual",
            "knowledge_point_id": self.other_kp_id,
        })
        assert 400 <= r_bad_kp.status_code < 500, r_bad_kp.text
        # 2b. assignment 属于其他班级
        other_class = td.create_class(self.course_id, "二班", self.t1_id)
        asg = assignment_service.create_assignment(
            self.t1_id, self.course_id, class_id=other_class["id"],
            title="外班作业", knowledge_points=[self.kp_name])
        r_bad_asg = self.client.post(pretest_url, headers=self.h_t1, json={
            "student_id": self.s1_id, "judge_kind": "manual",
            "knowledge_point_id": self.kp_id, "assignment_id": asg["id"],
        })
        assert 400 <= r_bad_asg.status_code < 500, r_bad_asg.text
        # 2c. original_attempt_id 属于其他学生
        r_bad_att = self.client.post(pretest_url, headers=self.h_t1, json={
            "student_id": self.s1_id, "judge_kind": "manual",
            "knowledge_point_id": self.kp_id, "original_attempt_id": s2_att["attempt_id"],
        })
        assert 400 <= r_bad_att.status_code < 500, r_bad_att.text
        # 2d. original_attempt_id 不存在
        r_bad_att2 = self.client.post(pretest_url, headers=self.h_t1, json={
            "student_id": self.s1_id, "judge_kind": "manual",
            "knowledge_point_id": self.kp_id, "original_attempt_id": "att_not_exist",
        })
        assert 400 <= r_bad_att2.status_code < 500, r_bad_att2.text
        # 2e. 非本班教师 / 非本班学生 → 403，也不得写入
        r_bad_teacher = self.client.post(pretest_url, headers=self.h_t2, json={
            "student_id": self.s1_id, "judge_kind": "manual", "knowledge_point_id": self.kp_id})
        assert r_bad_teacher.status_code == 403
        r_bad_student = self.client.post(pretest_url, headers=self.h_s2, json={
            "student_id": self.s1_id, "judge_kind": "manual", "knowledge_point_id": self.kp_id})
        assert r_bad_student.status_code == 403
        rows_after_bad = td.list_live_pretest_records(
            self.class_id, student_id=self.s1_id, limit=None)
        assert len(rows_after_bad) == 1

        # 3) 只成功保存才 +1；不改 quiz_attempts / 掌握度 / 正式成绩
        before_graph = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/graph",
            headers=self.h_t1)
        assert before_graph.status_code == 200, before_graph.text
        gd = before_graph.json()["data"]
        assert gd["practice_summary_by_kp"][self.kp_id]["count"] == 1
        assert gd["practice_counts_by_kp_id"][self.kp_id] == 1
        assert gd["practice_counts_by_kp"][self.kp_name] == 1
        assert gd["practice_unlinked_count"] == 0
        assert gd["practice_scope"]["total_records"] == 1
        assert gd["practice_scope"]["limited"] is False
        node_g1 = next(n for n in gd["graph"]["nodes"] if n["id"] == "g1")
        assert node_g1["learning_state"]["knowledge_point_links"][0]["knowledge_point"] == self.kp_name
        assert node_g1["learning_state"]["display_status"] == "weak"

        after = _formal_snapshot()
        assert after["attempts"] == before["attempts"]
        assert after["mastery"] == before["mastery"]
        assert after["earned"] == before["earned"]
        assert after["full"] == before["full"]
        assert after["rate"] == before["rate"]
        assert after["finding"] == before["finding"]
        assert after["practice"] == before["practice"] + 1

        # 教师证据 practice_records 只含当前 KP
        ev_url = (f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}"
                  f"/knowledge-points/{self.kp_id}/evidence")
        ev = self.client.get(ev_url, headers=self.h_t1).json()["data"]
        assert [x["id"] for x in ev["practice_records"]] == [rec["id"]]
        assert ev["practice_summary"]["count"] == 1
        assert ev["practice_summary"]["latest_judge_label"] == "去括号/符号（现场）"
        assert ev["practice_summary"]["latest_supports"] == "现场符号错"
        assert ev["practice_summary"]["latest_follow_up"] == "重做两题"

        # 4) 只传 knowledge_point_name 且唯一匹配 → 自动补 ID（规范名）
        r_name = self.client.post(pretest_url, headers=self.h_t1, json={
            "student_id": self.s1_id, "judge_kind": "correct",
            "knowledge_point_name": self.kp_name,
        })
        assert r_name.status_code == 200, r_name.text
        assert r_name.json()["data"]["knowledge_point_id"] == self.kp_id
        # 5) 只传名称但不唯一/不匹配 → 不绑定 ID，计入 unlinked，不污染 KP 计数
        r_unlinked = self.client.post(pretest_url, headers=self.h_t1, json={
            "student_id": self.s1_id, "judge_kind": "manual",
            "knowledge_point_name": "整式化",
        })
        assert r_unlinked.status_code == 200, r_unlinked.text
        assert r_unlinked.json()["data"]["knowledge_point_id"] is None
        # 6) 其他 KP 的补测计入自己的 ID，不影响当前 KP
        self.client.post(pretest_url, headers=self.h_t1, json={
            "student_id": self.s1_id, "judge_kind": "manual",
            "knowledge_point_id": self.kp2_id,
        })
        g2 = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/graph",
            headers=self.h_t1).json()["data"]
        assert g2["practice_summary_by_kp"][self.kp_id]["count"] == 2
        assert g2["practice_counts_by_kp_id"][self.kp_id] == 2
        assert g2["practice_summary_by_kp"][self.kp2_id]["count"] == 1
        assert g2["practice_counts_by_kp_id"][self.kp2_id] == 1
        assert g2["practice_counts_by_kp"][self.kp_name] == 2
        assert g2["practice_counts_by_kp"]["整式化"] == 1
        assert g2["practice_unlinked_count"] == 1
        assert g2["practice_scope"]["total_records"] == 4
        # 学生证据的 practice_feedback 只含当前 KP（3 条：mid_wrong + correct + 旧行 name-only？）
        sev = self.client.get(
            f"/api/student/knowledge-points/{self.kp_id}/evidence",
            params={"subject_id": self.subject_id}, headers=self.h_s1).json()["data"]
        assert sev["practice_feedback"], "应有当前 KP 的脱敏补测建议"
        assert all(x.get("knowledge_point_name") == self.kp_name
                   for x in sev["practice_feedback"])
        assert len(sev["practice_feedback"]) == 2  # r_ok + r_name（不含 unlinked / kp2）
        assert all("teacher_id" not in x for x in sev["practice_feedback"])

    def test_teacher_graph_aggregates_all_pretests_beyond_100_and_resolves_legacy(self):
        common = dict(course_id=self.course_id, class_id=self.class_id, teacher_id=self.t1_id)
        # 105 条当前 KP 记录（超过旧 100 上限，必须全部计入）
        for i in range(105):
            td.create_live_pretest_record(
                student_id=self.s1_id, judge_kind="mid_wrong",
                knowledge_point_id=self.kp_id, knowledge_point_name=self.kp_name,
                supports=f"观察{i}", **common)
        # 1 条旧行无 kp id、唯一全名 → 应归入当前 KP
        legacy = td.create_live_pretest_record(
            student_id=self.s1_id, judge_kind="manual",
            knowledge_point_name=self.kp_name, supports="旧行唯一名称", **common)
        # 2 条其他 KP
        for i in range(2):
            td.create_live_pretest_record(
                student_id=self.s1_id, judge_kind="manual",
                knowledge_point_id=self.kp2_id, knowledge_point_name=self.kp2_name,
                supports=f"其他{i}", **common)
        # 1 条无法关联的未知名称
        td.create_live_pretest_record(
            student_id=self.s1_id, judge_kind="manual",
            knowledge_point_name="完全未知的考点", supports="未关联", **common)
        # 1 条其他学生
        td.create_live_pretest_record(
            student_id=self.s2_id, judge_kind="manual",
            knowledge_point_id=self.kp_id, knowledge_point_name=self.kp_name,
            supports="其他学生", **common)
        # 1 条错误 ID（属于 kp2 但名称写成 kp1）→ 按 ID 归 kp2，不混入 kp1
        wrong_id = td.create_live_pretest_record(
            student_id=self.s1_id, judge_kind="manual",
            knowledge_point_id=self.kp2_id, knowledge_point_name=self.kp_name,
            supports="错ID", **common)
        assert wrong_id["id"]

        r = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/graph",
            headers=self.h_t1)
        assert r.status_code == 200, r.text
        d = r.json()["data"]
        # s1 总数 = 105 + 1 legacy + 2 kp2 + 1 unknown + 1 wrong_id = 110
        assert d["practice_scope"]["total_records"] == 110
        assert d["practice_scope"]["limited"] is False
        assert d["practice_summary_by_kp"][self.kp_id]["count"] == 106
        assert d["practice_counts_by_kp_id"][self.kp_id] == 106
        assert d["practice_summary_by_kp"][self.kp2_id]["count"] == 3
        assert d["practice_counts_by_kp_id"][self.kp2_id] == 3
        assert d["practice_unlinked_count"] == 1
        # 按名称兼容口径：105 + legacy 1 + 错ID行（name 写成 kp1）1 = 107
        assert d["practice_counts_by_kp"][self.kp_name] == 107
        assert d["practice_counts_by_kp"][self.kp2_name] == 2
        assert d["practice_counts_by_kp"]["完全未知的考点"] == 1
        assert d["practice_counts_by_kp"].get("错ID") is None
        assert d["practice_summary_by_kp"][self.kp_id]["latest_record_id"]
        assert d["practice_summary_by_kp"][self.kp_id]["count"] > 100
        assert d["exists"] is True
        assert d["practice_counts_by_kp"][self.kp_name] != 100

    def test_teacher_profile_has_mapping_long_term_state_and_scope(self):
        tag, q1, q2 = self._questions()
        quiz_service.submit_attempt(self.s1_id, q1["id"], "B", f"pr1-{tag}", self.subject_id)
        with self._patch_grade(True, "AI 判对"):
            quiz_service.submit_attempt(
                self.s1_id, q2["id"], "2a-2b+2a-5b", f"pr2-{tag}", self.subject_id)
        r = self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/profile",
            headers=self.h_t1)
        assert r.status_code == 200, r.text
        data = r.json()["data"]
        assert data["knowledge_points"], "应有当前范围正式成绩知识点"
        for row in data["knowledge_points"]:
            for key in ("graph_node_id", "graph_node_label", "match_status",
                        "graph_match_candidates", "map_node_id", "map_match_status",
                        "learning_state"):
                assert key in row, key
            assert isinstance(row["learning_state"], dict)
            assert "display_status" in row["learning_state"]
            assert "evidence_count" in row["learning_state"]
        row = next(k for k in data["knowledge_points"] if k["knowledge_point"] == self.kp_name)
        assert row["graph_node_id"] == "g1"
        assert row["match_status"] == "exact"
        assert row["map_node_id"] is None
        assert row["map_match_status"] == "unmatched"
        ls = row["learning_state"]
        # 全历史长期掌握：q1 错 + q2 对 → weak（同一题最新有效口径）
        assert ls["display_status"] == "weak"
        assert ls["evidence_count"] == 2
        assert ls["wrong_count"] == 1 and ls["correct_count"] == 1
        assert ls["mastery_level"] == 0.5
        # 五状态正式成绩字段保留：q1 单选错(0/1) + q2 简答对(2/2) → 2/3
        assert row["score_rate"] == round(2 / 3, 4)
        assert row["valid_count"] == 2
        assert row["status"] in ("真实零分", "部分失分", "满分掌握", "待评分", "无记录")

        scope = data["statistics_scope"]
        assert scope["formal_assignment"]["assignment_id"] is None
        assert scope["formal_assignment"]["days"] == 30
        assert scope["mastery"]["scope"] == "all_history"
        assert scope["mastery"]["label"] == "长期知识掌握（全部历史有效作答）"
        assert scope["mastery"]["assignment_independent"] is True
        assert scope["note"]

        # 权限：其他教师 / 非本班学生不可读
        assert self.client.get(
            f"/api/teacher/classes/{self.class_id}/students/{self.s1_id}/profile",
            headers=self.h_t2).status_code == 403

    @staticmethod
    def _patch_grade(is_correct, reason="判分"):
        from unittest.mock import patch
        if is_correct is None:
            return patch("services.quiz_service.grade_short_answer_with_ai", return_value=None)
        return patch("services.quiz_service.grade_short_answer_with_ai",
                     return_value={"is_correct": is_correct, "reason": reason})
