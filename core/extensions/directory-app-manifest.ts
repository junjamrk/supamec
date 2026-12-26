import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { z } from 'zod'
import { autonomyLevelSchema } from '../policy/autonomy.ts'
import { immutableSet } from '../sdk/collections.ts'
import type { AutonomyLevel } from '../policy/autonomy.ts'
import type { SourceDeclaration } from '../connectors/declarative-source-schema.ts'

export interface AppTabManifest { readonly id: string; readonly title: string; readonly entryPath: string; readonly icon?: string; readonly default?: boolean }

export interface AppPermissionManifest {
  readonly egressDomains: readonly string[]; readonly sourceIdsReadOnly: readonly string[]
  readonly agent: { readonly enabled: boolean; readonly maxTokensPerHour?: number; readonly maxCostUsdPerDay?: number }
  readonly notifications: boolean
  /** Approved domains where the app reaches an account that moves money. The owner can add to what the app declares. */
  readonly moneyDomains?: readonly string[]
}

export interface AppMonetaryGuard {
  readonly risk: 'normal' | 'money' | 'paper_trade'; readonly involvesMoney: boolean
  readonly tradingMode: 'none' | 'paper_simulation' | 'live_ask_every_time'
  readonly currency?: string; readonly maxAmountPerAction?: number; readonly maxDailyAmount?: number
}

export interface AppActionManifest {
  readonly id: string; readonly title: string; readonly description: string
  readonly kind: 'read' | 'local_state' | 'outbound_send' | 'external_write' | 'financial_order'
  readonly defaultAutonomy: AutonomyLevel; readonly monetary: AppMonetaryGuard
  readonly inputJsonSchema: Readonly<Record<string, unknown>>; readonly exposeToChief: boolean
  /** Domains this action may write to. Absent: every domain approved for the app. */
  readonly egressDomains?: readonly string[]
}

export interface AppSourceManifest { readonly id: string; readonly declaration: SourceDeclaration; readonly exportName?: string }

export interface DirectoryAppManifest {
  readonly protocol: 'supamec.app.v2'; readonly id: string; readonly name: string; readonly version: string
  readonly author: string; readonly description: string; readonly provenance: 'owner_authored' | 'signed_package' | 'builtin_sample'
  readonly zeroNpmInstall: true; readonly tabs: readonly AppTabManifest[]; readonly workerEntryPath?: string
  readonly sources: readonly AppSourceManifest[]; readonly actions: readonly AppActionManifest[]; readonly permissions: AppPermissionManifest
  /** Events the chief is woken for, by the name the app reports them under. */
  readonly alerts?: readonly { readonly eventName: string; readonly title: string; readonly description: string }[]
  readonly packageSignature?: { readonly snapshotSha256: string; readonly signatureBase64?: string; readonly publicKeyId?: string }
}

export const DIRECTORY_APP_PROTOCOL = 'supamec.app.v2' as const
export const DIRECTORY_APP_MANIFEST_FILE = 'app.json'
export const MAX_DIRECTORY_APP_BYTES = 1024 * 1024 // 1 MiB zero-npm-install budget
export const MAX_DIRECTORY_APP_FILES = 128

const FORBIDDEN_NPM_NAMES = immutableSet([
  'node_modules',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
])

const IGNORED_OS_JUNK = immutableSet(['.DS_Store', 'Thumbs.db'])

const appIdSchema = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u, 'App id must start with a lowercase letter and contain only lowercase letters, digits, or single hyphens')
const identifierSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/u)
const semverSchema = z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u, 'Version must be semver x.y.z')
const labelSchema = z.string().trim().min(1).max(120).regex(/^[^\p{Cc}\p{Cf}]+$/u)
const descriptionSchema = z.string().trim().min(1).max(1024)
const domainPatternSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(253)
  .regex(/^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u, 'Invalid domain pattern')

const relativeEntrySchema = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .refine(
    (val) => {
      if (val.startsWith('/') || val.startsWith('\\') || val.includes('\\') || val.includes('\0')) return false
      const normalized = posix.normalize(val)
      if (normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) return false
      return normalized.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..' && !seg.startsWith('.'))
    },
    'Entry path must be a clean relative path without traversal or hidden segments',
  )

