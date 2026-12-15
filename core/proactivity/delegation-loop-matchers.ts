import { hasExternalReceiptProof, type ExternalVerificationReceipt } from '../storage/delegation-store.ts'
import type { UnifiedLoopLedger, UnifiedLoopRecord } from './unified-loops.ts'

export interface ResolveCrossSourceLoopsInput {
  owner: string
  artifactRef?: string | null
  receipt: ExternalVerificationReceipt
  entityKeys?: readonly string[]
  correlationTokens?: readonly string[]
  nowMs?: number
}

interface StructuredForgeRef {
  org?: string
  repo?: string
  kind: 'pr' | 'issue' | 'any'
  number: string
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isPureDigits(raw: string): boolean {
  return /^\d+$/u.test(raw)
}

function classifyHashPrefix(prefix: string): 'pr' | 'issue' | 'prose_ignore' | 'repo' {
  if (/^(?:prs?|pulls?|mrs?)$/u.test(prefix)) return 'pr'
  if (/^(?:issues?|bugs?|tickets?)$/u.test(prefix)) return 'issue'
  if (
    /^(?:priority|items?|steps?|rank|phase|part|no|num|number|tasks?|week|day|round|attempt|retry|option|choice|question|rule|line|row|col|column|page|slide|chapter|section|point|goal|tier|level|sev|severity|p[0-4])$/u.test(
      prefix,
    )
  ) {
    return 'prose_ignore'
  }
  return /[a-z]/u.test(prefix) && prefix.length >= 2 ? 'repo' : 'prose_ignore'
}

function isPlausibleOrgRepoPair(org: string, repo: string): boolean {
  if (!org || !repo || isPureDigits(org) || isPureDigits(repo) || org.length < 2 || repo.length < 2) return false
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|swift|sql|yaml|yml|html|css)$/iu.test(repo)) return false
  if (
    /^(?:ci\/cd|ui\/ux|and\/or|read\/write|input\/output|client\/server|true\/false|yes\/no|tcp\/ip|http\/https|dev\/prod|qa\/prod|staging\/prod)$/u.test(
      `${org}/${repo}`,
    )
  ) {
    return false
  }
  return !/^(?:ref|https?|feature|bugfix|hotfix|chore|src|docs|tests?)$/u.test(org)
}

function normalizeArtifactKeywordKind(rawKw: string): 'pr' | 'issue' {
  const kw = rawKw.trim().toLowerCase().replace(/\s+/gu, ' ')
  if (kw.startsWith('pr') || kw.startsWith('pull') || kw.startsWith('mr') || kw.startsWith('merge')) {
    return 'pr'
  }
  return 'issue'
}

