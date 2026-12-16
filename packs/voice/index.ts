import { createHash } from 'node:crypto'
import { z } from 'zod'
import { detectL4OrSecretLeak } from '../../core/sdk/index.ts'
import type {
  CanonicalToolDescriptor,
  KnowledgePageWriter,
  GroundingReceipt,
  McpShapeTool,
  ModelPort,
  PackHostStorePort,
  TrustTag,
  WrittenPageResult,
} from '../../core/sdk/index.ts'
import type { LoopLedgerPort, PackKVStore, BuiltinScenarioPack } from '../types.ts'

export interface VoiceTranscriptSegment {
  speaker: string
  track?: 'self' | 'remote'
  startMs: number
  endMs?: number
  text: string
  confidence?: number
  seq?: number
}

export interface VoiceMeetingTranscript {
  meetingId: string
  title: string
  owner: string
  selfSpeaker?: string
  startedAtIso: string
  source?: 'macos_coreaudio_tap' | 'asr_local' | 'lark_vc_minutes' | (string & {})
  participants?: readonly string[]
  segments: readonly VoiceTranscriptSegment[]
  summary?: string
  tags?: readonly string[]
}

export interface VoiceStreamChunkInput {
  owner?: string
  meetingId: string
  title?: string
  selfSpeaker?: string
  startedAtIso?: string
  source?: string
  seq?: number
  track: 'self' | 'remote'
  speaker?: string
  startMs: number
  endMs?: number
  text: string
  confidence?: number
  isFinal?: boolean
  final?: boolean
  tags?: readonly string[]
}

interface BufferedVoiceSession {
  meetingId: string
  owner: string
  title: string
  selfSpeaker: string
  startedAtIso: string
  source: string
  tags: string[]
  segments: VoiceTranscriptSegment[]
  updatedAt: number
}

export interface VoiceExtractedLoop {
  loopId: string
  dedupeKey: string
  direction: 'i_owe' | 'owed_to_me' | 'waiting_on'
  title: string
  speaker: string
  sourceQuote: string
  entityKeys: string[]
}

export interface MeetingMinutesSummary {
  meetingId: string
  title?: string
  summary: string
  actionItems: Array<{ assignee?: string; title: string; quote?: string }>
  participants?: readonly string[]
  glossary?: ReadonlyArray<{ term: string; aliases?: readonly string[] }>
  segments?: Array<{ startMs: number; endMs?: number; speaker?: string; text: string }>
}

export interface VoiceCalibrationStats {
  calibrated: boolean
  calibratedSegmentsCount: number
  correctedSpeakersCount: number
  correctedTermsCount: number
}

export interface MeetingMinutesAdapter {
  readonly id: string
  fetchSummary(meetingId: string): Promise<MeetingMinutesSummary | null>
}

export interface VoiceIngestResult {
  meetingId: string
  slug: string
  page?: WrittenPageResult
  openLoopsCreated: VoiceExtractedLoop[]
  summaryMarkdown: string
  calibration?: VoiceCalibrationStats
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function tokenJaccard(a: string, b: string): number {
  const ta = new Set(a.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/u).filter(Boolean))
  const tb = new Set(b.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/u).filter(Boolean))
  if (ta.size === 0 || tb.size === 0) return 0
  let inter = 0
  for (const t of ta) if (tb.has(t)) inter += 1
  return inter / (ta.size + tb.size - inter)
}