export const DEFAULT_DENY_PERMISSIONS: AppPermissionManifest = Object.freeze({
  egressDomains: Object.freeze([]),
  sourceIdsReadOnly: Object.freeze([]),
  agent: Object.freeze({ enabled: false }),
  notifications: false,
})

const agentPermissionSchema = z.object({
  enabled: z.boolean().default(false),
  maxTokensPerHour: z.number().int().min(100).max(2_000_000).optional(),
  maxCostUsdPerDay: z.number().finite().positive().max(100).optional(),
}).strict()

/** Older manifests list two permissions the host never implemented. Empty lists are ignored; asking for one is an error. */
const RETIRED_PERMISSIONS = ['accountBindings', 'scopedFilesystemPaths'] as const

function dropRetiredPermissions(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const rest: Record<string, unknown> = { ...raw }
  for (const key of RETIRED_PERMISSIONS) if (Array.isArray(rest[key]) && rest[key].length === 0) delete rest[key]
  return rest
}

export const appPermissionManifestSchema = z.preprocess(dropRetiredPermissions, z.object({
  egressDomains: z.array(domainPatternSchema).max(32).default([]),
  sourceIdsReadOnly: z.array(identifierSchema).max(32).default([]),
  agent: agentPermissionSchema.default({ enabled: false }),
  notifications: z.boolean().default(false),
  moneyDomains: z.array(domainPatternSchema).max(32).optional(),
}).strict().default({
  egressDomains: [],
  sourceIdsReadOnly: [],
  agent: { enabled: false },
  notifications: false,
}))

export const appTabManifestSchema = z.object({
  id: identifierSchema,
  title: labelSchema,
  entryPath: relativeEntrySchema.refine((p) => p.startsWith('ui/') && (p.endsWith('.html') || p.endsWith('.htm')), {
    message: 'Tab entryPath must point to an HTML file inside ui/',
  }),
  icon: z.string().trim().min(1).max(64).optional(),
  default: z.boolean().optional(),
}).strict()

export const appMonetaryGuardSchema = z.object({
  risk: z.enum(['normal', 'money', 'paper_trade']).optional(),
  involvesMoney: z.boolean().default(false),
  tradingMode: z.enum(['none', 'paper_simulation', 'live_ask_every_time']).default('none'),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3,6}$/u).optional(),
  maxAmountPerAction: z.number().finite().positive().max(10_000_000).optional(),
  maxDailyAmount: z.number().finite().positive().max(100_000_000).optional(),
}).strict()

const rawActionSchema = z.object({
  id: identifierSchema,
  title: labelSchema,
  description: descriptionSchema,
  kind: z.enum(['read', 'local_state', 'outbound_send', 'external_write', 'financial_order']),
  /** Optional shorthand: 'normal' | 'money' | 'paper_trade' normalized into `monetary`. */
  risk: z.enum(['normal', 'money', 'paper_trade']).optional(),
  defaultAutonomy: autonomyLevelSchema.default('ask'),
  monetary: appMonetaryGuardSchema.optional(),
  spendLimits: z.object({
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3,6}$/u).optional(),
    maxAmountPerAction: z.number().finite().positive().max(10_000_000).optional(),
    maxDailyAmount: z.number().finite().positive().max(100_000_000).optional(),
  }).strict().optional(),
  inputJsonSchema: z.record(z.unknown()).default({ type: 'object', properties: {} }),
  exposeToChief: z.boolean().default(true),
  egressDomains: z.array(domainPatternSchema).max(32).optional(),
}).strict()

