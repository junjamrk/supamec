import { z } from 'zod'
import type { OutboundIntentRecord } from '../outbound/intent-types.ts'

/** Why a reply waits for the owner. The first five hold at every level, the rest only stop an automatic send. */
export const askReason = z.enum(['money', 'commitment', 'sensitive', 'first_contact', 'audience',
  'untrusted', 'late', 'changed', 'unsure', 'unsupported', 'unconfirmed'])
export type AskReason = z.infer<typeof askReason>

const redLine: Record<string, AskReason> = {
  first_contact: 'first_contact', commitment: 'commitment', sensitive_disclosure: 'sensitive',
  large_audience: 'audience', mention_all: 'audience', external_members: 'audience',
}
/** The reviewer's verdict and the last checks before an automatic send, as the gate records them. */
const refused: Record<string, AskReason> = {
  'reviewer_rejected:money_or_financial_order': 'money',
  'reviewer_rejected:new_commitment_or_promise': 'commitment',
  'reviewer_rejected:sensitive_or_unshared_fact': 'sensitive',
  'reviewer_rejected:first_contact': 'first_contact',
  'reviewer_rejected:untrusted_source_influence': 'untrusted',
  'reviewer_rejected:ungrounded_claim': 'unsupported',
  'reviewer_rejected:missing_rule_or_fact_citation': 'unsupported',
  session_not_allowed: 'unconfirmed', auto_undo_overdue: 'late', stale_context: 'changed', stale_knowledge: 'changed', stale_approval: 'changed',
}

export function askReasons(row: Pick<OutboundIntentRecord, 'redLines' | 'revertedReason' | 'sourceReply'>): AskReason[] {
  const found = [...row.redLines.map(hit => redLine[hit.code]), refused[row.revertedReason ?? ''], ...row.sourceReply?.askedBecause ?? []]
  return askReason.options.filter(reason => found.includes(reason))
}
