import type { DualBrainKB, WrittenPageResult } from './knowledge/dual-brain.ts'
import type { SensitivityLevel, TrustTag } from './knowledge/trust.ts'
import type { ReadingModels, Unavailable } from './reading/models.ts'
import type { PackHostStorePort } from './pack-storage-ports.ts'
import type { LoopLedgerPort } from './pack-ports.ts'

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

export interface VoiceExtractedLoop {
  loopId: string
  dedupeKey: string
  direction: 'i_owe' | 'owed_to_me' | 'waiting_on'
  title: string
  speaker: string
  sourceQuote: string
  entityKeys: string[]
}

export interface VoiceIngestResult {
  meetingId: string
  slug: string
  page?: WrittenPageResult
  openLoopsCreated: VoiceExtractedLoop[]
  summaryMarkdown: string
  waiting?: Unavailable['reason']
}

export interface VoiceStreamPort {
  resumePending?(owner: string): Promise<number>
  ingestStreamChunk(chunk: VoiceStreamChunkInput): Promise<{
    meetingId: string
    track: 'self' | 'remote'
    bufferedCount: number
    finalized?: VoiceIngestResult
  }>
  finalizeStreamedMeeting(
    owner: string,
    meetingId: string,
    opts?: { title?: string; summary?: string; tags?: readonly string[]; nowMs?: number },
  ): Promise<VoiceIngestResult>
  ingestTranscript(
    transcript: VoiceMeetingTranscript,
    opts?: { trustTag?: TrustTag; nowMs?: number },
  ): Promise<VoiceIngestResult>
}

export type KnowledgePageWriter = Pick<DualBrainKB, 'writePage'>
export type VoiceReading = Pick<ReadingModels, 'decide'>

export interface VoiceServiceFactoryDeps {
  readonly onTranscript?: (transcript: VoiceMeetingTranscript) => Promise<void>
  readonly dualBrain?: KnowledgePageWriter
  readonly store?: PackHostStorePort
  readonly loopLedger?: LoopLedgerPort
  readonly getReadingModels?: () => VoiceReading | undefined
  readonly readingAccess?: (owner: string, stream: string) => SensitivityLevel | undefined
  readonly readTranscript?: (slug: string) => { compiledTruth: string; sourceRef: string; sensitivity: SensitivityLevel } | null
  readonly nowMs?: () => number
}
