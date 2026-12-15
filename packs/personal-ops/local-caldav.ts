import { createHash } from 'node:crypto'
import type { ActionIntent } from '../../core/sdk/index.ts'
import type { CalendarEventItem, PersonalOpsTransport } from './index.ts'

export interface LocalCalendarOptions {
  collectionUrl?: string
  calendarUrl?: string
  account: string
  authorization?: string
  username?: string
  password?: string
}

export interface LocalCalendarTransport extends PersonalOpsTransport {
  calendarAccount: string
  sendCalendarInvite(intent: ActionIntent): Promise<{ externalId: string }>
  readCalendarEvent(id: string): Promise<CalendarEventItem | undefined>
  listCalendarEvents(
    startOrInput?: string | { startIso?: string; endIso?: string },
    endIso?: string,
  ): Promise<CalendarEventItem[]>
}

function stamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.0{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    throw Object.assign(new Error('Expected an instant with second precision'), { deterministicFailure: true })
  }
  return new Date(value).toISOString().replace(/[-:]/g, '').replace('.000', '')
}

function instant(value: string | undefined): string {
  if (!value || !/^\d{8}T\d{6}Z$/.test(value)) throw new Error('Expected a UTC calendar instant')
  return value.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, '$1-$2-$3T$4:$5:$6Z')
}

function unescapeIcsText(raw: string): string {
  return raw.replace(/\\([nN,;\\])/gu, (_, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch))
}

