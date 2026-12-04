import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  changeSchema, conversationSchema, formatRef, parseRef, participantSchema, streamSchema,
} from '../domain.ts'
import type { Change, Conversation, Op, Participant, Ref } from '../domain.ts'
import type { Clock, Link, Page, Probe, UserSessionConnector, WriteResult } from '../ports.ts'
import { gapSchema, probeSchema, WatchCursorExpired } from '../ports.ts'

const fixtureConversation = conversationSchema.extend({ aliases: z.array(streamSchema).default([]) })
const fixtureParticipant = participantSchema.extend({ isOwner: z.boolean().optional() })
const fixtureGap = gapSchema.extend({ stream: streamSchema })
const behaviorSchema = z.enum(['confirm', 'unknown', 'denied', 'unsupported'])
const defaultProbe: Probe = { live: 'push', history: 'range',
  actions: { send: 'user', reply: 'user', edit: 'deeplink', react: 'user', markRead: 'user' } }

function load(dir: string, file: string, fallback?: unknown): unknown {
  try { return JSON.parse(readFileSync(join(dir, file), 'utf8')) }
  catch (error) {
    if (fallback !== undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}
function paginate<T>(items: T[], size: number, page?: string): Page<T> {
  const offset = Number(page ?? 0)
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('Invalid page')
  return { items: items.slice(offset, offset + size), gaps: [],
    next: offset + size < items.length ? String(offset + size) : undefined }
}

export class ReplayConnector implements UserSessionConnector {
  private clock: Clock
  private owner: Ref
  private grant = 'replay-v1'
  private size: number
  private link: Link = 'online'
  private conversations = new Map<Ref, Conversation>()
  private participants = new Map<Ref, Participant>()
  private aliases = new Map<Ref, Ref>()
  private entries: Change[]
  private cursors = new Map<string, Change>()
  private gaps: z.infer<typeof fixtureGap>[]
  private probes: Record<string, Probe>
  private behaviors: Record<string, z.infer<typeof behaviorSchema>>
  private writes = new Map<string, WriteResult>()
  private listeners = new Set<() => void>()

  constructor(dir: string, clock: Clock, options: { pageSize?: number, owner?: Ref } = {}) {
    this.clock = clock
    this.size = options.pageSize ?? 50
    if (!Number.isSafeInteger(this.size) || this.size < 1) throw new RangeError('Invalid page size')
    for (const { aliases, ...conversation } of fixtureConversation.array().parse(load(dir, 'conversations.json'))) {
      this.conversations.set(conversation.ref, conversation)
      for (const ref of [conversation.ref, ...aliases]) {
        if (this.aliases.has(ref)) throw new Error(`Duplicate stream or alias: ${ref}`)
        this.aliases.set(ref, conversation.ref)
      }
    }
    const people = fixtureParticipant.array().parse(load(dir, 'participants.json'))
    for (const person of people) this.participants.set(person.ref, participantSchema.parse(person))
    this.entries = readFileSync(join(dir, 'changes.jsonl'), 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => {
      const change = changeSchema.parse(JSON.parse(line))
      change.cursor ??= change.id
      if (this.cursors.has(change.cursor)) throw new Error(`Duplicate cursor: ${change.cursor}`)
      this.cursors.set(change.cursor, change)
      return change
    }).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    const owners = people.filter(person => person.isOwner)
    if (owners.length > 1) throw new Error('Replay has multiple owners')
    const humans = people.filter(person => person.kind === 'human')
    const owner = options.owner ?? owners[0]?.ref ?? this.entries.find(change => change.isSelf)?.author ??
      (humans.length === 1 ? humans[0]?.ref : undefined)
    if (!owner || !this.participants.has(owner)) throw new Error('Specify the replay owner in participants or options')
    this.owner = owner
    this.gaps = fixtureGap.array().parse(load(dir, 'gaps.json', []))
    this.probes = z.record(probeSchema).parse(load(dir, 'probe.json', {}))
    this.behaviors = z.record(behaviorSchema).parse(load(dir, 'write-behavior.json', {}))
  }

  async me() { return { owner: this.owner, grantVersion: this.grant } }
  async resolve(alias: Ref) { return this.aliases.get(alias) ?? null }
  async conversation(ref: Ref) { return this.conversations.get(this.aliases.get(ref) ?? ref) ?? null }
  async participant(ref: Ref) { return this.participants.get(ref) ?? null }
  async streams(page?: string) { return paginate([...this.aliases.keys()], this.size, page) }
  async probe(target: Ref) {
    const canonical = this.aliases.get(target)
    if (!canonical) return { live: 'none', history: 'none', actions: {} } as const
    return this.probes[canonical] ?? defaultProbe
  }
  async status() { return { link: this.link } }
  setLink(link: Exclude<Link, 'revoked'>) { if (this.link !== 'revoked') this.link = link }
  async revoke() { this.link = 'revoked' }

  async backfill(stream: Ref, from: string, to: string, page?: string) {
    const canonical = this.aliases.get(stream)
    const start = new Date(from).toISOString(), end = new Date(to).toISOString()
    if (!canonical || start > end) throw new RangeError('Invalid backfill stream or window')
    const rows = this.entries.filter(row => this.aliases.get(row.stream) === canonical &&
      row.occurredAt >= start && row.occurredAt <= end)
    const result = paginate(rows, this.size, page)
    result.gaps = this.gaps.filter(gap => this.aliases.get(gap.stream) === canonical && gap.to >= start && gap.from <= end)
      .map(gap => ({ from: gap.from < start ? start : gap.from, to: gap.to > end ? end : gap.to, reason: gap.reason }))
    return result
  }

  watch(cursor?: string, signal?: AbortSignal): AsyncIterableIterator<Change> {
    const after = cursor === undefined ? undefined : this.cursors.get(cursor)
    if (cursor !== undefined && !after) throw new WatchCursorExpired('Unknown watch cursor')
    let index = after ? this.entries.indexOf(after) + 1 : 0
    let closed = false
    let wake: (() => void) | undefined
    const close = () => { closed = true; wake?.() }
    const cancel = () => { close(); signal?.removeEventListener('abort', close) }
    signal?.addEventListener('abort', close, { once: true })
    return {
      [Symbol.asyncIterator]() { return this },
      next: async () => {
        while (!closed && !signal?.aborted) {
          const next = this.entries[index]
          const delay = next ? Date.parse(next.occurredAt) - this.clock.now().getTime() : undefined
          if (next && delay !== undefined && delay <= 0) { index++; return { done: false, value: next } }
          await new Promise<void>(resolve => {
            const finish = () => { cancelTimer?.(); this.listeners.delete(finish); wake = undefined; resolve() }
            const cancelTimer = delay === undefined ? undefined : this.clock.schedule(delay, finish)
            wake = finish
            this.listeners.add(finish)
          })
        }
        cancel()
        return { done: true, value: undefined }
      },
      return: async () => { cancel(); return { done: true, value: undefined } },
    }
  }

  async write(target: Ref, op: Op, key: string, grant: string): Promise<WriteResult> {
    if (this.link === 'revoked' || grant !== this.grant) {
      if (!this.writes.has(key)) this.writes.set(key, { state: 'denied' })
      return { state: 'denied' }
    }
    const previous = this.writes.get(key)
    if (previous) return previous
    const stream = this.aliases.get(target)
    const probe = stream && (this.probes[stream] ?? defaultProbe)
    const behavior = !stream || !probe || probe.actions[op.kind] !== 'user' ? 'unsupported'
      : this.link === 'offline' ? 'unknown' : this.behaviors[stream] ?? 'confirm'
    let result: WriteResult
    if (behavior === 'confirm' && stream) {
      const receipt = formatRef({ ...parseRef(stream), kind: 'message', nativeId: `echo:${key}` })
      if (this.cursors.has(receipt)) throw new Error('Echo cursor collides with fixture')
      const kind = op.kind === 'react' ? 'reaction.added' : op.kind === 'markRead' ? 'read.updated'
        : op.kind === 'edit' ? 'message.edited' : op.kind === 'recall' ? 'message.recalled' : 'message.created'
      const change: Change = { id: receipt, stream, author: this.owner, authorKind: 'human', isSelf: true,
        cursor: receipt, occurredAt: this.clock.now().toISOString(), kind }
      if ('text' in op) change.content = { blocks: [{ type: 'text', spans: [{ type: 'text', text: op.text }] }] }
      if ('target' in op && op.target) change.target = op.target
      const future = this.entries.findIndex(entry => entry.occurredAt > change.occurredAt)
      this.entries.splice(future < 0 ? this.entries.length : future, 0, change)
      this.cursors.set(receipt, change)
      for (const wake of [...this.listeners]) wake()
      result = { state: 'confirmed', receipt }
    } else { result = { state: behavior === 'confirm' ? 'unsupported' : behavior } }
    this.writes.set(key, result)
    return result
  }
  async reconcile(key: string): Promise<WriteResult> { return this.writes.get(key) ?? { state: 'unknown' } }
}
