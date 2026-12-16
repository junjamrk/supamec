import { createHash } from 'node:crypto'
import { z } from 'zod'
import { SystemClock } from '../clock.ts'
import {
  instantSchema,
  observationErrorSchema,
  type Freshness,
  type Obligation,
  type Observation,
  type ObservationError,
} from '../domain.ts'
import type { Capability, Clock, DiscoveryQuery, ProjectedObligation, ResponsibilityFact } from '../ports.ts'
import {
  commandFor,
  positiveIdPattern,
  type Operands,
  type Operation,
  type Result,
  type Runner,
} from './commands.ts'
import { readCommand } from './exec.ts'
import { oncallFlowKey, parseOncallFlowKey } from './keys.ts'

export const oncallCapabilityName = 'oncall'
export const oncallEntityType = 'oncall.flow'
export const oncallRoute = { platform: 'bytedance', tenant: 'oncall' } as const
export const oncallTimeoutMs = 90_000
export const oncallMaxBytes = 8 * 1024 * 1024
export const oncallPageSize = 50
export const oncallDefaultMaxPages = 50
export const oncallDefaultMaxBackoffSec = 14_400
export const oncallDefaultStaleAfterDays = 14
export const oncallReadScope = 'oncall:flow:read'
export const oncallSieSec = 86_400
export const oncallIntervalSec = { onCall: 600, offDuty: 3_600 } as const

export type OncallSeverity = 'P0' | 'P1' | 'P2' | 'P3' | 'unknown'
export type OncallStatus = 'active' | 'resolved' | 'closed'
export type OncallLifecycle = 'active' | 'terminal'
export type OncallWaitingOn = 'me' | 'other' | 'nobody'

export interface OncallAdapterOptions {
  runner?: Runner
  clock?: Clock
  onCall?: boolean
  selfIds?: readonly string[]
  maxPages?: number
  maxBackoffSec?: number
  staleAfterDays?: number
  enabled?: boolean
}

interface ParsedFlow {
  flowId: string
  status: OncallStatus
  rawStatus: string
  lifecycle: OncallLifecycle
  severity: OncallSeverity
  assignedToMe: boolean
  waitingOn: OncallWaitingOn
  createdAt: number | null
  updatedAt: number | null
  title: string | null
}

interface ParsedPage {
  items: unknown[]
  returnedPage: number | undefined
  total: number | undefined
  hasMore: boolean | undefined
}

const MS_PER_DAY = 86_400_000
const MAX_EPOCH_MS = 8.64e15
const FLOWS_QUERY = 'flows'
const POLICY_VERSION = 'oncall-flow-v1'

const closedStatuses = new Set(['已关闭', 'closed', 'canceled', 'cancelled'])
const resolvedStatuses = new Set(['已解决', 'resolved', 'solved'])
const waitingOtherStatuses = new Set([
  'waiting_user',
  'waiting_reporter',
  'waiting_customer',
  'pending_feedback',
  '待反馈',
  '待用户反馈',
  '等待反馈',
])

const severityTable: ReadonlyMap<string, OncallSeverity> = new Map([
  ['p0', 'P0'],
  ['s0', 'P0'],
  ['sev0', 'P0'],
  ['sev-0', 'P0'],
  ['sev_0', 'P0'],
  ['0', 'P0'],
  ['critical', 'P0'],
  ['blocker', 'P0'],
  ['urgent', 'P0'],
  ['紧急', 'P0'],
  ['p1', 'P1'],
  ['s1', 'P1'],
  ['sev1', 'P1'],
  ['sev-1', 'P1'],
  ['sev_1', 'P1'],
  ['1', 'P1'],
  ['high', 'P1'],
  ['major', 'P1'],
  ['高', 'P1'],
  ['p2', 'P2'],
  ['s2', 'P2'],
  ['sev2', 'P2'],
  ['sev-2', 'P2'],
  ['sev_2', 'P2'],
  ['2', 'P2'],
  ['medium', 'P2'],
  ['normal', 'P2'],
  ['moderate', 'P2'],
  ['中', 'P2'],
  ['普通', 'P2'],
  ['p3', 'P3'],
  ['s3', 'P3'],
  ['sev3', 'P3'],
  ['sev-3', 'P3'],
  ['sev_3', 'P3'],
  ['3', 'P3'],
  ['low', 'P3'],
  ['minor', 'P3'],
  ['低', 'P3'],
])

