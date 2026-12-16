import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { SecretVault } from '../security/vault.ts'

export const connectorProtocol = 'supamec.connector.v1'
const slug = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u)
const text = z.string().trim().min(1).max(2000)
const https = z.string().url().refine(url => url.startsWith('https://'), 'HTTPS URL required')
const vaultKey = z.string().regex(/^[a-z][a-z0-9-]*\/[a-z0-9/-]+$/u)
const action = z.enum(['send', 'reply', 'edit', 'recall', 'react', 'markRead'])

export const connectorSetupFieldSchema = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/u), label: text, secret: z.boolean(),
  placeholder: z.string().max(200).optional(),
}).strict()

const authStep = z.object({
  id: slug, title: text, detail: text, url: https.optional(), fields: z.array(connectorSetupFieldSchema).default([]),
}).strict()

export const connectorManifestV1 = z.object({
  protocol: z.literal(connectorProtocol),
  id: slug,
  /** Pack that owns the connector runtime and its setup handler. */
  packId: slug,
  /** Whether disconnecting also disables the owning pack. */
  packScope: z.enum(['dedicated', 'shared']),
  /** SourceRunner names this listing produces. */
  sourceIds: z.array(slug).min(1),
  name: text,
  platform: slug,
  summary: text,
  access: z.object({
    reads: z.array(text).min(1),
    writes: z.array(text),
    writeGate: z.enum(['read_only', 'owner_approval']),
  }).strict(),
  auth: z.object({
    method: z.enum(['user_token', 'user_session', 'local_bridge', 'cli_or_token']),
    steps: z.array(authStep).min(1),
    secrets: z.array(z.object({ vaultKey, holds: text }).strict()),
  }).strict(),
  capabilities: z.object({
    live: z.enum(['push', 'poll', 'none']),
    pollIntervalSec: z.number().int().positive().optional(),
    history: z.enum(['range', 'snapshot', 'none']),
    initialHistoryDays: z.number().int().nonnegative(),
    actions: z.array(action),
    nativeThreads: z.boolean(),
    edits: z.boolean(),
    deletions: z.boolean(),
  }).strict(),
  configSchema: z.record(z.unknown()),
  privacy: z.object({
    stores: z.array(text).min(1),
    location: text,
    deletion: text,
    network: z.array(text).min(1),
  }).strict(),
  risks: z.array(text),
}).strict()

export type ConnectorManifest = z.infer<typeof connectorManifestV1>
export type ConnectorManifestInput = Omit<z.input<typeof connectorManifestV1>, 'protocol' | 'configSchema'> & {
  readonly config: z.ZodTypeAny
}

export function defineConnectorManifest(input: ConnectorManifestInput): ConnectorManifest {
  const { config, ...rest } = input
  const configSchema = zodToJsonSchema(config, { target: 'jsonSchema7', $refStrategy: 'none' }) as Record<string, unknown>
  delete configSchema.$schema
  return Object.freeze(connectorManifestV1.parse({ protocol: connectorProtocol, ...rest, configSchema }))
}

export type ConnectorSetupField = z.infer<typeof connectorSetupFieldSchema>
export type ConnectorSetupResult =
  | {
    readonly state: 'input_required'
    readonly step: string
    readonly fields: readonly ConnectorSetupField[]
    readonly hint?: string
    readonly artifact?: { readonly name: string, readonly mediaType: string, readonly content: string, readonly url?: string }
  }
  | { readonly state: 'connected', readonly account: ConnectorAccount }

export interface ConnectorAccount { readonly id: string, readonly label: string }

export interface ConnectorSetupContext {
  readonly vault: SecretVault
  readonly signal?: AbortSignal
}

/** Owner-driven connection flow. Secrets go to the vault only. */
export interface ConnectorSetup {
  readonly connectorId: string
  account(vault: SecretVault): ConnectorAccount | null
  submit(input: unknown, ctx: ConnectorSetupContext): Promise<ConnectorSetupResult>
  disconnect(ctx: ConnectorSetupContext): Promise<void>
}

/** A setup rejection safe to show the owner. Never carries provider diagnostics or secrets. */
export class ConnectorSetupError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503
  constructor(status: ConnectorSetupError['status'], message: string) {
    super(message)
    this.status = status
  }
}
