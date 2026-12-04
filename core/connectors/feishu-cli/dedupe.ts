import { createHash } from 'node:crypto'
import { chatID } from '../../adapters/lark-read-fields.ts'
import { instantSchema, parseRef, plainText, type Block, type Change, type Ref } from '../../domain.ts'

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
): CrossSpaceReconciliation {
  const nativeIds = countIds(nativeChanges)
  const officialIds = countIds(officialChanges)
  const nativeGroups = new Map<string, Change[]>()
  const officialGroups = new Map<string, Change[]>()
  const excludedKeys = new Set<string>()

  for (const change of nativeChanges) {
    const fp = messageFingerprint(change)
    if (!fp) continue
    const key = fingerprintKey(change.stream, fp)
    if ((nativeIds.get(change.id) ?? 0) > 1) {
      excludedKeys.add(key)
      continue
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
    if (nativeGroup.length === 0) {
      uniqueOfficial.push(entry.change)
      continue
    }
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
    ambiguousOfficial.push(entry.change)
  }

  return { matches, uniqueOfficial, ambiguousOfficial, unmappedOfficial }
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