const severityPrefixPattern = /^(?:p|sev[-_]?|s)([0-3])(?:\b|[^0-9])/iu
const timeoutCodePattern = /timeout|timed[_ -]?out|deadline[_ -]?exceeded/iu
const authCodePattern =
  /missing[_ -]?scope|unauth|forbidden|permission[_ -]?denied|access[_ -]?denied|no[_ -]?permission|scope/iu
const notFoundCodePattern = /not[_ -]?found|errflownotfound|no[_ -]?such[_ -]?flow|^404$/iu
const timeoutTextPattern =
  /\bcli\s+timeout\b|\btimed?\s*out\b|\bdeadline[_ ]exceeded\b|\betimedout\b|请求超时|查询超时/iu
const authTextPattern =
  /missing[_ -]?scope|\bunauthorized\b|\bforbidden\b|permission[_ ]denied|access[_ ]denied|not\s+logged\s+in|oncall:flow:read|缺.*权限|无权限/iu
const notFoundTextPattern =
  /\bnot[_ -]?found\b|errflownotfound|flow\s+does\s+not\s+exist|查无此|不存在/iu

const errorDetailSchema = z.object({
  code: z.union([z.string(), z.number()]).nullish(),
  type: z.string().nullish(),
  subtype: z.string().nullish(),
  status_code: z.number().nullish(),
  http_status: z.number().nullish(),
  message: z.string().nullish(),
  msg: z.string().nullish(),
  missing_scopes: z.array(z.string()).nullish(),
})

const jsonWithSource = JSON as unknown as {
  parse(
    text: string,
    reviver: (key: string, value: unknown, context?: { source?: string }) => unknown,
  ): unknown
}

export const defaultOncallRunner: Runner = (command, args) =>
  readCommand(command, args, { timeoutMs: oncallTimeoutMs, maxBytes: oncallMaxBytes })

const authMissingScopeError = (): ObservationError => ({
  kind: 'auth_missing_scope',
  scope: oncallReadScope,
  message: 'Oncall read permission required',
})
const notFoundError = (): ObservationError => ({
  kind: 'not_found',
  message: 'Oncall flow not found',
})
const timeoutError = (): ObservationError => ({
  kind: 'timeout',
  message: 'Oncall request timed out',
})
const unavailableError = (): ObservationError => ({
  kind: 'unavailable',
  message: 'Oncall source unavailable',
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseJsonPreservingIds(text: string): unknown {
  return jsonWithSource.parse(text, (_key: string, value: unknown, ctx?: { source?: string }): unknown =>
    typeof value === 'number' &&
    Number.isFinite(value) &&
    !Number.isSafeInteger(value) &&
    ctx?.source !== undefined &&
    positiveIdPattern.test(ctx.source)
      ? ctx.source
      : value,
  )
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return parseJsonPreservingIds(trimmed)
  } catch {
    return undefined
  }
}

function classifyStructuredError(raw: unknown): ObservationError | null {
  if (!isRecord(raw)) return null
  const candidate = isRecord(raw.error) ? raw.error : raw
  const parsed = errorDetailSchema.safeParse(candidate)
  if (!parsed.success) return null
  const detail = parsed.data
  const httpStatus = detail.status_code ?? detail.http_status
  const codeNumber = typeof detail.code === 'number' ? detail.code : undefined
  const codeText = typeof detail.code === 'string' ? detail.code : ''
  const typeText = detail.type ?? ''
  const subtypeText = detail.subtype ?? ''

  if (
    httpStatus === 408 ||
    httpStatus === 504 ||
    codeNumber === 408 ||
    codeNumber === 504 ||
    timeoutCodePattern.test(codeText) ||
    timeoutCodePattern.test(typeText) ||
    timeoutCodePattern.test(subtypeText)
  ) {
    return timeoutError()
  }

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    codeNumber === 401 ||
    codeNumber === 403 ||
    typeText === 'authorization' ||
    typeText === 'authentication' ||
    subtypeText === 'missing_scope' ||
    (detail.missing_scopes != null && detail.missing_scopes.length > 0) ||
    authCodePattern.test(codeText) ||
    authCodePattern.test(subtypeText)
  ) {
    return authMissingScopeError()
  }

  if (
    httpStatus === 404 ||
    codeNumber === 404 ||
    typeText === 'not_found' ||
    subtypeText === 'not_found' ||
    notFoundCodePattern.test(codeText) ||
    notFoundCodePattern.test(typeText) ||
    notFoundCodePattern.test(subtypeText)
  ) {
    return notFoundError()
  }

  const embeddedText = [detail.message, detail.msg].filter((s): s is string => typeof s === 'string').join('\n')
  return classifyDiagnosticText(embeddedText)
}

