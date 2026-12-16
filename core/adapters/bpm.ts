import { z } from 'zod'
import { instantSchema, type Freshness, type Obligation, type Observation, type ObservationError, type Ref } from '../domain.ts'
import type { Capability, Clock, ProjectedObligation, ResponsibilityFact } from '../ports.ts'
import { commandFor, positiveIdPattern, type Command, type Result, type Runner } from './commands.ts'
import { readCommand } from './exec.ts'
import { bpmTicketKey, parseBpmTicketKey } from './keys.ts'

export const bpmCapabilityName = 'bpm'
export const bpmEntityType = 'bpm.ticket'
export const bpmRoute = { platform: 'bytedance', tenant: 'bpm' } as const
export const bpmReadScope = 'bpm:ticket:read'

export type BpmLifecycle = 'active' | 'terminal'
export type BpmWaitingOn = 'me' | 'other' | 'nobody'

export interface BpmAdapterConfig {
  selfIds: readonly string[]
  enabled?: boolean
}

const actionableQuery = 'actionable'
const responsibilityPolicy = 'bpm-ticket-v1'
const readLimits = { timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024 } as const
const maxDiscoveryPages = 50
const pageSizeLimit = 50
const urgentWindowMs = 4 * 3_600_000
const staleTicketMs = 90 * 86_400_000
const activeMaxAgeSec = 900
const urgentMaxAgeSec = 300
const terminalMaxAgeSec = 604_800
const sieSec = 86_400
const positiveDigits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const
const scopePattern = /^[a-z][a-z0-9_.:-]{0,127}$/u

const terminalLabels = new Map<string, readonly [string, string]>([
  ['已通过', ['已通过', 'Approved']],
  ['approved', ['已通过', 'Approved']],
  ['已拒绝', ['已拒绝', 'Rejected']],
  ['rejected', ['已拒绝', 'Rejected']],
  ['已撤回', ['已撤回', 'Withdrawn']],
  ['withdrawn', ['已撤回', 'Withdrawn']],
  ['已取消', ['已取消', 'Canceled']],
  ['canceled', ['已取消', 'Canceled']],
  ['cancelled', ['已取消', 'Canceled']],
  ['已完成', ['已完成', 'Completed']],
  ['completed', ['已完成', 'Completed']],
  ['done', ['已完成', 'Completed']],
  ['closed', ['已关闭', 'Closed']],
])

const configSchema = z.object({
  selfIds: z.array(z.string().trim().min(1)),
  enabled: z.boolean().optional(),
}).strict()

const ticketIdSchema = z.union([
  z.string().regex(positiveIdPattern),
  z.number().int().positive().safe().transform(value => String(value)),
])

const actorIdSchema = z.union([
  z.string().trim().min(1),
  z.number().int().positive().safe().transform(value => String(value)),
])

const approverObjectSchema = z.object({
  id: actorIdSchema.optional(),
  user_id: actorIdSchema.optional(),
  open_id: z.string().trim().min(1).optional(),
  username: z.string().trim().min(1).optional(),
  email: z.string().trim().min(1).optional(),
})

const approverEntrySchema = z.union([
  z.string().trim().min(1),
  approverObjectSchema.refine(
    entry =>
      entry.id !== undefined ||
      entry.user_id !== undefined ||
      entry.open_id !== undefined ||
      entry.username !== undefined ||
      entry.email !== undefined,
    'Approver object must contain an identifier',
  ),
])
type ApproverEntry = z.infer<typeof approverEntrySchema>

const requesterSchema = z.union([
  z.string().trim().min(1),
  approverObjectSchema.extend({
    name: z.string().trim().min(1).optional(),
  }).refine(
    entry =>
      entry.id !== undefined ||
      entry.user_id !== undefined ||
      entry.open_id !== undefined ||
      entry.username !== undefined ||
      entry.email !== undefined ||
      entry.name !== undefined,
    'Requester object must contain an identifier',
  ),
])
type RequesterEntry = z.infer<typeof requesterSchema>

const httpUrlSchema = z.string().trim().min(1).max(2048).refine(value => {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}, 'Invalid HTTP(S) URL')