export function calibrateTranscriptWithMinutes(
  transcript: VoiceMeetingTranscript,
  minutes: MeetingMinutesSummary | null,
): { transcript: VoiceMeetingTranscript; stats: VoiceCalibrationStats } {
  if (!minutes) {
    return { transcript, stats: { calibrated: false, calibratedSegmentsCount: 0, correctedSpeakersCount: 0, correctedTermsCount: 0 } }
  }
  const mSegs = minutes.segments ?? []
  const glossary = minutes.glossary ?? []
  let correctedSpeakersCount = 0
  let correctedTermsCount = 0
  let calibratedSegmentsCount = 0

  const nextSegments = transcript.segments.map((seg) => {
    let speaker = seg.speaker
    let text = seg.text
    let touched = false

    if (mSegs.length > 0) {
      let best: (typeof mSegs)[number] | null = null
      let bestScore = -1
      for (const ms of mSegs) {
        const dist = Math.abs(ms.startMs - seg.startMs)
        const overlaps = seg.endMs !== undefined && ms.endMs !== undefined && Math.max(seg.startMs, ms.startMs) <= Math.min(seg.endMs, ms.endMs)
        if (!overlaps && dist > 15_000) continue
        const timeScore = Math.max(0, 1 - dist / 15_000)
        const lexicalScore = tokenJaccard(seg.text, ms.text)
        const score = timeScore * 0.6 + lexicalScore * 0.4 + (overlaps ? 0.25 : 0)
        if (score > bestScore) { bestScore = score; best = ms }
      }
      if (best) {
        if (best.speaker && best.speaker.trim() && best.speaker !== speaker) {
          speaker = best.speaker.trim()
          correctedSpeakersCount += 1
          touched = true
        }
        if (best.text.trim() && (tokenJaccard(seg.text, best.text) >= 0.2 || Math.abs(best.startMs - seg.startMs) <= 5_000)) {
          if (best.text.trim() !== text.trim()) {
            text = best.text.trim()
            correctedTermsCount += 1
            touched = true
          }
        }
      }
    }

    for (const entry of glossary) {
      for (const alias of entry.aliases ?? []) {
        if (!alias.trim()) continue
        const re = new RegExp(escapeRegExp(alias), 'giu')
        if (re.test(text)) {
          text = text.replace(re, entry.term)
          correctedTermsCount += 1
          touched = true
        }
      }
    }

    if (touched) calibratedSegmentsCount += 1
    return touched ? { ...seg, speaker, text } : seg
  })

  const participants = [...new Set([
    ...(transcript.participants ?? []),
    ...(minutes.participants ?? []),
    ...nextSegments.map((s) => s.speaker),
  ].filter(Boolean))]

  const calibrated = calibratedSegmentsCount > 0 || (minutes.participants?.length ?? 0) > 0 || (minutes.glossary?.length ?? 0) > 0 || (minutes.actionItems?.length ?? 0) > 0 || Boolean(minutes.summary?.trim())
  return {
    transcript: {
      ...transcript,
      ...(minutes.title ? { title: minutes.title } : {}),
      ...(minutes.summary ? { summary: minutes.summary } : {}),
      participants,
      segments: nextSegments,
    },
    stats: { calibrated, calibratedSegmentsCount, correctedSpeakersCount, correctedTermsCount },
  }
}

const VOICE_PACK_ID = 'voice'

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

function normalizeSlug(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9/_-]+/g, '-').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '') || 'meeting-note'
}

const COMMITMENT_PATTERNS = [
  /(?:i'll|i will|we'll|let me|我来|我会|我今天|我明天|我稍后|我负责|待我|我确认)\s*([^。.!！\n]{3,80})/iu,
  /(?:todo|action item|follow up|follow-up|待办|行动项)[:：]\s*([^。.!！\n]{3,80})/iu,
  /(?:can you|could you|please|麻烦你|请你|需要你)\s*([^。.!！?\n]{3,80})/iu,
]

