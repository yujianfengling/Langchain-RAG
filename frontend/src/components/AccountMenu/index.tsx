import React from 'react';
import { Button, Dropdown, Space, Typography } from 'antd';
import {
  BulbOutlined, LogoutOutlined, SafetyCertificateOutlined, SettingOutlined,
  SolutionOutlined, UserOutlined,
} from '@ant-design/icons';
import UserAvatar from '../UserAvatar';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import UserAuth from '../UserAuth';

const { Text } = Typography;

/**
 * 师生分端账号菜单：学生只展示学生学习入口，教师只展示教师工作台与邀请码设置。
 */
const AccountMenu: React.FC<{
  compact?: boolean;
  inline?: boolean;
  placement?: 'topRight' | 'bottomRight' | 'bottomLeft';
  onOpenProfile?: () => void;
}> = ({
  compact, inline, placement = 'bottomRight', onOpenProfile,
}) => {
  const navigate = useNavigate();
  const { status, user, logout } = useAuth();

  if (status !== 'authenticated' || !user) {
    if (status === 'initializing') {
      return (
        <Button type="text" block style={{ height: 'auto', padding: '6px 8px' }} loading>
          正在恢复登录状态…
        </Button>
      );
    }
    return <UserAuth />;
  }

  const isTeacher = user.role === 'teacher' || user.role === 'admin';
  const roleLabel = user.role === 'admin' ? '管理员' : isTeacher ? '教师' : '学生';

  const items = isTeacher
    ? [
        { key: 'who', label: `${user.display_name || user.username} · ${roleLabel}`, disabled: true },
        { type: 'divider' as const },
        { key: 'workbench', icon: <SolutionOutlined />, label: '教师工作台' },
        { key: 'account', icon: <SafetyCertificateOutlined />, label: '账号与同事认证码' },
        { key: 'settings', icon: <SettingOutlined />, label: '系统与运行状态' },
        { type: 'divider' as const },
        { key: 'logout', icon: <LogoutOutlined />, label: '退出登录', danger: true },
      ]
    : [
        { key: 'who', label: `${user.display_name || user.username} · ${roleLabel}`, disabled: true },
        { type: 'divider' as const },
        { key: 'profile', icon: <UserOutlined />, label: '个人学情档案' },
        { key: 'preference', icon: <BulbOutlined />, label: 'AI 讲解偏好' },
        { key: 'settings', icon: <SettingOutlined />, label: '系统设置' },
        { type: 'divider' as const },
        { key: 'logout', icon: <LogoutOutlined />, label: '退出登录', danger: true },
      ];

  const onClick = async ({ key }: { key: string }) => {
    if (key === 'workbench') navigate('/teacher');
    else if (key === 'profile') { if (onOpenProfile) onOpenProfile(); else navigate('/me'); }
    else if (key === 'account') navigate('/settings?tab=account');
    else if (key === 'settings') navigate(isTeacher ? '/settings?tab=system' : '/settings');
    else if (key === 'preference') navigate('/settings?tab=appearance');
    else if (key === 'logout') {
      await logout();
      navigate('/');
    }
  };

  return (
    <Dropdown menu={{ items, onClick }} trigger={['click']} placement={placement}>
      <Button
        type="text"
        block={!inline}
        className="app-account-trigger"
        style={{ height: 'auto', padding: inline ? '4px 6px' : '6px 8px', textAlign: 'left' }}
      >
        <Space size={8} style={{ width: inline ? 'auto' : '100%' }}>
          <UserAvatar user={user} size={28} />
          {!compact && (
            <Text style={{ maxWidth: 120, fontSize: 13 }} ellipsis>
              {user.display_name || user.username}
            </Text>
          )}
        </Space>
      </Button>
    </Dropdown>
  );
};

export default AccountMenu;
