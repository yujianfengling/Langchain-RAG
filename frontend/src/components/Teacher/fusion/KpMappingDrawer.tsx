import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Button, Drawer, Empty, Segmented, Select, Space, Spin, Table, Tag, Typography, message,
} from 'antd';
import { CheckCircleOutlined, DisconnectOutlined, LinkOutlined, NodeIndexOutlined } from '@ant-design/icons';
import {
  bindCourseKpMapping,
  describeTeacherError,
  getCourseKpMappings,
  type CourseKpMappingItem,
  type CourseKpMappingOverview,
} from '../../../api/teacher';
import { matchStatusLabel } from '../../KnowledgeGraph/learningState';

const { Text } = Typography;

type MappingRow = CourseKpMappingItem & {
  stale_mapping?: boolean;
  stale_graph_node_id?: string | null;
  stale_graph_node_label?: string | null;
};

export interface KpMappingDrawerProps {
  open: boolean;
  courseId: string;
  onClose: () => void;
  onChanged?: () => void;
}

const STATUS_COLOR: Record<string, string> = {
  explicit: 'purple',
  exact: 'green',
  normalized: 'cyan',
  alias: 'blue',
  contained: 'gold',
  ambiguous: 'warning',
  stale_mapping: 'error',
  unmatched: 'default',
};

const statusLabel = (status: string): string =>
  status === 'stale_mapping' ? '原绑定节点已失效' : matchStatusLabel(status);

/**
 * 课程知识点 → 知识图谱节点映射治理抽屉
 *
 * 用于一键确认阶段一保守挂起的候选匹配（contained / ambiguous）、修复失效绑定（stale_mapping）或绑定未关联知识点。
 * 显式映射写入专用映射表（explicit 最高优先级），不污染公共图谱 JSON，不改动历史作答记录，支持随时解除。
 */