export function extractVoiceOpenLoops(transcript: VoiceMeetingTranscript): VoiceExtractedLoop[] {
  const selfName = (transcript.selfSpeaker ?? transcript.owner).trim().toLowerCase()
  const loops: VoiceExtractedLoop[] = []
  const seen = new Set<string>()
  for (const seg of transcript.segments) {
    const text = seg.text.trim()
    if (!text) continue
    for (const pattern of COMMITMENT_PATTERNS) {
      const m = pattern.exec(text)
      if (!m) continue
      const extracted = (m[1] ?? text).trim()
      const speakerLower = seg.speaker.trim().toLowerCase()
      const isSelf = seg.track === 'self' || speakerLower === selfName || speakerLower === 'me' || speakerLower === 'self'
      const isAskingMe = /(?:can you|could you|please|麻烦你|请你|需要你)/iu.test(text) && !isSelf
      const direction: VoiceExtractedLoop['direction'] = (isSelf || isAskingMe) ? 'i_owe' : 'owed_to_me'
      const title = `${seg.speaker}: ${extracted}`.slice(0, 120)
      const dedupeKey = `voice:${transcript.meetingId}:${sha256Hex(`${direction}\0${title}`).slice(0, 16)}`
      if (seen.has(dedupeKey)) break
      seen.add(dedupeKey)
      loops.push({
        loopId: `loop_${sha256Hex(dedupeKey).slice(0, 16)}`,
        dedupeKey,
        direction,
        title,
        speaker: seg.speaker,
        sourceQuote: text.slice(0, 280),
        entityKeys: [`meeting:${transcript.meetingId}`, `speaker:${normalizeSlug(seg.speaker)}`],
      })
      break
    }
  }
  return loops
}

const voiceSemanticLoopOutputSchema = z.object({
  commitments: z.array(
    z.object({
      speaker: z.string().trim().min(1),
      direction: z.enum(['i_owe', 'owed_to_me', 'waiting_on']),
      title: z.string().trim().min(1).max(160),
      quote: z.string().trim().min(1).max(280),
    }).strict(),
  ).max(50),
}).strict()

export async function extractVoiceOpenLoopsAsync(
  transcript: VoiceMeetingTranscript,
  opts: { triageModel?: ModelPort } = {},
): Promise<VoiceExtractedLoop[]> {
  const deterministic = extractVoiceOpenLoops(transcript)
  if (!opts.triageModel || transcript.segments.length === 0 ||
      detectL4OrSecretLeak(formatVoiceTranscriptMarkdown(transcript, [])).leaked) return deterministic
  const merged = [...deterministic]
  const seenKeys = new Set(merged.map(l => l.dedupeKey))
  const seenNormalizedTitles = new Set(merged.map(l => `${l.direction}\0${l.title.toLowerCase()}`))
  try {
    const transcriptLines = transcript.segments.slice(0, 120)
      .map(s => `[${Math.floor(s.startMs / 1000)}s] ${s.speaker}${s.track ? ` (${s.track})` : ''}: ${s.text.trim()}`).join('\n')
    const out = await opts.triageModel.generate({
      purpose: 'classify',
      promptVersion: 'v1',
      sensitivity: 'normal',
      schemaName: 'voice_open_loops',
      instructions: [
        'Extract concrete commitments, action items, or follow-ups from the meeting transcript.',
        `Owner/self speaker: ${transcript.selfSpeaker ?? transcript.owner}.`,
        'Use direction "i_owe" if owner/self promised or was asked to do something, "owed_to_me" if another participant promised something, or "waiting_on" if blocked on an external party.',
      ].join('\n'),
      context: `Meeting: ${transcript.title}\n\n${transcriptLines}`,
      output: voiceSemanticLoopOutputSchema,
    })
    for (const item of out.commitments) {
      const title = `${item.speaker}: ${item.title}`.slice(0, 120)
      const normKey = `${item.direction}\0${title.toLowerCase()}`
      const dedupeKey = `voice:${transcript.meetingId}:${sha256Hex(`${item.direction}\0${title}`).slice(0, 16)}`
      if (seenKeys.has(dedupeKey) || seenNormalizedTitles.has(normKey)) continue
      seenKeys.add(dedupeKey); seenNormalizedTitles.add(normKey)
      merged.push({
        loopId: `loop_${sha256Hex(dedupeKey).slice(0, 16)}`,
        dedupeKey, direction: item.direction, title, speaker: item.speaker, sourceQuote: item.quote.slice(0, 280),
        entityKeys: [`meeting:${transcript.meetingId}`, `speaker:${normalizeSlug(item.speaker)}`],
      })
    }
  } catch { /* fallback to deterministic extraction */ }
  return merged
}

