import React, { useEffect, useState } from 'react';
import { Alert, Button, Drawer, Empty, Space, Spin, Tag, Typography } from 'antd';
import { BookOutlined, LeftOutlined, RightOutlined } from '@ant-design/icons';
import apiClient, { authHeaders } from '../api/axios';

const PdfCanvasViewer = React.lazy(() => import('./PdfViewer/PdfCanvasViewer'));

const { Text, Paragraph } = Typography;

export interface TextbookSourceMeta {
  doc_id?: string | null;
  file_name?: string | null;
  /** 0 基页码（page_index 标准口径） */
  page?: number | null;
  /** 1 基展示页码 */
  display_page?: number | null;
  printed_page?: string | number | null;
  snippet?: string | null;
  bbox?: number[] | null;
  image_width?: number | null;
  image_height?: number | null;
}

export function formatTextbookSourceLabel(tb?: TextbookSourceMeta | null): string {
  if (!tb) return '';
  const name = (tb.file_name || tb.doc_id || '课程课件').replace(/^f:/, '');
  const disp = tb.display_page ?? (tb.page != null ? Number(tb.page) + 1 : null);
  const printed = tb.printed_page ? `（印刷页 ${tb.printed_page}）` : '';
  return disp != null ? `${name} · 第 ${disp} 页${printed}` : `${name}${printed}`;
}

interface PageEntry {
  page_no: number;
  text?: string;
  snippet?: string;
  has_image?: boolean;
}

/**
 * 课件原页定位与高亮预览抽屉
 *
 * 优先顺序：
 * 1. 若原件为可读 PDF，拉取二进制并用 PdfCanvasViewer 精确渲染目标页与 bbox 高亮；
 * 2. 若无原 PDF（如 PPT/转换页索引或离线索引页），读取 page_index 页面图（WebP）或该页真实文本片段；
 * 3. 若均不可达，展示题目记录的真实摘录或权限/缺失说明，绝不编造页码或正文。
 */