const rawTicketSchema = z.object({
  id: ticketIdSchema.optional(),
  ticket_id: ticketIdSchema.optional(),
  title: z.string().trim().min(1),
  status: z.string().trim().min(1),
  approvers: z.array(approverEntrySchema).nullish(),
  current_approvers: z.array(approverEntrySchema).nullish(),
  requester: requesterSchema.nullish(),
  created_at: instantSchema.nullish(),
  updated_at: instantSchema.nullish(),
  due_at: instantSchema.nullish(),
  url: httpUrlSchema.nullish(),
}).refine(
  row =>
    (row.id !== undefined || row.ticket_id !== undefined) &&
    (row.id === undefined || row.ticket_id === undefined || row.id === row.ticket_id),
  'Expected a single consistent BPM ticket id',
)
type RawTicket = z.infer<typeof rawTicketSchema>

const rawListPageSchema = z.object({
  page: z.number().int().positive().safe(),
  has_more: z.boolean(),
  items: z.array(rawTicketSchema).max(pageSizeLimit).optional(),
  tickets: z.array(rawTicketSchema).max(pageSizeLimit).optional(),
}).refine(
  data => (data.items !== undefined) !== (data.tickets !== undefined),
  'Expected exactly one of items or tickets',
)

const successEnvelopeSchema = z.object({
  status: z.literal('success'),
  data: z.record(z.unknown()),
})

const errorDetailSchema = z.object({
  code: z.union([z.string(), z.number()]).optional(),
  status_code: z.number().optional(),
  statusCode: z.number().optional(),
  http_status: z.number().optional(),
  type: z.string().optional(),
  subtype: z.string().optional(),
  scope: z.string().optional(),
  missing_scope: z.string().optional(),
  missing_scopes: z.array(z.string()).optional(),
})
type ErrorDetail = z.infer<typeof errorDetailSchema>

const wrappedErrorSchema = z.union([
  z.object({ status: z.literal('error'), error: errorDetailSchema }),
  z.object({ ok: z.literal(false), error: errorDetailSchema }),
])

const flatErrorSchema = errorDetailSchema.extend({
  status: z.literal('error'),
})

interface NormalizedTicket {
  ticketId: string
  title: string
  status: string
  approvers: readonly ApproverEntry[]
  requester: string | null
  createdAt: string | null
  updatedAt: string | null
  dueAt: string | null
  url: string | null
}

const timeoutError = (): ObservationError => ({ kind: 'timeout', message: 'BPM request timed out' })
const notFoundError = (): ObservationError => ({ kind: 'not_found', message: 'BPM ticket not found' })
const unknownQueryError = (): ObservationError => ({ kind: 'not_found', message: 'Unknown BPM discovery query' })
const unavailableError = (): ObservationError => ({ kind: 'unavailable', message: 'BPM source unavailable' })
const missingScopeError = (scope: string): ObservationError => ({
  kind: 'auth_missing_scope',
  scope,
  message: 'BPM read permission required',
})

const defaultRunner: Runner = (command, args) => readCommand(command, args, readLimits)

function makeFreshness(maxAgeSec: number): Freshness {
  return { maxAgeSec, swrSec: maxAgeSec / 2, sieSec }
}

function validScope(value: string | undefined): string | undefined {
  return value !== undefined && scopePattern.test(value) ? value : undefined
}

function extractScope(detail: ErrorDetail): string {
  const fromList = detail.missing_scopes?.find(entry => scopePattern.test(entry))
  return validScope(detail.scope) ?? validScope(detail.missing_scope) ?? fromList ?? bpmReadScope
}

function extractErrorDetail(raw: unknown): ErrorDetail | null {
  const wrapped = wrappedErrorSchema.safeParse(raw)
  if (wrapped.success) return wrapped.data.error
  const flat = flatErrorSchema.safeParse(raw)
  if (flat.success) return flat.data
  return null
}

