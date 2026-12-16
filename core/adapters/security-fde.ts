import { z } from 'zod'
import { SystemClock, type Clock } from '../clock.ts'
import type { Freshness, Obligation, Observation, ObservationError } from '../domain.ts'
import type { Capability, ProjectedObligation, ResponsibilityFact } from '../ports.ts'
import { commandFor, type Operands, type Operation, type Result, type Runner } from './commands.ts'
import { readCommand } from './exec.ts'
import { parseSecurityFdeRiskKey, securityFdeRiskKey } from './keys.ts'

export const securityFdeCapabilityName = 'security-fde'
export const securityFdeEntityType = 'security.risk'
export const securityFdeRoute = { platform: 'bytedance', tenant: 'security-fde' } as const
export const securityFdeReadScope = 'security-fde:risk:read'

export type SecurityFdeSeverity = 'critical' | 'high' | 'medium' | 'low' | 'unknown'
export type SecurityFdeLifecycle = 'active' | 'terminal'

export interface SecurityFdeOptions {
  clock?: Clock
  runner?: Runner
  ownerIds?: readonly string[]
  probeMineFlag?: boolean
}

const defaultLimits = { timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024 } as const
const sieSec = 86_400
const activeMaxAgeSec = 43_200
const urgentActiveMaxAgeSec = 3_600
const terminalMaxAgeSec = 604_800
const urgentDueWindowMs = 86_400 * 1000
const discoveryIntervalSec = 86_400
const responsibilityPolicy = 'security-fde-delivery-risk-v1'

const ownerIdsSchema = z.array(z.string().trim().min(1))
const isoInstantSchema = z.string().datetime({ offset: true })
const successEnvelopeSchema = z.object({
  status: z.literal('success'),
  data: z.record(z.unknown()),
})

const mineFlagPattern = /^\s*(?:-[A-Za-z],\s*)?--mine(?:\s|=|$)/mu
const notFoundCodePattern = /(?:err_?risk_?not_?found|^(?:security_fde_)?risk_not_found$)/iu
const notFoundMessagePattern = /err_?risk_?not_?found/iu
const authCodePattern = /(?:missing[_ -]?scope|unauthorized|forbidden|permission[_ -]?denied|access[_ -]?denied|unauthenticated)/iu
const authMessagePattern = /\b(?:missing[_ -]?scope|unauthorized)\b/iu
const stderrTimeoutPattern = /\b(?:http|status(?:_?code)?)\s*[:=]?\s*(?:408|504)\b/iu
const stderrAuthPattern = /\bmissing[_ -]?scope\b|\b(?:http|status(?:_?code)?)\s*[:=]?\s*(?:401|403)\b/iu
const stderrNotFoundPattern = /err_?risk_?not_?found|\b(?:http|status(?:_?code)?)\s*[:=]?\s*404\b/iu

const idKeys = ['id', 'riskId', 'risk_id', '_id'] as const
const titleKeys = ['riskName', 'risk_name', 'title', 'name'] as const
const statusKeys = ['status', 'state', 'riskStatus', 'risk_status'] as const
const severityKeys = ['severity', 'riskLevel', 'risk_level', 'riskSeverity', 'risk_severity', 'level'] as const
const dueAtKeys = ['dueAt', 'due_at', 'deadline', 'slaDeadline', 'sla_deadline', 'expireAt', 'expire_at', 'expectFixTime', 'expect_fix_time', 'fixDeadline', 'fix_deadline'] as const
const updatedAtKeys = ['updatedAt', 'updated_at', 'updateTime', 'update_time', 'modifyTime', 'modify_time', 'UpdateTime'] as const
const createdAtKeys = ['createdAt', 'created_at', 'createTime', 'create_time', 'CreateTime'] as const
const revisionKeys = ['revision', 'version', 'Revision'] as const
const customerKeys = ['customerName', 'customer_name'] as const
const projectKeys = ['mainProjectId', 'main_project_id'] as const
const categoryKeys = ['category', 'riskCategory', 'risk_category', 'type'] as const
const urlKeys = ['url', 'link', 'detailUrl', 'detail_url'] as const
const sceneKeys = ['scene', 'projectType', 'project_type'] as const
const ownerKeys = [
  'owner', 'owners', 'ownerId', 'owner_id', 'ownerIds', 'owner_ids', 'riskOwner', 'risk_owner',
  'assignee', 'assignees', 'assigneeId', 'assignee_id', 'assigneeIds', 'assignee_ids',
  'handler', 'handlers', 'handlerId', 'handler_id', 'handlerIds', 'handler_ids',
] as const
const userIdentityKeys = [
  'id', 'user_id', 'userId', 'open_id', 'openId', 'union_id', 'unionId',
  'username', 'user_name', 'userName', 'email', 'employee_id', 'employeeId', 'token',
] as const
const optionTextKeys = ['value', 'code', 'name', 'label'] as const