export const appActionManifestSchema: z.ZodType<AppActionManifest, z.ZodTypeDef, unknown> = rawActionSchema.superRefine((raw, ctx) => {
  if (raw.monetary && raw.spendLimits) {
    if (raw.monetary.currency && raw.spendLimits.currency && raw.monetary.currency !== raw.spendLimits.currency) {
      ctx.addIssue({ code: 'custom', path: ['spendLimits', 'currency'], message: `Action '${raw.id}' declares conflicting monetary.currency and spendLimits.currency` })
    }
    if (raw.monetary.maxAmountPerAction !== undefined && raw.spendLimits.maxAmountPerAction !== undefined && raw.monetary.maxAmountPerAction !== raw.spendLimits.maxAmountPerAction) {
      ctx.addIssue({ code: 'custom', path: ['spendLimits', 'maxAmountPerAction'], message: `Action '${raw.id}' declares conflicting monetary.maxAmountPerAction and spendLimits.maxAmountPerAction` })
    }
    if (raw.monetary.maxDailyAmount !== undefined && raw.spendLimits.maxDailyAmount !== undefined && raw.monetary.maxDailyAmount !== raw.spendLimits.maxDailyAmount) {
      ctx.addIssue({ code: 'custom', path: ['spendLimits', 'maxDailyAmount'], message: `Action '${raw.id}' declares conflicting monetary.maxDailyAmount and spendLimits.maxDailyAmount` })
    }
  }
}).transform((raw): AppActionManifest => {
  let monetary: AppMonetaryGuard
  if (raw.monetary) {
    const isMoney =
      raw.monetary.risk === 'money'
      || raw.risk === 'money'
      || raw.monetary.involvesMoney
      || raw.monetary.tradingMode === 'live_ask_every_time'
    const isPaper =
      !isMoney
      && (raw.monetary.risk === 'paper_trade'
        || raw.risk === 'paper_trade'
        || raw.monetary.tradingMode === 'paper_simulation'
        || raw.kind === 'financial_order')
    const inferredRisk: AppMonetaryGuard['risk'] = isMoney ? 'money' : isPaper ? 'paper_trade' : 'normal'
    const normalizedTradingMode: AppMonetaryGuard['tradingMode'] = isMoney
      ? (raw.kind === 'financial_order' ? 'live_ask_every_time' : raw.monetary.tradingMode)
      : isPaper
        ? 'paper_simulation'
        : raw.monetary.tradingMode
    const currency = raw.monetary.currency ?? raw.spendLimits?.currency
    const maxAmountPerAction = raw.monetary.maxAmountPerAction ?? raw.spendLimits?.maxAmountPerAction
    const maxDailyAmount = raw.monetary.maxDailyAmount ?? raw.spendLimits?.maxDailyAmount
    monetary = {
      ...raw.monetary,
      risk: inferredRisk,
      involvesMoney: isMoney,
      tradingMode: normalizedTradingMode,
      ...(currency !== undefined ? { currency } : {}),
      ...(maxAmountPerAction !== undefined ? { maxAmountPerAction } : {}),
      ...(maxDailyAmount !== undefined ? { maxDailyAmount } : {}),
    }
  } else if (raw.risk === 'money') {
    monetary = {
      risk: 'money',
      involvesMoney: true,
      tradingMode: raw.kind === 'financial_order' ? 'live_ask_every_time' : 'none',
      ...(raw.spendLimits?.currency ? { currency: raw.spendLimits.currency } : { currency: 'USD' }),
      ...(raw.spendLimits?.maxAmountPerAction !== undefined ? { maxAmountPerAction: raw.spendLimits.maxAmountPerAction } : {}),
      ...(raw.spendLimits?.maxDailyAmount !== undefined ? { maxDailyAmount: raw.spendLimits.maxDailyAmount } : {}),
    }
  } else if (raw.risk === 'paper_trade') {
    monetary = {
      risk: 'paper_trade',
      involvesMoney: false,
      tradingMode: 'paper_simulation',
      ...(raw.spendLimits?.currency ? { currency: raw.spendLimits.currency } : { currency: 'USD' }),
      ...(raw.spendLimits?.maxAmountPerAction !== undefined ? { maxAmountPerAction: raw.spendLimits.maxAmountPerAction } : {}),
      ...(raw.spendLimits?.maxDailyAmount !== undefined ? { maxDailyAmount: raw.spendLimits.maxDailyAmount } : {}),
    }
  } else if (raw.kind === 'financial_order') {
    // Q110 / H8: trading defaults to simulated paper book unless explicitly marked live_ask_every_time.
    monetary = {
      risk: 'paper_trade',
      involvesMoney: false,
      tradingMode: 'paper_simulation',
      currency: raw.spendLimits?.currency ?? 'USD',
      ...(raw.spendLimits?.maxAmountPerAction !== undefined ? { maxAmountPerAction: raw.spendLimits.maxAmountPerAction } : {}),
      ...(raw.spendLimits?.maxDailyAmount !== undefined ? { maxDailyAmount: raw.spendLimits.maxDailyAmount } : {}),
    }
  } else {
    monetary = {
      risk: 'normal',
      involvesMoney: false,
      tradingMode: 'none',
      ...(raw.spendLimits?.currency ? { currency: raw.spendLimits.currency } : {}),
      ...(raw.spendLimits?.maxAmountPerAction !== undefined ? { maxAmountPerAction: raw.spendLimits.maxAmountPerAction } : {}),
      ...(raw.spendLimits?.maxDailyAmount !== undefined ? { maxDailyAmount: raw.spendLimits.maxDailyAmount } : {}),
    }
  }

  return {
    id: raw.id,
    title: raw.title,
    description: raw.description,
    kind: raw.kind,
    defaultAutonomy: raw.defaultAutonomy,
    monetary,
    inputJsonSchema: raw.inputJsonSchema,
    exposeToChief: raw.exposeToChief,
    ...(raw.egressDomains ? { egressDomains: raw.egressDomains } : {}),
  }
}).superRefine((action, ctx) => {
  const isLiveMoney =
    action.monetary.risk === 'money'
    || action.monetary.involvesMoney
    || action.monetary.tradingMode === 'live_ask_every_time'
  if (isLiveMoney && (action.defaultAutonomy === 'auto_undo' || action.defaultAutonomy === 'silent_auto')) {
    ctx.addIssue({
      code: 'custom',
      path: ['defaultAutonomy'],
      message: `Monetary action '${action.id}' cannot declare automatic autonomy ('${action.defaultAutonomy}'); must be observe, draft, or ask`,
    })
  }
  if (
    action.monetary.maxAmountPerAction !== undefined
    && action.monetary.maxDailyAmount !== undefined
    && action.monetary.maxAmountPerAction > action.monetary.maxDailyAmount
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['monetary', 'maxAmountPerAction'],
      message: `Action '${action.id}' maxAmountPerAction cannot exceed maxDailyAmount`,
    })
  }
})

