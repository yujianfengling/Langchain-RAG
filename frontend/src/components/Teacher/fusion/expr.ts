/**
 * 受限线性表达式解析与等价比较（教师端步骤 diff 与现场补测用）
 *
 * 诚实口径：只支持「整式化简」范围内的线性表达式：
 * 整数/小数系数、单字母变量、+ - * /（除数必须为常数）、括号（分配律）、隐式乘法、一元负号。
 * 变量×变量、除数为变量、函数、非数学题等超出支持范围 → 返回 null（转「待人工核对」），绝不猜测。
 */

export interface Linear {
  terms: Record<string, number>;
  constant: number;
}

const EPS = 1e-9;

function isConst(l: Linear): boolean {
  return Object.values(l.terms).every((v) => Math.abs(v) < EPS);
}

function scale(l: Linear, k: number): Linear {
  const terms: Record<string, number> = {};
  Object.entries(l.terms).forEach(([v, c]) => { terms[v] = c * k; });
  return { terms, constant: l.constant * k };
}

function add(a: Linear, b: Linear, sign = 1): Linear {
  const terms: Record<string, number> = { ...a.terms };
  Object.entries(b.terms).forEach(([v, c]) => { terms[v] = (terms[v] || 0) + sign * c; });
  return { terms, constant: a.constant + sign * b.constant };
}

function mul(a: Linear, b: Linear): Linear | null {
  if (isConst(a)) return scale(b, a.constant);
  if (isConst(b)) return scale(a, b.constant);
  return null;
}

function div(a: Linear, b: Linear): Linear | null {
  if (!isConst(b) || Math.abs(b.constant) < EPS) return null;
  return scale(a, 1 / b.constant);
}

export function sameLinear(a: Linear, b: Linear): boolean {
  const keys = new Set([...Object.keys(a.terms), ...Object.keys(b.terms)]);
  for (const k of keys) {
    if (Math.abs((a.terms[k] || 0) - (b.terms[k] || 0)) > EPS) return false;
  }
  return Math.abs(a.constant - b.constant) < EPS;
}

export function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
}

export function diffTerms(a: Linear, b: Linear): string[] {
  const out: string[] = [];
  const keys = [...new Set([...Object.keys(a.terms), ...Object.keys(b.terms)])].sort();
  for (const k of keys) {
    const x = a.terms[k] || 0;
    const y = b.terms[k] || 0;
    if (Math.abs(x - y) > EPS) out.push(`${k} 项系数：输入 ${fmtNum(x)}，应为 ${fmtNum(y)}`);
  }
  if (Math.abs(a.constant - b.constant) > EPS) {
    out.push(`常数项：输入 ${fmtNum(a.constant)}，应为 ${fmtNum(b.constant)}`);
  }
  return out;
}

export function stripPrefix(s: string): string {
  return s
    .replace(/^(去括号得|去括号后得|去括号后|合并同类项得|合并得|化简得|结果为|原式=|得)/, '')
    .replace(/[。．.;；\s]+$/, '')
    .trim();
}

type Tok = { t: 'num'; v: number } | { t: 'var'; v: string } | { t: 'op'; v: string };

function tokenize(src: string): Tok[] | null {
  const s = src
    .replace(/[−–—]/g, '-')
    .replace(/[×·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/\s+/g, '');
  const toks: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/[0-9.]/.test(c)) {
      const m = /^\d+(\.\d+)?/.exec(s.slice(i));
      if (!m) return null;
      toks.push({ t: 'num', v: parseFloat(m[0]) });
      i += m[0].length;
    } else if (/[a-zA-Z]/.test(c)) {
      toks.push({ t: 'var', v: c });
      i += 1;
    } else if ('+-*/()'.includes(c)) {
      toks.push({ t: 'op', v: c });
      i += 1;
    } else {
      return null;
    }
  }
  return toks;
}

/** 解析为规范线性形；不支持/语法错误返回 null（转待人工核对） */
export function parseLinear(input: string): Linear | null {
  if (!input || input.length > 512) return null;
  const toks = tokenize(input);
  if (!toks || toks.length === 0 || toks.length > 256) return null;
  let pos = 0;
  const peek = () => toks[pos];
  const eat = () => toks[pos++];

  function factor(): Linear | null {
    const tk = peek();
    if (!tk) return null;
    if (tk.t === 'op' && (tk.v === '-' || tk.v === '+')) {
      eat();
      const f = factor();
      if (!f) return null;
      return tk.v === '-' ? scale(f, -1) : f;
    }
    if (tk.t === 'op' && tk.v === '(') {
      eat();
      const e = expr();
      if (!e) return null;
      const close = eat();
      if (!close || close.t !== 'op' || close.v !== ')') return null;
      return e;
    }
    if (tk.t === 'num') {
      eat();
      return { terms: {}, constant: tk.v };
    }
    if (tk.t === 'var') {
      eat();
      return { terms: { [tk.v]: 1 }, constant: 0 };
    }
    return null;
  }

  function term(): Linear | null {
    const first = factor();
    if (!first) return null;
    let acc: Linear = first;
    for (;;) {
      const tk = peek();
      if (!tk) break;
      if (tk.t === 'op' && (tk.v === '*' || tk.v === '/')) {
        eat();
        const right = factor();
        if (!right) return null;
        const r: Linear | null = tk.v === '*' ? mul(acc, right) : div(acc, right);
        if (!r) return null;
        acc = r;
      } else if (tk.t === 'num' || tk.t === 'var' || (tk.t === 'op' && tk.v === '(')) {
        const right = factor();
        if (!right) return null;
        const r: Linear | null = mul(acc, right);
        if (!r) return null;
        acc = r;
      } else break;
    }
    return acc;
  }

  function expr(): Linear | null {
    let left = term();
    if (!left) return null;
    for (;;) {
      const tk = peek();
      if (!tk || tk.t !== 'op' || (tk.v !== '+' && tk.v !== '-')) break;
      eat();
      const right = term();
      if (!right) return null;
      left = add(left, right, tk.v === '+' ? 1 : -1);
    }
    return left;
  }

  const result = expr();
  if (!result || pos !== toks.length || !Number.isFinite(result.constant)
    || Object.values(result.terms).some((c) => !Number.isFinite(c))) return null;
  const terms: Record<string, number> = {};
  Object.entries(result.terms).forEach(([v, c]) => { if (Math.abs(c) > EPS) terms[v] = c; });
  return { terms, constant: Math.abs(result.constant) > EPS ? result.constant : 0 };
}

