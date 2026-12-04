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
