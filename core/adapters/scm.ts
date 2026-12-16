import { z } from 'zod'
import { SystemClock } from '../clock.ts'
import type { Freshness, Obligation, Observation, ObservationError, Ref } from '../domain.ts'
import type { Capability, Clock, EntityLookupRoute, ProjectedObligation, ResponsibilityFact } from '../ports.ts'
import { commandFor, repoPattern, type Result, type Runner } from './commands.ts'
import { readCommand } from './exec.ts'
import { parseScmVersionKey, scmVersionKey, scmVersionPattern } from './keys.ts'

export const scmCapabilityName = 'scm'
export const scmEntityType = 'scm.version'
export const scmRoute = { platform: 'bytedance', tenant: 'scm' } as const
export const scmReadScope = 'scm:version:read'
export const watchedRepoTtlMs = 7 * 86_400_000
export const scmDiscoveryIntervalSec = 1_800
export const scmMaxRepoIntervalSec = scmDiscoveryIntervalSec * 4
export const runningMaxAgeSec = 180
export const maxRunningPollSec = 1_800
export const terminalMaxAgeSec = 31_536_000
export const scmSieSec = 86_400
export const scmDefaultLimits = { timeoutMs: 30_000, maxBytes: 8 * 1024 * 1024 } as const

export type ScmBuildLifecycle = 'active' | 'terminal'
export type ScmBuildStatus = 'running' | 'succeeded' | 'failed' | 'canceled'

export interface ScmConfig {
  repositories: readonly string[]
  selfIds: readonly string[]
  project?: string
  discoveryIntervalSec?: number
  maxRepoIntervalSec?: number
  watchedRepoTtlMs?: number
  limits?: { timeoutMs: number, maxBytes: number }
  aclScope?: 'shared' | 'owner'
  schedulable?: boolean
}

interface ParsedScmVersion {
  repo: string
  version: string
  entityKey: Ref
  status: ScmBuildStatus
  rawStatus: string
  lifecycle: ScmBuildLifecycle
  branch?: string
  commit?: string
  triggerBy?: string
  isMine: boolean
  createdAt: number
  updatedAt: number
  finishedAt?: number
}

interface SupersedingEvidence {
  version: string
  entityKey: Ref
  at: number
}

const maxEpochMs = 8_640_000_000_000_000
const maxRepoLength = 240
const responsibilityPolicy = 'scm-own-build-v1'
const isoInstant = z.string().datetime({ offset: true })

const runningFreshness: Freshness = {
  maxAgeSec: runningMaxAgeSec,
  swrSec: runningMaxAgeSec / 2,
  sieSec: scmSieSec,
}

const terminalFreshness: Freshness = {
  maxAgeSec: terminalMaxAgeSec,
  swrSec: 0,
  sieSec: scmSieSec,
}

const statusTable = new Map<string, { status: ScmBuildStatus, lifecycle: ScmBuildLifecycle }>([
  ['running', { status: 'running', lifecycle: 'active' }],
  ['pending', { status: 'running', lifecycle: 'active' }],
  ['building', { status: 'running', lifecycle: 'active' }],
  ['queued', { status: 'running', lifecycle: 'active' }],
  ['success', { status: 'succeeded', lifecycle: 'terminal' }],
  ['succeeded', { status: 'succeeded', lifecycle: 'terminal' }],
  ['failed', { status: 'failed', lifecycle: 'terminal' }],
  ['canceled', { status: 'canceled', lifecycle: 'terminal' }],
  ['cancelled', { status: 'canceled', lifecycle: 'terminal' }],
])

const rawErrorDetailSchema = z.object({
  code: z.union([z.string(), z.number()]).optional(),
  status_code: z.number().optional(),
  statusCode: z.number().optional(),
  http_status: z.number().optional(),
  type: z.string().optional(),
  subtype: z.string().optional(),
  message: z.string().optional(),
  missing_scopes: z.array(z.string()).optional(),
  missingScopes: z.array(z.string()).optional(),
}).passthrough()

const timeoutTextPattern = /timed?\s*out|timeout|deadline[_ -]?exceeded|etimedout/iu
const authTextPattern = /missing[_ -]?scope|insufficient[_ -]?scope|scm:version:read|unauthori[sz]ed|unauthenticated|forbidden|permission[_ -]?denied|access[_ -]?denied|token[_ -]?expired|not[_ -]?logged[_ -]?in|no[_ -]?permission/iu
const notFoundTextPattern = /not[_ -]?found|does\s+not\s+exist|no\s+such\s+repo/iu

