const INITIAL_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ['阿', 'a'],
  ['芭', 'b'],
  ['擦', 'c'],
  ['搭', 'd'],
  ['蛾', 'e'],
  ['发', 'f'],
  ['噶', 'g'],
  ['哈', 'h'],
  ['击', 'j'],
  ['喀', 'k'],
  ['垃', 'l'],
  ['妈', 'm'],
  ['拿', 'n'],
  ['哦', 'o'],
  ['啪', 'p'],
  ['期', 'q'],
  ['然', 'r'],
  ['撒', 's'],
  ['塌', 't'],
  ['挖', 'w'],
  ['昔', 'x'],
  ['压', 'y'],
  ['匝', 'z'],
];

const COMMON_PINYIN_OVERRIDES: Readonly<Record<string, string>> = {
  王: 'wang',
  绮: 'qi',
  璇: 'xuan',
  卢: 'lu',
  凡: 'fan',
  柯: 'ke',
  富: 'fu',
  鑫: 'xin',
  陈: 'chen',
  俊: 'jun',
  安: 'an',
  祺: 'qi',
  悦: 'yue',
  张: 'zhang',
  李: 'li',
  刘: 'liu',
  赵: 'zhao',
  周: 'zhou',
  吴: 'wu',
  郑: 'zheng',
  孙: 'sun',
  黄: 'huang',
  林: 'lin',
  杨: 'yang',
};

let collator: Intl.Collator | null | undefined;
const charInitialCache = new Map<string, string>();

function getPinyinInitial(ch: string): string {
  const cached = charInitialCache.get(ch);
  if (cached !== undefined) return cached;
  const code = ch.charCodeAt(0);
  if (code < 0x4e00 || code > 0x9fa5) {
    const out = /[a-z0-9]/i.test(ch) ? ch.toLowerCase() : '';
    charInitialCache.set(ch, out);
    return out;
  }
  if (collator === undefined) {
    try {
      collator = new Intl.Collator('zh-Hans-u-co-pinyin');
    } catch {
      collator = null;
    }
  }
  if (!collator) {
    const fb = COMMON_PINYIN_OVERRIDES[ch]?.[0] ?? '';
    charInitialCache.set(ch, fb);
    return fb;
  }
  let matched = '';
  for (let i = INITIAL_BOUNDARIES.length - 1; i >= 0; i -= 1) {
    const [boundary, letter] = INITIAL_BOUNDARIES[i]!;
    if (collator.compare(ch, boundary) >= 0) {
      matched = letter;
      break;
    }
  }
  charInitialCache.set(ch, matched);
  return matched;
}

export function matchesSearchWithPinyin(text: string, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const lower = text.toLowerCase();
  if (lower.includes(q)) return true;

  const compactQ = q.replace(/[\s_-]+/g, '');
  if (!/^[a-z0-9]+$/.test(compactQ)) return false;

  let initials = '';
  let approxFull = '';
  for (const ch of Array.from(text)) {
    const init = getPinyinInitial(ch);
    if (init) initials += init;
    approxFull += COMMON_PINYIN_OVERRIDES[ch] ?? init;
  }
  if (initials.includes(compactQ) || approxFull.includes(compactQ)) return true;

  // Subsequence match on initials so "wqx" or "wangqixuan" (containing w..q..x) matches "王绮璇"!
  if (compactQ.length >= 2 && initials.length >= 2) {
    let qi = 0;
    for (let i = 0; i < initials.length && qi < compactQ.length; i += 1) {
      if (initMatchesAt(compactQ, qi, initials[i]!)) {
        qi = advanceApproxSyllable(compactQ, qi, initials[i]!);
      }
    }
    if (qi >= compactQ.length) return true;
  }
  return false;
}

function initMatchesAt(query: string, pos: number, initial: string): boolean {
  return query[pos] === initial;
}

function advanceApproxSyllable(query: string, pos: number, initial: string): number {
  let idx = pos + 1;
  // Consume optional h in zh/ch/sh + vowel/nasal tail of a single Mandarin syllable
  if ((initial === 'z' || initial === 'c' || initial === 's') && query[idx] === 'h') {
    idx += 1;
  }
  while (idx < query.length && /[aeiouüv]/.test(query[idx]!)) {
    idx += 1;
  }
  if (idx < query.length && query[idx] === 'n') {
    idx += 1;
    if (idx < query.length && query[idx] === 'g') {
      idx += 1;
    }
  } else if (idx < query.length && query[idx] === 'r' && query[idx - 1] === 'e') {
    idx += 1;
  }
  return idx;
}
