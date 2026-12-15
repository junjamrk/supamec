import type { PerceptionVocabulary } from '../../pack-ports.ts'
import { immutableSet } from '../../sdk/immutable-set.ts'
import type { DatabaseSync } from 'node:sqlite'

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u
const zhWordSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

const CJK_STOP_TOKENS = immutableSet([
  '的', '了', '是', '在', '有', '和', '与', '吗', '呢', '吧', '啊', '呀', '哦',
  '什么', '多少', '怎么', '怎样', '如何', '为何', '为什么', '是谁', '目前', '现在', '之前', '之后',
  '哪个', '哪些', '哪里', '是否', '以及', '可以', '请问', '告诉', '一下', '一个', '这个', '那个',
  '我们', '你们', '他们', '这边', '那边', '今天', '明天', '昨天', '刚刚', '刚才', '待会', '马上',
])

const EN_STOP_TOKENS = immutableSet([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'am', 'do', 'does', 'did', 'has', 'have', 'had', 'and', 'or', 'but',
  'if', 'so', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on',
  'to', 'with', 'it', 'its', 'this', 'that', 'these', 'those', 'what',
  'which', 'who', 'whom', 'where', 'when', 'why', 'how',
])

const PRESERVED_SHORT_TECH = immutableSet([
  'db', 'mr', 'pr', 'ci', 'cd', 'ui', 'go', 'ts', 'js', 'ai', 'ml',
  'l0', 'l1', 'l2', 'l3', 'l4', 'p0', 'p1', 'p2', 'p3', 'id', 'ip', 'io',
  'os', 'vm', 'qa', 'hr', 'ok', 'v1', 'v2', 'v3', 'v4',
])

/**
 * High-frequency generic organizational/engineering words that MUST NOT act as
 * standalone cross-room merge bridges (Anti-Hairball Super-Hub Guard).
 */
export const SUPER_HUB_GENERIC_TOKENS = immutableSet([
  'api', 'app', 'service', 'platform', 'system', 'server', 'client', 'web',
  'config', 'setting', 'settings', 'deploy', 'release', 'build', 'error', 'bug',
  'issue', 'fix', 'feat', 'chore', 'refactor', 'docs', 'update', 'test', 'prod', 'ppe', 'boe', 'cn', 'ugflow',
  'pr', 'mr', 'open', 'merged', 'closed', 'updated', 'commit', 'branch', 'doc', 'ticket', 'alert',
  '服务', '平台', '系统', '接口', '配置', '上线', '发布', '部署', '构建', '编译',
  '报错', '错误', '问题', '故障', '审批', '申请', '权限', '工单', '处理', '修复',
  '环境', '测试', '分支', '代码', '文档', '方案', '确认', '排查', '同步', '通知',
])

export interface ConceptGroup {
  readonly conceptId: string
  readonly terms: readonly string[]
}

const BUILTIN_BILINGUAL_CONCEPTS: readonly ConceptGroup[] = [
  { conceptId: 'concept:payment_timeout', terms: ['支付超时', '支付转圈', '结账超时', 'payment timeout', 'checkout timeout', 'pay_timeout', 'stripe_timeout', 'webhook_pool', 'stripe'] },
  { conceptId: 'concept:ios_qr_scan', terms: ['无法扫码', '扫码无反应', '二维码扫不出', '扫码失败', 'ios扫码', 'qrcode', 'qr_scan', 'ios_scan', 'scanner'] },
  { conceptId: 'concept:huabei_stream_deploy', terms: ['华北息流', '华6息流', '华北部署', '华北6部署', '息流服务', 'huabei6', 'cn_north_6', 'stream_service_north'] },
  { conceptId: 'concept:float_ball', terms: ['悬浮球', '不出悬浮球', 'float_ball', 'floating_ball'] },
  { conceptId: 'concept:rate_limit', terms: ['限流', '流控', '令牌桶', 'rate limit', 'rate_limiter', 'throttle', 'token_bucket'] },
  { conceptId: 'concept:sql_injection', terms: ['sql注入', '注入漏洞', 'sql injection', 'sqli'] },
  { conceptId: 'concept:quick_mock_auth', terms: ['quickmock', 'quick_mock', '逻辑绕过', 'operator_auth'] },
  { conceptId: 'concept:harmony_switch', terms: ['鸿蒙开关', '鸿蒙自动关闭', 'harmonyos_switch', 'harmony_toggle'] },
  { conceptId: 'concept:md5_upload', terms: ['md5后缀', '.md5', 'upload_md5', '自动拼md5'] },
  { conceptId: 'concept:multi_dc', terms: ['单机房', '多机房', 'single_dc', 'multi_dc'] },
  { conceptId: 'concept:token_rotation', terms: ['凭据轮转', '密钥轮转', 'secret_rotation', 'credential_rotation'] },
  { conceptId: 'concept:router_ts_build', terms: ['ts2556', 'ts4053', '不可命名类型', 'router签名', 'pipeline.ts', 'router.ts'] },
  { conceptId: 'concept:erd_workflow', terms: ['全栈工作流', 'erd去掉', 'erd并入', 'fullstack_workflow'] },
  { conceptId: 'concept:canary_rollout', terms: ['灰度', '灰度发布', '蓝绿', '放量', 'canary', 'rollout', 'blue_green'] },
  { conceptId: 'concept:rollback', terms: ['回滚', '降级', '熔断', 'rollback', 'circuit_breaker', 'fallback'] },
]

