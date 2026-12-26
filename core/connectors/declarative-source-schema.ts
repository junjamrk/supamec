import { z } from 'zod'
import type { ConnectorSetupField } from './manifest.ts'
import {
  assertSafeLocalSourcePath,
  assertSafeRemoteUrl,
  isSafeRegexPattern,
} from './network-safety.ts'
import type { Ref } from '../domain.ts'

export type SourceItemLifecycleStatus = 'new' | 'progress' | 'progressed' | 'resolved'

export interface SourceOAuth2PkceMetadata {
  readonly authorizationEndpoint: string; readonly tokenEndpoint: string; readonly revocationEndpoint?: string
  readonly scopes: readonly string[]; readonly clientId?: string; readonly codeChallengeMethod: 'S256'
  readonly redirectMode: 'loopback' | 'custom_scheme'; readonly extraAuthParams?: Readonly<Record<string, string>>
}

export type SourceConfigFieldKind = 'text' | 'secret' | 'url' | 'number' | 'boolean' | 'select' | 'file_path' | 'oauth2_pkce'

export interface SourceConfigField {
  readonly key: string; readonly label: string; readonly description?: string; readonly kind: SourceConfigFieldKind
  readonly required: boolean
  /** Stored strictly in `SecretVault`; never exposed to Agent context (F1, F2). */
  readonly secret: boolean
  readonly placeholder?: string; readonly pattern?: string; readonly defaultValue?: string | number | boolean
  readonly options?: readonly { readonly value: string; readonly label: string }[]
  readonly oauth2?: SourceOAuth2PkceMetadata
}

export interface SourceItemAttributeSchema {
  readonly type: 'string' | 'number' | 'boolean' | 'timestamp' | 'string_array' | 'json'
  readonly description?: string; readonly optional?: boolean
}

export interface SourceItemSchema {
  readonly idField: string; readonly statusField: string; readonly refField: string
  readonly titleField?: string; readonly bodyField?: string; readonly occurredAtField?: string
  readonly sessionKeyField?: string; readonly counterpartField?: string; readonly crossRefsField?: string
  readonly attributes?: Readonly<Record<string, SourceItemAttributeSchema>>
  /** Which item states mean the owner personally has to act. Without it, items are stored and shown but never become to-dos. */
  readonly ownerAction?: SourceOwnerActionRule
}

export interface SourceOwnerActionRule {
  /** Item field to read. An array field matches when any of its values does. */
  readonly field: string
  /** Values that put the item on the owner's to-do list, for example `review_requested`. */
  readonly opens: readonly string[]
  /** Values that mean the owner has already done it. */
  readonly closes?: readonly string[]
}

export interface SourceRiskManifest {
  readonly level: 'low' | 'medium' | 'high'; readonly readOnly: boolean; readonly allowedDomains: readonly string[]
  readonly identityMode: 'owner' | 'bot' | 'api_key' | 'oauth_user' | 'anonymous'; readonly note: string
}

export type SourceTransportKind = 'builtin_connector' | 'mcp_readonly_tool' | 'http_poll' | 'webhook' | 'local_file' | 'cron_synthetic'

export interface SourceSessionProjectionSpec {
  readonly unit: 'per-counterpart-per-source' | 'per-stream' | 'per-connection' | 'singleton'
  readonly surface: 'builtin:conversation' | 'builtin:feed' | 'builtin:review' | 'builtin:table' | 'builtin:board'
  readonly supportsOutboundReply: boolean; readonly supportedActions: readonly string[]
}

export interface InitialHistoryScanBudget {
  readonly maxLookbackDays: number; readonly maxItems: number
  readonly estimatedEventQuotaCost: number; readonly requiresExplicitOwnerConsent: boolean
}

export interface SourceDeclaration {
  readonly id: string; readonly platform: string; readonly name: string; readonly version: string
  readonly origin: 'builtin' | 'mcp' | 'generic' | 'app'; readonly transport: SourceTransportKind
  readonly configFields: readonly SourceConfigField[]; readonly itemSchema: SourceItemSchema; readonly risk: SourceRiskManifest
  /** Defaults to `false` for 3rd-party/MCP sources, capping downstream automatic actions at `'ask'` (F6). */
  readonly trusted: boolean
  /** Per-source local-only privacy switch replacing blanket platform hardcoding (F7). */
  readonly localOnly: boolean
  readonly pollIntervalMs?: number; readonly sessionProjection?: SourceSessionProjectionSpec
  readonly initialHistoryBudget?: InitialHistoryScanBudget
}