const TextbookPageDrawer: React.FC<{
  open: boolean;
  subjectId: string;
  source: TextbookSourceMeta | null;
  onClose: () => void;
}> = ({ open, subjectId, source, onClose }) => {
  const rawName = (source?.file_name || source?.doc_id || '').replace(/^f:/, '').trim();
  const anchorPage1 = source?.display_page != null
    ? Math.max(1, Number(source.display_page))
    : (source?.page != null ? Math.max(1, Number(source.page) + 1) : 1);

  const [curPage1, setCurPage1] = useState<number>(anchorPage1);
  const [loading, setLoading] = useState(false);
  const [pdfBuffer, setPdfBuffer] = useState<ArrayBuffer | null>(null);
  const [pagesMeta, setPagesMeta] = useState<PageEntry[]>([]);
  const [pageImageUrl, setPageImageUrl] = useState<string | null>(null);
  const [loadNotice, setLoadNotice] = useState<string | null>(null);

  useEffect(() => {
    setCurPage1(anchorPage1);
  }, [anchorPage1, rawName, open]);

  // 1) 打开时加载 PDF 二进制或页面索引列表
  useEffect(() => {
    if (!open || !subjectId || !rawName) {
      setPdfBuffer(null);
      setPagesMeta([]);
      setLoadNotice(null);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setPdfBuffer(null);
    setPagesMeta([]);
    setLoadNotice(null);

    (async () => {
      const isPdf = rawName.toLowerCase().endsWith('.pdf');
      if (isPdf) {
        try {
          const resp = await fetch(
            `/api/knowledge/${encodeURIComponent(subjectId)}/documents/${encodeURIComponent(rawName)}/file`,
            { headers: authHeaders() },
          );
          if (resp.ok) {
            const buf = await resp.arrayBuffer();
            if (!cancelled && buf.byteLength > 0) {
              setPdfBuffer(buf);
              setLoading(false);
              return;
            }
          } else if (resp.status === 403) {
            if (!cancelled) {
              setLoadNotice('当前课程未公开该课件原文件（或尚未上传至本班资料库），已展示题目关联的出处摘录。');
              setLoading(false);
            }
            return;
          }
        } catch {
          /* 继续尝试 page_index 回退 */
        }
      }

      // 回退：读取 page_index 文档页列表
      try {
        const res: any = await apiClient.get(
          `/knowledge/${encodeURIComponent(subjectId)}/documents/${encodeURIComponent(rawName)}/pages`,
        );
        const list: PageEntry[] = res?.data?.pages || res?.pages || [];
        if (!cancelled) {
          setPagesMeta(list);
          if (!list.length) {
            setLoadNotice('该课件暂未生成逐页索引，以下展示题目关联的出处摘录。');
          }
        }
      } catch (e: any) {
        if (!cancelled) {
          const detail = e?.response?.data?.detail || e?.response?.data?.message;
          setLoadNotice(detail || '未找到对应课件原文件或逐页索引，以下展示题目关联的出处摘录。');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [open, subjectId, rawName]);

  // 2) 非 PDF 预览模式下，按当前页尝试读取渲染好的页面图 WebP
  useEffect(() => {
    if (!open || !subjectId || !rawName || pdfBuffer) {
      setPageImageUrl(null);
      return undefined;
    }
    const page0 = Math.max(0, curPage1 - 1);
    const hit = pagesMeta.find((p) => Number(p.page_no) === page0);
    if (!hit?.has_image && !source?.doc_id) {
      setPageImageUrl(null);
      return undefined;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    const docId = source?.doc_id || `f:${rawName}`;
    (async () => {
      try {
        const resp = await fetch(
          `/api/knowledge/${encodeURIComponent(subjectId)}/pages/image?doc_id=${encodeURIComponent(docId)}&page=${page0}`,
          { headers: authHeaders() },
        );
        if (!resp.ok) {
          if (!cancelled) setPageImageUrl(null);
          return;
        }
        const blob = await resp.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setPageImageUrl(objectUrl);
      } catch {
        if (!cancelled) setPageImageUrl(null);
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [open, subjectId, rawName, pdfBuffer, curPage1, pagesMeta, source?.doc_id]);

  const curPageEntry = pagesMeta.find((p) => Number(p.page_no) === curPage1 - 1);
  const maxIndexedPage = pagesMeta.length > 0
    ? Math.max(...pagesMeta.map((p) => Number(p.page_no) + 1))
    : null;
  const isAnchorPage = curPage1 === anchorPage1;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={720}
      zIndex={1150}
      destroyOnHidden
      title={
        <Space size={8} wrap>
          <BookOutlined style={{ color: '#4f46e5' }} />
          <span>课件原页对照</span>
          {rawName && <Tag color="geekblue" style={{ margin: 0 }}>{rawName}</Tag>}
          <Tag color={isAnchorPage ? 'purple' : 'default'} style={{ margin: 0 }}>
            第 {curPage1} 页{isAnchorPage ? '（出处定位页）' : ''}
          </Tag>
        </Space>
      }
      extra={
        <Space size={6}>
          <Button
            size="small"
            icon={<LeftOutlined />}
            data-testid="textbook-prev-page"
            disabled={curPage1 <= 1}
            onClick={() => setCurPage1((p) => Math.max(1, p - 1))}
          >
            上一页
          </Button>
          {!isAnchorPage && (
            <Button
              size="small"
              data-testid="textbook-reset-anchor"
              onClick={() => setCurPage1(anchorPage1)}
            >
              回到第 {anchorPage1} 页
            </Button>
          )}
          <Button
            size="small"
            icon={<RightOutlined />}
            data-testid="textbook-next-page"
            disabled={maxIndexedPage != null && !pdfBuffer && curPage1 >= maxIndexedPage}
            onClick={() => setCurPage1((p) => p + 1)}
          >
            下一页
          </Button>
        </Space>
      }
    >
      <div data-testid="textbook-page-drawer" data-page={curPage1} data-file={rawName}>
        {!source || !rawName ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该题未关联具体课件页码" />
        ) : loading ? (
          <div style={{ padding: 40, textAlign: 'center' }}>
            <Spin tip="正在加载课件原页…" />
          </div>
        ) : pdfBuffer ? (
          <React.Suspense fallback={<div style={{ padding: 32, textAlign: 'center' }}><Spin tip="正在初始化 PDF 渲染器…" /></div>}>
            <PdfCanvasViewer
              data={pdfBuffer}
              pages={[curPage1]}
              highlightPage={isAnchorPage ? anchorPage1 : undefined}
              highlight={
                isAnchorPage && Array.isArray(source.bbox) && source.bbox.length === 4
                  ? {
                      bbox: source.bbox,
                      imageWidth: source.image_width ?? undefined,
                      imageHeight: source.image_height ?? undefined,
                    }
                  : undefined
              }
            />
          </React.Suspense>
        ) : (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {loadNotice && <Alert type="info" showIcon message={loadNotice} />}
            {pageImageUrl && (
              <div
                style={{
                  border: '1px solid var(--color-border)',
                  borderRadius: 8,
                  overflow: 'hidden',
                  background: '#fff',
                }}
              >
                <img
                  src={pageImageUrl}
                  alt={`${rawName} 第 ${curPage1} 页`}
                  data-testid="textbook-page-image"
                  style={{ width: '100%', display: 'block' }}
                />
              </div>
            )}
            {(curPageEntry?.text || curPageEntry?.snippet || (isAnchorPage && source.snippet)) ? (
              <div
                data-testid="textbook-page-excerpt"
                style={{
                  padding: '14px 16px',
                  borderRadius: 10,
                  background: 'var(--color-bg-subtle)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <Text strong style={{ display: 'block', marginBottom: 6 }}>
                  第 {curPage1} 页原文内容摘录
                </Text>
                <Paragraph style={{ marginBottom: 0, whiteSpace: 'pre-wrap', fontSize: 13.5, lineHeight: 1.7 }}>
                  {curPageEntry?.text || curPageEntry?.snippet || source.snippet}
                </Paragraph>
              </div>
            ) : !pageImageUrl ? (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`第 ${curPage1} 页暂无可预览文本摘录`} />
            ) : null}
          </Space>
        )}
      </div>
    </Drawer>
  );
};

export default TextbookPageDrawer;