function classifyDiagnosticText(text: string): ObservationError | null {
  if (!text) return null
  if (timeoutTextPattern.test(text)) return timeoutError()
  if (authTextPattern.test(text)) return authMissingScopeError()
  if (notFoundTextPattern.test(text)) return notFoundError()
  return null
}

function classifyCommandFailure(result: Result): ObservationError {
  if (result.exitCode === 124) return timeoutError()
  if (result.exitCode === 125 || result.exitCode === 127) return unavailableError()
  const body = tryParseJson(result.stdout) ?? tryParseJson(result.stderr)
  return (
    classifyStructuredError(body) ??
    classifyDiagnosticText(`${result.stderr}\n${result.stdout}`) ??
    unavailableError()
  )
}

function firstDefined(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(record, key) && record[key] !== undefined && record[key] !== null) {
      return record[key]
    }
  }
  return undefined
}

function parsePositiveId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return positiveIdPattern.test(trimmed) ? trimmed : null
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    const str = String(value)
    return positiveIdPattern.test(str) ? str : null
  }
  return null
}

function hasFlowIdentity(record: Record<string, unknown>): boolean {
  return parsePositiveId(firstDefined(record, ['id', 'flow_id', 'flowId', 'ticket_id', 'number'])) !== null
}

function unwrapEnvelope(stdout: string): unknown {
  const json = tryParseJson(stdout)
  if (!isRecord(json)) throw unavailableError()

  if (json.status === 'error' || json.ok === false) {
    throw classifyStructuredError(json) ?? unavailableError()
  }

  if (json.status === 'success' || json.ok === true) {
    if (!Object.hasOwn(json, 'data')) throw unavailableError()
    return json.data
  }

  if (typeof json.code === 'number') {
    if (json.code === 0 && Object.hasOwn(json, 'data')) return json.data
    if (
      json.code !== 0 &&
      !hasFlowIdentity(json) &&
      json.items === undefined &&
      json.flows === undefined
    ) {
      throw classifyStructuredError(json) ?? unavailableError()
    }
  }

  return Object.hasOwn(json, 'data') ? json.data : json
}

function parsePageNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value
  if (typeof value === 'string' && /^[1-9]\d{0,9}$/u.test(value.trim())) return Number(value.trim())
  throw unavailableError()
}

function parseTotal(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  throw unavailableError()
}

function parsePagePayload(data: unknown): ParsedPage {
  if (!isRecord(data)) throw unavailableError()
  const rawMeta = data.pagination ?? data.page_info
  if (rawMeta !== undefined && rawMeta !== null && !isRecord(rawMeta)) throw unavailableError()
  const meta = isRecord(rawMeta) ? rawMeta : {}

  const items = data.items ?? data.flows
  if (!Array.isArray(items)) throw unavailableError()

  const rawPage = meta.page ?? data.page
  const rawTotal = meta.total ?? data.total
  const rawMore = meta.has_more ?? data.has_more
  if (rawMore !== undefined && rawMore !== null && typeof rawMore !== 'boolean') {
    throw unavailableError()
  }

  return {
    items,
    returnedPage: rawPage !== undefined && rawPage !== null ? parsePageNumber(rawPage) : undefined,
    total: rawTotal !== undefined && rawTotal !== null ? parseTotal(rawTotal) : undefined,
    hasMore: typeof rawMore === 'boolean' ? rawMore : undefined,
  }
}

function pageFingerprint(items: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(items)).digest('hex')
}