export function formatVoiceTranscriptMarkdown(
  transcript: VoiceMeetingTranscript,
  loops: readonly VoiceExtractedLoop[],
  minutesSummary?: MeetingMinutesSummary | null,
): string {
  const lines: string[] = [
    `# Meeting Notes: ${transcript.title}`, '',
    `- Meeting ID: \`${transcript.meetingId}\``,
    `- Started: ${transcript.startedAtIso}`,
    `- Source: \`${transcript.source ?? 'asr_local'}\``,
  ]
  if (transcript.participants && transcript.participants.length > 0) lines.push(`- Participants: ${transcript.participants.join(', ')}`)
  const summaryText = minutesSummary?.summary ?? transcript.summary
  if (summaryText) lines.push('', '## Summary', summaryText.trim())
  if (loops.length > 0) {
    lines.push('', '## Extracted Commitments / Open Loops')
    for (const l of loops) lines.push(`- [${l.direction}] **${l.title}** — "${l.sourceQuote}"`)
  }
  lines.push('', '## Transcript')
  for (const seg of transcript.segments) {
    const sec = Math.floor(seg.startMs / 1000)
    const trackTag = seg.track ? ` [${seg.track}]` : ''
    lines.push(`- **[${sec}s]${trackTag} ${seg.speaker}**: ${seg.text.trim()}`)
  }
  lines.push('')
  return lines.join('\n')
}

export class VoicePackService {
  private readonly dualBrain?: KnowledgePageWriter
  private readonly packKv?: PackKVStore
  private readonly loopLedger?: LoopLedgerPort
  private readonly onTranscript?: (transcript: VoiceMeetingTranscript) => Promise<void>
  private minutesAdapter?: MeetingMinutesAdapter
  private readonly triageModel?: ModelPort
  private readonly nowMs: () => number
  private readonly onCalibrated?: (payload: {
    owner: string
    meetingId: string
    transcript: VoiceMeetingTranscript
    minutes: MeetingMinutesSummary
    loops: readonly VoiceExtractedLoop[]
    stats: VoiceCalibrationStats
  }) => void | Promise<void>
  private readonly streamCache = new Map<string, BufferedVoiceSession>()

  constructor(opts: {
    dualBrain?: KnowledgePageWriter
    store?: PackHostStorePort
    packKv?: PackKVStore
    loopLedger?: LoopLedgerPort
    minutesAdapter?: MeetingMinutesAdapter
    triageModel?: ModelPort
    nowMs?: () => number
    onTranscript?: VoicePackService['onTranscript']
    onCalibrated?: VoicePackService['onCalibrated']
  } = {}) {
    this.dualBrain = opts.dualBrain
    this.packKv = opts.packKv ?? opts.store?.packKv
    this.nowMs = opts.nowMs ?? (() => Date.now())
    this.loopLedger = opts.loopLedger ?? opts.store?.openLoops
    this.minutesAdapter = opts.minutesAdapter
    this.triageModel = opts.triageModel
    this.onCalibrated = opts.onCalibrated
    this.onTranscript = opts.onTranscript
  }

  setMinutesAdapter(adapter: MeetingMinutesAdapter | undefined): void {
    this.minutesAdapter = adapter
  }

  private bufferKey(owner: string, meetingId: string): string {
    return `${owner}\0${meetingId}`
  }

  getStreamBuffer(owner: string, meetingId: string): BufferedVoiceSession | null {
    const kv = this.packKv?.get<BufferedVoiceSession>(owner, VOICE_PACK_ID, `stream:${meetingId}`)
    if (kv) {
      this.streamCache.set(this.bufferKey(owner, meetingId), kv.value)
      return kv.value
    }
    return this.streamCache.get(this.bufferKey(owner, meetingId)) ?? null
  }

