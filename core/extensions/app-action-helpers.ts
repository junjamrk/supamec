import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import type { AppActionManifest } from '../contracts/plan-to-nine.ts'
import { formatRef, type Ref } from '../domain.ts'
import { stricterLevel, type AutonomyLevel } from '../policy/autonomy.ts'
import type { InstalledDirectoryAppRecord } from './app-storage.ts'
import { validateAppDirectory } from './directory-app-manifest.ts'

export function parseFiniteNonNeg(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) && val >= 0 ? val : null
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  return null
}

export function parseFinitePositive(val: unknown): number | null {
  const n = parseFiniteNonNeg(val)
  return n !== null && n > 0 ? n : null
}

/**
 * Authoritatively derives monetary amount by computing all order candidates
 * (`explicit`, `args.amount`, `args.notional`, `args.totalAmount`, `qty * price`)
 * and taking their maximum so a caller can NEVER under-report via `structuredAmount`.
 */
export function deriveStructuredAmount(
  action: AppActionManifest,
  args: Readonly<Record<string, unknown>>,
  explicit?: { readonly currency: string; readonly amount: number },
): { currency: string; amount: number; explicitUnderReported: boolean } | null {
  const currency = (typeof explicit?.currency === 'string' && explicit.currency.trim())
    ? explicit.currency.trim().toUpperCase()
    : (typeof args.currency === 'string' && args.currency.trim()
        ? args.currency.trim().toUpperCase()
        : (action.monetary.currency ?? 'USD'))

  const candidates: number[] = []
  const explicitAmt = explicit ? parseFiniteNonNeg(explicit.amount) : null
  if (explicitAmt !== null) candidates.push(explicitAmt)

  const derivedCandidates: number[] = []
  const argAmt = parseFiniteNonNeg(args.amount)
  if (argAmt !== null) derivedCandidates.push(argAmt)
  const notionalAmt = parseFiniteNonNeg(args.notional)
  if (notionalAmt !== null) derivedCandidates.push(notionalAmt)
  const totalAmt = parseFiniteNonNeg(args.totalAmount)
  if (totalAmt !== null) derivedCandidates.push(totalAmt)

  const qty = parseFinitePositive(args.quantity ?? args.qty)
  const price = parseFinitePositive(args.limitPrice ?? args.price ?? args.unitPrice)
  if (qty !== null && price !== null) {
    derivedCandidates.push(Math.round(qty * price * 100) / 100)
  }

  candidates.push(...derivedCandidates)
  if (candidates.length === 0) return null

  const authoritative = Math.round(Math.max(...candidates) * 100) / 100
  const maxDerived = derivedCandidates.length > 0 ? Math.max(...derivedCandidates) : null
  const explicitUnderReported = explicitAmt !== null && maxDerived !== null && maxDerived > explicitAmt + 0.005
  return { currency, amount: authoritative, explicitUnderReported }
}

export function isLiveMonetaryAction(action: AppActionManifest): boolean {
  return (
    action.monetary.risk === 'money'
    || action.monetary.involvesMoney
    || action.monetary.tradingMode === 'live_ask_every_time'
  )
}

export function extractReportedNotional(data: unknown): number | null {
  if (!data || typeof data !== 'object') return null
  const rec = data as Record<string, unknown>
  const direct = parseFiniteNonNeg(rec.notional)
  if (direct !== null) return direct
  const fill = rec.fill && typeof rec.fill === 'object' ? (rec.fill as Record<string, unknown>) : null
  if (fill) {
    const fillNotional = parseFiniteNonNeg(fill.notional)
    if (fillNotional !== null) return fillNotional
    const qty = parseFinitePositive(fill.quantity)
    const price = parseFinitePositive(fill.price)
    if (qty !== null && price !== null) return Math.round(qty * price * 100) / 100
  }
  return null
}

export function appChannelId(install: InstalledDirectoryAppRecord): string {
  const hash = createHash('sha256').update(`${install.installationId}:${install.appId}`).digest('hex').slice(0, 24)
  return `app.${install.appId}.${hash}`
}

export function appActionTarget(install: InstalledDirectoryAppRecord, actionId: string): Ref {
  return formatRef({
    platform: 'app',
    tenant: install.installationId,
    kind: 'entity',
    nativeId: `${install.appId}:${actionId}`,
  })
}

/** The words and numbers an app asks to send, one value per line. */
export function outwardText(args: Readonly<Record<string, unknown>>): string {
  return Object.values(args).map(value => typeof value === 'string' ? value : JSON.stringify(value)).join('\n')
}

