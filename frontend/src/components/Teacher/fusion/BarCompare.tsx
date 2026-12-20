import React from 'react';
import { Empty, Tooltip, Typography } from 'antd';
import type { ClassCompareCell, ClassCompareRow } from '../../../api/teacher';
import './teacherFusion.css';

const { Text } = Typography;

export interface BarCompareProps {
  rows: ClassCompareRow[];
  classAId: string;
  classBId: string;
  classAName: string;
  classBName: string;
  scope: 'all' | 'common';
  onSelectKp?: (kpId: string) => void;
}

const pct = (r: number | null | undefined) => `${Math.round((r ?? 0) * 100)}%`;

/**
 * 同课程两班知识点分组横向条形图（消费真实 /analytics/compare 接口）
 * 严格区分「本次未测」「记录不足」「无法同题比较」「真实零分（0%）」。
 */
const BarCompare: React.FC<BarCompareProps> = ({
  rows, classAId, classBId, classAName, classBName, scope, onSelectKp,
}) => {
  if (!rows.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="两班在当前范围内暂无可对比的知识点作答" />;
  }

  const formatCell = (c?: ClassCompareCell): { label: string; rate: number | null; muted: boolean; tip: string } => {
    if (!c) return { label: '无数据', rate: null, muted: true, tip: '该班此知识点无统计记录' };
    if (scope === 'common') {
      if (c.status === '本次未测') {
        return { label: '本次未测', rate: null, muted: true, tip: '本次范围未覆盖此知识点，并非两班题目不同' };
      }
      if (c.status === '记录不足') {
        return { label: `记录不足 (${c.valid_attempts})`, rate: null, muted: true, tip: `仅 ${c.valid_attempts} 条有效作答，不按 0 分处理` };
      }
      if (!c.common) {
        return { label: '无法同题比较', rate: null, muted: true, tip: '两班没有共同的有效作答题目' };
      }
      return {
        label: `${pct(c.common.rate)} (${c.common.items}题)`,
        rate: c.common.rate,
        muted: false,
        tip: `共同题得分率 ${pct(c.common.rate)} = ${c.common.score}÷${c.common.full}（${c.common.events} 条有效 · ${c.common.items} 道共同题）`,
      };
    }
    if (c.status === '本次未测') return { label: '本次未测', rate: null, muted: true, tip: '该班尚未作答此知识点' };
    if (c.status === '记录不足') {
      return { label: `记录不足 (${c.valid_attempts})`, rate: null, muted: true, tip: `仅 ${c.valid_attempts} 条有效作答，不按 0 分处理` };
    }
    if (c.status === '真实零分') return { label: '0% (真实零分)', rate: 0, muted: false, tip: `${c.valid_attempts} 条有效作答，得分率确为 0` };
    if (c.rate == null) return { label: '无有效得分率', rate: null, muted: true, tip: '暂无可用于计算的得分记录' };
    return {
      label: `${pct(c.rate)} (${c.valid_attempts}条)`,
      rate: c.rate,
      muted: false,
      tip: `得分率 ${pct(c.rate)} = ${c.score}÷${c.max_score}（${c.valid_attempts} 条有效作答）`,
    };
  };

  return (
    <div className="tf-bc-wrap" data-testid="bar-compare">
      <div className="tf-bc-legend">
        <span className="tf-bc-legend-item"><i className="tf-bc-swatch is-a" />{classAName}</span>
        <span className="tf-bc-legend-item"><i className="tf-bc-swatch is-b" />{classBName}</span>
        <Text type="secondary" style={{ fontSize: 12 }}>
          口径：{scope === 'common' ? '仅比较两班共同题目' : '全部有效作答（得分和 ÷ 满分和）'}
        </Text>
      </div>
      {rows.map((row) => {
        const a = formatCell(row.cells[classAId]);
        const b = formatCell(row.cells[classBId]);
        return (
          <div className="tf-bc-row" key={row.id}>
            <button
              type="button"
              className="tf-bc-kp-btn"
              onClick={() => onSelectKp?.(row.id)}
              title={row.name}
            >
              {row.name}
            </button>
            <div className="tf-bc-bars">
              <Tooltip title={`${classAName} · ${a.tip}`}>
                <div className="tf-bc-bar-line">
                  <div className="tf-bc-track" onClick={() => onSelectKp?.(row.id)}>
                    {a.rate != null && (
                      <div className="tf-bc-fill is-a" style={{ width: `${Math.max(2, Math.round(a.rate * 100))}%` }} />
                    )}
                  </div>
                  <span className={`tf-bc-val${a.muted ? ' is-muted' : ''}`}>{a.label}</span>
                </div>
              </Tooltip>
              <Tooltip title={`${classBName} · ${b.tip}`}>
                <div className="tf-bc-bar-line">
                  <div className="tf-bc-track" onClick={() => onSelectKp?.(row.id)}>
                    {b.rate != null && (
                      <div className="tf-bc-fill is-b" style={{ width: `${Math.max(2, Math.round(b.rate * 100))}%` }} />
                    )}
                  </div>
                  <span className={`tf-bc-val${b.muted ? ' is-muted' : ''}`}>{b.label}</span>
                </div>
              </Tooltip>
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default BarCompare;
