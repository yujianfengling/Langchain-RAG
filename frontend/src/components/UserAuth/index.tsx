import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert, Button, Form, Input, Modal, Segmented, Space, Typography,
} from 'antd';
import {
  IdcardOutlined, KeyOutlined, LoginOutlined, SolutionOutlined, UserOutlined,
} from '@ant-design/icons';
import { useAuth, notifyAuthChanged } from '../../context/AuthContext';

const { Text } = Typography;

/**
 * 师生分端登录 / 注册组件
 *
 * - 显式区分「我是学生」与「我是教师」两个入口，登录后分别直达学生端与教师工作台；
 * - 注册时若选择「我是教师」，直接在注册页完成教师邀请码 / 认证码核验，无需先注册学生再去设置页二次开通。
 */
const UserAuth: React.FC<{ block?: boolean; inline?: boolean }> = ({ block, inline }) => {
  const navigate = useNavigate();
  const { login, register } = useAuth();
  const [open, setOpen] = useState(false);
  const [roleTab, setRoleTab] = useState<'student' | 'teacher'>('student');
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form] = Form.useForm();

  const handleSubmit = async () => {
    let values: any;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      let authedUser;
      if (mode === 'login') {
        authedUser = await login(values.username.trim(), values.password, roleTab);
      } else {
        authedUser = await register(
          values.username.trim(),
          values.password,
          values.display_name?.trim(),
          {
            role: roleTab,
            teacherCode: roleTab === 'teacher' ? values.teacher_code?.trim() : undefined,
          },
        );
      }
      setOpen(false);
      form.resetFields();
      notifyAuthChanged();
      const isTeacher = authedUser?.role === 'teacher' || authedUser?.role === 'admin';
      navigate(isTeacher ? '/teacher' : '/me', { replace: true });
    } catch (e: any) {
      const detail = e?.response?.data?.message || e?.response?.data?.detail;
      setError(detail || e?.message || '操作失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  const renderFormBody = () => (
    <div>
      {/* 1) 师生身份切换 */}
      <Segmented
        block
        size="large"
        value={roleTab}
        style={{ marginBottom: 14, padding: 3 }}
        onChange={(val) => {
          setRoleTab(val as 'student' | 'teacher');
          setError(null);
        }}
        options={[
          {
            value: 'student',
            label: (
              <Space size={6}>
                <UserOutlined />
                <span style={{ fontWeight: 600 }}>我是学生</span>
              </Space>
            ),
          },
          {
            value: 'teacher',
            label: (
              <Space size={6}>
                <SolutionOutlined />
                <span style={{ fontWeight: 600 }}>我是教师</span>
              </Space>
            ),
          },
        ]}
      />

      {/* 2) 角色说明横条 */}
      <div
        style={{
          marginBottom: 14,
          padding: '8px 12px',
          borderRadius: 8,
          background: roleTab === 'teacher' ? '#eff6ff' : '#f0fdf4',
          border: `1px solid ${roleTab === 'teacher' ? '#bfdbfe' : '#bbf7d0'}`,
          fontSize: 12,
          color: roleTab === 'teacher' ? '#1e40af' : '#166534',
        }}
      >
        {roleTab === 'teacher'
          ? (mode === 'login'
              ? '教师端专属入口：登录后直接进入课程创建、班级管理、资料备课与班级学情工作台。'
              : '教师注册认证：填写工号与教师身份认证码（邀请码），注册后直接获得完整授课权限。')
          : (mode === 'login'
              ? '学生端专属入口：登录后直接进入个人学情档案、AI 伴学、班级课程与个人资料库。'
              : '学生注册：创建账号后即可加入老师班级或建立个人资料库开始学习。')}
      </div>

      {error && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={error} />}

      <Form form={form} layout="vertical" requiredMark={false} onFinish={handleSubmit}>
        <Form.Item
          name="username"
          label={roleTab === 'teacher' ? '教师工号 / 账号' : '学生学号 / 账号'}
          rules={[{ required: true, message: roleTab === 'teacher' ? '请输入教师工号或账号' : '请输入学生学号或账号' }]}
        >
          <Input
            prefix={<IdcardOutlined style={{ color: '#94a3b8' }} />}
            autoComplete="username"
            placeholder={roleTab === 'teacher' ? '例如 T202501 或 teacher_wang' : '例如 20250101 或 student_li'}
          />
        </Form.Item>

        {mode === 'register' && (
          <Form.Item
            name="display_name"
            label={roleTab === 'teacher' ? '教师姓名' : '学生姓名（可选）'}
            rules={roleTab === 'teacher' ? [{ required: true, message: '请填写教师展示姓名（学生将在课程中看到）' }] : undefined}
          >
            <Input placeholder={roleTab === 'teacher' ? '例如 王老师' : '例如 张三'} />
          </Form.Item>
        )}

        {mode === 'register' && roleTab === 'teacher' && (
          <Form.Item
            name="teacher_code"
            label="教师身份认证码"
            extra="填写管理员或已认证教师签发的邀请码（形如 T-1A2B3C4D），或学校统一教师认证码"
            rules={[{ required: true, message: '教师注册必须填写有效的教师身份认证码' }]}
          >
            <Input
              prefix={<KeyOutlined style={{ color: '#2563eb' }} />}
              placeholder="例如 T-1A2B3C4D"
              maxLength={32}
            />
          </Form.Item>
        )}

        <Form.Item
          name="password"
          label="登录密码"
          rules={[
            { required: true, message: '请输入密码' },
            { min: 6, message: '密码至少 6 位' },
          ]}
        >
          <Input.Password
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            placeholder={mode === 'login' ? '请输入密码' : '请设置至少 6 位密码'}
          />
        </Form.Item>

        <Button type="primary" htmlType="submit" size="large" block loading={submitting}>
          {mode === 'login'
            ? (roleTab === 'teacher' ? '进入教师工作台' : '进入学生学习空间')
            : (roleTab === 'teacher' ? '完成认证并注册教师账号' : '注册学生账号')}
        </Button>
      </Form>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {mode === 'login' ? '首次使用知学？' : '已经拥有账号？'}
        </Text>
        <Button
          type="link"
          size="small"
          style={{ padding: 0 }}
          onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(null); }}
        >
          {mode === 'login'
            ? (roleTab === 'teacher' ? '去认证注册教师账号 →' : '立即注册学生账号 →')
            : '返回账号登录 →'}
        </Button>
      </div>
    </div>
  );

  if (inline) {
    return renderFormBody();
  }

  return (
    <>
      <Button
        block={block !== false}
        size="small"
        icon={<LoginOutlined />}
        onClick={() => { setMode('login'); setError(null); setOpen(true); }}
      >
        登录 / 注册
      </Button>
      <Modal
        title={mode === 'login' ? '登录知学' : '注册知学账号'}
        open={open}
        onCancel={() => setOpen(false)}
        footer={null}
        destroyOnHidden
      >
        {renderFormBody()}
      </Modal>
    </>
  );
};

// 兼容旧引用：事件常量与广播函数转发到 AuthContext
export { AUTH_CHANGED_EVENT, notifyAuthChanged } from '../../context/AuthContext';

export default UserAuth;
