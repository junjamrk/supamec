import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  type Change,
  type Clock,
  type ConnectorSetup,
  ConnectorSetupError,
  type Conversation,
  defineSource,
  formatRef,
  type Link,
  type Page,
  type Probe,
  type Ref,
  type SourceAdapter,
  type SourcePerception,
  type UserSessionConnector,
  type WriteResult,
} from '../../core/sdk/index.ts'
import { assertSafePackLocalPath, assertSafePackRemoteUrl } from './safety.ts'

const execFileAsync = promisify(execFile)
const CALENDAR_VAULT_KEY = 'calendar/config'

export interface ParsedIcsEvent {
  readonly uid: string
  readonly summary: string
  readonly startIso: string
  readonly endIso?: string
  readonly status: 'confirmed' | 'tentative' | 'cancelled'
  readonly lifecycleStatus: 'new' | 'progressed' | 'resolved'
  readonly location?: string
  readonly description?: string
  readonly organizer?: string
  readonly attendees: readonly string[]
  readonly lastModifiedIso?: string
}

function zonedWallToUtcMs(
  y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string,
): number | null {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    const offsetAt = (ms: number): number => {
      const parts = fmt.formatToParts(ms)
      const m: Record<string, number> = {}
      for (const p of parts) {
        if (p.type !== 'literal') m[p.type] = Number(p.value)
      }
      const hr = m.hour === 24 ? 0 : (m.hour ?? 0)
      const wallUtc = Date.UTC(m.year ?? 0, (m.month ?? 1) - 1, m.day ?? 1, hr, m.minute ?? 0, m.second ?? 0)
      return wallUtc - Math.floor(ms / 1000) * 1000
    }
    const guess = Date.UTC(y, mo - 1, d, h, mi, s)
    const off1 = offsetAt(guess)
    const cand = guess - off1
    const off2 = offsetAt(cand)
    return off1 === off2 ? cand : guess - off2
  } catch {
    return null
  }
}

function parseIcsDate(raw: string, tzid?: string): string | null {
  const value = raw.trim()
  // YYYYMMDDTHHMMSSZ or YYYYMMDDTHHMMSS (with optional TZID parameter)
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/u.exec(value)
  if (dt) {
    if (!dt[7] && tzid) {
      const utcMs = zonedWallToUtcMs(
        Number(dt[1]), Number(dt[2]), Number(dt[3]),
        Number(dt[4]), Number(dt[5]), Number(dt[6]),
        tzid.replace(/^"|"$/gu, ''),
      )
      if (utcMs !== null && Number.isFinite(utcMs)) return new Date(utcMs).toISOString()
    }
    const iso = `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6]}${dt[7] || 'Z'}`
    return Number.isFinite(Date.parse(iso)) ? new Date(Date.parse(iso)).toISOString() : null
  }
  // All-day YYYYMMDD
  const d = /^(\d{4})(\d{2})(\d{2})$/u.exec(value)
  if (d) {
    if (tzid) {
      const utcMs = zonedWallToUtcMs(Number(d[1]), Number(d[2]), Number(d[3]), 0, 0, 0, tzid.replace(/^"|"$/gu, ''))
      if (utcMs !== null && Number.isFinite(utcMs)) return new Date(utcMs).toISOString()
    }
    const iso = `${d[1]}-${d[2]}-${d[3]}T00:00:00.000Z`
    return Number.isFinite(Date.parse(iso)) ? iso : null
  }
  const fallback = Date.parse(value)
  return Number.isFinite(fallback) ? new Date(fallback).toISOString() : null
}

function extractTzidParam(rawKey: string): string | undefined {
  for (const part of rawKey.split(';').slice(1)) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim().toUpperCase() === 'TZID') {
      return part.slice(eq + 1).trim()
    }
  }
  return undefined
}

function unescapeIcsText(val: string): string {
  return val
    .replaceAll('\\n', '\n')
    .replaceAll('\\N', '\n')
    .replaceAll('\\,', ',')
    .replaceAll('\\;', ';')
    .replaceAll('\\\\', '\\')
    .trim()
}