const terminalStatuses = new Set([
  '已修复', '已解决', '已关闭', '已忽略', '已豁免', '误报', '已解除',
  'fixed', 'resolved', 'closed', 'ignored', 'accepted', 'false_positive', 'done',
])

const severityAliases = new Map<string, Exclude<SecurityFdeSeverity, 'unknown'>>([
  ['critical', 'critical'],
  ['crit', 'critical'],
  ['urgent', 'critical'],
  ['fatal', 'critical'],
  ['p0', 'critical'],
  ['s0', 'critical'],
  ['严重', 'critical'],
  ['极高', 'critical'],
  ['紧急', 'critical'],
  ['超危', 'critical'],
  ['致命', 'critical'],
  ['严重风险', 'critical'],
  ['极高风险', 'critical'],
  ['high', 'high'],
  ['p1', 'high'],
  ['s1', 'high'],
  ['高', 'high'],
  ['高危', 'high'],
  ['高风险', 'high'],
  ['medium', 'medium'],
  ['med', 'medium'],
  ['moderate', 'medium'],
  ['normal', 'medium'],
  ['p2', 'medium'],
  ['s2', 'medium'],
  ['中', 'medium'],
  ['中危', 'medium'],
  ['中等', 'medium'],
  ['中风险', 'medium'],
  ['low', 'low'],
  ['minor', 'low'],
  ['info', 'low'],
  ['informational', 'low'],
  ['p3', 'low'],
  ['s3', 'low'],
  ['低', 'low'],
  ['低危', 'low'],
  ['低风险', 'low'],
  ['提示', 'low'],
])

const pendingLabels: Readonly<Record<SecurityFdeSeverity, readonly [string, string]>> = {
  critical: ['待处理（严重风险）', 'Action required (critical risk)'],
  high: ['待处理（高危风险）', 'Action required (high risk)'],
  medium: ['待处理（中危风险）', 'Action required (medium risk)'],
  low: ['待处理（低危风险）', 'Action required (low risk)'],
  unknown: ['待处理安全风险', 'Security risk action required'],
}

const defaultRunner: Runner = (command, args) => readCommand(command, args, defaultLimits)

function freshnessWindow(maxAgeSec: number): Freshness {
  return { maxAgeSec, swrSec: maxAgeSec / 2, sieSec }
}

function missingScope(): ObservationError {
  return {
    kind: 'auth_missing_scope',
    scope: securityFdeReadScope,
    message: 'Security FDE risk read permission required',
  }
}

function notFound(): ObservationError {
  return {
    kind: 'not_found',
    message: 'Security FDE risk not found',
  }
}

function timeoutError(): ObservationError {
  return {
    kind: 'timeout',
    message: 'Security FDE request timed out',
  }
}

function unavailable(message = 'Security FDE source unavailable'): ObservationError {
  return {
    kind: 'unavailable',
    message,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function parseJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function readText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (isRecord(value)) {
    for (const key of optionTextKeys) {
      const candidate = own(value, key)
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim()
      }
    }
  }
  return null
}

function readIdScalar(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value)
  }
  return null
}

function pickFromSources(sources: readonly Record<string, unknown>[], keys: readonly string[]): unknown {
  for (const source of sources) {
    for (const key of keys) {
      const value = own(source, key)
      if (value !== undefined && value !== null) return value
    }
  }
  return undefined
}

function pickText(sources: readonly Record<string, unknown>[], keys: readonly string[]): string | null {
  for (const source of sources) {
    for (const key of keys) {
      const text = readText(own(source, key))
      if (text !== null) return text
    }
  }
  return null
}

function parseHttpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    const ms = value >= 1e12 ? Math.trunc(value) : Math.trunc(value * 1000)
    return Number.isSafeInteger(ms) && Math.abs(ms) <= 8.64e15 ? ms : null
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^\d{10}$/u.test(trimmed)) {
    const ms = Number(trimmed) * 1000
    return Number.isSafeInteger(ms) && ms > 0 ? ms : null
  }
  if (/^\d{13}$/u.test(trimmed)) {
    const ms = Number(trimmed)
    return Number.isSafeInteger(ms) && ms > 0 ? ms : null
  }
  const normalized = trimmed.includes(' ') && !trimmed.includes('T') ? trimmed.replace(' ', 'T') : trimmed
  const withSeconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})?$/u.test(normalized)
    ? `${normalized.slice(0, 16)}:00${normalized.slice(16)}`
    : normalized
  const candidate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/u.test(withSeconds)
    ? `${withSeconds}+08:00`
    : withSeconds
  if (!isoInstantSchema.safeParse(candidate).success) return null
  const ms = Date.parse(candidate)
  return Number.isSafeInteger(ms) && Math.abs(ms) <= 8.64e15 ? ms : null
}

function parseSourceRevision(sources: readonly Record<string, unknown>[]): number | null {
  const raw = pickFromSources(sources, revisionKeys)
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw
  if (typeof raw === 'string' && /^\d+$/u.test(raw.trim())) {
    const parsed = Number(raw.trim())
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
  }
  return null
}

export function normalizeSecurityFdeSeverity(value: unknown): SecurityFdeSeverity {
  if (isRecord(value)) {
    for (const key of optionTextKeys) {
      const nested = own(value, key)
      if (typeof nested === 'string') {
        const mapped = severityAliases.get(nested.trim().toLowerCase())
        if (mapped) return mapped
      }
    }
    return 'unknown'
  }
  if (typeof value !== 'string') return 'unknown'
  return severityAliases.get(value.trim().toLowerCase()) ?? 'unknown'
}

export function isP0SecurityFdeSeverity(severity: SecurityFdeSeverity): boolean {
  return severity === 'critical' || severity === 'high'
}

export function classifySecurityFdeLifecycle(value: unknown): SecurityFdeLifecycle {
  const candidates: string[] = []
  if (typeof value === 'string') {
    candidates.push(value)
  } else if (isRecord(value)) {
    for (const key of optionTextKeys) {
      const nested = own(value, key)
      if (typeof nested === 'string') candidates.push(nested)
    }
  }
  for (const candidate of candidates) {
    const trimmed = candidate.trim()
    if (!trimmed) continue
    if (terminalStatuses.has(trimmed)) return 'terminal'
    const normalized = trimmed.toLowerCase().replace(/[\s-]+/gu, '_')
    if (terminalStatuses.has(normalized)) return 'terminal'
  }
  return 'active'
}

export function securityFdeFreshness(
  lifecycle: SecurityFdeLifecycle,
  dueAtMs: number | null,
  nowMs: number,
): Freshness {
  if (lifecycle === 'terminal') return freshnessWindow(terminalMaxAgeSec)
  if (dueAtMs !== null && dueAtMs - nowMs <= urgentDueWindowMs) {
    return freshnessWindow(urgentActiveMaxAgeSec)
  }
  return freshnessWindow(activeMaxAgeSec)
}

function collectErrorSignals(raw: unknown): { statusCodes: number[], codes: string[], messages: string[] } {
  const statusCodes: number[] = []
  const codes: string[] = []
  const messages: string[] = []
  if (!isRecord(raw)) return { statusCodes, codes, messages }

  const inspect = (obj: Record<string, unknown>, depth: number) => {
    if (depth > 4) return
    for (const key of ['status_code', 'statusCode', 'http_status', 'httpStatus']) {
      const value = own(obj, key)
      if (typeof value === 'number' && Number.isInteger(value)) statusCodes.push(value)
    }
    const code = own(obj, 'code')
    if (typeof code === 'number' && Number.isInteger(code)) statusCodes.push(code)
    else if (typeof code === 'string' && code.trim()) codes.push(code.trim())
    for (const key of ['type', 'subtype']) {
      const value = own(obj, key)
      if (typeof value === 'string' && value.trim()) codes.push(value.trim())
    }
    const message = own(obj, 'message')
    if (typeof message === 'string' && message.trim()) messages.push(message.trim())
    const details = own(obj, 'details')
    if (typeof details === 'string' && details.trim()) messages.push(details.trim())
    else if (isRecord(details)) inspect(details, depth + 1)
  }

  inspect(raw, 0)
  const nestedError = own(raw, 'error')
  if (typeof nestedError === 'string' && nestedError.trim()) messages.push(nestedError.trim())
  else if (isRecord(nestedError)) inspect(nestedError, 1)
  return { statusCodes, codes, messages }
}

