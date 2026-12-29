// Deterministic pure-Node async race & partial-failure tests for frontend/src/pages/TasksPage.tsx
// Verifies:
// 1. Rapid subject switching with out-of-order responses: slow Subject A response NEVER overwrites Subject B.
// 2. Repeated refresh with out-of-order responses: older response NEVER overwrites newer response.
// 3. Partial request failure after switching subject: previous subject's wrongs/tasks NEVER survive into new subject.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

const req = createRequire(path.resolve('frontend/package.json'));
const tick = () => new Promise(setImmediate);
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

let slots; let cursor; let effects; let dirty; let tree;
let searchParamsState; let navCalls; let apiHandlers; let courseState; let authState;

const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
const hooks = {
  createElement: (type, p, ...children) => ({ type, props: { ...p, children } }),
  useState: (init) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init;
    return [slots[i], (v) => {
      const next = typeof v === 'function' ? v(slots[i]) : v;
      if (!Object.is(next, slots[i])) { slots[i] = next; dirty = true; }
    }];
  },
  useRef: (value) => { const i = cursor++; return (slots[i] ||= { current: value }); },
  useMemo: (fn, deps) => {
    const i = cursor++;
    if (!slots[i] || !equal(slots[i].deps, deps)) slots[i] = { deps, value: fn() };
    return slots[i].value;
  },
  useCallback: (fn, deps) => hooks.useMemo(() => fn, deps),
  useEffect: (fn, deps) => {
    const i = cursor++;
    if (!slots[i] || !equal(slots[i].deps, deps)) {
      const old = slots[i];
      slots[i] = { deps };
      effects.push(() => { old?.cleanup?.(); slots[i].cleanup = fn(); });
    }
  },
};

globalThis.__tpHooks = hooks;
globalThis.__tpApi = new Proxy({}, { get: (_, k) => (...args) => apiHandlers[k](...args) });
globalThis.__tpCourse = () => courseState;
globalThis.__tpAuth = () => authState;
globalThis.__tpNav = (to) => navCalls.push(to);
globalThis.__tpUseSearchParams = () => [
  searchParamsState,
  (updater) => {
    const next = typeof updater === 'function' ? updater(searchParamsState) : new URLSearchParams(updater);
    searchParamsState = next;
    dirty = true;
  },
];
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
};

const ui = (names) => names.map((n) => `export const ${n}=${JSON.stringify(n)};`).join('\n');