/** RFC 5545 deterministic VEVENT parser (handles line folding, attendees, status, timestamps). */
export function parseIcsFeed(icsText: string, nowMs = Date.now()): ParsedIcsEvent[] {
  const unfolded = icsText.replace(/\r\n[ \t]/gu, '').replace(/\n[ \t]/gu, '')
  const lines = unfolded.split(/\r?\n/u)
  const events: ParsedIcsEvent[] = []
  let current: Record<string, string | string[]> | null = null

  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') {
      current = { attendees: [] }
      continue
    }
    if (line === 'END:VEVENT') {
      if (current && typeof current.uid === 'string' && typeof current.startIso === 'string') {
        const rawStatus = String(current.status ?? 'CONFIRMED').toUpperCase()
        const status: ParsedIcsEvent['status'] =
          rawStatus === 'CANCELLED' ? 'cancelled' : rawStatus === 'TENTATIVE' ? 'tentative' : 'confirmed'
        const endMs = typeof current.endIso === 'string' ? Date.parse(current.endIso) : Date.parse(current.startIso)
        const lifecycleStatus: ParsedIcsEvent['lifecycleStatus'] =
          status === 'cancelled' || (Number.isFinite(endMs) && endMs < nowMs)
            ? 'resolved'
            : typeof current.lastModifiedIso === 'string'
              ? 'progressed'
              : 'new'
        events.push({
          uid: current.uid,
          summary: typeof current.summary === 'string' && current.summary ? current.summary : current.uid,
          startIso: current.startIso,
          ...(typeof current.endIso === 'string' ? { endIso: current.endIso } : {}),
          status,
          lifecycleStatus,
          ...(typeof current.location === 'string' ? { location: current.location } : {}),
          ...(typeof current.description === 'string' ? { description: current.description } : {}),
          ...(typeof current.organizer === 'string' ? { organizer: current.organizer } : {}),
          attendees: Array.isArray(current.attendees) ? current.attendees : [],
          ...(typeof current.lastModifiedIso === 'string' ? { lastModifiedIso: current.lastModifiedIso } : {}),
        })
      }
      current = null
      continue
    }
    if (!current) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const rawKey = line.slice(0, colon)
    const val = line.slice(colon + 1)
    const propName = rawKey.split(';')[0]!.toUpperCase()
    const tzid = extractTzidParam(rawKey)
    if (propName === 'UID') current.uid = val.trim()
    else if (propName === 'SUMMARY') current.summary = unescapeIcsText(val)
    else if (propName === 'DESCRIPTION') current.description = unescapeIcsText(val)
    else if (propName === 'LOCATION') current.location = unescapeIcsText(val)
    else if (propName === 'STATUS') current.status = val.trim()
    else if (propName === 'DTSTART') {
      const iso = parseIcsDate(val, tzid)
      if (iso) current.startIso = iso
    } else if (propName === 'DTEND') {
      const iso = parseIcsDate(val, tzid)
      if (iso) current.endIso = iso
    } else if (propName === 'LAST-MODIFIED' || propName === 'DTSTAMP') {
      const iso = parseIcsDate(val, tzid)
      if (iso && (propName === 'LAST-MODIFIED' || !current.lastModifiedIso)) current.lastModifiedIso = iso
    } else if (propName === 'ORGANIZER') {
      current.organizer = val.replace(/^mailto:/iu, '').trim()
    } else if (propName === 'ATTENDEE') {
      const list = current.attendees as string[]
      const email = val.replace(/^mailto:/iu, '').trim()
      if (email) list.push(email)
    }
  }
  return events
}

export interface CalendarReaderTransport {
  readEvents(fromMs: number, toMs: number, trackedUids?: ReadonlySet<string>): Promise<readonly ParsedIcsEvent[]>
}

function localCalendarDay(nowMs: number, offsetDays: number, timeZone: string): [number, number, number] {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(nowMs)
    const map: Record<string, number> = {}
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value)
    }
    const base = new Date(Date.UTC(map.year ?? 1970, (map.month ?? 1) - 1, (map.day ?? 1) + offsetDays))
    return [base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate()]
  } catch {
    const base = new Date(nowMs + offsetDays * 86_400_000)
    return [base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate()]
  }
}