function extractNonForgeStructuredTokens(raw: string, out: Set<string>): void {
  const text = raw.trim()
  if (!text) return
  for (const m of text.matchAll(/\buid:([^\s,;)"']+)/giu)) {
    const uid = m[1]!.toLowerCase()
    out.add(`uid:${uid}`)
  }
  for (const m of text.matchAll(/\b(cal|calendar|event|meeting|thread|msg|mail):([a-z0-9_@.-]{3,})\b/giu)) {
    const [kind, val] = [m[1]!.toLowerCase(), m[2]!.toLowerCase()]
    out.add(`${kind}:${val}`)
    if (kind === 'cal' || kind === 'calendar') {
      out.add(`cal:${val}`)
      out.add(`calendar:${val}`)
    }
  }
}

function extractForgeRefsFromSingleText(
  raw: string,
  exactField: boolean,
  outRefs: StructuredForgeRef[],
  outRepoContexts: Array<{ org?: string; repo: string }>,
): boolean {
  const text = raw.trim()
  if (!text) return false
  let foundForgeSyntax = false
  const pushRef = (ref: StructuredForgeRef) => {
    foundForgeSyntax = true
    outRefs.push(ref)
    if (ref.repo) outRepoContexts.push({ ...(ref.org ? { org: ref.org } : {}), repo: ref.repo })
  }

  for (const m of text.matchAll(
    /(?:https?:\/\/[^/\s]+\/(?:api\/v\d+\/repos\/)?|git@[^:\s]+:)([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/(pull|pulls|issues|merge_requests)\/(\d+)\b/giu,
  )) {
    const [org, repo, seg, num] = [m[1]!.toLowerCase(), m[2]!.toLowerCase(), m[3]!.toLowerCase(), m[4]!]
    pushRef({ org, repo, kind: seg === 'issues' ? 'issue' : 'pr', number: num })
  }

  const scrubbed = text
    .replace(/(?:https?:\/\/|git@)[^\s,;)"']+/giu, ' ')
    .replace(/\bref:[^\s,;)"']+/giu, ' ')

  if (exactField) {
    const prefixedRepo = /^(?:(?:repo|project|forge|git):)?([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/iu.exec(scrubbed.trim())
    if (prefixedRepo) {
      const [org, repo] = [prefixedRepo[1]!.toLowerCase(), prefixedRepo[2]!.toLowerCase()]
      if (isPlausibleOrgRepoPair(org, repo)) outRepoContexts.push({ org, repo })
    }
  }

  for (const m of scrubbed.matchAll(/\[([a-z0-9_.-]+)\/([a-z0-9_.-]+)\]|\b(?:repo|project|forge):([a-z0-9_.-]+)\/([a-z0-9_.-]+)\b/giu)) {
    const org = (m[1] ?? m[3] ?? '').toLowerCase()
    const repo = (m[2] ?? m[4] ?? '').toLowerCase()
    if (isPlausibleOrgRepoPair(org, repo)) outRepoContexts.push({ org, repo })
  }

  for (const m of scrubbed.matchAll(
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:([a-z0-9_.-]+)\/([a-z0-9_.-]+))?#(\d+)\b/giu,
  )) {
    const org = m[1]?.toLowerCase()
    const repo = m[2]?.toLowerCase()
    const num = m[3]!
    pushRef({ ...(org && repo ? { org, repo } : {}), kind: 'issue', number: num })
  }

  for (const m of scrubbed.matchAll(
    /\b([a-z0-9_.-]+)\/([a-z0-9_.-]+)\s*(?::|-|—)?\s*(pull\s+requests?|prs?|pulls?|merge\s+requests?|mrs?|issues?|tickets?|bugs?)\s*(?:#\s*|[-:/]\s*|\s+)(\d+)\b/giu,
  )) {
    const [org, repo, kw, num] = [m[1]!.toLowerCase(), m[2]!.toLowerCase(), m[3]!, m[4]!]
    if (isPlausibleOrgRepoPair(org, repo)) {
      pushRef({ org, repo, kind: normalizeArtifactKeywordKind(kw), number: num })
    }
  }

  for (const m of scrubbed.matchAll(
    /\b(pull\s+requests?|prs?|pulls?|merge\s+requests?|mrs?|issues?|tickets?|bugs?)\s*(?:#\s*|[-:/]\s*|\s+)(\d+)\s+(?:in|on|of)\s+([a-z0-9_.-]+)\/([a-z0-9_.-]+)\b/giu,
  )) {
    const [kw, num, org, repo] = [m[1]!, m[2]!, m[3]!.toLowerCase(), m[4]!.toLowerCase()]
    if (isPlausibleOrgRepoPair(org, repo)) {
      pushRef({ org, repo, kind: normalizeArtifactKeywordKind(kw), number: num })
    }
  }

  for (const m of scrubbed.matchAll(/\b([a-z0-9_.-]+)\/([a-z0-9_.-]+)#(\d+)\b/giu)) {
    const [org, repo, num] = [m[1]!.toLowerCase(), m[2]!.toLowerCase(), m[3]!]
    if (isPlausibleOrgRepoPair(org, repo)) {
      pushRef({ org, repo, kind: 'any', number: num })
    }
  }

  for (const m of scrubbed.matchAll(/(?<![a-z0-9_./-])([a-z0-9_.-]+)#(\d+)\b/giu)) {
    const [prefix, num] = [m[1]!.toLowerCase(), m[2]!]
    const cls = classifyHashPrefix(prefix)
    if (cls === 'pr') pushRef({ kind: 'pr', number: num })
    else if (cls === 'issue') pushRef({ kind: 'issue', number: num })
    else if (cls === 'repo') pushRef({ repo: prefix, kind: 'any', number: num })
  }

  for (const m of scrubbed.matchAll(/\b(?:pull\s+requests?|merge\s+requests?|prs?|mrs?)\s*(?:#\s*(\d+)|[-:/]\s*(\d+)|\s+(\d+))\b/giu)) {
    const num = (m[1] ?? m[2] ?? m[3])!
    pushRef({ kind: 'pr', number: num })
  }
  for (const m of scrubbed.matchAll(/\bpulls?\s*(?:#\s*(\d+)|[-:/]\s*(\d+))\b/giu)) {
    const num = (m[1] ?? m[2])!
    pushRef({ kind: 'pr', number: num })
  }
  for (const m of scrubbed.matchAll(/\b(?:issues?|tickets?|bugs?)\s*(?:#\s*(\d+)|[-:/]\s*(\d+)|\s+(\d+))\b/giu)) {
    const num = (m[1] ?? m[2] ?? m[3])!
    pushRef({ kind: 'issue', number: num })
  }

  return foundForgeSyntax
}

function finalizeScopedForgeRefs(
  rawRefs: readonly StructuredForgeRef[],
  repoContexts: readonly { org?: string; repo: string }[],
): StructuredForgeRef[] {
  const uniqueRepos = new Map<string, { org?: string; repo: string }>()
  for (const ctx of repoContexts) {
    const prev = uniqueRepos.get(ctx.repo)
    if (!prev || (!prev.org && ctx.org)) uniqueRepos.set(ctx.repo, ctx)
  }
  const singleRepo = uniqueRepos.size === 1 ? [...uniqueRepos.values()][0] : undefined
  const deduped = new Map<string, StructuredForgeRef>()
  for (const ref of rawRefs) {
    const hasSpecificSameNumAndKind =
      !ref.repo
      && rawRefs.some(
        (other) =>
          Boolean(other.repo)
          && other.number === ref.number
          && (other.kind === ref.kind || ref.kind === 'any' || other.kind === 'any'),
      )
    if (hasSpecificSameNumAndKind) continue
    const enriched: StructuredForgeRef =
      !ref.repo && singleRepo
        ? { ...(singleRepo.org ? { org: singleRepo.org } : {}), repo: singleRepo.repo, kind: ref.kind, number: ref.number }
        : ref
    const key = `${enriched.org ?? ''}\0${enriched.repo ?? ''}\0${enriched.kind}\0${enriched.number}`
    deduped.set(key, enriched)
  }
  return [...deduped.values()]
}

function loopHasCorroboratingRepo(
  receiptRef: StructuredForgeRef,
  loopCorroborationHaystack: string,
  loopRepoContexts: readonly { org?: string; repo: string }[],
): boolean {
  const repo = receiptRef.repo?.toLowerCase()
  if (!repo) return true
  if (loopRepoContexts.some(ctx => ctx.repo !== repo || (receiptRef.org && ctx.org && ctx.org !== receiptRef.org))) {
    return false
  }
  if (loopRepoContexts.some(ctx => ctx.repo === repo && (!receiptRef.org || !ctx.org || ctx.org === receiptRef.org))) {
    return true
  }
  const variants = new Set([repo, repo.replace(/-/gu, '_'), repo.replace(/_/gu, '-')])
  for (const v of variants) {
    if (new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(v)}(?=$|[^a-z0-9])`, 'iu').test(loopCorroborationHaystack)) {
      return true
    }
  }
  return false
}

function forgeRefsMatch(
  receiptRef: StructuredForgeRef,
  loopRef: StructuredForgeRef,
  loopCorroborationHaystack: string,
  loopRepoContexts: readonly { org?: string; repo: string }[],
): boolean {
  if (!receiptRef.repo || receiptRef.number !== loopRef.number) return false
  if (receiptRef.repo && loopRef.repo) {
    if (receiptRef.repo !== loopRef.repo) return false
    if (receiptRef.org && loopRef.org && receiptRef.org !== loopRef.org) return false
  } else if (receiptRef.repo && !loopRef.repo) {
    if (!loopHasCorroboratingRepo(receiptRef, loopCorroborationHaystack, loopRepoContexts)) return false
  }
  if (receiptRef.kind !== 'any' && loopRef.kind !== 'any' && receiptRef.kind !== loopRef.kind) {
    return false
  }
  if (!loopRef.repo && loopRef.kind === 'any') return false
  return true
}

function collectDetailStrings(value: unknown): string[] {
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(s => s.trim())
}

function isReceiptKey(value: string): boolean {
  return !isPureDigits(value) && !/^ref:[^/]+\/[^/]+\/(?:conversation|participant)\//iu.test(value)
}

function isNonResolvableLoop(loop: UnifiedLoopRecord): boolean {
  // Structured obligations own their completion contract (account, version, due time, etc.).
  return loop.kind === 'obligation' || loop.originSource === 'obligations' || Boolean(loop.metadata.accountId)
    || loop.state === 'done' || loop.state === 'ignored' || loop.closedAt != null
}

export function resolveCrossSourceLoopsFlow(
  openLoops: UnifiedLoopLedger,
  input: ResolveCrossSourceLoopsInput,
  now: number,
): string[] {
  if (!hasExternalReceiptProof(input.receipt)) return []
  const effectiveArtifactRef = input.artifactRef ?? input.receipt.artifactRef ?? null
  const details = input.receipt.details ?? {}
  const explicitCorrelations = [
    ...(input.correlationTokens ?? []),
    ...collectDetailStrings(details.correlatesWith),
    ...collectDetailStrings(details.correlationTokens),
  ]
  const explicitEntities = [...(input.entityKeys ?? []), ...collectDetailStrings(details.entityKeys)]
  const exactKeys = new Set<string>()
  const structuredTokens = new Set<string>()
  const rawReceiptForgeRefs: StructuredForgeRef[] = []
  const receiptRepoContexts: Array<{ org?: string; repo: string }> = []

  for (const candidate of [
    effectiveArtifactRef, input.receipt.artifactRef ?? null, input.receipt.externalId ?? null,
    ...explicitEntities,
  ]) {
    if (!candidate || !candidate.trim()) continue
    const clean = candidate.trim()
    if (!isReceiptKey(clean)) continue
    exactKeys.add(clean)
    extractNonForgeStructuredTokens(clean, structuredTokens)
    extractForgeRefsFromSingleText(clean, true, rawReceiptForgeRefs, receiptRepoContexts)
  }
  // Correlation text is a hint. Only typed IDs may corroborate a receipt.
  for (const corr of explicitCorrelations) {
    if (!corr.trim() || !isReceiptKey(corr.trim())) continue
    extractNonForgeStructuredTokens(corr, structuredTokens)
    extractForgeRefsFromSingleText(corr, false, rawReceiptForgeRefs, receiptRepoContexts)
  }
  const receiptForgeRefs = finalizeScopedForgeRefs(rawReceiptForgeRefs, receiptRepoContexts)
  if (
    exactKeys.size === 0
    && structuredTokens.size === 0
    && receiptForgeRefs.length === 0
  ) {
    return []
  }

  const candidates = openLoops.listUnifiedLoops(input.owner, { includeSuperseded: true }).filter(loop => !isNonResolvableLoop(loop))
  const resolvedIds: string[] = []
  for (const loop of candidates) {
    const linkedKeys = openLoops.directEntityKeys(loop.loopId)
    const metaKeys = collectDetailStrings(loop.metadata?.entityKeys)
    const metaRepoHints = [
      ...collectDetailStrings(loop.metadata?.repo),
      ...collectDetailStrings(loop.metadata?.repository),
      ...collectDetailStrings(loop.metadata?.project),
      ...collectDetailStrings(loop.metadata?.scopeKey),
      ...collectDetailStrings(loop.metadata?.stream),
    ]
    const loopExactRefs = [
      loop.entityKey, ...linkedKeys, ...metaKeys, loop.sourceRef,
      loop.dedupeKey, loop.originId,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())

    let matched = loopExactRefs.some(ref => isReceiptKey(ref) && exactKeys.has(ref))
    // A different explicit target cannot be rescued by words in the title.
    if (!matched && metaKeys.length) continue
    if (!matched && structuredTokens.size > 0) {
      const loopTokens = new Set<string>()
      for (const textField of [...loopExactRefs, loop.title, loop.summary ?? '']) {
        if (textField) extractNonForgeStructuredTokens(textField, loopTokens)
      }
      for (const tok of loopTokens) {
        if (structuredTokens.has(tok)) { matched = true; break }
      }
    }
    if (!matched && receiptForgeRefs.length > 0) {
      const rawLoopForgeRefs: StructuredForgeRef[] = []
      const loopRepoContexts: Array<{ org?: string; repo: string }> = []
      for (const refField of [...loopExactRefs, ...metaRepoHints]) {
        extractForgeRefsFromSingleText(refField, true, rawLoopForgeRefs, loopRepoContexts)
      }
      for (const proseField of [loop.title, loop.summary ?? '']) {
        if (proseField) extractForgeRefsFromSingleText(proseField, false, rawLoopForgeRefs, loopRepoContexts)
      }
      const loopForgeRefs = finalizeScopedForgeRefs(rawLoopForgeRefs, loopRepoContexts)
      const loopCorroborationHaystack = [...loopExactRefs, ...metaRepoHints, loop.title, loop.summary ?? ''].join(' \n ').toLowerCase()
      for (const rRef of receiptForgeRefs) {
        if (loopForgeRefs.some(lRef => forgeRefsMatch(rRef, lRef, loopCorroborationHaystack, loopRepoContexts))) {
          matched = true
          break
        }
      }
    }
    if (!matched) continue

    openLoops.upsertRecord({
      loopId: loop.loopId, owner: loop.owner, stream: loop.stream, dedupeKey: loop.dedupeKey,
      state: 'done', unifiedState: 'done', kind: loop.kind, direction: loop.direction,
      title: loop.title, summary: loop.summary, dueAt: loop.dueAt, slaDueAt: loop.slaDueAt,
      sourceRef: loop.sourceRef, counterparty: loop.counterparty,
      resolution: `cross_source_verified:${input.receipt.proofKind}`,
      entityKey: loop.entityKey, originSource: loop.originSource, originId: loop.originId,
      metadata: {
        ...loop.metadata,
        ...(loop.kind === 'candidate' || loop.originSource === 'funnel_candidates' ? { candidateState: 'done' } : {}),
        crossSourceResolution: {
          proofKind: input.receipt.proofKind,
          ...(input.receipt.externalId !== undefined ? { externalId: input.receipt.externalId } : {}),
          artifactRef: effectiveArtifactRef,
          verifiedAt: input.receipt.verifiedAt,
        },
      },
      nowMs: now,
    })
    resolvedIds.push(loop.loopId)
  }
  return resolvedIds
}