const sourceDeclarationLooseSchema = z.object({
  id: identifierSchema,
  platform: identifierSchema,
  name: labelSchema,
  version: semverSchema,
  origin: z.enum(['builtin', 'mcp', 'generic', 'app']).default('app'),
  transport: z.enum(['builtin_connector', 'mcp_readonly_tool', 'http_poll', 'webhook', 'local_file', 'cron_synthetic']),
  configFields: z.array(z.record(z.unknown())).default([]),
  itemSchema: z.object({
    idField: z.string().min(1).default('id'),
    statusField: z.string().min(1).default('status'),
    refField: z.string().min(1).default('ref'),
    titleField: z.string().min(1).optional(),
    summaryField: z.string().min(1).optional(),
    occurredAtField: z.string().min(1).optional(),
    sessionKeyField: z.string().min(1).optional(),
    counterpartField: z.string().min(1).optional(),
    crossRefsField: z.string().min(1).optional(),
  }).passthrough(),
  risk: z.object({
    level: z.enum(['low', 'medium', 'high']),
    readOnly: z.boolean(),
    allowedDomains: z.array(domainPatternSchema).default([]),
    identityMode: z.enum(['owner', 'bot', 'api_key', 'oauth_user', 'anonymous']),
    note: z.string().trim().min(1).max(512),
  }).strict(),
  trusted: z.boolean().default(false),
  localOnly: z.boolean().default(false),
  pollIntervalMs: z.number().int().min(1_000).max(86_400_000).optional(),
}).passthrough()

export const appSourceManifestSchema = z.object({
  id: identifierSchema,
  declaration: sourceDeclarationLooseSchema,
  exportName: identifierSchema.optional(),
}).strict() as unknown as z.ZodType<AppSourceManifest, z.ZodTypeDef, unknown>

const packageSignatureSchema = z.object({
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  signatureBase64: z.string().min(1).max(512).optional(),
  publicKeyId: z.string().min(1).max(128).optional(),
}).strict()

