import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  type ActionIntent,
  formatRef,
  type McpShapeTool,
  type Obligation,
  type WriteResult,
} from '../../core/sdk/index.ts'
import type {
  ChannelWriter,
  LoopLedgerPort,
  PackKVStore,
  PackWebhookEventContext,
  BuiltinScenarioPack,
} from '../../core/sdk/pack.ts'
import {
  localCalendarTransport,
  type LocalCalendarOptions,
  type LocalCalendarTransport,
} from './local-caldav.ts'
import {
  buildSmtpMessageFromIntent,
  computeSmtpDeterministicId,
  extractEnvelopeAddress,
  reconcileSmtpMessage,
  resolveIntentIdempotencyKey,
  sendSmtpMessage,
  smtpReconcileToWriteResult,
  type SmtpDeliveryError,
  type SmtpOutboundMessage,
  type SmtpReconcileResult,
  type SmtpSendResult,
  type SmtpTransportConfig,
} from './local-smtp.ts'

export {
  buildSmtpMessageFromIntent,
  computeSmtpDeterministicId,
  extractEnvelopeAddress,
  localCalendarTransport,
  reconcileSmtpMessage,
  sendSmtpMessage,
  smtpReconcileToWriteResult,
  type LocalCalendarOptions,
  type LocalCalendarTransport,
  type SmtpDeliveryError,
  type SmtpOutboundMessage,
  type SmtpReconcileResult,
  type SmtpSendResult,
  type SmtpTransportConfig,
}

export interface CalendarEventItem {
  eventId: string
  etag?: string
  title: string
  startIso: string
  endIso: string
  attendees: string[]
  location?: string
  description?: string
  organizer?: string
  status?: 'confirmed' | 'tentative' | 'cancelled'
}

export interface MailThreadItem {
  threadId: string
  subject: string
  from: string
  to: string[]
  cc?: string[]
  snippet: string
  receivedAtIso: string
  unread: boolean
  actionRequired?: boolean
  dueIso?: string
}

export interface PersonalOpsTransport {
  calendarAccount?: string
  readCalendarEvent?(id: string): Promise<CalendarEventItem | undefined>
  listCalendarEvents?(rangeStartIso: string, rangeEndIso: string): Promise<CalendarEventItem[]>
  sendCalendarInvite?(intent: ActionIntent): Promise<{ externalId: string }>
  listMailThreads?(opts?: { unreadOnly?: boolean; limit?: number }): Promise<MailThreadItem[]>
  sendMail?(intent: ActionIntent): Promise<{ messageId?: string; delivered?: boolean }>
}

export interface CreatePersonalOpsPackOptions {
  transport?: PersonalOpsTransport
  caldav?: LocalCalendarOptions
  smtp?: Partial<SmtpTransportConfig>
  smtpHost?: string
  smtpPort?: number | string
  smtpFrom?: string
  smtpUsername?: string
  smtpPassword?: string
  smtpHeloHost?: string
  smtpTimeoutMs?: number | string
  smtpMaildir?: string
  env?: NodeJS.ProcessEnv
  defaultOwner?: string
  largeAudienceThreshold?: number
}

function resolveEffectiveTransport(opts: CreatePersonalOpsPackOptions): PersonalOpsTransport | undefined {
  const env = opts.env ?? process.env
  const envCalUrl = (env.SUPAMEC_CALDAV_URL ?? env.MEC_CALDAV_URL ?? '').trim()
  const envCalAccount = (env.SUPAMEC_CALDAV_ACCOUNT ?? env.MEC_CALDAV_ACCOUNT ?? opts.defaultOwner ?? 'owner').trim()
  const calOpts: LocalCalendarOptions | undefined = opts.caldav ?? (
    envCalUrl
      ? {
          collectionUrl: envCalUrl.endsWith('/') ? envCalUrl : `${envCalUrl}/`,
          account: envCalAccount,
          authorization: env.SUPAMEC_LOCAL_CALDAV_AUTH ?? env.SUPAMEC_CALDAV_AUTH,
          username: env.SUPAMEC_CALDAV_USERNAME ?? env.MEC_CALDAV_USERNAME,
          password: env.SUPAMEC_CALDAV_PASSWORD ?? env.MEC_CALDAV_PASSWORD,
        }
      : undefined
  )
  if (!calOpts) return opts.transport
  const calTransport = localCalendarTransport(calOpts)
  if (!opts.transport) return calTransport
  const merged: PersonalOpsTransport = { ...calTransport }
  for (const [key, val] of Object.entries(opts.transport)) {
    if (val !== undefined) {
      ;(merged as Record<string, unknown>)[key] = val
    }
  }
  return merged
}

