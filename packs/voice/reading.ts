import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { PackKVStore, VoiceServiceFactoryDeps, VoiceIngestResult, VoiceMeetingTranscript } from '../../core/sdk/pack.ts'

type Reason = NonNullable<VoiceIngestResult['waiting']>
type Access = Pick<VoiceServiceFactoryDeps, 'getReadingModels' | 'readingAccess' | 'readTranscript'>
const direction = z.enum(['i_owe', 'owed_to_me', 'waiting_on', 'none'])
const segment = z.object({
  id: z.string().regex(/^voice_segment_[0-9a-f]{32}$/u),
  speaker: z.number().int().positive(),
  length: z.number().int().nonnegative(),
  line: z.number().int().positive(),
  self: z.boolean(),
})
const pending = z.object({
  slug: z.string().regex(/^meetings\/[a-z0-9/_-]+$/u),
  meetingId: z.string(),
  pageHash: z.string().length(64),
  localOnly: z.boolean(),
  segments: z.array(segment),
}).strict()

type Source = z.infer<typeof pending>
type Evidence = { id: string; speaker: string; text: string; self: boolean }
export type VoiceCommitment = Evidence & { direction: Exclude<z.infer<typeof direction>, 'none'> }
export type VoiceDecisions = { commitments: VoiceCommitment[]; waiting?: Reason }
const pack = 'voice'
const prefix = 'pending:'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

export function renderSegment(row: VoiceMeetingTranscript['segments'][number]) {
  const trackTag = row.track ? ` [${row.track}]` : ''
  return `- **[${Math.floor(row.startMs / 1000)}s]${trackTag} ${row.speaker}**: ${row.text.trim()}`
}

function indexedSegments(transcript: VoiceMeetingTranscript) {
  const self = (transcript.selfSpeaker ?? transcript.owner).trim().toLowerCase()
  return transcript.segments.map(row => {
    // Use the same event identity as the perception bridge, independent of batch order.
    const identity = [transcript.owner, transcript.meetingId, row.track ?? '', row.speaker, row.startMs, row.seq ?? '', row.text]
    const speaker = row.speaker.trim().toLowerCase()
    return {
      id: 'voice_segment_' + digest(JSON.stringify(identity)).slice(0, 32),
      speaker: row.speaker.length, length: row.text.trim().length, line: renderSegment(row).length,
      self: row.track === 'self' || speaker === self || speaker === 'me' || speaker === 'self',
    }
  })
}

// Offsets into the original work page preserve arbitrary punctuation and multiline
// transcripts. Pending rows contain no speaker names, transcript or model output.
function recover(source: Source, markdown: string): Evidence[] | undefined {
  let cursor = markdown.length
  const items: Evidence[] = []
  for (const row of [...source.segments].reverse()) {
    const text = markdown.slice(cursor - row.length, cursor)
    const speakerEnd = cursor - row.length - '**: '.length
    if (cursor < row.line || speakerEnd - row.speaker < cursor - row.line) return
    if (text) items.push({ id: row.id, self: row.self, text, speaker: markdown.slice(speakerEnd - row.speaker, speakerEnd) })
    cursor -= row.line + 1
  }
  return items.reverse()
}

function protectedMeeting(transcript: VoiceMeetingTranscript) {
  return transcript.tags?.some(tag => ['private', 'l4', 'sensitive'].includes(tag.trim().toLowerCase())) ?? false
}

export class VoiceJudgments {
  private readonly access: Access
  private readonly kv?: PackKVStore
  private readonly running = new Map<string, Promise<VoiceDecisions>>()

  constructor(access: Access, kv?: PackKVStore) {
    this.access = access
    this.kv = kv
  }