  async ingestStreamChunk(chunk: VoiceStreamChunkInput): Promise<{
    meetingId: string
    track: 'self' | 'remote'
    bufferedCount: number
    finalized?: VoiceIngestResult
  }> {
    const owner = chunk.owner?.trim() || 'owner'
    const now = this.nowMs()
    const existing = this.getStreamBuffer(owner, chunk.meetingId)
    const selfSpeaker = chunk.selfSpeaker?.trim() || existing?.selfSpeaker || owner
    const speaker = chunk.speaker?.trim() || (chunk.track === 'self' ? selfSpeaker : 'remote')
    const session: BufferedVoiceSession = existing ?? {
      meetingId: chunk.meetingId,
      owner,
      title: chunk.title?.trim() || `Meeting ${chunk.meetingId}`,
      selfSpeaker,
      startedAtIso: chunk.startedAtIso ?? new Date(now).toISOString(),
      source: chunk.source ?? 'macos_coreaudio_tap',
      tags: [...(chunk.tags ?? [])],
      segments: [],
      updatedAt: now,
    }
    if (chunk.title?.trim()) session.title = chunk.title.trim()
    if (chunk.tags && chunk.tags.length > 0) session.tags = [...new Set([...session.tags, ...chunk.tags])]

    const seg: VoiceTranscriptSegment = {
      speaker,
      track: chunk.track,
      startMs: chunk.startMs,
      ...(chunk.endMs !== undefined ? { endMs: chunk.endMs } : {}),
      text: chunk.text,
      ...(chunk.confidence !== undefined ? { confidence: chunk.confidence } : {}),
      ...(chunk.seq !== undefined ? { seq: chunk.seq } : {}),
    }
    const isDup = session.segments.some((s) =>
      chunk.seq !== undefined ? s.seq === chunk.seq && s.track === chunk.track : s.track === seg.track && s.startMs === seg.startMs && s.text === seg.text,
    )
    if (!isDup) session.segments.push(seg)
    session.updatedAt = now
    this.streamCache.set(this.bufferKey(owner, chunk.meetingId), session)
    this.packKv?.set(owner, VOICE_PACK_ID, `stream:${chunk.meetingId}`, session, now)

    if (chunk.isFinal || chunk.final) {
      const finalized = await this.finalizeStreamedMeeting(owner, chunk.meetingId, { nowMs: now })
      return { meetingId: chunk.meetingId, track: chunk.track, bufferedCount: session.segments.length, finalized }
    }
    return { meetingId: chunk.meetingId, track: chunk.track, bufferedCount: session.segments.length }
  }

  async finalizeStreamedMeeting(
    owner: string,
    meetingId: string,
    opts: { title?: string; summary?: string; tags?: readonly string[]; nowMs?: number; minutesSummary?: MeetingMinutesSummary | null } = {},
  ): Promise<VoiceIngestResult> {
    const buf = this.getStreamBuffer(owner, meetingId)
    if (!buf || buf.segments.length === 0) {
      throw new Error(`No buffered voice stream segments for meeting '${meetingId}'`)
    }
    const sorted = [...buf.segments].sort((a, b) => a.startMs - b.startMs)
    const participants = [...new Set(sorted.map((s) => s.speaker))]
    const result = await this.ingestTranscript({
      meetingId,
      owner,
      title: opts.title ?? buf.title,
      selfSpeaker: buf.selfSpeaker,
      startedAtIso: buf.startedAtIso,
      source: buf.source,
      participants,
      segments: sorted,
      ...(opts.summary ? { summary: opts.summary } : {}),
      tags: opts.tags ? [...opts.tags] : buf.tags,
    }, { nowMs: opts.nowMs, ...(opts.minutesSummary !== undefined ? { minutesSummary: opts.minutesSummary } : {}) })
    this.streamCache.delete(this.bufferKey(owner, meetingId))
    this.packKv?.delete(owner, VOICE_PACK_ID, `stream:${meetingId}`)
    return result
  }

