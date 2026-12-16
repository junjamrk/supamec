import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { McpShapeTool } from '../../core/chief/tools.ts'
import type { DualBrainKB, WrittenPageResult } from '../../core/knowledge/dual-brain.ts'
import type { TrustTag } from '../../core/knowledge/trust.ts'
import type { Store } from '../../core/storage/store.ts'
import type { ScenarioPack } from '../types.ts'

export interface VoiceTranscriptSegment {
  speaker: string
  startMs: number
  endMs?: number
  text: string
  confidence?: number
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
  actionItems: Array<{
    assignee?: string
    title: string
    quote?: string
  }>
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
}

const OPEN_LOOPS_DDL = `
  CREATE TABLE IF NOT EXISTS open_loops (
    loop_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    stream TEXT,
    dedupe_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending_me','waiting_other','snoozed','done','ignored')),
    direction TEXT NOT NULL CHECK (direction IN ('i_owe','owed_to_me','waiting_on')),
    title TEXT NOT NULL,
    trigger_msg_ts INTEGER,
    stable_card_id TEXT,
    superseded_by_id TEXT,
    source_quote TEXT,
    stale_after_ms INTEGER,
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS entity_links (
    loop_id TEXT NOT NULL,
    entity_key TEXT NOT NULL,
    link_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (loop_id, entity_key)
  ) STRICT;
`

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '') || 'meeting-note'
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
      const isSelf = speakerLower === selfName || speakerLower === 'me' || speakerLower === 'self'
      const isAskingMe = /(?:can you|could you|please|麻烦你|请你|需要你)/iu.test(text) && !isSelf
      const direction: VoiceExtractedLoop['direction'] = (isSelf || isAskingMe)
        ? 'i_owe'
        : 'owed_to_me'
      const title = `${seg.speaker}: ${extracted}`.slice(0, 120)
      const dedupeKey = `voice:${transcript.meetingId}:${sha256Hex(`${direction}\0${title}`).slice(0, 16)}`
      if (seen.has(dedupeKey)) break
      seen.add(dedupeKey)
      const loopId = `loop_${sha256Hex(dedupeKey).slice(0, 16)}`
      const entityKeys = [
        `meeting:${transcript.meetingId}`,
        `speaker:${normalizeSlug(seg.speaker)}`,
      ]
      loops.push({
        loopId,
        dedupeKey,
        direction,
        title,
        speaker: seg.speaker,
        sourceQuote: text.slice(0, 280),
        entityKeys,
      })
      break
    }
  }

  return loops
}

export function formatVoiceTranscriptMarkdown(
  transcript: VoiceMeetingTranscript,
  loops: readonly VoiceExtractedLoop[],
  minutesSummary?: MeetingMinutesSummary | null,
): string {
  const lines: string[] = [
    `# Meeting Notes: ${transcript.title}`,
    '',
    `- Meeting ID: \`${transcript.meetingId}\``,
    `- Started: ${transcript.startedAtIso}`,
    `- Source: \`${transcript.source ?? 'asr_local'}\``,
  ]
  if (transcript.participants && transcript.participants.length > 0) {
    lines.push(`- Participants: ${transcript.participants.join(', ')}`)
  }
  const summaryText = minutesSummary?.summary ?? transcript.summary
  if (summaryText) {
    lines.push('', '## Summary', summaryText.trim())
  }
  if (loops.length > 0) {
    lines.push('', '## Extracted Commitments / Open Loops')
    for (const l of loops) {
      lines.push(`- [${l.direction}] **${l.title}** — "${l.sourceQuote}"`)
    }
  }
  lines.push('', '## Transcript')
  for (const seg of transcript.segments) {
    const sec = Math.floor(seg.startMs / 1000)
    lines.push(`- **[${sec}s] ${seg.speaker}**: ${seg.text.trim()}`)
  }
  lines.push('')
  return lines.join('\n')
}

export function persistVoiceOpenLoops(
  db: DatabaseSync,
  owner: string,
  meetingId: string,
  loops: readonly VoiceExtractedLoop[],
  nowMs: number,
): void {
  db.exec(OPEN_LOOPS_DDL)
  const upsertLoop = db.prepare(`
    INSERT INTO open_loops (
      loop_id, owner, stream, dedupe_key, state, direction, title,
      trigger_msg_ts, source_quote, opened_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(dedupe_key) DO UPDATE SET
      title = excluded.title,
      source_quote = excluded.source_quote,
      updated_at = excluded.updated_at
  `)
  const upsertLink = db.prepare(`
    INSERT OR IGNORE INTO entity_links (loop_id, entity_key, link_kind, created_at)
    VALUES (?, ?, ?, ?)
  `)

  for (const loop of loops) {
    const state = loop.direction === 'i_owe' ? 'pending_me' : 'waiting_other'
    upsertLoop.run(
      loop.loopId,
      owner,
      `voice:${meetingId}`,
      loop.dedupeKey,
      state,
      loop.direction,
      loop.title,
      nowMs,
      loop.sourceQuote,
      nowMs,
      nowMs,
    )
    for (const entityKey of loop.entityKeys) {
      upsertLink.run(loop.loopId, entityKey, 'meeting_participant', nowMs)
    }
  }
}

