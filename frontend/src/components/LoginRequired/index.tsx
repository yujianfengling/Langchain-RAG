import React from 'react';
import { Alert, Card, Typography } from 'antd';
import UserAuth from '../UserAuth';

const { Title, Text } = Typography;

/**
 * 未登录 / 登录已过期时的统一分端入口卡片
 */
const LoginRequired: React.FC<{ reason?: 'anonymous' | 'expired' }> = ({ reason = 'anonymous' }) => (
  <div style={{
    width: 420, maxWidth: 'calc(100vw - 32px)', margin: '7vh auto 32px',
  }}>
    <div style={{ textAlign: 'center', marginBottom: 18 }}>
      <Text type="secondary" style={{ fontSize: 12, letterSpacing: 1 }}>知学 · RAG 智慧教育平台</Text>
      <Title level={3} style={{ margin: '6px 0 4px' }}>欢迎使用知学</Title>
      <Text type="secondary" style={{ fontSize: 13 }}>
        学生端与教师端独立工作台，请选择身份登录或注册
      </Text>
    </div>
    {reason === 'expired' && (
      <Alert
        type="warning" showIcon style={{ marginBottom: 14 }}
        message="登录状态已失效，请重新登录"
      />
    )}
    <Card styles={{ body: { padding: '20px 22px 18px' } }} style={{ borderRadius: 14, boxShadow: '0 6px 24px rgba(15, 23, 42, 0.05)' }}>
      <UserAuth inline />
    </Card>
  </div>
);

export default LoginRequired;
