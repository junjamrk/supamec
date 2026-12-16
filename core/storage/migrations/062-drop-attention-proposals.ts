import type { Migration } from './runner.ts'

/**
 * Retires the attention proposal stack. Urgent loops now reach the owner through the loop ledger and the
 * attention notification policy; proposals and their per-kind posteriors had no reader left.
 */
export const dropAttentionProposalsMigration: Migration = {
  id: '062-drop-attention-proposals',
  dependsOn: ['050-perception-convergence'],
  sql: `
    DROP INDEX IF EXISTS idx_attention_proposal_dedupe;
    DROP INDEX IF EXISTS idx_attention_proposals_status;
    DROP TABLE IF EXISTS attention_proposals;
    DROP TABLE IF EXISTS attention_pattern_state;
  `,
}
