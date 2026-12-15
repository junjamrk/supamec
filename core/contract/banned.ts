export const defaultBannedPhrases = [
  '不能据此断言',
  '这不等于',
  '本轮仅',
  '点击右侧高亮原消息',
  '据我所知',
  '可能需要你确认',
  '建议你关注',
  '如有需要',
  '作为 AI',
  '我无法确定',
  '仅供参考',
  '需要进一步确认',
  '值得注意的是',
  '总的来说',
] as const

const markupPatterns: readonly { label: string, pattern: RegExp }[] = [
  { label: '{"', pattern: /\{\s*"/u },
  { label: '"tag":', pattern: /"tag"\s*:/iu },
  { label: '[卡片]', pattern: /\[卡片\]/u },
  { label: '点击右侧', pattern: /点击右侧/u },
  { label: '```json', pattern: /```json\b|```[\t ]*\r?\n[\s\S]*?```/iu },
]

const zhEntityStatePattern = /已合入|已合并|已审批|已通过|已拒绝|已撤回|已修复|已完成|已关闭|已解决|已过期|已逾期|已失败|未处理|待审批|待评审|待合入|待处理|进行中|构建中|构建失败|构建成功|仍在流转|已转交/u
const enEntityStatePattern = /\b(?:merged|approved|rejected|closed|resolved|pending|failed)\b/i

export function findBannedPhrases(text: string, extra?: readonly string[]): string[] {
  const lower = text.toLowerCase()
  const seen = new Set<string>()
  const hits: string[] = []
  const candidates = extra ? [...defaultBannedPhrases, ...extra] : defaultBannedPhrases
  for (const raw of candidates) {
    const phrase = raw.trim()
    if (!phrase) continue
    const key = phrase.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (lower.includes(key)) hits.push(phrase)
  }
  return hits
}

export function findMarkupResidue(text: string): string[] {
  const hits: string[] = []
  for (const { label, pattern } of markupPatterns) {
    if (pattern.test(text)) hits.push(label)
  }
  return hits
}

export function hasEntityStateAssertion(text: string): boolean {
  return zhEntityStatePattern.test(text) || enEntityStatePattern.test(text)
}

export type ManagedTerminalStateCategory =
  | 'outbound_sent'
  | 'approval_ticket'
  | 'forge_remote'
  | 'calendar_doc'

export interface ManagedTerminalStateClaim {
  readonly category: ManagedTerminalStateCategory
  readonly match: string
}

const managedTerminalStateRules: readonly {
  category: ManagedTerminalStateCategory
  patterns: readonly RegExp[]
}[] = [
  {
    category: 'outbound_sent',
    patterns: [
      /(?:消息|私信|群消息|回复|通知|邮件)\s*已(?:发出|发送|投递|撤回|送达)/gu,
      /已(?:发出|发送|群发)(?:消息|邮件|通知)/gu,
      /\b(?:message|im|email|mail|reply|notification)\s+(?:was\s+|has\s+been\s+|is\s+)?(?:sent|delivered|recalled)\b/giu,
      /\bsent\s+the\s+(?:message|email|reply|notification)\b/giu,
    ],
  },
  {
    category: 'approval_ticket',
    patterns: [
      /(?:审批单|审批|流程|申请|工单|缺陷单|风险单|变更单|任务单|发布单|上线单|发版单|事项)(?:[\s#!]*(?:[A-Za-z0-9_-]+))?\s*(?:已通过|已审批|已批准|已拒绝|已驳回|已流转|已关闭|已完结|已转交|已解决|已合入|已上线|已发布|已回滚|已完成)/gu,
      /\b(?:approval|ticket|workflow|incident|release|change\s*request)\s*(?:#?[A-Za-z0-9_-]+\s+)?(?:was\s+|has\s+been\s+|is\s+)?(?:approved|rejected|transitioned|closed|resolved|merged|released|deployed)\b(?!\s+locally)/giu,
    ],
  },
  {
    category: 'forge_remote',
    patterns: [
      /(?:MR|PR|合并请求|Pull\s*Request|Merge\s*Request)\s*[!#]?\d*\s*已(?:合入|合并|关闭|创建)(?:到?(?:远端|远程|主干|main|master))?/giu,
      /已(?:合入|推送到?)(?:远端|远程|origin)/giu,
      /\b(?:mr|pr|pull\s+request|merge\s+request)\s*[!#]?\d*\s+(?:was\s+|has\s+been\s+|is\s+)?(?:merged|closed|created|opened)(?:\s+(?:into|to)\s+(?:remote|origin|main|master))?\b/giu,
      /\b(?:pushed|merged)\s+(?:into|to)\s+(?:remote|origin)\b/giu,
    ],
  },
  {
    category: 'calendar_doc',
    patterns: [
      /(?:日程|会议邀请|日历事件)\s*已(?:创建|发送|取消|更新)/gu,
      /(?:云文档|在线文档)\s*已(?:更新|修改|发布|写入)/gu,
      /\b(?:calendar\s+(?:event|invite)|meeting\s+invite)\s+(?:was\s+|has\s+been\s+|is\s+)?(?:created|sent|cancelled|updated)\b/giu,
      /\b(?:remote\s+doc|cloud\s+doc)\s+(?:was\s+|has\s+been\s+|is\s+)?(?:updated|patched|published)\b/giu,
    ],
  },
]

export function stripCodeAndStructuredBlocks(text: string): string {
  const withoutFences = text.replace(/```[\s\S]*?```/gu, ' ')
  const withoutInlineCode = withoutFences.replace(/`[^`\n]*`/gu, ' ')
  const withoutJson = stripJsonObjects(withoutInlineCode)
  return withoutJson.replace(/\s+/gu, ' ').trim()
}

export function findManagedBusinessTerminalStateAssertions(text: string): ManagedTerminalStateClaim[] {
  const prose = stripCodeAndStructuredBlocks(text)
  if (!prose) return []
  const claims: ManagedTerminalStateClaim[] = []
  const seen = new Set<string>()
  for (const rule of managedTerminalStateRules) {
    for (const pattern of rule.patterns) {
      pattern.lastIndex = 0
      for (const m of prose.matchAll(pattern)) {
        const matched = m[0]?.trim()
        if (!matched) continue
        const key = `${rule.category}\0${matched.toLowerCase()}`
        if (seen.has(key)) continue
        seen.add(key)
        claims.push({ category: rule.category, match: matched })
      }
    }
  }
  return claims
}

export function hasManagedBusinessTerminalStateAssertion(text: string): boolean {
  return findManagedBusinessTerminalStateAssertions(text).length > 0
}

function startsJsonObject(input: string, start: number): boolean {
  if (input.charAt(start) !== '{') return false
  let index = start + 1
  while (index < input.length && /\s/u.test(input.charAt(index))) index += 1
  return input.charAt(index) === '"'
}

function stripJsonObjects(input: string): string {
  let out = ''
  let i = 0
  while (i < input.length) {
    if (startsJsonObject(input, i)) {
      let depth = 0
      let inString = false
      let escaped = false
      let j = i
      while (j < input.length) {
        const ch = input.charAt(j)
        if (inString) {
          if (escaped) escaped = false
          else if (ch === '\\') escaped = true
          else if (ch === '"') inString = false
        } else if (ch === '"') {
          inString = true
        } else if (ch === '{') {
          depth += 1
        } else if (ch === '}') {
          depth -= 1
          if (depth === 0) {
            j += 1
            break
          }
        }
        j += 1
      }
      out += ' '
      i = j
      continue
    }
    out += input.charAt(i)
    i += 1
  }
  return out
}

export function stripMarkupResidue(text: string): string {
  const withoutFences = text
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/```(?:json)?/giu, ' ')
  const withoutUiTokens = withoutFences
    .replace(/\[卡片\]/gu, ' ')
    .replace(/点击右侧高亮原消息/gu, ' ')
    .replace(/点击右侧/gu, ' ')
  const withoutJson = stripJsonObjects(withoutUiTokens)
    .replace(/"tag"\s*:\s*(?:"(?:\\.|[^"\\])*"|[^,\s}]+)/giu, ' ')
    .replace(/"tag"\s*:/giu, ' ')
  return withoutJson.replace(/\s+/gu, ' ').trim()
}
