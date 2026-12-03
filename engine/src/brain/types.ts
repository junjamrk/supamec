/**
 * Brain v1 — Unified Types for Evidence, Bi-Temporal Slot Claims, Open Loops & Dual Code/Discourse Anchors
 */

export type BrainTrustTier =
  | 'user_confirmed'
  | 'self_authored'
  | 'internal_trusted'
  | 'tool_observed'
  | 'external_untrusted';

export const BRAIN_TRUST_RANK: Record<BrainTrustTier, number> = {
  external_untrusted: 1,
  tool_observed: 2,
  internal_trusted: 3,
  self_authored: 4,
  user_confirmed: 5,
};

export function minBrainTrust(a: BrainTrustTier, b: BrainTrustTier): BrainTrustTier {
  return BRAIN_TRUST_RANK[a] <= BRAIN_TRUST_RANK[b] ? a : b;
}

export type BrainAuthorKind = 'self' | 'twin_delegated' | 'peer' | 'system';

export type BrainSourceKind =
  | 'feishu_msg'
  | 'feishu_doc'
  | 'meeting_transcript'
  | 'mr'
  | 'meego'
  | 'git_commit'
  | 'code_file'
  | 'codex_episode'
  | 'manual_edit';

export type BrainEntityKind = 'person' | 'module' | 'project' | 'repo' | 'decision' | 'self';

export type ClaimCardinality = 'single' | 'multi';

export type ClaimDecayKind = 'event_1w' | 'commitment_3m' | 'durable_1y' | 'evergreen';

export interface PredicateSpec {
  predicate: string;
  cardinality: ClaimCardinality;
  decayKind: ClaimDecayKind;
  cascadesOnRoleEnd?: boolean;
}

/**
 * Controlled work-domain predicate vocabulary (`research-memory-agents.md` §9.3).
 * Unknown predicates fall back to `note` (multi-valued, non-superseding) until promoted via evals.
 */
export const WORK_PREDICATE_VOCABULARY: Record<string, PredicateSpec> = {
  owner_of: { predicate: 'owner_of', cardinality: 'single', decayKind: 'durable_1y', cascadesOnRoleEnd: true },
  primary_dri: { predicate: 'primary_dri', cardinality: 'single', decayKind: 'durable_1y', cascadesOnRoleEnd: true },
  current_role: { predicate: 'current_role', cardinality: 'single', decayKind: 'durable_1y' },
  reports_to: { predicate: 'reports_to', cardinality: 'single', decayKind: 'durable_1y', cascadesOnRoleEnd: true },
  status: { predicate: 'status', cardinality: 'single', decayKind: 'event_1w' },
  deadline: { predicate: 'deadline', cardinality: 'single', decayKind: 'commitment_3m' },
  config_value: { predicate: 'config_value', cardinality: 'single', decayKind: 'durable_1y' },
  test_command: { predicate: 'test_command', cardinality: 'single', decayKind: 'evergreen' },
  default_branch: { predicate: 'default_branch', cardinality: 'single', decayKind: 'evergreen' },
  oncall_for: { predicate: 'oncall_for', cardinality: 'multi', decayKind: 'commitment_3m', cascadesOnRoleEnd: true },
  reviewer_for: { predicate: 'reviewer_for', cardinality: 'multi', decayKind: 'durable_1y', cascadesOnRoleEnd: true },
  collaborates_with: { predicate: 'collaborates_with', cardinality: 'multi', decayKind: 'durable_1y' },
  preference: { predicate: 'preference', cardinality: 'multi', decayKind: 'evergreen' },
  invariant: { predicate: 'invariant', cardinality: 'multi', decayKind: 'evergreen' },
  convention: { predicate: 'convention', cardinality: 'multi', decayKind: 'durable_1y' },
  gotcha: { predicate: 'gotcha', cardinality: 'multi', decayKind: 'durable_1y' },
  decision_rule: { predicate: 'decision_rule', cardinality: 'single', decayKind: 'evergreen' },
  commits_to: { predicate: 'commits_to', cardinality: 'multi', decayKind: 'commitment_3m' },
  note: { predicate: 'note', cardinality: 'multi', decayKind: 'durable_1y' },
};

export function resolvePredicateSpec(rawPredicate: string): PredicateSpec {
  const key = rawPredicate.trim().toLowerCase();
  return WORK_PREDICATE_VOCABULARY[key] ?? WORK_PREDICATE_VOCABULARY.note!;
}