  async ingestTranscript(
    transcript: VoiceMeetingTranscript,
    opts: { trustTag?: TrustTag; nowMs?: number; triageModel?: ModelPort; minutesSummary?: MeetingMinutesSummary | null } = {},
  ): Promise<VoiceIngestResult> {
    const now = opts.nowMs ?? this.nowMs()
    const minutesSummary = opts.minutesSummary !== undefined
      ? opts.minutesSummary
      : (this.minutesAdapter ? await this.minutesAdapter.fetchSummary(transcript.meetingId).catch(() => null) : null)
    const calibratedResult = calibrateTranscriptWithMinutes(transcript, minutesSummary)
    const activeTranscript = calibratedResult.transcript
    const loops = await extractVoiceOpenLoopsAsync(activeTranscript, { triageModel: opts.triageModel ?? this.triageModel })
    if (minutesSummary) {
      for (const item of minutesSummary.actionItems) {
        const speaker = item.assignee?.trim() || 'unassigned'
        const direction: VoiceExtractedLoop['direction'] = speaker.toLowerCase() === (activeTranscript.selfSpeaker ?? activeTranscript.owner).toLowerCase() ? 'i_owe' : 'owed_to_me'
        const title = `${speaker}: ${item.title.trim()}`.slice(0, 120)
        const dedupeKey = `voice:${activeTranscript.meetingId}:${sha256Hex(`${direction}\0${title}`).slice(0, 16)}`
        if (!loops.some(l => l.dedupeKey === dedupeKey)) {
          loops.push({
            loopId: `loop_${sha256Hex(dedupeKey).slice(0, 16)}`,
            dedupeKey, direction, title, speaker, sourceQuote: (item.quote ?? item.title).slice(0, 280),
            entityKeys: [`meeting:${activeTranscript.meetingId}`, `speaker:${normalizeSlug(speaker)}`],
          })
        }
      }
    }

    const summaryMarkdown = formatVoiceTranscriptMarkdown(activeTranscript, loops, minutesSummary)
    const slug = `meetings/${normalizeSlug(activeTranscript.meetingId)}`
    if (detectL4OrSecretLeak(summaryMarkdown).leaked) throw new Error('Protected content cannot be ingested into work-brain')
    let page: WrittenPageResult | undefined
    if (this.dualBrain) {
      page = await this.dualBrain.writePage({
        brain: 'work', slug, title: activeTranscript.title, compiledTruth: summaryMarkdown,
        timelineEntry: `Ingested voice transcript (${activeTranscript.segments.length} segments, ${loops.length} open loop(s)${calibratedResult.stats.calibrated ? `, calibrated ${calibratedResult.stats.calibratedSegmentsCount} segment(s)` : ''})`,
        appendTimeline: true, trustTag: opts.trustTag ?? 'agent_dreamed', sensitivity: 'normal',
        sourceRef: `voice:${activeTranscript.meetingId}`, caller: 'owner', nowMs: now,
        ...(activeTranscript.tags && activeTranscript.tags.length > 0 ? { extraFrontmatter: { tags: activeTranscript.tags.join(', ') } } : {}),
      })
    }

    if (this.loopLedger && loops.length > 0) {
      for (const loop of loops) {
        const upserted = this.loopLedger.upsertLoop({
          loopId: loop.loopId,
          owner: activeTranscript.owner,
          kind: loop.direction === 'i_owe' ? 'commitment' : 'waiting_for',
          title: loop.title,
          summary: loop.sourceQuote,
          sourceRef: `voice:${activeTranscript.meetingId}`,
          counterparty: loop.speaker,
          metadata: { dedupeKey: loop.dedupeKey, entityKeys: loop.entityKeys, meetingId: activeTranscript.meetingId },
        })
        loop.loopId = upserted.loopId
        for (const entityKey of loop.entityKeys) {
          this.loopLedger.linkEntity?.(upserted.loopId, entityKey, 'meeting_participant', now)
        }
      }
    }

    await this.onTranscript?.(activeTranscript)
    if (minutesSummary && this.onCalibrated) {
      await this.onCalibrated({
        owner: activeTranscript.owner,
        meetingId: activeTranscript.meetingId,
        transcript: activeTranscript,
        minutes: minutesSummary,
        loops,
        stats: calibratedResult.stats,
      })
    }

    return {
      meetingId: activeTranscript.meetingId,
      slug,
      ...(page ? { page } : {}),
      openLoopsCreated: loops,
      summaryMarkdown,
      calibration: calibratedResult.stats,
    }
  }
}