export function parseIcalBuddyText(
  raw: string,
  nowMs: number,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
): ParsedIcsEvent[] {
  const lines = raw.split(/\r?\n/u)
  const events: ParsedIcsEvent[] = []
  const wallToIso = (y: number, mo: number, d: number, hhmm: string): string | null => {
    const [hStr, mStr] = hhmm.split(':')
    const utcMs = zonedWallToUtcMs(y, mo, d, Number(hStr), Number(mStr), 0, timeZone)
    if (utcMs !== null && Number.isFinite(utcMs)) return new Date(utcMs).toISOString()
    const fallback = Date.UTC(y, mo - 1, d, Number(hStr), Number(mStr), 0)
    return Number.isFinite(fallback) ? new Date(fallback).toISOString() : null
  }
  const parseTimeSpan = (text: string): { startIso: string; endIso?: string } | null => {
    const full = /(\d{4})-(\d{2})-(\d{2})\s+(?:at\s+)?(\d{1,2}:\d{2})(?:\s*-\s*(?:(\d{4})-(\d{2})-(\d{2})\s+(?:at\s+)?)?(\d{1,2}:\d{2}))?/iu.exec(text)
    if (full) {
      const startIso = wallToIso(Number(full[1]), Number(full[2]), Number(full[3]), full[4]!)
      if (!startIso) return null
      const endIso = full[8]
        ? wallToIso(
            Number(full[5] ?? full[1]),
            Number(full[6] ?? full[2]),
            Number(full[7] ?? full[3]),
            full[8],
          ) ?? undefined
        : undefined
      return { startIso, ...(endIso ? { endIso } : {}) }
    }
    const rel = /\b(today|tomorrow|yesterday)\s+at\s+(\d{1,2}:\d{2})(?:\s*-\s*(\d{1,2}:\d{2}))?/iu.exec(text)
    if (rel) {
      const offset = rel[1]!.toLowerCase() === 'tomorrow' ? 1 : rel[1]!.toLowerCase() === 'yesterday' ? -1 : 0
      const [y, mo, d] = localCalendarDay(nowMs, offset, timeZone)
      const startIso = wallToIso(y, mo, d, rel[2]!)
      if (!startIso) return null
      const endIso = rel[3] ? wallToIso(y, mo, d, rel[3]) ?? undefined : undefined
      return { startIso, ...(endIso ? { endIso } : {}) }
    }
    const isoMatch = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/u.exec(text)
    if (isoMatch && Number.isFinite(Date.parse(isoMatch[0]))) {
      return { startIso: new Date(Date.parse(isoMatch[0])).toISOString() }
    }
    return null
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line.startsWith('•')) continue
    const summary = line.replace(/^•\s*/u, '').trim()
    let span = parseTimeSpan(summary)
    let location: string | undefined
    for (let j = i + 1; j < lines.length && !lines[j]!.trim().startsWith('•'); j++) {
      const detail = lines[j]!.trim()
      if (!detail) continue
      if (!span) span = parseTimeSpan(detail)
      if (/^location:/iu.test(detail)) location = detail.replace(/^location:\s*/iu, '').trim()
    }
    if (!span) continue
    const endMs = Date.parse(span.endIso ?? span.startIso)
    const lifecycleStatus: ParsedIcsEvent['lifecycleStatus'] = Number.isFinite(endMs) && endMs < nowMs ? 'resolved' : 'new'
    events.push({
      uid: `eventkit:${createHash('sha256').update(`${summary}|${span.startIso}`).digest('hex').slice(0, 16)}`,
      summary,
      startIso: span.startIso,
      ...(span.endIso ? { endIso: span.endIso } : {}),
      status: 'confirmed',
      lifecycleStatus,
      ...(location ? { location } : {}),
      attendees: [],
    })
  }
  return events
}