const versionKeys = ['version', 'version_name', 'versionName', 'Version', 'VersionName', 'build_version', 'buildVersion', 'tag', 'Tag'] as const
const statusKeys = ['status', 'build_status', 'buildStatus', 'state', 'Status', 'BuildStatus', 'State'] as const
const branchKeys = ['branch', 'branch_name', 'branchName', 'git_branch', 'gitBranch', 'Branch', 'BranchName', 'ref', 'Ref'] as const
const commitKeys = ['commit', 'commit_id', 'commitId', 'commit_sha', 'commitSha', 'revision', 'sha', 'Commit', 'CommitId'] as const
const repoKeys = ['repo', 'repository', 'repo_path', 'repoPath', 'Repo', 'Repository'] as const
const createdKeys = ['created_at', 'createdAt', 'create_time', 'createTime', 'CreatedAt', 'started_at', 'startedAt', 'start_time', 'startTime'] as const
const finishedKeys = ['finished_at', 'finishedAt', 'finish_time', 'finishTime', 'FinishedAt', 'ended_at', 'endedAt', 'end_time', 'endTime'] as const
const updatedKeys = ['updated_at', 'updatedAt', 'update_time', 'updateTime', 'UpdatedAt'] as const
const triggerKeys = [
  'trigger_by', 'triggerBy', 'triggered_by', 'triggeredBy',
  'creator', 'Creator', 'author', 'Author', 'operator', 'Operator', 'user', 'User', 'committer',
  'user_id', 'userId', 'open_id', 'openId', 'creator_id', 'creatorId',
  'creator_email', 'creatorEmail', 'email', 'username',
] as const
const triggerNestedKeys = [
  'id', 'Id', 'ID', 'user_id', 'userId', 'UserId', 'open_id', 'openId', 'OpenId',
  'username', 'user_name', 'userName', 'email', 'Email', 'name', 'Name', 'login',
] as const
const listKeys = ['versions', 'items', 'list', 'records', 'Versions', 'Items', 'List'] as const

const missingScope = (): ObservationError => ({
  kind: 'auth_missing_scope',
  scope: scmReadScope,
  message: 'SCM version read permission required',
})
const notFound = (): ObservationError => ({ kind: 'not_found', message: 'SCM version unavailable' })
const timedOut = (): ObservationError => ({ kind: 'timeout', message: 'SCM query timed out' })
const unavailable = (): ObservationError => ({ kind: 'unavailable', message: 'SCM source unavailable' })

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOwn(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (hasOwn(record, key) && record[key] !== undefined && record[key] !== null) {
      return record[key]
    }
  }
  return undefined
}

function readTrimmedString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    if (!hasOwn(record, key)) continue
    const value = record[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

function positiveFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`Invalid ${label}`)
  return value
}

function positiveSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`Invalid ${label}`)
  return value
}

function freshnessWindow(maxAgeSec: number): Freshness {
  return { maxAgeSec, swrSec: maxAgeSec / 2, sieSec: scmSieSec }
}

export function parseScmRepo(repo: string): string {
  if (typeof repo !== 'string' || repo.length > maxRepoLength || !repoPattern.test(repo) || repo.includes('..')) {
    throw new TypeError('Invalid SCM repository')
  }
  return repo
}

/** Doubles poll interval for active builds starting at 180s and capping at 1800s. */
export function nextRunningPollSec(
  consecutiveRunning: number,
  baseSec = runningMaxAgeSec,
  maxSec = maxRunningPollSec,
): number {
  positiveFinite(baseSec, 'base running poll interval')
  if (!Number.isFinite(maxSec) || maxSec < baseSec) throw new RangeError('Invalid max running poll interval')
  if (consecutiveRunning === Infinity) return maxSec
  if (!Number.isFinite(consecutiveRunning) || consecutiveRunning <= 1) return baseSec
  const exponent = Math.min(Math.floor(consecutiveRunning) - 1, 30)
  return Math.min(maxSec, baseSec * 2 ** exponent)
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try { return JSON.parse(trimmed) } catch { return undefined }
}

function classifyErrorText(text: string): ObservationError | null {
  if (timeoutTextPattern.test(text)) return timedOut()
  if (authTextPattern.test(text)) return missingScope()
  if (notFoundTextPattern.test(text)) return notFound()
  return null
}