function extractText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (isRecord(value)) {
    const nested = firstDefined(value, ['code', 'name', 'label', 'value'])
    if (typeof nested === 'string') {
      const trimmed = nested.trim()
      return trimmed.length > 0 ? trimmed : null
    }
  }
  return null
}

export function normalizeOncallSeverity(value: unknown): OncallSeverity {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return severityTable.get(String(value)) ?? 'unknown'
  }
  const text = extractText(value)
  if (text === null) return 'unknown'
  const lower = text.toLowerCase()
  const direct = severityTable.get(lower)
  if (direct !== undefined) return direct
  const prefixed = severityPrefixPattern.exec(lower)
  return prefixed?.[1] !== undefined ? (severityTable.get(prefixed[1]) ?? 'unknown') : 'unknown'
}

export function classifyOncallStatus(
  rawStatus: string,
  flags?: { closed?: boolean, solved?: boolean },
): { status: OncallStatus, lifecycle: OncallLifecycle } {
  const normalized = rawStatus.trim().toLowerCase()
  if (closedStatuses.has(normalized) || flags?.closed === true) {
    return { status: 'closed', lifecycle: 'terminal' }
  }
  if (resolvedStatuses.has(normalized) || flags?.solved === true) {
    return { status: 'resolved', lifecycle: 'terminal' }
  }
  return { status: 'active', lifecycle: 'active' }
}

export function freshnessForOncall(status: OncallStatus, severity: OncallSeverity): Freshness {
  let maxAgeSec: number
  if (status === 'closed') {
    maxAgeSec = 604_800
  } else if (status === 'resolved') {
    maxAgeSec = 86_400
  } else if (severity === 'P0' || severity === 'P1') {
    maxAgeSec = 300
  } else {
    maxAgeSec = 1_800
  }
  return { maxAgeSec, swrSec: maxAgeSec / 2, sieSec: oncallSieSec }
}

function parseTimestamp(value: unknown): number | null {
  if (value === undefined || value === null || value === '' || value === 0 || value === '0') {
    return null
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw unavailableError()
    const ms = value < 1e12 ? value * 1000 : value
    if (!Number.isSafeInteger(ms) || ms > MAX_EPOCH_MS) throw unavailableError()
    return ms
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || trimmed === '0') return null
    if (/^\d{10}$/u.test(trimmed)) return Number(trimmed) * 1000
    if (/^\d{13}$/u.test(trimmed)) return Number(trimmed)
    const iso = instantSchema.safeParse(trimmed)
    if (!iso.success) throw unavailableError()
    const ms = Date.parse(iso.data)
    if (!Number.isSafeInteger(ms)) throw unavailableError()
    return ms
  }
  throw unavailableError()
}

function collectIdentityTokens(value: unknown, target: string[]): void {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) target.push(trimmed)
    return
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    target.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectIdentityTokens(entry, target)
    return
  }
  if (isRecord(value)) {
    for (const key of ['id', 'user_id', 'userId', 'open_id', 'openId', 'email', 'username']) {
      const candidate = value[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        target.push(candidate.trim())
      } else if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0) {
        target.push(String(candidate))
      }
    }
  }
}

function resolveWaitingOn(
  status: OncallStatus,
  rawStatus: string,
  rawWaitingOn: unknown,
  assignedToMe: boolean,
  hasAnyAssignee: boolean,
): OncallWaitingOn {
  if (status !== 'active') return 'nobody'
  if (typeof rawWaitingOn === 'string') {
    const lower = rawWaitingOn.trim().toLowerCase()
    if (lower === 'me') return 'me'
    if (lower === 'other' || lower === 'reporter' || lower === 'requester' || lower === 'user' || lower === 'customer') {
      return 'other'
    }
    if (lower === 'nobody' || lower === 'none') return 'nobody'
  }
  if (waitingOtherStatuses.has(rawStatus.trim().toLowerCase())) return 'other'
  if (assignedToMe) return 'me'
  return hasAnyAssignee ? 'other' : 'nobody'
}