export function createOptionalLarkMinutesAdapter(fetcher: (meetingId: string) => Promise<MeetingMinutesSummary | null>): MeetingMinutesAdapter {
  return { id: 'lark-vc-minutes', fetchSummary: fetcher }
}

type VoicePackTool<I, O> = McpShapeTool<I, O> &
  Pick<CanonicalToolDescriptor<I, O>, 'source' | 'category' | 'defaultPolicy' | 'sandboxRequirement' | 'replay' | 'groundingExtractor'>

export function createVoicePackTools(
  service?: VoicePackService, defaults?: ConstructorParameters<typeof VoicePackService>[0],
): readonly McpShapeTool[] {
  const resolveService = (ctx: unknown): VoicePackService => {
    const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
      dualBrain?: KnowledgePageWriter; store?: PackHostStorePort; loopLedger?: LoopLedgerPort; triageModel?: ModelPort; clock?: { now(): Date }
      perceptionBridge?: { ingestVoiceTranscript(transcript: VoiceMeetingTranscript): Promise<void> }
    }
    if (service) return service
    return new VoicePackService({
      onTranscript: rec.perceptionBridge?.ingestVoiceTranscript.bind(rec.perceptionBridge),
      dualBrain: rec.dualBrain, store: rec.store, loopLedger: rec.loopLedger,
      triageModel: rec.triageModel, nowMs: () => rec.clock?.now().getTime() ?? Date.now(),
      ...defaults,
    })
  }
  const segmentSchema = z.object({
    speaker: z.string().trim().min(1),
    track: z.enum(['self', 'remote']).optional(),
    startMs: z.number().nonnegative(),
    endMs: z.number().nonnegative().optional(),
    text: z.string().min(1),
    confidence: z.number().min(0).max(1).optional(),
  }).strict()

  const voiceIngestTranscript: VoicePackTool<{
    meetingId: string; title: string; selfSpeaker?: string; startedAtIso: string; source?: string
    participants?: string[]; segments: Array<z.infer<typeof segmentSchema>>; summary?: string; tags?: string[]
  }, { ok: true } & VoiceIngestResult> = {
    name: 'voice_ingest_transcript',
    description: 'Ingest a local ASR/macOS meeting transcript into work-brain DualBrainKB and UnifiedLoopLedger.',
    readOnly: false, source: 'pack:voice', category: 'local_write', defaultPolicy: 'require_approval', sandboxRequirement: 'in_process_safe', replay: 'unsafe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [{ kind: 'knowledge', ref: res.page ? `${res.page.brain}:${res.page.slug}` : res.slug, summary: `loops=${res.openLoopsCreated.length}` }],
    inputSchema: z.object({
      meetingId: z.string().trim().min(1).max(120), title: z.string().trim().min(1).max(200), selfSpeaker: z.string().trim().min(1).optional(),
      startedAtIso: z.string().trim().min(1), source: z.string().trim().min(1).optional(), participants: z.array(z.string().trim().min(1)).optional(),
      segments: z.array(segmentSchema).min(1).max(2000), summary: z.string().optional(), tags: z.array(z.string().trim().min(1)).optional(),
    }).strict(),
    async execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { owner?: string; triageModel?: ModelPort; clock?: { now(): Date }; onCitation?: (ref: string) => void }
      const res = await resolveService(ctx).ingestTranscript({ ...input, owner: rec.owner ?? 'owner' }, { nowMs: rec.clock?.now().getTime() ?? Date.now(), triageModel: rec.triageModel })
      if (res.page) rec.onCitation?.(`work:${res.page.slug}`)
      return { ok: true, ...res }
    },
  }

  const voiceExtractOpenLoops: VoicePackTool<{
    meetingId: string; title: string; selfSpeaker?: string; startedAtIso: string; segments: Array<z.infer<typeof segmentSchema>>
  }, { ok: true; count: number; openLoops: VoiceExtractedLoop[] }> = {
    name: 'voice_extract_open_loops',
    description: 'Extract commitment/follow-up open loops from meeting transcript segments using optional triageModel or deterministic fallback (read-only).',
    readOnly: true, source: 'pack:voice', category: 'read', defaultPolicy: 'always_allow', sandboxRequirement: 'in_process_safe', replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [{ kind: 'entity', ref: `meeting:${args.meetingId}`, summary: `openLoops=${res.count}` }],
    inputSchema: z.object({
      meetingId: z.string().trim().min(1).max(120), title: z.string().trim().min(1).max(200), selfSpeaker: z.string().trim().min(1).optional(),
      startedAtIso: z.string().trim().min(1), segments: z.array(segmentSchema).min(1).max(2000),
    }).strict(),
    async execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { owner?: string; triageModel?: ModelPort }
      const loops = await extractVoiceOpenLoopsAsync({ ...input, owner: rec.owner ?? 'owner' }, { triageModel: rec.triageModel })
      return { ok: true, count: loops.length, openLoops: loops }
    },
  }

  return [voiceIngestTranscript as McpShapeTool, voiceExtractOpenLoops as McpShapeTool]
}