function isErrorCode(code: unknown): boolean {
  if (typeof code === 'number') return code !== 0
  if (typeof code === 'string') {
    const normalized = code.trim().toLowerCase()
    return normalized.length > 0 && normalized !== '0' && normalized !== 'ok' && normalized !== 'success'
  }
  return false
}

function classifyHttpStatus(value: unknown): ObservationError | null {
  if (value === 408 || value === 504) return timedOut()
  if (value === 401 || value === 403) return missingScope()
  if (value === 404) return notFound()
  return null
}

function classifyErrorEnvelope(raw: Record<string, unknown>): ObservationError | null {
  const isFailure = raw.ok === false
    || raw.status === 'error'
    || raw.status === 'failed'
    || (hasOwn(raw, 'error') && raw.error !== undefined && raw.error !== null)
    || (hasOwn(raw, 'code') && isErrorCode(raw.code))
  if (!isFailure) return null

  const top = rawErrorDetailSchema.safeParse(raw)
  const nested = hasOwn(raw, 'error') && isRecord(raw.error) ? rawErrorDetailSchema.safeParse(raw.error) : undefined
  const sources = [nested?.success ? nested.data : undefined, top.success ? top.data : undefined]

  for (const source of sources) {
    if (!source) continue
    for (const candidate of [source.status_code, source.statusCode, source.http_status, source.code]) {
      const matched = classifyHttpStatus(candidate)
      if (matched) return matched
    }
    if ((source.missing_scopes?.length ?? 0) > 0 || (source.missingScopes?.length ?? 0) > 0) {
      return missingScope()
    }
    const kind = source.type?.trim().toLowerCase()
    const sub = source.subtype?.trim().toLowerCase()
    if (kind === 'timeout' || sub === 'timeout') return timedOut()
    if (
      kind === 'authentication' || kind === 'authorization'
      || sub === 'missing_scope' || sub === 'permission_denied' || sub === 'forbidden' || sub === 'unauthorized'
    ) {
      return missingScope()
    }
    if (kind === 'not_found' || sub === 'not_found') return notFound()
  }

  const tokens: string[] = []
  if (hasOwn(raw, 'error') && typeof raw.error === 'string') tokens.push(raw.error)
  for (const source of sources) {
    if (!source) continue
    if (typeof source.code === 'string') tokens.push(source.code)
    if (source.type) tokens.push(source.type)
    if (source.subtype) tokens.push(source.subtype)
    if (source.message) tokens.push(source.message)
  }
  return classifyErrorText(tokens.join(' ')) ?? unavailable()
}

export function classifyScmFailure(result: Result): ObservationError {
  if (result.exitCode === 124) return timedOut()
  if (result.exitCode === 125 || result.exitCode === 127) return unavailable()
  for (const stream of [result.stdout, result.stderr]) {
    const parsed = tryParseJson(stream)
    if (isRecord(parsed)) {
      const classified = classifyErrorEnvelope(parsed)
      if (classified) return classified
    }
  }
  return classifyErrorText(`${result.stderr}\n${result.stdout}`) ?? unavailable()
}

function parseTimestamp(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '' || value === 0 || value === '0') return undefined
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) throw unavailable()
    const ms = value < 1e11 ? Math.round(value * 1000) : value
    if (!Number.isSafeInteger(ms) || ms <= 0 || ms > maxEpochMs) throw unavailable()
    return ms
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || trimmed === '0') return undefined
    if (/^\d{10}$/u.test(trimmed)) return Number(trimmed) * 1000
    if (/^\d{13}$/u.test(trimmed)) {
      const ms = Number(trimmed)
      if (!Number.isSafeInteger(ms) || ms <= 0 || ms > maxEpochMs) throw unavailable()
      return ms
    }
    if (!isoInstant.safeParse(trimmed).success) throw unavailable()
    const ms = Date.parse(trimmed)
    if (!Number.isSafeInteger(ms) || ms <= 0 || ms > maxEpochMs) throw unavailable()
    return ms
  }
  throw unavailable()
}

function extractTriggerIds(row: Record<string, unknown>): { primary?: string, ids: Set<string> } {
  const ids = new Set<string>()
  let primary: string | undefined
  const recordId = (value: unknown) => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed) return
      ids.add(trimmed)
      primary ??= trimmed
    } else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      const text = String(value)
      ids.add(text)
      primary ??= text
    }
  }
  for (const key of triggerKeys) {
    if (!hasOwn(row, key)) continue
    const value = row[key]
    if (isRecord(value)) {
      for (const nested of triggerNestedKeys) {
        if (hasOwn(value, nested)) recordId(value[nested])
      }
    } else {
      recordId(value)
    }
  }
  return { primary, ids }
}

