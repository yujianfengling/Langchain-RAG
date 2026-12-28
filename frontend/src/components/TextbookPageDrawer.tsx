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

export function hasTextbookSource(tb?: TextbookSourceMeta | null): boolean {
  if (!tb) return false;
  return Boolean((tb.file_name || '').trim() || (tb.doc_id || '').trim());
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

interface ResolvedPageSource {
  status: 'ready' | 'indexing' | 'index_not_ready' | 'deleted' | 'missing';
  mode: 'pdf' | 'page_index' | null;
  doc_id?: string | null;
  canonical_doc_id?: string | null;
  file_name?: string | null;
  pages?: PageEntry[];
  total_pages?: number | null;
  indexed_pages?: number;
  truncated?: boolean;
  uncovered_from?: number | null;
  reason?: string | null;
}

/**
 * 课件原页定位与高亮预览抽屉
 *
 * 优先顺序：
 * 1. 先调用服务端权威解析 `/knowledge/{subjectId}/pages/resolve`，严格区分
 *    「可读 PDF / 可读页面索引 / 索引构建中 / 索引未就绪 / 资料已删除 / 无权限(403)」，
 *    且对 `m:<material_id>` 绝不静默跳往其他同名文件；
 * 2. 若原件为可读 PDF，拉取二进制并用 PdfCanvasViewer 精确渲染目标页与 bbox 高亮；
 * 3. 若为 PPT/PPTX 或离线页面索引，按统一 `canonical_doc_id` 读取 WebP 页面图与真实页文本；
 * 4. 若页码超出当前文档总页数或资料已删/未建页，明确提示原因并保留出处摘录与安全跳转，绝不编造。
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
  const initialDocId = rawDocId || (rawFileName ? `f:${rawFileName}` : '');
  const anchorPage1 = resolveDisplayPage1(source) ?? 1;

  const [curPage1, setCurPage1] = useState<number>(anchorPage1);
  const [loading, setLoading] = useState(false);
  const [resolved, setResolved] = useState<ResolvedPageSource | null>(null);
  const [pdfBuffer, setPdfBuffer] = useState<ArrayBuffer | null>(null);
  const [pdfTotalPages, setPdfTotalPages] = useState<number | null>(null);
  const [pagesMeta, setPagesMeta] = useState<PageEntry[]>([]);
  const [pageImageUrl, setPageImageUrl] = useState<string | null>(null);
  const [fileForbidden, setFileForbidden] = useState(false);
  const [loadNotice, setLoadNotice] = useState<string | null>(null);
  const [loadNoticeType, setLoadNoticeType] = useState<'info' | 'warning' | 'error'>('info');

  const effectiveFileName = (resolved?.file_name || rawFileName || '').trim();
  const effectiveDocId = (resolved?.canonical_doc_id || initialDocId || '').trim();
  const displayName = effectiveFileName || rawDocId;

  useEffect(() => {
    setCurPage1(anchorPage1);
  }, [anchorPage1, rawFileName, initialDocId, open]);

  // 1) 打开时统一走权威解析接口，再决定拉取 PDF 二进制或展示页面索引/状态提示
  useEffect(() => {
    if (!open || !subjectId || !initialDocId) {
      setResolved(null);
      setPdfBuffer(null);
      setPdfTotalPages(null);
      setPagesMeta([]);
      setFileForbidden(false);
      setLoadNotice(null);
      setLoadNoticeType('info');
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setResolved(null);
    setPdfBuffer(null);
    setPdfTotalPages(null);
    setPagesMeta([]);
    setFileForbidden(false);
    setLoadNotice(null);
    setLoadNoticeType('info');
    setLoading(true);

    (async () => {
      let info: ResolvedPageSource | null = null;
      try {
        const res: any = await apiClient.get(
          `/knowledge/${encodeURIComponent(subjectId)}/pages/resolve`,
          {
            params: {
              ...(rawDocId ? { doc_id: rawDocId } : {}),
              ...(rawFileName ? { file_name: rawFileName } : {}),
              page: anchorPage1,
            },
          },
        );
        info = (res?.data ?? res) as ResolvedPageSource;
      } catch (e: any) {
        if (cancelled) return;
        const status = e?.response?.status;
        const detail = e?.response?.data?.detail || e?.response?.data?.message;
        if (status === 403) {
          setFileForbidden(true);
          setLoadNoticeType('warning');
          setLoadNotice(detail || '当前账号或课程未公开该课件原文件，以下展示题目关联的出处摘录。');
        } else {
          setLoadNoticeType('error');
          setLoadNotice(detail || '加载课件原页状态失败，请稍后重试。');
        }
        setLoading(false);
        return;
      }

      if (cancelled) return;
      setResolved(info);
      const list = Array.isArray(info?.pages) ? info!.pages! : [];
      setPagesMeta(list);

      if (!info || info.status === 'missing') {
        setLoadNoticeType('info');
        setLoadNotice(info?.reason || '该题未关联具体课件页码。');
        setLoading(false);
        return;
      }
      if (info.status === 'deleted') {
        setLoadNoticeType('warning');
        setLoadNotice(info.reason || '该课件资料已删除或不存在于当前课程，不会跳转到其他课件。');
        setLoading(false);
        return;
      }
      if (info.status === 'indexing' || info.status === 'index_not_ready') {
        setLoadNoticeType('info');
        setLoadNotice(info.reason || '该课件逐页索引尚未就绪，以下展示题目关联的出处摘录。');
        setLoading(false);
        return;
      }

      // status === 'ready'
      if (info.mode === 'pdf' && info.file_name) {
        try {
          const resp = await fetch(
            `/api/knowledge/${encodeURIComponent(subjectId)}/documents/${encodeURIComponent(info.file_name)}/file`,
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
              setLoadNoticeType('warning');
              setLoadNotice('当前课程未公开该课件原文件（或尚未上传至本班资料库），已展示题目关联的出处摘录。');
              setLoading(false);
            }
            return;
          }
        } catch {
          /* PDF 二进制读取失败时，若有 page_index 则优雅退回页面图预览 */
        }
        if (!cancelled && !list.length) {
          setLoadNoticeType('warning');
          setLoadNotice('无法加载 PDF 原文件，以下展示题目关联的出处摘录。');
        }
      }
      if (!cancelled) setLoading(false);
    })();

    return () => { cancelled = true; };
  }, [open, subjectId, rawDocId, rawFileName, initialDocId, anchorPage1]);

  // 2) 非 PDF 预览模式下，按权威 canonical_doc_id 和当前 1 基页码读取页面图 WebP
  useEffect(() => {
    if (!open || !subjectId || !effectiveDocId || loading || pdfBuffer || fileForbidden) {
      setPageImageUrl(null);
      return undefined;
    }
    if (resolved && resolved.status !== 'ready') {
      setPageImageUrl(null);
      return undefined;
    }
    const hit = pagesMeta.find((p) => Number(p.page) === curPage1);
    const isPdf = effectiveFileName.toLowerCase().endsWith('.pdf');
    const canFetchImage = Boolean(hit && (hit.has_image === true || hit.has_image === undefined || isPdf));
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
  }, [open, subjectId, effectiveFileName, effectiveDocId, loading, pdfBuffer, fileForbidden, resolved, curPage1, pagesMeta]);

  const curPageEntry = pagesMeta.find((p) => Number(p.page) === curPage1);
  const indexedPageNumbers = pagesMeta
    .map((p) => parseFiniteNumber(p.page))
    .filter((n): n is number => n !== null && n >= 1)
    .map((n) => Math.trunc(n));
  const maxIndexedPage = indexedPageNumbers.length > 0
    ? Math.max(...indexedPageNumbers)
    : null;
  const resolvedTotal = parseFiniteNumber(resolved?.total_pages);
  const totalPages = pdfBuffer
    ? (pdfTotalPages ?? resolvedTotal)
    : (resolvedTotal != null && maxIndexedPage != null
      ? Math.max(resolvedTotal, maxIndexedPage)
      : (maxIndexedPage ?? resolvedTotal));

  const isUnavailable = Boolean(
    fileForbidden
    || (resolved && resolved.status !== 'ready'),
  );
  const isOutOfRange = Boolean(!isUnavailable && totalPages != null && totalPages > 0 && curPage1 > totalPages);
  const isUncoveredIndexedPage = Boolean(
    !isUnavailable
    && !pdfBuffer
    && resolved?.truncated
    && maxIndexedPage != null
    && curPage1 > maxIndexedPage
    && (totalPages == null || curPage1 <= totalPages),
  );
  const isAnchorPage = curPage1 === anchorPage1;
  const canGoPrev = !isUnavailable && curPage1 > 1;
  const canGoNext = !isUnavailable && totalPages != null && curPage1 < totalPages;
  const statusTag = fileForbidden
    ? 'forbidden'
    : (resolved?.status || 'idle');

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
          {!isUnavailable && (
            <Tag color={isAnchorPage ? 'purple' : 'default'} style={{ margin: 0 }}>
              第 {curPage1} 页{isAnchorPage ? '（出处定位页）' : ''}
              {totalPages != null ? ` / 共 ${totalPages} 页` : ''}
            </Tag>
          )}
        </Space>
      }
      extra={
        <Space size={6} wrap style={{ flexShrink: 0, justifyContent: 'flex-end' }}>
          <Button
            size="small"
            icon={<LeftOutlined />}
            data-testid="textbook-prev-page"
            disabled={!canGoPrev}
            onClick={() => setCurPage1((p) => Math.max(1, p - 1))}
          >
            上一页
          </Button>
          {!isAnchorPage && !isUnavailable && (totalPages == null || anchorPage1 <= totalPages) && (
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
      <div
        data-testid="textbook-page-drawer"
        data-page={curPage1}
        data-file={displayName}
        data-status={statusTag}
      >
        {!source || !initialDocId ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该题未关联具体课件页码" />
        ) : loading ? (
          <div style={{ padding: 40, textAlign: 'center' }}>
            <Spin tip="正在加载课件原页…" />
          </div>
        ) : isOutOfRange && totalPages != null ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type="warning"
              showIcon
              data-testid="textbook-out-of-range"
              message={`引用页码（第 ${curPage1} 页）超出当前文档总页数（共 ${totalPages} 页）`}
              description="该课件可能已更新替换或原出处页码有误。你可以跳转到第 1 页或末页核对内容。"
              action={(
                <Space size={6} wrap>
                  <Button size="small" type="primary" onClick={() => setCurPage1(1)}>跳到第 1 页</Button>
                  <Button size="small" onClick={() => setCurPage1(totalPages)}>跳到末页（第 {totalPages} 页）</Button>
                </Space>
              )}
            />
            {source.snippet && (
              <div
                data-testid="textbook-page-excerpt"
                style={{
                  padding: '14px 16px',
                  borderRadius: 10,
                  background: 'var(--color-bg-subtle)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <Text strong style={{ display: 'block', marginBottom: 6 }}>题目记录的出处摘录</Text>
                <Paragraph style={{ marginBottom: 0, whiteSpace: 'pre-wrap', fontSize: 13.5, lineHeight: 1.7 }}>
                  {source.snippet}
                </Paragraph>
              </div>
            )}
          </Space>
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
            {loadNotice && (
              <Alert
                type={loadNoticeType}
                showIcon
                data-testid="textbook-load-notice"
                message={loadNotice}
              />
            )}
            {isUncoveredIndexedPage && (
              <Alert
                type="info"
                showIcon
                message={`第 ${curPage1} 页暂未包含在已建立的页面索引中`}
                description={`当前已索引至第 ${maxIndexedPage} 页（文档共 ${totalPages} 页），可在资料库点击「继续处理未覆盖页」补齐。`}
                action={maxIndexedPage ? (
                  <Button size="small" onClick={() => setCurPage1(maxIndexedPage)}>
                    查看已索引末页（第 {maxIndexedPage} 页）
                  </Button>
                ) : undefined}
              />
            )}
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
                  {curPageEntry?.snippet ? `第 ${curPage1} 页原文内容摘录` : '题目记录的出处摘录'}
                </Text>
                <Paragraph style={{ marginBottom: 0, whiteSpace: 'pre-wrap', fontSize: 13.5, lineHeight: 1.7 }}>
                  {curPageEntry?.snippet || source.snippet}
                </Paragraph>
              </div>
            ) : !pageImageUrl ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={isUnavailable ? '当前无法预览该课件原页' : `第 ${curPage1} 页暂无可预览文本摘录`}
              />
            ) : null}
          </Space>
        )}
      </div>
    </Drawer>
  );
};

export default TextbookPageDrawer;
