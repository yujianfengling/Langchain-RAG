'use strict';
/*
 * 普通重练定向浏览与落库验收（只在 E2E_RUN_DIR 内写新的输出子目录）。
 * 使用真实 API 与 Edge；不启服务，不加载正式 data，不改产品源代码、文档或现有脚本。禁止 commit/push。
 * 主代理运行： E2E_RUN_DIR=<new run> node scripts/e2e/e2e-mastery-review-consistency.cjs
 * 默认 --scenario wrong；--scenario correct 必须给另一个全新 run，重复连错/连对用 --repeats 1..12。
 * 其他独立场景：all-reviews、all-answered、wrong-correct、correct-wrong；
 * --scenario both --wrong-run <new run> --correct-run <another new run>（或 --runs JSON/逗号映射）。
 * --scenario all --runs <JSON map for six cases, each new run> 可批量；--output 在该 run 内，
 * 默认 review-consistency/<case>，可由 E2E_OUT_DIR 替代。每次消费一个全新 run（失败亦须换 run）。
 * 需 E2E_BASE_URL（默认 http://127.0.0.1:8013），可选 E2E_EXPECTED_SEED=<manifest seed>、
 * E2E_BROWSER_TIMEOUT_MS=12000(4500..60000)、E2E_BROWSER_CHANNEL=msedge、E2E_HEADED=1。
 * 依赖 Node>=22.16/23.4 的 node:sqlite（不安装包）、frontend/node_modules/playwright 与当前隔离服务。
 * 可加 E2E_SKIP_DB_READ=1 仅跳过只读 SQL；不跳过真实提交/页面/API 验证。
 * 每个成功场景写六个指定 PNG、e2e-report.json、browser.log、mastery-before.json、mastery-after.json。
 * 退出 0 = 完成且零 FAIL；1 = 验收失败或未完成；2 = 路径、参数或缺少依赖保护拒绝。
 * 同一天种子不能证明跨天记忆或模拟在线模型；教师端验授权档案及长期证据接口，未验证另设长期评语 UI。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const REPO = path.resolve(__dirname, '../..');
const { resolveRunPaths } = require('./_e2e_run_path.cjs');
const { chromium } = require(path.join(REPO, 'frontend/node_modules/playwright'));
let DatabaseSync = null;
try { DatabaseSync = require('node:sqlite').DatabaseSync; } catch (e) { if (!/Cannot find module|Unknown module/i.test(String(e))) throw e; }
class GuardError extends Error { constructor(message) { super(message); this.guard = true; } }
function guard(msg) { throw new GuardError(msg); }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const enc = encodeURIComponent;
const hash = (v) => crypto.createHash('sha256').update(String(v), 'utf8').digest('hex');
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
function canon(v) { if (Array.isArray(v)) return v.map(canon); if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])); return v; }
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));
function atomicWrite(p, text) { const t = p + '.tmp-' + process.pid; fs.writeFileSync(t, text, 'utf8'); fs.renameSync(t, p); }
const writeJson = (p, v) => atomicWrite(p, JSON.stringify(v, null, 2) + '\n');
function hashTree(root, skip = new Set()) { const out = {}; function walk(p, rel) { for (const e of fs.readdirSync(p, { withFileTypes: true })) { if (skip.has(e.name.toLowerCase())) continue; const f = path.join(p, e.name), sub = rel ? rel + '/' + e.name : e.name; if (e.isSymbolicLink()) guard('哈希源不得含链接：' + f); if (e.isDirectory()) walk(f, sub); else if (e.isFile()) out[sub] = hash(fs.readFileSync(f)); } } walk(root, ''); return out; }
const diff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => a[k] !== b[k]);
function isInside(p, c) { const r = path.relative(p, c); return !!r && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r); }
const CASES = ['wrong', 'correct', 'all-reviews', 'all-answered', 'wrong-correct', 'correct-wrong'];
const ONLY_TEST = ['01-before-review.png', '02-review-wrong.png', '03-after-review.png', '04-evidence-history.png', '05-review-correct.png', '06-teacher-profile.png', 'e2e-report.json', 'browser.log', 'mastery-before.json', 'mastery-after.json'];
const KP = '合并同类项';
function sameAdvice(a,b){return !!a&&!!b&&['type','label','concept','reason','knowledge_point_id'].every(k=>a[k]===b[k]);}
function sameAdviceAction(a,b){return !!a&&!!b&&['type','label','concept','knowledge_point_id'].every(k=>a[k]===b[k]);}
function norm(a){const c=x=>x===true||x===1||x==='1'?true:x===false||x===0||x==='0'?false:x==null?null:x;return {id:a.attempt_id||a.id,qid:a.question_id,attempt_no:a.attempt_no,attempt_kind:a.attempt_kind,is_correct:c(a.is_correct),grade_status:a.grade_status,result_status:a.result_status??null,knowledge_point_id:a.knowledge_point_id??null,score:a.score??null,full_score:a.full_score??null,user_answer:a.user_answer??null,created_at:a.created_at??null};}
const act=a=>a&&{type:a.type,label:a.label,concept:a.concept,reason:a.reason,knowledge_point_id:a.knowledge_point_id,graph_node_id:a.graph_node_id,map_node_id:a.map_node_id};
const keys=['mastery_level','evidence_count','correct_count','wrong_count','review_correct_count','review_wrong_count','mistake_count','display_status','display_status_label','status_reason','long_term_confirmed','consolidated','spaced_review'];
const stMatches=(a,b)=>!!a&&!!b&&keys.every(k=>a[k]===b[k]);
function common(o){const n=o.graphNode.learning_state||o.graphNode,p=o.feedbackPoint;return {knowledge_point_id:p.knowledge_point_id,mastery_level:p.mastery_level??null,evidence_count:p.evidence_count,correct_count:p.correct_count,wrong_count:p.wrong_count,review_correct_count:p.review_correct_count,review_wrong_count:p.review_wrong_count,mistake_count:p.mistake_count,display_status:p.display_status,display_status_label:p.display_status_label,status_reason:p.status_reason,long_term_confirmed:p.long_term_confirmed??null,consolidated:p.consolidated??false,spaced_review:p.spaced_review??false,graph_status:n.display_status??n.status};}
function viewSnapshot(o){const c=common(o),n=o.graphNode.learning_state||o.graphNode,p=o.feedbackPoint,q=(r)=>norm(r),f=act(p.recommended_action);const sv={feedback:c,graph:n,evidence:o.evidence.learning_state,teacher_evidence:o.teacherEvidence.learning_state,teacher_graph:o.teacherGraphNode.learning_state};const av={feedback:f,evidence:act(o.evidence.recommended_action),teacher_evidence:act(o.teacherEvidence.recommended_action)};if(o.teacher){sv.teacher_profile=o.teacher.learning_state||o.teacher;av.teacher=act(o.teacher.recommended_action);}return {at:stamp(),summary:c,status_views:sv,advices:av,top_feedback:act(o.feedback.next_action),top_teacher:o.teacherProfile.next_actions||[],chain:o.chain,history:o.attempts.map(q),by_question:{combine_1:o.q1.map(q),combine_2:o.q2.map(q)},wrong_book:o.feedback.wrong_questions||null};}
function verifyViews(ok,label,v,plan){const a=v.summary,last=v.history[0],rejectPositive=a.display_status==='weak'||!!(last&&!last.is_correct);for(const [k,b] of Object.entries(v.status_views))if(k!=='feedback')ok(label+'.view-'+k+'-consistent',stMatches(a,b),{expected:a,actual:b});for(const [k,b] of Object.entries(v.advices))if(['evidence','teacher_evidence','teacher'].includes(k))ok(label+'.action-'+k+'-consistent',sameAdvice(v.advices.feedback,b),{feedback:v.advices.feedback,compared:b});ok(label+'.no-false-positive-language',(!rejectPositive||(!String(a.status_reason).includes('近期表现良好')&&!String(v.advices.feedback?.reason||'').includes('近期表现良好')))&&a.long_term_confirmed===false&&a.display_status!=='mastered',{summary:a,advice:v.advices.feedback});ok(label+'.history-two-endpoints-match',v.history.length===v.by_question.combine_1.length+v.by_question.combine_2.length&&v.history.every(r=>r.knowledge_point_id===plan.kp.knowledge_point_id),{count:v.history.length});}
function checkNumericFinal(ok,v,want,label){for(const [k,n] of Object.entries(want))ok(label+'.mastery-'+k+'-exact',v.summary[k]===n,{actual:v.summary[k],expected:n});}
function writeAtomic(pathname,text){const tmp=pathname+'.tmp-'+process.pid+'.'+crypto.randomBytes(3).toString('hex');fs.writeFileSync(tmp,text,'utf8');fs.renameSync(tmp,pathname);}
function lowerCheck(ok,label,previous,v){const p=previous.summary,c=v.summary;ok(label+'.repeated-wrong-does-not-raise-mastery',typeof p.mastery_level==='number'&&c.mastery_level<=p.mastery_level,{before:p.mastery_level,after:c.mastery_level});ok(label+'.original-independent-wrong-is-not-decreased',c.wrong_count>=p.wrong_count,{before:p.wrong_count,after:c.wrong_count});ok(label+'.advice-not-upgraded',sameAdviceAction(previous.advices.feedback,v.advices.feedback),{before:previous.advices.feedback,after:v.advices.feedback});ok(label+'.status-not-upgraded',c.display_status!=='developing'&&c.display_status!=='mastered'&&!String(c.status_reason).includes('近期表现良好'),v.summary);ok(label+'.independent-origin-preserved',v.history.some(r=>r.attempt_no===1&&r.attempt_kind==='independent'&&r.is_correct===false&&r.grade_status==='graded'&&r.result_status==='valid_zero'),previous.history.find(r=>r.attempt_no===1));}
const B_NAME = '周小乙';
const ROLE_TEXT = { independent: '独立作答', review: '复测' };
const RESULT_TEXT = { valid_score: '有效得分', valid_zero: '真实零分', pending_grade: '待评分', unanswered: '未作答', not_in_scope: '本次未测' };
const pnow = () => new Date().toISOString();
function parseArgv(a) { const out = {}, names = new Set(['--scenario', '--output', '--repeats', '--runs', '--wrong-run', '--correct-run']); for (let i = 0; i < a.length; i += 2) { if (!names.has(a[i]) || a[i + 1] === undefined || Object.hasOwn(out, a[i])) guard('非法/重复参数：' + a[i]); out[a[i]] = a[i + 1]; } return out; }
function parseRuns(raw) { if (!raw) return {}; let m = {}; try { m = JSON.parse(raw); if (!m || Array.isArray(m) || typeof m !== 'object' || !Object.values(m).every(x => typeof x === 'string')) throw new Error('需要 string map'); } catch (e) { if (/^\s*[{[]/.test(raw) || !raw.includes('=')) guard('--runs 应为例 wrong=<run>,correct=<run> 或 JSON 映射：' + e.message); for (const part of raw.split(',')) { const i = part.indexOf('='); if (i < 1) guard('--runs 项不合法：' + part); const k = part.slice(0, i).trim(); if (!CASES.includes(k) || Object.hasOwn(m, k)) guard('--runs 的 case 未知/重复：' + k); m[k] = part.slice(i + 1); } } for (const [k, v] of Object.entries(m)) { if (!CASES.includes(k) || !path.isAbsolute(v)) guard('--runs 未知 case 或非绝对路径：' + k); m[k] = path.resolve(v); } return m; }
function runGuard(dir) {
  if (!dir || !path.isAbsolute(dir)) guard('E2E_RUN_DIR/--runs 路径必须为绝对路径');
  const prev = ['E2E_RUN_DIR', 'E2E_RUN_ROOT', 'E2E_SHOT_DIR', 'E2E_SEED_MANIFEST', 'E2E_REPORT_PATH'].map(k => process.env[k]);
  try { process.env.E2E_RUN_DIR = path.resolve(dir); delete process.env.E2E_SHOT_DIR; delete process.env.E2E_SEED_MANIFEST; delete process.env.E2E_REPORT_PATH; const r = resolveRunPaths(), real = fs.realpathSync.native(r.runDir), realRoot = fs.realpathSync.native(r.runRoot), repo = fs.realpathSync.native(REPO); delete process.env.E2E_RUN_ROOT;
    if (real !== path.resolve(dir) || path.dirname(real) !== realRoot || r.runRoot !== realRoot || r.shotsDir !== path.join(real, 'shots') || r.manifestPath !== path.join(real, 'manifest', 'e2e_seed_manifest.json')) guard('仅支持专属真实根下直属新 run；不接受链接或复制改名');
    const low = x => x.toLowerCase(), protecteds = [repo, path.join(repo, 'data'), path.join(repo, 'git_text_release')].map(low);
    if (protecteds.some(p => low(real) === p || isInside(p, low(real)) || isInside(low(real), p))) guard('禁止正式 data/仓库/release 或祖先目录为 run/run-root');
    if (low(realRoot).includes('..') || low(realRoot).startsWith(low(repo) + path.sep)) guard('run 根不能位于仓库；正式资料仅在拒绝分支检查，不读取它');
    const rootm = readJson(path.join(r.runRoot, '.e2e-run-root.json')), ownm = readJson(path.join(r.runDir, '.e2e-owned-run.json'));
    if (rootm.tool !== 'profile-graph-e2e' || rootm.schema !== 1 || rootm.kind !== 'run-root' || ownm.tool !== 'profile-graph-e2e' || ownm.schema !== 1 || ownm.kind !== 'owned-run' || ownm.run_root !== r.runRoot || ownm.run_name !== path.basename(real)) guard('marker 所有权/结构不正确，拒绝该 run');
    const provenance = [process.env.E2E_RUN_DIR, process.env.E2E_RUN_ROOT, r.runDir, r.runRoot, rootm.created_at, rootm.purpose, ownm.created_at, ownm.run_root, ownm.run_name].filter(Boolean).join('|');
    if (/git_text_e2e_review_|independent_review|reviewer/i.test(provenance)) guard('拒绝 reviewer/独立复验证据目录；须本次新 seed 的隔离 run');
    const data = path.join(real, 'data'); if (fs.lstatSync(data).isSymbolicLink() || !fs.statSync(data).isDirectory() || fs.realpathSync.native(data) !== data) guard('data 必须为真实普通目录');
    const db = {}; for (const [k, n] of Object.entries({ learning: 'learning_loop.db', profiler: 'user_agent.db', auth: 'auth.db', teaching: 'teaching.db' })) { const f = path.join(data, n); if (!fs.existsSync(f) || fs.lstatSync(f).isSymbolicLink() || !fs.statSync(f).isFile() || fs.realpathSync.native(f) !== f || !isInside(data, f)) guard('缺少且仅允许隔离实时 SQLite ' + n); db[k] = f; }
    return { r, real, root: realRoot, data, db };
  } finally { for (const [i, k] of ['E2E_RUN_DIR', 'E2E_RUN_ROOT', 'E2E_SHOT_DIR', 'E2E_SEED_MANIFEST', 'E2E_REPORT_PATH'].entries()) { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; } }
}
function viewPathList(plan) {
  const {manifest:m,subject,user,kp}=plan, q=a=>new URLSearchParams(a).toString(), sscope='subject_id='+enc(subject);
  const profile=(id)=>'/api/teacher/classes/'+enc(m.class.id)+'/students/'+enc(id)+'/profile?'+q({days:30,assignment_id:m.assignment.id});
  return {feedback:'/api/student/feedback?'+sscope+'&days=30',graph:'/api/student/knowledge-graph?'+sscope,evidence:'/api/student/knowledge-points/'+enc(kp.knowledge_point_id)+'/evidence?'+sscope+'&limit=100',teacherEvidence:'/api/teacher/classes/'+enc(m.class.id)+'/students/'+enc(user.id)+'/knowledge-points/'+enc(kp.knowledge_point_id)+'/evidence?limit=100',teacherProfile:profile(user.id),teacherGraph:'/api/teacher/classes/'+enc(m.class.id)+'/students/'+enc(user.id)+'/graph',otherProfile:profile(m.users.student_a.id),attempts:(qid)=>'/api/quiz/attempts?'+sscope+(qid?'&question_id='+enc(qid):'')+'&limit=100',base:plan.base,learn:plan.base+'/student?'+q({subject,kp:kp.name,node:kp.map_node_id,action:'adaptive_quiz',days:30,graphNode:kp.graph_node_id,kpId:kp.knowledge_point_id}),teacher:plan.base+'/teacher?'+q({section:'analytics',courseId:m.course.id,classId:m.class.id,assignmentId:m.assignment.id,days:30})};
}
async function apiGet(plan,route,{token,method='GET',body}={}) { if(!route.startsWith('/api/'))throw new Error('自身 API 核查仅限 /api/：'+route); const headers={};if(token)headers['X-User-Token']=token;if(body!==undefined)headers['Content-Type']='application/json';const res=await fetch(plan.base+route,{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(plan.timeout)}),txt=await res.text();let j=null;try{j=JSON.parse(txt);}catch{}if(res.status!==200||!j||j.success===false||j.data==null)throw new Error('当前 API '+res.status+' ('+route.split('?')[0]+'): '+txt.slice(0,200));return j.data; }
async function auth(plan,who){const u=plan.manifest.users[who];const d=await apiGet(plan,'/api/auth/login',{method:'POST',body:{username:u.username,password:u.password}});if(!d.token)throw new Error('登录未返回 token');return d.token;}
async function readPatient(plan){const r=viewPathList(plan),t=await auth(plan,'student_b'),tt=await auth(plan,'teacher');const call=async(p,token)=>apiGet(plan,r[p],{token});const f=await call('feedback',t),g=await call('graph',t),e=await call('evidence',t),te=await call('teacherEvidence',tt),tp=await call('teacherProfile',tt),tg=await call('teacherGraph',tt),other=await call('otherProfile',tt),attAll=await apiGet(plan,r.attempts(),{token:t}),kpId=plan.kp.knowledge_point_id;const att=attAll.filter(x=>x&&x.knowledge_point_id===kpId);const tRows=(tp.knowledge_points||[]).filter(x=>x&&x.knowledge_point_id===kpId);if(tRows.length>1)throw new Error('teacher profile 按合并同类项稳定 ID 出现多个项');return {feedback:f,feedbackPoint:oneByKp('feedback',f.knowledge_points,kpId),graph:g.graph,graphNode:graphNodeByKp('graph',g.graph.nodes,plan),chain:(g.recommended_chain||[]).filter(x=>x&&x.knowledge_point_id===kpId),evidence:e,teacherEvidence:te,teacherProfile:tp,otherProfile:other,teacher:tRows[0]||null,teacherGraph:tg.graph,teacherGraphNode:graphNodeByKp('teacherGraph',tg.graph.nodes,plan),attempts:att,attemptsAll:attAll,q1:att.filter(x=>x.question_id===plan.qs.combine_1.id),q2:att.filter(x=>x.question_id===plan.qs.combine_2.id)};}
function oneByKp(name,arr,kpId){const xs=(arr||[]).filter(x=>x&&x.knowledge_point_id===kpId);if(xs.length!==1)throw new Error(name+' 按合并同类项稳定 ID 没有唯一项');return xs[0];}
function graphNodeByKp(name,nodes,plan){const kpId=plan.kp.knowledge_point_id;const hits=(nodes||[]).filter(n=>Array.isArray(n&&n.learning_state&&n.learning_state.knowledge_point_links)&&n.learning_state.knowledge_point_links.some(l=>l&&l.knowledge_point_id===kpId));if(hits.length!==1)throw new Error(name+' 按合并同类项稳定 ID 在 knowledge_point_links 中没有唯一节点（命中 '+hits.length+'）');const node=hits[0],links=(node.learning_state.knowledge_point_links||[]).filter(l=>l&&l.knowledge_point_id===kpId);if(links.length!==1||links[0].knowledge_point!==plan.kp.name)throw new Error(name+' 稳定 ID link 不唯一或名称不一致');if(node.id!==plan.kp.graph_node_id)throw new Error(name+' 节点 ID 与种子 graph_node_id 不一致：'+node.id);return node;}
async function readRawChecks(plan,kind){const one=await readPatient(plan);return {one, view:viewSnapshot(one), kind};}
function sqlRead(plan,key,fn){if(!DatabaseSync||process.env.E2E_SKIP_DB_READ==='1')return null;const d=new DatabaseSync(plan.db[key],{readOnly:true});try{d.exec('PRAGMA query_only=ON');return fn(d);}finally{d.close();}}
const readAttempts=plan=>sqlRead(plan,'learning',d=>d.prepare('SELECT * FROM quiz_attempts WHERE user_id=? AND subject_id=? AND knowledge_point_id=? ORDER BY created_at, rowid').all(plan.user.id,plan.subject,plan.kp.knowledge_point_id));
const readMastery=plan=>sqlRead(plan,'profiler',d=>d.prepare('SELECT * FROM knowledge_mastery WHERE user_id=? AND subject_id=? AND knowledge_point_id=? ORDER BY id').all(plan.user.id,plan.subject,plan.kp.knowledge_point_id));
function snapshotPlanInspect(plan) {
  if (!DatabaseSync || process.env.E2E_SKIP_DB_READ==='1') return {available:false,reason:'E2E_SKIP_DB_READ 或 node:sqlite 缺失',counts:null};
  try {const rows=readAttempts(plan),mastery=readMastery(plan),cols=sqlRead(plan,'learning',d=>d.prepare('PRAGMA table_info(quiz_attempts)').all().map(x=>x.name));
    const oldIds=(plan.manifest.seeded_attempts||[]).map(a=>a.attempt_id),old=sqlRead(plan,'learning',d=>oldIds.map(id=>d.prepare('SELECT * FROM quiz_attempts WHERE id=?').get(id)));
    let identity=[];try{identity=sqlRead(plan,'auth',d=>d.prepare('SELECT id,username,display_name FROM users WHERE username=?').all(plan.user.username))||[];}catch{identity=[];}
    const q2=sqlRead(plan,'learning',d=>d.prepare('SELECT id,subject_id,knowledge_point_id,correct_option_id,full_score FROM quiz_questions WHERE id IN (?,?)').all(plan.qs.combine_1.id,plan.qs.combine_2.id));
    const colsOk=['attempt_kind','is_correct','grade_status','result_status','knowledge_point_id','attempt_no','score','full_score','used_hint','revealed_answer'].every(c=>cols.includes(c));
    const teaching=sqlRead(plan,'teaching',d=>{const names=d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name);return {names,values:Object.fromEntries(['assignments','live_pretest_records','review_plans'].filter(n=>names.includes(n)).map(n=>[n,d.prepare('SELECT * FROM '+n+' ORDER BY id').all()]))};});
    return {available:true,rows,mastery,identity,quiz2:q2,seeded:old,teaching,hashes:sqlHashes(plan),counts:{clear:rows.length===0&&mastery.every(x=>!x.evidence_count&&x.mastery_level==null),identity:identity.length===1&&identity[0].id===plan.user.id,columns:colsOk,quiz2:q2.length===2,seededMatched:old.every(x=>!!x&&!!x.id)&&old.length===oldIds.length}};
  }catch(e){return {available:false,reason:String(e.message),counts:null};}
}
async function oneRun(runInput,caseName,reps,outputOpt,strictOut,scenario){
  if(!DatabaseSync)guard('需要 Node>=22.16/23.4 内建 node:sqlite 做只读核对（可不安装包；不能以缺失依赖冒充已运行）');
  const v=runGuard(runInput),m=readJson(v.r.manifestPath),u=m.users?.student_b,t=m.users?.teacher,kp=m.knowledge_points&&m.knowledge_points[KP];
  if(m.schema!=='profile-graph-e2e-seed/v1'||u?.username!=='e2e_student_b'||u?.display_name!==B_NAME||typeof u.password!=='string'||!u.password||t?.username!=='e2e_teacher'||typeof t.password!=='string'||!t.password)guard('需当前种子工具带真实随机口令的周小乙及授权教师');
  if(m.run_id!==path.basename(v.real)||m.run_root!==v.root||path.resolve(m.run_dir||'')!==v.real||(m.data_dir&&path.resolve(m.data_dir)!==v.data)||!m.course?.id||!m.course?.subject_id||!m.class?.id||!m.assignment?.id||!kp?.knowledge_point_id||kp.graph_node_id!=='gn_combine'||kp.map_node_id!=='map_combine')guard('manifest 与指定 run/课程/班级/合并同类项三组 ID 匹配失败，请换新 run 并检查 --runs');
  if(process.env.E2E_EXPECTED_SEED!==undefined&&![m.run_id,m.seed].includes(process.env.E2E_EXPECTED_SEED))guard('E2E_EXPECTED_SEED 与实际 run/seed 不匹配；拒绝错跑');
  const qs={};for(const n of [1,2]){const q=m.questions?.['combine_'+n];if(!q?.id||q.kp_id!==kp.knowledge_point_id||q.full_score!==2||!Array.isArray(q.options)||q.options.length!==4||new Set(q.options.map(x=>x.id)).size!==4||!q.options.every(x=>x.id&&typeof x.text==='string')||!q.options.some(x=>x.id===q.correct_option_id)||!q.stem)guard('combine_'+n+' 与当前种子 manifest 不符');qs['combine_'+n]={...q,correct:q.options.findIndex(x=>x.id===q.correct_option_id),wrong:q.options.findIndex(x=>x.id!==q.correct_option_id)};}
  const base=process.env.E2E_BASE_URL||'http://127.0.0.1:8013',origin=new URL(base).origin;if(!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(base)||+new URL(base).port>65535||+new URL(base).port<1)guard('E2E_BASE_URL 必须为无尾斜杠/查询/凭据的 HTTP loopback：'+base);
  const timeout=Number(process.env.E2E_BROWSER_TIMEOUT_MS||12000);if(!Number.isInteger(timeout)||timeout<4500||timeout>60000)guard('E2E_BROWSER_TIMEOUT_MS 范围为 4500..60000');
  const out=path.resolve(v.real,strictOut? (outputOpt??'review-consistency/'+caseName) : (outputOpt??process.env.E2E_OUT_DIR??('review-consistency/'+caseName)));if(!isInside(v.real,out))guard('E2E_OUT_DIR/--output 必须属于该 case 的本次 run：'+out);
  let cur=v.real;for(const s of path.relative(v.real,out).split(path.sep)){cur=path.join(cur,s);const st=fs.lstatSync(cur,{throwIfNoEntry:false});if(st&&(st.isSymbolicLink()||!st.isDirectory()))guard('输出包含链接/非目录：'+cur);}
  if(fs.existsSync(out)&&fs.readdirSync(out).length)guard('输出目录非空，不覆盖已有证据：'+out);
  const plan={r:v.r,runDir:v.real,root:v.root,data:v.data,db:v.db,origin,base:base.replace(/\/$/,''),timeout,manifest:m,seed:m.seed||null,kp,qs,user:u,subject:m.course.subject_id,out,caseName,repeats:reps,steps:stepsFor(caseName,reps),ownedRun:scenario==='all'||scenario==='both',reservation:path.join(v.data,'e2e-mastery-review-browser-lock')};
  return await executeRun(plan);
}
async function executeRun(plan){
  if(fs.existsSync(plan.out)){if(fs.lstatSync(plan.out).isSymbolicLink()||!fs.statSync(plan.out).isDirectory()||fs.readdirSync(plan.out).length)guard('不覆盖非空输出目录：'+plan.out);}
  const tokenText=JSON.stringify({pid:process.pid,case:plan.caseName,run:plan.runDir,out:plan.out,at:stamp()});let fd;
  try{fd=fs.openSync(plan.reservation,'wx');}catch(e){if(e.code==='EEXIST')guard('该 run 已被用户/本验收消费或运行中（独占锁）；必须换全新种子 run');throw e;}
  try{fs.writeFileSync(fd,tokenText);}finally{fs.closeSync(fd);}
  fs.mkdirSync(plan.out,{recursive:true});
  const report={schema:'mastery-review-consistency/v1',case:plan.caseName,scenario_steps:plan.steps,generated_at:stamp(),complete:false,exit_code:null,base_url:plan.origin,run_dir:plan.runDir,seed:plan.seed,expected_files:ONLY_TEST.slice(),checks:[],screenshots:[],real_posts:[],history_links:[],passed:0,failed:0,totals:{PASS:0,FAIL:0},test_limitations:['Same-day isolated seed and normal review requests; no multi-day recurrence or other-model/time-warp simulation.','Teacher long-term check is the real authorized profile, row and teacher evidence API; not a separate teacher-written long-term comment UI.']};
  const logs=[],obs={answers:[],otherWrites:[],forbidden:[],external:[],consoleErrors:[],consoleWarnings:[],pageErrors:[]};
  function ok(id,cond,detail){const passed=!!cond,row={id:plan.caseName+'.'+id,status:passed?'PASS':'FAIL',detail:detail===undefined?null:canon(detail)};report.checks.push(row);report[passed?'passed':'failed']++;report.totals={PASS:report.passed,FAIL:report.failed};const s=(passed?'[PASS] ':'[FAIL] ')+row.id+(detail===undefined?'':' '+JSON.stringify(canon(detail)).slice(0,2700));logs.push(s);console.log(s.slice(0,1400));return passed;}
  function flush(){report.generated_at=stamp();report.exit_code=report.complete&&report.totals.FAIL===0?0:1;writeJson(path.join(plan.out,'e2e-report.json'),report);writeAtomic(path.join(plan.out,'browser.log'),logs.join('\n')+'\n');}
  let browser=null,unlock=false,core=null;
  try{
    report.initial_env={node:process.version,platform:process.platform,channel:process.env.E2E_BROWSER_CHANNEL||'msedge',http_timeout_ms:plan.timeout,playwright:require(path.join(REPO,'frontend/node_modules/playwright/package.json')).version};
    const srcBefore=hashTree(path.join(REPO,'frontend/src'),new Set(['node_modules'])),distBefore=hashTree(path.join(REPO,'frontend/dist'));
    report.source_hashes_before={src:srcBefore,dist:distBefore};browser=await chromium.launch({channel:process.env.E2E_BROWSER_CHANNEL||'msedge',headless:process.env.E2E_HEADED!=='1'});
    const routes=viewPathList(plan),token=await auth(plan,'student_b'),teacherToken=await auth(plan,'teacher');
    core=await browserCore(plan,{browser,token,teacherToken,routes,report,ok,logs,srcBefore,distBefore},obs);
    report.complete=report.totals.FAIL===0&&report.screenshots.sort().join('|')===ONLY_TEST.filter(x=>x.endsWith('.png')).sort().join('|');
    const missing=ONLY_TEST.filter(f=>!fs.existsSync(path.join(plan.out,f)));if(missing.length&&!missing.includes('e2e-report.json')&&!missing.includes('browser.log')&&!missing.includes('mastery-after.json'))report.complete=false;
  }catch(error){ok('execution.complete-without-harness-error',false,{message:String(error?.message||error).slice(0,1100),stack:String(error?.stack||error).slice(0,2400)});report.complete=false;report.error={message:String(error?.message||error).slice(0,1400),stack:String(error?.stack||error).slice(0,3600)};if(error?.guard){try{if(fs.readFileSync(plan.reservation,'utf8')===tokenText)fs.unlinkSync(plan.reservation);}catch{}throw error;}}
  finally{browser&&await browser.close().catch(()=>{});try{if(fs.existsSync(plan.reservation)&&fs.readFileSync(plan.reservation,'utf8')===tokenText)fs.unlinkSync(plan.reservation);}catch(e){console.error('未取回独占锁：'+e.message);}}
  if(core){report.final=core.final;report.teacher_profile=core.teacher;report.final_sql_rows=core.firstSql.available?(await readAttempts(plan)?.length??null):null;report.initial_db=core.firstSql;report.source_hashes_after={src:hashTree(path.join(REPO,'frontend/src'),new Set(['node_modules'])),dist:hashTree(path.join(REPO,'frontend/dist'))};report.browser_api_trace={nonanswer:obs.otherWrites,forbidden:obs.forbidden,external:obs.external};report.console={errors:obs.consoleErrors,warnings:obs.consoleWarnings,pageerrors:obs.pageErrors};}
  report.complete=report.complete===true&&report.totals.FAIL===0;report.totals={PASS:report.passed,FAIL:report.failed};writeJson(path.join(plan.out,'e2e-report.json'),report);writeAtomic(path.join(plan.out,'browser.log'),logs.join('\n')+'\n');return report.complete?0:1;
}
async function browserCore(plan, setup, obs) {
  const { token, teacherToken, routes, report, ok, logs } = setup;
  const { kp, qs, user, subject, timeout, origin, base, caseName } = plan;
  const page = await setup.browser.newPage({ viewport: { width: 1480, height: 1040 }, locale: 'zh-CN' });
  page.setDefaultTimeout(timeout);
  await page.context().addInitScript((tk) => localStorage.setItem('edu_user_token', tk), token);
  await page.context().route('**/*', (rt) => { const req = rt.request(), u = new URL(req.url()); if (['http:', 'https:'].includes(u.protocol) && u.origin !== plan.origin) { obs.external.push({ method: req.method(), origin: u.origin, path: u.pathname, resourceType: req.resourceType() }); return rt.abort('blockedbyclient').catch(() => {}); } return rt.continue().catch(() => {}); });
  page.on('request', req => { const u = new URL(req.url()); if (!['http:', 'https:'].includes(u.protocol) || u.origin !== plan.origin || !u.pathname.startsWith('/api/')) return; const method = req.method(); if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) { let body = null; try { body = req.postDataJSON(); } catch { /* no json */ } const rec = { path: u.pathname, method, body, at: stamp() }; if (u.pathname === '/api/tutor/practice/answer') obs.answers.push(rec); else obs.otherWrites.push(rec); } if (/reveal|tutor\/stream|variant|generate_quiz|knowledge-map\/generate/i.test(u.pathname + u.search)) obs.forbidden.push({ method, path: u.pathname, search: u.search }); });
  page.on('pageerror', err => obs.pageErrors.push(String(err?.stack || err).slice(0, 1400)));
  page.on('console', msg => { if (msg.type() === 'error') obs.consoleErrors.push(msg.text().slice(0, 900)); else if (msg.type() === 'warning') obs.consoleWarnings.push(msg.text().slice(0, 900)); });
  report.browser = { version: setup.browser.version(), channel: process.env.E2E_BROWSER_CHANNEL || 'msedge', headless: process.env.E2E_HEADED !== '1', node: process.version };
  const firstSQL = snapshotPlanInspect(plan), one = await readPatient(plan), initial = viewSnapshot(one); report.initial = initial;
  ok('fresh-API-is-empty-unassessed', initial.history.length === 0 && initial.summary.mastery_level === null && initial.summary.evidence_count === 0 && initial.summary.display_status === 'unassessed', initial.summary);
  verifyViews(ok, 'fresh', initial, plan);
  ok('authorized-teacher-B-profile-and-other-student-A-remain-separated', one.teacherProfile.student.user_id === user.id && one.teacherProfile.student.display_name === B_NAME && one.otherProfile.student.user_id === plan.manifest.users.student_a.id && one.otherProfile.student.display_name !== B_NAME && one.otherProfile.knowledge_points.some(x => x.knowledge_point === '整式化简' && (x.learning_state?.evidence_count ?? x.evidence_count) >= 1), { teacherProfileStudent: one.teacherProfile.student, otherProfileStudent: one.otherProfile.student });
  ok('SQL-seed-fresh-and-identifiable', firstSQL.available && firstSQL.counts.clear && firstSQL.counts.identity && firstSQL.counts.columns && firstSQL.counts.quiz2 && firstSQL.counts.seededMatched, { available: firstSQL.available, counts: firstSQL.counts, reason: firstSQL.reason });
  if (firstSQL.available) ok('SQL-seed-question-bank-matches-manifest', firstSQL.quiz2.length === 2 && [qs.combine_1, qs.combine_2].every(q => firstSQL.quiz2.some(x => x.id === q.id && x.knowledge_point_id === kp.knowledge_point_id && x.subject_id === subject && x.correct_option_id === q.correct_option_id && x.full_score === 2)), firstSQL.quiz2);
  const waitPractice = async state => { await page.getByTestId('targeted-practice').first().waitFor({ state: 'visible', timeout }); await page.waitForFunction(({ state, k }) => { const e = document.querySelector('[data-testid="targeted-practice"]'); if (!e) return false; const st = getComputedStyle(e), b = e.getBoundingClientRect(); return e.getAttribute('data-state') === state && e.getAttribute('data-kp-id') === k && st.display !== 'none' && st.visibility !== 'hidden' && b.width > 0 && b.height > 0; }, { state, k: kp.knowledge_point_id }, { timeout }); };
  const saveShot = async (p, role, name) => { const bytes = await p.screenshot({ path: path.join(plan.out, name), fullPage: true }); ok(name + '.real-png', shotPng(bytes), { bytes: bytes.length }); if (shotPng(bytes) && !report.screenshots.includes(name)) report.screenshots.push(name); };
  const refreshUI = async (name) => {
    const raw = await readPatient(plan), s = viewSnapshot(raw), count = s.summary.evidence_count, status = s.summary.display_status_label, reason = s.summary.status_reason, pct = s.summary.mastery_level === null ? null : Math.round(s.summary.mastery_level * 100) + '%';
    await page.getByTestId('profile-evidence-panel').first().waitFor({ state: 'visible', timeout });
    await page.waitForFunction(({ k, n, status, reason, pct }) => { const root = document.querySelector('[data-testid="profile-evidence-panel"]'); if (!root) return false; const tx = q => root.querySelector(q)?.textContent?.trim() || ''; return root.querySelector('[data-testid="learning-evidence-panel"]')?.getAttribute('data-kp-id') === k && tx('[data-testid="evidence-kp-name"]') === '合并同类项' && tx('[data-testid="evidence-count"]') === String(n) && tx('[data-testid="evidence-state-label"]') === status && tx('[data-testid="evidence-status-reason"]') === reason && (!pct || tx('[data-testid="evidence-mastery"]').includes(pct)); }, { k: kp.knowledge_point_id, n: count, status, reason, pct }, { timeout }).catch(e => logs.push('[paint-wait] ' + name + ' ' + String(e.message).slice(0, 170)));
    const histToggle = page.locator('[data-testid="evidence-history-toggle"]');
    if (await histToggle.count() > 0) { await histToggle.first().click(); await page.waitForFunction((n) => document.querySelectorAll('[data-testid="evidence-attempt"]').length === n, s.history.length, { timeout }).catch(e => logs.push('[history-expand] ' + name + ' ' + String(e.message).slice(0, 160))); }
    const text = await page.locator('[data-testid="profile-evidence-panel"]').innerText().catch(() => ''), dom = await readEvidenceDom(page);
    ok(name + '.page-status-evidence-same-as-API', text.includes(status) && await page.getByTestId('evidence-count').first().innerText().then(x => Number(x.trim())).catch(() => null) === count && (pct === null || text.includes(pct)) && await page.locator('[data-testid="learning-evidence-panel"]').getAttribute('data-kp-id') === kp.knowledge_point_id, { expected: s.summary, rendered: { status, count, pct } });
    const lastHistory = s.history[0], rejectPositive = s.summary.display_status === 'weak' || !!(lastHistory && !lastHistory.is_correct);
    ok(name + '.page-not-contradictory-no-positive-copy', (!rejectPositive || !text.includes('近期表现良好')) && s.summary.long_term_confirmed === false, { reason, status });
    verifyViews(ok, name, s, plan);
    const visibleIds = dom.map(x => x.id), allIds = s.history.map(x => x.id);
    ok(name + '.all-history-cards-retained-in-UI', dom.length === s.history.length && visibleIds.every(id => allIds.includes(id)) && new Set(visibleIds).size === visibleIds.length, { dom: visibleIds, API: allIds });
    for (const r of s.history) { const d = dom.find(x => x.id === r.id); ok(name + '.history-card-' + r.id, !!d && d.tags.includes(ROLE_TEXT[r.attempt_kind]) && d.tags.includes(RESULT_TEXT[r.result_status]) && d.verdict.replace(/\s+/g, '') === (r.is_correct ? '答对' : '答错') && d.no === r.attempt_no && d.text.includes(`得分 ${r.score} / ${r.full_score}`) && r.knowledge_point_id === kp.knowledge_point_id, d && { expected: shortAttempt(r), sourceStatus: r.result_status, actual: { id: d.id, verdict: d.verdict, tags: d.tags, number: d.no, firstLines: d.text.split('\n').slice(0, 6) } }); }
    if (name === '02-review-wrong.png' || name === '05-review-correct.png') { await page.locator('[data-testid="profile-evidence-panel"]').first().evaluate(e => e.scrollIntoView({ block: 'start' })); await sleep(200); await saveShot(page, 'student', name); }
    if (name === '02-review-wrong.png') { await page.locator('[data-testid="evidence-attempts"]').first().scrollIntoViewIfNeeded().catch(() => {}); await sleep(200); await saveShot(page, 'student', '04-evidence-history.png'); }
    return { raw, s, text, dom };
  };
  const back = async name => { await page.getByTestId('tutor-return-profile-after').first().click(); await page.waitForURL(u => u.pathname === '/me' && u.searchParams.get('kp') === kp.knowledge_point_id && u.searchParams.get('node') === kp.graph_node_id, { timeout }); return refreshUI(name); };
  let gotReviewCorrectShot = false; let historyCount = 0; let prev = initial; let prior = initial, previous = firstSQL.available ? firstSQL.rows : null, addedIds = [], seededMarks = [];
  report.steps_history = []; report.real_posts = []; report.real_post_steps = []; report.checked_transitions = [];
  for (let i = 0; i < plan.steps.length; i++) {
    const [kind, n, right] = plan.steps[i], q = qs['combine_' + n], label = 'step-' + (i + 1);
    if (i === 2) {
      await page.goto(routes.base + '/me?subject=' + enc(subject) + '&days=30&tab=graph&node=' + enc(kp.graph_node_id) + '&kp=' + enc(kp.knowledge_point_id), { waitUntil: 'domcontentloaded' });
      await page.getByTestId('profile-evidence-panel').waitFor({ state: 'visible' });
      const snapBase = await refreshUI('01-before-review.png'); prior = snapBase.s; prev = snapBase.s;
      if (caseName === 'all-answered') {
        ok('01-baseline-is-two-independent-both-wrong', prior.history.length === 2 && prior.history.every(r => r.attempt_kind === 'independent' && r.grade_status === 'graded' && r.is_correct === false), originalAttempts(prior.history));
        ok('01-baseline-25-wrong2-priority-to-consolidate-and-real-zero', prior.summary.mastery_level === 0.25 && prior.summary.wrong_count === 2 && prior.summary.evidence_count === 2 && prior.summary.display_status === 'weak' && prior.summary.display_status_label === '优先巩固' && prior.advices.feedback?.type === 'adaptive_quiz', prior.summary);
      } else {
        ok('01-baseline-is-two-independent-one-correct-one-wrong', prior.history.length === 2 && prior.history.every(r => r.attempt_kind === 'independent' && r.grade_status === 'graded') && prior.history.some(r => r.is_correct) && prior.history.some(r => !r.is_correct), originalAttempts(prior.history));
        ok('01-baseline-50-priority-to-consolidate-and-real-zero', prior.summary.mastery_level === 0.5 && prior.summary.wrong_count === 1 && prior.summary.evidence_count === 2 && prior.summary.display_status === 'weak' && prior.summary.display_status_label === '优先巩固' && prior.advices.feedback?.type === 'adaptive_quiz', prior.summary);
      }
      await page.locator('[data-testid="profile-evidence-panel"]').first().evaluate(e => e.scrollIntoView({ block: 'start' })); await sleep(250); await saveShot(page, 'student', '01-before-review.png');
      writeJson(path.join(plan.out, 'mastery-before.json'), { generated_at: stamp(), scope: 'real student interface returned to /me before clicking review', before_review: prior, rendered_status: snapBase.text, raw_API_read_models: publicReadModels(snapBase.raw), SQLite_inventory_before: firstSQL, SQLite_sha256_at_before_review: sqlHashes(plan), exact_real_browser_posts: report.real_posts });
      report.before_review = { summary: prior.summary, status: prior.status_views, advice: prior.advices, shown: snapBase.text };
      seededMarks = originalKindPreserved(prior.history); report.seed_original_two = originalAttempts(prior.history);
      await page.goto(routes.learn, { waitUntil: 'domcontentloaded' }); await waitPractice('exhausted');
      ok('02-same-KP-reentry-is-exhausted', new URL(page.url()).searchParams.get('graphNode') === kp.graph_node_id && await page.getByTestId('targeted-practice').getAttribute('data-kp-id') === kp.knowledge_point_id, { state: 'exhausted' });
    } else if (i > 0) { await page.goto(routes.learn, { waitUntil: 'domcontentloaded' }); await waitPractice(kind === 'review' ? 'exhausted' : 'ready'); }
    if (i === 0) { await page.goto(routes.learn, { waitUntil: 'domcontentloaded' }); await waitPractice('ready'); }
    if (kind === 'review') { await page.getByTestId('targeted-review-start').first().click(); await waitPractice('review'); ok(label + '.review-mode-explicitly-started', await page.getByTestId('targeted-review-note').innerText().then(x => x.includes('重练模式')).catch(() => false), { state: 'review' }); }
    const card = page.locator('[data-testid="practice-item"][data-question-id="' + q.id + '"]').first(); await card.waitFor({ state: 'visible', timeout });
    ok(label + '.question-id-and-stem-match-seed', (await card.innerText()).includes(q.stem), { id: q.id, label: q.stem });
    const chosen = q.options[right ? q.correct : q.wrong];
    await card.locator('label').filter({ hasText: chosen.text }).first().click();
    ok(label + '.answer-selected-by-real-click', await card.locator('label input:checked').count() === 1, { chose: chosen.text });
    const seenPosts = obs.answers.length, writesBefore = obs.otherWrites.length, readsBefore = await readAttempts(plan);
    await card.getByTestId('practice-submit').click(); await card.getByTestId('practice-result').waitFor({ state: 'visible', timeout });
    const verdict = await card.getByTestId('practice-result').getAttribute('data-verdict'), notice = await page.getByTestId('tutor-return-record-status').innerText();
    await sleep(180);
    const newPosts = obs.answers.slice(seenPosts), afterWrites = await readAttempts(plan), queried = await apiGet(plan, routes.attempts(q.id), { token });
    const nBefore = readsBefore ? readsBefore.filter(r => r.question_id === q.id).length : queried.length - 1, answerNo = nBefore + 1;
    const exactRow = queried.find(r => norm(r).attempt_no === answerNo), rec = norm(exactRow || {}); const sqlNew = afterWrites && readsBefore ? afterWrites.filter(r => !readsBefore.some(b => b.id === r.id)) : [];
    ok(label + '.one-browser-POST-only', newPosts.length === 1 && newPosts[0].method === 'POST' && newPosts[0].path === '/api/tutor/practice/answer' && newPosts[0].body.question_id === q.id && newPosts[0].body.subject_id === subject && newPosts[0].body.answer === chosen.id, { request: newPosts.map(x => ({ path: x.path, qid: x.body?.question_id, subject: x.body?.subject_id, answer: x.body?.answer })) });
    ok(label + '.exact-reply-grading', verdict === (right ? 'correct' : 'wrong') && (await card.getByTestId('practice-result').innerText()).includes(right ? '答对' : '答错') && notice.includes('已判分') && notice.includes('已记录'), { verdict, notice });
    ok(label + '.one-return-row-with-graded-fields', queried.length === nBefore + 1 && rec.id === exactRow?.id && rec.qid === q.id && rec.attempt_no === answerNo && rec.attempt_kind === kind && rec.is_correct === right && rec.grade_status === 'graded' && rec.result_status === (right ? 'valid_score' : 'valid_zero') && rec.knowledge_point_id === kp.knowledge_point_id && rec.score === (right ? 2 : 0) && rec.full_score === 2, { expected: { attempt_no: answerNo, attempt_kind: kind, is_correct: right, grade_status: 'graded', result_status: right ? 'valid_score' : 'valid_zero', knowledge_point_id: kp.knowledge_point_id, question_id: q.id }, returned: rec });
    if (afterWrites && readsBefore) {
      ok(label + '.SQL-adds-exactly-one-new', afterWrites.length === readsBefore.length + 1 && sqlNew.length === 1 && readsBefore.every(r => afterWrites.some(t => same(t, r))), { rowsBefore: readsBefore.length, rowsAfter: afterWrites.length, newIds: sqlNew.map(x => x.id) });
      const a = sqlNew[0]; ok(label + '.SQL-correct-attempt-type-and-status', !!a && a.id === rec.id && a.user_id === user.id && a.subject_id === subject && a.question_id === q.id && a.knowledge_point_id === kp.knowledge_point_id && a.attempt_kind === kind && carefulBoolean(a.is_correct) === right && a.grade_status === 'graded' && a.result_status === rec.result_status && a.attempt_no === answerNo && a.score === rec.score && a.full_score === 2 && !a.used_hint && !a.revealed_answer, a && { actual: { id: a.id, q: a.question_id, no: a.attempt_no, attempt_kind: a.attempt_kind, is_correct: a.is_correct, grade_status: a.grade_status, result_status: a.result_status, kp: a.knowledge_point_id, score: a.score, full: a.full_score } });
    }
    ok(label + '.no-other-POST-or-external-during-submit', obs.otherWrites.length === writesBefore && obs.external.length === 0 && obs.forbidden.length === 0, { others: obs.otherWrites, forbidden: obs.forbidden, external: obs.external });
    report.real_post_steps.push({ step: i + 1, request: newPosts[0]?.body || null, answer_fields: rec });
    report.real_posts = report.real_post_steps;
    const shotName = i === 2 ? '02-review-wrong.png' : (kind === 'review' && right && !gotReviewCorrectShot ? '05-review-correct.png' : null);
    if (shotName === '05-review-correct.png') gotReviewCorrectShot = true;
    const view = await back(shotName || label); const now = view.s; historyCount++;
    ok(label + '.back-link-has-new-card-in-same-kp', now.history.length === historyCount && now.history.some(r => r.id === rec.id && r.attempt_kind === kind) && now.history.every(r => r.id !== undefined) && (await page.getByTestId('evidence-attempts').count()) === 1, { total: now.history.length, newId: rec.id, screenshot: i === 2 ? '02-review-wrong.png' : null });
    if (i === 0) { if (right) ok(label + '.first-right-independent-formula', now.summary.mastery_level === 0.6667 && now.summary.wrong_count === 0 && now.summary.evidence_count === 1 && now.summary.display_status === 'developing', now.summary); else ok(label + '.first-wrong-independent-formula', now.summary.mastery_level === 0.3333 && now.summary.wrong_count === 1 && now.summary.evidence_count === 1 && now.summary.display_status === 'weak', now.summary); }
    if (i === 1) { if (caseName === 'all-answered') ok(label + '.baseline-25-wrong2-with-strong-error-evidence', now.summary.mastery_level === 0.25 && now.summary.wrong_count === 2 && now.summary.evidence_count === 2 && now.summary.display_status === 'weak' && now.summary.display_status_label === '优先巩固' && !String(now.summary.status_reason).includes('近期表现良好'), now.summary); else ok(label + '.baseline-50-weak-with-strong-error-evidence', now.summary.mastery_level === 0.5 && now.summary.wrong_count === 1 && now.summary.evidence_count === 2 && now.summary.display_status === 'weak' && now.summary.display_status_label === '优先巩固' && !String(now.summary.status_reason).includes('近期表现良好'), now.summary); }
    if (kind === 'review' && !right) { lowerCheck(ok, label, prev, now); if (caseName === 'wrong') { checkNumericFinal(ok, now, { mastery_level: 0.4444, wrong_count: 1, evidence_count: 2 }, label); ok(label + '.diagnosis-and-advice-match-weak', now.summary.status_reason === '掌握估计 44%，独立答错 1 次，建议优先巩固基础。' && now.advices.feedback?.type === 'adaptive_quiz' && now.advices.feedback?.label === '巩固练习：合并同类项' && !String(now.advices.feedback?.reason).includes('近期表现良好'), { reason: now.summary.status_reason, advice: now.advices.feedback }); } }
    if (i === 2 && ['all-reviews', 'wrong-correct'].includes(caseName)) ok(label + '.first-review-preserves-two-anchors', now.summary.mastery_level === 0.4444 && now.summary.wrong_count === 1 && now.summary.evidence_count === 2 && now.summary.display_status === 'weak', now.summary);
    if (i === 2 && caseName === 'all-answered') ok(label + '.all-wrong-first-review-is-bounded', now.summary.mastery_level === 0.2222 && now.summary.wrong_count === 2 && now.summary.evidence_count === 2 && now.summary.display_status === 'weak', now.summary);
    if (kind === 'review' && right && (caseName === 'correct' || i === plan.steps.length - 1)) ok(label + '.right-practice-no-long-term-self-claim', now.summary.mastery_level <= 0.75 && now.summary.long_term_confirmed === false && now.summary.display_status !== 'mastered' && now.summary.display_status_label !== '已巩固', now.summary);
    if (i === 2) {
      report.history_at_first_review = { all_visible_rows: now.history, expected_cards: historyCount, screenshot_note: '04-evidence-history.png is captured once at final state after all steps' };

    }
    report.checked_transitions.push({ step: i + 1, before: prev, after: now, metadata: { q: q.id, kind, correct: right, returned_id: rec.id } });
    prev = now;
  }
  const rawNow = await readPatient(plan), final = viewSnapshot(rawNow), finalSql = await readAttempts(plan);
  report.last_state = final;
  report.all_step_attempt_ids = report.checked_transitions.map(x => x.metadata.returned_id);
  ok('end-POST-count-equals-plan-and-history', obs.answers.length === plan.steps.length && final.history.length === plan.steps.length && historyCount === plan.steps.length, { posts: obs.answers.length, history: final.history.length, intended: plan.steps.length });
  ok('no-extra-answer-POSTs-or-reveal-or-model-during-run', obs.otherWrites.every(w => w.method === 'PUT' && w.path === '/api/tutor/session') && obs.forbidden.length === 0 && obs.external.length === 0, { forbidden: obs.forbidden, otherWrites: obs.otherWrites, external: obs.external });
  ok('original-independent-two-are-still-independent', originalKindPreserved(final.history) && originalAttempts(final.history).length === 2, originalAttempts(final.history));
  if (finalSql && firstSQL.available) {
    ok('SQL-entire-run-one-row-per-request', finalSql.filter(x => x.user_id === user.id && x.subject_id === subject).length === plan.steps.length && finalSql.length === firstSQL.rows.length + plan.steps.length && firstSQL.rows.every(x => finalSql.some(y => same(x, y))), { before: firstSQL.rows.length, after: finalSql.length, inserted: plan.steps.length });
    const curTeach = sqlReader(plan, 'teaching', d => { const names = d.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x => x.name); return { tableNames: names, values: Object.fromEntries(['assignments', 'live_pretest_records', 'review_plans'].filter(n => names.includes(n)).map(n => [n, d.prepare('SELECT * FROM ' + n + ' ORDER BY id').all()])) }; });
    ok('formal-assignments-and-pretests-not-mutated', same(curTeach.tableNames, firstSQL.teaching.names) && same(curTeach.values, firstSQL.teaching.values), { assignments: firstSQL.teaching.values.assignments?.length, pretestRecords: firstSQL.teaching.values.live_pretest_records?.length });
  }
  await page.goto(routes.base + '/me?subject=' + enc(subject) + '&days=30&tab=graph&node=' + enc(kp.graph_node_id) + '&kp=' + enc(kp.knowledge_point_id), { waitUntil: 'domcontentloaded' });
  await page.getByTestId('profile-evidence-panel').waitFor({ state: 'visible', timeout }); const endProfile = await refreshUI('03-after-review.png');
  await page.locator('[data-testid="profile-evidence-panel"]').first().evaluate(e => e.scrollIntoView({ block: 'start' })); await sleep(260); await saveShot(page, 'student', '03-after-review.png');
  await page.locator('[data-testid="evidence-attempts"]').first().scrollIntoViewIfNeeded().catch(() => {}); await sleep(220); await saveShot(page, 'student', '04-evidence-history.png');
  const otherWritesBeforeTeacher = obs.otherWrites.length;
  const teacher = await setup.browser.newPage({ viewport: { width: 1580, height: 1080 }, locale: 'zh-CN' }); teacher.setDefaultTimeout(Math.max(timeout, 18000));
  await teacher.context().addInitScript((tk) => localStorage.setItem('edu_user_token', tk), teacherToken);
  await teacher.context().route('**/*', (rt) => { const req = rt.request(), u = new URL(req.url()); if (['http:', 'https:'].includes(u.protocol) && u.origin !== origin) { obs.external.push({ method: req.method(), origin: u.origin, path: u.pathname }); return rt.abort('blockedbyclient').catch(() => {}); } return rt.continue().catch(() => {}); });
  teacher.on('request', req => { const u = new URL(req.url()); if (u.origin === plan.origin && u.pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method())) obs.otherWrites.push({ role: 'teacher', method: req.method(), path: u.pathname }); });
  teacher.on('console', msg => { if (msg.type() === 'error') obs.consoleErrors.push('[teacher] ' + msg.text().slice(0, 700)); });
  teacher.on('pageerror', err => obs.pageErrors.push('[teacher] ' + String(err).slice(0, 700)));
  await teacher.goto(routes.teacher, { waitUntil: 'domcontentloaded' });
  await teacher.getByTestId('class-ranking').waitFor({ state: 'visible', timeout: Math.max(timeout, 22000) });
  const row = teacher.getByTestId('class-ranking').locator('tbody tr').filter({ hasText: B_NAME }).first(); await row.waitFor({ state: 'visible' });
  await row.getByRole('button', { name: '个人档案', exact: true }).click();
  await teacher.locator('[data-testid="student-profile-drawer"]').waitFor({ state: 'visible', timeout });
  const header = await teacher.getByTestId('profile-student-name').first().innerText();
  const signId = plan.manifest.knowledge_points['符号规则'].knowledge_point_id;
  const signRow = teacher.locator('[data-testid="student-profile-drawer"] tr').filter({ has: teacher.locator('[data-testid="profile-kp-name-' + signId + '"]') }).first();
  await signRow.waitFor({ state: 'visible', timeout });
  const signRowText = await signRow.innerText();
  const tRaw = await readPatient(plan), tv = viewSnapshot(tRaw);
  ok('06-teacher-auth-drawer-exact-student-name', header.includes('周小乙') && tRaw.teacherProfile.student.user_id === user.id && tRaw.teacherProfile.student.display_name === B_NAME, { header, student: tRaw.teacherProfile.student });
  const kpKey = (arr) => [...(arr || [])].sort((a, b) => String(a.knowledge_point_id).localeCompare(String(b.knowledge_point_id)));
  const formalKeys = ['knowledge_point_id', 'knowledge_point', 'earned_score', 'full_score', 'score_rate', 'valid_count', 'zero_count', 'pending_count', 'status', 'first_attempt_id'];
  const formalRows = (arr) => kpKey(arr).map(x => Object.fromEntries(formalKeys.map(k => [k, x[k]])));
  ok('06-teacher-formal-profile-not-mutated-by-practice', same(formalRows(tRaw.teacherProfile.knowledge_points), formalRows(one.teacherProfile.knowledge_points)) && tRaw.teacherProfile.knowledge_points.every(x => x.knowledge_point_id !== kp.knowledge_point_id), { baseline: one.teacherProfile.knowledge_points.length, current: tRaw.teacherProfile.knowledge_points.length, combineRows: tRaw.teacherProfile.knowledge_points.filter(x => x.knowledge_point_id === kp.knowledge_point_id).length });
  const signApi = tRaw.teacherProfile.knowledge_points.find(x => x.knowledge_point_id === signId);
  ok('06-teacher-formal-row-shows-B-long-term-status', signRowText.includes('符号规则') && signRowText.includes('已巩固') && signApi?.learning_state?.display_status === 'mastered', { signRowText, signApi: signApi?.learning_state });
  await teacher.locator('[data-testid="profile-tab-graph"]').click();
  const tgWrap = teacher.locator('[data-testid="student-profile-graph"]'); await tgWrap.waitFor({ state: 'visible', timeout });
  const tgSearch = tgWrap.locator('.ant-select input').first(); await tgSearch.waitFor({ state: 'visible', timeout });
  await tgSearch.click(); await tgSearch.fill(KP);
  const tOption = teacher.locator('.ant-select-dropdown:visible .ant-select-item-option').filter({ hasText: KP }).first();
  await tOption.waitFor({ state: 'visible', timeout }); await tOption.click();
  const finalPct = Math.round(final.summary.mastery_level * 100) + '%', finalLabel = final.summary.display_status_label, finalAdviceLabel = final.advices.feedback?.label || '';
  await teacher.waitForFunction(({ k, g, st, pct, al }) => { const root = document.querySelector('[data-testid="student-profile-graph"]'), ev = document.querySelector('[data-testid="student-profile-evidence"]'); if (!root || !ev) return false; if (root.getAttribute('data-selected-kp-id') !== k || root.getAttribute('data-focused-node-id') !== g) return false; const t = ev.innerText || ''; return t.includes(st) && t.includes(pct) && t.includes('有效证据') && t.includes(al); }, { k: kp.knowledge_point_id, g: kp.graph_node_id, st: finalLabel, pct: finalPct, al: finalAdviceLabel }, { timeout: Math.max(timeout, 15000) });
  const teacherEvidenceText = await teacher.locator('[data-testid="student-profile-evidence"]').innerText();
  ok('06-teacher-graph-evidence-matches-B-final-state-and-advice', stMatches(final.summary, tRaw.teacherEvidence.learning_state) && stMatches(final.summary, tRaw.teacherGraphNode.learning_state) && sameAdvice(final.advices.feedback, act(tRaw.teacherEvidence.recommended_action)) && teacherEvidenceText.includes(finalLabel) && teacherEvidenceText.includes(finalPct) && teacherEvidenceText.includes(finalAdviceLabel) && teacherEvidenceText.includes('独立答错') && teacherEvidenceText.includes('有效证据'), { final: final.summary, teacherEvidence: tRaw.teacherEvidence.learning_state, teacherGraph: tRaw.teacherGraphNode.learning_state, teacherAdvice: act(tRaw.teacherEvidence.recommended_action), text: teacherEvidenceText.slice(0, 1200) });
  ok('06-teacher-graph-evidence-no-positive-recent-claim', !teacherEvidenceText.includes('近期表现良好') && !String(tRaw.teacherEvidence.learning_state.status_reason).includes('近期表现良好'), { text: teacherEvidenceText.slice(0, 800) });
  await sleep(300); await saveShot(teacher, 'teacher', '06-teacher-profile.png');
  report.teacher_ui = { header, formal_sign_row: signRowText, formal_combine_rows: tRaw.teacherProfile.knowledge_points.filter(x => x.knowledge_point_id === kp.knowledge_point_id).length, graph_evidence_text: teacherEvidenceText, graph_node_id: kp.graph_node_id, selected_kp_id: kp.knowledge_point_id, api_teacher_evidence: tRaw.teacherEvidence.learning_state, api_teacher_graph: tRaw.teacherGraphNode.learning_state, api_teacher_advice: act(tRaw.teacherEvidence.recommended_action) };
  const rawAfter = await readPatient(plan), end = viewSnapshot(rawAfter); report.after_teacher_return = end;
  ok('teacher-browse-does-not-replace-or-mutate-student', same(end.history, final.history) && same(end.summary.mastery_level, final.summary.mastery_level) && same(end.summary.wrong_count, final.summary.wrong_count), { summary: end.summary });
  ok('other-student-A-formal-profile-remains-separately-accessible', tRaw.otherProfile.student.user_id === plan.manifest.users.student_a.id && tRaw.otherProfile.student.display_name !== B_NAME && tRaw.otherProfile.knowledge_points.some(x => x.knowledge_point === '整式化简'), { id: tRaw.otherProfile.student.user_id });
  ok('teacher-graph-browse-is-read-only', obs.otherWrites.length === otherWritesBeforeTeacher && obs.forbidden.length === 0 && obs.external.length === 0, { otherWrites: obs.otherWrites, forbidden: obs.forbidden, external: obs.external });
  ok('teacher-evidence-and-graph-match-student-final', stMatches(final.summary, tRaw.teacherEvidence.learning_state) && stMatches(final.summary, tRaw.teacherGraphNode.learning_state) && sameAdvice(final.advices.feedback, act(tRaw.teacherEvidence.recommended_action)), { final: final.summary, teacherEvidence: tRaw.teacherEvidence.learning_state, teacherGraph: tRaw.teacherGraphNode.learning_state });
  const srcAfter = hashTree(path.join(REPO, 'frontend/src'), new Set(['node_modules'])), distAfter = hashTree(path.join(REPO, 'frontend/dist'));
  report.source_hash_comparison = { changed_src: diff(setup.srcBefore, srcAfter), changed_dist: diff(setup.distBefore, distAfter) };
  ok('source-and-dist-unchanged-during-test', !report.source_hash_comparison.changed_src.length && !report.source_hash_comparison.changed_dist.length, report.source_hash_comparison);
  ok('run-has-no-console-or-page-error-residue', obs.consoleErrors.length === 0 && obs.pageErrors.length === 0, { consoleErrors: obs.consoleErrors, pageErrors: obs.pageErrors });
  writeJson(path.join(plan.out, 'mastery-after.json'), { generated_at: stamp(), scope: 'student report after all submissions, actual review answer and profile return; teacher remained read-only', reported_after: end, observed_teacher_evidence_text: teacherEvidenceText, initial_sql_snapshot: firstSQL, actual_posts: report.real_post_steps, history_rows: end.history, evidence_hashes_after: sqlHashes(plan) });
  report.final = end; report.history = end.history; report.actual_posts = report.real_post_steps;
  return { final: end, raw: rawAfter, teacher: tRaw.teacherProfile, firstSql: firstSQL };
}
function reviewIdsFor(qs) { return [qs.combine_1.id, qs.combine_2.id].sort(); }
const stamp=()=>new Date().toISOString();
function carefulBoolean(x){return x===true||x===1||x==='1'?true:x===false||x===0||x==='0'?false:null;}
function shotPng(png){return Buffer.isBuffer(png)&&png.length>1000&&png[0]===137&&png[1]===80&&png[2]===78&&png[3]===71;}
function readEvidenceDom(page){return page.locator('[data-testid="evidence-attempt"]').evaluateAll(els=>els.map(e=>{const hd=e.querySelector('.le-attempt-head'),num=Array.from(hd?.querySelectorAll('span')||[]).find(el=>/第\s*\d+\s*次/.test(el.textContent||''));return {id:e.getAttribute('data-attempt-id'),no:num?Number(/\d+/.exec(num.textContent)[0]):null,verdict:e.querySelector('.le-verdict')?.innerText?.trim()||'',tags:Array.from(hd?.querySelectorAll('.ant-tag')||[]).map(x=>x.innerText.trim()),text:e.innerText||''};}));}
function publicReadModels(raw){return {feedback:raw.feedback,graph:raw.graph,evidence:raw.evidence,teacherEvidence:raw.teacherEvidence,teacherProfile:raw.teacherProfile,attempts:raw.attempts,q1:raw.q1,q2:raw.q2};}
function shortAttempt(r){return {attempt_no:r.attempt_no,kind:r.attempt_kind,label:ROLE_TEXT[r.attempt_kind],correct:r.is_correct,result:RESULT_TEXT[r.result_status],result_status:r.result_status,kp:r.knowledge_point_id,score:r.score,full:r.full_score};}
function originalAttempts(rows){return rows.filter(r=>r.attempt_kind==='independent').map(shortAttempt);}
function originalKindPreserved(history){const rows=history.filter(r=>r.attempt_kind==='independent');return rows.length===2&&rows.every(r=>r.attempt_no===1&&r.grade_status==='graded');}
function sqlHashes(plan){return Object.fromEntries(Object.entries(plan.db).map(([k,p])=>[k,hash(fs.readFileSync(p))]));}
const sqlReader=sqlRead;
const readAll=readPatient;
const stepsFor=(kind,reps)=>{if(kind==='wrong'){const a=[['independent',1,true],['independent',2,false],['review',2,false]];for(let j=1;j<reps;j++)a.push(['review',2,false]);a.push(['review',2,true]);return a;}if(kind==='correct'){const a=[['independent',1,true],['independent',2,false]];for(let j=0;j<reps;j++)a.push(['review',2,false]);a.push(['review',2,true],['review',2,false]);return a;}return runOrder[kind];};
const runOrder={'all-reviews':[['independent',1,true],['independent',2,false],['review',2,false],['review',1,false],['review',1,false],['review',1,true]],'all-answered':[['independent',1,false],['independent',2,false],['review',2,false],['review',1,true],['review',2,true]],'wrong-correct':[['independent',1,true],['independent',2,false],['review',1,false],['review',2,false],['review',2,true]],'correct-wrong':[['independent',1,false],['independent',2,true],['review',1,false],['review',2,true],['review',1,true]]};
const sleepShort=sleep;
function chooseFor(scenario, args, map) {
  if (scenario === 'all') { if (!CASES.every(k => map[k])) guard('--scenario all 必须通过 --runs 指定六个 case 各自独立的绝对 run 路径'); return CASES.map(k => ({ caseName: k, run: map[k], strictOut: false })); }
  if (scenario === 'both') { const a = args['--wrong-run'] || map.wrong, c = args['--correct-run'] || map.correct; if (!a || !c || !path.isAbsolute(a) || !path.isAbsolute(c) || path.resolve(a).toLowerCase() === path.resolve(c).toLowerCase()) guard('both 必须指定两个不同的全新 run：--wrong-run 与 --correct-run 或 --runs'); return [{ caseName: 'wrong', run: a, strictOut: true }, { caseName: 'correct', run: c, strictOut: true }]; }
  if (Object.keys(map).length && !map[scenario]) guard('--runs 未为当前单场景指定 run'); const named = args['--' + scenario + '-run']; const r = named || map[scenario] || process.env.E2E_RUN_DIR; if (!r) guard('缺少 E2E_RUN_DIR 或对应场景的 --' + scenario + '-run'); if (named && map[scenario] && path.resolve(named) !== map[scenario]) guard('同一 case 两个 run 参数冲突'); return [{ caseName: scenario, run: r, strictOut: false }];
}
function sameRunPath(a, b) { try { return fs.realpathSync.native(a).toLowerCase() === fs.realpathSync.native(b).toLowerCase(); } catch { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(); } }
async function main(argv) {
  const a = parseArgv(argv), scenario = a['--scenario'] || process.env.E2E_REVIEW_SCENARIO || 'wrong'; if (![...CASES, 'both', 'all'].includes(scenario)) guard('非法 --scenario/E2E_REVIEW_SCENARIO：' + scenario);
  const repRaw = a['--repeats'] ?? process.env.E2E_REPEAT_REVIEWS ?? '1'; if (!/^\d+$/.test(repRaw) || +repRaw < 1 || +repRaw > 12) guard('--repeats/E2E_REPEAT_REVIEWS 仅支持 1..12'); const reps = +repRaw, map = parseRuns(a['--runs']);
  if (scenario === 'all' && reps !== 1) guard('all 聚合要求 repeats=1；错误/正确单独跑可设 repeats');
  if (argsHas(a, '--runs') && (a['--wrong-run'] || a['--correct-run'])) guard('--runs 与 --wrong-run/--correct-run 不要混用');
  const selected = chooseFor(scenario, a, map), seen = [];
  for (const choice of selected) {
    if (seen.some(x => sameRunPath(x, choice.run))) guard('各场景必须独立全新 run，不能同一 run 重复消费：' + choice.run); seen.push(choice.run);
    if (reps > 1 && !['wrong', 'correct'].includes(choice.caseName)) guard('repeats>1 仅适用 wrong/correct');
    const code = await oneRun(choice.run, choice.caseName, reps, a['--output'], choice.strictOut, scenario); if (code !== 0) process.exitCode = 1;
  }
  return process.exitCode || 0;
}
function argsHas(a, k) { return Object.hasOwn(a, k); }
function errorCode(e) { return e?.guard ? 2 : 1; }
main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(e => { console.error('[mastery-review] ' + (e?.guard ? '配置/保护拒绝：' : '运行错误：') + String(e?.message || e).slice(0, 1800)); process.exitCode = errorCode(e); });