export function createIcsCalendarTransport(opts: {
  readonly mode: 'ics_file' | 'ics_url' | 'macos_eventkit'
  readonly filePath?: string
  readonly url?: string
  readonly timeZone?: string
  readonly fetchFn?: typeof fetch
  readonly execEventKit?: () => Promise<string>
  readonly nowMs?: () => number
}): CalendarReaderTransport {
  const fetchFn = opts.fetchFn ?? fetch
  const nowMs = opts.nowMs ?? (() => Date.now())
  const tz = opts.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  return {
    async readEvents(fromMs, toMs, trackedUids) {
      let events: ParsedIcsEvent[] = []
      if (opts.mode === 'ics_file' && opts.filePath) {
        const safePath = assertSafePackLocalPath(opts.filePath)
        if (!existsSync(safePath)) return []
        events = parseIcsFeed(readFileSync(safePath, 'utf8'), nowMs())
      } else if (opts.mode === 'ics_url' && opts.url) {
        const safeUrl = assertSafePackRemoteUrl(opts.url)
        const res = await fetchFn(safeUrl.toString(), {
          headers: { Accept: 'text/calendar, text/plain' },
          redirect: 'error',
        })
        if (res.status >= 300 && res.status < 400) throw new Error(`ICS feed rejected redirect HTTP ${res.status}`)
        if (!res.ok) throw new Error(`ICS feed HTTP ${res.status}`)
        events = parseIcsFeed(await res.text(), nowMs())
      } else if (opts.mode === 'macos_eventkit') {
        const raw = opts.execEventKit
          ? await opts.execEventKit()
          : (await execFileAsync('icalBuddy', ['-ic', 'Calendar', '-f', '-eep', 'notes', '-df', '%Y-%m-%d', '-tf', '%H:%M', 'eventsToday+14'], { encoding: 'utf8', timeout: 10_000 })).stdout
        events = raw.includes('BEGIN:VEVENT')
          ? parseIcsFeed(raw, nowMs())
          : parseIcalBuddyText(raw, nowMs(), tz)
      }
      // F7 (#18/#137): Retain upcoming EventKit/ICS meetings (next 14d) alongside [fromMs, toMs] & tracked UIDs.
      const upperMs = Math.max(toMs, nowMs() + 14 * 86_400_000)
      return events.filter(ev => {
        if (trackedUids?.has(ev.uid)) return true
        const timestamps = [ev.startIso, ev.endIso, ev.lastModifiedIso]
          .filter((v): v is string => typeof v === 'string')
          .map(v => Date.parse(v))
          .filter(Number.isFinite)
        return timestamps.some(t => t >= fromMs && t <= upperMs)
      })
    },
  }
}

export const CALENDAR_SOURCE_DECLARATION: NonNullable<SourceAdapter['declaration']> = {
  id: 'calendar.ics',
  platform: 'calendar',
  name: 'Calendar (ICS / EventKit)',
  version: '1.0.0',
  origin: 'builtin',
  transport: 'builtin_connector',
  configFields: [
    {
      key: 'mode',
      label: 'Calendar backend',
      kind: 'select',
      required: true,
      secret: false,
      defaultValue: 'ics_url',
      options: [
        { value: 'ics_url', label: 'ICS subscription URL' },
        { value: 'ics_file', label: 'Local .ics file' },
        { value: 'macos_eventkit', label: 'macOS Calendar (EventKit / icalBuddy)' },
      ],
    },
    { key: 'url', label: 'ICS feed URL', kind: 'url', required: false, secret: true, placeholder: 'https://…/calendar.ics' },
    { key: 'filePath', label: 'Local .ics file path', kind: 'file_path', required: false, secret: false },
    { key: 'label', label: 'Calendar name', kind: 'text', required: false, secret: false, defaultValue: 'Personal Calendar' },
    { key: 'localOnly', label: 'Local-only privacy mode', kind: 'boolean', required: false, secret: false, defaultValue: false },
  ],
  itemSchema: {
    idField: 'uid',
    statusField: 'lifecycleStatus',
    refField: 'uid',
    titleField: 'summary',
    bodyField: 'description',
    occurredAtField: 'startIso',
  },
  risk: {
    level: 'low',
    readOnly: true,
    allowedDomains: [],
    identityMode: 'owner',
    note: 'Read-only access to calendar events from ICS feed, local .ics file, or macOS Calendar.',
  },
  trusted: false,
  localOnly: false,
  pollIntervalMs: 300_000,
  sessionProjection: {
    unit: 'per-connection',
    surface: 'builtin:feed',
    supportsOutboundReply: false,
    supportedActions: [],
  },
}

