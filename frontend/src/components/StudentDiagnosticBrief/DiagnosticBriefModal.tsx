import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button, Modal, Space, Typography, message } from 'antd';
import { DownloadOutlined, PrinterOutlined } from '@ant-design/icons';
import { buildBriefMarkdown, type DiagnosticBriefModel } from './briefModel';
import DiagnosticBriefSheet from './DiagnosticBriefSheet';
import './diagnosticBrief.css';

const { Text } = Typography;

export interface DiagnosticBriefModalProps {
  open: boolean;
  model: DiagnosticBriefModel | null;
  onClose: () => void;
}

/**
 * 个人学情诊断简报预览与打印 / PDF 保存弹窗。
 *
 * 打印防截断机制：
 * - 全站布局对 html/body/#root/.app-shell 设置了 `height: 100%; overflow: hidden;`；
 * - 打开时通过 Portal 直接将纯打印版 `DiagnosticBriefSheet` 挂载到 `document.body` 的
 *   `.diag-brief-print-portal`，并在 `body` 上添加 `zhixue-printing-brief` 类，
 *   打印时自动隐藏整个应用壳与弹窗外框，按 A4 规则自然分页、零内容截断。
 */
const DiagnosticBriefModal: React.FC<DiagnosticBriefModalProps> = ({ open, model, onClose }) => {
  useEffect(() => {
    if (!open || !model || typeof document === 'undefined') return undefined;
    document.body.classList.add('zhixue-printing-brief');
    return () => {
      document.body.classList.remove('zhixue-printing-brief');
    };
  }, [open, model]);

  const handlePrint = () => {
    if (!model) return;
    window.print();
  };

  const handleDownloadMarkdown = () => {
    if (!model) return;
    const md = buildBriefMarkdown(model);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeSubj = (model.subjectName || '学科').replace(/[\\/:*?"<>|]/g, '_');
    const datePart = model.generatedAt.slice(0, 10) || 'today';
    a.href = url;
    a.download = `个人学情诊断简报_${safeSubj}_${datePart}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    message.success('已导出 Markdown 简报');
  };

  return (
    <>
      <Modal
        open={open && Boolean(model)}
        onCancel={onClose}
        width={880}
        destroyOnHidden
        title={(
          <Space direction="vertical" size={2}>
            <span>个人学情诊断简报预览</span>
            <Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
              纯前端实时生成（零大模型调用）· 在系统打印对话框中选择「另存为 PDF」即可带走
            </Text>
          </Space>
        )}
        footer={(
          <Space wrap>
            <Button
              icon={<DownloadOutlined />}
              data-testid="brief-download-md"
              onClick={handleDownloadMarkdown}
            >
              导出 Markdown
            </Button>
            <Button
              type="primary"
              icon={<PrinterOutlined />}
              data-testid="brief-print-pdf"
              onClick={handlePrint}
            >
              打印 / 保存为 PDF
            </Button>
            <Button onClick={onClose}>关闭</Button>
          </Space>
        )}
      >
        {model && (
          <div style={{ maxHeight: '72vh', overflowY: 'auto', paddingRight: 4 }}>
            <DiagnosticBriefSheet model={model} testId="diagnostic-brief-preview" />
          </div>
        )}
      </Modal>

      {open && model && typeof document !== 'undefined' && createPortal(
        <div className="diag-brief-print-portal" aria-hidden="true">
          <DiagnosticBriefSheet model={model} testId="diagnostic-brief-print-sheet" />
        </div>,
        document.body,
      )}
    </>
  );
};

export default DiagnosticBriefModal;
