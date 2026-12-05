import type { SandboxTier } from './adapter.ts'

export type RuntimeSandboxErrorCode =
  | 'sandbox_unavailable'
  | 'canary_failed'
  | 'nested_sandbox_forbidden'
  | 'policy_violation'
  | 'missing_dependency'

export interface RuntimeSandboxErrorOptions {
  runtimeId?: string
  tier?: SandboxTier
  detail?: string
  message?: string
  cause?: unknown
}

export class RuntimeSandboxError extends Error {
  readonly code: RuntimeSandboxErrorCode
  readonly runtimeId: string
  readonly tier: SandboxTier | undefined
  readonly detail: string | undefined

  constructor(
    code: RuntimeSandboxErrorCode,
    optionsOrMessage: string | RuntimeSandboxErrorOptions = {},
    maybeOptions: RuntimeSandboxErrorOptions = {},
  ) {
    const opts: RuntimeSandboxErrorOptions =
      typeof optionsOrMessage === 'string'
        ? { ...maybeOptions, message: optionsOrMessage }
        : optionsOrMessage

    const runtimeId = opts.runtimeId ?? 'unknown'
    const detail = opts.detail ?? (typeof optionsOrMessage === 'string' ? optionsOrMessage : undefined)
    const msg =
      opts.message ??
      (detail
        ? `[${code}] runtime=${runtimeId}${opts.tier ? ` tier=${opts.tier}` : ''}: ${detail}`
        : `[${code}] runtime=${runtimeId}${opts.tier ? ` tier=${opts.tier}` : ''}`)

    super(msg, opts.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = 'RuntimeSandboxError'
    this.code = code
    this.runtimeId = runtimeId
    this.tier = opts.tier
    this.detail = detail
  }
}