export function createVoicePack(opts?: { dualBrain?: KnowledgePageWriter; store?: PackHostStorePort; loopLedger?: LoopLedgerPort; minutesAdapter?: MeetingMinutesAdapter; triageModel?: ModelPort }): BuiltinScenarioPack {
  return {
    id: 'voice',
    displayName: 'Meeting Voice & Transcript Pack (R8)',
    version: '4.0.0',
    description: 'Optional native macOS CoreAudio tap / local ASR dual-track transcript pack feeding work-brain and UnifiedLoopLedger.',
    channels: [],
    categories: [{ id: 'commitment', label: 'Meeting Commitments', description: 'Follow-ups and action items extracted from meeting transcripts' }],
    recognizers: [], capabilities: [], connectors: [],
    tools: createVoicePackTools(undefined, opts),
    agentPresets: [{
      specId: 'voice-meeting-scribe', name: 'Meeting Voice Scribe', role: 'scribe', runtimeId: 'internal', model: '',
      sandboxTier: 'seatbelt_ro', maxSensitivity: 'normal', workspaceMode: 'inherit', workspacePermission: 'read_only',
      memoryScope: 'work', autonomy: 'observe', effort: 'medium',
      systemPrompt: 'Summarize meeting transcripts into work-brain and register clear open loops for owner follow-up.',
      tools: ['voice_ingest_transcript', 'voice_extract_open_loops'],
    }],
    routines: [{
      routineId: 'voice.meeting_summary', kind: 'event', title: 'Summarize completed meeting transcripts into work-brain & open_loops',
      match: { eventKind: 'voice.transcript.ready', source: 'voice' }, agentSpecId: 'voice-meeting-scribe', enabled: true,
    }],
    uiLabels: { 'pack.voice.name': 'Meeting Voice & Transcripts', 'category.commitment': '会议待办与承诺' },
    createVoiceService: (deps) => new VoicePackService({ ...deps, ...opts }),
  }
}

export const voicePack: BuiltinScenarioPack = createVoicePack()
