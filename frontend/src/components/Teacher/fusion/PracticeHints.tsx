import React, { useId, useState } from 'react';
import { Button } from 'antd';
import './teacherFusion.css';

export interface PracticeHintsProps {
  /** 分步提示文本数组或换行分隔文本 */
  hints?: string[] | string | null;
  /** 学生点击查看提示时回调（用于向后端诚实上报 used_hint，避免虚高独立掌握度） */
  onReveal?: (shownCount: number) => void;
}

/** 一次一条分步提示（现场补测与讲评引导复用） */
const PracticeHints: React.FC<PracticeHintsProps> = ({ hints, onReveal }) => {
  const [shown, setShown] = useState(0);
  const hintId = useId();
  const lines = Array.isArray(hints)
    ? hints.map((line) => String(line).trim()).filter(Boolean)
    : String(hints || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  return (
    <div className="tf-practice-hints">
      <div id={hintId} role="region" aria-label="分步提示" aria-live="polite">
        {lines.slice(0, shown).map((line, idx) => (
          <p key={idx}>提示 {idx + 1}：{line}</p>
        ))}
      </div>
      {shown < lines.length && (
        <Button
          type="link"
          size="small"
          style={{ paddingLeft: 0 }}
          aria-expanded={shown > 0}
          aria-controls={hintId}
          onClick={() => {
            const next = shown + 1;
            setShown(next);
            onReveal?.(next);
          }}
        >
          {shown ? '再看一步提示' : '卡住时看提示'}
        </Button>
      )}
    </div>
  );
};

export default PracticeHints;