function normalizeBranch(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const stripped = raw.startsWith('refs/heads/') ? raw.slice('refs/heads/'.length).trim() : raw
  return stripped.length > 0 ? stripped : undefined
}

function assertRowRepo(row: Record<string, unknown>, expectedRepo: string): void {
  for (const key of repoKeys) {
    if (!hasOwn(row, key)) continue
    const value = row[key]
    if (value === undefined || value === null || value === '') continue
    if (typeof value === 'string') {
      if (value.trim() !== expectedRepo) throw unavailable()
    } else if (isRecord(value)) {
      const nested = readTrimmedString(value, ['path', 'Path', 'name', 'Name', 'repo_path', 'repoPath'])
      if (nested !== undefined && nested !== expectedRepo) throw unavailable()
    } else {
      throw unavailable()
    }
  }
}

function extractVersionRows(raw: unknown): readonly unknown[] {
  if (Array.isArray(raw)) return raw
  if (!isRecord(raw)) throw unavailable()
  const envelopeError = classifyErrorEnvelope(raw)
  if (envelopeError) throw envelopeError
  if (hasOwn(raw, 'ok') && raw.ok !== true) throw unavailable()
  if (hasOwn(raw, 'status') && raw.status !== 'success' && raw.status !== 'ok') throw unavailable()
  const body = hasOwn(raw, 'data') ? raw.data : raw
  if (Array.isArray(body)) return body
  if (!isRecord(body)) throw unavailable()
  for (const key of listKeys) {
    if (!hasOwn(body, key)) continue
    const value = body[key]
    if (value === null) return []
    if (Array.isArray(value)) return value
    throw unavailable()
  }
  throw unavailable()
}

function parseVersionRow(repo: string, raw: unknown, selfIds: ReadonlySet<string>): ParsedScmVersion {
  if (!isRecord(raw)) throw unavailable()
  assertRowRepo(raw, repo)
  const version = readTrimmedString(raw, versionKeys)
  if (!version || !scmVersionPattern.test(version)) throw unavailable()
  const rawStatusText = readTrimmedString(raw, statusKeys)
  if (!rawStatusText) throw unavailable()
  const rawStatus = rawStatusText.toLowerCase()
  const mapped = statusTable.get(rawStatus)
  if (!mapped) throw unavailable()

  const createdAt = parseTimestamp(readOwn(raw, createdKeys))
  if (createdAt === undefined) throw unavailable()
  const finishedAt = parseTimestamp(readOwn(raw, finishedKeys))
  if (finishedAt !== undefined && finishedAt < createdAt) throw unavailable()
  const explicitUpdatedAt = parseTimestamp(readOwn(raw, updatedKeys))
  if (explicitUpdatedAt !== undefined && explicitUpdatedAt < createdAt) throw unavailable()
  const updatedAt = Math.max(createdAt, explicitUpdatedAt ?? createdAt, finishedAt ?? createdAt)

  const branch = normalizeBranch(readTrimmedString(raw, branchKeys))
  const commit = readTrimmedString(raw, commitKeys)
  const trigger = extractTriggerIds(raw)
  let isMine = false
  for (const id of trigger.ids) {
    if (selfIds.has(id)) {
      isMine = true
      break
    }
  }

  return {
    repo,
    version,
    entityKey: scmVersionKey(repo, version),
    status: mapped.status,
    rawStatus: rawStatus === 'cancelled' ? 'canceled' : rawStatus,
    lifecycle: mapped.lifecycle,
    branch,
    commit,
    triggerBy: trigger.primary,
    isMine,
    createdAt,
    updatedAt,
    finishedAt,
  }
}

function compareVersionOrder(a: ParsedScmVersion, b: ParsedScmVersion): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt
  return a.version < b.version ? -1 : a.version > b.version ? 1 : 0
}

function latestSuccessByBranch(entries: readonly ParsedScmVersion[]): Map<string, ParsedScmVersion> {
  const latest = new Map<string, ParsedScmVersion>()
  for (const entry of entries) {
    if (entry.status !== 'succeeded' || !entry.branch) continue
    const current = latest.get(entry.branch)
    if (!current || compareVersionOrder(entry, current) > 0) {
      latest.set(entry.branch, entry)
    }
  }
  return latest
}