export interface CodeAnchor {
  repo: string;
  sha: string;
  path: string;
  symbolId?: string;
  startLine: number;
  endLine: number;
  bodyHash: string;
}

export interface DiscourseAnchor {
  sourceKind: BrainSourceKind;
  externalId: string;
  evidenceId?: string;
  chatId?: string;
  speaker?: string;
  occurredAt: number;
  quote: string;
  url?: string;
}

export type BrainCitation =
  | { kind: 'code'; anchor: CodeAnchor }
  | { kind: 'discourse'; anchor: DiscourseAnchor };

export type AnchorVerifyState = 'ok' | 'healed' | 'stale' | 'broken';

export interface BrainEvidenceRecord {
  id: string;
  sourceKind: BrainSourceKind;
  externalId: string;
  revision: string;
  channelKey?: string;
  rootId?: string;
  authorId?: string;
  authorName?: string;
  authorKind: BrainAuthorKind;
  trustTier: BrainTrustTier;
  content: string;
  metadata?: Record<string, unknown>;
  occurredAt: number;
  ingestedAt: number;
  recalledCount: number;
}

export interface BrainEpisode {
  id: string;
  channelKey: string;
  rootId?: string;
  title?: string;
  evidenceIds: string[];
  summaryText: string;
  startedAt: number;
  endedAt: number;
  dirty: boolean;
}

export interface BrainEntity {
  id: string;
  kind: BrainEntityKind;
  slug: string;
  displayName: string;
  aliases: string[];
  compiledTruth: string;
  dirty: boolean;
  pageRevision: number;
  pageHash?: string;
  createdAt: number;
  updatedAt: number;
}

export type BrainClaimStatus = 'active' | 'contested' | 'superseded' | 'withdrawn';

export type ReconcileEffect = 'repeats' | 'changes' | 'ends' | 'unrelated';

export type ReconcileAction = 'NOOP' | 'ADD' | 'SUPERSEDE' | 'CONTEST' | 'WITHDRAW';

export interface BrainClaim {
  id: string;
  subjectId: string;
  predicate: string;
  qualifier: string;
  value: string;
  holderId?: string; // If stated by third party as opinion/take rather than authoritative fact
  status: BrainClaimStatus;
  trustTier: BrainTrustTier;
  confidence: number;
  validFrom: number;
  validTo: number | null;
  supersededBy: string | null;
  verifyState: AnchorVerifyState;
  useCount: number;
  lastUsedAt: number | null;
  lastVerifiedAt: number | null;
  citations: BrainCitation[];
  createdAt: number;
  updatedAt: number;
}

export type OpenLoopKind =
  | 'reply_owed_by_me'
  | 'awaiting_reply'
  | 'i_owe'
  | 'owed_to_me'
  | 'meeting_action'
  | 'mr_review_or_ci'
  | 'meego_due'
  | 'fyi_owned_module';

export type OpenLoopStatus = 'open' | 'fulfilled_proposed' | 'closed' | 'stale' | 'dropped';

export interface BrainOpenLoop {
  id: string;
  kind: OpenLoopKind;
  status: OpenLoopStatus;
  channelKey: string;
  rootId?: string;
  counterpartyId?: string;
  counterpartyName?: string;
  isVipOrBoss?: boolean;
  summary: string;
  quote?: string;
  sourceEvidenceId?: string;
  linkedClaimId?: string;
  fulfillmentEvidenceId?: string;
  fulfillmentNote?: string;
  digestOnly: boolean;
  openedAt: number;
  dueAt: number | null;
  closedAt: number | null;
  updatedAt: number;
}

export type CodeDecisionStatus =
  | 'proposed'
  | 'agreed'
  | 'implementing'
  | 'implemented'
  | 'superseded'
  | 'reverted';

export interface BrainCodeDecision {
  id: string;
  title: string;
  summary: string;
  status: CodeDecisionStatus;
  repo: string;
  scopePaths: string[];
  symbolIds: string[];
  implementingMrId?: string;
  implementedCommitSha?: string;
  citations: BrainCitation[];
  decidedBy?: string;
  decidedAt: number;
  updatedAt: number;
}

export interface BrainMemoryOp {
  id: string;
  opType: ReconcileAction | 'OPEN_LOOP' | 'CLOSE_LOOP' | 'HUMAN_EDIT' | 'FORGET';
  targetKind: 'claim' | 'loop' | 'entity_page';
  targetId: string;
  beforeSnapshot: Record<string, unknown> | null;
  afterSnapshot: Record<string, unknown> | null;
  reason: string;
  undone: boolean;
  createdAt: number;
}
