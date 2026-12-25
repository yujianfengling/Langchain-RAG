import React, { useMemo } from 'react';
import { Button, Card, Segmented, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { QuestionCircleOutlined, TrophyOutlined } from '@ant-design/icons';
import type { RankingRow, StudentTierRow } from '../../../api/teacher';
import './teacherFusion.css';

const { Text } = Typography;

export interface ClassRankingProps {
  rows: RankingRow[];
  className?: string;
  tiers?: StudentTierRow[];
  tierCounts?: { needs_attention: number; consolidating: number; on_track: number; inactive: number };
  tierFilter?: string;
  onTierFilterChange?: (next: string) => void;
  onOpenProfile: (studentId: string, displayName: string) => void;
  onOpenAttempts: (studentId: string, displayName: string) => void;
}

const TIER_COLORS: Record<string, string> = {
  needs_attention: 'error',
  consolidating: 'warning',
  on_track: 'success',
  inactive: 'default',
};

const bandColor = (rate: number): string => (
  rate >= 0.85 ? '#10b981' : rate >= 0.6 ? '#4f46e5' : rate >= 0.4 ? '#f59e0b' : '#ef4444'
);

/**
 * 班级学生得分率排名 + 分层预警统一视图
 * 并列同名次；无有效记录者不参与排名、绝不按 0 分处理。
 */
const ClassRanking: React.FC<ClassRankingProps> = ({
  rows, className, tiers, tierCounts, tierFilter = 'all', onTierFilterChange,
  onOpenProfile, onOpenAttempts,
}) => {
  const validCount = rows.filter((r) => r.score_rate != null).length;

  const tierByUser = useMemo(() => {
    const map = new Map<string, StudentTierRow>();
    (tiers || []).forEach((t) => map.set(t.user_id, t));
    return map;
  }, [tiers]);

  const visibleRows = useMemo(() => {
    if (!tiers?.length || tierFilter === 'all') return rows;
    return rows.filter((r) => tierByUser.get(r.user_id)?.tier === tierFilter);
  }, [rows, tiers, tierFilter, tierByUser]);

  return (
    <Card
      size="small"
      data-testid="class-ranking"
      title={
        <Space size={8} wrap>
          <TrophyOutlined style={{ color: '#d97706' }} />
          <span>学生分层与得分率排名{className ? ` · ${className}` : ''}</span>
          <Tag>{validCount}/{rows.length} 人有有效成绩</Tag>
        </Space>
      }
      extra={
        <Space size={10} wrap>
          {tierCounts && onTierFilterChange && (
            <Segmented
              size="small"
              value={tierFilter}
              onChange={(v) => onTierFilterChange(String(v))}
              options={[
                { label: `全部 (${rows.length})`, value: 'all' },
                { label: `需干预 (${tierCounts.needs_attention})`, value: 'needs_attention' },
                { label: `巩固中 (${tierCounts.consolidating})`, value: 'consolidating' },
                { label: `稳步 (${tierCounts.on_track})`, value: 'on_track' },
              ]}
            />
          )}
          <Tooltip title="按个人合并口径得分率（得分和 ÷ 满分和）排序，相同得分率并列同名次；无有效记录或待评分者不参与排名，绝不按 0 分计。">
            <Text type="secondary" style={{ fontSize: 12 }}>
              <QuestionCircleOutlined /> 口径说明
            </Text>
          </Tooltip>
        </Space>
      }
    >
      <Table<RankingRow>
        rowKey="user_id"
        size="small"
        dataSource={visibleRows}
        pagination={visibleRows.length > 10 ? { pageSize: 10, showSizeChanger: false } : false}
        scroll={{ x: 820 }}
        columns={[
          {
            title: '名次',
            dataIndex: 'rank',
            width: 64,
            render: (v: number | null) => (
              v != null
                ? <Tag color={v === 1 ? 'gold' : v <= 3 ? 'geekblue' : 'default'}>{v}</Tag>
                : <Text type="secondary">—</Text>
            ),
          },
          {
            title: '学生',
            dataIndex: 'display_name',
            width: 150,
            render: (name: string, r) => {
              const t = tierByUser.get(r.user_id);
              return (
                <Space size={6} wrap>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0 }}
                    onClick={() => onOpenProfile(r.user_id, name)}
                  >
                    {name}
                  </Button>
                  {t && t.tier !== 'inactive' && (
                    <Tag color={TIER_COLORS[t.tier] || 'default'} style={{ margin: 0, fontSize: 11 }}>
                      {t.tier_label}
                    </Tag>
                  )}
                </Space>
              );
            },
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
            width: 105,
            render: (_: unknown, r) => (r.full_score > 0 ? `${r.score} / ${r.full_score}` : '—'),
          },
          {
            title: '得分率',
            width: 90,
            render: (_: unknown, r) => (
              r.score_rate == null
                ? <Tag>{r.status}</Tag>
                : <Text strong>{(r.score_rate * 100).toFixed(1)}%</Text>
            ),
          },
          {
            title: '状态提示',
            width: 135,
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
