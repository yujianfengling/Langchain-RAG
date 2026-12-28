import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Button, Card, Popconfirm, Progress, Radio, Space, Table, Tag, Tooltip, Typography, Upload, message,
} from 'antd';
import type { UploadProps } from 'antd';
import {
  BuildOutlined, DeleteOutlined, EyeOutlined, FileImageOutlined, FileTextOutlined,
  InboxOutlined, ReloadOutlined,
} from '@ant-design/icons';
import {
  CourseMaterial, KnowledgeBaseStatus, MaterialVisibility,
  PageIndexActiveTask, PageIndexDocState, PageIndexStatus,
  buildSubjectPageIndex, deleteCourseMaterial, describeTeacherError, isForbiddenError,
  getSubjectPageIndexStatus, listCourseMaterials, rebuildCourseKnowledge,
  setMaterialVisibility, uploadCourseMaterial,
} from '../../api/teacher';
import { getImportCapabilities, type ImportCapabilities } from '../../api/import';
import TextbookPageDrawer, { type TextbookSourceMeta } from '../TextbookPageDrawer';
import {
  EmptyBlock, ErrorAlert, LoadingBlock, PermissionAlert, formatBytes, formatTime,
  materialStatusMeta, visibilityLabel,
} from './common';

const { Text, Title, Paragraph } = Typography;
const { Dragger } = Upload;

const FALLBACK_ACCEPT = '.pptx,.ppt,.pdf,.docx,.doc,.txt,.md,.xlsx,.xls,.csv,.jpg,.jpeg,.png,.webp';
const PAGE_INDEX_EXTS = new Set(['.pdf', '.pptx', '.ppt']);
const PAGE_POLL_MS = 1200;
const PAGE_QUEUE_GRACE_MS = 6000;

const isPageIndexable = (filename: string): boolean => {
  const idx = filename.lastIndexOf('.');
  if (idx < 0) return false;
  return PAGE_INDEX_EXTS.has(filename.slice(idx).toLowerCase());
};

const PAGE_STAGE_LABEL: Record<string, string> = {
  prepare: '转换与准备页面',
  extract: '提取页面文本',
  ocr: '识别扫描页文字',
  render: '渲染页面预览图',
};

export interface MaterialsPanelProps {
  courseId: string;
  courseTitle?: string;
  subjectId?: string;
  onBack?: () => void;
  /** 资料/知识库变化后回调（上传、删除、可见范围、重建）→ 刷新课程数量、知识库状态与下一步 */
  onChanged?: () => void;
}

