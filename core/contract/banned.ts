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