export function resolvePersonalOpsSmtpConfig(opts: CreatePersonalOpsPackOptions = {}): {
  configured: boolean
  config: SmtpTransportConfig
  maildirPath?: string
} {
  const env = opts.env ?? process.env
  const rawHost = opts.smtp?.host ?? opts.smtpHost ?? env.SUPAMEC_SMTP_HOST ?? env.MEC_SMTP_HOST ?? ''
  const rawPort = opts.smtp?.port ?? opts.smtpPort ?? env.SUPAMEC_SMTP_PORT ?? env.MEC_SMTP_PORT
  const parsedPort = typeof rawPort === 'number' ? rawPort : (typeof rawPort === 'string' && rawPort.trim() ? Number(rawPort.trim()) : Number.NaN)
  const from = (opts.smtp?.from ?? opts.smtpFrom ?? env.SUPAMEC_SMTP_FROM ?? env.MEC_SMTP_FROM ?? '').trim() || undefined
  const username = opts.smtp?.username ?? opts.smtpUsername ?? env.SUPAMEC_SMTP_USERNAME ?? env.SUPAMEC_SMTP_USER ?? env.MEC_SMTP_USERNAME
  const password = opts.smtp?.password ?? opts.smtpPassword ?? env.SUPAMEC_SMTP_PASSWORD ?? env.SUPAMEC_SMTP_PASS ?? env.MEC_SMTP_PASSWORD
  const heloHost = (opts.smtp?.heloHost ?? opts.smtpHeloHost ?? env.SUPAMEC_SMTP_HELO ?? env.MEC_SMTP_HELO ?? '').trim() || undefined
  const rawTimeout = opts.smtp?.timeoutMs ?? opts.smtpTimeoutMs ?? env.SUPAMEC_SMTP_TIMEOUT_MS ?? env.MEC_SMTP_TIMEOUT_MS
  const parsedTimeout = typeof rawTimeout === 'number' ? rawTimeout : (typeof rawTimeout === 'string' && rawTimeout.trim() ? Number(rawTimeout.trim()) : undefined)
  const maildirPath = (opts.smtp?.maildirPath ?? opts.smtpMaildir ?? env.SUPAMEC_SMTP_MAILDIR ?? env.MEC_SMTP_MAILDIR ?? '').trim() || undefined
  const hasExplicitSmtp = opts.smtp !== undefined || Boolean(rawHost.trim()) || rawPort !== undefined
  return {
    configured: hasExplicitSmtp,
    maildirPath,
    config: {
      host: rawHost.trim(),
      port: parsedPort,
      ...(from ? { from } : {}),
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(heloHost ? { heloHost } : {}),
      ...(parsedTimeout !== undefined && Number.isFinite(parsedTimeout) ? { timeoutMs: parsedTimeout } : {}),
      ...(maildirPath ? { maildirPath } : {}),
      ...(opts.smtp?.createConnection ? { createConnection: opts.smtp.createConnection } : {}),
    },
  }
}

export interface ScheduleConflictPair {
  eventA: CalendarEventItem
  eventB: CalendarEventItem
  overlapMinutes: number
}

export function detectCalendarConflicts(events: readonly CalendarEventItem[]): ScheduleConflictPair[] {
  const active = events
    .filter(e => e.status !== 'cancelled')
    .map(e => ({ item: e, startMs: Date.parse(e.startIso), endMs: Date.parse(e.endIso) }))
    .filter(e => Number.isFinite(e.startMs) && Number.isFinite(e.endMs) && e.endMs > e.startMs)
    .sort((a, b) => a.startMs - b.startMs)

  const conflicts: ScheduleConflictPair[] = []
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i]!
      const b = active[j]!
      if (b.startMs >= a.endMs) break
      const overlapMs = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs)
      if (overlapMs > 0) {
        conflicts.push({
          eventA: a.item,
          eventB: b.item,
          overlapMinutes: Math.max(1, Math.round(overlapMs / 60_000)),
        })
      }
    }
  }
  return conflicts
}

