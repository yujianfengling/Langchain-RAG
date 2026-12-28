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

function parseFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function resolveDisplayPage1(tb?: TextbookSourceMeta | null): number | null {
  if (!tb) return null;
  const disp = parseFiniteNumber(tb.display_page);
  if (disp !== null && disp >= 1) return Math.trunc(disp);
  const zeroBased = parseFiniteNumber(tb.page);
  if (zeroBased !== null && zeroBased >= 0) return Math.trunc(zeroBased) + 1;
  return null;
}

export function formatTextbookSourceLabel(tb?: TextbookSourceMeta | null): string {
  if (!tb) return '';
  const name = (tb.file_name || tb.doc_id || '课程课件').replace(/^f:/, '');
  const disp = resolveDisplayPage1(tb);
  const printed = tb.printed_page ? `（印刷页 ${tb.printed_page}）` : '';
  return disp != null ? `${name} · 第 ${disp} 页${printed}` : `${name}${printed}`;
}

interface PageEntry {
  /** 1 基页码（与 GET /api/knowledge/{subjectId}/documents/{filename}/pages 一致） */
  page: number;
  width?: number | null;
  height?: number | null;
  page_image_url?: string;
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
  const rawDocId = (source?.doc_id || '').trim();
  const rawFileName = (
    source?.file_name
    || (rawDocId.startsWith('f:') ? rawDocId.slice(2) : (!rawDocId.startsWith('m:') ? rawDocId : ''))
  ).replace(/^f:/, '').trim();
  const isMaterialOnly = !rawFileName && rawDocId.startsWith('m:');
  const displayName = rawFileName || rawDocId;
  const effectiveDocId = rawDocId || (rawFileName ? `f:${rawFileName}` : '');
  const anchorPage1 = resolveDisplayPage1(source) ?? 1;

  const [curPage1, setCurPage1] = useState<number>(anchorPage1);
  const [loading, setLoading] = useState(false);
  const [pdfBuffer, setPdfBuffer] = useState<ArrayBuffer | null>(null);
  const [pdfTotalPages, setPdfTotalPages] = useState<number | null>(null);
  const [pagesMeta, setPagesMeta] = useState<PageEntry[]>([]);
  const [pageImageUrl, setPageImageUrl] = useState<string | null>(null);
  const [fileForbidden, setFileForbidden] = useState(false);
  const [loadNotice, setLoadNotice] = useState<string | null>(null);

  useEffect(() => {
    setCurPage1(anchorPage1);
  }, [anchorPage1, displayName, effectiveDocId, open]);