function classifyJsonError(raw: unknown): ObservationError {
  const { statusCodes, codes, messages } = collectErrorSignals(raw)
  if (statusCodes.some(code => code === 408 || code === 504)) return timeoutError()
  if (
    statusCodes.some(code => code === 401 || code === 403)
    || codes.some(code => authCodePattern.test(code))
    || messages.some(message => authMessagePattern.test(message))
  ) {
    return missingScope()
  }
  if (
    statusCodes.includes(404)
    || codes.some(code => notFoundCodePattern.test(code))
    || messages.some(message => notFoundMessagePattern.test(message))
  ) {
    return notFound()
  }
  return unavailable()
}

function classifyResultFailure(result: Result): ObservationError {
  if (result.exitCode === 124) return timeoutError()
  for (const stream of [result.stdout, result.stderr]) {
    const parsed = parseJson(stream)
    if (parsed !== undefined) {
      const classified = classifyJsonError(parsed)
      if (classified.kind !== 'unavailable') return classified
    }
  }
  if (result.stderr) {
    if (stderrTimeoutPattern.test(result.stderr)) return timeoutError()
    if (stderrAuthPattern.test(result.stderr)) return missingScope()
    if (stderrNotFoundPattern.test(result.stderr)) return notFound()
  }
  return unavailable()
}

function sanitizeThrownError(error: unknown): ObservationError {
  if (isRecord(error)) {
    const kind = own(error, 'kind')
    if (typeof kind === 'string') {
      switch (kind) {
        case 'auth_missing_scope': return missingScope()
        case 'not_found': return notFound()
        case 'timeout': return timeoutError()
        case 'unavailable': return unavailable()
      }
    }
  }
  return unavailable()
}

function extractOwnerInfo(sources: readonly Record<string, unknown>[]): { present: boolean, ids: string[] } {
  const seen = new Set<string>()
  let present = false

  const visit = (value: unknown) => {
    const scalar = readIdScalar(value)
    if (scalar !== null) {
      present = true
      seen.add(scalar)
      return
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (entry === undefined || entry === null) continue
        if (typeof entry === 'string' && entry.trim().length === 0) continue
        present = true
        visit(entry)
      }
      return
    }
    if (isRecord(value)) {
      if (Object.keys(value).length > 0) present = true
      for (const key of userIdentityKeys) {
        const id = readIdScalar(own(value, key))
        if (id !== null) seen.add(id)
      }
    }
  }

  for (const source of sources) {
    for (const key of ownerKeys) {
      const value = own(source, key)
      if (value === undefined || value === null) continue
      if (typeof value === 'string' && value.trim().length === 0) continue
      visit(value)
    }
  }
  return { present, ids: [...seen] }
}

function extractCanonicalRiskKey(sources: readonly Record<string, unknown>[]): { entityKey: string, riskId: string } {
  let canonicalKey: string | null = null
  let canonicalId: string | null = null
  for (const source of sources) {
    for (const key of idKeys) {
      const raw = own(source, key)
      if (raw === undefined || raw === null) continue
      if (typeof raw !== 'string') throw unavailable()
      const trimmed = raw.trim()
      if (!trimmed) continue
      let entityKey: string
      try {
        entityKey = securityFdeRiskKey(trimmed)
      } catch {
        throw unavailable()
      }
      const riskId = trimmed.toLowerCase()
      if (canonicalKey !== null && canonicalKey !== entityKey) throw unavailable()
      canonicalKey = entityKey
      canonicalId = riskId
    }
  }
  if (canonicalKey === null || canonicalId === null) throw unavailable()
  return { entityKey: canonicalKey, riskId: canonicalId }
}

function recordSources(record: Record<string, unknown>): Record<string, unknown>[] {
  const values = own(record, 'values')
  return isRecord(values) ? [record, values] : [record]
}

function extractListRecords(data: Record<string, unknown>): Record<string, unknown>[] {
  if (own(data, 'complete') === false || own(data, 'truncated') === true) throw unavailable()
  for (const key of ['records', 'items', 'risks'] as const) {
    const value = own(data, key)
    if (value === undefined) continue
    if (!Array.isArray(value)) throw unavailable()
    const rows: Record<string, unknown>[] = []
    for (const entry of value) {
      if (!isRecord(entry)) throw unavailable()
      rows.push(entry)
    }
    return rows
  }
  throw unavailable()
}