const savedConfigSchema = z.object({
  mode: z.enum(['ics_file', 'ics_url', 'macos_eventkit']),
  url: z.string().url().optional(),
  filePath: z.string().min(1).optional(),
  label: z.string().trim().min(1).max(120).default('Personal Calendar'),
  timeZone: z.string().trim().min(1).max(120).optional(),
  localOnly: z.boolean().default(false),
}).strict()

export class CalendarReadConnector implements UserSessionConnector {
  readonly archiveAccess = 'private' as const
  readonly deliveryMode = 'poll' as const
  readonly pollIntervalMs = 300_000
  readonly initialHistoryMs = 14 * 86_400_000
  readonly canonicalSourceId = 'calendar.ics' as const
  readonly declaration = CALENDAR_SOURCE_DECLARATION
  readonly localOnly: boolean
  private readonly ownerRef: Ref
  private readonly streamRef: Ref
  private readonly grantVersion: string
  private readonly label: string
  private readonly transport: CalendarReaderTransport
  private readonly clock: Clock
  private readonly activeEvents = new Map<string, string>()
  private readonly pendingUidByChangeId = new Map<Ref, { readonly uid: string; readonly prevRev?: string }>()
  private revoked = false

  /** B6 (#2/#5): Restore previous committed state on capped/discarded events instead of deleting previously tracked UIDs. */
  discardUncommittedChanges(ids: readonly Ref[]): void {
    for (const id of ids) {
      const entry = this.pendingUidByChangeId.get(id)
      this.pendingUidByChangeId.delete(id)
      if (!entry) continue
      if (entry.prevRev !== undefined) this.activeEvents.set(entry.uid, entry.prevRev)
      else this.activeEvents.delete(entry.uid)
    }
  }

  commitObservedChanges(ids: readonly Ref[]): void {
    for (const id of ids) this.pendingUidByChangeId.delete(id)
  }

  constructor(opts: {
    readonly accountId: string
    readonly label: string
    readonly transport: CalendarReaderTransport
    readonly clock: Clock
    readonly localOnly?: boolean
  }) {
    this.label = opts.label
    this.transport = opts.transport
    this.clock = opts.clock
    this.localOnly = Boolean(opts.localOnly)
    this.ownerRef = formatRef({ platform: 'calendar', tenant: 'local', kind: 'participant', nativeId: opts.accountId })
    this.streamRef = formatRef({ platform: 'calendar', tenant: 'local', kind: 'conversation', nativeId: opts.accountId })
    this.grantVersion = createHash('sha256').update(JSON.stringify(['calendar', opts.accountId, opts.label])).digest('hex').slice(0, 24)
  }

  async me() {
    if (this.revoked) throw new Error('Calendar source revoked')
    return { owner: this.ownerRef, grantVersion: this.grantVersion }
  }

  async status(): Promise<{ link: Link }> {
    return { link: this.revoked ? 'revoked' : 'online' }
  }

  async resolve(alias: Ref): Promise<Ref | null> {
    return alias === this.streamRef ? this.streamRef : null
  }

  async streams(): Promise<Page<Ref>> {
    await this.me()
    return { items: [this.streamRef], gaps: [] }
  }

  async conversation(ref: Ref): Promise<Conversation | null> {
    return ref === this.streamRef ? { ref, kind: 'group', title: this.label } : null
  }

  async probe(ref: Ref): Promise<Probe> {
    return ref === this.streamRef
      ? { live: 'poll', history: 'range', actions: {} }
      : { live: 'none', history: 'none', actions: {} }
  }

