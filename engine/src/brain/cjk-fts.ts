/**
 * CJK Character Bigram + Code Identifier Hybrid Segmenter for SQLite FTS5.
 *
 * Why: SQLite's built-in `unicode61` tokenizer treats contiguous Chinese text without spaces
 * as a single giant token, causing multi-word Chinese queries to miss substrings completely.
 * Pre-segmenting into overlapping CJK bigrams + code identifier subtokens (filtering Chinese
 * interrogative/particle stopwords on queries) yields high-precision, high-recall BM25 search.
 */

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

const CJK_QUERY_STOP_TOKENS = new Set([
  '的',
  '了',
  '是',
  '在',
  '有',
  '和',
  '与',
  '吗',
  '呢',
  '吧',
  '啊',
  '什么',
  '多少',
  '怎么',
  '怎样',
  '是谁',
  '目前',
  '现在',
  '之前',
  '之后',
  '哪个',
  '哪些',
  '是否',
]);

function isCjkChar(ch: string): boolean {
  return CJK_CHAR_RE.test(ch);
}

function splitCodeIdentifier(ident: string): string[] {
  const out = new Set<string>();
  const lower = ident.toLowerCase();
  if (lower.length >= 2) out.add(lower);

  const normalized = ident
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._/\-:!#]+/g, ' ');
  for (const part of normalized.split(/\s+/)) {
    const clean = part.trim().toLowerCase();
    if (clean.length >= 2) {
      out.add(clean);
    }
  }
  return [...out];
}

/**
 * Converts arbitrary Chinese + English + code text into space-delimited FTS5 tokens.
 */
export function segmentForCjkFts(input: string, opts: { forQuery?: boolean } = {}): string {
  const text = (input ?? '').trim();
  if (!text) return '';

  const tokens: string[] = [];
  let cjkRun = '';
  let asciiRun = '';

  const pushCjkToken = (tok: string) => {
    if (opts.forQuery && CJK_QUERY_STOP_TOKENS.has(tok)) return;
    tokens.push(tok);
  };

  const flushCjk = () => {
    if (!cjkRun) return;
    // Strip trailing/connecting particles like `的` inside queries so `李四说的压测` cleanly emits `李四` + `压测`
    const cleanedRun = opts.forQuery ? cjkRun.replace(/[的了吗呢吧啊？?]/g, ' ') : cjkRun;
    for (const seg of cleanedRun.split(/\s+/).filter(Boolean)) {
      const chars = [...seg];
      if (chars.length === 1) {
        pushCjkToken(chars[0]!);
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          pushCjkToken(`${chars[i]}${chars[i + 1]}`);
        }
      }
    }
    cjkRun = '';
  };

  const flushAscii = () => {
    if (!asciiRun) return;
    for (const tok of splitCodeIdentifier(asciiRun)) {
      tokens.push(tok);
    }
    asciiRun = '';
  };

  for (const ch of text) {
    if (isCjkChar(ch)) {
      flushAscii();
      cjkRun += ch;
    } else if (/[A-Za-z0-9._/\-:!#]/.test(ch)) {
      flushCjk();
      asciiRun += ch;
    } else {
      flushCjk();
      flushAscii();
    }
  }
  flushCjk();
  flushAscii();

  return tokens.join(' ');
}

/**
 * Builds a safe SQLite FTS5 `MATCH` query expression using OR-weighted tokens.
 */
export function buildCjkFtsMatchQuery(question: string, mode: 'AND' | 'OR' = 'OR'): string {
  const segmented = segmentForCjkFts(question, { forQuery: true });
  if (!segmented) return '';
  const unique = [...new Set(segmented.split(/\s+/).filter(Boolean))].slice(0, 28);
  if (unique.length === 0) return '';
  return unique.map((t) => `"${t.replace(/"/g, '""')}"`).join(` ${mode} `);
}
