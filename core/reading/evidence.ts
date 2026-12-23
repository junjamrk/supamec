import type { Change, Ref } from '../domain.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import { evaluateIntakeAntiPingPong, type ChatLine } from '../derive/chat-intake.ts'
import { evaluateAntiPingPong } from '../proactivity/anti-pingpong.ts'
import type { Store } from '../storage/store.ts'
import { readingEvidence, readingLine } from './artifacts.ts'
import { writtenByOwner } from './follow-up.ts'
import { completed } from './progress.ts'

/** Apply the same chat-only guard to reading subjects and quoted evidence. */
export function isReadingEcho(store: Store, lane: ChatLane, row: Change, message?: ChatLine) {
  if (row.kind !== 'message.created' && row.kind !== 'message.edited') return false
  const line = message ?? readingLine(lane, row)
  if (!line) return false
  const { owner, stream } = lane.scope
  const echoDb = store.rawDb
  const subject = row.kind === 'message.edited' && row.target ? { ...line, id: row.target } : line
  const verdict = evaluateIntakeAntiPingPong(subject, { owner, stream, echoDb }, new Map())
  if (verdict.allowIntake) return false
  if (verdict.markerDetected) return true
  // 本人在产品里亲手发出、来源已回读的那句交付，和在聊天软件里打的同一句话一样算数。
  // 只放行说了交付的那几条，其余自发消息仍算回声，不占判断额度。
  if (line.own && completed(line.text) &&
    writtenByOwner(store, owner, lane.scope.session ?? stream, subject.id, line.text)) return false

  // The shared guard matches IDs by owner. Only a collision in a different stream
  // needs a second check, retaining the in-room text and reply checks.
  const elsewhere = (id: Ref) => echoDb.prepare(
    'SELECT 1 FROM outbound_echo_registry WHERE message_id=? AND owner=? AND stream<>?',
  ).get(id, owner, stream)
  const matched = verdict.reason === 'bot_reply_to_ai_echo' ? line.replyTo : subject.id
  if (!matched || !elsewhere(matched)) return true
  return !evaluateAntiPingPong({
    owner, stream, text: line.text, authorKind: line.authorKind, isSelf: line.own, nowMs: Date.parse(line.at),
    replyTo: line.replyTo && !elsewhere(line.replyTo) ? line.replyTo : undefined,
  }, echoDb).allowIntake
}

export type ReadingReference = { lane: ChatLane; version: string; id: Ref; peer?: Ref }
type Grant = { lane: ChatLane; version: string; events: Set<Ref>; references: Set<Ref>; peers: Set<Ref> }
type ExcludeEcho = (lane: ChatLane, version: string, id: Ref) => void
type Current = (lane: ChatLane, version: string) => boolean
type Confirm = (lane: ChatLane, version: string, events: Ref[]) => Promise<boolean>

/** Event IDs are immutable, including edits. Keep only the grants for this dispatch,
 * including the sources of quoted text and titles, until the answer is accepted. */
export class DispatchEvidence {
  private readonly store: Store
  private readonly current: Current
  private readonly confirm: Confirm
  private readonly grants = new Map<ChatLane, Grant>()
  private readonly excluded = new Set<string>()
  private readonly records: (() => Promise<boolean>)[] = []
  private readonly checks: (() => boolean)[] = []
  private readonly excludeEcho: ExcludeEcho

  constructor(store: Store, current: Current, confirm: Confirm, excludeEcho: ExcludeEcho) {
    this.store = store
    this.current = current
    this.confirm = confirm
    this.excludeEcho = excludeEcho
  }

  private status(lane: ChatLane, id: Ref) {
    const row = readingEvidence(this.store, lane, id)
    if (!row || this.store.funnel.isMuted(lane.scope.owner, { stream: lane.scope.stream, sender: row.author })) return 'denied'
    return isReadingEcho(this.store, lane, row) ? 'echo' : 'allowed'
  }

  retained(id: string) { return !this.excluded.has(id) }

  include(lane: ChatLane, version: string, events: Iterable<Ref>, peer?: Ref) {
    const grant = this.grants.get(lane) ?? { lane, version, events: new Set<Ref>(), references: new Set<Ref>(), peers: new Set<Ref>() }
    for (const id of events) grant.events.add(id)
    if (peer) grant.peers.add(peer)
    this.grants.set(lane, grant)
    return grant
  }

  canQuote({ lane, version, id, peer }: ReadingReference) {
    if ((peer && this.store.funnel.isMuted(lane.scope.owner, { sender: peer })) || this.status(lane, id) !== 'allowed') return false
    // Retention of the short-lived echo registry must not revive an excluded parent.
    if (this.store.rawDb.prepare("SELECT 1 FROM reading_items WHERE scope=? AND version=? AND event=? AND rules='echo'")
      .get(lane.key, version, id)) return false
    return true
  }

  quote({ lane, version, id, peer }: ReadingReference) {
    this.include(lane, version, [id], peer).references.add(id)
  }

  optional(lane: ChatLane, version: string, id: Ref, peer?: Ref) {
    const ref = { lane, version, id, peer }
    if (!this.canQuote(ref)) return false
    this.quote(ref)
    return true
  }

  valid(phase?: 'paid') {
    if (this.checks.some(check => !check())) return false
    for (const { lane, version, events, references, peers } of this.grants.values()) {
      if (!this.current(lane, version)) return false
      for (const sender of peers) if (this.store.funnel.isMuted(lane.scope.owner, { sender })) return false
      for (const event of events) {
        const state = this.status(lane, event)
        if (state === 'allowed') continue
        // Only an independent subject can leave a paid batch. A quoted parent,
        // candidate or memory may affect other answers and must remain authorized.
        if (phase !== 'paid' || state !== 'echo' || references.has(event)) return false
        this.excludeEcho(lane, version, event)
        this.excluded.add(event)
        events.delete(event)
      }
    }
    return true
  }

  includeRecord(confirm: () => Promise<boolean>) {
    this.records.push(confirm)
  }

  // 额度裁剪后才合并。引用的原文在同一个来源只需核对一次，不能当成可丢弃的独立消息。
  includeMaterial(source: DispatchEvidence, current: () => boolean) {
    this.checks.push(current, ...source.checks)
    this.records.push(...source.records)
    for (const { lane, version, events, peers } of source.grants.values()) {
      const grant = this.include(lane, version, events)
      if (grant.version !== version) this.checks.push(() => false)
      for (const event of events) grant.references.add(event)
      for (const peer of peers) grant.peers.add(peer)
    }
  }

  async confirmed(phase?: 'paid', checked?: { lane: ChatLane; subjects: ReadonlySet<Ref> }) {
    if (!this.valid(phase)) return false
    for (const { lane, version, events } of this.grants.values()) {
      // The caller checks its own subjects, including any denials. Never retry
      // those here or exempt a different account with the same event ID.
      const remaining = [...events].filter(id => lane !== checked?.lane || !checked.subjects.has(id))
      if (remaining.length && !await this.confirm(lane, version, remaining)) return false
    }
    for (const confirm of this.records) if (!await confirm()) return false
    return this.valid(phase)
  }
}