function classifyFailure(raw: unknown): ObservationError {
  const detail = extractErrorDetail(raw)
  if (detail === null) return unavailableError()

  const statusCode = detail.status_code ?? detail.statusCode ?? detail.http_status
  const codeNum = typeof detail.code === 'number' ? detail.code : undefined
  const upperCode = typeof detail.code === 'string' ? detail.code.trim().toUpperCase() : undefined
  const lowerType = detail.type?.trim().toLowerCase()
  const lowerSubtype = detail.subtype?.trim().toLowerCase()

  if (
    statusCode === 408 ||
    statusCode === 504 ||
    codeNum === 408 ||
    codeNum === 504 ||
    upperCode === 'TIMEOUT' ||
    upperCode === 'REQUEST_TIMEOUT' ||
    upperCode === 'GATEWAY_TIMEOUT'
  ) {
    return timeoutError()
  }

  if (
    statusCode === 401 ||
    statusCode === 403 ||
    codeNum === 401 ||
    codeNum === 403 ||
    upperCode === 'MISSING_SCOPE' ||
    upperCode === 'UNAUTHORIZED' ||
    upperCode === 'FORBIDDEN' ||
    upperCode === 'PERMISSION_DENIED' ||
    lowerSubtype === 'missing_scope' ||
    lowerType === 'authentication' ||
    lowerType === 'authorization' ||
    (detail.missing_scopes !== undefined && detail.missing_scopes.length > 0)
  ) {
    return missingScopeError(extractScope(detail))
  }

  if (
    statusCode === 404 ||
    codeNum === 404 ||
    upperCode === 'NOT_FOUND' ||
    upperCode?.endsWith('_NOT_FOUND') === true ||
    lowerType === 'not_found' ||
    lowerSubtype === 'not_found'
  ) {
    return notFoundError()
  }

  return unavailableError()
}

function parseJsonSafe(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return undefined
  }
}

function approverIdentifiers(entry: ApproverEntry): string[] {
  if (typeof entry === 'string') return [entry]
  const ids: string[] = []
  if (entry.id !== undefined) ids.push(entry.id)
  if (entry.user_id !== undefined) ids.push(entry.user_id)
  if (entry.open_id !== undefined) ids.push(entry.open_id)
  if (entry.username !== undefined) ids.push(entry.username)
  if (entry.email !== undefined) ids.push(entry.email)
  return ids
}

function normalizeRequester(entry: RequesterEntry | null | undefined): string | null {
  if (entry === null || entry === undefined) return null
  if (typeof entry === 'string') return entry
  return entry.user_id ?? entry.id ?? entry.open_id ?? entry.username ?? entry.email ?? entry.name ?? null
}

function normalizeTicket(row: RawTicket): NormalizedTicket {
  const ticketId = row.id ?? row.ticket_id
  if (ticketId === undefined) throw unavailableError()
  return {
    ticketId,
    title: row.title,
    status: row.status,
    approvers: row.current_approvers ?? row.approvers ?? [],
    requester: normalizeRequester(row.requester),
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
    dueAt: row.due_at ?? null,
    url: row.url ?? null,
  }
}

function parseSingleTicket(data: Record<string, unknown>): NormalizedTicket {
  const hasTopLevelId =
    (Object.hasOwn(data, 'id') && data.id !== undefined) ||
    (Object.hasOwn(data, 'ticket_id') && data.ticket_id !== undefined)
  const hasWrapped = Object.hasOwn(data, 'ticket') && data.ticket !== undefined
  if (hasTopLevelId && hasWrapped) throw unavailableError()
  const candidate = hasWrapped ? data.ticket : data
  const parsed = rawTicketSchema.safeParse(candidate)
  if (!parsed.success) throw unavailableError()
  return normalizeTicket(parsed.data)
}

function classifyLifecycle(status: string): BpmLifecycle {
  return terminalLabels.has(status.trim().toLowerCase()) ? 'terminal' : 'active'
}

function classifyWaitingOn(
  lifecycle: BpmLifecycle,
  approvers: readonly ApproverEntry[],
  selfIds: ReadonlySet<string>,
): BpmWaitingOn {
  if (lifecycle === 'terminal' || approvers.length === 0) return 'nobody'
  return approvers.some(entry => approverIdentifiers(entry).some(id => selfIds.has(id))) ? 'me' : 'other'
}