  async *watch(): AsyncIterable<Change> {}

  async backfill(stream: Ref, from: string, to: string): Promise<Page<Change>> {
    await this.me()
    if (stream !== this.streamRef) return { items: [], gaps: [] }
    const fromMs = Date.parse(from)
    const toMs = Date.parse(to)
    const tracked = this.activeEvents.size > 0 ? new Set(this.activeEvents.keys()) : undefined
    const events = await this.transport.readEvents(fromMs, toMs, tracked)
    const items: Change[] = events.map(ev => {
      const rev = createHash('sha256')
        .update(JSON.stringify([ev.status, ev.lifecycleStatus, ev.summary, ev.startIso, ev.endIso ?? '', ev.location ?? '', ev.lastModifiedIso ?? '']))
        .digest('hex')
        .slice(0, 12)
      const prevRev = this.activeEvents.get(ev.uid)
      const baseIso = ev.lastModifiedIso
        ?? (ev.lifecycleStatus === 'resolved' ? (ev.endIso ?? to) : ev.startIso)
      const baseMs = Date.parse(baseIso) || toMs
      const occurredAt = prevRev && prevRev !== rev
        ? new Date(Math.max(baseMs, toMs)).toISOString()
        : baseIso
      if (ev.lifecycleStatus === 'resolved') {
        this.activeEvents.delete(ev.uid)
      } else {
        if (!this.activeEvents.has(ev.uid) && this.activeEvents.size >= 2000) {
          const oldest = this.activeEvents.keys().next().value
          if (oldest !== undefined) this.activeEvents.delete(oldest)
        }
        this.activeEvents.set(ev.uid, rev)
      }
      const changeId = formatRef({ platform: 'calendar', tenant: 'local', kind: 'message', nativeId: `${ev.uid}@${rev}` })
      this.pendingUidByChangeId.set(changeId, { uid: ev.uid, ...(prevRev !== undefined ? { prevRev } : {}) })
      return {
        // Separate stable entity ID (artifactKey='uid:'+uid) from revisioned Change ID so updates/cancellations/ended events emit cleanly (#18).
        id: changeId,
        stream: this.streamRef,
        kind: 'source.observed',
        author: this.ownerRef,
        authorKind: 'bot',
        isSelf: false,
        occurredAt,
        conversationKind: 'group',
        content: { blocks: [{ type: 'system', text: JSON.stringify(ev) }] },
      }
    })
    return { items, gaps: [] }
  }

  projectPerception(change: Readonly<Change>): SourcePerception | null {
    const block = change.content?.blocks[0]
    if (change.kind !== 'source.observed' || block?.type !== 'system') return null
    let ev: ParsedIcsEvent
    try { ev = JSON.parse(block.text) as ParsedIcsEvent } catch { return null }
    return {
      kind: 'artifact',
      artifactKind: 'calendar_meeting',
      artifactKey: `uid:${ev.uid}`,
      title: ev.summary,
      summary: `${ev.summary} (${ev.startIso}${ev.location ? ` @ ${ev.location}` : ''})`,
      state: ev.status === 'cancelled' || ev.lifecycleStatus === 'resolved'
        ? 'closed'
        : ev.lifecycleStatus === 'progressed' ? 'updated' : 'open',
      audienceScope: 'system:calendar',
      authorId: change.author,
      explicitRefs: [`uid:${ev.uid}`],
      sensitivity: 'normal',
      attributes: {
        uid: ev.uid,
        startIso: ev.startIso,
        ...(ev.endIso ? { endIso: ev.endIso } : {}),
        status: ev.status,
        lifecycleStatus: ev.lifecycleStatus,
        attendeeCount: ev.attendees.length,
      },
    }
  }

  async write(): Promise<WriteResult> { return { state: 'unsupported' } }
  async reconcile(): Promise<WriteResult> { return { state: 'unsupported' } }
  async revoke() { this.revoked = true }
}

