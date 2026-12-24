import type { ChatItem, ChatLine, ChatVerdict } from '../derive/chat-intake.ts'
import type { EvidenceQuoteCitation } from '../contracts/plan-to-nine.ts'
import { validateProposedDeadlineIso, verifyEvidenceQuotes, type Answer, type Question } from './decision.ts'
import type { Candidates } from './work.ts'

/**
 * D1/D2 Typed Rubric for task progress & completion.
 * Semantic completion vs plan/negation/uncertainty/third-party report is decided exclusively
 * by this rubric (zero hardcoded prose phrase tables in code).
 */
export const progressQuestion: Question = {
  type: 'choice', quoteFor: ['done', 'progress', 'rescheduled'],
  instructions:
    'For the one open task selected by same_matter, classify only this speaker’s actual update. ' +
    'Treat quoted requests, negation, questions, uncertainty ("maybe"/"thought I sent"), future plans, ' +
    'partial progress (<100%), third-party reports, handoffs to another person, email signatures, or ' +
    'ambiguous matches as unrelated. A plain “发你了” completes only a single pending delivery.',
  criteria: {
    done:
      'The responsible speaker definitively reports that they already completed or delivered this task ' +
      'with no remaining blocker, caveat, or future conditional. When the task is a question put to the speaker, ' +
      'the actual answer completes it; an acknowledgement or a promise to answer does not.',
    progress: 'They reported concrete partial progress, handoff, or active review while the task remains open.',
    rescheduled: 'They stated a new definite deadline or rescheduled time for this task.',
    unrelated: 'No clear update for exactly one open task, or tentative/questioning/quoted/third-party.',
  },
}

function extractLexicalTokens(raw: string): Set<string> {
  const normalized = raw.normalize('NFKC').toLowerCase()
  const tokens = new Set<string>()
  for (const [word] of normalized.matchAll(/[\p{Script=Han}]{2,}|[a-z0-9][-a-z0-9]{2,}/gu)) {
    if (!/\p{Script=Han}/u.test(word)) {
      tokens.add(word)
      continue
    }
    for (let j = 1; j < word.length; j += 1) {
      tokens.add(word.slice(j - 1, j + 1))
    }
  }
  return tokens
}

/**
 * Pure IDF-weighted lexical overlap score for candidate nomination ordering & disambiguation
 * (zero hardcoded phrase tables; tokens shared across all competing candidates receive IDF = 0).
 */
export function subjectMatchScore(text: string, conclusion: string, peers?: readonly string[]): number {
  const textTokens = extractLexicalTokens(text)
  const labelTokens = extractLexicalTokens(conclusion)
  if (!textTokens.size || !labelTokens.size) return 0

  let df: Map<string, number> | undefined
  const peerCount = peers?.length ?? 0
  if (peers && peerCount > 1) {
    df = new Map<string, number>()
    for (const peer of peers) {
      for (const token of extractLexicalTokens(peer)) {
        df.set(token, (df.get(token) ?? 0) + 1)
      }
    }
  }

  let score = 0
  for (const token of textTokens) {
    if (!labelTokens.has(token)) continue
    if (df && peerCount > 1) {
      const freq = df.get(token) ?? 1
      // Tokens appearing in EVERY competing candidate carry zero discriminative information.
      if (freq >= peerCount) continue
      score += 1 / freq
    } else {
      score += 1
    }
  }
  return score
}

/**
 * Lexical overlap helper for candidate nomination ordering only (never decides semantic completion).
 */
export function namesSubject(text: string, conclusion: string, peers?: readonly string[]): boolean {
  return subjectMatchScore(text, conclusion, peers) > 0
}

// Structural disambiguation only: explicit replyTo, single candidate, or unique highest IDF lexical match.
function namesOnly(line: ChatLine, target: ChatItem, choices: ChatItem[]): boolean {
  if (line.replyTo) return line.replyTo === target.anchor
  if (choices.length === 1) return true
  const peerTitles = choices.map(i => i.data.conclusion)
  const scored = choices.map(item => ({
    item,
    score: subjectMatchScore(line.text, item.data.conclusion, peerTitles),
  }))
  const best = Math.max(...scored.map(s => s.score))
  if (best <= 0) return false
  const winners = scored.filter(s => s.score === best)
  return winners.length === 1 && winners[0]!.item === target
}

/**
 * Retained for backwards compatibility with `core/reading/evidence.ts` echo bypass.
 * Performs ONLY objective structural checks (non-empty, non-question text) —
 * semantic completion is judged exclusively by `progressQuestion` (`D1`/`D2`).
 */
export function completed(raw: string): boolean {
  const text = raw.normalize('NFKC').trim()
  if (!text || text.length > 240) return false
  return !/[?？]\s*$/u.test(text)
}

export function progressAction(
  line: ChatLine,
  answer: Answer | undefined,
  ref: Candidates[number] | undefined,
  open: ChatItem[],
  opts: { readonly proposedDueAt?: string | null; readonly citations?: readonly EvidenceQuoteCitation[] } = {},
): ChatVerdict | undefined {
  if (answer?.type !== 'choice' || !ref?.item || (line.authorKind && line.authorKind !== 'human') || line.isCardFallback) {
    return
  }
  const kind = answer.choice
  if (kind !== 'done' && kind !== 'progress' && kind !== 'rescheduled') return
  // Major #18 (M10): Require non-empty, same-item, exact literal verbatim quote citation before resolving/updating!
  const citations = answer.citations?.length ? answer.citations : opts.citations
  if (!citations || citations.length === 0) return
  if (!citations.every(c => c.itemId === line.id)) return
  if (!verifyEvidenceQuotes([{ itemId: line.id, sourceRef: line.id, text: line.text, trusted: true }], citations).valid) {
    return
  }
  const verifiedQuote = citations[0]!.quote
  const choices = open.filter(i =>
    i.data.state !== 'done'
    && i.data.category !== 'life'
    && i.data.pendingSince < line.at
    && (line.own
      ? i.data.direction === 'owe_other'
      : i.peer === line.author
        && (i.data.direction === 'owed_by_other' || (kind === 'rescheduled' && i.data.category === 'request' && Boolean(i.data.dueAt)))),
  )
  const target = choices.find(i => i.data.id === ref.item && i.anchor === ref.event)
  const text = line.text.trim()
  if (!target || !text || text.length > 240 || !namesOnly(line, target, choices)) return
  // Major #15 fix: When rescheduled, validate any rubric-proposed ISO timestamp via host validator.
  const validatedDue = kind === 'rescheduled' && opts.proposedDueAt
    ? validateProposedDeadlineIso(opts.proposedDueAt, line.at).validIso
    : null
  return {
    kind: kind === 'done' ? 'resolution' : !line.own && target.data.direction === 'owe_other' ? 'request' : 'commitment',
    progress: kind,
    anchor: line.id,
    counterparty: target.peer,
    refersTo: target.data.id,
    quote: verifiedQuote,
    summary: verifiedQuote.slice(0, 80),
    dueAt: validatedDue,
    confidence: 'high',
    urgency: target.urgency,
  }
}