export interface McpFieldSelector { readonly path: string; readonly fallback?: string | number | boolean }
export interface McpStatusSelector {
  readonly path: string; readonly statusMap: Readonly<Record<string, SourceItemLifecycleStatus>>
  readonly defaultStatus: SourceItemLifecycleStatus
}

export type McpServerEndpointSpec =
  | { readonly kind: 'stdio'; readonly command: string; readonly args: readonly string[]; readonly secretEnvVaultKeys?: Readonly<Record<string, string>>; readonly sandbox?: 'seatbelt' | 'srt' }
  | { readonly kind: 'streamable_http' | 'sse'; readonly url: string; readonly secretHeaderVaultKeys?: Readonly<Record<string, string>>; readonly oauthVaultKey?: string }

export interface McpSourceSampleVerification {
  readonly verifiedAtMs: number; readonly sampleItemCount: number; readonly sampleItemIds: readonly string[]
  readonly schemaValid: boolean; readonly failureReason?: string
}

export interface McpSourceMapping {
  readonly sourceId: string; readonly serverId: string; readonly endpoint: McpServerEndpointSpec; readonly toolName: string
  /** Invariant (F2): only read-only MCP tools may be polled as sources. */
  readonly readOnlyToolVerified: boolean
  readonly staticArguments: Readonly<Record<string, unknown>>
  readonly cursorBinding?: { readonly cursorArgumentName: string; readonly nextCursorResponsePath: string }
  readonly itemsArrayPath: string
  readonly itemMapping: {
    readonly id: McpFieldSelector; readonly status: McpStatusSelector; readonly ref: McpFieldSelector
    readonly title?: McpFieldSelector; readonly body?: McpFieldSelector; readonly occurredAt?: McpFieldSelector
    readonly sessionKey?: McpFieldSelector; readonly counterpart?: McpFieldSelector; readonly crossRefs?: McpFieldSelector
  }
  readonly sampleVerification?: McpSourceSampleVerification
}

export interface NormalizedSourceItem {
  readonly sourceId: string; readonly id: string; readonly status: SourceItemLifecycleStatus; readonly ref: Ref | string
  readonly title: string; readonly body?: string; readonly occurredAtMs: number; readonly sessionKey?: string
  readonly counterpartRef?: Ref | string; readonly crossRefs?: readonly string[]; readonly attributes: Readonly<Record<string, unknown>>
}

const keyId = z.string().regex(/^[a-z][a-z0-9._-]{1,63}$/u)
const fieldKey = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u)

export const oauth2PkceMetadataSchema = z.object({
  authorizationEndpoint: z.string().url(),
  tokenEndpoint: z.string().url(),
  revocationEndpoint: z.string().url().optional(),
  scopes: z.array(z.string().min(1)).max(32),
  clientId: z.string().min(1).max(256).optional(),
  codeChallengeMethod: z.literal('S256'),
  redirectMode: z.enum(['loopback', 'custom_scheme']),
  extraAuthParams: z.record(z.string(), z.string()).optional(),
}).strict()

export const sourceConfigFieldSchema = z.object({
  key: fieldKey,
  label: z.string().trim().min(1).max(200),
  description: z.string().max(1000).optional(),
  kind: z.enum(['text', 'secret', 'url', 'number', 'boolean', 'select', 'file_path', 'oauth2_pkce']),
  required: z.boolean(),
  secret: z.boolean(),
  placeholder: z.string().max(200).optional(),
  pattern: z.string().max(256).optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
  options: z.array(z.object({ value: z.string(), label: z.string() }).strict()).max(64).optional(),
  oauth2: oauth2PkceMetadataSchema.optional(),
}).strict()

export const sourceItemAttributeSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'timestamp', 'string_array', 'json']),
  description: z.string().max(512).optional(),
  optional: z.boolean().optional(),
}).strict()

export const ownerActionSchema = z.object({
  field: z.string().min(1).max(128),
  opens: z.array(z.string().min(1).max(128)).min(1).max(32),
  closes: z.array(z.string().min(1).max(128)).max(32).optional(),
}).strict()

export const sourceItemSchemaValidator = z.object({
  idField: z.string().min(1).max(128).default('id'),
  statusField: z.string().min(1).max(128).default('status'),
  refField: z.string().min(1).max(128).default('ref'),
  titleField: z.string().min(1).max(128).optional(),
  bodyField: z.string().min(1).max(128).optional(),
  occurredAtField: z.string().min(1).max(128).optional(),
  sessionKeyField: z.string().min(1).max(128).optional(),
  counterpartField: z.string().min(1).max(128).optional(),
  crossRefsField: z.string().min(1).max(128).optional(),
  attributes: z.record(z.string(), sourceItemAttributeSchema).optional(),
  ownerAction: ownerActionSchema.optional(),
}).strict()