  // 1) 打开时加载 PDF 二进制或页面索引列表（仅 m:<material_id> 且无文件名时跳过 /documents/m:...）
  useEffect(() => {
    if (!open || !subjectId || !effectiveDocId) {
      setPdfBuffer(null);
      setPdfTotalPages(null);
      setPagesMeta([]);
      setFileForbidden(false);
      setLoadNotice(null);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setPdfBuffer(null);
    setPdfTotalPages(null);
    setPagesMeta([]);
    setFileForbidden(false);
    setLoadNotice(null);

    if (isMaterialOnly) {
      setLoading(false);
      return undefined;
    }

    setLoading(true);
    (async () => {
      const isPdf = rawFileName.toLowerCase().endsWith('.pdf');
      if (isPdf) {
        try {
          const resp = await fetch(
            `/api/knowledge/${encodeURIComponent(subjectId)}/documents/${encodeURIComponent(rawFileName)}/file`,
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
              setFileForbidden(true);
              setLoadNotice('当前课程未公开该课件原文件（或尚未上传至本班资料库），已展示题目关联的出处摘录。');
              setLoading(false);
            }
            return;
          }
        } catch {
          /* 继续尝试 page_index 回退 */
        }
      }

      // 回退：读取 page_index 文档页列表（后端返回 1 基 page）
      try {
        const res: any = await apiClient.get(
          `/knowledge/${encodeURIComponent(subjectId)}/documents/${encodeURIComponent(rawFileName)}/pages`,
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
          if (e?.response?.status === 403) {
            setFileForbidden(true);
          }
          const detail = e?.response?.data?.detail || e?.response?.data?.message;
          setLoadNotice(detail || '未找到对应课件原文件或逐页索引，以下展示题目关联的出处摘录。');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [open, subjectId, rawFileName, effectiveDocId, isMaterialOnly]);

  // 2) 非 PDF 预览模式下，按当前 1 基页码读取渲染好的页面图 WebP（/file 403 后绝不再请求）
  useEffect(() => {
    if (!open || !subjectId || !effectiveDocId || loading || pdfBuffer || fileForbidden) {
      setPageImageUrl(null);
      return undefined;
    }
    const hit = pagesMeta.find((p) => Number(p.page) === curPage1);
    const isPdf = rawFileName.toLowerCase().endsWith('.pdf');
    const canFetchImage = isMaterialOnly
      || Boolean(hit && (hit.has_image === true || hit.has_image === undefined || isPdf));
    if (!canFetchImage) {
      setPageImageUrl(null);
      return undefined;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    (async () => {
      try {
        const resp = await fetch(
          `/api/knowledge/${encodeURIComponent(subjectId)}/pages/image?doc_id=${encodeURIComponent(effectiveDocId)}&page=${curPage1}`,
          { headers: authHeaders() },
        );
        if (!resp.ok) {
          if (!cancelled) {
            setPageImageUrl(null);
            if (isMaterialOnly) {
              setLoadNotice(
                resp.status === 403
                  ? '当前课程未公开该课件原文件（或尚未上传至本班资料库），已展示题目关联的出处摘录。'
                  : '未找到对应课件原页图像，以下展示题目关联的出处摘录。',
              );
            }
          }
          return;
        }
        const blob = await resp.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setPageImageUrl(objectUrl);
        if (isMaterialOnly) setLoadNotice(null);
      } catch {
        if (!cancelled) {
          setPageImageUrl(null);
          if (isMaterialOnly) {
            setLoadNotice('加载课件原页图像失败，以下展示题目关联的出处摘录。');
          }
        }
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [open, subjectId, rawFileName, effectiveDocId, isMaterialOnly, loading, pdfBuffer, fileForbidden, curPage1, pagesMeta]);

  const curPageEntry = pagesMeta.find((p) => Number(p.page) === curPage1);
  const indexedPageNumbers = pagesMeta
    .map((p) => parseFiniteNumber(p.page))
    .filter((n): n is number => n !== null && n >= 1)
    .map((n) => Math.trunc(n));
  const maxIndexedPage = indexedPageNumbers.length > 0
    ? Math.max(...indexedPageNumbers)
    : null;
  const totalPages = pdfBuffer ? pdfTotalPages : maxIndexedPage;
  const isAnchorPage = curPage1 === anchorPage1;
  const canGoNext = totalPages != null ? curPage1 < totalPages : (isMaterialOnly && Boolean(pageImageUrl));

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={760}
      zIndex={1150}
      destroyOnHidden
      styles={{ header: { flexWrap: 'wrap', gap: 8 } }}
      title={
        <Space size={8} wrap>
          <BookOutlined style={{ color: '#4f46e5' }} />
          <span>课件原页对照</span>
          {displayName && (
            <Tag
              color="geekblue"
              title={displayName}
              style={{
                margin: 0,
                maxWidth: 260,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                verticalAlign: 'bottom',
              }}
            >
              {displayName}
            </Tag>
          )}
          <Tag color={isAnchorPage ? 'purple' : 'default'} style={{ margin: 0 }}>
            第 {curPage1} 页{isAnchorPage ? '（出处定位页）' : ''}
            {totalPages != null ? ` / 共 ${totalPages} 页` : ''}
          </Tag>
        </Space>
      }
      extra={
        <Space size={6} wrap style={{ flexShrink: 0, justifyContent: 'flex-end' }}>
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
            disabled={!canGoNext}
            onClick={() => setCurPage1((p) => (totalPages != null ? Math.min(totalPages, p + 1) : p + 1))}
          >
            下一页
          </Button>
        </Space>
      }
    >
      <div data-testid="textbook-page-drawer" data-page={curPage1} data-file={displayName}>
        {!source || !effectiveDocId ? (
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
              onLoadSuccess={setPdfTotalPages}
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
                  alt={`${displayName} 第 ${curPage1} 页`}
                  data-testid="textbook-page-image"
                  style={{ width: '100%', display: 'block' }}
                />
              </div>
            )}
            {(curPageEntry?.snippet || (isAnchorPage && source.snippet)) ? (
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
                  {curPageEntry?.snippet || source.snippet}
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
