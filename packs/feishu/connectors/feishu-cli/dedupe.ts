import {
  type Block,
  type Change,
  instantSchema,
  parseRef,
  plainText,
  type Ref,
  type SourceHooks,
} from '../../../../core/sdk/index.ts'
import { createHash } from 'node:crypto'
import { chatID } from '../../adapters/lark-read-fields.ts'

const numericChatId = /^[1-9]\d*$/u

export type StreamAliasMap = ReadonlyMap<Ref, Ref>

export interface MessageFingerprint {
  second: number
  kind: Change['kind']
  contentKind: Block['type']
  textDigest: string
}

export interface CrossSpaceMatch {
  canonicalStream: Ref
  nativeId: Ref
  officialId: Ref
  second: number
  textDigest: string
  basis: 'confirmed-stream-second-digest-1to1'
}

export interface CrossSpaceReconciliation {
  matches: CrossSpaceMatch[]
  uniqueOfficial: Change[]
  ambiguousOfficial: Change[]
  unmappedOfficial: Change[]
}

export interface AtMeCoverageDiff {
  window: { from: string, to: string }
  nativeCount: number
  officialCount: number
  delta: number
  hasGap: boolean
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function countIds(changes: readonly Change[]): Map<Ref, number> {
  const counts = new Map<Ref, number>()
  for (const change of changes) {
    counts.set(change.id, (counts.get(change.id) ?? 0) + 1)
  }
  return counts
}

function resolveConfirmedStream(officialStream: Ref, confirmedAliases: StreamAliasMap): Ref | null {
  const canonical = confirmedAliases.get(officialStream)
  if (!canonical) return null
  try {
    const source = parseRef(officialStream)
    const target = parseRef(canonical)
    if (
      source.kind !== 'conversation' ||
      target.kind !== 'conversation' ||
      source.platform !== target.platform ||
      source.tenant !== target.tenant ||
      !chatID.safeParse(source.nativeId).success ||
      !numericChatId.test(target.nativeId)
    ) {
      return null
    }
    return canonical
  } catch {
    return null
  }
}

function fingerprintKey(stream: Ref, fp: MessageFingerprint): string {
  return JSON.stringify([stream, fp.second, fp.kind, fp.contentKind, fp.textDigest])
}

export function messageFingerprint(change: Change): MessageFingerprint | null {
  if (change.kind === 'message.recalled' || !change.content) return null
  const primary = change.content.blocks[0]
  if (!primary) return null
  const ms = Date.parse(change.occurredAt)
  if (!Number.isFinite(ms)) return null
  const text = plainText(change.content).trim()
  if (!text) return null
  return {
    second: Math.floor(ms / 1000),
    kind: change.kind,
    contentKind: primary.type,
    textDigest: sha256(text),
  }
}

export function reconcileCrossSpace(
  nativeChanges: readonly Change[],
  officialChanges: readonly Change[],
  confirmedAliases: StreamAliasMap,
  options: { toleranceMs?: number } = {},
): CrossSpaceReconciliation {
  const toleranceMs = Math.max(0, options.toleranceMs ?? 0)
  const nativeIds = countIds(nativeChanges)
  const officialIds = countIds(officialChanges)
  const nativeGroups = new Map<string, Change[]>()
  const officialGroups = new Map<string, Change[]>()
  const excludedKeys = new Set<string>()
  const nativeWindowEntries: Array<{ stream: Ref, ms: number, fp: MessageFingerprint, change: Change }> = []

  for (const change of nativeChanges) {
    const fp = messageFingerprint(change)
    if (!fp) continue
    const key = fingerprintKey(change.stream, fp)
    if ((nativeIds.get(change.id) ?? 0) > 1) {
      excludedKeys.add(key)
      continue
    }
    const ms = Date.parse(change.occurredAt)
    if (Number.isFinite(ms)) {
      nativeWindowEntries.push({ stream: change.stream, ms, fp, change })
    }
    const group = nativeGroups.get(key)
    if (group) group.push(change)
    else nativeGroups.set(key, [change])
  }

  interface MappedEntry {
    change: Change
    canonicalStream: Ref
    fp: MessageFingerprint | null
    key: string | null
  }

  const mapped: MappedEntry[] = []
  const unmappedOfficial: Change[] = []

  for (const change of officialChanges) {
    const canonicalStream = resolveConfirmedStream(change.stream, confirmedAliases)
    if (!canonicalStream) {
      unmappedOfficial.push(change)
      continue
    }
    const fp = messageFingerprint(change)
    const key = fp ? fingerprintKey(canonicalStream, fp) : null
    if (key !== null) {
      if ((officialIds.get(change.id) ?? 0) > 1) {
        excludedKeys.add(key)
      } else {
        const group = officialGroups.get(key)
        if (group) group.push(change)
        else officialGroups.set(key, [change])
      }
    }
    mapped.push({ change, canonicalStream, fp, key })
  }

  const matches: CrossSpaceMatch[] = []
  const uniqueOfficial: Change[] = []
  const ambiguousOfficial: Change[] = []

  for (const entry of mapped) {
    const hasOfficialIdCollision = (officialIds.get(entry.change.id) ?? 0) > 1
    if (entry.fp === null || entry.key === null) {
      if (hasOfficialIdCollision) ambiguousOfficial.push(entry.change)
      else uniqueOfficial.push(entry.change)
      continue
    }
    if (hasOfficialIdCollision || excludedKeys.has(entry.key)) {
      ambiguousOfficial.push(entry.change)
      continue
    }
    const nativeGroup = nativeGroups.get(entry.key) ?? []
    const officialGroup = officialGroups.get(entry.key) ?? []
    if (nativeGroup.length === 1 && officialGroup.length === 1) {
      const nativeMatch = nativeGroup[0]!
      matches.push({
        canonicalStream: entry.canonicalStream,
        nativeId: nativeMatch.id,
        officialId: entry.change.id,
        second: entry.fp.second,
        textDigest: entry.fp.textDigest,
        basis: 'confirmed-stream-second-digest-1to1',
      })
      continue
    }
    if (nativeGroup.length === 0) {
      if (toleranceMs > 0) {
        const officialMs = Date.parse(entry.change.occurredAt)
        const windowMatches = Number.isFinite(officialMs)
          ? nativeWindowEntries.filter(n =>
              n.stream === entry.canonicalStream
              && n.fp.kind === entry.fp!.kind
              && n.fp.contentKind === entry.fp!.contentKind
              && n.fp.textDigest === entry.fp!.textDigest
              && Math.abs(n.ms - officialMs) <= toleranceMs)
          : []
        if (windowMatches.length === 1 && officialGroup.length === 1) {
          const nativeMatch = windowMatches[0]!.change
          matches.push({
            canonicalStream: entry.canonicalStream,
            nativeId: nativeMatch.id,
            officialId: entry.change.id,
            second: entry.fp.second,
            textDigest: entry.fp.textDigest,
            basis: 'confirmed-stream-second-digest-1to1',
          })
          continue
        }
        if (windowMatches.length > 1) {
          ambiguousOfficial.push(entry.change)
          continue
        }
      }
      uniqueOfficial.push(entry.change)
      continue
    }
    ambiguousOfficial.push(entry.change)
  }

  return { matches, uniqueOfficial, ambiguousOfficial, unmappedOfficial }
}

export interface BidirectionalStreamAliases {
  ocToNumeric: Map<Ref, Ref>
  numericToOc: Map<Ref, Ref>
}

export interface StreamAliasFingerprint {
  stream: Ref
  canonicalStream: Ref
  pairedStream: Ref | null
  fingerprint: string
}

export interface StreamAliasCandidate {
  officialStream: Ref
  numericStream: Ref
  matchedFingerprints: number
  sampleDigests: string[]
}

export interface PreIngestReconciliation {
  toIngest: Array<{ change: Change, canonicalStream: Ref }>
  skippedDuplicates: CrossSpaceMatch[]
  reconciliation: CrossSpaceReconciliation
}

function isOfficialToNumericPair(officialStream: Ref, numericStream: Ref): boolean {
  try {
    const source = parseRef(officialStream)
    const target = parseRef(numericStream)
    return (
      source.kind === 'conversation' &&
      target.kind === 'conversation' &&
      source.platform === target.platform &&
      source.tenant === target.tenant &&
      chatID.safeParse(source.nativeId).success &&
      numericChatId.test(target.nativeId)
    )
  } catch {
    return false
  }
}

export function buildBidirectionalStreamAliases(confirmedAliases: StreamAliasMap): BidirectionalStreamAliases {
  const ocToNumeric = new Map<Ref, Ref>()
  const numericToOc = new Map<Ref, Ref>()
  for (const [left, right] of confirmedAliases) {
    if (isOfficialToNumericPair(left, right)) {
      ocToNumeric.set(left, right)
      numericToOc.set(right, left)
    } else if (isOfficialToNumericPair(right, left)) {
      ocToNumeric.set(right, left)
      numericToOc.set(left, right)
    }
  }
  return { ocToNumeric, numericToOc }
}

export function resolveBidirectionalStreamAlias(
  stream: Ref,
  confirmedAliases: StreamAliasMap,
): { canonicalStream: Ref, pairedStream: Ref | null, direction: 'oc_to_numeric' | 'numeric_to_oc' | 'unmapped' } {
  const index = buildBidirectionalStreamAliases(confirmedAliases)
  const numeric = index.ocToNumeric.get(stream)
  if (numeric) return { canonicalStream: numeric, pairedStream: numeric, direction: 'oc_to_numeric' }
  const oc = index.numericToOc.get(stream)
  if (oc) return { canonicalStream: stream, pairedStream: oc, direction: 'numeric_to_oc' }
  return { canonicalStream: stream, pairedStream: null, direction: 'unmapped' }
}

export function streamAliasFingerprint(
  stream: Ref,
  confirmedAliases: StreamAliasMap = new Map(),
): StreamAliasFingerprint {
  const resolved = resolveBidirectionalStreamAlias(stream, confirmedAliases)
  const pair = resolved.pairedStream
    ? [stream, resolved.pairedStream].sort()
    : [resolved.canonicalStream]
  return {
    stream,
    canonicalStream: resolved.canonicalStream,
    pairedStream: resolved.pairedStream,
    fingerprint: sha256(JSON.stringify(pair)),
  }
}

export function fingerprintStreamCandidates(
  nativeChanges: readonly Change[],
  officialChanges: readonly Change[],
): StreamAliasCandidate[] {
  const nativeBySig = new Map<string, Set<Ref>>()
  for (const change of nativeChanges) {
    try {
      const parts = parseRef(change.stream)
      if (parts.kind !== 'conversation' || !numericChatId.test(parts.nativeId)) continue
      const fp = messageFingerprint(change)
      if (!fp) continue
      const sig = JSON.stringify([parts.platform, parts.tenant, fp.second, fp.kind, fp.contentKind, fp.textDigest])
      const set = nativeBySig.get(sig) ?? new Set<Ref>()
      set.add(change.stream)
      nativeBySig.set(sig, set)
    } catch {
      continue
    }
  }

  const pairCounts = new Map<string, { officialStream: Ref, numericStream: Ref, digests: Set<string> }>()
  for (const change of officialChanges) {
    try {
      const parts = parseRef(change.stream)
      if (parts.kind !== 'conversation' || !chatID.safeParse(parts.nativeId).success) continue
      const fp = messageFingerprint(change)
      if (!fp) continue
      const sig = JSON.stringify([parts.platform, parts.tenant, fp.second, fp.kind, fp.contentKind, fp.textDigest])
      const matchedStreams = nativeBySig.get(sig)
      if (!matchedStreams || matchedStreams.size !== 1) continue
      const numericStream = [...matchedStreams][0]!
      const pairKey = `${change.stream}\0${numericStream}`
      const entry = pairCounts.get(pairKey) ?? { officialStream: change.stream, numericStream, digests: new Set<string>() }
      entry.digests.add(fp.textDigest)
      pairCounts.set(pairKey, entry)
    } catch {
      continue
    }
  }

  return [...pairCounts.values()]
    .map(entry => ({
      officialStream: entry.officialStream,
      numericStream: entry.numericStream,
      matchedFingerprints: entry.digests.size,
      sampleDigests: [...entry.digests].slice(0, 5),
    }))
    .sort((a, b) => b.matchedFingerprints - a.matchedFingerprints || a.officialStream.localeCompare(b.officialStream))
}

export function reconcileBeforeIngest(
  nativeChanges: readonly Change[],
  incomingChanges: readonly Change[],
  confirmedAliases: StreamAliasMap,
  options: { toleranceMs?: number } = {},
): PreIngestReconciliation {
  const { ocToNumeric } = buildBidirectionalStreamAliases(confirmedAliases)
  const reconciliation = reconcileCrossSpace(nativeChanges, incomingChanges, ocToNumeric, options)
  const matchedOfficialIds = new Set(reconciliation.matches.map(m => m.officialId))
  const toIngest: Array<{ change: Change, canonicalStream: Ref }> = []

  for (const change of incomingChanges) {
    if (matchedOfficialIds.has(change.id)) continue
    const canonicalStream = ocToNumeric.get(change.stream) ?? change.stream
    toIngest.push({ change, canonicalStream })
  }

  return {
    toIngest,
    skippedDuplicates: reconciliation.matches,
    reconciliation,
  }
}

function assertNonNegativeCount(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`)
  }
}

export function computeAtMeCoverageDiff(
  nativeAtMeCount: number,
  officialAtMeCount: number,
  window: { from: string, to: string },
): AtMeCoverageDiff {
  assertNonNegativeCount(nativeAtMeCount, 'nativeAtMeCount')
  assertNonNegativeCount(officialAtMeCount, 'officialAtMeCount')
  instantSchema.parse(window.from)
  instantSchema.parse(window.to)
  if (Date.parse(window.from) > Date.parse(window.to)) {
    throw new RangeError('Invalid coverage window: from is after to')
  }
  return {
    window: { from: window.from, to: window.to },
    nativeCount: nativeAtMeCount,
    officialCount: officialAtMeCount,
    delta: officialAtMeCount - nativeAtMeCount,
    hasGap: officialAtMeCount > nativeAtMeCount,
  }
}

export function registerFeishuDedupeHook(hooks: SourceHooks): () => void {
  return hooks.registerDedupe('feishu', {
    resolveOfficialCandidate(row, canonicalStream) {
      try {
        const msgParts = parseRef(row.id)
        const streamParts = parseRef(canonicalStream)
        if (msgParts.nativeId.startsWith('om_') && /^[1-9]\d*$/u.test(streamParts.nativeId)) {
          const officialStream = `ref:${streamParts.platform}/${streamParts.tenant}/conversation/oc_resolved` as Ref
          return { officialStream, item: { ...row, stream: officialStream } }
        }
      } catch {
        // Ignore unparseable ref
      }
      return null
    },
    isNativeMessage(row) {
      return !parseRef(row.id).nativeId.startsWith('om_')
    },
    reconcile(nativeChanges, incomingChanges, confirmedAliases, options) {
      return reconcileBeforeIngest(nativeChanges, incomingChanges, confirmedAliases, options)
    },
  })
}