export const directoryAppManifestSchema: z.ZodType<DirectoryAppManifest, z.ZodTypeDef, unknown> = z.object({
  protocol: z.literal(DIRECTORY_APP_PROTOCOL),
  id: appIdSchema,
  name: labelSchema,
  version: semverSchema,
  author: labelSchema,
  description: descriptionSchema,
  provenance: z.enum(['owner_authored', 'signed_package', 'builtin_sample']).default('owner_authored'),
  zeroNpmInstall: z.literal(true).default(true),
  tabs: z.array(appTabManifestSchema).min(1).max(12),
  workerEntryPath: relativeEntrySchema.refine((p) => p.startsWith('worker/') && (p.endsWith('.mjs') || p.endsWith('.js')), {
    message: 'workerEntryPath must point to a .mjs or .js module inside worker/',
  }).optional(),
  sources: z.array(appSourceManifestSchema).max(16).default([]),
  actions: z.array(appActionManifestSchema).max(32).default([]),
  permissions: appPermissionManifestSchema,
  alerts: z.array(z.object({ eventName: identifierSchema, title: labelSchema, description: descriptionSchema }).strict()).max(16).optional(),
  packageSignature: packageSignatureSchema.optional(),
}).strict().superRefine((m, ctx) => {
  const unique = (values: readonly string[]) => new Set(values).size === values.length
  if (!unique(m.tabs.map((t) => t.id))) {
    ctx.addIssue({ code: 'custom', path: ['tabs'], message: 'Duplicate tab id' })
  }
  if (!unique(m.actions.map((a) => a.id))) {
    ctx.addIssue({ code: 'custom', path: ['actions'], message: 'Duplicate action id' })
  }
  const chiefToolNames = m.actions.filter((a) => a.exposeToChief).map((a) => canonicalAppToolName(m.id, a.id))
  if (!unique(chiefToolNames)) {
    ctx.addIssue({ code: 'custom', path: ['actions'], message: 'Colliding Chief tool names across actions (e.g. send-item vs send_item)' })
  }
  if (!unique(m.sources.map((s) => s.id))) {
    ctx.addIssue({ code: 'custom', path: ['sources'], message: 'Duplicate source id' })
  }
  for (const [path, domains] of [
    ['actions', m.actions.flatMap((a) => a.egressDomains ?? [])],
    ['permissions', m.permissions.moneyDomains ?? []],
  ] as const) {
    for (const domain of domains) {
      if (!isDomainAllowed(domain, m.permissions.egressDomains)) {
        ctx.addIssue({ code: 'custom', path: [path], message: `Domain '${domain}' is not declared in permissions.egressDomains` })
      }
    }
  }
  // Every source allowed domain must also be declared in top-level permissions.egressDomains.
  for (const src of m.sources) {
    for (const domain of src.declaration.risk.allowedDomains) {
      if (!isDomainAllowed(domain, m.permissions.egressDomains)) {
        ctx.addIssue({
          code: 'custom',
          path: ['sources'],
          message: `Source '${src.id}' allowed domain '${domain}' is not declared in permissions.egressDomains`,
        })
      }
    }
  }
})

/** Reads back a manifest that was valid when it was installed, so one old app cannot hide all the others. */
export function parseInstalledManifest(raw: unknown): DirectoryAppManifest {
  const { permissions, ...rest } = raw as { permissions?: Record<string, unknown> }
  const known = Object.entries(permissions ?? {}).filter(([key]) => !(RETIRED_PERMISSIONS as readonly string[]).includes(key))
  return directoryAppManifestSchema.parse({ ...rest, permissions: Object.fromEntries(known) })
}

export function parseDirectoryAppManifest(raw: unknown): DirectoryAppManifest {
  return directoryAppManifestSchema.parse(raw)
}

export function normalizePermissions(input?: Partial<AppPermissionManifest>): AppPermissionManifest {
  const dedupeSorted = (list?: readonly string[]) => [...new Set((list ?? []).map((v) => v.trim()).filter(Boolean))].sort()
  return {
    egressDomains: dedupeSorted(input?.egressDomains?.map((d) => d.toLowerCase())),
    sourceIdsReadOnly: dedupeSorted(input?.sourceIdsReadOnly),
    agent: input?.agent?.enabled
      ? {
          enabled: true,
          ...(input.agent.maxTokensPerHour !== undefined ? { maxTokensPerHour: input.agent.maxTokensPerHour } : {}),
          ...(input.agent.maxCostUsdPerDay !== undefined ? { maxCostUsdPerDay: input.agent.maxCostUsdPerDay } : {}),
        }
      : { enabled: false },
    notifications: Boolean(input?.notifications),
    ...(input?.moneyDomains?.length ? { moneyDomains: dedupeSorted(input.moneyDomains.map((d) => d.toLowerCase())) } : {}),
  }
}