function snapshotConceptGroups(overrides: readonly ConceptGroup[], aliases: readonly ConceptGroup[]): readonly ConceptGroup[] {
  const groups = new Map(BUILTIN_BILINGUAL_CONCEPTS.map(group => [group.conceptId, group]))
  for (const group of aliases) {
    const existing = groups.get(group.conceptId)?.terms ?? []
    groups.set(group.conceptId, { conceptId: group.conceptId, terms: [...existing, ...group.terms] })
  }
  for (const group of overrides) groups.set(group.conceptId, group)
  return Object.freeze([...groups.values()].map(({ conceptId, terms }) =>
    Object.freeze({ conceptId, terms: Object.freeze([...terms]) })))
}

export function extractMatchedConcepts(text: string, conceptGroups: readonly ConceptGroup[] = BUILTIN_BILINGUAL_CONCEPTS): string[] {
  const lower = text.toLowerCase()
  const compact = lower.replace(/[\s_-]+/gu, '')
  const matched: string[] = []
  for (const group of conceptGroups) {
    for (const rawTerm of group.terms) {
      const t = rawTerm.toLowerCase()
      const tCompact = t.replace(/[\s_-]+/gu, '')
      if (lower.includes(t) || (tCompact.length >= 3 && compact.includes(tCompact))) {
        matched.push(group.conceptId)
        break
      }
    }
  }
  return matched
}