export class VoicePackService {
  private readonly dualBrain?: DualBrainKB
  private readonly db?: DatabaseSync
  private readonly minutesAdapter?: MeetingMinutesAdapter
  private readonly nowMs: () => number

  constructor(opts: {
    dualBrain?: DualBrainKB
    store?: Store
    db?: DatabaseSync
    minutesAdapter?: MeetingMinutesAdapter
    nowMs?: () => number
  } = {}) {
    this.dualBrain = opts.dualBrain
    this.db = opts.db ?? opts.store?.rawDb
    this.minutesAdapter = opts.minutesAdapter
    this.nowMs = opts.nowMs ?? (() => Date.now())
  }

  async ingestTranscript(
    transcript: VoiceMeetingTranscript,
    opts: { trustTag?: TrustTag; nowMs?: number } = {},
  ): Promise<VoiceIngestResult> {
    const now = opts.nowMs ?? this.nowMs()
    const minutesSummary = this.minutesAdapter
      ? await this.minutesAdapter.fetchSummary(transcript.meetingId).catch(() => null)
      : null

    const loops = extractVoiceOpenLoops(transcript)
    if (minutesSummary) {
      for (const item of minutesSummary.actionItems) {
        const speaker = item.assignee?.trim() || 'unassigned'
        const direction: VoiceExtractedLoop['direction'] =
          speaker.toLowerCase() === (transcript.selfSpeaker ?? transcript.owner).toLowerCase()
            ? 'i_owe'
            : 'owed_to_me'
        const title = `${speaker}: ${item.title.trim()}`.slice(0, 120)
        const dedupeKey = `voice:${transcript.meetingId}:${sha256Hex(`${direction}\0${title}`).slice(0, 16)}`
        if (!loops.some(l => l.dedupeKey === dedupeKey)) {
          loops.push({
            loopId: `loop_${sha256Hex(dedupeKey).slice(0, 16)}`,
            dedupeKey,
            direction,
            title,
            speaker,
            sourceQuote: (item.quote ?? item.title).slice(0, 280),
            entityKeys: [`meeting:${transcript.meetingId}`, `speaker:${normalizeSlug(speaker)}`],
          })
        }
      }
    }

    const summaryMarkdown = formatVoiceTranscriptMarkdown(transcript, loops, minutesSummary)
    const slug = `meetings/${normalizeSlug(transcript.meetingId)}`

    let page: WrittenPageResult | undefined
    if (this.dualBrain) {
      page = await this.dualBrain.writePage({
        brain: 'work',
        slug,
        title: transcript.title,
        compiledTruth: summaryMarkdown,
        timelineEntry: `Ingested voice transcript (${transcript.segments.length} segments, ${loops.length} open loop(s))`,
        appendTimeline: true,
        trustTag: opts.trustTag ?? 'agent_dreamed',
        sensitivity: 'normal',
        sourceRef: `voice:${transcript.meetingId}`,
        caller: 'owner',
        nowMs: now,
        ...(transcript.tags && transcript.tags.length > 0
          ? { extraFrontmatter: { tags: transcript.tags.join(', ') } }
          : {}),
      })
    }

    if (this.db && loops.length > 0) {
      persistVoiceOpenLoops(this.db, transcript.owner, transcript.meetingId, loops, now)
    }

    return {
      meetingId: transcript.meetingId,
      slug,
      ...(page ? { page } : {}),
      openLoopsCreated: loops,
      summaryMarkdown,
    }
  }
}

export function createOptionalLarkMinutesAdapter(
  fetcher: (meetingId: string) => Promise<MeetingMinutesSummary | null>,
): MeetingMinutesAdapter {
  return {
    id: 'lark-vc-minutes',
    fetchSummary: fetcher,
  }
}

