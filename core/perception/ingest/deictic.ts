import {
  type ConceptGroup,
  extractMatchedConcepts,
  extractRareIdentifiers,
  extractSpecificTokens,
} from '../indexing/cjk-fts.ts'
import type { IdentityMatcher } from '../indexing/identity-matcher.ts'

export interface DeicticConstraint {
  expectedKinds: Set<string>
  windowStartMs: number
  windowEndMs: number
  referencedActorIds: Array<{ personId: string; confidence: number; ambiguous: boolean }>
  rareIds: string[]
  concepts: string[]
  specificTokens: string[]
  isForwardPromise: boolean
}

const FORWARD_PROMISE_RE =
  /(?:我(?:待会|马上|稍后|今晚|下午|现在|这就)(?:提|发|推|建|补|写).{0,12}(?:pr|mr|分支|commit|文档|方案|工单)|will\s+(?:open|submit|push)\s+(?:a\s+)?(?:pr|mr|branch|doc))/iu

export function parseDeicticConstraints(
  text: string,
  refTsMs: number,
  identity: IdentityMatcher,
  opts: { streamId?: string; speakerId?: string; conceptGroups?: readonly ConceptGroup[]; identifierPatterns?: readonly RegExp[]; ticketTerms?: readonly string[] } = {},
): DeicticConstraint {
  const expectedKinds = new Set<string>()
  if (/(?:\bpr\b|\bmr\b|拉取请求|合并请求|合入|代码评审)/iu.test(text)) expectedKinds.add('pr')
  if (/(?:分支|branch|commit|提交)/iu.test(text)) {
    expectedKinds.add('git_branch')
    expectedKinds.add('commit')
    expectedKinds.add('pr')
  }
  if (/(?:文档|方案|prd|rfc|wiki|纪要|评审的文档)/iu.test(text)) expectedKinds.add('doc')
  if (/(?:工单|bug|单子|告警|报警|异常|ticket|issue)/iu.test(text) || opts.ticketTerms?.some(term => text.toLowerCase().includes(term))) {
    expectedKinds.add('ticket')
    expectedKinds.add('alert')
  }
  if (/(?:构建|编译|流水线|部署|build|pipeline)/iu.test(text)) expectedKinds.add('build')

  // Relative temporal anchor parsing
  let windowStartMs = refTsMs - 14 * 86_400_000
  let windowEndMs = refTsMs + 2 * 3_600_000
  if (/(?:刚提|刚刚|刚才|刚发|刚合|just\s+now)/iu.test(text)) {
    windowStartMs = refTsMs - 6 * 3_600_000
    windowEndMs = refTsMs + 30 * 60_000
  } else if (/(?:昨天|昨日|yesterday)/iu.test(text)) {
    windowStartMs = refTsMs - 48 * 3_600_000
    windowEndMs = refTsMs - 8 * 3_600_000
  } else if (/(?:今天|上午|下午|早些时候|today)/iu.test(text)) {
    windowStartMs = refTsMs - 20 * 3_600_000
    windowEndMs = refTsMs + 2 * 3_600_000
  }

  // Strip `[SpeakerName]` transcript headers and `@Addressee` tags so only true deictic
  // third-party/first-person artifact authors ("老张刚提的", "我刚提的") are extracted as `referencedActorIds`!
  const bodyForAuthorScan = text
    .replace(/\[[^\]]+\]/gu, ' ')
    .replace(/@[\u4e00-\u9fa5A-Za-z0-9_.-]+/gu, ' ')
  const mentions = identity.scanText(bodyForAuthorScan, opts)
  return {
    expectedKinds,
    windowStartMs,
    windowEndMs,
    referencedActorIds: mentions.map((m) => ({
      personId: m.personId,
      confidence: m.confidence,
      ambiguous: m.ambiguous,
    })),
    rareIds: extractRareIdentifiers(text, opts.identifierPatterns),
    concepts: extractMatchedConcepts(text, opts.conceptGroups),
    specificTokens: extractSpecificTokens(text, opts.conceptGroups),
    isForwardPromise: FORWARD_PROMISE_RE.test(text),
  }
}
