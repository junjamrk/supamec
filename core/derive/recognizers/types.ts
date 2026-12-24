import { createHash } from 'node:crypto'
import type { z } from 'zod'
import type { Block, Change, Participant, Ref, categorySchema } from '../../domain.ts'

export type SignalCategory = z.infer<typeof categorySchema>
export type CardBlock = Extract<Block, { type: 'card' }>
export type LifecycleHint = 'active' | 'terminal'
export type SeverityHint = 'critical' | 'high' | 'medium' | 'low'

export type SignalDraft = {
  kind: 'notification' | 'noise'
  category: SignalCategory | null
  entityKey?: Ref
  lifecycleHint?: LifecycleHint
  dueAt?: string
  severity?: SeverityHint
  counterparty?: string
  wakeDiscovery?: boolean
  watchRepo?: string
  template?: string
  fields?: Record<string, string>
}

export type RecognizedSignal = SignalDraft & {
  id: string
  event: Ref
  stream: Ref
  occurredAt: string
  via: { recognizer: string }
}

export type ArgusBinding = {
  stream: Ref
  author: Ref
  origin: string
  repositories?: readonly string[]
}

export type RecognizerContext = {
  tenant: string
  argusBindings?: ReadonlyArray<ArgusBinding>
}

export type Recognizer = {
  id: string
  match(change: Change, author: Participant, context: RecognizerContext): boolean
  extract(change: Change, context: RecognizerContext): SignalDraft[]
}

export interface CardDetails {
  card: CardBlock
  title: string
  bodyLines: string[]
  fieldLines: string[]
  urls: string[]
  allText: string
}

export interface BatchDigestEntry {
  id: string
  entityKey: Ref | null
  title: string
  quote: string
  anchor: string
  sender: string
  cardKind: 'table' | 'digest'
  tier: 'L1' | 'L2' | 'L3'
  urgency: 'immediate' | 'today' | 'soon' | 'fyi'
  reason: string
  template: string
}

export interface HeuristicCardMatch {
  id: string
  tier: 'L1' | 'L2' | 'L3'
  sourceKind: 'recognized_card' | 'unknown_card'
  template: string
  title: string
  urgency: 'immediate' | 'today' | 'soon' | 'fyi'
  confidence: 'high' | 'medium' | 'low'
  reason: string
}

export type CardFallbackClassification =
  | { kind: 'noise' }
  | { kind: 'terminal_stream'; templatePrefixes: readonly string[] }
  | { kind: 'candidate'; match: HeuristicCardMatch }

export interface CardFallbackHandler {
  readonly id: string
  isNoiseCard?(row: Change, details: CardDetails): boolean
  isTerminalStream?(row: Change, details: CardDetails): readonly string[] | null
  extractBatchEntries?(row: Change, details: CardDetails, tenant: string): BatchDigestEntry[]
  classifyFallback?(row: Change, details: CardDetails, quote: string): CardFallbackClassification | null
}

/**
 * Plan-to-Nine D2 clean port for pack recognizers to replace hardcoded semantic
 * phrase tables with typed rubric classification.
 */
export interface CardSemanticVerdict {
  readonly classification: 'actionable' | 'terminal' | 'noise' | 'unknown'
  readonly urgency: 'high' | 'normal' | 'low'
  readonly quote?: string
  readonly title?: string
  readonly template?: string
  /** Optional unique target for terminal cards so unrelated matters in the same stream are never closed. */
  readonly entityKey?: string
  readonly matterId?: string
}

export interface CardSemanticClassifierPort {
  classify(row: Change, details: CardDetails): CardSemanticVerdict | null
}

export function cardBlocks(change: Change): CardBlock[] {
  const blocks = change.content?.blocks
  if (!blocks) return []
  return blocks.filter((block): block is CardBlock => block.type === 'card')
}

export function signalId(event: Ref, recognizer: string, draft: SignalDraft): string {
  return createHash('sha256')
    .update(JSON.stringify([
      event,
      recognizer,
      draft.kind,
      draft.category ?? '',
      draft.entityKey ?? '',
      draft.wakeDiscovery ? 'wake' : '',
      draft.template ?? '',
    ]))
    .digest('hex')
}
