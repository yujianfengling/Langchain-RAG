"""注册时教师身份认证与师生分端登录角色校验测试。"""

from __future__ import annotations

import os
import uuid
from unittest import mock

from fastapi.testclient import TestClient

from api.app import app
from services import auth_service


def test_teacher_registration_requires_valid_verification_and_role_login_separation():
    client = TestClient(app)
    tag = uuid.uuid4().hex[:6]

    # 1) 无认证码尝试注册教师账号 → 400 拒绝，且数据库中不会残留半成品学生账号
    bad_teacher_name = f"t_nocode_{tag}"
    r_bad = client.post(
        "/api/auth/register",
        json={
            "username": bad_teacher_name,
            "password": "password123",
            "display_name": "无码老师",
            "role": "teacher",
        },
    )
    assert r_bad.status_code == 400
    assert r_bad.json()["error_type"] == "invalid_invite"
    assert auth_service.get_user_by_username(bad_teacher_name) is None

    # 2) 管理员签发一次性教师邀请码 T-XXXXXXXX → 新教师在注册页直接完成认证并获得 teacher 角色
    admin_name = f"adm_{tag}"
    r_adm = client.post(
        "/api/auth/register",
        json={"username": admin_name, "password": "password123"},
    )
    assert r_adm.status_code == 200
    adm_token = r_adm.json()["data"]["token"]

    with mock.patch.dict(os.environ, {"ADMIN_USERS": admin_name}):
        inv_res = client.post(
            "/api/teacher/invites",
            headers={"X-User-Token": adm_token},
            json={"max_uses": 1, "note": "新入职教师注册"},
        )
        assert inv_res.status_code == 200
        invite_code = inv_res.json()["data"]["code"]

    teacher_name = f"t_ok_{tag}"
    r_teacher = client.post(
        "/api/auth/register",
        json={
            "username": teacher_name,
            "password": "password123",
            "display_name": "王老师",
            "role": "teacher",
            "teacher_code": invite_code,
        },
    )
    assert r_teacher.status_code == 200, r_teacher.text
    t_data = r_teacher.json()["data"]
    assert t_data["role"] == "teacher"

    # 同一一次性邀请码再次用于注册另一位教师 → 被拒绝
    r_reuse = client.post(
        "/api/auth/register",
        json={
            "username": f"t_dup_{tag}",
            "password": "password123",
            "role": "teacher",
            "teacher_code": invite_code,
        },
    )
    assert r_reuse.status_code == 400

    # 3) 部署级 TEACHER_REGISTER_PASSCODE 认证码同样支持直接注册教师
    with mock.patch.dict(os.environ, {"TEACHER_REGISTER_PASSCODE": "SCHOOL-2026-PASS"}):
        r_pass = client.post(
            "/api/auth/register",
            json={
                "username": f"t_pass_{tag}",
                "password": "password123",
                "display_name": "李老师",
                "role": "teacher",
                "teacher_code": "SCHOOL-2026-PASS",
            },
        )
        assert r_pass.status_code == 200
        assert r_pass.json()["data"]["role"] == "teacher"

    # 4) 分端登录入口校验：学生账号误选「我是教师」报 role_mismatch，教师账号误选「我是学生」同样拦截
    stu_name = f"stu_{tag}"
    client.post("/api/auth/register", json={"username": stu_name, "password": "password123"})

    stu_on_teacher_tab = client.post(
        "/api/auth/login",
        json={"username": stu_name, "password": "password123", "expected_role": "teacher"},
    )
    assert stu_on_teacher_tab.status_code == 403
    assert stu_on_teacher_tab.json()["error_type"] == "role_mismatch"

    teacher_on_student_tab = client.post(
        "/api/auth/login",
        json={"username": teacher_name, "password": "password123", "expected_role": "student"},
    )
    assert teacher_on_student_tab.status_code == 403
    assert teacher_on_student_tab.json()["error_type"] == "role_mismatch"

    teacher_ok = client.post(
        "/api/auth/login",
        json={"username": teacher_name, "password": "password123", "expected_role": "teacher"},
    )
    assert teacher_ok.status_code == 200
    assert teacher_ok.json()["data"]["role"] == "teacher"
