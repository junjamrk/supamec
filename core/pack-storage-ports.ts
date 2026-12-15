import type { DatabaseSync } from 'node:sqlite'
import { scanOutboundDrift } from './outbound/drift-guard.ts'
import type { LoopLedgerPort, OutboundDriftWarning, PackKVStore } from './pack-ports.ts'
import {
  evaluateAntiPingPong,
  hasAiAvatarMarker,
  isOutboundEchoInRegistry,
  type AntiPingPongDecision,
} from './proactivity/anti-pingpong.ts'
import {
  createCodeIntelStore,
  type CodeEdgeOrigin,
  type CodeEdgeRecord,
  type CodeIntelStore,
  type CodeSymbolRecord,
} from './storage/code-intel-store.ts'
import {
  acquireSqliteFileLock,
  createSqliteSyncCursorStore,
  isSqliteDatabaseLike,
  openReadOnlyEventLookup,
  type ReadOnlyEventLookup,
  type SyncCursorStore,
} from './storage/cursor-store.ts'

export {
  acquireSqliteFileLock,
  createCodeIntelStore,
  createSqliteSyncCursorStore,
  isSqliteDatabaseLike,
  openReadOnlyEventLookup,
  type CodeEdgeOrigin,
  type CodeEdgeRecord,
  type CodeIntelStore,
  type CodeSymbolRecord,
  type ReadOnlyEventLookup,
  type SyncCursorStore,
}

export interface PackHostStorePort {
  readonly packKv?: PackKVStore
  readonly openLoops?: LoopLedgerPort
}

function extractUnderlyingDb(source: unknown): DatabaseSync | undefined {
  if (!source || typeof source !== 'object') return undefined
  if ('prepare' in source && typeof (source as { prepare?: unknown }).prepare === 'function') {
    return source as DatabaseSync
  }
  const candidate = (source as { rawDb?: unknown }).rawDb
  if (candidate && typeof candidate === 'object' && 'prepare' in candidate && typeof (candidate as { prepare?: unknown }).prepare === 'function') {
    return candidate as DatabaseSync
  }
  return undefined
}

export interface EvaluatePackOutboundSafetyInput {
  payloadDb?: unknown
  payloadStore?: unknown
  driftDb?: unknown
  hostStore?: unknown
  owner: string
  stream: string
  text: string
  inboundMessageId?: string
  inboundReplyTo?: string
  inboundAuthorKind?: 'human' | 'bot' | 'agent'
  inboundText: string
  situationId?: string
  payloadDriftWarning?: OutboundDriftWarning
  nowMs: number
}

export interface EvaluatePackOutboundSafetyResult {
  antiPingPong: AntiPingPongDecision
  draftEchoMatch: boolean
  draftMarkerDetected: boolean
  driftWarning?: OutboundDriftWarning
}

export function evaluatePackOutboundSafety(input: EvaluatePackOutboundSafetyInput): EvaluatePackOutboundSafetyResult {
  const db = extractUnderlyingDb(input.payloadDb)
    ?? extractUnderlyingDb(input.payloadStore)
    ?? extractUnderlyingDb(input.driftDb)
    ?? extractUnderlyingDb(input.hostStore)
  const antiPingPong = evaluateAntiPingPong({
    owner: input.owner,
    stream: input.stream,
    ...(input.inboundMessageId ? { messageId: input.inboundMessageId } : {}),
    ...(input.inboundReplyTo ? { replyTo: input.inboundReplyTo } : {}),
    ...(input.inboundAuthorKind ? { authorKind: input.inboundAuthorKind } : {}),
    text: input.inboundText,
    nowMs: input.nowMs,
  }, db)
  const trimmed = input.text.trim()
  const draftEchoMatch = trimmed.length > 0
    ? isOutboundEchoInRegistry(db, { owner: input.owner, stream: input.stream, text: input.text, nowMs: input.nowMs })
    : false
  const draftMarkerDetected = trimmed.length > 0 ? hasAiAvatarMarker(input.text) : false
  const driftWarning = (input.payloadDriftWarning && typeof input.payloadDriftWarning.oldValue === 'string' && typeof input.payloadDriftWarning.newValue === 'string')
    ? input.payloadDriftWarning
    : (db && trimmed.length > 0
        ? scanOutboundDrift({
            db,
            owner: input.owner,
            text: input.text,
            ...(input.situationId ? { situationId: input.situationId } : {}),
            nowMs: input.nowMs,
          })
        : undefined)
  return {
    antiPingPong,
    draftEchoMatch,
    draftMarkerDetected,
    ...(driftWarning ? { driftWarning } : {}),
  }
}