function unescapeXmlText(raw: string): string {
  const stripped = raw.trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/iu, '$1')
  return stripped
    .replace(/&#13;/gu, '\r')
    .replace(/&#10;/gu, '\n')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&amp;/gu, '&')
}

function parseIcsDateToIso(rawVal: string | undefined): { iso: string; dateOnly: boolean } | null {
  const clean = rawVal?.trim()
  if (!clean) return null
  if (/^\d{8}T\d{6}Z$/u.test(clean)) {
    return { iso: clean.replace(/^(....)(..)(..)T(..)(..)(..)Z$/u, '$1-$2-$3T$4:$5:$6Z'), dateOnly: false }
  }
  if (/^\d{8}T\d{6}$/u.test(clean)) {
    return { iso: clean.replace(/^(....)(..)(..)T(..)(..)(..)$/u, '$1-$2-$3T$4:$5:$6Z'), dateOnly: false }
  }
  if (/^\d{8}$/u.test(clean)) {
    return { iso: clean.replace(/^(....)(..)(..)$/u, '$1-$2-$3T00:00:00Z'), dateOnly: true }
  }
  const parsedMs = Date.parse(clean)
  if (Number.isFinite(parsedMs)) {
    return { iso: new Date(parsedMs).toISOString().replace('.000Z', 'Z'), dateOnly: false }
  }
  return null
}

function parseIcsEventsFromText(rawIcs: string, fallbackId?: string): CalendarEventItem[] {
  const unfolded = rawIcs.replace(/\r?\n[ \t]/gu, '')
  const lines = unfolded.split(/\r?\n/u)
  const out: CalendarEventItem[] = []
  let inVevent = false
  let nestedDepth = 0
  let props: Map<string, string> = new Map()
  let attendees: string[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (!inVevent) {
      if (trimmed.toUpperCase() === 'BEGIN:VEVENT') {
        inVevent = true
        nestedDepth = 0
        props = new Map()
        attendees = []
      }
      continue
    }
    const upper = trimmed.toUpperCase()
    if (upper.startsWith('BEGIN:')) {
      nestedDepth += 1
      continue
    }
    if (upper === 'END:VEVENT' && nestedDepth === 0) {
      inVevent = false
      const statusRaw = (props.get('STATUS') ?? 'CONFIRMED').trim().toUpperCase()
      if (statusRaw !== 'CANCELLED') {
        const startParsed = parseIcsDateToIso(props.get('DTSTART'))
        const endParsed = parseIcsDateToIso(props.get('DTEND'))
        if (startParsed) {
          const startMs = Date.parse(startParsed.iso)
          const fallbackEndIso = startParsed.dateOnly
            ? new Date(startMs + 86_400_000).toISOString().replace('.000Z', 'Z')
            : startParsed.iso
          const endIso = endParsed?.iso ?? fallbackEndIso
          const uid = props.get('UID')?.trim() || fallbackId || ''
          const summary = props.get('SUMMARY') !== undefined ? unescapeIcsText(props.get('SUMMARY')!) : uid
          const location = props.get('LOCATION') ? unescapeIcsText(props.get('LOCATION')!).trim() : undefined
          const description = props.get('DESCRIPTION') ? unescapeIcsText(props.get('DESCRIPTION')!).trim() : undefined
          const organizerRaw = props.get('ORGANIZER')?.trim().replace(/^mailto:/iu, '').trim()
          if (uid && Number.isFinite(startMs) && Number.isFinite(Date.parse(endIso))) {
            out.push({
              eventId: uid,
              title: summary || '(untitled)',
              startIso: startParsed.iso,
              endIso,
              attendees,
              ...(location ? { location } : {}),
              ...(description ? { description } : {}),
              ...(organizerRaw ? { organizer: organizerRaw } : {}),
              status: statusRaw === 'TENTATIVE' ? 'tentative' : 'confirmed',
            })
          }
        }
      }
      continue
    }
    if (upper.startsWith('END:') && nestedDepth > 0) {
      nestedDepth -= 1
      continue
    }
    if (nestedDepth > 0) continue

    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const propName = line.slice(0, colon).split(';')[0]!.trim().toUpperCase()
    const propVal = line.slice(colon + 1)
    if (propName === 'ATTENDEE') {
      const addr = propVal.trim().replace(/^mailto:/iu, '').trim()
      if (addr) attendees.push(addr)
    } else if (!props.has(propName)) {
      props.set(propName, propVal)
    }
  }
  return out
}

function extractMultistatusResources(xml: string, collection: URL): {
  inlineCalendarBodies: Array<{ body: string; fallbackId?: string }>
  icsUrls: Array<{ url: URL; fallbackId: string }>
} {
  const inlineCalendarBodies: Array<{ body: string; fallbackId?: string }> = []
  const icsUrls: Array<{ url: URL; fallbackId: string }> = []
  const seenUrls = new Set<string>()
  const responseRe = /<(?:[A-Za-z0-9_.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?response>/giu
  const hrefRe = /<(?:[A-Za-z0-9_.-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?href>/iu
  const calDataRe = /<(?:[A-Za-z0-9_.-]+:)?calendar-data\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?calendar-data>/iu

  const resolveSafeIcsTarget = (rawHref: string): { url: URL; fallbackId: string } | null => {
    const cleanHref = unescapeXmlText(rawHref).trim()
    if (!cleanHref) return null
    let resolved: URL
    try {
      resolved = new URL(cleanHref, collection)
    } catch {
      return null
    }
    if (
      resolved.origin !== collection.origin
      || resolved.username
      || resolved.password
      || resolved.search
      || resolved.hash
      || !resolved.pathname.startsWith(collection.pathname)
      || resolved.pathname === collection.pathname
      || !resolved.pathname.toLowerCase().endsWith('.ics')
    ) {
      return null
    }
    const baseSeg = decodeURIComponent(resolved.pathname.split('/').pop() ?? '').replace(/\.ics$/iu, '')
    return { url: resolved, fallbackId: baseSeg }
  }

  let match: RegExpExecArray | null
  let matchedAnyResponse = false
  while ((match = responseRe.exec(xml)) !== null) {
    matchedAnyResponse = true
    const block = match[1] ?? ''
    const hrefMatch = hrefRe.exec(block)
    const target = hrefMatch?.[1] ? resolveSafeIcsTarget(hrefMatch[1]) : null
    const calDataMatch = calDataRe.exec(block)
    if (calDataMatch?.[1]) {
      const body = unescapeXmlText(calDataMatch[1])
      if (body.includes('BEGIN:VEVENT')) {
        inlineCalendarBodies.push({ body, fallbackId: target?.fallbackId })
        continue
      }
    }
    if (target && !seenUrls.has(target.url.href)) {
      seenUrls.add(target.url.href)
      icsUrls.push(target)
    }
  }

  if (!matchedAnyResponse) {
    const globalHrefRe = /<(?:[A-Za-z0-9_.-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?href>/giu
    while ((match = globalHrefRe.exec(xml)) !== null) {
      const target = match[1] ? resolveSafeIcsTarget(match[1]) : null
      if (target && !seenUrls.has(target.url.href)) {
        seenUrls.add(target.url.href)
        icsUrls.push(target)
      }
    }
  }

  return { inlineCalendarBodies, icsUrls }
}

// Local CalDAV reservations and WebDAV collection queries. The collection is pinned by account configuration.
export function localCalendarTransport(config: LocalCalendarOptions): LocalCalendarTransport {
  const rawCollectionUrl = config.collectionUrl ?? (
    config.calendarUrl
      ? (config.calendarUrl.endsWith('/') ? config.calendarUrl : `${config.calendarUrl}/`)
      : ''
  )
  const collection = new URL(rawCollectionUrl)
  if (
    collection.protocol !== 'http:'
    || collection.hostname !== '127.0.0.1'
    || collection.username
    || collection.password
    || collection.search
    || collection.hash
    || !collection.pathname.endsWith('/')
    || !config.account.trim()
  ) {
    throw new Error('Expected a pinned loopback CalDAV collection')
  }
  const authHeader = config.authorization
    ?? (config.username !== undefined && config.password !== undefined
      ? `Basic ${Buffer.from(`${config.username}:${config.password}`, 'utf8').toString('base64')}`
      : undefined)
  const tenant = createHash('sha256').update(JSON.stringify([collection.href, config.account])).digest('hex')
  const buildHeaders = (extra?: HeadersInit): HeadersInit => ({
    ...(authHeader ? { Authorization: authHeader } : {}),
    ...(extra ?? {}),
  })
  const request = (id: string, init: RequestInit = {}) => {
    if (!/^[a-f0-9]{64}$/.test(id)) {
      throw Object.assign(new Error('Invalid calendar object ID'), { deterministicFailure: true })
    }
    return fetch(new URL(id + '.ics', collection), {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: buildHeaders(init.headers),
    })
  }
  return {
    calendarAccount: tenant,
    async sendCalendarInvite(intent) {
      const p = intent.payload ?? {}
      const update = intent.kind === 'reschedule_event'
      if (
        intent.target !== config.account
        || (!update && intent.kind !== 'create_event')
        || typeof p.title !== 'string'
        || !p.title.trim()
        || /[\u0000-\u001f\u007f]/u.test(p.title)
        || typeof p.requestId !== 'string'
        || !p.requestId.trim()
        || (p.attendees !== undefined && (!Array.isArray(p.attendees) || p.attendees.length))
        || p.notes
        || p.location
      ) {
        throw Object.assign(
          new Error('Expected a named personal reservation on the configured calendar, without participants'),
          { deterministicFailure: true },
        )
      }
      const start = stamp(p.startIso)
      const end = stamp(p.endIso)
      if (end <= start) throw Object.assign(new Error('Invalid event interval'), { deterministicFailure: true })
      const id = update ? String(p.eventId) : createHash('sha256').update(JSON.stringify([tenant, p.requestId])).digest('hex')
      const title = p.title.replace(/[\\;,]/g, x => '\\' + x)
      // A replacement may modify only a simple personal reservation created
      // by this transport. Never discard a provider's extra calendar fields.
      let condition: Record<string,string> = { 'If-None-Match':'*' }
      if (update) {
        const stale = () => Object.assign(new Error('Reservation changed or unsupported'),{deterministicFailure:true})
        if (p.calendarAccount !== tenant || typeof p.expectedETag !== 'string' ||
            !/^"[^"\s]+"$/u.test(p.expectedETag)) throw stale()
        const prev = await request(id)
        if (!prev.ok || prev.headers.get('etag') !== p.expectedETag) throw stale()
        const lines = (await prev.text()).replace(/\r?\n[ \t]/gu,'').split(/\r?\n/u)
        const fields = lines.slice(4,9)
        if (lines.length !== 12 || lines[0] !== 'BEGIN:VCALENDAR' || lines[1] !== 'VERSION:2.0' ||
            lines[2] !== 'PRODID:-//SupaMec//Personal Calendar//EN' || lines[3] !== 'BEGIN:VEVENT' ||
            !fields.includes('UID:'+id) || !fields.some(line=>/^DTSTAMP:\d{8}T\d{6}Z$/u.test(line)) ||
            !fields.includes('DTSTART:'+stamp(p.previousStartIso)) || !fields.includes('DTEND:'+stamp(p.previousEndIso)) ||
            !fields.includes('SUMMARY:'+title) || lines[9] !== 'END:VEVENT' || lines[10] !== 'END:VCALENDAR' ||
            lines[11] !== '') throw stale()
        condition = { 'If-Match': p.expectedETag }
      }
      const body = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//SupaMec//Personal Calendar//EN',
        'BEGIN:VEVENT',
        'UID:' + id,
        'DTSTAMP:' + stamp(new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')),
        'DTSTART:' + start,
        'DTEND:' + end,
        'SUMMARY:' + title,
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n')
      const response = await request(id, {
        method: 'PUT',
        headers: { ...condition, 'Content-Type': 'text/calendar; charset=utf-8' },
        body,
      })
      if (update && response.status === 412) throw Object.assign(new Error('Calendar version changed'), {deterministicFailure:true})
      if (!response.ok && response.status !== 412) throw new Error('CalDAV PUT returned HTTP ' + response.status)
      return { externalId: id }
    },
    async readCalendarEvent(id): Promise<CalendarEventItem | undefined> {
      const response = await request(id)
      if (response.status === 404) return
      if (!response.ok) throw new Error('CalDAV GET returned HTTP ' + response.status)
      const lines = (await response.text()).replace(/\r?\n[ \t]/g, '').split(/\r?\n/)
      const start = lines.indexOf('BEGIN:VEVENT')
      const end = lines.indexOf('END:VEVENT')
      if (start < 0 || end < start || lines.lastIndexOf('BEGIN:VEVENT') !== start) return
      const fields = new Map<string, string>()
      for (const line of lines.slice(start + 1, end)) {
        const colon = line.indexOf(':')
        const name = line.slice(0, colon).split(';')[0]!.toUpperCase()
        if (['ATTENDEE', 'RRULE', 'RDATE', 'EXDATE', 'RECURRENCE-ID', 'BEGIN'].includes(name) || fields.has(name)) return
        fields.set(name, line.slice(colon + 1))
      }
      if (fields.get('UID') !== id || !fields.has('SUMMARY') || ['CANCELLED', 'TENTATIVE'].includes(fields.get('STATUS') ?? '')) return
      return {
        eventId: id,
        etag: response.headers.get('etag') ?? undefined,
        title: fields.get('SUMMARY')!.replace(/\\([,;\\])/g, '$1'),
        startIso: instant(fields.get('DTSTART')),
        endIso: instant(fields.get('DTEND')),
        attendees: [],
        status: 'confirmed',
      }
    },
    async listCalendarEvents(
      startOrInput?: string | { startIso?: string; endIso?: string },
      endIsoArg?: string,
    ): Promise<CalendarEventItem[]> {
      const startIso = typeof startOrInput === 'string' ? startOrInput : startOrInput?.startIso
      const endIso = typeof startOrInput === 'string' ? endIsoArg : startOrInput?.endIso
      const rangeStartMs = startIso ? Date.parse(startIso) : undefined
      const rangeEndMs = endIso ? Date.parse(endIso) : undefined

      let listResponse = await fetch(collection, {
        method: 'PROPFIND',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: buildHeaders({
          Depth: '1',
          'Content-Type': 'application/xml; charset=utf-8',
        }),
        body: '<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:prop><D:getetag/><D:getcontenttype/></D:prop></D:propfind>',
      })
      if (listResponse.status === 405 || listResponse.status === 501) {
        listResponse = await fetch(collection, {
          method: 'REPORT',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          headers: buildHeaders({
            Depth: '1',
            'Content-Type': 'application/xml; charset=utf-8',
          }),
          body: '<?xml version="1.0" encoding="utf-8" ?><C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter></C:calendar-query>',
        })
      }
      if (listResponse.status === 404) return []
      if (!listResponse.ok && listResponse.status !== 207) {
        throw new Error('CalDAV list returned HTTP ' + listResponse.status)
      }

      const xml = await listResponse.text()
      const { inlineCalendarBodies, icsUrls } = extractMultistatusResources(xml, collection)
      const byUid = new Map<string, CalendarEventItem>()

      for (const inline of inlineCalendarBodies) {
        for (const ev of parseIcsEventsFromText(inline.body, inline.fallbackId)) {
          byUid.set(ev.eventId, ev)
        }
      }
      for (const item of icsUrls) {
        const res = await fetch(item.url, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          headers: buildHeaders(),
        })
        if (res.status === 404) continue
        if (!res.ok) throw new Error('CalDAV GET returned HTTP ' + res.status)
        const icsText = await res.text()
        for (const ev of parseIcsEventsFromText(icsText, item.fallbackId)) {
          byUid.set(ev.eventId, ev)
        }
      }

      const filtered: CalendarEventItem[] = []
      for (const ev of byUid.values()) {
        const evStartMs = Date.parse(ev.startIso)
        const evEndMs = Date.parse(ev.endIso)
        if (!Number.isFinite(evStartMs) || !Number.isFinite(evEndMs)) continue
        if (rangeStartMs !== undefined && Number.isFinite(rangeStartMs)) {
          const afterStart = evEndMs > rangeStartMs || (evEndMs === evStartMs && evEndMs >= rangeStartMs)
          if (!afterStart) continue
        }
        if (rangeEndMs !== undefined && Number.isFinite(rangeEndMs)) {
          const beforeEnd = evStartMs < rangeEndMs || (evEndMs === evStartMs && evStartMs <= rangeEndMs)
          if (!beforeEnd) continue
        }
        filtered.push(ev)
      }

      return filtered.sort(
        (a, b) => Date.parse(a.startIso) - Date.parse(b.startIso) || a.eventId.localeCompare(b.eventId),
      )
    },
  }
}