function buildRepoObservations(
  repo: string,
  rows: readonly unknown[],
  observedAt: string,
  selfIds: ReadonlySet<string>,
  project: string | undefined,
): Observation[] {
  const deduped = new Map<string, { entry: ParsedScmVersion, fingerprint: string }>()
  for (const row of rows) {
    const entry = parseVersionRow(repo, row, selfIds)
    const fingerprint = JSON.stringify([
      entry.status, entry.rawStatus, entry.branch ?? null, entry.commit ?? null,
      entry.triggerBy ?? null, entry.isMine, entry.createdAt, entry.updatedAt, entry.finishedAt ?? null,
    ])
    const existing = deduped.get(entry.version)
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw unavailable()
      continue
    }
    deduped.set(entry.version, { entry, fingerprint })
  }

  const entries = [...deduped.values()].map(item => item.entry)
  const successes = latestSuccessByBranch(entries)

  return entries.map((entry): Observation => {
    let superseded: SupersedingEvidence | undefined
    if (entry.status === 'failed' && entry.branch) {
      const winner = successes.get(entry.branch)
      if (winner && winner.version !== entry.version && winner.createdAt > entry.createdAt) {
        superseded = {
          version: winner.version,
          entityKey: winner.entityKey,
          at: winner.finishedAt ?? winner.updatedAt,
        }
      }
    }
    const waitingOn = !entry.isMine
      ? 'nobody'
      : entry.status === 'failed' && !superseded
        ? 'me'
        : entry.status === 'running'
          ? 'other'
          : 'nobody'

    const fields: Observation['fields'] = {
      repo: entry.repo,
      version: entry.version,
      identifier: `${entry.repo}@${entry.version}`,
      status: entry.status,
      rawStatus: entry.rawStatus,
      lifecycle: entry.lifecycle,
      isMine: entry.isMine,
      waitingOn,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      superseded: superseded !== undefined,
    }
    if (project !== undefined) fields.project = project
    if (entry.branch !== undefined) fields.branch = entry.branch
    if (entry.commit !== undefined) fields.commit = entry.commit
    if (entry.triggerBy !== undefined) fields.triggerBy = entry.triggerBy
    if (entry.finishedAt !== undefined) fields.finishedAt = entry.finishedAt
    if (superseded !== undefined) {
      fields.supersededByVersion = superseded.version
      fields.supersededByKey = superseded.entityKey
      fields.supersededAt = superseded.at
    }

    return {
      status: 'ok',
      entityKey: entry.entityKey,
      entityType: scmEntityType,
      observedAt,
      source: { capability: scmCapabilityName, command: 'versions', args: [repo] },
      freshness: entry.lifecycle === 'active' ? { ...runningFreshness } : { ...terminalFreshness },
      fields,
    }
  })
}

export class ScmAdapter implements Capability {
  readonly descriptor: Capability['descriptor']
  private readonly staticRepos: ReadonlySet<string>
  private readonly watchedRepos = new Map<string, number>()
  private readonly repoIntervals = new Map<string, number>()
  private readonly selfIds: ReadonlySet<string>
  private readonly project: string | undefined
  private readonly baseIntervalSec: number
  private readonly maxIntervalSec: number
  private readonly watchedTtlMs: number
  private readonly clock: Clock
  private readonly run: Runner