export const sourceRiskManifestSchema = z.object({
  level: z.enum(['low', 'medium', 'high']),
  readOnly: z.boolean(),
  allowedDomains: z.array(z.string().trim().min(1).max(256)).max(64),
  identityMode: z.enum(['owner', 'bot', 'api_key', 'oauth_user', 'anonymous']),
  note: z.string().trim().min(1).max(1024),
}).strict()

export const sourceSessionProjectionSchema = z.object({
  unit: z.enum(['per-counterpart-per-source', 'per-stream', 'per-connection', 'singleton']),
  surface: z.enum(['builtin:conversation', 'builtin:feed', 'builtin:review', 'builtin:table', 'builtin:board']),
  supportsOutboundReply: z.boolean(),
  supportedActions: z.array(z.string().min(1).max(64)).max(16),
}).strict()

export const initialHistoryBudgetSchema = z.object({
  maxLookbackDays: z.number().int().min(1).max(90),
  maxItems: z.number().int().min(1).max(10_000),
  estimatedEventQuotaCost: z.number().int().min(0),
  requiresExplicitOwnerConsent: z.boolean(),
}).strict()

export const sourceDeclarationSchema = z.object({
  id: keyId,
  platform: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  name: z.string().trim().min(1).max(120),
  version: z.string().trim().min(1).max(32),
  origin: z.enum(['builtin', 'mcp', 'generic', 'app']),
  transport: z.enum(['builtin_connector', 'mcp_readonly_tool', 'http_poll', 'webhook', 'local_file', 'cron_synthetic']),
  configFields: z.array(sourceConfigFieldSchema).max(32),
  itemSchema: sourceItemSchemaValidator,
  risk: sourceRiskManifestSchema,
  trusted: z.boolean().default(false),
  localOnly: z.boolean().default(false),
  pollIntervalMs: z.number().int().min(5_000).max(86_400_000).optional(),
  sessionProjection: sourceSessionProjectionSchema.optional(),
  initialHistoryBudget: initialHistoryBudgetSchema.optional(),
}).strict()

export function validateSourceDeclaration(input: unknown): SourceDeclaration {
  const parsed = sourceDeclarationSchema.parse(input)
  // F6 invariant: 3rd-party/MCP/generic/app sources default to untrusted unless explicitly trusted by owner later.
  const trusted = parsed.origin === 'builtin' ? parsed.trusted : false
  return { ...parsed, trusted }
}

export interface GeneratedSourceForm {
  readonly sourceId: string
  readonly title: string
  readonly fields: readonly SourceConfigField[]
  readonly setupFields: readonly ConnectorSetupField[]
  readonly oauthFields: readonly SourceConfigField[]
  readonly risk: SourceDeclaration['risk']
  readonly trusted: boolean
  readonly localOnly: boolean
}

/** Auto-generate client form metadata & connector setup fields from a `SourceDeclaration` (F1). */
export function generateSetupForm(declaration: SourceDeclaration): GeneratedSourceForm {
  const setupFields: ConnectorSetupField[] = declaration.configFields
    .filter(f => f.kind !== 'oauth2_pkce')
    .map(f => ({
      name: f.key.replace(/[^a-zA-Z0-9]/gu, ''),
      label: f.label,
      secret: f.secret || f.kind === 'secret',
      ...(f.placeholder ? { placeholder: f.placeholder } : {}),
    }))
  const oauthFields = declaration.configFields.filter(f => f.kind === 'oauth2_pkce')

  return {
    sourceId: declaration.id,
    title: declaration.name,
    fields: declaration.configFields,
    setupFields,
    oauthFields,
    risk: declaration.risk,
    trusted: declaration.trusted,
    localOnly: declaration.localOnly,
  }
}

export interface ValidatedSourceConfig {
  readonly config: Record<string, unknown>
  readonly secrets: Record<string, string>
}

/**
 * Runtime validation of user-provided config against `SourceDeclaration.configFields` (F1).
 * Separates ALL `secret: true` fields (including numeric/boolean secrets, #6) exclusively to `SecretVault`.
 */