export function createVoicePackTools(service?: VoicePackService): readonly McpShapeTool[] {
  const resolveService = (ctx: unknown): VoicePackService => {
    if (service) return service
    const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
      dualBrain?: DualBrainKB
      store?: Store
      clock?: { now(): Date }
    }
    return new VoicePackService({
      dualBrain: rec.dualBrain,
      store: rec.store,
      nowMs: () => rec.clock?.now().getTime() ?? Date.now(),
    })
  }

  const segmentSchema = z.object({
    speaker: z.string().trim().min(1),
    startMs: z.number().nonnegative(),
    endMs: z.number().nonnegative().optional(),
    text: z.string().min(1),
    confidence: z.number().min(0).max(1).optional(),
  }).strict()

  const voiceIngestTranscript: McpShapeTool<{
    meetingId: string
    title: string
    selfSpeaker?: string
    startedAtIso: string
    source?: string
    participants?: string[]
    segments: Array<z.infer<typeof segmentSchema>>
    summary?: string
    tags?: string[]
  }> = {
    name: 'voice_ingest_transcript',
    description: 'Ingest a local ASR/macOS meeting transcript into work-brain DualBrainKB and open_loops.',
    readOnly: false,
    inputSchema: z.object({
      meetingId: z.string().trim().min(1).max(120),
      title: z.string().trim().min(1).max(200),
      selfSpeaker: z.string().trim().min(1).optional(),
      startedAtIso: z.string().trim().min(1),
      source: z.string().trim().min(1).optional(),
      participants: z.array(z.string().trim().min(1)).optional(),
      segments: z.array(segmentSchema).min(1).max(2000),
      summary: z.string().optional(),
      tags: z.array(z.string().trim().min(1)).optional(),
    }).strict(),
    async execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
        owner?: string
        clock?: { now(): Date }
        onCitation?: (ref: string) => void
      }
      const svc = resolveService(ctx)
      const res = await svc.ingestTranscript({
        ...input,
        owner: rec.owner ?? 'owner',
      }, { nowMs: rec.clock?.now().getTime() ?? Date.now() })
      if (res.page) {
        rec.onCitation?.(`work:${res.page.slug}`)
      }
      return { ok: true, ...res }
    },
  }

  const voiceExtractOpenLoops: McpShapeTool<{
    meetingId: string
    title: string
    selfSpeaker?: string
    startedAtIso: string
    segments: Array<z.infer<typeof segmentSchema>>
  }> = {
    name: 'voice_extract_open_loops',
    description: 'Extract deterministic commitment/follow-up open loops from meeting transcript segments (read-only).',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      meetingId: z.string().trim().min(1).max(120),
      title: z.string().trim().min(1).max(200),
      selfSpeaker: z.string().trim().min(1).optional(),
      startedAtIso: z.string().trim().min(1),
      segments: z.array(segmentSchema).min(1).max(2000),
    }).strict(),
    execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { owner?: string }
      const loops = extractVoiceOpenLoops({
        ...input,
        owner: rec.owner ?? 'owner',
      })
      return { ok: true, count: loops.length, openLoops: loops }
    },
  }

  return [
    voiceIngestTranscript as McpShapeTool,
    voiceExtractOpenLoops as McpShapeTool,
  ]
}

export function createVoicePack(opts?: {
  dualBrain?: DualBrainKB
  store?: Store
  minutesAdapter?: MeetingMinutesAdapter
}): ScenarioPack {
  const service = opts ? new VoicePackService(opts) : undefined
  return {
    id: 'voice',
    displayName: 'Meeting Voice & Transcript Pack (R8)',
    version: '4.0.0',
    description: 'Optional native macOS CoreAudio tap / local ASR transcript pack with optional lark-vc/minutes summary adapter feeding work-brain and open_loops.',
    channels: [],
    categories: [
      { id: 'commitment', label: 'Meeting Commitments', description: 'Follow-ups and action items extracted from meeting transcripts' },
    ],
    commands: [
      { id: 'voice_ingest_transcript', description: 'Ingest meeting transcript into work-brain and open_loops', readOnly: false },
      { id: 'voice_extract_open_loops', description: 'Extract commitments from transcript segments', readOnly: true },
    ],
    recognizers: [],
    capabilities: [],
    connectors: [],
    tools: createVoicePackTools(service),
    agentPresets: [
      {
        specId: 'voice-meeting-scribe',
        name: 'Meeting Voice Scribe',
        role: 'scribe',
        runtimeId: 'internal',
        model: '',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        workspaceMode: 'inherit',
        workspacePermission: 'read_only',
        memoryScope: 'work',
        sendMode: 'strict',
        effort: 'medium',
        systemPrompt: 'Summarize meeting transcripts into work-brain and register clear open loops for owner follow-up.',
        tools: ['voice_ingest_transcript', 'voice_extract_open_loops'],
      },
    ],
    routines: [
      {
        routineId: 'voice.meeting_summary',
        kind: 'event',
        title: 'Summarize completed meeting transcripts into work-brain & open_loops',
        match: { eventKind: 'voice.transcript.ready', source: 'voice' },
        agentSpecId: 'voice-meeting-scribe',
        enabled: true,
      },
    ],
    uiPanels: [
      { id: 'voice.meetings', title: 'Meeting Transcripts', route: '/voice/meetings', order: 40 },
    ],
    uiLabels: {
      'pack.voice.name': 'Meeting Voice & Transcripts',
      'category.commitment': '会议待办与承诺',
    },
  }
}

export const voicePack: ScenarioPack = createVoicePack()