  constructor(config: ScmConfig, clock: Clock = new SystemClock(), run?: Runner) {
    const staticList = new Set<string>()
    for (const repo of config.repositories) staticList.add(parseScmRepo(repo))
    this.staticRepos = staticList

    const ids = new Set<string>()
    for (const id of config.selfIds) {
      if (typeof id !== 'string' || !id.trim()) throw new TypeError('Invalid self identifier')
      ids.add(id.trim())
    }
    this.selfIds = ids

    if (config.project !== undefined) {
      const trimmed = config.project.trim()
      if (!trimmed) throw new TypeError('Invalid project')
      this.project = trimmed
    } else {
      this.project = undefined
    }

    this.baseIntervalSec = positiveSafeInt(config.discoveryIntervalSec ?? scmDiscoveryIntervalSec, 'discoveryIntervalSec')
    this.maxIntervalSec = positiveSafeInt(config.maxRepoIntervalSec ?? this.baseIntervalSec * 4, 'maxRepoIntervalSec')
    if (this.maxIntervalSec < this.baseIntervalSec) throw new RangeError('Invalid maxRepoIntervalSec')
    this.watchedTtlMs = positiveFinite(config.watchedRepoTtlMs ?? watchedRepoTtlMs, 'watchedRepoTtlMs')

    const limits = config.limits ?? scmDefaultLimits
    const checkedLimits = {
      timeoutMs: positiveSafeInt(limits.timeoutMs, 'timeoutMs'),
      maxBytes: positiveSafeInt(limits.maxBytes, 'maxBytes'),
    }
    this.clock = clock
    this.run = run ?? ((command, args) => readCommand(command, args, checkedLimits))

    const baseIntervalSec = this.baseIntervalSec
    const getRoutes = (): EntityLookupRoute[] => this.buildLookupRoutes()
    this.descriptor = {
      name: scmCapabilityName,
      entityTypes: [scmEntityType],
      queries: [{ name: 'versions', intervalSec: baseIntervalSec, freshness: freshnessWindow(baseIntervalSec) }],
      ...(config.aclScope !== undefined ? { aclScope: config.aclScope } : {}),
      ...(config.schedulable !== undefined ? { schedulable: config.schedulable } : {}),
      get lookupRoutes(): EntityLookupRoute[] {
        return getRoutes()
      },
    }
  }

  private pruneWatched(nowMs = this.clock.now().getTime()): void {
    for (const [repo, observedAtMs] of this.watchedRepos) {
      if (nowMs - observedAtMs >= this.watchedTtlMs) {
        this.watchedRepos.delete(repo)
        if (!this.staticRepos.has(repo)) this.repoIntervals.delete(repo)
      }
    }
  }

  private buildLookupRoutes(): EntityLookupRoute[] {
    return this.activeRepositories().map(repo => ({
      ...scmRoute,
      nativeIdPrefix: `${repo}@`,
      entityType: scmEntityType,
      freshness: { ...terminalFreshness },
    }))
  }

  private isActiveRepo(repo: string): boolean {
    this.pruneWatched()
    return this.staticRepos.has(repo) || this.watchedRepos.has(repo)
  }

  private recordTimeout(repo: string): void {
    const current = this.repoIntervals.get(repo) ?? this.baseIntervalSec
    this.repoIntervals.set(repo, Math.min(this.maxIntervalSec, current * 2))
  }

  watchRepository(repo: string, observedAtMs?: number): void {
    const cleanRepo = parseScmRepo(repo)
    const nowMs = this.clock.now().getTime()
    const at = observedAtMs ?? nowMs
    if (!Number.isFinite(at)) throw new RangeError('Invalid observation timestamp')
    this.pruneWatched(nowMs)
    if (this.staticRepos.has(cleanRepo)) return
    const previous = this.watchedRepos.get(cleanRepo)
    const latest = previous === undefined ? at : Math.max(previous, at)
    if (nowMs - latest < this.watchedTtlMs) {
      this.watchedRepos.set(cleanRepo, latest)
    }
  }

  activeRepositories(): string[] {
    this.pruneWatched()
    return [...this.staticRepos, ...this.watchedRepos.keys()]
  }

  repoIntervalSec(repo: string): number {
    const cleanRepo = parseScmRepo(repo)
    this.pruneWatched()
    return this.repoIntervals.get(cleanRepo) ?? this.baseIntervalSec
  }

  private async fetchRepoObservations(repo: string): Promise<Observation[]> {
    const { command, args } = commandFor('versions', { repo })
    let result: Result
    try {
      result = await this.run(command, args)
    } catch {
      throw unavailable()
    }
    if (result.exitCode !== 0) {
      const error = classifyScmFailure(result)
      if (error.kind === 'timeout') this.recordTimeout(repo)
      throw error
    }
    const parsed = tryParseJson(result.stdout)
    if (parsed === undefined) throw unavailable()
    let rows: readonly unknown[]
    try {
      rows = extractVersionRows(parsed)
    } catch (error) {
      if (isRecord(error) && error.kind === 'timeout') this.recordTimeout(repo)
      throw error
    }
    const observations = buildRepoObservations(repo, rows, this.clock.now().toISOString(), this.selfIds, this.project)
    this.repoIntervals.delete(repo)
    return observations
  }