export function validateSourceConfig(
  declaration: SourceDeclaration,
  rawInput: Record<string, unknown>,
  options: { readonly existingSecretKeys?: ReadonlySet<string>; readonly allowLoopback?: boolean } = {},
): ValidatedSourceConfig {
  const config: Record<string, unknown> = {}
  const secrets: Record<string, string> = {}

  for (const field of declaration.configFields) {
    const raw = rawInput[field.key] ?? field.defaultValue
    const isSecret = field.secret || field.kind === 'secret'
    if (raw === undefined || raw === null || raw === '') {
      if (isSecret && options.existingSecretKeys?.has(field.key)) {
        continue
      }
      if (field.required && field.kind !== 'oauth2_pkce') {
        throw new Error(`Missing required source field: ${field.key}`)
      }
      continue
    }
    if (field.kind === 'number') {
      const n = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(n)) throw new Error(`Field ${field.key} must be a finite number`)
      if (isSecret) secrets[field.key] = String(n)
      else config[field.key] = n
      continue
    }
    if (field.kind === 'boolean') {
      if (typeof raw !== 'boolean' && raw !== 'true' && raw !== 'false') {
        throw new Error(`Field ${field.key} must be a boolean`)
      }
      const b = typeof raw === 'boolean' ? raw : raw === 'true'
      if (isSecret) secrets[field.key] = String(b)
      else config[field.key] = b
      continue
    }
    const strVal = String(raw).trim()
    if (field.kind === 'url') {
      assertSafeRemoteUrl(strVal, {
        allowedDomains: declaration.risk.allowedDomains,
        allowLoopback: options.allowLoopback === true,
      })
    }
    if (field.kind === 'file_path') {
      assertSafeLocalSourcePath(strVal)
    }
    if (field.kind === 'select' && field.options?.length) {
      if (!field.options.some(o => o.value === strVal)) {
        throw new Error(`Invalid option for field ${field.key}`)
      }
    }
    if (field.pattern) {
      if (!isSafeRegexPattern(field.pattern)) {
        throw new Error(`Unsafe regex pattern rejected for field ${field.key}`)
      }
      const re = new RegExp(field.pattern, 'u')
      if (!re.test(strVal)) throw new Error(`Field ${field.key} does not match expected pattern`)
    }
    if (isSecret) {
      secrets[field.key] = strVal
    } else {
      config[field.key] = strVal
    }
  }
  return { config, secrets }
}

/** Deterministic dot/index path resolver (no eval, no prototype traversal). */
export function resolveDotPath(root: unknown, path: string): unknown {
  if (!path || path === '$' || path === '.') return root
  const segments = path.replace(/^\$\.?/u, '').split('.').filter(Boolean)
  let current: unknown = root
  for (const seg of segments) {
    if (current == null || typeof current !== 'object') return undefined
    if (seg === '__proto__' || seg === 'prototype' || seg === 'constructor') return undefined
    const indexMatch = /^(.+?)\[(\d+)\]$/u.exec(seg)
    if (indexMatch) {
      const obj = current as Record<string, unknown>
      const arr = Object.hasOwn(obj, indexMatch[1]!) ? obj[indexMatch[1]!] : undefined
      if (!Array.isArray(arr)) return undefined
      current = arr[Number(indexMatch[2]!)]
      continue
    }
    if (Array.isArray(current)) {
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0) return undefined
      current = current[idx]
      continue
    }
    const obj = current as Record<string, unknown>
    current = Object.hasOwn(obj, seg) ? obj[seg] : undefined
  }
  return current
}

/** What the source's declaration says this item asks of the owner. */
export function ownerActionFor(declaration: SourceDeclaration, item: NormalizedSourceItem): 'opens' | 'closes' | null {
  const rule = declaration.itemSchema.ownerAction
  if (!rule) return null
  const raw = item.attributes[rule.field] ?? resolveDotPath(item.attributes, rule.field)
  const values = (Array.isArray(raw) ? raw : [raw]).filter(v => v != null).map(String)
  if (rule.closes?.some(v => values.includes(v))) return 'closes'
  return rule.opens.some(v => values.includes(v)) ? 'opens' : null
}

const DEFAULT_STATUS_ALIASES: Readonly<Record<string, SourceItemLifecycleStatus>> = Object.freeze({
  new: 'new',
  open: 'new',
  opened: 'new',
  created: 'new',
  unread: 'new',
  pending: 'new',
  todo: 'new',
  progress: 'progressed',
  progressed: 'progressed',
  in_progress: 'progressed',
  updated: 'progressed',
  active: 'progressed',
  review: 'progressed',
  resolved: 'resolved',
  closed: 'resolved',
  merged: 'resolved',
  done: 'resolved',
  completed: 'resolved',
  cancelled: 'resolved',
  canceled: 'resolved',
  archived: 'resolved',
})