/** Tells this process from an earlier one that had the same number. */
const THIS_PROCESS = randomUUID()

interface ActionExecutionLease {
  readonly pid: number
  readonly process: unknown
  readonly gateId: string
  readonly startedAt: number
}

export function makeExecutionLease(gateId: string, nowMs: number): { readonly _execLease: ActionExecutionLease } {
  return { _execLease: { pid: process.pid, process: THIS_PROCESS, gateId, startedAt: nowMs } }
}

function readExecutionLease(result: unknown): ActionExecutionLease | null {
  if (!result || typeof result !== 'object') return null
  const lease = (result as { _execLease?: unknown })._execLease
  if (!lease || typeof lease !== 'object') return null
  const rec = lease as Record<string, unknown>
  if (typeof rec.pid !== 'number' || !Number.isInteger(rec.pid) || rec.pid <= 0 || typeof rec.gateId !== 'string') {
    return null
  }
  return { pid: rec.pid, process: rec.process, gateId: rec.gateId, startedAt: Number(rec.startedAt ?? 0) }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** Whether the process that had this number at `atMs` still runs. After a restart of the Mac another program may have it. */
function isStillProcess(pid: number, atMs: number): boolean {
  if (!isPidAlive(pid)) return false
  try {
    const started = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' } })
    return !(Date.parse(`${started.trim()} UTC`) > atMs)
  } catch {
    // It ended in between, or there is no `ps` to ask.
    return isPidAlive(pid)
  }
}

/** Whether the Core that started this execution still runs, so that its row must be left to it. */
export function isBeingRun(result: unknown): boolean {
  const lease = readExecutionLease(result)
  if (!lease) return false
  return lease.pid === process.pid ? lease.process === THIS_PROCESS : isStillProcess(lease.pid, lease.startedAt)
}

/**
 * Verifies that a deferred action's bound `(installationId, snapshotSha256)` is present,
 * matches the installed SQLite record, AND matches the live disk snapshot hash (B2 / #3).
 */
/**
 * Reconciles OutboundGate's resolved draft autonomy and red lines into AppActionGate's
 * confirmation decision so owner-authored external writes can never bypass OutboundGate caps (#137).
 */
export function resolveDraftConfirmation(
  draft: { readonly autonomy?: AutonomyLevel; readonly redLines?: readonly { readonly code: string }[] },
  currentLevel: AutonomyLevel,
  redLines: string[],
  opts: { readonly isExternalOrMoney: boolean; readonly simulatedPaperExecution: boolean },
): { readonly effectiveLevel: AutonomyLevel; readonly requiresHumanConfirmation: boolean } {
  let effectiveLevel = currentLevel
  if (draft.autonomy === 'observe') {
    effectiveLevel = 'observe'
  } else if (opts.isExternalOrMoney && draft.autonomy) {
    effectiveLevel = stricterLevel(currentLevel, draft.autonomy)
  }
  const blockingRedLines: string[] = []
  for (const hit of draft.redLines ?? []) {
    // OutboundGate synthetically marks every `op.kind === 'action'` as `business_write` (and currency
    // payloads in paper trades as `commitment`). External/money actions honor EVERY red line; app-internal
    // local_state / paper_simulation still enforce sensitive_disclosure / large_audience / git_push_or_mr!
    const syntheticForInternal =
      !opts.isExternalOrMoney
      && (hit.code === 'business_write' || (opts.simulatedPaperExecution && hit.code === 'commitment'))
    if (syntheticForInternal) continue
    blockingRedLines.push(hit.code)
    if (!redLines.includes(hit.code)) redLines.push(hit.code)
  }
  const requiresHumanConfirmation =
    effectiveLevel === 'ask'
    || effectiveLevel === 'draft'
    || blockingRedLines.length > 0
  return { effectiveLevel, requiresHumanConfirmation }
}

export function hasActionSnapshotDrifted(
  entry: { readonly installationId: string | null; readonly snapshotSha256: string | null },
  install: InstalledDirectoryAppRecord,
): boolean {
  if (!entry.installationId || !entry.snapshotSha256) return true
  if (entry.installationId !== install.installationId) return true
  if (entry.snapshotSha256 !== install.snapshotSha256) return true
  try {
    const liveDisk = validateAppDirectory(install.directoryPath)
    return liveDisk.manifest.id !== install.appId || liveDisk.snapshotSha256 !== entry.snapshotSha256
  } catch {
    return true
  }
}