export function isDomainAllowed(hostOrPattern: string, allowedPatterns: readonly string[]): boolean {
  const host = hostOrPattern.trim().toLowerCase().replace(/\.$/, '')
  if (!host) return false
  for (const rawPattern of allowedPatterns) {
    const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, '')
    if (!pattern) continue
    if (pattern === host) return true
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2)
      if (host === suffix || (host.endsWith('.' + suffix) && host.length > suffix.length + 1)) {
        return true
      }
    }
  }
  return false
}

export interface PermissionGrowthDiff {
  readonly grew: boolean
  readonly addedEgressDomains: readonly string[]
  readonly addedSourceIdsReadOnly: readonly string[]
  readonly agentEnabledChanged: boolean
  readonly agentQuotaIncreased: boolean
  readonly notificationsEnabledChanged: boolean
  /** Limits, autonomy and reach of actions that went beyond the approved version, in words for the owner. */
  readonly actionChanges: readonly string[]
}

export function diffPermissions(
  approved: AppPermissionManifest,
  next: AppPermissionManifest,
  actionChanges: readonly string[] = [],
): PermissionGrowthDiff {
  const a = normalizePermissions(approved)
  const b = normalizePermissions(next)

  const addedEgressDomains = b.egressDomains.filter((d) => !isDomainAllowed(d, a.egressDomains))
  const addedSourceIdsReadOnly = b.sourceIdsReadOnly.filter((s) => !a.sourceIdsReadOnly.includes(s))
  const agentEnabledChanged = !a.agent.enabled && b.agent.enabled
  const prevTok = a.agent.maxTokensPerHour ?? 50_000
  const nextTok = b.agent.maxTokensPerHour ?? 50_000
  const prevCost = a.agent.maxCostUsdPerDay ?? 1
  const nextCost = b.agent.maxCostUsdPerDay ?? 1
  const agentQuotaIncreased =
    b.agent.enabled && a.agent.enabled && (nextTok > prevTok || nextCost > prevCost)
  const notificationsEnabledChanged = !a.notifications && b.notifications

  const grew =
    addedEgressDomains.length > 0
    || addedSourceIdsReadOnly.length > 0
    || agentEnabledChanged
    || agentQuotaIncreased
    || notificationsEnabledChanged
    || actionChanges.length > 0

  return {
    grew,
    addedEgressDomains,
    addedSourceIdsReadOnly,
    agentEnabledChanged,
    agentQuotaIncreased,
    notificationsEnabledChanged,
    actionChanges,
  }
}

export function mergePermissions(
  base: AppPermissionManifest,
  patch: Partial<AppPermissionManifest>,
): AppPermissionManifest {
  const a = normalizePermissions(base)
  return normalizePermissions({
    egressDomains: [...a.egressDomains, ...(patch.egressDomains ?? [])],
    sourceIdsReadOnly: [...a.sourceIdsReadOnly, ...(patch.sourceIdsReadOnly ?? [])],
    agent: patch.agent
      ? {
          enabled: a.agent.enabled || Boolean(patch.agent.enabled),
          maxTokensPerHour: Math.max(a.agent.maxTokensPerHour ?? 0, patch.agent.maxTokensPerHour ?? 0) || undefined,
          maxCostUsdPerDay: Math.max(a.agent.maxCostUsdPerDay ?? 0, patch.agent.maxCostUsdPerDay ?? 0) || undefined,
        }
      : a.agent,
    notifications: a.notifications || Boolean(patch.notifications),
    moneyDomains: [...(a.moneyDomains ?? []), ...(patch.moneyDomains ?? [])],
  })
}

export interface DirectoryFileEntry {
  readonly relativePath: string
  readonly sha256: string
  readonly size: number
  readonly bytes: Buffer
}

export interface ValidatedAppDirectory {
  readonly directoryPath: string
  readonly manifest: DirectoryAppManifest
  readonly files: readonly DirectoryFileEntry[]
  readonly totalBytes: number
  readonly snapshotSha256: string
}