function resolveToolPorts(ctx: unknown): {
  owner: string
  packKv?: PackKVStore
  loopLedger?: LoopLedgerPort
  dualBrain?: { writePage: (inp: Record<string, unknown>) => Promise<unknown> }
} {
  const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
    owner?: string
    store?: { packKv?: PackKVStore; openLoops?: LoopLedgerPort }
    packKv?: PackKVStore
    loopLedger?: LoopLedgerPort
    dualBrain?: { writePage: (inp: Record<string, unknown>) => Promise<unknown> }
  }
  return {
    owner: rec.owner?.trim() || 'owner',
    packKv: rec.packKv ?? rec.store?.packKv,
    loopLedger: rec.loopLedger ?? rec.store?.openLoops,
    dualBrain: rec.dualBrain,
  }
}

function createPersonalOpsChannelWriters(opts: CreatePersonalOpsPackOptions = {}): ChannelWriter[] {
  const largeThreshold = Math.max(3, opts.largeAudienceThreshold ?? 10)
  const effectiveTransport = resolveEffectiveTransport(opts)

  const calendarWriter: ChannelWriter = {
    channelId: 'calendar_invite',
    displayName: 'Calendar Invite & Reschedule',
    previewDiff(intent) {
      const p = (intent.payload ?? {}) as Record<string, unknown>
      const attendees = Array.isArray(p.attendees) ? p.attendees.map(String) : []
      const windowText = p.startIso && p.endIso ? `${String(p.startIso)} -> ${String(p.endIso)}` : 'unspecified'
      return {
        summary: `[calendar_invite] ${intent.kind} "${String(p.title ?? intent.target)}" (${windowText}, ${attendees.length} attendees)`,
        target: intent.target,
        diff: JSON.stringify({ title: p.title, startIso: p.startIso, endIso: p.endIso, attendees, notes: p.notes }, null, 2),
      }
    },
    redlineCheck(intent) {
      const p = (intent.payload ?? {}) as Record<string, unknown>
      const attendees = Array.isArray(p.attendees) ? p.attendees.map(String) : []
      const hitRedlines: string[] = []
      if (!intent.redLines.includes('commitment')) {
        hitRedlines.push('commitment')
      }
      if (attendees.length >= largeThreshold && !intent.redLines.includes('large_audience')) {
        hitRedlines.push('large_audience')
      }
      if (hitRedlines.length > 0) {
        return {
          blocked: true,
          redLines: hitRedlines,
          reason: `Calendar invites require explicit owner confirmation for redlines: ${hitRedlines.join(', ')}`,
        }
      }
      return {
        blocked: false,
        redLines: attendees.length >= largeThreshold ? ['commitment', 'large_audience'] : ['commitment'],
      }
    },
    async write(intent, grant): Promise<WriteResult> {
      if (!grant) {
        return { state: 'denied' }
      }
      const check = calendarWriter.redlineCheck!(intent)
      const resolved = check instanceof Promise ? await check : check
      if (resolved.blocked) {
        return { state: 'denied' }
      }
      const transport = effectiveTransport
      if (!transport?.sendCalendarInvite) return { state: 'unsupported', evidence: { kind: 'not_configured' } }
      const { externalId } = await transport.sendCalendarInvite(intent)
      const start = intent.payload?.startIso
      const end = intent.payload?.endIso
      if (externalId?.trim() && typeof start === 'string' && typeof end === 'string') {
        const events = transport.readCalendarEvent
          ? [await transport.readCalendarEvent(externalId).catch(() => undefined)]
          : await transport.listCalendarEvents?.(start, end).catch(() => []) ?? []
        const attendees = intent.payload?.attendees
        const normalized = (items: unknown[]) => JSON.stringify(items.map(a => String(a).trim().toLowerCase()).sort())
        const event = events.find(e => e && e.eventId === externalId && e.status !== 'cancelled' &&
          (intent.kind !== 'reschedule_event' || (intent.payload.eventId === externalId &&
            intent.payload.calendarAccount === transport.calendarAccount && e.status === 'confirmed' &&
            !!e.etag && e.etag !== intent.payload.expectedETag)) &&
          Date.parse(e.startIso) === Date.parse(start) && Date.parse(e.endIso) === Date.parse(end) &&
          (intent.payload?.title === undefined || intent.payload.title === e.title) &&
          normalized(Array.isArray(attendees) ? attendees : []) === normalized(e.attendees))
        if (event) return {
          state: 'confirmed',
          receipt: formatRef({ platform: 'calendar', tenant: transport.calendarAccount ?? 'personal', kind: 'entity', nativeId: externalId }),
          evidence: { kind: 'read_back', reference: event.eventId, version: event.startIso + '/' + event.endIso },
        }
      }
      return { state: 'unknown', evidence: { kind: 'provider_accepted', reference: externalId || undefined } }
    },
  }

  const mailWriter: ChannelWriter = {
    channelId: 'mail_outbound',
    displayName: 'Universal Outbound Email',
    previewDiff(intent) {
      const p = (intent.payload ?? {}) as Record<string, unknown>
      const to = Array.isArray(p.to) ? p.to.map(String) : [intent.target]
      const cc = Array.isArray(p.cc) ? p.cc.map(String) : []
      const bcc = Array.isArray(p.bcc) ? p.bcc.map(String) : []
      return {
        summary: `[mail_outbound] Subject: "${String(p.subject ?? '(no subject)')}" -> To: ${to.join(', ')}${cc.length > 0 ? ` (CC[${cc.length}]: ${cc.join(', ')})` : ''}${bcc.length > 0 ? ` (BCC[${bcc.length}]: ${bcc.join(', ')})` : ''}`,
        target: intent.target,
        ...(typeof p.body === 'string' ? { diff: p.body } : {}),
        metadata: { to, cc, bcc, totalRecipients: to.length + cc.length + bcc.length },
      }
    },
    redlineCheck(intent) {
      const p = (intent.payload ?? {}) as Record<string, unknown>
      const to = Array.isArray(p.to) ? p.to.map(String) : (typeof p.to === 'string' ? [p.to] : [intent.target])
      const cc = Array.isArray(p.cc) ? p.cc.map(String) : []
      const bcc = Array.isArray(p.bcc) ? p.bcc.map(String) : []
      const totalRecipients =
        to.filter(s => s.trim().length > 0).length
        + cc.filter(s => s.trim().length > 0).length
        + bcc.filter(s => s.trim().length > 0).length
      if (totalRecipients >= largeThreshold && !intent.redLines.includes('large_audience')) {
        return {
          blocked: true,
          redLines: ['large_audience'],
          reason: `Email to ${totalRecipients} recipients (>= ${largeThreshold}) requires R6 large_audience approval`,
        }
      }
      return {
        blocked: false,
        redLines: totalRecipients >= largeThreshold ? ['large_audience'] : [],
      }
    },
    async write(intent, grant): Promise<WriteResult> {
      if (!grant) {
        return { state: 'denied' }
      }
      const check = mailWriter.redlineCheck!(intent)
      const resolved = check instanceof Promise ? await check : check
      if (resolved.blocked) {
        return { state: 'denied' }
      }
      if (!effectiveTransport?.sendMail) {
        const smtp = resolvePersonalOpsSmtpConfig(opts)
        if (smtp.configured) return localSmtpWriter.write(intent, grant)
        return { state: 'unsupported', evidence: { kind: 'not_configured' } }
      }
      const { messageId, delivered } = await effectiveTransport.sendMail(intent)
      if (delivered && messageId?.trim()) return {
        state: 'confirmed', receipt: formatRef({ platform: 'mail', tenant: 'personal', kind: 'message', nativeId: messageId }),
      }
      return { state: 'unknown', evidence: { kind: 'provider_accepted', reference: messageId || undefined } }
    },
    async reconcile(idempotencyKey): Promise<WriteResult> {
      const smtp = resolvePersonalOpsSmtpConfig(opts)
      return smtpReconcileToWriteResult(reconcileSmtpMessage({ maildirPath: smtp.maildirPath, idempotencyKey }))
    },
  }

  const localSmtpWriter: ChannelWriter = {
    channelId: 'local_smtp',
    displayName: 'Local RFC 5321 SMTP Outbound',
    previewDiff(intent) {
      const p = (intent.payload ?? {}) as Record<string, unknown>
      const to = Array.isArray(p.to) ? p.to.map(String) : [intent.target]
      const cc = Array.isArray(p.cc) ? p.cc.map(String) : []
      const bcc = Array.isArray(p.bcc) ? p.bcc.map(String) : []
      return {
        summary: `[local_smtp] Subject: "${String(p.subject ?? '(no subject)')}" -> To: ${to.join(', ')}${cc.length > 0 ? ` (CC[${cc.length}]: ${cc.join(', ')})` : ''}${bcc.length > 0 ? ` (BCC[${bcc.length}]: ${bcc.join(', ')})` : ''}`,
        target: intent.target,
        ...(typeof p.body === 'string' ? { diff: p.body } : {}),
        metadata: { to, cc, bcc, totalRecipients: to.length + cc.length + bcc.length },
      }
    },
    redlineCheck: mailWriter.redlineCheck,
    async write(intent, grant): Promise<WriteResult> {
      if (!grant) return { state: 'denied' }
      const check = localSmtpWriter.redlineCheck!(intent)
      const resolved = check instanceof Promise ? await check : check
      if (resolved.blocked) return { state: 'denied' }

      const smtp = resolvePersonalOpsSmtpConfig(opts)
      if (!smtp.configured) {
        return { state: 'unsupported', evidence: { kind: 'not_configured' } }
      }
      let idempKey: string
      let sent: SmtpSendResult
      try {
        idempKey = resolveIntentIdempotencyKey(intent)
        if (smtp.maildirPath) {
          const prior = reconcileSmtpMessage({ maildirPath: smtp.maildirPath, idempotencyKey: idempKey })
          if (prior.state === 'confirmed') {
            return { state: 'confirmed', receipt: prior.receipt, evidence: prior.evidence }
          }
        }
        const msg = buildSmtpMessageFromIntent(intent, smtp.config.from ?? 'noreply@supamec.local')
        sent = await sendSmtpMessage(smtp.config, msg)
      } catch (rawErr) {
        const err = (rawErr instanceof Error ? rawErr : new Error(String(rawErr))) as SmtpDeliveryError
        if (err.preDataFailure === true) {
          if (typeof err.smtpCode === 'number' && err.smtpCode >= 500 && err.smtpCode <= 599) {
            err.preDataPermanentDenial = true
          }
        }
        throw err
      }
      const readBack = smtp.maildirPath
        ? reconcileSmtpMessage({ maildirPath: smtp.maildirPath, idempotencyKey: idempKey })
        : ({ state: 'unknown' } as const)
      return {
        state: 'confirmed',
        receipt: readBack.state === 'confirmed'
          ? readBack.receipt
          : formatRef({ platform: 'mail', tenant: 'local-smtp', kind: 'message', nativeId: sent.messageId }),
        ...(readBack.state === 'confirmed' ? { evidence: readBack.evidence } : {}),
      }
    },
    async reconcile(idempotencyKey): Promise<WriteResult> {
      const smtp = resolvePersonalOpsSmtpConfig(opts)
      return smtpReconcileToWriteResult(reconcileSmtpMessage({ maildirPath: smtp.maildirPath, idempotencyKey }))
    },
  }

  return [calendarWriter, mailWriter, localSmtpWriter]
}