export function splitCodeIdentifier(ident: string): string[] {
  const out = new Set<string>()
  const lower = ident.toLowerCase()
  if (lower.length >= 2) out.add(lower)
  const normalized = ident
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[._/\-:!#@]+/g, ' ')
  for (const part of normalized.split(/\s+/u)) {
    const clean = part.trim().toLowerCase()
    if (clean.length >= 2) out.add(clean)
  }
  return [...out]
}

export function tokenizeText(
  input: string,
  opts: { forQuery?: boolean; includeBigrams?: boolean; includeConcepts?: boolean; conceptGroups?: readonly ConceptGroup[] } = {},
): string[] {
  const text = (input ?? '').trim()
  if (!text) return []
  const includeBigrams = opts.includeBigrams ?? true
  const includeConcepts = opts.includeConcepts ?? true
  const tokens: string[] = []
  let cjkRun = ''
  let asciiRun = ''

  const pushCjk = (tok: string) => {
    const clean = tok.trim()
    if (!clean) return
    if (opts.forQuery && CJK_STOP_TOKENS.has(clean)) return
    tokens.push(clean)
  }

  const flushCjk = () => {
    if (!cjkRun) return
    const cleaned = opts.forQuery ? cjkRun.replace(/[的了吗呢吧啊呀哦？?]/gu, ' ') : cjkRun
    for (const seg of cleaned.split(/\s+/u).filter(Boolean)) {
      let prev = ''
      for (const part of zhWordSegmenter.segment(seg)) {
        const w = part.segment.trim()
        if (!w || !part.isWordLike) {
          prev = ''
          continue
        }
        if (CJK_STOP_TOKENS.has(w)) {
          prev = ''
          continue
        }
        const chars = [...w]
        if (prev && [...prev].length === 1 && chars.length === 2) {
          pushCjk(`${prev}${w}`)
        }
        if (chars.length >= 2 || !opts.forQuery) pushCjk(w)
        prev = w
      }
      if (includeBigrams) {
        const chars = [...seg]
        if (chars.length === 1) {
          if (!CJK_STOP_TOKENS.has(chars[0]!)) pushCjk(chars[0]!)
        } else {
          for (let i = 0; i < chars.length - 1; i += 1) {
            const bi = `${chars[i]!}${chars[i + 1]!}`
            if (opts.forQuery && CJK_STOP_TOKENS.has(bi)) continue
            pushCjk(bi)
          }
        }
      }
    }
    cjkRun = ''
  }

  const flushAscii = () => {
    if (!asciiRun) return
    for (const tok of splitCodeIdentifier(asciiRun)) {
      if (opts.forQuery && !PRESERVED_SHORT_TECH.has(tok) && EN_STOP_TOKENS.has(tok)) continue
      tokens.push(tok)
    }
    asciiRun = ''
  }

  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) {
      flushAscii()
      cjkRun += ch
    } else if (/[A-Za-z0-9._/\-:!#@]/u.test(ch)) {
      flushCjk()
      asciiRun += ch
    } else {
      flushCjk()
      flushAscii()
    }
  }
  flushCjk()
  flushAscii()

  if (includeConcepts) {
    for (const conceptId of extractMatchedConcepts(text, opts.conceptGroups)) {
      tokens.push(conceptId)
    }
  }
  return tokens
}

export function segmentForCjkFts(input: string, opts: { forQuery?: boolean } = {}): string {
  return tokenizeText(input, { forQuery: opts.forQuery, includeBigrams: true, includeConcepts: false }).join(' ')
}

export function buildCjkFtsMatchQuery(question: string, mode: 'AND' | 'OR' = 'OR'): string {
  const segmented = segmentForCjkFts(question, { forQuery: true })
  if (!segmented) return ''
  const unique = [...new Set(segmented.split(/\s+/u).filter(Boolean))].slice(0, 32)
  if (unique.length === 0) return ''
  return unique.map((t) => `"${t.replace(/"/g, '""')}"`).join(` ${mode} `)
}