(async () => {
  const esbuild = req('esbuild');
  const bundle = await esbuild.build({
    entryPoints: [path.resolve('frontend/src/pages/TasksPage.tsx')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    jsx: 'transform',
    plugins: [{
      name: 'tasks-page-isolation',
      setup(b) {
        b.onResolve({ filter: /.*/ }, (a) => (a.kind === 'entry-point' ? undefined : { path: a.path, namespace: 'mock' }));
        b.onLoad({ filter: /.*/, namespace: 'mock' }, (a) => {
          let code = '';
          if (a.path === 'react/jsx-runtime') {
            code = 'export const jsx=(type,props)=>({type,props:{...props,children:Array.isArray(props.children)?props.children:[props.children]}});export const jsxs=jsx;export const Fragment="Fragment";';
          } else if (a.path === 'react') {
            code = 'const r=globalThis.__tpHooks;export default r;export const {useState,useRef,useEffect,useCallback,useMemo}=r;';
          } else if (a.path === 'react-router-dom') {
            code = 'export const useNavigate=()=>globalThis.__tpNav;export const useSearchParams=()=>globalThis.__tpUseSearchParams();';
          } else if (a.path === 'antd') {
            code = ui(['Alert', 'Button', 'Card', 'Collapse', 'Dropdown', 'Empty', 'Modal', 'Select', 'Space', 'Spin', 'Tag', 'Tooltip'])
              + '\nexport const List = { __tag: "List", Item: { __tag: "List.Item", Meta: "List.Item.Meta" } };'
              + '\nexport const Typography = { Title: "Title", Text: "Text" };'
              + '\nexport const message = { error(){}, warning(){}, success(){} };';
          } else if (a.path === '@ant-design/icons') {
            code = ui([
              'CalendarOutlined', 'CheckOutlined', 'ClockCircleOutlined', 'ExclamationCircleOutlined',
              'EyeOutlined', 'FormOutlined', 'PlayCircleOutlined', 'ReloadOutlined', 'SyncOutlined',
            ]);
          } else if (a.path === 'dayjs') {
            code = 'export default function dayjs(){ return { format: () => "2026-12-29", add: () => ({ format: () => "2026-12-30" }) }; }';
          } else if (a.path.includes('CourseContext')) {
            code = 'export const useCourse = () => globalThis.__tpCourse();';
          } else if (a.path.includes('AuthContext')) {
            code = 'export const useAuth = () => globalThis.__tpAuth();';
          } else if (a.path.includes('errors')) {
            code = 'export const describeError = (_e, fb) => fb;';
          } else if (a.path.includes('api/studentCourses')) {
            code = 'export const listMyAssignments = (...a) => globalThis.__tpApi.listMyAssignments(...a);';
          } else if (a.path.includes('api/student')) {
            code = ['completeTask', 'getHome', 'getReviews', 'getTasks', 'getWrongQuestions', 'rescheduleTask']
              .map((n) => `export const ${n}=(...a)=>globalThis.__tpApi.${n}(...a);`).join('\n');
          } else if (a.path.includes('api/planAgent')) {
            code = ['listAdjustments', 'applyAdjustment', 'rejectAdjustment']
              .map((n) => `export const ${n}=(...a)=>globalThis.__tpApi.${n}(...a);`).join('\n');
          } else {
            code = `export default ${JSON.stringify(a.path)};`;
          }
          return { contents: code, loader: 'js' };
        });
      },
    }],
  });

  const mod = { exports: {} };
  new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
  const TasksPage = mod.exports.default;

  const render = () => {
    cursor = 0;
    effects = [];
    dirty = false;
    tree = TasksPage({});
    const run = effects.slice();
    effects = [];
    for (const e of run) e();
  };
  const flush = async () => {
    for (let n = 0; n < 20; n += 1) {
      if (dirty) render();
      await tick();
    }
  };
  const walk = (n) => {
    if (!n || typeof n !== 'object') return [];
    const kids = n.props?.children;
    const list = Array.isArray(kids) ? kids : [kids];
    const extra = [];
    if (n.props?.dataSource && n.props?.renderItem) {
      for (const item of n.props.dataSource) extra.push(n.props.renderItem(item));
    }
    if (Array.isArray(n.props?.items)) {
      for (const it of n.props.items) { if (it?.children) extra.push(it.children); }
    }
    if (Array.isArray(n.props?.actions)) extra.push(...n.props.actions);
    if (n.props?.action) extra.push(n.props.action);
    return [n, ...list.flat(Infinity).flatMap(walk), ...extra.flat(Infinity).flatMap(walk)];
  };
  const findSelect = () => walk(tree).find((n) => n.type === 'Select');
  const findRefreshBtn = () => walk(tree).find((n) => n.type === 'Button' && n.props?.['aria-label'] === '刷新任务');
  const renderedKeys = () => {
    const lists = walk(tree).filter((n) => (n.type === 'List' || n.type?.__tag === 'List') && Array.isArray(n.props?.dataSource));
    return lists.flatMap((l) => l.props.dataSource.map((it) => it?.key).filter(Boolean));
  };
  const alerts = () => walk(tree).filter((n) => n.type === 'Alert').map((n) => String(n.props?.message || ''));

  const emptyBucket = { today: [], todo: [], completed: [], overdue: [], counts: { today: 0, todo: 0, completed: 0, overdue: 0 } };
  const makeBundle = (subId, qId, taskId, revId, asgId) => ({
    home: { data: { overdue_tasks: [], today_tasks: [] } },
    tasks: { data: { ...emptyBucket, today: [{ id: taskId, subject_id: subId, task_type: 'PRACTICE', title: `任务_${subId}`, status: 'TODO', planned_date: '2026-12-29' }] } },
    wrongs: { data: [{ question_id: qId, subject_id: subId, stem: `错题_${subId}`, knowledge_point: '合并同类项', knowledge_point_id: `kp_${subId}`, options: [] }] },
    reviews: { data: [{ id: revId, subject_id: subId, knowledge_point_id: `kp_rev_${subId}`, knowledge_point_name: `复习_${subId}`, due_date: '2026-12-29', status: 'PENDING' }] },
    assignments: { data: { assignments: [{ id: asgId, course_id: `course_${subId}`, subject_id: subId, title: `作业_${subId}`, status: 'published', questions: [{ id: 'q1' }], results: {}, purpose: 'remedial', targeted: true }] } },
    adjustments: { data: [] },
  });

  // ---- Case 1: Rapid subject switch (Sub A slow, Sub B fast → stale Sub A resolves LAST) ----
  slots = [];
  searchParamsState = new URLSearchParams('subject=subA');
  navCalls = [];
  authState = { user: { id: 'stu1' } };
  courseState = {
    currentSubjectId: 'subA',
    courses: [
      { course_id: 'course_subA', subject_id: 'subA', title: '数学A' },
      { course_id: 'course_subB', subject_id: 'subB', title: '物理B' },
    ],
    subjects: [{ subject_id: 'subA', name: '数学A' }, { subject_id: 'subB', name: '物理B' }],
    personalSubjects: [],
  };

  const pendingA = {
    home: deferred(), tasks: deferred(), wrongs: deferred(), reviews: deferred(), asg: deferred(), adj: deferred(),
  };
  const pendingB = {
    home: deferred(), tasks: deferred(), wrongs: deferred(), reviews: deferred(), asg: deferred(), adj: deferred(),
  };
  let callBatch = 0;
  apiHandlers = {
    getHome: (sid) => (sid === 'subA' ? pendingA.home.promise : pendingB.home.promise),
    getTasks: (p) => (p.subject_id === 'subA' ? pendingA.tasks.promise : pendingB.tasks.promise),
    getWrongQuestions: (sid) => (sid === 'subA' ? pendingA.wrongs.promise : pendingB.wrongs.promise),
    getReviews: (p) => (p.subject_id === 'subA' ? pendingA.reviews.promise : pendingB.reviews.promise),
    listMyAssignments: () => {
      callBatch += 1;
      return callBatch === 1 ? pendingA.asg.promise : pendingB.asg.promise;
    },
    listAdjustments: (sid) => (sid === 'subA' ? pendingA.adj.promise : pendingB.adj.promise),
  };

  render();
  await flush();

  // 快速切到 subB（此时 subA 仍在途未返回）
  findSelect().props.onChange('subB');
  await flush();

  // subB 先返回
  const bData = makeBundle('subB', 'q_B', 't_B', 'r_B', 'a_B');
  pendingB.home.resolve(bData.home);
  pendingB.tasks.resolve(bData.tasks);
  pendingB.wrongs.resolve(bData.wrongs);
  pendingB.reviews.resolve(bData.reviews);
  pendingB.asg.resolve(bData.assignments);
  pendingB.adj.resolve(bData.adjustments);
  await flush();

  let keys = renderedKeys();
  assert.ok(keys.includes('wrong:q_B') && keys.includes('task:t_B') && keys.includes('asg:a_B'), `Expected B items, got ${keys}`);

  // 慢请求 subA 乱序晚到！绝不能覆盖当前 subB 数据！
  const aData = makeBundle('subA', 'q_A', 't_A', 'r_A', 'a_A');
  pendingA.home.resolve(aData.home);
  pendingA.tasks.resolve(aData.tasks);
  pendingA.wrongs.resolve(aData.wrongs);
  pendingA.reviews.resolve(aData.reviews);
  pendingA.asg.resolve(aData.assignments);
  pendingA.adj.resolve(aData.adjustments);
  await flush();

  keys = renderedKeys();
  assert.ok(keys.includes('wrong:q_B') && keys.includes('task:t_B') && keys.includes('asg:a_B'), `Sub A stale response overwrote Sub B! keys=${keys}`);
  assert.ok(!keys.includes('wrong:q_A') && !keys.includes('task:t_A') && !keys.includes('asg:a_A'), `Sub A items leaked into Sub B! keys=${keys}`);

  // ---- Case 2: Repeated refresh with out-of-order response ----
  const ref1 = { home: deferred(), tasks: deferred(), wrongs: deferred(), reviews: deferred(), asg: deferred(), adj: deferred() };
  const ref2 = { home: deferred(), tasks: deferred(), wrongs: deferred(), reviews: deferred(), asg: deferred(), adj: deferred() };
  let refCount = 0;
  apiHandlers = {
    getHome: () => (refCount === 1 ? ref1.home.promise : ref2.home.promise),
    getTasks: () => (refCount === 1 ? ref1.tasks.promise : ref2.tasks.promise),
    getWrongQuestions: () => (refCount === 1 ? ref1.wrongs.promise : ref2.wrongs.promise),
    getReviews: () => (refCount === 1 ? ref1.reviews.promise : ref2.reviews.promise),
    listMyAssignments: () => (refCount === 1 ? ref1.asg.promise : ref2.asg.promise),
    listAdjustments: () => (refCount === 1 ? ref1.adj.promise : ref2.adj.promise),
  };

  refCount = 1;
  findRefreshBtn().props.onClick();
  await flush();
  refCount = 2;
  findRefreshBtn().props.onClick();
  await flush();

  const freshB = makeBundle('subB', 'q_B_fresh', 't_B_fresh', 'r_B_fresh', 'a_B_fresh');
  ref2.home.resolve(freshB.home);
  ref2.tasks.resolve(freshB.tasks);
  ref2.wrongs.resolve(freshB.wrongs);
  ref2.reviews.resolve(freshB.reviews);
  ref2.asg.resolve(freshB.assignments);
  ref2.adj.resolve(freshB.adjustments);
  await flush();

  const staleB = makeBundle('subB', 'q_B_stale', 't_B_stale', 'r_B_stale', 'a_B_stale');
  ref1.home.resolve(staleB.home);
  ref1.tasks.resolve(staleB.tasks);
  ref1.wrongs.resolve(staleB.wrongs);
  ref1.reviews.resolve(staleB.reviews);
  ref1.asg.resolve(staleB.assignments);
  ref1.adj.resolve(staleB.adjustments);
  await flush();

  keys = renderedKeys();
  assert.ok(keys.includes('wrong:q_B_fresh'), `Expected fresh refresh data, got ${keys}`);
  assert.ok(!keys.includes('wrong:q_B_stale'), `Stale refresh overwrote fresh data! keys=${keys}`);

  // ---- Case 3: Switch from subB to subA while subA's getWrongQuestions FAILS ----
  // Immediately upon switching, subB's wrongs must NOT remain visible during or after partial failure
  const failA = { home: deferred(), tasks: deferred(), wrongs: deferred(), reviews: deferred(), asg: deferred(), adj: deferred() };
  apiHandlers = {
    getHome: () => failA.home.promise,
    getTasks: () => failA.tasks.promise,
    getWrongQuestions: () => failA.wrongs.promise,
    getReviews: () => failA.reviews.promise,
    listMyAssignments: () => failA.asg.promise,
    listAdjustments: () => failA.adj.promise,
  };
  findSelect().props.onChange('subA');
  await flush();

  // 切科在途期：绝不展示上一学科 subB 的条目
  assert.ok(!renderedKeys().includes('wrong:q_B_fresh'), 'Previous subject B items remained visible while switching to A');

  failA.home.resolve(aData.home);
  failA.tasks.resolve(aData.tasks);
  failA.wrongs.reject(new Error('wrong API 500'));
  failA.reviews.resolve(aData.reviews);
  failA.asg.resolve(aData.assignments);
  failA.adj.resolve(aData.adjustments);
  await flush();

  keys = renderedKeys();
  assert.ok(keys.includes('task:t_A') && keys.includes('asg:a_A'), `Expected succeeded A slices, got ${keys}`);
  assert.ok(!keys.includes('wrong:q_B_fresh'), `Old subject B wrong survived partial failure on A! keys=${keys}`);
  assert.ok(alerts().some((m) => m.includes('错题')), `Expected partial failure alert mentioning 错题, got ${alerts()}`);

  // ---- Case 4 (B1 regression): Async mutation (completeTask) in flight while switching subA -> subB ----
  // Must NEVER clear subB data or freeze loading=true when subA's mutation finishes after switching to subB.
  const completeDef = deferred();
  let subBReloads = 0;
  apiHandlers = {
    completeTask: () => completeDef.promise,
    getHome: (sid) => Promise.resolve(sid === 'subA' ? aData.home : bData.home),
    getTasks: (p) => Promise.resolve(p.subject_id === 'subA' ? aData.tasks : bData.tasks),
    getWrongQuestions: (sid) => Promise.resolve(sid === 'subA' ? aData.wrongs : bData.wrongs),
    getReviews: (p) => Promise.resolve(p.subject_id === 'subA' ? aData.reviews : bData.reviews),
    listMyAssignments: () => {
      subBReloads += 1;
      return Promise.resolve(bData.assignments);
    },
    listAdjustments: (sid) => Promise.resolve(sid === 'subA' ? aData.adjustments : bData.adjustments),
  };
  const completeBtn = walk(tree).find((n) => n.type === 'Button' && n.props?.children?.includes('标记完成'));
  assert.ok(completeBtn, 'Expected 标记完成 button for subA task');
  // 触发 subA 任务的异步完成操作（保持 pending）
  const completePromise = completeBtn.props.onClick();
  await flush();
  // 在 completeTask 未返回前切换到 subB
  findSelect().props.onChange('subB');
  await flush();
  assert.ok(renderedKeys().includes('wrong:q_B'), 'subB should render before subA mutation resolves');
  // 现在让 subA 的 completeTask 返回
  completeDef.resolve({ data: {} });
  await completePromise;
  await flush();
  const hasSpinAfterMutation = walk(tree).some((n) => n.type === 'Spin');
  keys = renderedKeys();
  assert.ok(!hasSpinAfterMutation, 'Page must NOT freeze on Spin after stale-scope mutation completes');
  assert.ok(keys.includes('wrong:q_B') && keys.includes('task:t_B') && keys.includes('asg:a_B'), `subB data lost after stale mutation! keys=${keys}`);
  assert.ok(!keys.includes('task:t_A') && !keys.includes('wrong:q_A'), `subA data leaked after mutation! keys=${keys}`);
  assert.ok(subBReloads >= 2, 'subB should cleanly refresh via active loadRef');

  // ---- Case 5: Account switch clears previous student's items ----
  const u2Data = makeBundle('subB', 'q_U2', 't_U2', 'r_U2', 'a_U2');
  apiHandlers = {
    getHome: () => Promise.resolve(u2Data.home),
    getTasks: () => Promise.resolve(u2Data.tasks),
    getWrongQuestions: () => Promise.resolve(u2Data.wrongs),
    getReviews: () => Promise.resolve(u2Data.reviews),
    listMyAssignments: () => Promise.resolve(u2Data.assignments),
    listAdjustments: () => Promise.resolve(u2Data.adjustments),
  };
  authState = { user: { id: 'stu2' } };
  render();
  await flush();
  keys = renderedKeys();
  assert.ok(keys.includes('wrong:q_U2') && !keys.includes('wrong:q_B'), `Expected stu2 items only, got ${keys}`);

  console.log('PASS: test_tasks_page_race_client.cjs (rapid switch / refresh out-of-order / partial failure / mutation-during-switch / account-switch)');
})();
