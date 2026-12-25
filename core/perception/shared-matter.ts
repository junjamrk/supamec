import type { Ref } from '../domain.ts'

/** Trusted host only. Recheck explicit owner consent, visibility of the message
 * and current business access on every read. Never derive this from chat text. */
export type AuthorizeSharedMatter = (owner: string, sourceRef: string) => {
  confirmedBy: string
  sourceRef: Ref
  connector: string
  accountId: Ref
  grantVersion: string
  obligationId: string
  revision: number
  /** Optional tenant of the independently authorized business entity. */
  businessTenant?: string
} | null