function createPersonalOpsTools(opts: CreatePersonalOpsPackOptions = {}): McpShapeTool[] {
  const effectiveTransport = resolveEffectiveTransport(opts)
  const agendaTool: McpShapeTool = {
    name: 'calendar_agenda_read',
    description: 'Read calendar agenda items within a time window and detect overlapping schedule conflicts.',
    readOnly: true,
    inputSchema: z.object({
      startIso: z.string().datetime({ offset: true }),
      endIso: z.string().datetime({ offset: true }),
    }).strict(),
    async execute(raw, ctx) {
      const input = raw as { startIso: string; endIso: string }
      const { owner, packKv } = resolveToolPorts(ctx)
      const fromTransport = effectiveTransport?.listCalendarEvents
        ? await effectiveTransport.listCalendarEvents(input.startIso, input.endIso)
        : []
      const cached = (packKv?.list<CalendarEventItem>(owner, 'personal-ops', 'calendar:') ?? []).map(e => e.value)
      const startMs = Date.parse(input.startIso)
      const endMs = Date.parse(input.endIso)
      const mergedMap = new Map<string, CalendarEventItem>()
      for (const ev of [...cached, ...fromTransport]) {
        const evStart = Date.parse(ev.startIso)
        const evEnd = Date.parse(ev.endIso)
        if (Number.isFinite(evStart) && Number.isFinite(evEnd) && evEnd >= startMs && evStart <= endMs) {
          mergedMap.set(ev.eventId, ev)
        }
      }
      const events = [...mergedMap.values()].sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))
      const conflicts = detectCalendarConflicts(events)
      return { events, conflicts, conflictCount: conflicts.length }
    },
  }

  const mailTriageTool: McpShapeTool = {
    name: 'mail_inbox_triage',
    description: 'Read and triage mail threads, syncing actionable threads into the unified open-loop ledger.',
    readOnly: true,
    inputSchema: z.object({
      unreadOnly: z.boolean().default(true),
      limit: z.number().int().min(1).max(50).default(20),
      syncActionableToLoops: z.boolean().default(true),
    }).strict(),
    async execute(raw, ctx) {
      const input = raw as { unreadOnly?: boolean; limit?: number; syncActionableToLoops?: boolean }
      const { owner, packKv, loopLedger } = resolveToolPorts(ctx)
      const fromTransport = effectiveTransport?.listMailThreads
        ? await effectiveTransport.listMailThreads({ unreadOnly: input.unreadOnly, limit: input.limit })
        : []
      const cached = (packKv?.list<MailThreadItem>(owner, 'personal-ops', 'mail:') ?? []).map(e => e.value)
      const byId = new Map<string, MailThreadItem>()
      for (const m of [...cached, ...fromTransport]) {
        if (input.unreadOnly !== false && !m.unread) continue
        byId.set(m.threadId, m)
      }
      const threads = [...byId.values()].slice(0, input.limit ?? 20)
      const syncedLoops: Array<{ loopId: string; status: string }> = []
      if (input.syncActionableToLoops !== false && loopLedger) {
        for (const t of threads) {
          if (!t.actionRequired) continue
          const dueMs = t.dueIso ? Date.parse(t.dueIso) : undefined
          const upserted = loopLedger.upsertLoop({
            owner,
            kind: 'follow_up',
            title: `[Mail] ${t.subject}`,
            summary: t.snippet.slice(0, 240),
            sourceRef: `mail:thread:${t.threadId}`,
            counterparty: t.from,
            ...(dueMs && Number.isFinite(dueMs) ? { dueAt: dueMs } : {}),
            metadata: { dedupeKey: `personal-ops:mail:${t.threadId}` },
          })
          syncedLoops.push(upserted)
        }
      }
      return {
        threads,
        actionableCount: threads.filter(t => t.actionRequired).length,
        syncedLoopsCount: syncedLoops.length,
      }
    },
  }

  const clipTool: McpShapeTool = {
    name: 'ops_clip_to_kb_and_loop',
    description: 'Clip a cross-scenario note, document summary, or personal action item into work-brain and/or open loops.',
    readOnly: false,
    inputSchema: z.object({
      slug: z.string().trim().regex(/^[a-z0-9][a-z0-9/_-]{1,80}$/iu),
      title: z.string().trim().min(1).max(200),
      summary: z.string().trim().min(1).max(4_000),
      sourceRef: z.string().trim().min(1).max(300).default('clip:personal-ops'),
      createFollowupLoop: z.boolean().default(false),
      dueIso: z.string().datetime({ offset: true }).optional(),
    }).strict(),
    async execute(raw, ctx) {
      const input = raw as {
        slug: string
        title: string
        summary: string
        sourceRef: string
        createFollowupLoop?: boolean
        dueIso?: string
      }
      const { owner, packKv, loopLedger, dualBrain } = resolveToolPorts(ctx)
      const nowMs = Date.now()
      const normalizedSlug = input.slug.startsWith('clips/') ? input.slug : `clips/${input.slug}`
      packKv?.set(owner, 'personal-ops', `clip:${normalizedSlug}`, {
        title: input.title,
        summary: input.summary,
        sourceRef: input.sourceRef,
        clippedAt: nowMs,
      }, nowMs)
      let kbWritten = false
      if (dualBrain?.writePage) {
        await dualBrain.writePage({
          brain: 'work',
          slug: normalizedSlug,
          title: input.title,
          compiledTruth: input.summary,
          trustTag: 'owner_verified',
          sensitivity: 'normal',
          sourceRef: input.sourceRef,
          caller: 'owner',
          nowMs,
        })
        kbWritten = true
      }
      let loop: { loopId: string; status: string } | null = null
      if (input.createFollowupLoop && loopLedger) {
        const dueMs = input.dueIso ? Date.parse(input.dueIso) : undefined
        loop = loopLedger.upsertLoop({
          owner,
          kind: 'follow_up',
          title: input.title,
          summary: input.summary.slice(0, 240),
          sourceRef: input.sourceRef,
          ...(dueMs && Number.isFinite(dueMs) ? { dueAt: dueMs } : {}),
          metadata: { dedupeKey: `personal-ops:clip:${normalizedSlug}` },
        })
      }
      return { ok: true, slug: normalizedSlug, kbWritten, loop }
    },
  }

  return [agendaTool, mailTriageTool, clipTool]
}