function parseFlowRecord(
  raw: unknown,
  source: 'flows' | 'flow',
  selfIds: ReadonlySet<string>,
): ParsedFlow {
  if (!isRecord(raw)) throw unavailableError()
  const flowId = parsePositiveId(firstDefined(raw, ['id', 'flow_id', 'flowId', 'ticket_id', 'number']))
  if (flowId === null) throw unavailableError()

  const closedFlag = typeof raw.closed === 'boolean' ? raw.closed : undefined
  const solvedFlag = typeof raw.solved === 'boolean' ? raw.solved : undefined
  const rawStatusText = extractText(
    firstDefined(raw, ['status', 'state', 'flow_status', 'status_name', 'status_label']),
  )
  const rawStatus =
    rawStatusText ??
    (closedFlag === true ? 'closed' : solvedFlag === true ? 'resolved' : solvedFlag === false ? 'open' : null)
  if (rawStatus === null) throw unavailableError()

  const { status, lifecycle } = classifyOncallStatus(rawStatus, {
    closed: closedFlag,
    solved: solvedFlag,
  })
  const severity = normalizeOncallSeverity(firstDefined(raw, ['severity', 'priority', 'level', 'urgency']))

  const createdAt = parseTimestamp(firstDefined(raw, ['created_at', 'createdAt', 'create_time', 'createTime']))
  const updatedAt = parseTimestamp(
    firstDefined(raw, ['updated_at', 'updatedAt', 'update_time', 'updateTime', 'last_updated_at', 'lastUpdatedAt']),
  )
  const title = extractText(firstDefined(raw, ['title', 'subject', 'summary', 'name']))

  const assigneeTokens: string[] = []
  for (const key of ['assignee', 'handler', 'owner', 'assignees', 'handlers', 'current_handlers']) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined && raw[key] !== null) {
      collectIdentityTokens(raw[key], assigneeTokens)
    }
  }
  const explicitAssigned = firstDefined(raw, ['assigned_to_me', 'assignedToMe', 'is_assigned_to_me'])
  const rawWaitingOn = firstDefined(raw, ['waiting_on', 'waitingOn'])

  let assignedToMe: boolean
  if (selfIds.size > 0 && assigneeTokens.length > 0) {
    assignedToMe = assigneeTokens.some(token => selfIds.has(token))
  } else if (typeof explicitAssigned === 'boolean') {
    assignedToMe = explicitAssigned
  } else if (typeof rawWaitingOn === 'string' && rawWaitingOn.trim().toLowerCase() === 'me') {
    assignedToMe = true
  } else if (source === 'flows') {
    assignedToMe = true
  } else {
    assignedToMe = false
  }

  const waitingOn = resolveWaitingOn(status, rawStatus, rawWaitingOn, assignedToMe, assigneeTokens.length > 0)

  return {
    flowId,
    status,
    rawStatus,
    lifecycle,
    severity,
    assignedToMe,
    waitingOn,
    createdAt,
    updatedAt,
    title,
  }
}

function isTimeoutError(error: unknown): boolean {
  const parsed = observationErrorSchema.safeParse(error)
  return parsed.success && parsed.data.kind === 'timeout'
}

export class OncallAdapter implements Capability {
  readonly descriptor: Capability['descriptor']
  private readonly runner: Runner
  private readonly clock: Clock
  private readonly selfIds: ReadonlySet<string>
  private readonly maxPages: number
  private readonly baseIntervalSec: number
  private readonly maxBackoffSec: number
  private readonly staleAfterDays: number
  private readonly staleAfterMs: number
  private readonly queryIntervals = new Map<string, number>()
  private readonly queryDescriptors = new Map<string, DiscoveryQuery>()

  constructor(options: OncallAdapterOptions = {}) {
    const maxPages = options.maxPages ?? oncallDefaultMaxPages
    if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
      throw new RangeError('maxPages must be a positive safe integer')
    }
    const baseIntervalSec = options.onCall ? oncallIntervalSec.onCall : oncallIntervalSec.offDuty
    const maxBackoffSec = options.maxBackoffSec ?? oncallDefaultMaxBackoffSec
    if (!Number.isFinite(maxBackoffSec) || maxBackoffSec < baseIntervalSec) {
      throw new RangeError('maxBackoffSec must be a finite number >= base interval')
    }
    const staleAfterDays = options.staleAfterDays ?? oncallDefaultStaleAfterDays
    if (!Number.isFinite(staleAfterDays) || staleAfterDays <= 0) {
      throw new RangeError('staleAfterDays must be a positive finite number')
    }

