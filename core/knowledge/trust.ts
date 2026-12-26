import { immutableSet } from '../sdk/collections.ts'
import type { SensitivityLevel } from '../chief/tools.ts'
import {
  resolveSendPolicy,
  type ResolveSendPolicyInput,
  type SendTransportPlan,
} from '../outbound/send-plan.ts'

export type { SensitivityLevel }

export const TRUST_TAGS = [
  'owner_verified',
  'agent_consolidated',
  'agent_dreamed',
  'third_party_untrusted',
  'repo_declared',
] as const

export type TrustTag = (typeof TRUST_TAGS)[number]

export type BrainKind = 'private' | 'work'

export function isPrivateMemoryScope(scope?: string | null): boolean {
  return scope === 'private' || scope?.startsWith('private:') === true
}

/**
 * The brain a memory written by or for the owner is filed in. The writer names it: a profile and a private scope are
 * always private, and so is anything that does not say it is for the owner's agents to read.
 */
export function brainForMemory(memory: { section: string; project?: string; brain?: BrainKind }): BrainKind {
  const personal = memory.section === 'user' || memory.section === 'soul' || isPrivateMemoryScope(memory.project)
  return memory.brain === 'work' && !personal ? 'work' : 'private'
}

/** How sensitive a memory is, by what its record says. One that does not say is private. */
export function memorySensitivity(memory: { brain?: BrainKind; sensitivity?: SensitivityLevel }): SensitivityLevel {
  return memory.sensitivity ?? (memory.brain === 'work' ? 'normal' : 'l4')
}

export const UNVERIFIED_MEMORY_TRUST_TAGS: ReadonlySet<TrustTag> = immutableSet([
  'agent_dreamed',
  'third_party_untrusted',
])

export interface MemoryCitation {
  trustTag: TrustTag
  sensitivity?: SensitivityLevel
  brain?: BrainKind
  slug?: string
  sourceRef?: string
}

export type MemoryCitationLike =
  | TrustTag
  | {
      trustTag?: TrustTag | string
      sensitivity?: SensitivityLevel
    }

const TRUST_TAG_SET: ReadonlySet<string> = immutableSet(TRUST_TAGS)

export function isTrustTag(value: unknown): value is TrustTag {
  return typeof value === 'string' && TRUST_TAG_SET.has(value)
}

export function normalizeTrustTag(
  value: unknown,
  fallback: TrustTag = 'third_party_untrusted',
): TrustTag {
  return isTrustTag(value) ? value : fallback
}

export function isUnverifiedTrustTag(tag: unknown): boolean {
  if (!isTrustTag(tag)) return true
  return UNVERIFIED_MEMORY_TRUST_TAGS.has(tag)
}

export function trustWeight(tag: TrustTag): number {
  switch (tag) {
    case 'owner_verified':
      return 1.25
    case 'repo_declared':
      return 1.1
    case 'agent_consolidated':
      return 1.05
    case 'agent_dreamed':
      return 0.9
    case 'third_party_untrusted':
      return 0.65
  }
}

export function normalizeSensitivity(
  value: unknown,
  fallback: SensitivityLevel = 'unknown',
): SensitivityLevel {
  if (value === 'normal' || value === 'l4' || value === 'unknown') {
    return value
  }
  return fallback
}

/**
 * Loophole 5 closure:
 * Any outbound draft citing `agent_dreamed` or `third_party_untrusted` memory
 * (or unrecognized/unverified trust tags, or `'l4'`/`'unknown'` sensitivity)
 * requires human confirmation and must lower `silent_auto` -> `ask`.
 */
export function requiresHumanConfirmationFromMemory(
  citations: readonly MemoryCitationLike[],
): boolean {
  for (const item of citations) {
    if (typeof item === 'string') {
      if (isUnverifiedTrustTag(item)) return true
      continue
    }
    const tag = item.trustTag
    if (tag === undefined || isUnverifiedTrustTag(tag)) {
      return true
    }
    if (item.sensitivity === 'l4' || item.sensitivity === 'unknown') {
      return true
    }
  }
  return false
}

export function extractMemoryTrustTags(
  citations: readonly MemoryCitationLike[],
): TrustTag[] {
  const tags = new Set<TrustTag>()
  for (const item of citations) {
    if (typeof item === 'string') {
      tags.add(normalizeTrustTag(item))
    } else {
      tags.add(normalizeTrustTag(item.trustTag))
    }
  }
  return [...tags]
}

export function resolveMemoryOutboundPolicy(
  citations: readonly MemoryCitationLike[],
  sendPolicyInput: Omit<ResolveSendPolicyInput, 'memoryTrustTags'>,
): {
  requiresHumanConfirmation: boolean
  memoryTrustTags: TrustTag[]
  transportPlan: SendTransportPlan
} {
  const memoryTrustTags = extractMemoryTrustTags(citations)
  const requiresHumanConfirmation = requiresHumanConfirmationFromMemory(citations)
  const transportPlan = resolveSendPolicy({
    ...sendPolicyInput,
    memoryTrustTags,
  })
  return {
    requiresHumanConfirmation,
    memoryTrustTags,
    transportPlan,
  }
}

export function canAccessBrainSensitivity(
  itemSensitivity: SensitivityLevel,
  callerSensitivity: SensitivityLevel = 'normal',
  isExternalCaller = false,
): boolean {
  if (isExternalCaller) {
    return itemSensitivity === 'normal' && callerSensitivity !== 'l4'
      ? true
      : itemSensitivity === 'normal'
  }
  if (callerSensitivity === 'l4') return true
  if (callerSensitivity === 'unknown') return itemSensitivity !== 'l4'
  return itemSensitivity === 'normal'
}

export function allowedBrainsForCaller(
  callerSensitivity: SensitivityLevel = 'normal',
  isExternalCaller = false,
): BrainKind[] {
  if (!isExternalCaller && callerSensitivity === 'l4') {
    return ['work', 'private']
  }
  return ['work']
}