const KpMappingDrawer: React.FC<KpMappingDrawerProps> = ({ open, courseId, onClose, onChanged }) => {
  const [data, setData] = useState<CourseKpMappingOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [savingKpId, setSavingKpId] = useState<string | null>(null);
  const [filter, setFilter] = useState<'actionable' | 'all'>('actionable');
  const [draftNodeByKp, setDraftNodeByKp] = useState<Record<string, string>>({});
  const loadSeqRef = useRef(0);

  useEffect(() => {
    loadSeqRef.current += 1;
    setData(null);
    setFilter('actionable');
    setDraftNodeByKp({});
    setSavingKpId(null);
  }, [courseId]);

  const load = useCallback(async () => {
    if (!courseId) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const res = await getCourseKpMappings(courseId);
      if (seq !== loadSeqRef.current) return;
      const overview = res?.data ?? null;
      setData(overview);
      if (overview && overview.summary.actionable === 0) {
        setFilter('all');
      }
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      message.error(describeTeacherError(e, '加载知识点映射失败').message);
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [courseId]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const handleBind = async (kpId: string, graphNodeId: string | null) => {
    if (!courseId || savingKpId) return;
    const targetNodeId = graphNodeId?.trim() || null;
    setSavingKpId(kpId);
    let saved = false;
    try {
      try {
        await bindCourseKpMapping(courseId, { kp_id: kpId, graph_node_id: targetNodeId });
        saved = true;
      } catch (e) {
        message.error(describeTeacherError(e, '保存知识点映射失败').message);
        return;
      }
      if (saved) {
        setDraftNodeByKp((prev) => {
          if (!(kpId in prev)) return prev;
          const next = { ...prev };
          delete next[kpId];
          return next;
        });
        message.success(targetNodeId ? '已确认绑定到图谱节点' : '已解除显式绑定');
        onChanged?.();
        await load();
      }
    } finally {
      setSavingKpId(null);
    }
  };

  const rows = useMemo<MappingRow[]>(() => {
    const all = (data?.items || []) as MappingRow[];
    if (filter === 'all') return all;
    return all.filter((it) => !it.is_bound || it.needs_confirmation);
  }, [data?.items, filter]);

  const nodeOptions = useMemo(
    () => (data?.nodes || []).map((n) => ({ value: n.id, label: n.label })),
    [data?.nodes],
  );

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={780}
      zIndex={1080}
      destroyOnHidden
      title={
        <Space size={8}>
          <NodeIndexOutlined style={{ color: '#4f46e5' }} />
          <span>知识点与图谱映射核对</span>
          {data && (
            <Tag color={data.summary.actionable > 0 ? 'warning' : 'success'} style={{ margin: 0 }}>
              待处理 {data.summary.actionable} / 共 {data.summary.total}
            </Tag>
          )}
        </Space>
      }
    >
      <div data-testid="kp-mapping-drawer">
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message="为保证学情与先修诊断严谨，多候选歧义（ambiguous）与弱包含（contained）默认挂起不自动绑定。在此一键确认后立即对全班图谱与个人档案生效，且不会篡改历史作答。"
        />

        {loading && !data ? (
          <div style={{ padding: 40, textAlign: 'center' }}><Spin tip="正在读取课程知识点与图谱节点…" /></div>
        ) : !data?.has_graph ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前课程尚未生成知识图谱，请先在图谱面板生成图谱后再进行映射核对。" />
        ) : (
          <>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
              <Segmented
                value={filter}
                onChange={(v) => setFilter(v as 'actionable' | 'all')}
                options={[
                  { label: `待确认 / 未关联 (${data.summary.actionable})`, value: 'actionable' },
                  { label: `全部知识点 (${data.summary.total})`, value: 'all' },
                ]}
              />
              <Space size={12} style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
                <span>已绑定 <strong>{data.summary.bound}</strong></span>
                <span>待确认 <strong style={{ color: '#d97706' }}>{data.summary.pending_confirmation}</strong></span>
                <span>未匹配 <strong>{data.summary.unmatched}</strong></span>
              </Space>
            </div>

            {rows.length === 0 ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前所有知识点均已准确绑定到知识图谱节点" />
            ) : (
              <Table<MappingRow>
                rowKey="knowledge_point_id"
                size="small"
                pagination={{ pageSize: 8, hideOnSinglePage: true }}
                dataSource={rows}
                columns={[
                  {
                    title: '课程知识点',
                    dataIndex: 'knowledge_point',
                    width: 170,
                    render: (name: string) => <Text strong>{name}</Text>,
                  },
                  {
                    title: '当前状态',
                    width: 190,
                    render: (_: unknown, r: MappingRow) => {
                      const isStale = Boolean(r.stale_mapping)
                        || r.match_status === 'stale_mapping'
                        || (r.is_explicit && !r.graph_node_id);
                      const staleTarget = r.stale_graph_node_label || r.stale_graph_node_id;
                      return (
                        <Space direction="vertical" size={2}>
                          <Tag
                            color={isStale ? 'error' : (STATUS_COLOR[r.match_status] || 'default')}
                            style={{ margin: 0 }}
                            data-testid={isStale ? 'kp-stale-mapping-tag' : undefined}
                          >
                            {isStale ? statusLabel('stale_mapping') : statusLabel(r.match_status)}
                          </Tag>
                          {isStale && (
                            <Text type="danger" style={{ fontSize: 12 }}>
                              {staleTarget
                                ? `原节点「${staleTarget}」已不在当前图谱中，请重新绑定或解除`
                                : '原绑定节点已不在当前图谱中，请重新绑定或解除'}
                            </Text>
                          )}
                          {r.graph_node_label && (
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              <CheckCircleOutlined style={{ color: '#10b981', marginRight: 4 }} />
                              {r.graph_node_label}
                            </Text>
                          )}
                        </Space>
                      );
                    },
                  },
                  {
                    title: '候选认领与手动绑定',
                    render: (_: unknown, r: CourseKpMappingItem) => {
                      const picked = draftNodeByKp[r.knowledge_point_id] ?? (r.graph_node_id || '');
                      const busy = savingKpId === r.knowledge_point_id;
                      return (
                        <Space direction="vertical" size={6} style={{ width: '100%' }}>
                          {r.candidates.length > 0 && !r.is_bound && (
                            <Space size={4} wrap>
                              <Text type="secondary" style={{ fontSize: 12 }}>一键认领候选：</Text>
                              {r.candidates.map((cand) => {
                                const cid = cand.graph_node_id || '';
                                const clabel = cand.graph_node_label || cand.label || cid;
                                if (!cid) return null;
                                return (
                                  <Button
                                    key={cid}
                                    size="small"
                                    type="primary"
                                    ghost
                                    loading={busy}
                                    data-testid="kp-bind-candidate"
                                    data-kp-id={r.knowledge_point_id}
                                    data-node-id={cid}
                                    onClick={() => void handleBind(r.knowledge_point_id, cid)}
                                  >
                                    绑定「{clabel}」
                                  </Button>
                                );
                              })}
                            </Space>
                          )}
                          <Space size={6} wrap>
                            <Select
                              size="small"
                              showSearch
                              optionFilterProp="label"
                              placeholder="选择图谱节点"
                              style={{ width: 200 }}
                              value={picked || undefined}
                              options={nodeOptions}
                              onChange={(val) => setDraftNodeByKp((prev) => ({ ...prev, [r.knowledge_point_id]: val }))}
                            />
                            <Button
                              size="small"
                              icon={<LinkOutlined />}
                              disabled={!picked || picked === r.graph_node_id}
                              loading={busy}
                              data-testid="kp-bind-confirm"
                              data-kp-id={r.knowledge_point_id}
                              onClick={() => void handleBind(r.knowledge_point_id, picked)}
                            >
                              确认绑定
                            </Button>
                            {r.is_explicit && (
                              <Button
                                size="small"
                                danger
                                type="link"
                                icon={<DisconnectOutlined />}
                                loading={busy}
                                data-testid="kp-unbind-btn"
                                data-kp-id={r.knowledge_point_id}
                                onClick={() => void handleBind(r.knowledge_point_id, null)}
                              >
                                解除显式绑定
                              </Button>
                            )}
                          </Space>
                        </Space>
                      );
                    },
                  },
                ]}
              />
            )}
          </>
        )}
      </div>
    </Drawer>
  );
};

export default KpMappingDrawer;