export function collectAppDirectoryFiles(
  directoryPath: string,
  opts: { maxBytes?: number; maxFiles?: number } = {},
): { files: DirectoryFileEntry[]; totalBytes: number; snapshotSha256: string } {
  const root = resolve(directoryPath)
  const st = lstatSync(root, { throwIfNoEntry: false })
  if (!st || !st.isDirectory()) {
    throw new Error(`App directory not found: ${directoryPath}`)
  }
  const maxBytes = opts.maxBytes ?? MAX_DIRECTORY_APP_BYTES
  const maxFiles = opts.maxFiles ?? MAX_DIRECTORY_APP_FILES
  const files: DirectoryFileEntry[] = []
  let totalBytes = 0

  function walk(relPrefix: string): void {
    const dirAbs = relPrefix ? join(root, relPrefix) : root
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      if (IGNORED_OS_JUNK.has(entry.name)) continue
      if (FORBIDDEN_NPM_NAMES.has(entry.name)) {
        throw new Error(`Zero-npm-install violation: forbidden entry '${relPrefix ? `${relPrefix}/${entry.name}` : entry.name}'`)
      }
      if (entry.name.startsWith('.')) {
        throw new Error(`Hidden files/directories are not allowed in app packages: '${entry.name}'`)
      }
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      const absPath = join(root, relPath)
      const info = lstatSync(absPath)
      if (info.isSymbolicLink()) {
        throw new Error(`Symlinks are forbidden inside app directories: '${relPath}'`)
      }
      if (info.isDirectory()) {
        walk(relPath)
      } else if (info.isFile()) {
        if (files.length >= maxFiles) {
          throw new Error(`App directory exceeds maximum file count (${maxFiles})`)
        }
        totalBytes += info.size
        if (totalBytes > maxBytes) {
          throw new Error(`App directory exceeds zero-npm size budget (${maxBytes} bytes)`)
        }
        const bytes = readFileSync(absPath)
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        files.push({ relativePath: relPath, sha256, size: bytes.length, bytes })
      } else {
        throw new Error(`Unsupported non-regular file in app directory: '${relPath}'`)
      }
    }
  }

  walk('')
  files.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))
  const snapshotSha256 = computeSnapshotSha256FromEntries(files)
  return { files, totalBytes, snapshotSha256 }
}

export function computeSnapshotSha256FromEntries(
  entries: ReadonlyArray<{ readonly relativePath: string; readonly sha256: string }>,
): string {
  const sorted = [...entries]
    .sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))
    .map((e) => [e.relativePath, e.sha256])
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex')
}

export function readDirectoryAppManifest(directoryPath: string): DirectoryAppManifest {
  const manifestPath = join(resolve(directoryPath), DIRECTORY_APP_MANIFEST_FILE)
  const st = lstatSync(manifestPath, { throwIfNoEntry: false })
  if (!st || !st.isFile() || st.size > 128 * 1024) {
    throw new Error(`Missing or invalid ${DIRECTORY_APP_MANIFEST_FILE} in ${directoryPath}`)
  }
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return parseDirectoryAppManifest(parsed)
}

export function validateAppDirectory(
  directoryPath: string,
  opts: { maxBytes?: number; maxFiles?: number } = {},
): ValidatedAppDirectory {
  const root = resolve(directoryPath)
  const manifest = readDirectoryAppManifest(root)
  const { files, totalBytes, snapshotSha256 } = collectAppDirectoryFiles(root, opts)
  const fileSet = new Set(files.map((f) => f.relativePath))

  for (const tab of manifest.tabs) {
    if (!fileSet.has(tab.entryPath)) {
      throw new Error(`Declared tab '${tab.id}' entryPath does not exist: ${tab.entryPath}`)
    }
  }
  if (manifest.workerEntryPath && !fileSet.has(manifest.workerEntryPath)) {
    throw new Error(`Declared workerEntryPath does not exist: ${manifest.workerEntryPath}`)
  }

  return {
    directoryPath: root,
    manifest,
    files,
    totalBytes,
    snapshotSha256,
  }
}

export function resolveDefaultTab(manifest: DirectoryAppManifest, requestedTabId?: string): AppTabManifest {
  if (requestedTabId) {
    const exact = manifest.tabs.find((t) => t.id === requestedTabId)
    if (exact) return exact
  }
  return manifest.tabs.find((t) => t.default) ?? manifest.tabs[0]!
}

export function canonicalAppToolName(appId: string, actionId: string): string {
  // Use `__` delimiter (never produced by `clean`, which collapses non-alphanumerics to single `_`)
  // so distinct pairs like ('order', 'book_read') vs ('order-book', 'read') cannot collide.
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return `app_${clean(appId)}__${clean(actionId)}`
}