function extractDetailRecord(data: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['risk', 'record'] as const) {
    const nested = own(data, key)
    if (nested !== undefined) {
      if (!isRecord(nested)) throw unavailable()
      return nested
    }
  }
  return data
}

export class SecurityFdeAdapter implements Capability {
  readonly descriptor: Capability['descriptor']
  private readonly clock: Clock
  private readonly runner: Runner
  private readonly ownerIds: ReadonlySet<string>
  private readonly probeMineFlag: boolean
  private mineFlagSupported: boolean | undefined

  constructor(options: SecurityFdeOptions = {}) {
    this.clock = options.clock ?? new SystemClock()
    this.runner = options.runner ?? defaultRunner
    this.ownerIds = new Set(options.ownerIds === undefined ? [] : ownerIdsSchema.parse(options.ownerIds))
    this.probeMineFlag = options.probeMineFlag ?? true
    this.descriptor = {
      name: securityFdeCapabilityName,
      entityTypes: [securityFdeEntityType],
      queries: [
        {
          name: 'myRisks',
          intervalSec: discoveryIntervalSec,
          freshness: freshnessWindow(activeMaxAgeSec),
        },
      ],
    }
  }

  private async runOp(op: Operation, values: Operands = {}): Promise<Result> {
    const { command, args } = commandFor(op, values)
    try {
      return await this.runner(command, args)
    } catch (error) {
      throw sanitizeThrownError(error)
    }
  }

  private async runJson(op: Operation, values: Operands = {}): Promise<Record<string, unknown>> {
    const result = await this.runOp(op, values)
    if (result.exitCode !== 0) throw classifyResultFailure(result)
    const parsed = parseJson(result.stdout)
    if (parsed === undefined) throw unavailable()
    const envelope = successEnvelopeSchema.safeParse(parsed)
    if (!envelope.success) throw classifyJsonError(parsed)
    return envelope.data.data
  }

  private async ensureMineFlagSupported(): Promise<void> {
    if (!this.probeMineFlag || this.mineFlagSupported === true) return
    if (this.mineFlagSupported === false) {
      throw unavailable('Security FDE CLI does not support --mine personal risk discovery')
    }
    const result = await this.runOp('riskHelp')
    if (result.exitCode !== 0) throw classifyResultFailure(result)
    this.mineFlagSupported = mineFlagPattern.test(result.stdout)
    if (!this.mineFlagSupported) {
      throw unavailable('Security FDE CLI does not support --mine personal risk discovery')
    }
  }

  private toObservation(
    record: Record<string, unknown>,
    command: 'myRisks' | 'risk',
    args: string[],
    now: Date,
  ): { observation: Observation, matchesOwner: boolean } {
    const sources = recordSources(record)
    const { entityKey, riskId } = extractCanonicalRiskKey(sources)
    const scene = pickText(sources, sceneKeys)
    if (scene !== null && scene.toLowerCase() !== 'delivery' && scene !== '交付') {
      throw unavailable()
    }
    const rawStatus = pickFromSources(sources, statusKeys)
    const status = readText(rawStatus) ?? 'unknown'
    const lifecycle = classifySecurityFdeLifecycle(rawStatus)
    const severity = normalizeSecurityFdeSeverity(pickFromSources(sources, severityKeys))
    const isP0Severity = isP0SecurityFdeSeverity(severity)
    const title = pickText(sources, titleKeys) ?? riskId
    const ownerInfo = extractOwnerInfo(sources)
    const hasOwnerFilter = this.ownerIds.size > 0 && ownerInfo.present
    const matchesOwner = !hasOwnerFilter || ownerInfo.ids.some(id => this.ownerIds.has(id))
    const waitingOn = lifecycle === 'terminal' ? 'nobody' : matchesOwner ? 'me' : 'other'

    const nowMs = now.getTime()
    const dueAtMs = parseTimestampMs(pickFromSources(sources, dueAtKeys))
    const updatedAtMs = parseTimestampMs(pickFromSources(sources, updatedAtKeys))
    const createdAtMs = parseTimestampMs(pickFromSources(sources, createdAtKeys))
    const revision = updatedAtMs ?? createdAtMs ?? nowMs
    const sourceRevision = parseSourceRevision(sources)
    const customerName = pickText(sources, customerKeys)
    const mainProjectId = pickText(sources, projectKeys)
    const riskCategory = pickText(sources, categoryKeys)
    const url = parseHttpsUrl(pickFromSources(sources, urlKeys))

    const fields: Observation['fields'] = {
      riskId,
      scene: 'delivery',
      title,
      status,
      lifecycle,
      severity,
      isP0Severity,
      waitingOn,
      revision,
      owners: ownerInfo.ids,
    }
    if (dueAtMs !== null) fields.dueAt = new Date(dueAtMs).toISOString()
    if (updatedAtMs !== null) fields.updatedAt = new Date(updatedAtMs).toISOString()
    if (createdAtMs !== null) fields.createdAt = new Date(createdAtMs).toISOString()
    if (sourceRevision !== null) fields.sourceRevision = sourceRevision
    if (customerName !== null) fields.customerName = customerName
    if (mainProjectId !== null) fields.mainProjectId = mainProjectId
    if (riskCategory !== null) fields.riskCategory = riskCategory
    if (url !== null) fields.url = url

    return {
      matchesOwner,
      observation: {
        entityKey,
        entityType: securityFdeEntityType,
        fields,
        observedAt: now.toISOString(),
        source: { capability: securityFdeCapabilityName, command, args },
        freshness: securityFdeFreshness(lifecycle, dueAtMs, nowMs),
        status: 'ok',
      },
    }
  }