export function normalizeItemStatus(
  raw: unknown,
  statusMap?: Readonly<Record<string, SourceItemLifecycleStatus>>,
  defaultStatus: SourceItemLifecycleStatus = 'new',
): SourceItemLifecycleStatus {
  if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return defaultStatus
  const key = String(raw).trim().toLowerCase()
  if (statusMap) {
    if (Object.hasOwn(statusMap, String(raw))) return statusMap[String(raw)]!
    if (Object.hasOwn(statusMap, key)) return statusMap[key]!
  }
  return DEFAULT_STATUS_ALIASES[key] ?? defaultStatus
}

export function normalizeDeclaredItem(
  declaration: SourceDeclaration,
  rawItem: unknown,
  nowMs: number,
  statusMap?: Readonly<Record<string, SourceItemLifecycleStatus>>,
): NormalizedSourceItem {
  const schema = declaration.itemSchema
  const idRaw = resolveDotPath(rawItem, schema.idField)
  const id = idRaw == null ? '' : String(idRaw).trim()
  if (!id) throw new Error(`Source ${declaration.id} item missing required field '${schema.idField}'`)

  const refRaw = resolveDotPath(rawItem, schema.refField)
  const ref = refRaw == null || !String(refRaw).trim()
    ? `${declaration.platform}:${declaration.id}:${id}`
    : String(refRaw).trim()

  const statusRaw = resolveDotPath(rawItem, schema.statusField)
  const status = normalizeItemStatus(statusRaw, statusMap, 'new')

  const titleRaw = schema.titleField ? resolveDotPath(rawItem, schema.titleField) : undefined
  const title = (titleRaw != null && String(titleRaw).trim()) || id

  const bodyRaw = schema.bodyField ? resolveDotPath(rawItem, schema.bodyField) : undefined
  const body = bodyRaw != null && String(bodyRaw).trim() ? String(bodyRaw).trim().slice(0, 4_000) : undefined

  const occurredRaw = schema.occurredAtField ? resolveDotPath(rawItem, schema.occurredAtField) : undefined
  let occurredAtMs = nowMs
  let hasExplicitTimestamp = false
  if (typeof occurredRaw === 'number' && Number.isFinite(occurredRaw)) {
    occurredAtMs = occurredRaw < 10_000_000_000 ? occurredRaw * 1000 : occurredRaw
    hasExplicitTimestamp = true
  } else if (typeof occurredRaw === 'string' && occurredRaw.trim()) {
    const parsed = Date.parse(occurredRaw)
    if (Number.isFinite(parsed)) {
      occurredAtMs = parsed
      hasExplicitTimestamp = true
    }
  }

  const sessionKeyRaw = schema.sessionKeyField ? resolveDotPath(rawItem, schema.sessionKeyField) : undefined
  const sessionKey = sessionKeyRaw != null && String(sessionKeyRaw).trim()
    ? String(sessionKeyRaw).trim()
    : declaration.id

  const counterpartRaw = schema.counterpartField ? resolveDotPath(rawItem, schema.counterpartField) : undefined
  const counterpartRef = counterpartRaw != null && String(counterpartRaw).trim() ? String(counterpartRaw).trim() : undefined

  const crossRaw = schema.crossRefsField ? resolveDotPath(rawItem, schema.crossRefsField) : undefined
  const crossRefs = Array.isArray(crossRaw)
    ? crossRaw.map(v => String(v).trim()).filter(Boolean)
    : typeof crossRaw === 'string' && crossRaw.trim() ? [crossRaw.trim()] : undefined

  const attributes: Record<string, unknown> = {}
  if (schema.attributes) {
    for (const [attrName] of Object.entries(schema.attributes)) {
      const val = resolveDotPath(rawItem, attrName)
      if (val !== undefined) attributes[attrName] = val
    }
  } else if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
    for (const [k, v] of Object.entries(rawItem as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        attributes[k] = v
      }
    }
  }

  if (schema.ownerAction && !(schema.ownerAction.field in attributes)) {
    const value = resolveDotPath(rawItem, schema.ownerAction.field)
    if (value !== undefined) attributes[schema.ownerAction.field] = value
  }

  if (!hasExplicitTimestamp) {
    attributes.__undated = true
  }

  return {
    sourceId: declaration.id,
    id,
    status,
    ref,
    title,
    ...(body ? { body } : {}),
    occurredAtMs,
    sessionKey,
    ...(counterpartRef ? { counterpartRef } : {}),
    ...(crossRefs?.length ? { crossRefs } : {}),
    attributes,
  }
}