export function createCalendarSource(opts: {
  readonly transport?: CalendarReaderTransport
  readonly fetchFn?: typeof fetch
  readonly execEventKit?: () => Promise<string>
} = {}): SourceAdapter {
  const setup: ConnectorSetup = {
    connectorId: 'calendar-ics',
    account(vault) {
      const raw = vault.getSecret(CALENDAR_VAULT_KEY)
      if (!raw) return null
      try {
        const cfg = savedConfigSchema.parse(JSON.parse(raw))
        const id = createHash('sha256').update(cfg.url ?? cfg.filePath ?? cfg.mode).digest('hex').slice(0, 16)
        return { id, label: cfg.label }
      } catch { return null }
    },
    async submit(input, { vault }) {
      const cleaned = input && typeof input === 'object' && !Array.isArray(input)
        ? Object.fromEntries(
            Object.entries(input as Record<string, unknown>)
              .filter(([k, v]) => k !== 'step' && !(typeof v === 'string' && v.trim() === ''))
              .map(([k, v]) => [k, k === 'localOnly' && typeof v === 'string' ? v === 'true' : v]),
          )
        : input
      const parsed = savedConfigSchema.safeParse(cleaned)
      if (!parsed.success) {
        return {
          state: 'input_required',
          step: 'configure',
          fields: [
            { name: 'mode', label: '日历从哪来', secret: false, options: [
              { value: 'ics_url', label: '订阅地址（.ics 链接）' },
              { value: 'ics_file', label: '本机的 .ics 文件' },
              { value: 'macos_eventkit', label: '这台 Mac 的系统日历（要先装 icalBuddy）' },
            ] },
            { name: 'url', label: '订阅地址', secret: true, placeholder: 'https://…/calendar.ics' },
            { name: 'filePath', label: '.ics 文件的位置', secret: false },
            { name: 'label', label: '给它起个名字', secret: false, placeholder: '我的日历' },
          ],
          hint: '只读。选「订阅地址」就填链接，选「本机的 .ics 文件」就填文件位置，系统日历两样都不用填。',
        }
      }
      if (parsed.data.mode === 'ics_url' && !parsed.data.url) throw new ConnectorSetupError(400, 'ICS URL is required')
      if (parsed.data.mode === 'ics_file' && !parsed.data.filePath) throw new ConnectorSetupError(400, 'Local .ics filePath is required')
      vault.setSecret(CALENDAR_VAULT_KEY, JSON.stringify(parsed.data))
      const id = createHash('sha256').update(parsed.data.url ?? parsed.data.filePath ?? parsed.data.mode).digest('hex').slice(0, 16)
      return { state: 'connected', account: { id, label: parsed.data.label } }
    },
    async disconnect({ vault }) {
      vault.deleteSecret(CALENDAR_VAULT_KEY)
    },
  }

  return defineSource({
    id: 'calendar.ics',
    platform: 'calendar',
    connectorId: 'calendar-ics',
    name: 'Calendar (ICS / EventKit)',
    identity: 'owner',
    capabilities: { history: true, realtime: false, send: false, media: false },
    risk: { level: 'low', note: CALENDAR_SOURCE_DECLARATION.risk.note },
    trusted: false,
    localOnly: false,
    declaration: CALENDAR_SOURCE_DECLARATION,
    setup,
    connect({ clock, vault }) {
      const raw = vault.getSecret(CALENDAR_VAULT_KEY)
      if (!raw) throw new ConnectorSetupError(401, 'Calendar source is not configured')
      const cfg = savedConfigSchema.parse(JSON.parse(raw))
      const account = setup.account(vault)!
      const transport = opts.transport ?? createIcsCalendarTransport({
        mode: cfg.mode,
        url: cfg.url,
        filePath: cfg.filePath,
        timeZone: cfg.timeZone,
        fetchFn: opts.fetchFn,
        execEventKit: opts.execEventKit,
        nowMs: () => clock.now().getTime(),
      })
      return new CalendarReadConnector({
        accountId: account.id,
        label: cfg.label,
        transport,
        clock,
        localOnly: cfg.localOnly,
      })
    },
  })
}