  private async decide(owner: string, meetingId: string, items: Evidence[], localOnly: boolean, current: () => boolean, save: boolean): Promise<VoiceDecisions> {
    const commitments: VoiceCommitment[] = []
    const remaining: Evidence[] = []
    const stream = 'ref:voice/local/conversation/' + encodeURIComponent(meetingId)
    const read = () => this.access.readingAccess ? this.access.readingAccess(owner, stream) : 'unknown'
    const access = read()
    const stillAllowed = () => access !== undefined && access === read() && current()
    if (!stillAllowed() || !access) return { commitments, waiting: 'permission' }
    const unique = new Map(items.map(item => [item.id, item]))
    for (const item of unique.values()) {
      const result = direction.safeParse(this.kv?.get(owner, pack, 'direction:' + item.id)?.value)
      if (!result.success) remaining.push(item)
      else if (result.data !== 'none') commitments.push({ ...item, direction: result.data })
    }
    if (!remaining.length) return { commitments }
    const model = this.access.getReadingModels?.()
    if (!model) return { commitments, waiting: 'no_reading_source' }

    // The label selects an exact source quotation. No generated paraphrase can
    // introduce a new action or change the person who made a commitment.
    for (let i = 0; i < remaining.length; i += 32) {
      const batch = remaining.slice(i, i + 32)
      const result = await model.decide({
        purpose: 'voice_commitment', rubricVersion: 'voice-v1',
        items: batch.map(({ id, text, self }) => ({ id, evidence: JSON.stringify({ text, self }) })),
        questions: {
          direction: {
            type: 'choice',
            instructions: 'Classify only concrete, still open actions involving the owner. self identifies the owner speaking.',
            criteria: {
              i_owe: 'The owner explicitly promised a specific action or was directly asked to perform it.',
              owed_to_me: 'Someone else committed to doing a specific action for the owner.',
              waiting_on: 'An explicit unresolved dependency blocks the owner.',
              none: 'No concrete open action involving the owner, including hypothetical, quoted, withdrawn or completed actions.',
            },
          },
        },
      }, { sensitivity: localOnly ? 'l4' : access, source: 'voice', session: meetingId, stillAllowed })
      if (result.status === 'unavailable') return { commitments, waiting: result.reason }
      if (!stillAllowed()) return { commitments: [], waiting: 'permission' }
      for (const item of batch) {
        const answer = result.answers[item.id]?.direction
        const parsed = direction.safeParse(answer?.type === 'choice' ? answer.choice : undefined)
        if (!parsed.success) return { commitments, waiting: 'invalid_response' }
        if (save) this.kv?.set(owner, pack, 'direction:' + item.id, parsed.data)
        if (parsed.data !== 'none') commitments.push({ ...item, direction: parsed.data })
      }
    }
    return { commitments }
  }

  run(transcript: VoiceMeetingTranscript, save: boolean): Promise<VoiceDecisions> {
    const rows = indexedSegments(transcript)
    const items = rows.flatMap((row, index) => {
      const raw = transcript.segments[index]
      return raw && row.length > 0 ? [{ id: row.id, text: raw.text.trim(), speaker: raw.speaker, self: row.self }] : []
    })
    const execute = () => this.decide(transcript.owner, transcript.meetingId, items, protectedMeeting(transcript), () => true, save)
    if (!save) return execute()
    return this.once(transcript.owner, transcript.meetingId, rows, execute)
  }

  private once(owner: string, meetingId: string, rows: Source['segments'], execute: () => Promise<VoiceDecisions>) {
    const key = digest(JSON.stringify([owner, meetingId, rows]))
    const existing = this.running.get(key)
    if (existing) return existing
    const request = execute().finally(() => { this.running.delete(key) })
    this.running.set(key, request)
    return request
  }

  checkpoint(transcript: VoiceMeetingTranscript, slug: string, markdown: string, waiting?: Reason) {
    if (!this.kv) return
    const key = prefix + digest(transcript.meetingId)
    if (!waiting) {
      this.kv.delete(transcript.owner, pack, key)
      return
    }
    const source: Source = {
      slug, meetingId: transcript.meetingId, pageHash: digest(markdown.trim()),
      localOnly: protectedMeeting(transcript), segments: indexedSegments(transcript),
    }
    this.kv.set(transcript.owner, pack, key, source)
  }

  async resumePending(owner: string, commit: (meetingId: string, commitments: VoiceCommitment[]) => void) {
    if (!this.kv || !this.access.readTranscript) return 0
    let processed = 0
    for (const entry of this.kv.list(owner, pack, prefix)) {
      const parsed = pending.safeParse(entry.value)
      if (!parsed.success) continue
      const source = parsed.data
      if (entry.scopeKey !== prefix + digest(source.meetingId)) continue
      const current = () => {
        const page = this.access.readTranscript?.(source.slug)
        if (!page || page.sourceRef !== 'voice:' + source.meetingId || digest(page.compiledTruth) !== source.pageHash) return
        return page
      }
      const page = current()
      if (!page) continue
      const items = recover(source, page.compiledTruth)
      if (!items) continue
      const valid = () => current()?.sensitivity === page.sensitivity
      const result = await this.once(owner, source.meetingId, source.segments, () =>
        this.decide(owner, source.meetingId, items, source.localOnly || page.sensitivity === 'l4', valid, true))
      if (!valid()) continue
      commit(source.meetingId, result.commitments)
      if (result.waiting) continue
      this.kv.delete(owner, pack, entry.scopeKey)
      processed += 1
    }
    return processed
  }
}
