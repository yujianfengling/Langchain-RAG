/* eslint-disable no-console */
/**
 * Rework Batch 002-B 隔离真实浏览器全链路 E2E 验收（Playwright + 系统 Microsoft Edge）
 *
 * 覆盖：
 * 1. `/vite.svg` 静态资源响应：HTTP 200、`Content-Type: image/svg+xml`、有效 SVG 响应体；
 * 2. `TextbookPageDrawer` 多页 PDF（3 页）Canvas 渲染与第 1/2/3 页翻页内容差异 + 首尾页上一页/下一页禁用边界；
 * 3. `TextbookPageDrawer` WebP `page_index`（3 页）分页接口请求（`page=1/2/3` 对应第 1/2/3 页）与逐页不同字节数/尺寸验证；
 * 4. `TextbookPageDrawer` 无页面图文档的文本摘录降级显示；
 * 5. `teacher_only` 教师草稿课件的跨角色隔离（学生直连 `/file`、`/pages`、`/pages/image` 均返回 403，教师返回 200）；
 * 6. `KpMappingDrawer` 候选认领绑定 -> `page.reload()` 持久化验证 -> 解除绑定 -> `page.reload()` 恢复自动匹配，且公共知识图谱文件 SHA-256 保持零改动；
 * 7. `LearningEvidence` 顶部 `excluded_count`（排除证据）与 `pending_count`（待判分）指标可见，>10 条历史作答「加载更多历史作答」后就地补标旧错答错因（保留展开与列表）；
 * 8. `PracticeCard` 重练模式 `answerable === 0` 下点击「同考点题库巩固」正常重置且展示题库耗尽提示，不自动触发 `/api/tutor/stream` 或 `/api/quiz/variant`；
 * 9. 学生端与教师端全程挂载禁止自动调用请求监听器，零运行时 pageerror。
 *
 * 环境变量：
 * - `E2E_BASE_URL`（默认 `http://127.0.0.1:8014`）
 * - `E2E_TEACHER_TOKEN`（必填）
 * - `E2E_TEACHER_USER`（可选，未传时通过 `/api/auth/me` 自动读取）
 * - `E2E_SHOT_DIR`（截图输出目录）
 * - `E2E_PDF_PATH`（可选外部 3 页 PDF 路径，未传时使用 PyMuPDF 生成真实 3 页 PDF）
 * - `E2E_MANIFEST_PATH`（可选外部预置 seed 清单 JSON 路径）
 * - `E2E_PYTHON`（可选 Python 解释器路径，默认 `../../venv/Scripts/python.exe`）
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require(path.resolve(__dirname, '../../frontend/node_modules/playwright'));

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:8014';
const SHOT_DIR = process.env.E2E_SHOT_DIR || path.join(os.tmpdir(), 'rag-rework-002b-e2e-shots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function assert(name, cond, detail = '') {
  const status = cond ? 'PASS' : 'FAIL';
  results.push({ name, status, detail });
  console.log(`[${status}] ${name}${detail ? ` — ${detail}` : ''}`);
  if (!cond) throw new Error(`Assertion failed: ${name} ${detail}`);
}

async function api(urlPath, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['X-User-Token'] = token;
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, headers: res.headers, json, text };
}

async function uploadMaterialApi(courseId, token, filename, buffer, visibility = 'students', mime = 'application/pdf') {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }), filename);
  const res = await fetch(
    `${BASE}/api/teacher/courses/${encodeURIComponent(courseId)}/materials?visibility=${encodeURIComponent(visibility)}`,
    {
      method: 'POST',
      headers: { 'X-User-Token': token },
      body: form,
    },
  );
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

async function shot(page, filename) {
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: true });
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function runPy(code, args = []) {
  const pyExe = process.env.E2E_PYTHON || path.resolve(__dirname, '../../venv/Scripts/python.exe');
  const pyEnv = { ...process.env };
  delete pyEnv.PYTHONPATH;
  return execFileSync(pyExe, ['-c', code, ...args], {
    cwd: path.resolve(__dirname, '../..'),
    env: pyEnv,
    encoding: 'utf-8',
  }).trim();
}

function loadExternalManifest() {
  const mp = process.env.E2E_MANIFEST_PATH;
  if (!mp || !fs.existsSync(mp)) return null;
  return JSON.parse(fs.readFileSync(mp, 'utf-8'));
}

(async () => {
  const suffix = Math.random().toString(36).slice(2, 7);
  const pass = 'Pass12345!';
  const tokT = process.env.E2E_TEACHER_TOKEN;
  assert('A0_teacher_token_provided', Boolean(tokT));

  const meT = await api('/api/auth/me', { token: tokT });
  const tUser = process.env.E2E_TEACHER_USER || meT?.json?.data?.username || 'teacher';
  assert('A0b_teacher_identity_valid', meT.status === 200 && Boolean(tUser), `user=${tUser}`);

  // 1) /vite.svg 静态资源 Content-Type 与响应体校验
  const viteRes = await fetch(`${BASE}/vite.svg`);
  const viteCt = (viteRes.headers.get('content-type') || '').toLowerCase();
  const viteBody = await viteRes.text();
  assert(
    'A1_vite_svg_content_type_and_body',
    viteRes.status === 200 && viteCt.includes('image/svg+xml') && viteBody.includes('<svg'),
    `status=${viteRes.status} ct=${viteCt} len=${viteBody.length}`,
  );

  // 2) 初始化或读取测试数据（课程 / 班级 / 学生 / 多页 PDF / WebP page_index / 图谱 / 题库 / >10 作答）
  const manifest = loadExternalManifest();
  let courseId;
  let subjectId;
  let classId;
  let tokS;
  let pdfFilename;
  let webpFilename;
  let missingFilename;
  let teacherOnlyFilename;
  let graphFilePath;
  let graphShaBefore;
  let kpBracketId;
  let qPdf;
  let qWebp;
  let qMissing;
  let oldestUntaggedAttemptId = null;

  if (manifest) {
    courseId = manifest.courseId;
    subjectId = manifest.subjectId;
    classId = manifest.classId;
    tokS = manifest.studentToken;
    pdfFilename = manifest.pdfFilename;
    webpFilename = manifest.webpFilename;
    missingFilename = manifest.missingFilename;
    teacherOnlyFilename = manifest.teacherOnlyFilename;
    graphFilePath = manifest.graphFilePath;
    graphShaBefore = manifest.graphShaBefore || (graphFilePath ? sha256File(graphFilePath) : '');
    kpBracketId = manifest.kpBracketId;
    qPdf = manifest.qPdf;
    qWebp = manifest.qWebp;
    qMissing = manifest.qMissing;
    oldestUntaggedAttemptId = manifest.oldestUntaggedAttemptId || null;
  } else {
    const stuUser = `rw002b_s_${suffix}`;
    const regS = await api('/api/auth/register', {
      method: 'POST',
      body: { username: stuUser, password: pass, display_name: '验收学生甲' },
    });
    assert('A2_register_student', regS.status === 200);
    const loginS = await api('/api/auth/login', {
      method: 'POST',
      body: { username: stuUser, password: pass },
    });
    assert('A2b_login_student', loginS.status === 200 && Boolean(loginS.json?.data?.token));
    tokS = loginS.json.data.token;

    const courseRes = await api('/api/teacher/courses', {
      method: 'POST',
      token: tokT,
      body: { title: `002B全链路验收课_${suffix}`, description: 'Rework 002-B E2E 课程' },
    });
    assert('A3_create_course', courseRes.status === 200 && Boolean(courseRes.json?.data?.id));
    courseId = courseRes.json.data.id;
    subjectId = courseRes.json.data.subject_id;

    const clsRes = await api(`/api/teacher/courses/${courseId}/classes`, {
      method: 'POST',
      token: tokT,
      body: { name: '全链路一班' },
    });
    assert('A4_create_class', clsRes.status === 200);
    classId = clsRes.json.data.id;
    const joinRes = await api('/api/student/courses/join', {
      method: 'POST',
      token: tokS,
      body: { code: clsRes.json.data.join_code },
    });
    assert('A4b_student_join_class', joinRes.status === 200);

    // 2a) 生成或读取真实 3 页 PDF 并上传（students 可见）+ 上传 teacher_only 草稿 PDF
    const tmpPdf = process.env.E2E_PDF_PATH && fs.existsSync(process.env.E2E_PDF_PATH)
      ? process.env.E2E_PDF_PATH
      : path.join(SHOT_DIR, `lecture_3p_${suffix}.pdf`);
    if (!process.env.E2E_PDF_PATH || !fs.existsSync(process.env.E2E_PDF_PATH)) {
      runPy(
        [
          'import sys, fitz',
          'out = sys.argv[1]',
          'doc = fitz.open()',
          'specs = [(1, (0.85, 0.15, 0.15), "Page 1: Bracket Rule Intro"), (2, (0.12, 0.65, 0.25), "Page 2: Sign Flip Details"), (3, (0.15, 0.35, 0.85), "Page 3: Worked Examples")]',
          'for pno, col, title in specs:',
          '    page = doc.new_page(width=595, height=842)',
          '    page.draw_rect(fitz.Rect(40, 40, 555, 140 + pno * 30), color=col, fill=col)',
          '    page.insert_text((60, 240 + pno * 20), title, fontsize=22, color=(0.1, 0.1, 0.1))',
          'doc.save(out)',
          'doc.close()',
        ].join('\n'),
        [tmpPdf],
      );
    }
    pdfFilename = `lecture_3p_${suffix}.pdf`;
    teacherOnlyFilename = `secret_draft_${suffix}.pdf`;
    const pdfBuf = fs.readFileSync(tmpPdf);
    const upPdf = await uploadMaterialApi(courseId, tokT, pdfFilename, pdfBuf, 'students', 'application/pdf');
    const upSecret = await uploadMaterialApi(courseId, tokT, teacherOnlyFilename, pdfBuf, 'teacher_only', 'application/pdf');
    assert('A5_upload_pdfs', upPdf.status === 200 && upSecret.status === 200, `${upPdf.status}/${upSecret.status}`);

    // 2b) 注册 PPTX 课件与缺图课件元数据，并用 page_index 写入 3 张尺寸与字节各异的 WebP 页面图 + 缺图摘录页
    webpFilename = `slides_3p_${suffix}.pptx`;
    missingFilename = `missing_img_${suffix}.pptx`;
    const dummyPpt = Buffer.from(`PPTX-DUMMY-${suffix}`);
    const upPpt = await uploadMaterialApi(courseId, tokT, webpFilename, dummyPpt, 'students', 'application/octet-stream');
    const upMiss = await uploadMaterialApi(courseId, tokT, missingFilename, dummyPpt, 'students', 'application/octet-stream');
    assert('A6_upload_pptx_placeholders', upPpt.status === 200 && upMiss.status === 200);

    const seedOut = runPy(
      [
        'import json, os, sys',
        'from pathlib import Path',
        'from PIL import Image, ImageDraw',
        'from config.path_config import get_data_dir',
        'from rag.vector_store import _safe_dir_name',
        'from services import page_index',
        'sub, webp_name, miss_name = sys.argv[1], sys.argv[2], sys.argv[3]',
        'conn = page_index._conn()',
        'doc_webp = page_index._doc_id_for_file(webp_name)',
        'img_dir = page_index.images_root() / page_index._subject_key(sub) / page_index._doc_key(doc_webp)',
        'img_dir.mkdir(parents=True, exist_ok=True)',
        'specs = [(1, (420, 280), (220, 40, 40), "Slide 1"), (2, (500, 320), (40, 170, 60), "Slide 2"), (3, (580, 360), (40, 80, 220), "Slide 3")]',
        'for pno, size, rgb, txt in specs:',
        '    p = img_dir / f"page_{pno}.webp"',
        '    im = Image.new("RGB", size, rgb)',
        '    dr = ImageDraw.Draw(im)',
        '    dr.rectangle([20, 20, size[0]-20-(pno-1)*15, size[1]-20], outline=(255,255,255), width=6)',
        '    im.save(p, format="WEBP", quality=85)',
        '    conn.execute("INSERT OR REPLACE INTO pages (subject_id, doc_id, file_name, page_no, image_path, width, height, text, blocks_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",',
        '        (sub, doc_webp, webp_name, pno, str(p), size[0], size[1], f"{txt} 真实文本摘录", "[]", "2026-12-27T10:00:00"))',
        'conn.execute("INSERT OR REPLACE INTO doc_state (subject_id, doc_id, file_name, total_pages, covered_to, truncated, source_sha, updated_at) VALUES (?,?,?,?,?,?,?,?)",',
        '    (sub, doc_webp, webp_name, 3, 3, 0, "sha_webp", "2026-12-27T10:00:00"))',
        'doc_miss = page_index._doc_id_for_file(miss_name)',
        'conn.execute("INSERT OR REPLACE INTO pages (subject_id, doc_id, file_name, page_no, image_path, width, height, text, blocks_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",',
        '    (sub, doc_miss, miss_name, 1, "", None, None, "无图课件真实摘录：注意括号前负号变号", "[]", "2026-12-27T10:00:00"))',
        'conn.execute("INSERT OR REPLACE INTO doc_state (subject_id, doc_id, file_name, total_pages, covered_to, truncated, source_sha, updated_at) VALUES (?,?,?,?,?,?,?,?)",',
        '    (sub, doc_miss, miss_name, 1, 1, 0, "sha_miss", "2026-12-27T10:00:00"))',
        'conn.commit()',
        'conn.close()',
        'gdir = Path(get_data_dir()) / "knowledge_graph"',
        'gdir.mkdir(parents=True, exist_ok=True)',
        'gfile = gdir / f"{_safe_dir_name(sub)}.json"',
        'gdoc = {"subject_id": sub, "nodes": [{"id": "gn_bracket", "label": "去括号", "type": "concept", "weight": 3}, {"id": "gn_eq", "label": "一元一次方程", "type": "concept", "weight": 4}], "edges": [{"source": "gn_eq", "target": "gn_bracket", "relation": "前置条件"}]}',
        'gfile.write_text(json.dumps(gdoc, ensure_ascii=False), encoding="utf-8")',
        'print(str(gfile))',
      ].join('\n'),
      [subjectId, webpFilename, missingFilename],
    );
    graphFilePath = seedOut.split(/\r?\n/).pop().trim();
    assert('A7_seed_page_index_and_graph', Boolean(graphFilePath && fs.existsSync(graphFilePath)), graphFilePath);
    graphShaBefore = sha256File(graphFilePath);

    // 2c) 录入题目：3 道「去括号」带不同课件出处 + 1 道「方程」（contained 待确认）
    const createQ = async (payload) => {
      const r = await api(`/api/teacher/courses/${courseId}/questions`, { method: 'POST', token: tokT, body: payload });
      assert('A8_create_question', r.status === 200 && Boolean(r.json?.data?.id), r.text.slice(0, 120));
      return r.json.data;
    };

    qPdf = await createQ({
      knowledge_point: '去括号',
      type: 'single_choice',
      question: `PDF出处测试：化简 -(a - 3b) 的结果是？ [${suffix}]`,
      options: ['-a + 3b', '-a - 3b', 'a - 3b', 'a + 3b'],
      answer: 'A',
      explanation: '负负得正。',
      textbook_source: {
        doc_id: `f:${pdfFilename}`,
        file_name: pdfFilename,
        page: 0,
        display_page: 1,
        snippet: 'PDF 第 1 页：去括号法则定义',
      },
      full_score: 2,
    });
    qWebp = await createQ({
      knowledge_point: '去括号',
      type: 'single_choice',
      question: `WebP出处测试：化简 -2(x - 4) 的结果是？ [${suffix}]`,
      options: ['-2x + 8', '-2x - 8', '2x - 8', '-2x + 4'],
      answer: 'A',
      explanation: '-2 * (-4) = +8。',
      textbook_source: {
        doc_id: `f:${webpFilename}`,
        file_name: webpFilename,
        page: 0,
        display_page: 1,
        snippet: 'Slide 1 真实文本摘录',
      },
      full_score: 2,
    });
    qMissing = await createQ({
      knowledge_point: '去括号',
      type: 'single_choice',
      question: `缺图降级测试：化简 5 - (y - 2) 的结果是？ [${suffix}]`,
      options: ['7 - y', '3 - y', '7 + y', '3 + y'],
      answer: 'A',
      explanation: '5 - y + 2 = 7 - y。',
      textbook_source: {
        doc_id: `f:${missingFilename}`,
        file_name: missingFilename,
        page: 0,
        display_page: 1,
        snippet: '无图课件真实摘录：注意括号前负号变号',
      },
      full_score: 2,
    });
    await createQ({
      knowledge_point: '一次方程',
      type: 'single_choice',
      question: `映射测试：解方程 x + 2 = 5 [${suffix}]`,
      options: ['3', '2', '5', '7'],
      answer: 'A',
      explanation: 'x = 5 - 2 = 3。',
      full_score: 2,
    });

    kpBracketId = qPdf.knowledge_point_id;
    assert('A8b_kp_id_consistent', Boolean(kpBracketId) && kpBracketId === qWebp.knowledge_point_id && kpBracketId === qMissing.knowledge_point_id);

    // 2d) 构造 >10 条历史作答（含 1 条 after_reveal 计入 excluded_count，及更早的未标错因错答）
    // 提交顺序：先交 9 条旧错答（最老第 1 条保留未标错因，后续可通过「加载更多历史作答」定位补标），
    // 再交 1 条 after_reveal（触发 excluded_count >= 1），最后交 qMissing / qWebp / qPdf 错答以便前 3 条展示对应课件入口！
    for (let i = 0; i < 9; i += 1) {
      const targetQ = i % 2 === 0 ? qWebp : qMissing;
      const ans = await api('/api/tutor/practice/answer', {
        method: 'POST',
        token: tokS,
        body: {
          subject_id: subjectId,
          question_id: targetQ.id,
          answer: 'B',
          client_token: `rw002b-old-${i}-${suffix}`,
        },
      });
      assert(`A9_old_attempt_${i}`, ans.status === 200);
      if (i === 0) {
        oldestUntaggedAttemptId = ans.json.data.attempt.attempt_id;
      }
    }
    const revRes = await api(`/api/quiz/reveal/${qWebp.id}`, { method: 'POST', token: tokS });
    assert('A9b_explicit_reveal_for_excluded', revRes.status === 200);
    const afterRevAns = await api('/api/tutor/practice/answer', {
      method: 'POST',
      token: tokS,
      body: {
        subject_id: subjectId,
        question_id: qWebp.id,
        answer: 'A',
        client_token: `rw002b-after-rev-${suffix}`,
      },
    });
    assert('A9c_after_reveal_attempt_recorded', afterRevAns.status === 200);

    for (const [tag, qObj] of [['miss', qMissing], ['webp', qWebp], ['pdf', qPdf]]) {
      const ans = await api('/api/tutor/practice/answer', {
        method: 'POST',
        token: tokS,
        body: {
          subject_id: subjectId,
          question_id: qObj.id,
          answer: 'C',
          client_token: `rw002b-recent-${tag}-${suffix}`,
        },
      });
      assert(`A9d_recent_attempt_${tag}`, ans.status === 200);
    }
  }

  // 3) teacher_only 课件跨角色隔离（学生 403，教师 200）
  const stuDraftFile = await api(`/api/knowledge/${encodeURIComponent(subjectId)}/documents/${encodeURIComponent(teacherOnlyFilename)}/file`, { token: tokS });
  const stuDraftPages = await api(`/api/knowledge/${encodeURIComponent(subjectId)}/documents/${encodeURIComponent(teacherOnlyFilename)}/pages`, { token: tokS });
  const stuDraftImg = await api(`/api/knowledge/${encodeURIComponent(subjectId)}/pages/image?doc_id=${encodeURIComponent(`f:${teacherOnlyFilename}`)}&page=0`, { token: tokS });
  const teaDraftFile = await api(`/api/knowledge/${encodeURIComponent(subjectId)}/documents/${encodeURIComponent(teacherOnlyFilename)}/file`, { token: tokT });
  assert(
    'B1_teacher_only_doc_isolated_403_for_student_200_for_teacher',
    stuDraftFile.status === 403 && stuDraftPages.status === 403 && stuDraftImg.status === 403 && teaDraftFile.status === 200,
    `stu=${stuDraftFile.status}/${stuDraftPages.status}/${stuDraftImg.status} tea=${teaDraftFile.status}`,
  );

  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const consoleErrors = [];
  const forbiddenRequests = [];

  const attachWatchers = (page, roleTag) => {
    page.on('pageerror', (err) => consoleErrors.push(`${roleTag}:${String(err)}`));
    page.on('request', (req) => {
      const u = req.url();
      if (u.includes('/api/tutor/stream') || u.includes('/api/quiz/variant')) {
        forbiddenRequests.push(`${roleTag}:${u}`);
      }
    });
  };

  try {
    // 4) 学生端浏览器验收：LearningEvidence（excluded_count + 加载更多 + 错因补标） & TextbookPageDrawer（PDF / WebP / 缺图）
    const stuCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await stuCtx.addInitScript((tk) => { localStorage.setItem('edu_user_token', tk); }, tokS);
    const stuPage = await stuCtx.newPage();
    attachWatchers(stuPage, 'student');

    const webpImageFetches = [];
    stuPage.on('response', async (resp) => {
      const u = resp.url();
      if (u.includes(`/api/knowledge/${encodeURIComponent(subjectId)}/pages/image`) && u.includes(encodeURIComponent(webpFilename))) {
        try {
          const parsed = new URL(u);
          const buf = await resp.body();
          webpImageFetches.push({
            pageParam: parsed.searchParams.get('page'),
            status: resp.status(),
            bytes: buf.byteLength,
            ct: resp.headers()['content-type'] || '',
          });
        } catch { /* ignore */ }
      }
    });

    await stuPage.goto(
      `${BASE}/me?subject=${encodeURIComponent(subjectId)}&days=30&tab=graph&node=gn_bracket&kp=${encodeURIComponent(kpBracketId)}`,
      { waitUntil: 'domcontentloaded' },
    );
    await stuPage.waitForSelector('[data-testid="learning-evidence-panel"]', { timeout: 20000 });
    await stuPage.waitForSelector('[data-testid="evidence-excluded-count"]', { timeout: 15000 });

    const excludedText = (await stuPage.locator('[data-testid="evidence-excluded-count"]').innerText()).trim();
    const pendingText = (await stuPage.locator('[data-testid="evidence-pending-count"]').innerText()).trim();
    assert(
      'C1_excluded_and_pending_counts_visible',
      /[1-9]\d*/.test(excludedText) && pendingText.includes('次'),
      `excluded=${excludedText} pending=${pendingText}`,
    );

    // 验证初始 limit=10 展示加载更多按钮，点击加载 >10 条历史并补标最老错答错因（保持展开不清空）
    await stuPage.waitForSelector('[data-testid="evidence-load-more"]', { timeout: 10000 });
    await stuPage.click('[data-testid="evidence-load-more"]');
    await stuPage.waitForFunction(() => document.querySelectorAll('[data-testid="evidence-attempt"]').length > 10, null, { timeout: 15000 });
    const loadedAttemptCount = await stuPage.locator('[data-testid="evidence-attempt"]').count();
    assert('C2_load_more_loads_gt_10_attempts', loadedAttemptCount > 10, `count=${loadedAttemptCount}`);

    if (oldestUntaggedAttemptId) {
      const oldCard = stuPage.locator(`[data-testid="evidence-attempt"][data-attempt-id="${oldestUntaggedAttemptId}"]`);
      await oldCard.scrollIntoViewIfNeeded();
      await oldCard.locator('[data-testid="evidence-attempt-tag-cause"][data-cause-code="formula_recall"]').click();
      await oldCard.locator('[data-testid="evidence-attempt-error-cause"]').waitFor({ state: 'visible', timeout: 10000 });
      const countAfterTag = await stuPage.locator('[data-testid="evidence-attempt"]').count();
      assert(
        'C3_inline_tag_preserves_expanded_gt_10_attempts',
        countAfterTag === loadedAttemptCount,
        `before=${loadedAttemptCount} after=${countAfterTag}`,
      );
    }
    await shot(stuPage, 'rw002b-01-evidence-excluded-and-load-more.png');

    // 4b) TextbookPageDrawer：真实 3 页 PDF Canvas 渲染（第 1/2/3 页）与首尾禁用边界
    const openAttemptDrawer = async (filename) => {
      const card = stuPage.locator('[data-testid="evidence-attempt"]', { hasText: filename }).first();
      await card.scrollIntoViewIfNeeded();
      await card.locator('[data-testid="evidence-open-textbook"]').click();
      await stuPage.waitForSelector('[data-testid="textbook-page-drawer"]', { timeout: 10000 });
    };

    await openAttemptDrawer(pdfFilename);
    await stuPage.waitForSelector('[data-pdf-page="1"] canvas', { timeout: 15000 });
    await stuPage.waitForFunction(() => {
      const c = document.querySelector('[data-pdf-page="1"] canvas');
      return Boolean(c && c.width > 0 && c.height > 0);
    }, null, { timeout: 15000 });
    const pdfPrevDisabled1 = await stuPage.locator('[data-testid="textbook-prev-page"]').isDisabled();
    const pdfSnap1 = await stuPage.evaluate(() => document.querySelector('[data-pdf-page="1"] canvas').toDataURL());
    assert('D1_pdf_page1_canvas_rendered_and_prev_disabled', pdfPrevDisabled1 && pdfSnap1.length > 1000);

    await stuPage.click('[data-testid="textbook-next-page"]');
    await stuPage.waitForSelector('[data-pdf-page="2"] canvas', { timeout: 15000 });
    await stuPage.waitForFunction(() => {
      const c = document.querySelector('[data-pdf-page="2"] canvas');
      return Boolean(c && c.width > 0 && c.height > 0);
    }, null, { timeout: 15000 });
    const pdfSnap2 = await stuPage.evaluate(() => document.querySelector('[data-pdf-page="2"] canvas').toDataURL());
    assert('D2_pdf_page2_distinct_canvas', pdfSnap2 !== pdfSnap1);

    await stuPage.click('[data-testid="textbook-next-page"]');
    await stuPage.waitForSelector('[data-pdf-page="3"] canvas', { timeout: 15000 });
    await stuPage.waitForFunction(() => {
      const c = document.querySelector('[data-pdf-page="3"] canvas');
      return Boolean(c && c.width > 0 && c.height > 0);
    }, null, { timeout: 15000 });
    const pdfSnap3 = await stuPage.evaluate(() => document.querySelector('[data-pdf-page="3"] canvas').toDataURL());
    const pdfNextDisabled3 = await stuPage.locator('[data-testid="textbook-next-page"]').isDisabled();
    assert('D3_pdf_page3_distinct_and_next_disabled', pdfSnap3 !== pdfSnap2 && pdfNextDisabled3, `nextDisabled=${pdfNextDisabled3}`);
    await shot(stuPage, 'rw002b-02-textbook-pdf-page3.png');

    await stuPage.locator('.ant-drawer-open .ant-drawer-close').first().click();
    await stuPage.waitForSelector('.ant-drawer-open', { state: 'hidden', timeout: 8000 });

    // 4c) TextbookPageDrawer：真实 3 页 WebP page_index（验证第 1/2/3 页 distinct 尺寸与字节，及接口请求 page=1/2/3）
    const webpDims = [];
    const expectedWidths = { 1: 420, 2: 500, 3: 580 };
    const syncWebpFetches = [];
    const waitWebpResp = (p1) => stuPage.waitForResponse((resp) => {
      const u = resp.url();
      if (!u.includes(`/api/knowledge/${encodeURIComponent(subjectId)}/pages/image`)) return false;
      if (!u.includes(encodeURIComponent(webpFilename))) return false;
      return new URL(u).searchParams.get('page') === String(p1);
    }, { timeout: 12000 });
    let currentResp = await Promise.all([waitWebpResp(1), openAttemptDrawer(webpFilename)]).then(([r]) => r);
    for (const expectedPage1 of [1, 2, 3]) {
      const buf = await currentResp.body();
      const hdrLen = Number(currentResp.headers()['content-length'] || 0);
      syncWebpFetches.push({
        pageParam: String(expectedPage1),
        status: currentResp.status(),
        bytes: buf.length || hdrLen,
        ct: currentResp.headers()['content-type'] || '',
      });
      await stuPage.waitForFunction(({ p, w }) => {
        const d = document.querySelector('[data-testid="textbook-page-drawer"]');
        const img = document.querySelector('[data-testid="textbook-page-image"]');
        return Boolean(d && d.getAttribute('data-page') === String(p) && img && img.complete && img.naturalWidth === w);
      }, { p: expectedPage1, w: expectedWidths[expectedPage1] }, { timeout: 12000 });
      const dim = await stuPage.evaluate(() => {
        const img = document.querySelector('[data-testid="textbook-page-image"]');
        return `${img.naturalWidth}x${img.naturalHeight}`;
      });
      webpDims.push(dim);
      if (expectedPage1 < 3) {
        const nextPromise = waitWebpResp(expectedPage1 + 1);
        await stuPage.click('[data-testid="textbook-next-page"]');
        currentResp = await nextPromise;
      }
    }
    const webpNextDisabled3 = await stuPage.locator('[data-testid="textbook-next-page"]').isDisabled();
    const collected = syncWebpFetches;
    const fetchedPages = collected.map((x) => x.pageParam);
    const uniqueBytes = new Set(collected.map((x) => x.bytes));
    const uniqueDims = new Set(webpDims);
    assert(
      'D4_webp_3_pages_distinct_bytes_and_dimensions',
      webpNextDisabled3
      && collected.every((x) => x.status === 200 && x.bytes > 0)
      && fetchedPages.includes('1') && fetchedPages.includes('2') && fetchedPages.includes('3')
      && uniqueBytes.size === 3 && uniqueDims.size === 3,
      `pages=${fetchedPages.join(',')} dims=${webpDims.join(',')} bytes=${collected.map((x) => x.bytes).join(',')}`,
    );
    await shot(stuPage, 'rw002b-03-textbook-webp-page3.png');

    await stuPage.locator('.ant-drawer-open .ant-drawer-close').first().click();
    await stuPage.waitForSelector('.ant-drawer-open', { state: 'hidden', timeout: 8000 });

    // 4d) TextbookPageDrawer：缺图文档降级展示摘录
    await openAttemptDrawer(missingFilename);
    await stuPage.waitForSelector('[data-testid="textbook-page-excerpt"]', { timeout: 10000 });
    const excerptText = await stuPage.locator('[data-testid="textbook-page-excerpt"]').innerText();
    const brokenImgCount = await stuPage.locator('[data-testid="textbook-page-image"]').count();
    assert(
      'D5_missing_image_shows_excerpt_fallback',
      excerptText.includes('无图课件真实摘录') && brokenImgCount === 0,
      excerptText.slice(0, 120),
    );
    await stuPage.locator('.ant-drawer-open .ant-drawer-close').first().click();
    await stuPage.waitForSelector('.ant-drawer-open', { state: 'hidden', timeout: 8000 });

    // 4e) P2-10：PracticeCard 重练模式 answerable === 0 时点击「同考点题库巩固」正常重置且展示提示，零自动 AI 请求
    await stuPage.goto(
      `${BASE}/student?subject=${encodeURIComponent(subjectId)}&kp=${encodeURIComponent('去括号')}&kpId=${encodeURIComponent(kpBracketId)}&action=practice&graphNode=gn_bracket`,
      { waitUntil: 'domcontentloaded' },
    );
    await stuPage.waitForSelector('[data-testid="targeted-exhausted"] [data-testid="targeted-review-start"]', { timeout: 15000 });
    await stuPage.click('[data-testid="targeted-review-start"]');
    await stuPage.waitForSelector('[data-testid="targeted-review-ready"] [data-testid="practice-item"]', { timeout: 12000 });
    const reviewItems = stuPage.locator('[data-testid="targeted-review-ready"] [data-testid="practice-item"]');
    const reviewCount = await reviewItems.count();
    // 答错所有当前重练题直到出现「同考点题库巩固」按钮（或答完最后一道）
    for (let idx = 0; idx < reviewCount; idx += 1) {
      const item = reviewItems.nth(idx);
      await item.locator('.ant-radio-wrapper').nth(1).click();
      await item.locator('[data-testid="practice-submit"]').click();
      await item.locator('[data-testid="practice-result"]').waitFor({ state: 'visible', timeout: 10000 });
    }
    const lastConsolidateBtn = reviewItems.last().locator('[data-testid="practice-consolidate-bank"]');
    await lastConsolidateBtn.waitFor({ state: 'visible', timeout: 8000 });
    await lastConsolidateBtn.click();
    await stuPage.waitForSelector('[data-testid="targeted-review-bank-exhausted"]', { timeout: 10000 });
    const resetSubmitCount = await stuPage.locator('[data-testid="targeted-review-ready"] [data-testid="practice-submit"]').count();
    assert('E1_review_consolidate_resets_cleanly_without_stall', resetSubmitCount === reviewCount, `submitCount=${resetSubmitCount}`);
    await shot(stuPage, 'rw002b-04-practice-review-consolidate-reset.png');

    // 5) 教师端浏览器验收：KpMappingDrawer 认领绑定 -> reload 持久化 -> 解绑 -> reload 恢复自动匹配，且公共图谱 SHA-256 不变
    const teaCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    await teaCtx.addInitScript((tk) => { localStorage.setItem('edu_user_token', tk); }, tokT);
    const teaPage = await teaCtx.newPage();
    attachWatchers(teaPage, 'teacher');

    await teaPage.goto(
      `${BASE}/teacher?courseId=${encodeURIComponent(courseId)}&classId=${encodeURIComponent(classId)}&section=analytics`,
      { waitUntil: 'domcontentloaded' },
    );
    await teaPage.waitForSelector('text=知识点与图谱', { timeout: 15000 });
    await teaPage.click('text=知识点与图谱');
    await teaPage.waitForSelector('[data-testid="open-kp-mapping-drawer"]', { timeout: 10000 });
    await teaPage.click('[data-testid="open-kp-mapping-drawer"]');
    await teaPage.waitForSelector('[data-testid="kp-mapping-drawer"]', { timeout: 10000 });
    await teaPage.waitForSelector('[data-testid="kp-bind-candidate"]', { timeout: 10000 });
    await teaPage.locator('[data-testid="kp-bind-candidate"]').first().click();
    await teaPage.waitForSelector('[data-testid="kp-unbind-btn"]', { timeout: 10000 });

    await teaPage.reload({ waitUntil: 'domcontentloaded' });
    await teaPage.waitForSelector('text=知识点与图谱', { timeout: 15000 });
    await teaPage.click('text=知识点与图谱');
    await teaPage.waitForSelector('[data-testid="open-kp-mapping-drawer"]', { timeout: 10000 });
    await teaPage.click('[data-testid="open-kp-mapping-drawer"]');
    await teaPage.waitForSelector('[data-testid="kp-mapping-drawer"]', { timeout: 10000 });
    if ((await teaPage.locator('[data-testid="kp-unbind-btn"]').count()) === 0) {
      await teaPage.locator('[data-testid="kp-mapping-drawer"] .ant-segmented-item', { hasText: '全部知识点' }).click();
    }
    await teaPage.waitForSelector('[data-testid="kp-unbind-btn"]', { timeout: 10000 });
    assert('F1_kp_mapping_claim_persists_after_reload', true);
    await shot(teaPage, 'rw002b-05-kp-mapping-persisted.png');

    await teaPage.locator('[data-testid="kp-unbind-btn"]').first().click();
    await teaPage.waitForSelector('[data-testid="kp-bind-candidate"]', { timeout: 10000 });

    await teaPage.reload({ waitUntil: 'domcontentloaded' });
    await teaPage.waitForSelector('text=知识点与图谱', { timeout: 15000 });
    await teaPage.click('text=知识点与图谱');
    await teaPage.waitForSelector('[data-testid="open-kp-mapping-drawer"]', { timeout: 10000 });
    await teaPage.click('[data-testid="open-kp-mapping-drawer"]');
    await teaPage.waitForSelector('[data-testid="kp-mapping-drawer"]', { timeout: 10000 });
    await teaPage.waitForSelector('[data-testid="kp-bind-candidate"]', { timeout: 10000 });
    const unbindRemaining = await teaPage.locator('[data-testid="kp-unbind-btn"]').count();
    assert('F2_kp_mapping_unbind_reverts_to_auto_match_after_reload', unbindRemaining === 0, `unbindRemaining=${unbindRemaining}`);

    if (graphFilePath && graphShaBefore) {
      const graphShaAfter = sha256File(graphFilePath);
      assert('F3_public_graph_sha256_unchanged', graphShaAfter === graphShaBefore, `${graphShaBefore} -> ${graphShaAfter}`);
    }

    assert('G1_zero_forbidden_requests', forbiddenRequests.length === 0, forbiddenRequests.join(','));
    const unexpectedErrors = consoleErrors.filter((e) => !e.includes('favicon'));
    assert('G2_zero_runtime_page_errors', unexpectedErrors.length === 0, unexpectedErrors.join(' | '));

    console.log(`\nREWORK 002-B FULL E2E SUMMARY: ${results.filter((r) => r.status === 'PASS').length} PASS / ${results.filter((r) => r.status === 'FAIL').length} FAIL`);
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('REWORK 002-B FULL E2E FAILED:', err);
  process.exit(1);
});