    this.runner = options.runner ?? defaultOncallRunner
    this.clock = options.clock ?? new SystemClock()
    this.selfIds = new Set((options.selfIds ?? []).map(id => id.trim()).filter(id => id.length > 0))
    this.maxPages = maxPages
    this.baseIntervalSec = baseIntervalSec
    this.maxBackoffSec = maxBackoffSec
    this.staleAfterDays = staleAfterDays
    this.staleAfterMs = staleAfterDays * MS_PER_DAY

    const flowsQuery: DiscoveryQuery = {
      name: FLOWS_QUERY,
      intervalSec: baseIntervalSec,
      freshness: freshnessForOncall('active', 'P2'),
    }
    this.queryIntervals.set(FLOWS_QUERY, baseIntervalSec)
    this.queryDescriptors.set(FLOWS_QUERY, flowsQuery)

    this.descriptor = {
      name: oncallCapabilityName,
      entityTypes: [oncallEntityType],
      queries: [flowsQuery],
      ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    }
  }

  currentIntervalSec(queryName: string = FLOWS_QUERY): number {
    const interval = this.queryIntervals.get(queryName)
    if (interval === undefined) throw unavailableError()
    return interval
  }

  private setIntervalSec(queryName: string, intervalSec: number): void {
    this.queryIntervals.set(queryName, intervalSec)
    const descriptor = this.queryDescriptors.get(queryName)
    if (descriptor !== undefined) descriptor.intervalSec = intervalSec
  }

  private recordTimeout(queryName: string): void {
    const current = this.queryIntervals.get(queryName) ?? this.baseIntervalSec
    this.setIntervalSec(queryName, Math.min(current * 2, this.maxBackoffSec))
  }

  private resetBackoff(queryName: string): void {
    this.setIntervalSec(queryName, this.baseIntervalSec)
  }

  private async runAllowlisted(op: Operation, values: Operands): Promise<unknown> {
    const { command, args } = commandFor(op, values)
    let result: Result
    try {
      result = await this.runner(command, args)
    } catch (error) {
      const typed = observationErrorSchema.safeParse(error)
      if (typed.success) throw typed.data
      throw unavailableError()
    }
    if (result.exitCode !== 0) {
      throw classifyCommandFailure(result)
    }
    return unwrapEnvelope(result.stdout)
  }

  private toObservation(flow: ParsedFlow, command: 'flows' | 'flow', args: string[], now: Date): Observation {
    const lastActivityAt = flow.updatedAt ?? flow.createdAt
    const staleIdle =
      flow.status === 'active' &&
      lastActivityAt !== null &&
      now.getTime() - lastActivityAt > this.staleAfterMs

    return {
      entityKey: oncallFlowKey(flow.flowId),
      entityType: oncallEntityType,
      status: 'ok',
      observedAt: now.toISOString(),
      source: {
        capability: oncallCapabilityName,
        command,
        args,
      },
      freshness: freshnessForOncall(flow.status, flow.severity),
      fields: {
        flowId: flow.flowId,
        identifier: flow.flowId,
        status: flow.status,
        rawStatus: flow.rawStatus,
        lifecycle: flow.lifecycle,
        severity: flow.severity,
        assignedToMe: flow.assignedToMe,
        waitingOn: flow.waitingOn,
        staleIdle,
        staleAfterDays: this.staleAfterDays,
        createdAt: flow.createdAt,
        updatedAt: flow.updatedAt,
        title: flow.title,
      },
    }
  }

  async discover(queryName: string): Promise<Observation[]> {
    if (queryName !== FLOWS_QUERY) throw unavailableError()
    const seenPages = new Set<string>()
    const observationsByKey = new Map<string, Observation>()

    try {
      for (let page = 1; ; page++) {
        const pageStr = String(page)
        const payload = await this.runAllowlisted('flows', { page: pageStr })
        const parsed = parsePagePayload(payload)
        if (parsed.returnedPage !== undefined && parsed.returnedPage !== page) {
          throw unavailableError()
        }

        if (parsed.items.length === 0) {
          if (
            parsed.hasMore === true ||
            (parsed.total !== undefined && parsed.total > observationsByKey.size)
          ) {
            throw unavailableError()
          }
          break
        }

        const fingerprint = pageFingerprint(parsed.items)
        if (seenPages.has(fingerprint)) {
          throw unavailableError()
        }
        seenPages.add(fingerprint)

        const observedAt = this.clock.now()
        for (const entry of parsed.items) {
          const flow = parseFlowRecord(entry, 'flows', this.selfIds)
          const observation = this.toObservation(flow, 'flows', [pageStr], observedAt)
          observationsByKey.set(observation.entityKey, observation)
        }

        const reachedTotal = parsed.total !== undefined && page * oncallPageSize >= parsed.total
        const reachedEnd =
          parsed.hasMore === false ||
          reachedTotal ||
          (parsed.items.length < oncallPageSize && parsed.hasMore !== true && parsed.total === undefined)
        if (reachedEnd) break
        if (page >= this.maxPages) throw unavailableError()
      }
      this.resetBackoff(queryName)
      return [...observationsByKey.values()]
    } catch (error) {
      if (isTimeoutError(error)) this.recordTimeout(queryName)
      throw error
    }
  }

  async get(entityKey: string): Promise<Observation> {
    const flowId = parseOncallFlowKey(entityKey)
    if (flowId === null) throw notFoundError()

    const payload = await this.runAllowlisted('flow', { number: flowId })
    if (payload === null) throw notFoundError()
    if (!isRecord(payload)) throw unavailableError()

    let target: unknown = payload
    if (Object.hasOwn(payload, 'flow')) {
      if (payload.flow === null) throw notFoundError()
      target = payload.flow
    } else if (Object.hasOwn(payload, 'item')) {
      if (payload.item === null) throw notFoundError()
      target = payload.item
    }

    const flow = parseFlowRecord(target, 'flow', this.selfIds)
    if (flow.flowId !== flowId) throw notFoundError()

    return this.toObservation(flow, 'flow', [flowId], this.clock.now())
  }

  responsibility(item: Observation): ResponsibilityFact | null {
    if (item.status !== 'ok' || item.entityType !== oncallEntityType) return null
    const flowId = parseOncallFlowKey(item.entityKey)
    if (flowId === null) return null

    const { status, assignedToMe, waitingOn, staleIdle, updatedAt, createdAt } = item.fields
    if (status !== 'active' && status !== 'resolved' && status !== 'closed') return null

    const revision =
      typeof updatedAt === 'number' && Number.isSafeInteger(updatedAt)
        ? updatedAt
        : typeof createdAt === 'number' && Number.isSafeInteger(createdAt)
          ? createdAt
          : Date.parse(item.observedAt)
    if (!Number.isSafeInteger(revision)) return null

    if (status === 'closed') {
      return {
        phase: 'done',
        revision,
        policy: POLICY_VERSION,
        category: 'oncall',
        resolutionScope: 'final-instance',
        conclusion: `${flowId} · 已关闭`,
        conclusionEn: `${flowId} · Closed`,
      }
    }
    if (status === 'resolved') {
      return {
        phase: 'done',
        revision,
        policy: POLICY_VERSION,
        category: 'oncall',
        conclusion: `${flowId} · 已解决`,
        conclusionEn: `${flowId} · Resolved`,
      }
    }
    if (assignedToMe === true && waitingOn === 'other') {
      return {
        phase: 'waiting_other',
        revision,
        policy: POLICY_VERSION,
        category: 'oncall',
        conclusion: `${flowId} · 等待对方反馈`,
        conclusionEn: `${flowId} · Waiting for follow-up`,
      }
    }
    if (assignedToMe === true) {
      return {
        phase: 'pending_me',
        revision,
        policy: POLICY_VERSION,
        category: 'oncall',
        conclusion: staleIdle === true ? `${flowId} · 待我处理（陈年待办）` : `${flowId} · 待我处理`,
        conclusionEn: staleIdle === true ? `${flowId} · Assigned to me (stale)` : `${flowId} · Assigned to me`,
      }
    }
    return {
      phase: 'released',
      revision,
      policy: POLICY_VERSION,
      category: 'oncall',
      conclusion: `${flowId} · 当前未指派给我`,
      conclusionEn: `${flowId} · Not currently assigned to me`,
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
