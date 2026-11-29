import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Button, Card, Descriptions, List, Popconfirm, Space, Tag, Tooltip,
  Typography, message,
} from 'antd';
import { IdcardOutlined, TeamOutlined } from '@ant-design/icons';
import apiClient from '../../api/axios';
import { isLoggedIn } from '../../api/auth';
import { AUTH_CHANGED_EVENT } from '../UserAuth';

const { Text } = Typography;

interface RoleInfo {
  role: 'student' | 'teacher' | 'admin';
  source: string;
  can_create_course: boolean;
  policy: string;
}

interface InvitePolicy {
  is_admin: boolean;
  can_issue: boolean;
  max_ttl_days: number;
  max_uses: number;
  quota: number | null;
  reason: string;
}

interface InviteRow {
  code: string;
  max_uses: number;
  used_count: number;
  expires_at?: string | null;
  revoked_at?: string | null;
}

const SOURCE_LABEL: Record<string, string> = {
  env: '系统白名单认证',
  invite: '教师注册邀请码认证',
  passcode: '学校教师认证码注册',
  admin: '管理员授权',
  course: '历史教师账号',
  none: '未认证',
  unknown: '已认证',
};

/**
 * 教师专属：认证信息与新同事注册邀请码签发面板
 * （学生端不挂载此组件；新教师直接在注册界面输入邀请码一次性完成认证注册）
 */
const TeacherActivation: React.FC = () => {
  const [role, setRole] = useState<RoleInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState<{ code: string; expires_at: string; max_uses: number } | null>(null);
  const [policy, setPolicy] = useState<InvitePolicy | null>(null);
  const [invites, setInvites] = useState<InviteRow[]>([]);

  const load = useCallback(async () => {
    if (!isLoggedIn()) {
      setRole(null);
      return;
    }
    try {
      const res: any = await apiClient.get('/teacher/role');
      setRole(res?.data || null);
    } catch {
      setRole(null);
    }
  }, []);

  const loadInvites = useCallback(async () => {
    try {
      const res: any = await apiClient.get('/teacher/invites');
      setPolicy(res?.data?.policy || null);
      setInvites(res?.data?.invites || []);
    } catch {
      setPolicy(null);
      setInvites([]);
    }
  }, []);

  useEffect(() => {
    void load();
    const onAuth = () => { void load(); };
    window.addEventListener(AUTH_CHANGED_EVENT, onAuth);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, onAuth);
  }, [load]);

  useEffect(() => {
    if (role && (role.role === 'teacher' || role.role === 'admin')) void loadInvites();
    else { setPolicy(null); setInvites([]); }
  }, [role, loadInvites]);

  const revoke = async (target: string) => {
    setBusy(true);
    try {
      await apiClient.post(`/teacher/invites/${target}/revoke`);
      message.success('邀请码已撤销');
      await loadInvites();
    } catch (e: any) {
      message.error(e?.response?.data?.message || '撤销失败');
    } finally {
      setBusy(false);
    }
  };

  const createInvite = async () => {
    setBusy(true);
    try {
      const res: any = await apiClient.post('/teacher/invites', { max_uses: 1 });
      setInvite(res?.data || null);
      message.success('新教师注册邀请码已生成');
      await loadInvites();
    } catch (e: any) {
      message.error(e?.response?.data?.message || '生成失败');
    } finally {
      setBusy(false);
    }
  };

  const activeInvites = invites.filter((i) => {
    if (i.revoked_at) return false;
    if ((i.used_count || 0) >= (i.max_uses || 1)) return false;
    if (i.expires_at && new Date(i.expires_at) < new Date()) return false;
    return true;
  });

  if (!role || (role.role !== 'teacher' && role.role !== 'admin')) {
    return null;
  }

  return (
    <Card size="small" type="inner" title={<Space><IdcardOutlined />教师认证与同事注册邀请码</Space>}>
      <Space direction="vertical" style={{ width: '100%' }} size={12}>
        <Descriptions size="small" column={2}>
          <Descriptions.Item label="认证身份">
            <Tag color={role.role === 'admin' ? 'gold' : 'blue'}>
              {role.role === 'admin' ? '系统管理员 / 教师' : '认证授课教师'}
            </Tag>
          </Descriptions.Item>
          <Descriptions.Item label="认证通道">
            <Text type="secondary">{SOURCE_LABEL[role.source] || role.source}</Text>
          </Descriptions.Item>
        </Descriptions>

        <Space wrap>
          <Tooltip title={policy && !policy.can_issue ? policy.reason : ''}>
            <Button
              type="primary"
              ghost
              icon={<TeamOutlined />}
              loading={busy}
              disabled={!policy?.can_issue}
              onClick={createInvite}
            >
              签发新教师注册认证码
            </Button>
          </Tooltip>
          <Text type="secondary" style={{ fontSize: 12 }}>
            新同事在注册页选择「我是教师」并填入该认证码即可直接注册教师账号（与给学生的 6 位班级码不同）。
          </Text>
        </Space>

        {policy && !policy.can_issue && (
          <Alert
            type="info"
            showIcon
            message="当前仅管理员可签发新教师认证码"
            description={
              <span>
                如需允许已认证教师签发，可由管理员在环境变量配置 <Text code>TEACHER_CAN_INVITE=1</Text>，
                或配置学校统一教师注册认证码 <Text code>TEACHER_REGISTER_PASSCODE</Text>。
              </span>
            }
          />
        )}

        {invite && (
          <Alert
            type="success"
            showIcon
            message={<span>新教师注册认证码：<Text code copyable>{invite.code}</Text></span>}
            description={`有效期至 ${String(invite.expires_at).slice(0, 10)}，可用 ${invite.max_uses} 次。转交同事在「注册 → 我是教师」填写即可。`}
          />
        )}

        {activeInvites.length > 0 && (
          <List
            size="small"
            header={
              <Text type="secondary" style={{ fontSize: 12 }}>
                有效未使用的教师认证码（{activeInvites.length}）
              </Text>
            }
            dataSource={activeInvites}
            renderItem={(it) => (
              <List.Item
                actions={[
                  <Popconfirm
                    key="r"
                    title="撤销该教师认证码？"
                    description="撤销后立即失效，已注册成功的教师账号不受影响。"
                    okText="撤销"
                    cancelText="取消"
                    onConfirm={() => revoke(it.code)}
                  >
                    <Button type="link" size="small" danger>撤销</Button>
                  </Popconfirm>,
                ]}
              >
                <Space size={8} wrap>
                  <Text code copyable>{it.code}</Text>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {String(it.expires_at || '').slice(0, 10) || '长期'} 到期 · 已用 {it.used_count || 0}/{it.max_uses || 1}
                  </Text>
                </Space>
              </List.Item>
            )}
          />
        )}
      </Space>
    </Card>
  );
};

export default TeacherActivation;