  async discover(queryName: string): Promise<Observation[]> {
    if (queryName !== 'myRisks') throw unavailable('Unknown Security FDE discovery query')
    await this.ensureMineFlagSupported()
    const data = await this.runJson('myRisks')
    const rows = extractListRecords(data)
    const now = this.clock.now()
    const seen = new Map<string, string>()
    const observations: Observation[] = []
    for (const row of rows) {
      const { observation, matchesOwner } = this.toObservation(row, 'myRisks', [], now)
      const fingerprint = JSON.stringify(observation.fields)
      const previous = seen.get(observation.entityKey)
      if (previous !== undefined) {
        if (previous !== fingerprint) throw unavailable()
        continue
      }
      seen.set(observation.entityKey, fingerprint)
      if (matchesOwner) observations.push(observation)
    }
    return observations
  }

  async get(entityKey: string): Promise<Observation> {
    const riskId = parseSecurityFdeRiskKey(entityKey)
    if (riskId === null) throw notFound()
    const data = await this.runJson('risk', { risk: riskId })
    const record = extractDetailRecord(data)
    const { observation } = this.toObservation(record, 'risk', [riskId], this.clock.now())
    if (observation.entityKey !== entityKey) {
      throw unavailable('Security FDE returned mismatched risk id')
    }
    return observation
  }

  responsibility(item: Observation): ResponsibilityFact | null {
    if (item.status !== 'ok' || item.entityType !== securityFdeEntityType) return null
    const riskId = parseSecurityFdeRiskKey(item.entityKey)
    if (riskId === null) return null
    const { lifecycle, waitingOn, severity, title, revision } = item.fields
    if (lifecycle !== 'active' && lifecycle !== 'terminal') return null
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision)) return null
    const heading = typeof title === 'string' && title.trim().length > 0 ? title.trim() : riskId
    if (lifecycle === 'terminal') {
      return {
        phase: 'done',
        revision,
        policy: responsibilityPolicy,
        conclusion: `${heading} · 风险已关闭`,
        conclusionEn: `${heading} · Risk closed`,
        resolutionScope: 'final-instance',
        category: 'security',
      }
    }
    if (waitingOn === 'other') {
      return {
        phase: 'released',
        revision,
        policy: responsibilityPolicy,
        conclusion: `${heading} · 当前非本人负责`,
        conclusionEn: `${heading} · Not assigned to me`,
        category: 'security',
      }
    }
    if (waitingOn !== 'me') return null
    const normalizedSeverity = typeof severity === 'string' && Object.hasOwn(pendingLabels, severity)
      ? severity as SecurityFdeSeverity
      : 'unknown'
    const [zh, en] = pendingLabels[normalizedSeverity]
    return {
      phase: 'pending_me',
      revision,
      policy: responsibilityPolicy,
      conclusion: `${heading} · ${zh}`,
      conclusionEn: `${heading} · ${en}`,
      category: 'security',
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