export function buildTrigramFtsQuery(question: string): string {
  const cleaned = (question ?? '').trim()
  if (!cleaned) return ''
  const rawTerms = cleaned
    .split(/[\s,，。！？；：、()（）[\]{}"'`]+/u)
    .map((t) => t.trim())
    .filter((t) => [...t].length >= 3)
  const segTerms = segmentForCjkFts(cleaned, { forQuery: true })
    .split(/\s+/u)
    .filter((t) => [...t].length >= 3)
  const unique = [...new Set([...rawTerms, ...segTerms])].slice(0, 16)
  if (unique.length === 0) return ''
  return unique.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
}

export const buildCjkFtsQuery = buildCjkFtsMatchQuery

/**
 * Extracts high-specificity (non-generic, non-super-hub) tokens suitable for cross-stream linking.
 */
export function extractSpecificTokens(text: string, conceptGroups?: readonly ConceptGroup[]): string[] {
  const raw = tokenizeText(text, { forQuery: true, includeBigrams: false, conceptGroups })
  return [...new Set(raw.filter((t) => !SUPER_HUB_GENERIC_TOKENS.has(t) && (t.startsWith('concept:') || [...t].length >= 2)))]
}

/**
 * Extracts hard structural identifiers: PR/MR numbers (!841, #418), ticket and alert IDs,
 * commit SHAs, doc tokens (doxcn/doccn/obcn), error codes (ERR_*, TS2556).
 */
export function extractRareIdentifiers(text: string, extraPatterns: readonly RegExp[] = []): string[] {
  const ids = new Set<string>()
  const patterns: readonly RegExp[] = [
    /(?:![0-9]{2,6}|#[0-9]{2,6})\b/gu,
    /\b(?:INC|LIN|ENG|JIRA|SOC|MR|PR)[-_#\s]?([0-9]{3,12})\b/giu,
    ...extraPatterns,
    /\b(?:ERR_[A-Z0-9_]{2,24}|TS[0-9]{4}|[0-9]{10,20})\b/gu,
    /\b(?:[a-z0-9_.-]+\/[a-z0-9_.-]+(?:![0-9]+|#[0-9]+))\b/giu,
    /\b(?:1\.0\.0\.[0-9]{3,6}|v?[0-9]{5})\b/giu,
  ]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const clean = m[0]!.trim().toLowerCase().replace(/\s+/gu, '')
      if (clean.length >= 3) ids.add(clean)
    }
  }
  return [...ids]
}

export function buildFtsMatchQuery(query: string, mode: 'OR' | 'AND' = 'OR', conceptGroups?: readonly ConceptGroup[]): string {
  const unique = [...new Set(tokenizeText(query, { forQuery: true, conceptGroups }))].slice(0, 32)
  if (unique.length === 0) return ''
  return unique.map((t) => `"${t.replace(/"/g, '""')}"`).join(` ${mode} `)
}

export class SearchFtsIndex {
  readonly conceptGroups: readonly ConceptGroup[]
  readonly identifierPatterns: readonly RegExp[]
  readonly ticketTerms: readonly string[]
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync, conceptGroups: readonly ConceptGroup[] = [], vocabulary: PerceptionVocabulary = {}) {
    this.conceptGroups = snapshotConceptGroups(conceptGroups, vocabulary.conceptAliases ?? [])
    this.identifierPatterns = (vocabulary.identifierPatterns ?? []).map(pattern =>
      new RegExp(pattern.source, pattern.global ? pattern.flags : pattern.flags + 'g'))
    this.ticketTerms = (vocabulary.ticketTerms ?? []).map(term => term.trim().toLowerCase()).filter(Boolean)
    this.db = db
  }

  upsert(docId: string, docKind: string, owner: string, title: string, body: string): void {
    this.db.prepare('DELETE FROM search_fts WHERE doc_id = ? AND owner = ?').run(docId, owner)
    const titleSeg = tokenizeText(title, { conceptGroups: this.conceptGroups }).join(' ')
    const bodySeg = tokenizeText(body, { conceptGroups: this.conceptGroups }).join(' ')
    this.db
      .prepare('INSERT INTO search_fts(doc_id, doc_kind, owner, title_seg, body_seg) VALUES (?, ?, ?, ?, ?)')
      .run(docId, docKind, owner, titleSeg, bodySeg)
  }

  remove(docId: string, owner: string): void {
    this.db.prepare('DELETE FROM search_fts WHERE doc_id = ? AND owner = ?').run(docId, owner)
  }

  search(
    owner: string,
    query: string,
    opts: { docKind?: string; limit?: number } = {},
  ): Array<{ docId: string; docKind: string; score: number }> {
    const matchExpr = buildFtsMatchQuery(query, 'OR', this.conceptGroups)
    if (!matchExpr) return []
    const limit = opts.limit ?? 20
    try {
      const rows = opts.docKind
        ? (this.db
            .prepare(
              `SELECT doc_id, doc_kind, -bm25(search_fts, 0.0, 0.0, 0.0, 3.0, 1.5) AS rank_score
               FROM search_fts
               WHERE search_fts MATCH ? AND owner = ? AND doc_kind = ?
               ORDER BY rank_score DESC
               LIMIT ?`,
            )
            .all(matchExpr, owner, opts.docKind, limit) as Array<{ doc_id: string; doc_kind: string; rank_score: number }>)
        : (this.db
            .prepare(
              `SELECT doc_id, doc_kind, -bm25(search_fts, 0.0, 0.0, 0.0, 3.0, 1.5) AS rank_score
               FROM search_fts
               WHERE search_fts MATCH ? AND owner = ?
               ORDER BY rank_score DESC
               LIMIT ?`,
            )
            .all(matchExpr, owner, limit) as Array<{ doc_id: string; doc_kind: string; rank_score: number }>)
      return rows.map((r) => ({
        docId: String(r.doc_id),
        docKind: String(r.doc_kind),
        score: Math.max(0, Number(r.rank_score) || 0),
      }))
    } catch {
      return []
    }
  }
}
