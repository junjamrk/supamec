import type { Change, Participant, Ref } from '../../domain.ts'
import {
  cardBlocks,
  signalId,
  type ArgusBinding,
  type BatchDigestEntry,
  type CardBlock,
  type CardDetails,
  type CardFallbackClassification,
  type CardFallbackHandler,
  type CardSemanticClassifierPort,
  type CardSemanticVerdict,
  type HeuristicCardMatch,
  type LifecycleHint,
  type RecognizedSignal,
  type Recognizer,
  type RecognizerContext,
  type SeverityHint,
  type SignalCategory,
  type SignalDraft,
} from './types.ts'

export {
  cardBlocks,
  signalId,
  type ArgusBinding,
  type BatchDigestEntry,
  type CardBlock,
  type CardDetails,
  type CardFallbackClassification,
  type CardFallbackHandler,
  type CardSemanticClassifierPort,
  type CardSemanticVerdict,
  type HeuristicCardMatch,
  type LifecycleHint,
  type RecognizedSignal,
  type Recognizer,
  type RecognizerContext,
  type SeverityHint,
  type SignalCategory,
  type SignalDraft,
}

export type RecognizerRegistry = {
  readonly recognizers: readonly Recognizer[]
  get(id: string): Recognizer | undefined
  findMatch(change: Change, author: Participant, context: RecognizerContext): Recognizer | undefined
}

export type UnrecognizedTemplateEntry = {
  template: string
  count: number
  sampleEvents: Ref[]
}

export type RecognizeOptions = {
  registry?: RecognizerRegistry | readonly Recognizer[]
  tracker?: UnrecognizedTemplateTracker
}

export type RecognizeResult = {
  signals: RecognizedSignal[]
  matched: boolean
  unrecognizedTemplates: string[]
}

export type BotEventEntry = {
  change: Change
  author: Participant
}

export function createRecognizerRegistry(
  recognizers: readonly Recognizer[] = [],
): RecognizerRegistry {
  const byId = new Map<string, Recognizer>()
  const list: Recognizer[] = []
  for (const recognizer of recognizers) {
    if (byId.has(recognizer.id)) {
      throw new Error(`Duplicate recognizer id: ${recognizer.id}`)
    }
    byId.set(recognizer.id, recognizer)
    list.push(recognizer)
  }
  const frozen = Object.freeze(list)
  return {
    recognizers: frozen,
    get(id: string) {
      return byId.get(id)
    },
    findMatch(change: Change, author: Participant, context: RecognizerContext) {
      return frozen.find(recognizer => recognizer.match(change, author, context))
    },
  }
}

export class UnrecognizedTemplateTracker {
  private readonly entries = new Map<string, UnrecognizedTemplateEntry>()
  private readonly maxSamples: number

  constructor(maxSamples = 5) {
    this.maxSamples = Math.max(0, Math.floor(maxSamples))
  }

  record(template: string, event: Ref): void {
    let entry = this.entries.get(template)
    if (!entry) {
      entry = { template, count: 0, sampleEvents: [] }
      this.entries.set(template, entry)
    }
    entry.count += 1
    if (entry.sampleEvents.length < this.maxSamples && !entry.sampleEvents.includes(event)) {
      entry.sampleEvents.push(event)
    }
  }

  top(limit = 20): UnrecognizedTemplateEntry[] {
    if (limit <= 0) return []
    return [...this.entries.values()]
      .sort((a, b) => b.count - a.count || (a.template < b.template ? -1 : a.template > b.template ? 1 : 0))
      .slice(0, limit)
      .map(entry => ({
        template: entry.template,
        count: entry.count,
        sampleEvents: [...entry.sampleEvents],
      }))
  }
}

const defaultRegistry = createRecognizerRegistry([])

function resolveRecognizers(option?: RecognizerRegistry | readonly Recognizer[]): readonly Recognizer[] {
  if (!option) return defaultRegistry.recognizers
  return 'recognizers' in option ? option.recognizers : option
}

function toRecognizedSignal(change: Change, recognizer: string, draft: SignalDraft): RecognizedSignal {
  return {
    ...draft,
    id: signalId(change.id, recognizer, draft),
    event: change.id,
    stream: change.stream,
    occurredAt: change.occurredAt,
    via: { recognizer },
  }
}

function unrecognizedSignal(change: Change, template: string): RecognizedSignal {
  return toRecognizedSignal(change, 'unrecognized', {
    kind: 'notification',
    category: null,
    template,
  })
}

export function recognizeBotEvent(
  change: Change,
  author: Participant,
  context: RecognizerContext,
  options: RecognizeOptions = {},
): RecognizeResult {
  if (
    change.kind !== 'message.created'
    || change.isSelf
    || change.authorKind !== 'bot'
    || author.kind !== 'bot'
  ) {
    return { signals: [], matched: false, unrecognizedTemplates: [] }
  }

  const recognizers = resolveRecognizers(options.registry)
  const cards = cardBlocks(change)
  const matchedRecognizer = recognizers.find(recognizer => recognizer.match(change, author, context))

  if (matchedRecognizer) {
    const seen = new Set<string>()
    const signals: RecognizedSignal[] = []
    for (const draft of matchedRecognizer.extract(change, context)) {
      const signal = toRecognizedSignal(change, matchedRecognizer.id, draft)
      if (seen.has(signal.id)) continue
      seen.add(signal.id)
      signals.push(signal)
    }
    const unrecognizedTemplates: string[] = []
    if (cards.length > 1) {
      for (const card of cards) {
        const single: Change = { ...change, content: { blocks: [card] } }
        if (recognizers.some(recognizer => recognizer.match(single, author, context))) continue
        const fallback = unrecognizedSignal(change, card.title)
        unrecognizedTemplates.push(card.title)
        options.tracker?.record(card.title, change.id)
        if (!seen.has(fallback.id)) {
          seen.add(fallback.id)
          signals.push(fallback)
        }
      }
    }
    return { signals, matched: true, unrecognizedTemplates }
  }

  if (cards.length === 0) {
    return { signals: [], matched: false, unrecognizedTemplates: [] }
  }

  const signals: RecognizedSignal[] = []
  const unrecognizedTemplates: string[] = []
  for (const card of cards) {
    signals.push(unrecognizedSignal(change, card.title))
    unrecognizedTemplates.push(card.title)
    options.tracker?.record(card.title, change.id)
  }
  return { signals, matched: false, unrecognizedTemplates }
}

export function recognizeBatch(
  entries: Iterable<BotEventEntry>,
  context: RecognizerContext,
  options: RecognizeOptions = {},
): RecognizedSignal[] {
  const byId = new Map<string, RecognizedSignal>()
  const perEventOptions: RecognizeOptions = options.registry ? { registry: options.registry } : {}
  for (const { change, author } of entries) {
    const { signals } = recognizeBotEvent(change, author, context, perEventOptions)
    for (const signal of signals) {
      if (byId.has(signal.id)) continue
      byId.set(signal.id, signal)
      if (signal.via.recognizer === 'unrecognized' && signal.template !== undefined) {
        options.tracker?.record(signal.template, signal.event)
      }
    }
  }
  return [...byId.values()]
}