/** 课程资料：上传 / 列表（状态与失败原因）/ 页面索引构建与预览 / 可见范围 / 删除 / 重建知识库 */
const MaterialsPanel: React.FC<MaterialsPanelProps> = ({
  courseId, courseTitle, subjectId, onBack, onChanged,
}) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState<string | null>(null);
  const [materials, setMaterials] = useState<CourseMaterial[]>([]);
  const [kb, setKb] = useState<KnowledgeBaseStatus | null>(null);
  const [caps, setCaps] = useState<ImportCapabilities | null>(null);

  const [uploadVisibility, setUploadVisibility] = useState<MaterialVisibility>('students');
  const [uploading, setUploading] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildOk, setRebuildOk] = useState<boolean | null>(null);
  const [rebuildMsg, setRebuildMsg] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [pageStatus, setPageStatus] = useState<PageIndexStatus | null>(null);
  const [pagePending, setPagePending] = useState<Record<string, number>>({});
  const [pageSubmitting, setPageSubmitting] = useState(false);
  const [pageBuildError, setPageBuildError] = useState<string | null>(null);
  const [failedPageFiles, setFailedPageFiles] = useState<Record<string, string>>({});
  const attemptedFilesRef = useRef<Set<string>>(new Set());

  const [previewSource, setPreviewSource] = useState<TextbookSourceMeta | null>(null);

  const effectiveSubjectId = useMemo(
    () => subjectId || kb?.subject_id || materials.find((m) => m.subject_id)?.subject_id || '',
    [subjectId, kb?.subject_id, materials],
  );

  // 动态同步后端真实支持的单文件上传格式（排除压缩包，单文件上传接口只接收可解析文档）
  useEffect(() => {
    let cancelled = false;
    getImportCapabilities()
      .then((data) => { if (!cancelled) setCaps(data); })
      .catch(() => { /* 回退默认白名单，不阻塞页面 */ });
    return () => { cancelled = true; };
  }, []);

  const acceptStr = useMemo(() => {
    const available = (caps?.formats || []).filter((f) => f.available);
    if (!available.length) return FALLBACK_ACCEPT;
    return available.map((f) => (f.ext.startsWith('.') ? f.ext : `.${f.ext}`)).join(',');
  }, [caps]);

  const formatHintText = useMemo(() => {
    if (!caps?.formats?.length) {
      return '支持 PPTX、PPT、PDF、DOCX、DOC、TXT、Markdown、表格（XLSX/XLS/CSV）及图片（JPG/PNG/WEBP）。上传后会进入本课程专属知识库。';
    }
    const availableExts = new Set(
      caps.formats.filter((f) => f.available).map((f) => f.ext.replace(/^\./, '').toLowerCase()),
    );
    const groups: string[] = [];
    const ppt = ['pptx', 'ppt'].filter((e) => availableExts.has(e)).map((e) => e.toUpperCase());
    if (ppt.length) groups.push(`课件（${ppt.join('/')}）`);
    const doc = ['pdf', 'docx', 'doc', 'txt', 'md'].filter((e) => availableExts.has(e)).map((e) => e.toUpperCase());
    if (doc.length) groups.push(`文档（${doc.join('/')}）`);
    const sheet = ['xlsx', 'xls', 'csv'].filter((e) => availableExts.has(e)).map((e) => e.toUpperCase());
    if (sheet.length) groups.push(`表格（${sheet.join('/')}）`);
    const img = ['jpg', 'jpeg', 'png', 'webp'].filter((e) => availableExts.has(e)).map((e) => e.toUpperCase());
    if (img.length) groups.push(`图片（${img.join('/')}）`);
    return `支持 ${groups.join('、') || '常见教学文档'}。上传后会进入本课程专属知识库。`;
  }, [caps]);

  const loadPageStatus = useCallback(async (sid: string) => {
    if (!sid) return;
    try {
      const res = await getSubjectPageIndexStatus(sid);
      setPageStatus(res?.data || null);
    } catch {
      /* 页面索引状态拉取失败不打断资料列表主流程 */
    }
  }, []);

  const load = useCallback(async () => {
    if (!courseId) return;
    setLoading(true);
    setError(null);
    setForbidden(null);
    try {
      const res = await listCourseMaterials(courseId);
      const list = res?.data?.materials || [];
      const nextKb = res?.data?.knowledge_base || null;
      setMaterials(list);
      setKb(nextKb);
      const sid = subjectId || nextKb?.subject_id || list.find((m) => m.subject_id)?.subject_id || '';
      if (sid) await loadPageStatus(sid);
    } catch (e) {
      const f = describeTeacherError(e, '加载课程资料失败');
      if (isForbiddenError(e)) setForbidden(f.message);
      else setError(f.message);
    } finally {
      setLoading(false);
    }
  }, [courseId, subjectId, loadPageStatus]);

  useEffect(() => { void load(); }, [load]);

  const pageActive = useMemo<PageIndexActiveTask[]>(
    () => pageStatus?.active || [],
    [pageStatus],
  );
  const pageDocs = useMemo<PageIndexDocState[]>(
    () => pageStatus?.document_details || [],
    [pageStatus],
  );
  const pageTargets = useMemo(
    () => materials.filter((m) => m.status === 'ready' && isPageIndexable(m.filename)),
    [materials],
  );

  const isDocReady = useCallback((filename: string) => {
    const st = pageDocs.find((d) => d.file_name === filename);
    return !!st && st.total_pages > 0 && st.indexed_pages >= st.total_pages && !st.truncated;
  }, [pageDocs]);

  const isPending = useCallback((key: string) => {
    const ts = pagePending[key];
    return !!ts && Date.now() - ts < PAGE_QUEUE_GRACE_MS;
  }, [pagePending]);

  const donePageFiles = useMemo(() => pageTargets.filter((m) => {
    if (pageActive.some((a) => a.file_name === m.filename)) return false;
    return isDocReady(m.filename);
  }).length, [pageTargets, pageActive, isDocReady]);

  const allPageTargetsReady = pageTargets.length > 0 && donePageFiles === pageTargets.length && pageActive.length === 0;
  const pageBuilding = pageTargets.length > 0 && (
    pageActive.length > 0
    || (Object.keys(pagePending).length > 0 && donePageFiles < pageTargets.length)
  );

  // 仅在存在进行中任务或宽限窗口时持续轮询，全部就绪或任务结束立即停止，避免无意义请求
  useEffect(() => {
    if (!effectiveSubjectId) return undefined;
    if (allPageTargetsReady) {
      if (Object.keys(pagePending).length > 0) setPagePending({});
      return undefined;
    }
    if (pageActive.length === 0 && Object.keys(pagePending).length === 0) return undefined;
    const timer = window.setInterval(() => {
      void loadPageStatus(effectiveSubjectId);
      setPagePending((prev) => {
        const now = Date.now();
        const next: Record<string, number> = {};
        for (const [k, ts] of Object.entries(prev)) {
          if (now - ts < PAGE_QUEUE_GRACE_MS) next[k] = ts;
        }
        return Object.keys(next).length === Object.keys(prev).length ? prev : next;
      });
    }, PAGE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [effectiveSubjectId, pageActive.length, pagePending, allPageTargetsReady, loadPageStatus]);

  // 任务结束后校验是否存在未能成功建页的目标文件，记录失败态以提供明确「重试」入口
  useEffect(() => {
    if (pageBuilding || attemptedFilesRef.current.size === 0) return;
    const nextFailed: Record<string, string> = {};
    let changed = false;
    attemptedFilesRef.current.forEach((fname) => {
      if (!materials.some((m) => m.filename === fname)) return;
      const st = pageDocs.find((d) => d.file_name === fname);
      if (!st || st.indexed_pages === 0) {
        nextFailed[fname] = '页面索引未生成（可能缺少转换组件、文件损坏或无有效页面）';
        changed = true;
      } else if (st.covered_to > st.indexed_pages) {
        nextFailed[fname] = `${st.covered_to - st.indexed_pages} 页渲染失败，请重试`;
        changed = true;
      }
    });
    if (changed) {
      setFailedPageFiles((prev) => ({ ...prev, ...nextFailed }));
    }
    attemptedFilesRef.current.clear();
  }, [pageBuilding, materials, pageDocs]);

  const handleBuildPages = async (force = false) => {
    if (!effectiveSubjectId || pageTargets.length === 0) return;
    setPageSubmitting(true);
    setPageBuildError(null);
    const nextFailed = { ...failedPageFiles };
    pageTargets.forEach((m) => {
      attemptedFilesRef.current.add(m.filename);
      delete nextFailed[m.filename];
    });
    setFailedPageFiles(nextFailed);
    try {
      await buildSubjectPageIndex(effectiveSubjectId, { force, background: true });
      setPagePending((prev) => ({ ...prev, '*': Date.now() }));
      message.info('已启动页面索引构建，正在逐页渲染…');
      await loadPageStatus(effectiveSubjectId);
    } catch (e) {
      attemptedFilesRef.current.clear();
      const f = describeTeacherError(e, '建立页面索引失败');
      setPageBuildError(f.message);
      message.error(f.message);
    } finally {
      setPageSubmitting(false);
    }
  };

  const handleBuildDocPages = async (filename: string, docId: string, pageFrom = 1) => {
    if (!effectiveSubjectId) return;
    setPageBuildError(null);
    attemptedFilesRef.current.add(filename);
    setFailedPageFiles((prev) => {
      const next = { ...prev };
      delete next[filename];
      return next;
    });
    try {
      await buildSubjectPageIndex(effectiveSubjectId, { docId, pageFrom, background: true });
      setPagePending((prev) => ({ ...prev, [filename]: Date.now() }));
      message.info(pageFrom > 1 ? `从第 ${pageFrom} 页继续建页…` : `已开始为《${filename}》建立页面索引`);
      await loadPageStatus(effectiveSubjectId);
    } catch (e) {
      attemptedFilesRef.current.delete(filename);
      const f = describeTeacherError(e, '建立页面索引失败');
      setFailedPageFiles((prev) => ({ ...prev, [filename]: f.message }));
      message.error(f.message);
    }
  };

  const handleUpload = async (file: File) => {
    setUploading(true);
    try {
      const res = await uploadCourseMaterial(courseId, file, uploadVisibility);
      const data = res?.data;
      if (data?.status && data.status !== 'ready') {
        message.warning(`《${file.name}》已上传，但处理状态为「${materialStatusMeta(data.status).label}」`);
      } else {
        message.success(
          isPageIndexable(file.name)
            ? `《${file.name}》上传成功，可点击「建立页面索引」生成逐页预览`
            : `《${file.name}》上传成功`,
        );
      }
      if (data?.kb) setKb(data.kb);
      const rebuild = data?.kb_rebuild;
      if (rebuild?.attempted && rebuild.ok === false) {
        setRebuildOk(false);
        setRebuildMsg(`上传成功，但知识库自动构建失败：${rebuild.error || '后端未返回原因'}`);
      } else if (rebuild?.attempted && rebuild.ok) {
        setRebuildOk(true);
        setRebuildMsg(
          isPageIndexable(file.name)
            ? '资料已上传并纳入课程知识库。点击「建立页面索引」即可在下方逐页预览原页。'
            : '资料已上传，课程知识库已自动构建完成，现在可以生成教案与 AI 出题。',
        );
      }
      await load();
      onChanged?.();
    } catch (e) {
      message.error(describeTeacherError(e, '资料上传失败').message);
    } finally {
      setUploading(false);
    }
  };

  const handleVisibility = async (m: CourseMaterial, next: MaterialVisibility) => {
    setBusyId(m.id);
    try {
      await setMaterialVisibility(m.id, courseId, next);
      message.success(`可见范围已改为「${visibilityLabel(next)}」`);
      await load();
      onChanged?.();
    } catch (e) {
      message.error(describeTeacherError(e, '修改可见范围失败').message);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (m: CourseMaterial) => {
    setBusyId(m.id);
    try {
      const res = await deleteCourseMaterial(m.id, courseId);
      const d = res?.data;
      if (d?.file_error) {
        message.warning(`已删除记录，但文件删除失败：${d.file_error}`);
      } else if (d?.rebuild_error) {
        message.warning(`资料已删除，但知识库重建失败：${d.rebuild_error}`);
      } else {
        message.success('资料已删除，并已重建索引');
      }
      await load();
      onChanged?.();
    } catch (e) {
      message.error(describeTeacherError(e, '删除资料失败').message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRebuild = async () => {
    setRebuilding(true);
    setRebuildOk(null);
    setRebuildMsg(null);
    try {
      const res = await rebuildCourseKnowledge(courseId);
      const d = res?.data;
      if (d?.ok) {
        setRebuildOk(true);
        setRebuildMsg('知识库重建完成');
        message.success('知识库重建完成');
      } else {
        setRebuildOk(false);
        setRebuildMsg(d?.error || '知识库重建失败（后端未返回原因）');
      }
      if (d?.kb) setKb(d.kb);
      await load();
      onChanged?.();
    } catch (e) {
      const f = describeTeacherError(e, '知识库重建失败');
      setRebuildOk(false);
      setRebuildMsg(f.message);
    } finally {
      setRebuilding(false);
    }
  };

  const uploadProps: UploadProps = {
    name: 'file',
    multiple: false,
    showUploadList: false,
    accept: acceptStr,
    beforeUpload: (file) => {
      void handleUpload(file as File);
      return false;
    },
  };

  const pendingTargets = useMemo(() => pageTargets.filter((m) => {
    if (pageActive.some((a) => a.file_name === m.filename)) return false;
    if (failedPageFiles[m.filename]) return false;
    const st = pageDocs.find((d) => d.file_name === m.filename);
    return !st;
  }), [pageTargets, pageActive, failedPageFiles, pageDocs]);

  const failedTargets = useMemo(() => pageTargets.filter((m) => {
    if (pageActive.some((a) => a.file_name === m.filename)) return false;
    if (failedPageFiles[m.filename]) return true;
    const st = pageDocs.find((d) => d.file_name === m.filename);
    return !!st && (st.indexed_pages === 0 || st.covered_to > st.indexed_pages);
  }), [pageTargets, pageActive, failedPageFiles, pageDocs]);

  const totalIndexedPages = useMemo(
    () => pageTargets.reduce((sum, m) => sum + (pageDocs.find((d) => d.file_name === m.filename)?.indexed_pages || 0), 0),
    [pageTargets, pageDocs],
  );

  const activeTask = pageActive[0];
  const currentFrac = activeTask && activeTask.total > 0 ? activeTask.done / activeTask.total : 0;
  const pagePercent = pageTargets.length
    ? Math.min(100, Math.round(((donePageFiles + currentFrac) / pageTargets.length) * 100))
    : 0;

  if (forbidden) return <PermissionAlert message={forbidden} onBack={onBack} />;

  const buildPageButton = (
    <Button
      size="small"
      type={allPageTargetsReady ? 'default' : 'primary'}
      icon={<FileImageOutlined />}
      loading={pageSubmitting || pageBuilding}
      disabled={!effectiveSubjectId || pageTargets.length === 0}
      data-testid="btn-build-page-index"
      onClick={allPageTargetsReady ? undefined : () => void handleBuildPages(false)}
    >
      {pageBuilding ? '建立页面索引中…' : allPageTargetsReady ? '页面索引已就绪' : '建立页面索引'}
    </Button>
  );

  return (
    <div data-testid="teacher-materials-panel">
      <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 12 }} wrap>
        <Title level={5} style={{ margin: 0 }}>
          课程资料{courseTitle ? ` · ${courseTitle}` : ''}
        </Title>
        <Space wrap>
          <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} loading={loading}>
            刷新
          </Button>
          {allPageTargetsReady ? (
            <Popconfirm
              title="所有 PDF/PPT 课件均已建立页面索引"
              description={`当前已就绪 ${pageTargets.length} 份课件（共 ${totalIndexedPages} 页），无新增或变更无需重复转换。确定要执行增量校验吗？`}
              okText="增量校验"
              cancelText="取消"
              onConfirm={() => void handleBuildPages(false)}
            >
              {buildPageButton}
            </Popconfirm>
          ) : (
            <Tooltip title="为 PDF / PPT / PPTX 课件生成逐页图像与页码索引，用于原页预览与题库出处定位（纯本地转换，不调用付费视觉模型）">
              {buildPageButton}
            </Tooltip>
          )}
          <Button
            size="small"
            icon={<BuildOutlined />}
            loading={rebuilding}
            onClick={() => void handleRebuild()}
          >
            重建知识库
          </Button>
        </Space>
      </Space>

      {error && <ErrorAlert message={error} onRetry={() => void load()} />}

      {/* 知识库状态：不可用时必须显示原因 */}
      {kb && (
        kb.available ? (
          <Alert
            type="success"
            showIcon
            style={{ marginBottom: 12 }}
            message={`课程知识库可用（已收录 ${kb.document_count} 份文档）`}
            description={
              <Text type="secondary" style={{ fontSize: 12 }}>
                教案生成、AI 出题、学情下钻都会从此知识库检索依据。上传/删除资料后可点击「重建知识库」刷新索引。
              </Text>
            }
          />
        ) : (
          <Alert
            type="error"
            showIcon
            style={{ marginBottom: 12 }}
            message="课程知识库当前不可用"
            description={
              <Space direction="vertical" size={2}>
                <Text>原因：{kb.error || '后端未返回原因'}</Text>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  知识库不可用时，教案生成与 AI 出题会因缺少依据而失败或提示资料不足。
                </Text>
              </Space>
            }
          />
        )
      )}

      {/* 页面索引总览状态横幅 */}
      {pageTargets.length > 0 && (
        <div data-testid="page-index-status-banner" style={{ marginBottom: 12 }}>
          {pageBuilding ? (
            <Alert
              type="info"
              showIcon
              message="正在建立课件页面索引…"
              description={
                <Space direction="vertical" size={4} style={{ width: '100%' }}>
                  <Progress percent={pagePercent} size="small" strokeColor="var(--color-primary)" />
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    已完成 {donePageFiles}/{pageTargets.length} 份
                    {activeTask ? ` · 当前：${activeTask.file_name}（${PAGE_STAGE_LABEL[activeTask.stage || ''] || '处理中'}` : ''}
                    {activeTask && activeTask.total > 0 ? ` ${activeTask.done}/${activeTask.total} 页` : ''}
                    {activeTask ? '）' : ''}
                  </Text>
                </Space>
              }
            />
          ) : pageBuildError ? (
            <Alert
              type="error"
              showIcon
              message="页面索引构建失败"
              description={pageBuildError}
              action={<Button size="small" onClick={() => void handleBuildPages(false)}>重试</Button>}
            />
          ) : failedTargets.length > 0 ? (
            <Alert
              type="error"
              showIcon
              message={`有 ${failedTargets.length} 份课件页面索引失败或未完整生成`}
              description={failedTargets.map((m) => `${m.filename}：${failedPageFiles[m.filename] || '存在未生成页'}`).join('；')}
              action={<Button size="small" type="primary" onClick={() => void handleBuildPages(false)}>重试</Button>}
            />
          ) : pendingTargets.length > 0 ? (
            <Alert
              type="warning"
              showIcon
              message={`有 ${pendingTargets.length} 份 PDF/PPT 课件待建立页面索引`}
              description="建立页面索引后可直接在下方逐页预览课件原页，并在课程题库中按页码绑定教材出处。"
              action={
                <Button size="small" type="primary" onClick={() => void handleBuildPages(false)}>
                  建立页面索引
                </Button>
              }
            />
          ) : allPageTargetsReady ? (
            <Alert
              type="success"
              showIcon
              message={`页面索引已就绪（共 ${pageTargets.length} 份课件，${totalIndexedPages} 页）`}
              description="所有 PDF/PPT 课件已完成逐页索引；无新增或变更文件时无需重复转换。"
            />
          ) : null}
        </div>
      )}

      {/* 重建结果（成功/失败都要说清楚） */}
      {rebuildOk === false && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message="知识库重建失败"
          description={rebuildMsg}
          action={<Button size="small" onClick={() => void handleRebuild()}>重试</Button>}
        />
      )}
      {rebuildOk === true && (
        <Alert type="success" showIcon style={{ marginBottom: 12 }} message={rebuildMsg || '知识库重建完成'} />
      )}

      <Card size="small" title="上传资料" style={{ marginBottom: 16 }}>
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Space wrap>
            <Text>可见范围：</Text>
            <Radio.Group
              value={uploadVisibility}
              onChange={(e) => setUploadVisibility(e.target.value as MaterialVisibility)}
              optionType="button"
              buttonStyle="solid"
              size="small"
            >
              <Radio.Button value="students">学生可见</Radio.Button>
              <Radio.Button value="teacher_only">仅教师可见</Radio.Button>
            </Radio.Group>
            <Text type="secondary" style={{ fontSize: 12 }}>
              仅教师可见的资料学生看不到，但会作为教案与出题的依据。
            </Text>
          </Space>
          <Dragger {...uploadProps} disabled={uploading}>
            <p className="ant-upload-drag-icon"><InboxOutlined /></p>
            <p className="ant-upload-text">{uploading ? '上传处理中…' : '点击或拖拽文件到此区域上传'}</p>
            <p className="ant-upload-hint">{formatHintText}</p>
          </Dragger>
        </Space>
      </Card>

      <Card size="small" title={`资料列表（${materials.length}）`}>
        {loading ? (
          <LoadingBlock tip="正在加载资料…" />
        ) : materials.length === 0 ? (
          <EmptyBlock description="该课程还没有资料。上传资料后教案生成与 AI 出题才有依据。" />
        ) : (
          <Table<CourseMaterial>
            rowKey="id"
            size="small"
            dataSource={materials}
            pagination={false}
            scroll={{ x: 1080 }}
            columns={[
              {
                title: '文件名', dataIndex: 'filename', width: 240,
                render: (v: string) => (
                  <Space size={6} style={{ maxWidth: 220 }}>
                    <FileTextOutlined style={{ color: '#0f766e' }} />
                    <Tooltip title={v} placement="topLeft">
                      <Text style={{
                        maxWidth: 185, whiteSpace: 'nowrap', overflow: 'hidden',
                        textOverflow: 'ellipsis', display: 'inline-block', verticalAlign: 'middle',
                      }}>
                        {v}
                      </Text>
                    </Tooltip>
                  </Space>
                ),
              },
              {
                title: '大小', dataIndex: 'size_bytes', width: 90,
                render: (v: number | null) => formatBytes(v),
              },
              {
                title: '知识库状态', dataIndex: 'status', width: 100,
                render: (s: string) => {
                  const m = materialStatusMeta(s);
                  return <Tag color={m.color}>{m.label}</Tag>;
                },
              },
              {
                title: '页面索引', width: 175,
                render: (_: unknown, m: CourseMaterial) => {
                  if (!isPageIndexable(m.filename)) {
                    return <Text type="secondary" style={{ fontSize: 12 }}>无需建页</Text>;
                  }
                  const act = pageActive.find((a) => a.file_name === m.filename);
                  const st = pageDocs.find((d) => d.file_name === m.filename);
                  const docBusy = !!act || ((isPending('*') || isPending(m.filename)) && !isDocReady(m.filename));
                  if (docBusy) {
                    const progressText = act && act.total > 0 ? ` (${act.done}/${act.total} 页)` : '…';
                    return <Tag color="processing">处理中{progressText}</Tag>;
                  }
                  const errReason = failedPageFiles[m.filename];
                  if (errReason) {
                    return (
                      <Space size={4}>
                        <Tooltip title={errReason}><Tag color="error">失败</Tag></Tooltip>
                        <Button
                          size="small"
                          type="link"
                          style={{ padding: 0, height: 'auto' }}
                          onClick={() => void handleBuildDocPages(m.filename, st?.doc_id || `f:${m.filename}`, 1)}
                        >
                          重试
                        </Button>
                      </Space>
                    );
                  }
                  if (st) {
                    const missing = Math.max(0, st.covered_to - st.indexed_pages);
                    if (st.indexed_pages === 0 || missing > 0) {
                      return (
                        <Space size={4}>
                          <Tooltip title={missing > 0 ? `${missing} 页未成功` : '未生成有效页面'}>
                            <Tag color="error">失败（{st.indexed_pages}/{st.total_pages} 页）</Tag>
                          </Tooltip>
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: 0, height: 'auto' }}
                            onClick={() => void handleBuildDocPages(m.filename, st.doc_id, 1)}
                          >
                            重试
                          </Button>
                        </Space>
                      );
                    }
                    if (st.truncated) {
                      return (
                        <Space size={4}>
                          <Tag color="warning">部分就绪（{st.indexed_pages}/{st.total_pages} 页）</Tag>
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: 0, height: 'auto' }}
                            onClick={() => void handleBuildDocPages(m.filename, st.doc_id, st.uncovered_from || st.covered_to + 1)}
                          >
                            继续
                          </Button>
                        </Space>
                      );
                    }
                    return <Tag color="success">成功（{st.indexed_pages} 页）</Tag>;
                  }
                  return (
                    <Space size={4}>
                      <Tag color="default">待处理</Tag>
                      <Button
                        size="small"
                        type="link"
                        style={{ padding: 0, height: 'auto' }}
                        onClick={() => void handleBuildDocPages(m.filename, `f:${m.filename}`, 1)}
                      >
                        建页
                      </Button>
                    </Space>
                  );
                },
              },
              {
                title: '失败原因', dataIndex: 'error_message', width: 140,
                render: (v: string | null, m: CourseMaterial) => {
                  const reason = v || failedPageFiles[m.filename];
                  return reason ? <Text type="danger" style={{ fontSize: 12 }}>{reason}</Text> : '—';
                },
              },
              {
                title: '可见范围', dataIndex: 'visibility', width: 110,
                render: (v: string) => (
                  <Tag color={v === 'teacher_only' ? 'purple' : 'blue'}>{visibilityLabel(v)}</Tag>
                ),
              },
              {
                title: '上传时间', dataIndex: 'created_at', width: 160,
                render: (v: string) => formatTime(v),
              },
              {
                title: '操作', width: 280, fixed: 'right',
                render: (_: unknown, m: CourseMaterial) => {
                  const st = pageDocs.find((d) => d.file_name === m.filename);
                  const canPreview = isPageIndexable(m.filename)
                    && (m.filename.toLowerCase().endsWith('.pdf') || (!!st && st.indexed_pages > 0));
                  return (
                    <Space size={4}>
                      {isPageIndexable(m.filename) && (
                        <Tooltip title={canPreview ? '逐页查看课件原页' : '请先建立页面索引后再预览原页'}>
                          <Button
                            size="small"
                            type="link"
                            icon={<EyeOutlined />}
                            disabled={!canPreview || !effectiveSubjectId}
                            onClick={() => setPreviewSource({
                              doc_id: st?.doc_id || `f:${m.filename}`,
                              file_name: m.filename,
                              display_page: 1,
                            })}
                          >
                            原页预览
                          </Button>
                        </Tooltip>
                      )}
                      <Button
                        size="small"
                        type="link"
                        loading={busyId === m.id}
                        onClick={() => void handleVisibility(
                          m, m.visibility === 'teacher_only' ? 'students' : 'teacher_only')}
                      >
                        {m.visibility === 'teacher_only' ? '改为学生可见' : '设为仅教师可见'}
                      </Button>
                      <Popconfirm
                        title="删除该资料？"
                        description="删除后会同时从知识库移除并重建索引，操作不可撤销。"
                        okText="删除"
                        okButtonProps={{ danger: true }}
                        cancelText="取消"
                        onConfirm={() => void handleDelete(m)}
                      >
                        <Button size="small" type="link" danger icon={<DeleteOutlined />}
                                loading={busyId === m.id}>
                          删除
                        </Button>
                      </Popconfirm>
                    </Space>
                  );
                },
              },
            ]}
          />
        )}
        <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
          状态为「处理失败」的资料不会进入检索：请查看失败原因（常见为格式不支持、文件损坏或文本无法解析）后重新上传。
        </Paragraph>
      </Card>

      <TextbookPageDrawer
        open={!!previewSource}
        subjectId={effectiveSubjectId}
        source={previewSource}
        onClose={() => setPreviewSource(null)}
      />
    </div>
  );
};

export default MaterialsPanel;
