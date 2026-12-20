import React from 'react';
import { Button, Card, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { QuestionCircleOutlined, TrophyOutlined } from '@ant-design/icons';
import type { RankingRow } from '../../../api/teacher';
import './teacherFusion.css';

const { Text } = Typography;

export interface ClassRankingProps {
  rows: RankingRow[];
  className?: string;
  onOpenProfile: (studentId: string, displayName: string) => void;
  onOpenAttempts: (studentId: string, displayName: string) => void;
}

const bandColor = (rate: number): string => (
  rate >= 0.85 ? '#16a34a' : rate >= 0.6 ? '#2563eb' : rate >= 0.4 ? '#d97706' : '#dc2626'
);

/**
 * 班级学生得分率排名（并列同名次；无有效记录者不参与排名、绝不按 0 分处理）
 */
const ClassRanking: React.FC<ClassRankingProps> = ({
  rows, className, onOpenProfile, onOpenAttempts,
}) => {
  const validCount = rows.filter((r) => r.score_rate != null).length;

  return (
    <Card
      size="small"
      data-testid="class-ranking"
      title={
        <Space size={8}>
          <TrophyOutlined style={{ color: '#d97706' }} />
          <span>学生得分率排名{className ? ` · ${className}` : ''}</span>
          <Tag>{validCount}/{rows.length} 人有有效成绩</Tag>
        </Space>
      }
      extra={
        <Tooltip title="按个人合并口径得分率（得分和 ÷ 满分和）排序，相同得分率并列同名次；无有效记录或待评分者不参与排名，绝不按 0 分计。">
          <Text type="secondary" style={{ fontSize: 12 }}>
            <QuestionCircleOutlined /> 并列同名次口径
          </Text>
        </Tooltip>
      }
    >
      <Table<RankingRow>
        rowKey="user_id"
        size="small"
        dataSource={rows}
        pagination={rows.length > 10 ? { pageSize: 10, showSizeChanger: false } : false}
        scroll={{ x: 760 }}
        columns={[
          {
            title: '名次',
            dataIndex: 'rank',
            width: 70,
            render: (v: number | null) => (
              v != null
                ? <Tag color={v === 1 ? 'gold' : v <= 3 ? 'blue' : 'default'}>{v}</Tag>
                : <Text type="secondary">—</Text>
            ),
          },
          {
            title: '学生',
            dataIndex: 'display_name',
            width: 140,
            render: (name: string, r) => (
              <Button
                type="link"
                size="small"
                style={{ padding: 0 }}
                onClick={() => onOpenProfile(r.user_id, name)}
              >
                {name}
              </Button>
            ),
          },
          {
            title: '得分率水平（满格 100%）',
            render: (_: unknown, r) => (
              r.score_rate == null
                ? <Text type="secondary">{r.status}</Text>
                : (
                  <div className="tf-ranking-bar">
                    <i
                      style={{
                        width: `${Math.max(2, Math.round(r.score_rate * 100))}%`,
                        background: bandColor(r.score_rate),
                      }}
                    />
                  </div>
                )
            ),
          },
          {
            title: '得分 / 满分',
            width: 110,
            render: (_: unknown, r) => (r.full_score > 0 ? `${r.score} / ${r.full_score}` : '—'),
          },
          {
            title: '得分率',
            width: 100,
            render: (_: unknown, r) => (
              r.score_rate == null
                ? <Tag>{r.status}</Tag>
                : <Text strong>{(r.score_rate * 100).toFixed(1)}%</Text>
            ),
          },
          {
            title: '状态提示',
            width: 140,
            render: (_: unknown, r) => (
              <Space size={4} wrap>
                {r.pending_count > 0 && <Tag color="orange">待评 {r.pending_count}</Tag>}
                {r.unanswered_count > 0 && <Tag>未作答 {r.unanswered_count}</Tag>}
                {r.zero_count > 0 && <Tag color="red">零分 {r.zero_count}</Tag>}
              </Space>
            ),
          },
          {
            title: '操作',
            width: 150,
            render: (_: unknown, r) => (
              <Space size={0}>
                <Button size="small" type="link" onClick={() => onOpenProfile(r.user_id, r.display_name)}>
                  个人档案
                </Button>
                <Button size="small" type="link" onClick={() => onOpenAttempts(r.user_id, r.display_name)}>
                  答卷/改判
                </Button>
              </Space>
            ),
          },
        ]}
      />
    </Card>
  );
};

export default ClassRanking;
