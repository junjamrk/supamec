import { z } from 'zod'
import type { SecretVault } from '../security/vault.ts'

const text = z.string().trim().min(1).max(2000)
export const connectorSetupFieldSchema = z.object({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,63}$/u), label: text, secret: z.boolean(),
  placeholder: z.string().max(200).optional(),
  /** The values this field accepts. The first one is chosen until the owner picks another. */
  options: z.array(z.object({ value: z.string().min(1), label: text }).strict()).min(2).max(12).optional(),
}).strict()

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
