/**
 * 解题步骤 diff：参考解法与学生解答的单调等价对齐。
 * 等价口径复用 expr.ts 规范线性形（如 4a-7b 与 -7b+4a 判对）；
 * 不可解析的非整式文本退化为去前缀/空白后的精确字符串比较，并在 UI 明示受限口径。
 */
import { diffTerms, parseLinear, sameLinear, stripPrefix } from './expr';

export type DiffStatus = 'match' | 'diverge' | 'missing' | 'extra' | 'after';

export interface DiffRow {
  key: string;
  stuIdx: number | null;
  refIdx: number | null;
  stu: string | null;
  ref: string | null;
  status: DiffStatus;
  diffs: string[];
  autoChecked: boolean;
}

export interface StepDiff {
  rows: DiffRow[];
  first: number | null;
  firstKind: 'diverge' | 'missing' | 'extra' | null;
  refCount: number;
  stuCount: number;
  hasNonLinear: boolean;
  /** 首个分歧点之后未在主表逐行对齐的后续参考步骤（默认折叠，供教师按需一键展开完整参考解法） */
  remainingRefSteps: { refIdx: number; text: string }[];
}

const clean = (s: string): string => stripPrefix(
  (s || '').replace(/^\s*\d+\s*[.、．)]\s*/, '').replace(/[。．.]+\s*$/, '').trim(),
);

export function equivalent(a: string, b: string): { ok: boolean; autoChecked: boolean } {
  const na = clean(a);
  const nb = clean(b);
  if (!na || !nb) return { ok: false, autoChecked: false };
  if (na === nb) return { ok: true, autoChecked: true };
  const pa = parseLinear(na);
  const pb = parseLinear(nb);
  if (pa && pb) return { ok: sameLinear(pa, pb), autoChecked: true };
  return { ok: false, autoChecked: false };
}

export function buildDiff(refSteps: string[], stuSteps: string[]): StepDiff {
  const rows: DiffRow[] = [];
  let ri = 0;
  let first: number | null = null;
  let firstKind: StepDiff['firstKind'] = null;
  let hasNonLinear = false;

  stuSteps.forEach((stu, si) => {
    if (first !== null) {
      rows.push({
        key: `s${si}`, stuIdx: si, refIdx: null, stu, ref: null,
        status: 'after', diffs: [], autoChecked: false,
      });
      return;
    }
    let hit = -1;
    let hitAuto = false;
    for (let j = ri; j < refSteps.length; j += 1) {
      const eq = equivalent(refSteps[j], stu);
      if (eq.ok) {
        hit = j;
        hitAuto = eq.autoChecked;
        break;
      }
    }
    if (hit >= 0) {
      rows.push({
        key: `s${si}`, stuIdx: si, refIdx: hit, stu, ref: refSteps[hit],
        status: 'match', diffs: [], autoChecked: hitAuto,
      });
      ri = hit + 1;
      return;
    }
    const expected = refSteps[ri] ?? null;
    const pa = parseLinear(clean(stu));
    const pb = expected ? parseLinear(clean(expected)) : null;
    if (expected && (!pa || !pb)) hasNonLinear = true;
    const diffs = pa && pb ? diffTerms(pa, pb) : [];
    const kind = expected === null ? 'extra' : 'diverge';
    rows.push({
      key: `s${si}`, stuIdx: si, refIdx: expected === null ? null : ri,
      stu, ref: expected, status: kind, diffs, autoChecked: !!(pa && pb),
    });
    first = rows.length - 1;
    firstKind = kind;
    if (expected !== null) {
      ri += 1;
    }
  });

  const remainingRefSteps: { refIdx: number; text: string }[] = [];
  if (first === null) {
    for (let j = ri; j < refSteps.length; j += 1) {
      rows.push({
        key: `r${j}`, stuIdx: null, refIdx: j, stu: null, ref: refSteps[j],
        status: 'missing', diffs: [], autoChecked: false,
      });
      if (first === null) {
        first = rows.length - 1;
        firstKind = 'missing';
      }
    }
  } else {
    for (let j = ri; j < refSteps.length; j += 1) {
      remainingRefSteps.push({ refIdx: j, text: refSteps[j] });
    }
  }
  return {
    rows,
    first,
    firstKind,
    refCount: refSteps.length,
    stuCount: stuSteps.length,
    hasNonLinear,
    remainingRefSteps,
  };
}

/** 分歧步两层本地提示（不依赖大模型，先定位再给单步行动）。 */
export function hintForRow(row: DiffRow): { focus: string; next: string } {
  const n = (row.stuIdx ?? row.refIdx ?? 0) + 1;
  if (row.status === 'missing') {
    return {
      focus: `参考第 ${n} 步「${row.ref}」学生未写出：先问这一步打算做什么关键推导或变形。`,
      next: `只补写第 ${n} 步并说明依据，再对照参考核对是否一致。`,
    };
  }
  if (row.status === 'extra') {
    return {
      focus: '参考解法之外多出一步：先问这一步的依据是什么，不直接判错。',
      next: '让学生说明该步与上一步的关系，再决定保留或回到参考路径。',
    };
  }
  if (!row.autoChecked) {
    return {
      focus: '该步超出线性整式自动判定范围，请结合题意与依据人工核对。',
      next: `与参考第 ${n} 步「${row.ref || '该步'}」逐要点比对，判断语义是否等价。`,
    };
  }
  const hasBracket = /[()（）]/.test(row.ref || '');
  const stuBracket = /[()（）]/.test(row.stu || '');
  const focus = row.diffs.length
    ? `先看${row.diffs[0].replace(/：.*$/, '')}的符号与系数：负号要变号、系数要乘到每一项。`
    : stuBracket && !hasBracket
      ? '先看列式：数量关系是否正确译成式子，括号与系数含义是否与题意一致。'
      : hasBracket
        ? '先看去括号一步：括号前符号与系数是否分配到每一项。'
        : '先看这一步的变形依据：等式两边是否同加同减或同乘同除（除数不为 0）。';
  return {
    focus,
    next: `只重做第 ${n} 步并写出依据，对照参考「${row.ref || '该步'}」核对等价后再继续。`,
  };
}