function freshnessForTicket(lifecycle: BpmLifecycle, dueAt: string | null, now: Date): Freshness {
  if (lifecycle === 'terminal') return makeFreshness(terminalMaxAgeSec)
  if (dueAt !== null && Date.parse(dueAt) - now.getTime() <= urgentWindowMs) {
    return makeFreshness(urgentMaxAgeSec)
  }
  return makeFreshness(activeMaxAgeSec)
}

function buildObservation(
  ticket: NormalizedTicket,
  cmd: Command,
  selfIds: ReadonlySet<string>,
  now: Date,
): Observation {
  const lifecycle = classifyLifecycle(ticket.status)
  const waitingOn = classifyWaitingOn(lifecycle, ticket.approvers, selfIds)
  const staleOver90Days =
    ticket.createdAt !== null && now.getTime() - Date.parse(ticket.createdAt) > staleTicketMs

  const fields: Observation['fields'] = {
    ticketId: ticket.ticketId,
    title: ticket.title,
    status: ticket.status,
    lifecycle,
    waitingOn,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    dueAt: ticket.dueAt,
    staleOver90Days,
  }
  if (ticket.requester !== null) fields.requester = ticket.requester
  if (ticket.url !== null) fields.url = ticket.url

  return {
    entityKey: bpmTicketKey(ticket.ticketId),
    entityType: bpmEntityType,
    status: 'ok',
    observedAt: now.toISOString(),
    source: {
      capability: bpmCapabilityName,
      command: cmd.command,
      args: [...cmd.args],
    },
    freshness: freshnessForTicket(lifecycle, ticket.dueAt, now),
    fields,
  }
}

function parseInstantMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const parsed = instantSchema.safeParse(value)
  if (!parsed.success) return null
  const ms = Date.parse(parsed.data)
  return Number.isSafeInteger(ms) ? ms : null
}

function optionalInstantMs(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return undefined
  return parseInstantMs(value)
}

/** Read-only BPM ticket capability backed by allowlisted bytedcli commands. */
export class BpmAdapter implements Capability {
  readonly descriptor: Capability['descriptor']
  private readonly selfIds: ReadonlySet<string>
  private readonly clock: Clock
  private readonly run: Runner

  constructor(config: BpmAdapterConfig, clock: Clock, run: Runner = defaultRunner) {
    const parsed = configSchema.parse(config)
    this.selfIds = new Set(parsed.selfIds)
    this.clock = clock
    this.run = run
    const descriptor: Capability['descriptor'] = {
      name: bpmCapabilityName,
      entityTypes: [bpmEntityType],
      queries: [
        {
          name: actionableQuery,
          intervalSec: activeMaxAgeSec,
          freshness: makeFreshness(activeMaxAgeSec),
        },
      ],
      lookupRoutes: positiveDigits.map(digit => ({
        ...bpmRoute,
        nativeIdPrefix: digit,
        entityType: bpmEntityType,
        freshness: makeFreshness(activeMaxAgeSec),
      })),
    }
    if (parsed.enabled !== undefined) descriptor.enabled = parsed.enabled
    this.descriptor = descriptor
  }

  private async execJson(cmd: Command): Promise<Record<string, unknown>> {
    let result: Result
    try {
      result = await this.run(cmd.command, cmd.args)
    } catch {
      throw unavailableError()
    }
    if (result.exitCode === 124) throw timeoutError()
    if (result.exitCode === 125) throw unavailableError()
    if (
      Buffer.byteLength(result.stdout, 'utf8') > readLimits.maxBytes ||
      Buffer.byteLength(result.stderr, 'utf8') > readLimits.maxBytes
    ) {
      throw unavailableError()
    }
    if (result.exitCode !== 0) {
      const body = parseJsonSafe(result.stdout) ?? parseJsonSafe(result.stderr)
      throw classifyFailure(body)
    }
    const json = parseJsonSafe(result.stdout)
    if (json === undefined) throw unavailableError()
    const parsed = successEnvelopeSchema.safeParse(json)
    if (!parsed.success) throw classifyFailure(json)
    return parsed.data.data
  }