  async discover(queryName: string): Promise<Observation[]> {
    if (queryName !== 'versions') throw unavailable()
    const observations: Observation[] = []
    for (const repo of this.activeRepositories()) {
      observations.push(...await this.fetchRepoObservations(repo))
    }
    return observations
  }

  async get(entityKey: string): Promise<Observation> {
    const target = parseScmVersionKey(entityKey)
    if (target === null || !this.isActiveRepo(target.repo)) throw notFound()
    const observations = await this.fetchRepoObservations(target.repo)
    const match = observations.find(item => item.entityKey === entityKey)
    if (!match) throw notFound()
    return match
  }

  responsibility(item: Observation): ResponsibilityFact | null {
    if (item.status !== 'ok' || item.entityType !== scmEntityType) return null
    const target = parseScmVersionKey(item.entityKey)
    if (target === null) return null

    const { identifier, status, isMine, updatedAt, branch, supersededByVersion, supersededByKey, supersededAt } = item.fields
    if (
      typeof identifier !== 'string'
      || typeof isMine !== 'boolean'
      || typeof updatedAt !== 'number'
      || !Number.isFinite(updatedAt)
      || (status !== 'running' && status !== 'succeeded' && status !== 'failed' && status !== 'canceled')
    ) {
      return null
    }

    if (!isMine) {
      return {
        phase: 'released',
        revision: updatedAt,
        policy: responsibilityPolicy,
        category: 'build',
        conclusion: `${identifier} · 非本人触发构建`,
        conclusionEn: `${identifier} · Build triggered by another user`,
      }
    }

    if (status === 'failed') {
      const parsedSuperseding = typeof supersededByKey === 'string' ? parseScmVersionKey(supersededByKey) : null
      if (parsedSuperseding && parsedSuperseding.repo === target.repo) {
        const winnerVersion = typeof supersededByVersion === 'string' && supersededByVersion.trim()
          ? supersededByVersion
          : parsedSuperseding.version
        const revision = typeof supersededAt === 'number' && Number.isFinite(supersededAt)
          ? Math.max(updatedAt, supersededAt)
          : updatedAt
        return {
          phase: 'done',
          revision,
          policy: responsibilityPolicy,
          category: 'build',
          resolutionScope: 'final-instance',
          conclusion: `${identifier} · 构建失败已被 ${winnerVersion} 成功构建替代`,
          conclusionEn: `${identifier} · Failed build superseded by ${winnerVersion}`,
        }
      }
      const suffix = typeof branch === 'string' && branch.length > 0 ? ` (${branch})` : ''
      return {
        phase: 'pending_me',
        revision: updatedAt,
        policy: responsibilityPolicy,
        category: 'build',
        conclusion: `${identifier}${suffix} · 构建失败待处理`,
        conclusionEn: `${identifier}${suffix} · Build failed, action required`,
      }
    }

    if (status === 'running') {
      return {
        phase: 'waiting_other',
        revision: updatedAt,
        policy: responsibilityPolicy,
        category: 'build',
        conclusion: `${identifier} · 构建进行中`,
        conclusionEn: `${identifier} · Build in progress`,
      }
    }

    if (status === 'succeeded') {
      return {
        phase: 'done',
        revision: updatedAt,
        policy: responsibilityPolicy,
        category: 'build',
        resolutionScope: 'final-instance',
        conclusion: `${identifier} · 构建成功`,
        conclusionEn: `${identifier} · Build succeeded`,
      }
    }

    return {
      phase: 'done',
      revision: updatedAt,
      policy: responsibilityPolicy,
      category: 'build',
      resolutionScope: 'final-instance',
      conclusion: `${identifier} · 构建已取消`,
      conclusionEn: `${identifier} · Build canceled`,
    }
  }

  projectObligation(entity: Observation, selfId: string, _prev?: Obligation | null): ProjectedObligation | null {
    const fact = this.responsibility(entity)
    if (!fact) return null
    const triggerBy = typeof entity.fields.triggerBy === 'string' ? entity.fields.triggerBy : undefined
    const effectivePhase =
      triggerBy !== undefined && triggerBy === selfId && entity.fields.status === 'failed' && fact.phase === 'released'
        ? 'pending_me'
        : fact.phase
    return {
      ...fact,
      phase: effectivePhase,
      ...(effectivePhase === 'pending_me'
        ? { direction: 'i_owe' as const }
        : effectivePhase === 'waiting_other'
          ? { direction: 'waiting_on' as const }
          : {}),
      entityKey: entity.entityKey,
    }
  }
}