export type PretestJudgeKind =
  | 'mid_wrong'
  | 'combine_wrong'
  | 'transcription_wrong'
  | 'final_wrong'
  | 'manual'
  | 'correct';

export interface PretestJudgeResult {
  kind: PretestJudgeKind;
  diffs: string[];
  hint: string;
  followUp: string;
  supports: string;
  autoSupported: boolean;
}

/** 对现场补测输入做受限线性整式核验；超出支持范围诚实返回 manual（待人工核对）。 */
export function judgePretestExpressions(
  midRaw: string,
  finalRaw: string,
  expectedMidRaw: string,
  expectedFinalRaw: string,
  combinedRaw = '',
  questionLabel = '本题',
): PretestJudgeResult {
  const expMid = parseLinear(stripPrefix(expectedMidRaw));
  const expFin = parseLinear(stripPrefix(expectedFinalRaw));
  const mid = parseLinear(stripPrefix(midRaw));
  const fin = parseLinear(stripPrefix(finalRaw));
  const hasCombined = combinedRaw.trim().length > 0;
  const combined = hasCombined ? parseLinear(stripPrefix(combinedRaw)) : null;

  if (!expMid || !expFin) {
    return {
      kind: 'manual',
      diffs: [],
      autoSupported: false,
      hint: '当前题目的参考步骤超出线性整式自动判定范围，系统不编造判分，已转「待人工核对」。',
      followUp: '请教师结合学生书写过程人工判断，并记录观察结论。',
      supports: '受限范围外题型：保留人工核对记录。',
    };
  }
  if (!mid || !fin || (hasCombined && !combined)) {
    const missing = [
      !mid ? '「中间变形步骤」' : '',
      !fin ? '「最终结果」' : '',
      hasCombined && !combined ? '「合并后过程末行」' : '',
    ].filter(Boolean).join('与');
    return {
      kind: 'manual',
      diffs: [],
      autoSupported: false,
      hint: `${missing}无法可靠解析（缺失或超出整式线性范围）。请改用常见等价写法重试，或交由教师核对。`,
      followUp: '暂不生成自动结论：保留为「待人工核对」。',
      supports: '本次输入未产生可自动判定的证据。',
    };
  }
  if (!sameLinear(mid, expMid)) {
    const diffs = diffTerms(mid, expMid);
    return {
      kind: 'mid_wrong',
      diffs,
      autoSupported: true,
      hint: `中间变形与参考不等价：${diffs.join('；')}。先检查去括号时符号与系数是否分配到每一项。`,
      followUp: '后续任务聚焦去括号/符号检查：重做中间步骤，再做一道同知识点变式题。',
      supports: `现场证据：${questionLabel} 中间步不等价（${diffs.join('；')}）。`,
    };
  }
  if (combined && !sameLinear(combined, expFin)) {
    const diffs = diffTerms(combined, expFin);
    return {
      kind: 'combine_wrong',
      diffs,
      autoSupported: true,
      hint: `中间展开正确，但合并后过程末行不等价：${diffs.join('；')}。`,
      followUp: '后续任务聚焦合并同类项：分别整理各字母项系数与常数项。',
      supports: `现场证据：${questionLabel} 展开正确、合并末行不等价。`,
    };
  }
  if (combined && sameLinear(combined, expFin) && !sameLinear(fin, expFin)) {
    const diffs = diffTerms(fin, expFin);
    return {
      kind: 'transcription_wrong',
      diffs,
      autoSupported: true,
      hint: `过程末行正确，但最终填答不等价：${diffs.join('；')}，疑似誊写/抄录偏差。`,
      followUp: '提醒学生填答前逐项核对过程末行与最终结果。',
      supports: `现场证据：${questionLabel} 过程等价、最终填答不等价。`,
    };
  }
  if (!sameLinear(fin, expFin)) {
    const diffs = diffTerms(fin, expFin);
    return {
      kind: 'final_wrong',
      diffs,
      autoSupported: true,
      hint: `中间变形等价，但最终结果不等价：${diffs.join('；')}。`,
      followUp: '后续重点核对合并同类项与最终化简一步。',
      supports: `现场证据：${questionLabel} 最终结果不等价（${diffs.join('；')}）。`,
    };
  }
  return {
    kind: 'correct',
    diffs: [],
    autoSupported: true,
    hint: '中间变形与最终结果均与参考等价，表达形式不同也已正确识别。',
    followUp: '该现场补测已通过，仅作为练习证据留存，不改写正式成绩。',
    supports: `现场证据：${questionLabel} 补测等价通过。`,
  };
}