export function createPersonalOpsPack(opts: CreatePersonalOpsPackOptions = {}): BuiltinScenarioPack {
  return {
    id: 'personal-ops',
    displayName: 'Universal Calendar, Mail & Personal Ops Pack',
    version: '1.0.0',
    description: 'Cross-scenario personal & office productivity pack: Calendar conflict detection, Mail triage, Knowledge/Task clipper, and universal HMAC SaaS webhooks.',
    channels: [
      {
        channelId: 'calendar_invite',
        kind: 'calendar',
        displayName: 'Calendar Invite',
        requiresRedlineCheck: true,
      },
      {
        channelId: 'mail_outbound',
        kind: 'email',
        displayName: 'Outbound Email',
        requiresRedlineCheck: true,
      },
      {
        channelId: 'local_smtp',
        kind: 'email',
        displayName: 'Local SMTP Outbound Email',
        requiresRedlineCheck: true,
      },
    ],
    channelWriters: createPersonalOpsChannelWriters(opts),
    categories: [
      { id: 'schedule', label: 'Calendar & Schedule', description: 'Meetings, calendar conflicts, and time blocks' },
      { id: 'mail', label: 'Mail & Inbox', description: 'Actionable email threads and external correspondence' },
      { id: 'commitment', label: 'Personal Commitments', description: 'Cross-app tasks, clips, and follow-ups' },
    ],
    recognizers: [],
    capabilities: [],
    connectors: [],
    tools: createPersonalOpsTools(opts),
    cliProbes: [
      { id: 'icalBuddy', bin: 'icalBuddy', hint: 'macOS Calendar CLI reader' },
      { id: 'himalaya', bin: 'himalaya', hint: 'Universal CLI email client' },
    ],
    handleWebhookEvent(payload: unknown, ctx: PackWebhookEventContext) {
      const parsed = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
      const nowMs = ctx.nowMs ?? Date.now()
      const nowIso = new Date(nowMs).toISOString()
      const rawDeliv = ctx.headers?.['x-mec-event-id'] ?? ctx.headers?.['x-webhook-id'] ?? ctx.headers?.['x-mec-delivery']
      const headerDeliv = Array.isArray(rawDeliv) ? rawDeliv[0] : rawDeliv
      const deliveryId =
        (typeof headerDeliv === 'string' && headerDeliv.trim()) ||
        (typeof parsed.eventId === 'string' && parsed.eventId.trim()) ||
        createHash('sha256').update(JSON.stringify(parsed)).digest('hex').slice(0, 24)
      const kind = typeof parsed.kind === 'string' ? parsed.kind : 'task'
      const obligations: Obligation[] = []

      if (kind === 'calendar_event' && typeof parsed.eventId === 'string' && typeof parsed.title === 'string') {
        const ev: CalendarEventItem = {
          eventId: parsed.eventId,
          title: parsed.title,
          startIso: typeof parsed.startIso === 'string' ? parsed.startIso : nowIso,
          endIso: typeof parsed.endIso === 'string' ? parsed.endIso : new Date(nowMs + 1_800_000).toISOString(),
          attendees: Array.isArray(parsed.attendees) ? parsed.attendees.map(String) : [],
          ...(typeof parsed.location === 'string' ? { location: parsed.location } : {}),
          status: parsed.status === 'cancelled' ? 'cancelled' : 'confirmed',
        }
        ctx.packKv?.set(ctx.owner, 'personal-ops', `calendar:${ev.eventId}`, ev, nowMs)
      } else if (kind === 'mail_thread' && typeof parsed.threadId === 'string' && typeof parsed.subject === 'string') {
        const mail: MailThreadItem = {
          threadId: parsed.threadId,
          subject: parsed.subject,
          from: typeof parsed.from === 'string' ? parsed.from : 'external@example.com',
          to: Array.isArray(parsed.to) ? parsed.to.map(String) : [],
          snippet: typeof parsed.snippet === 'string' ? parsed.snippet : parsed.subject,
          receivedAtIso: nowIso,
          unread: parsed.unread !== false,
          actionRequired: parsed.actionRequired !== false,
          ...(typeof parsed.dueIso === 'string' ? { dueIso: parsed.dueIso } : {}),
        }
        ctx.packKv?.set(ctx.owner, 'personal-ops', `mail:${mail.threadId}`, mail, nowMs)
        if (mail.actionRequired) {
          ctx.loopLedger?.upsertLoop({
            owner: ctx.owner,
            kind: 'follow_up',
            title: `[Mail] ${mail.subject}`,
            summary: mail.snippet.slice(0, 240),
            sourceRef: `mail:thread:${mail.threadId}`,
            counterparty: mail.from,
            metadata: { dedupeKey: `personal-ops:mail:${mail.threadId}` },
          })
          obligations.push({
            id: `obl_mail_${mail.threadId}`,
            state: 'pending_me',
            direction: 'owe_other',
            category: 'mail',
            conclusion: `待回复邮件：${mail.subject}（来自 ${mail.from}）`,
            systemOfRecord: 'personal-ops',
            entityKey: `mail:thread:${mail.threadId}`,
            pendingSince: nowIso,
            evidence: [{ kind: 'event', ref: `webhook:personal-ops:${deliveryId}` }],
            streams: [formatRef({ platform: 'mail', tenant: 'personal', kind: 'conversation', nativeId: mail.threadId })],
            priority: parsed.priority === 'P0' || parsed.priority === 'P1' ? parsed.priority : 'P2',
            priorityReason: 'Actionable inbound mail webhook',
            history: [],
          })
        }
      } else if (typeof parsed.title === 'string' && parsed.title.trim()) {
        const taskId = typeof parsed.taskId === 'string' && parsed.taskId.trim() ? parsed.taskId.trim() : deliveryId
        const sourceApp = typeof parsed.sourceApp === 'string' && parsed.sourceApp.trim() ? parsed.sourceApp.trim() : 'external-saas'
        ctx.loopLedger?.upsertLoop({
          owner: ctx.owner,
          kind: parsed.direction === 'waiting_on' ? 'waiting_for' : 'follow_up',
          title: `[${sourceApp}] ${parsed.title.trim()}`,
          ...(typeof parsed.snippet === 'string' ? { summary: parsed.snippet.slice(0, 240) } : {}),
          sourceRef: `${sourceApp}:task:${taskId}`,
          metadata: { dedupeKey: `personal-ops:${sourceApp}:${taskId}` },
        })
      }

      return { accepted: true, deliveryId, obligations }
    },
    agentPresets: [
      {
        specId: 'personal-ops-chief',
        name: 'Personal Chief of Staff (Calendar & Mail)',
        role: 'executive-assistant',
        runtimeId: 'internal',
        model: '',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        workspaceMode: 'inherit',
        workspacePermission: 'read_only',
        memoryScope: 'work',
        autonomy: 'observe',
        effort: 'medium',
        systemPrompt: 'Coordinate schedules, detect calendar conflicts, triage inbox threads into open loops, and keep all outbound invites/emails gated by R5/R6 owner confirmation.',
        tools: ['calendar_agenda_read', 'mail_inbox_triage', 'ops_clip_to_kb_and_loop'],
      },
    ],
    routines: [
      {
        routineId: 'personal-ops.morning_agenda',
        kind: 'cron',
        title: 'Morning Calendar Conflict & Inbox Triage',
        scheduleExpr: '30 8 * * 1-5',
        match: { source: 'personal-ops', category: 'schedule' },
        agentSpecId: 'personal-ops-chief',
        enabled: true,
      },
    ],
    uiLabels: {
      'pack.personal-ops.name': 'Calendar, Mail & Ops',
      'channel.calendar_invite': 'Calendar Invite',
      'channel.mail_outbound': 'Outbound Email',
      'channel.local_smtp': 'Local SMTP Email',
      'category.schedule': '日程安排',
      'category.mail': '邮件待办',
    },
  }
}

export const personalOpsPack: BuiltinScenarioPack = createPersonalOpsPack()
export default personalOpsPack