  async discover(queryName: string): Promise<Observation[]> {
    if (queryName !== actionableQuery) throw unknownQueryError()
    const seen = new Map<Ref, Observation>()
    for (let page = 1; ; page++) {
      if (page > maxDiscoveryPages) throw unavailableError()
      const cmd = commandFor('bpmList', { page: String(page) })
      const data = await this.execJson(cmd)
      const parsed = rawListPageSchema.safeParse(data)
      if (!parsed.success || parsed.data.page !== page) throw unavailableError()
      const rows = parsed.data.items ?? parsed.data.tickets
      if (rows === undefined) throw unavailableError()
      const now = this.clock.now()
      for (const raw of rows) {
        const ticket = normalizeTicket(raw)
        const key = bpmTicketKey(ticket.ticketId)
        if (!seen.has(key)) {
          seen.set(key, buildObservation(ticket, cmd, this.selfIds, now))
        }
      }
      if (!parsed.data.has_more) break
    }
    return [...seen.values()]
  }

  async get(entityKey: string): Promise<Observation> {
    const ticketId = parseBpmTicketKey(entityKey)
    if (ticketId === null) throw notFoundError()
    const cmd = commandFor('bpmGet', { number: ticketId })
    const data = await this.execJson(cmd)
    const ticket = parseSingleTicket(data)
    if (ticket.ticketId !== ticketId) throw notFoundError()
    return buildObservation(ticket, cmd, this.selfIds, this.clock.now())
  }

  responsibility(item: Observation): ResponsibilityFact | null {
    if (item.status !== 'ok' || item.entityType !== bpmEntityType) return null
    const parsedKey = parseBpmTicketKey(item.entityKey)
    const { ticketId, status, lifecycle, waitingOn, createdAt, updatedAt } = item.fields
    if (
      parsedKey === null ||
      ticketId !== parsedKey ||
      typeof status !== 'string' ||
      (lifecycle !== 'active' && lifecycle !== 'terminal') ||
      (waitingOn !== 'me' && waitingOn !== 'other' && waitingOn !== 'nobody')
    ) {
      return null
    }

    const updatedMs = optionalInstantMs(updatedAt)
    const createdMs = optionalInstantMs(createdAt)
    if (updatedMs === null || createdMs === null) return null
    const revision = updatedMs ?? createdMs ?? parseInstantMs(item.observedAt)
    if (revision === null) return null

    if (lifecycle === 'terminal') {
      const label = terminalLabels.get(status.trim().toLowerCase()) ?? ['已结束', 'Closed']
      return {
        phase: 'done',
        revision,
        policy: responsibilityPolicy,
        conclusion: `BPM #${ticketId} · ${label[0]}`,
        conclusionEn: `BPM #${ticketId} · ${label[1]}`,
        resolutionScope: 'final-instance',
        category: 'approval',
      }
    }

    const phase = waitingOn === 'me' ? 'pending_me' : waitingOn === 'other' ? 'waiting_other' : 'released'
    const label: readonly [string, string] =
      phase === 'pending_me'
        ? ['待我审批', 'My approval is due']
        : phase === 'waiting_other'
          ? ['等待他人审批', 'Waiting for another approver']
          : ['当前无待办审批人', 'No current approver']

    return {
      phase,
      revision,
      policy: responsibilityPolicy,
      conclusion: `BPM #${ticketId} · ${label[0]}`,
      conclusionEn: `BPM #${ticketId} · ${label[1]}`,
      category: 'approval',
    }
  }

  projectObligation(entity: Observation, _selfId: string, _prev?: Obligation | null): ProjectedObligation | null {
    const fact = this.responsibility(entity)
    if (!fact) return null
    return {
      ...fact,
      ...(fact.phase === 'pending_me'
        ? { direction: 'i_owe' as const }
        : fact.phase === 'waiting_other'
          ? { direction: 'waiting_on' as const }
          : {}),
      entityKey: entity.entityKey,
    }
  }
}
