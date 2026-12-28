import React from 'react';
import { Button, Modal, Space, Tag, Typography } from 'antd';
import { ArrowRightOutlined, FileTextOutlined } from '@ant-design/icons';
import NoteView from './TutorWorkspace/NoteView';

const { Text } = Typography;

export interface ViewableArtifact {
  id: string;
  kind: string;
  kind_label?: string;
  title: string;
  content?: any;
  node_id?: string | null;
  subject_id?: string | null;
  updated_at?: string;
  edited?: boolean;
  stale?: boolean;
}

export interface ArtifactViewModalProps {
  open: boolean;
  artifact: ViewableArtifact | null;
  onClose: () => void;
  onOpenInTutor?: (artifact: ViewableArtifact) => void;
}

const ArtifactViewModal: React.FC<ArtifactViewModalProps> = ({
  open,
  artifact,
  onClose,
  onOpenInTutor,
}) => (
  <Modal
    open={open}
    title={(
      <Space size={8} wrap>
        <FileTextOutlined />
        <span>{artifact?.title || '学习成果'}</span>
        {artifact && <Tag color="green" style={{ margin: 0 }}>{artifact.kind_label || artifact.kind}</Tag>}
        {artifact?.edited && <Tag style={{ margin: 0 }}>已编辑</Tag>}
        {artifact?.stale && <Tag color="orange" style={{ margin: 0 }}>资料已更新</Tag>}
      </Space>
    )}
    width={680}
    onCancel={onClose}
    destroyOnHidden
    footer={(
      <Space wrap>
        {artifact && onOpenInTutor && (
          <Button
            type="primary"
            icon={<ArrowRightOutlined />}
            data-testid="artifact-modal-open-tutor"
            onClick={() => {
              onClose();
              onOpenInTutor(artifact);
            }}
          >
            在 AI 伴学中打开并继续
          </Button>
        )}
        <Button onClick={onClose}>关闭</Button>
      </Space>
    )}
  >
    {artifact && (
      <div data-testid="artifact-modal-body">
        {artifact.updated_at && (
          <div style={{ marginBottom: 10 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              更新于 {String(artifact.updated_at).replace('T', ' ').slice(0, 16)}
              {artifact.stale ? ' · 关联课件已有更新，建议回伴学复核' : ''}
            </Text>
          </div>
        )}
        <div
          style={{
            padding: '12px 14px',
            borderRadius: 10,
            background: '#fafbfc',
            border: '1px solid var(--color-border-light, #eef1f5)',
            maxHeight: '58vh',
            overflowY: 'auto',
          }}
        >
          <NoteView content={artifact.content} />
        </div>
      </div>
    )}
  </Modal>
);

export default ArtifactViewModal;
