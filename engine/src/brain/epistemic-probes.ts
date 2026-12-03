import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { ClueMessageItemV1, ClueRecordV1 } from '../twin-v1/types.js';
import type { CommandResult, CommandRunner } from '../types.js';
import type { BrainStore } from './store.js';
import type { BrainOpenLoop } from './types.js';

// ============================================================================
// Public Types & Schema Contracts (Module B: Dual-Substrate Live Epistemic Memory)
// ============================================================================

export type ObligationPredicate =
  | 'ack'
  | 'reply'
  | 'resolve_bug'
  | 'review_mr'
  | 'approve'
  | 'deliver_commitment';

export type ObligationOutcome = 'open' | 'fulfilled' | 'unknown';

export type ObligationAttention = 'normal' | 'folded' | 'dismissed';

export type EvidenceGrade = 'strong' | 'weak' | 'insufficient';

export type EpistemicProbeAdapter =
  | 'lark_im_message'
  | 'lark_thread'
  | 'lark_p2p_contact'
  | 'meego_workitem'
  | 'codebase_mr'
  | 'lark_approval'
  | 'git_ref';

export type ProbeCliDomain = 'lark-cli' | 'bytedcli' | 'git';

export type ProbeCoverage = 'complete' | 'partial' | 'unknown';

export interface ActiveJustificationItem {
  readonly clauseId: string;
  readonly grade: 'strong' | 'weak';
  readonly probeIds: string[];
  readonly fingerprints: string[];
  readonly summary: string;
}

export interface EpistemicObligationRecord {
  readonly id: string;
  readonly clueId: string | null;
  readonly loopId: string | null;
  readonly sessionKey: string;
  readonly predicate: ObligationPredicate;
  readonly targetRef: string;
  readonly actorRef: string | null;
  readonly triggerMsgId: string | null;
  readonly triggerOccurredAt: number;
  readonly outcome: ObligationOutcome;
  readonly attention: ObligationAttention;
  readonly evidenceGrade: EvidenceGrade | null;
  readonly resolutionSummary: string | null;
  readonly manualOverrideRev: number;
  readonly manualAttention: string | null;
  readonly activeJustifications: ActiveJustificationItem[];
  readonly updatedAt: number;
}

export type ObligationInputTestSpec =
  | {
      readonly op: 'eq';
      readonly field: string;
      readonly value: string | number | boolean;
      readonly summary?: string;
    }
  | {
      readonly op: 'in';
      readonly field: string;
      readonly values: Array<string | number | boolean>;
      readonly summary?: string;
    }
  | {
      readonly op: 'non_empty_intersection';
      readonly field: string;
      readonly values: string[];
      readonly summary?: string;
    }
  | {
      readonly op: 'self_ack_reaction';
      readonly emojis: string[];
      readonly summary?: string;
    }
  | {
      readonly op: 'self_replied_in_topic';
      readonly sessionKey: string;
      readonly triggerMsgId: string;
      readonly triggerOccurredAt: number;
      readonly threadId?: string;
      readonly summary?: string;
    }
  | {
      readonly op: 'peer_resolved';
      readonly summary?: string;
    };

export interface ObligationInputRecord {
  readonly obligationId: string;
  readonly clauseId: string;
  readonly slot: number;
  readonly probeId: string;
  readonly expectedGrade: 'strong' | 'weak';
  readonly test: ObligationInputTestSpec;
}

export interface LiveProbeRecord {
  readonly id: string;
  readonly adapter: EpistemicProbeAdapter;
  readonly objectKind: string;
  readonly objectKey: string;
  readonly selector: Record<string, unknown>;
  readonly cursor: Record<string, unknown>;
  readonly decisionFields: Record<string, unknown>;
  readonly fingerprint: string | null;
  readonly coverage: ProbeCoverage;
  readonly unchangedStreak: number;
  readonly lastOkAt: number | null;
  readonly validUntil: number;
  readonly nextDueAt: number;
  readonly leaseUntil: number;
  readonly generation: number;
  readonly failCount: number;
  readonly lastError: string | null;
}

export interface EpistemicProbeReceipt {
  readonly id: string;
  readonly probeId: string;
  readonly clueId?: string;
  readonly sessionKey?: string;
  readonly adapter: EpistemicProbeAdapter;
  readonly cliDomain: ProbeCliDomain;
  readonly title: string;
  readonly generation: number;
  readonly observedAt: number;
  readonly coverage: ProbeCoverage;
  readonly decisionFields: Record<string, unknown>;
  readonly fingerprint: string;
  readonly unchangedStreak: number;
  readonly validUntil: number;
  readonly externalRef: string | null;
  readonly externalUrl?: string;
  readonly summary: string;
  readonly statusTone?: 'mint' | 'amber' | 'vermilion' | 'neutral';
  readonly statusBadge?: string;
  readonly tokensUsed: number;
  readonly errorClass: string | null;
}

export interface FoldedExternalClue {
  readonly clueId: string;
  readonly sessionKey: string;
  readonly sessionTitle: string;
  readonly summary: string;
  readonly reason: string;
  readonly evidenceGrade: 'weak';
  readonly adapter?: EpistemicProbeAdapter;
  readonly externalRef?: string;
  readonly externalUrl?: string;
  readonly canRestore: boolean;
  readonly foldedAt: number;
}

export interface EpistemicBudgetRecord {
  readonly dayKey: string;
  readonly l1Calls: number;
  readonly tokensUsed: number;
  readonly l0Hits: number;
  readonly maxDailyL1Calls: number;
  readonly updatedAt: number;
}

export interface EpistemicVerificationSummary {
  readonly autoSettledClueIds: string[];
  readonly reopenedClueIds: string[];
  readonly autoFoldedClues: FoldedExternalClue[];
  readonly obligationsByClueId: Record<string, EpistemicObligationRecord[]>;
  readonly receiptsByClueId: Record<string, EpistemicProbeReceipt[]>;
  readonly tokensUsed: number;
  readonly l0Hits: number;
  readonly l1Calls: number;
  readonly timedOutCount: number;
  readonly refreshedProbeCount: number;
  readonly cachedProbeCount: number;
}

export interface AmbiguousThreadClassifierInput {
  readonly obligationSummary: string;
  readonly triggerText: string;
  readonly peerReplies: string[];
}

export interface AmbiguousThreadClassifierResult {
  readonly verdict: 'peer_resolved_weak' | 'still_needs_user';
  readonly reason: string;
  readonly tokensUsed?: number;
}

export type AmbiguousThreadClassifier = (
  input: AmbiguousThreadClassifierInput,
) => Promise<AmbiguousThreadClassifierResult>;

export interface ContactWindowLookupInput {
  readonly sessionKey: string;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
}

export interface ContactWindowLookupResult {
  readonly contacted: boolean;
  readonly channel?: 'p2p_dm' | 'vc_meeting';
  readonly evidenceRef?: string;
}

export interface EpistemicProbeEngineOptions {
  readonly db?: DatabaseSync;
  readonly store?: BrainStore;
  readonly cmd?: CommandRunner;
  readonly selfUserId?: string;
  readonly selfUserName?: string;
  readonly selfEmail?: string;
  readonly selfUserKey?: string;
  readonly larkCliBin?: string;
  readonly larkProfile?: string;
  readonly bytedCliBin?: string;
  readonly gitBin?: string;
  readonly baseTtlMs?: number;
  readonly maxTtlMs?: number;
  readonly jitterRatio?: number;
  readonly maxDailyL1Calls?: number;
  readonly maxDomainConcurrency?: number;
  readonly classifyAmbiguousThread?: AmbiguousThreadClassifier;
  readonly lookupP2pOrVcContact?: (
    input: ContactWindowLookupInput,
  ) => Promise<ContactWindowLookupResult | null> | ContactWindowLookupResult | null;
  readonly now?: () => number;
}

export interface RegisterClueObligationsOptions {
  readonly defaultRepo?: string;
  readonly approvalInstanceCode?: string;
  readonly gitRef?: {
    readonly repoPath: string;
    readonly commitSha: string;
    readonly targetBranch?: string;
  };
  readonly nowMs?: number;
}

export interface VerifyForDecisionOptions {
  readonly clueIds?: string[];
  readonly sessionKey?: string;
  readonly deadlineMs?: number;
  readonly nowMs?: number;
  readonly forceRefresh?: boolean;
}

export interface ProbeObservationInput {
  readonly coverage: ProbeCoverage;
  readonly decisionFields: Record<string, unknown>;
  readonly externalRef?: string | null;
  readonly summary: string;
  readonly errorClass?: string | null;
  readonly cursorPatch?: Record<string, unknown>;
  readonly localOnly?: boolean;
}

// ============================================================================
// Constants & Deterministic Helpers
// ============================================================================

export const ACKNOWLEDGING_EMOJIS: readonly string[] = [
  'OK',
  'THUMBSUP',
  'DONE',
  'JIAYI',
  'HEART',
  'CHECK',
  '100',
];

const ACK_EMOJI_NORMALIZED_MAP: Readonly<Record<string, string>> = {
  ok: 'OK',
  thumbsup: 'THUMBSUP',
  '+1': 'JIAYI',
  jiayi: 'JIAYI',
  done: 'DONE',
  heart: 'HEART',
  fingerheart: 'HEART',
  check: 'CHECK',
  checkmark: 'CHECK',
  '100': '100',
  hundred: '100',
  lgtm: 'DONE',
  onit: 'OK',
  get: 'OK',
  yes: 'OK',
};

const MEEGO_URL_RE = /https?:\/\/meego\.(?:feishu\.cn|larkoffice\.com)\/[^\s)>\]"'「」，。；]+/gi;

const CODEBASE_MR_URL_RE =
  /https?:\/\/(?:code\.byted\.org|code-tx\.byted\.org|github\.com)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+?)\/(?:-\/)?(?:merge_requests|pull)\/(\d+)/gi;

const DIRECT_REPO_BANG_MR_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)!(\d+)\b/g;

const APPROVAL_QUERY_CODE_RE =
  /(?:instance_code|instanceCode|approval_instance_id)=([A-Za-z0-9_-]{6,})/gi;

const APPROVAL_TEXT_CODE_RE =
  /(?:instance_code|审批实例(?:\s*code|\s*ID|\s*编号)?|审批单号)\s*[:：=]\s*["']?([A-Za-z0-9_-]{6,})["']?/gi;

const MEEGO_CLOSED_STATUS_RE =
  /^(?:closed|resolved|done|finished|completed|verified|rejected|canceled|cancelled|wontfix|won't\s*fix|duplicate|已关闭|已解决|已完成|已上线|已验收|已拒绝|已取消|无需修复|不再修复|关闭|完成)$/i;

const PEER_EXPLICIT_RESOLVED_RE =
  /(?:已(?:经)?(?:解决|修复|修好|恢复|处理完|回滚|合入|搞定|关单|结单)|无需(?:再)?处理|不用看了|误报|我(?:已经|已)?(?:修好|处理了|回滚了|搞定了)|fixed|resolved|mitigated)/i;

const PURE_TRIVIAL_ACK_TEXT_RE =
  /^(?:收到|好的?|好嘞|ok|okay|嗯+|哈哈+|666|辛苦了?|谢谢|多谢|感谢|明白|了解|没问题|\+1|up|顶)+[。.!！~～\s]*$/i;

const VOLATILE_DECISION_KEYS = new Set([
  'fetchedAt',
  'observedAt',
  'checkedAt',
  'latencyMs',
  'durationMs',
]);

export function normalizeAckEmoji(rawEmoji: string): string | null {
  const trimmed = (rawEmoji ?? '').trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (ACKNOWLEDGING_EMOJIS.includes(upper)) return upper;
  return ACK_EMOJI_NORMALIZED_MAP[trimmed.toLowerCase()] ?? null;
}

export function isAcknowledgingEmoji(rawEmoji: string): boolean {
  return normalizeAckEmoji(rawEmoji) !== null;
}

function stripVolatileFields(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item) => stripVolatileFields(item));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj)
      .filter((k) => !VOLATILE_DECISION_KEYS.has(k) && obj[k] !== undefined)
      .sort();
    const out: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      out[k] = stripVolatileFields(obj[k]);
    }
    return out;
  }
  return value;
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(stripVolatileFields(value));
}

export function computeCanonicalFingerprint(
  adapter: string,
  decisionFields: Record<string, unknown>,
): string {
  const canonical = canonicalizeJson(decisionFields);
  const digest = createHash('sha256')
    .update(`${adapter}:v1:${canonical}`, 'utf8')
    .digest('hex');
  return `sha256:${digest}`;
}

function shortStableHash(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16);
}

function formatDayKeyUtc8(nowMs: number): string {
  const d = new Date(nowMs + 8 * 3_600_000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function safeParseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
}

function safeParseJsonUnknown(raw: string | null | undefined): unknown {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 && raw < 10_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return num > 0 && num < 10_000_000_000 ? num * 1000 : num;
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function adapterToCliDomain(adapter: EpistemicProbeAdapter): ProbeCliDomain {
  switch (adapter) {
    case 'lark_im_message':
    case 'lark_thread':
    case 'lark_p2p_contact':
    case 'lark_approval':
      return 'lark-cli';
    case 'meego_workitem':
    case 'codebase_mr':
      return 'bytedcli';
    case 'git_ref':
      return 'git';
  }
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

interface LocalSessionMessageEntry {
  msgId: string;
  sessionKey: string;
  senderId?: string;
  senderName?: string;
  isSelf: boolean;
  isBot: boolean;
  text: string;
  occurredAt: number;
  replyToMsgId?: string;
  threadId?: string;
}

interface LocalContactEntry {
  counterpartyId?: string;
  counterpartyName?: string;
  channel: 'p2p_dm' | 'vc_meeting';
  occurredAt: number;
  evidenceRef?: string;
}

interface ParsedImMessageSnapshot {
  messageId: string;
  deleted: boolean;
  countsByEmoji: Record<string, number>;
  detailsByEmoji: Record<string, number>;
  totalDetailsCount: number;
  selfAckEmojis: string[];
  anchoredSelfReplyIds: string[];
  unquotedSelfReplies: Array<{ msgId: string; occurredAt: number }>;
  peerReplies: Array<{
    msgId: string;
    senderId: string;
    senderName: string;
    text: string;
    occurredAt: number;
  }>;
}

// ============================================================================
// Core Engine: EpistemicProbeEngine
// ============================================================================

export class EpistemicProbeEngine {
  readonly db: DatabaseSync;
  private readonly cmd?: CommandRunner;
  private selfUserId: string;
  private selfUserName: string;
  private selfEmail: string;
  private selfUserKey: string;
  private readonly larkCliBin: string;
  private readonly larkProfile?: string;
  private readonly bytedCliBin: string;
  private readonly gitBin: string;
  private readonly baseTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly jitterRatio: number;
  private readonly maxDailyL1Calls: number;
  private readonly classifyAmbiguousThread?: AmbiguousThreadClassifier;
  private readonly lookupP2pOrVcContact?: EpistemicProbeEngineOptions['lookupP2pOrVcContact'];
  private readonly now: () => number;

  private readonly domainSemaphores: Record<ProbeCliDomain, AsyncSemaphore>;
  private readonly stmtCache = new Map<string, StatementSync>();
  private readonly inFlightProbes = new Map<string, Promise<boolean>>();
  private readonly sessionMessages = new Map<string, Map<string, LocalSessionMessageEntry>>();
  private readonly contactInteractions: LocalContactEntry[] = [];
  private readonly clueTriggerTextById = new Map<string, string>();
  private readonly clueSummaryById = new Map<string, string>();
  private readonly clueSessionTitleById = new Map<string, string>();

  constructor(opts: EpistemicProbeEngineOptions) {
    const resolvedDb = opts.db ?? opts.store?.db;
    if (!resolvedDb) {
      throw new Error('EpistemicProbeEngine requires either opts.db (DatabaseSync) or opts.store (BrainStore)');
    }
    this.db = resolvedDb;
    this.cmd = opts.cmd;
    this.selfUserId = (opts.selfUserId ?? '').trim();
    this.selfUserName = (opts.selfUserName ?? '').trim();
    this.selfEmail = (opts.selfEmail ?? '').trim();
    this.selfUserKey = (opts.selfUserKey ?? '').trim();
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.larkProfile = opts.larkProfile?.trim() || undefined;
    this.bytedCliBin = opts.bytedCliBin ?? 'bytedcli';
    this.gitBin = opts.gitBin ?? 'git';
    this.baseTtlMs = Math.max(1_000, opts.baseTtlMs ?? 30_000);
    this.maxTtlMs = Math.max(this.baseTtlMs, opts.maxTtlMs ?? 2 * 3_600_000);
    this.jitterRatio = Math.max(0, Math.min(0.25, opts.jitterRatio ?? 0.05));
    this.maxDailyL1Calls = Math.max(0, opts.maxDailyL1Calls ?? 50);
    this.classifyAmbiguousThread = opts.classifyAmbiguousThread;
    this.lookupP2pOrVcContact = opts.lookupP2pOrVcContact;
    this.now = opts.now ?? (() => Date.now());

    const maxConc = Math.max(1, opts.maxDomainConcurrency ?? 2);
    this.domainSemaphores = {
      'lark-cli': new AsyncSemaphore(maxConc),
      bytedcli: new AsyncSemaphore(maxConc),
      git: new AsyncSemaphore(maxConc),
    };

    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS v1_obligations (
        id TEXT PRIMARY KEY,
        clue_id TEXT,
        loop_id TEXT,
        session_key TEXT NOT NULL,
        predicate TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        actor_ref TEXT,
        trigger_msg_id TEXT,
        trigger_occurred_at INTEGER NOT NULL,
        outcome TEXT NOT NULL DEFAULT 'open',
        attention TEXT NOT NULL DEFAULT 'normal',
        evidence_grade TEXT,
        resolution_summary TEXT,
        manual_override_rev INTEGER NOT NULL DEFAULT 0,
        manual_attention TEXT,
        active_justifications_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_obligations_clue ON v1_obligations(clue_id);
      CREATE INDEX IF NOT EXISTS idx_v1_obligations_session_outcome ON v1_obligations(session_key, outcome);
      CREATE INDEX IF NOT EXISTS idx_v1_obligations_outcome_attention ON v1_obligations(outcome, attention);

      CREATE TABLE IF NOT EXISTS v1_obligation_inputs (
        obligation_id TEXT NOT NULL,
        clause_id TEXT NOT NULL,
        slot INTEGER NOT NULL,
        probe_id TEXT NOT NULL,
        expected_grade TEXT NOT NULL,
        test_json TEXT NOT NULL,
        PRIMARY KEY (obligation_id, clause_id, slot)
      );
      CREATE INDEX IF NOT EXISTS idx_v1_ob_inputs_probe ON v1_obligation_inputs(probe_id, obligation_id);

      CREATE TABLE IF NOT EXISTS v1_live_probes (
        id TEXT PRIMARY KEY,
        adapter TEXT NOT NULL,
        object_kind TEXT NOT NULL,
        object_key TEXT NOT NULL,
        selector_json TEXT NOT NULL DEFAULT '{}',
        cursor_json TEXT NOT NULL DEFAULT '{}',
        decision_fields_json TEXT NOT NULL DEFAULT '{}',
        fingerprint TEXT,
        coverage TEXT NOT NULL DEFAULT 'unknown',
        unchanged_streak INTEGER NOT NULL DEFAULT 0,
        last_ok_at INTEGER,
        valid_until INTEGER NOT NULL DEFAULT 0,
        next_due_at INTEGER NOT NULL DEFAULT 0,
        lease_until INTEGER NOT NULL DEFAULT 0,
        generation INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        UNIQUE(adapter, object_kind, object_key)
      );
      CREATE INDEX IF NOT EXISTS idx_v1_live_probes_due ON v1_live_probes(next_due_at, valid_until);

      CREATE TABLE IF NOT EXISTS v1_probe_receipts (
        id TEXT PRIMARY KEY,
        probe_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        observed_at INTEGER NOT NULL,
        coverage TEXT NOT NULL,
        decision_fields_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        external_ref TEXT,
        summary TEXT NOT NULL,
        error_class TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_v1_probe_receipts_probe ON v1_probe_receipts(probe_id, observed_at DESC);

      CREATE TABLE IF NOT EXISTS v1_epistemic_budget (
        day_key TEXT PRIMARY KEY,
        l1_calls INTEGER NOT NULL DEFAULT 0,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        l0_hits INTEGER NOT NULL DEFAULT 0,
        dedup_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
      );
    `);
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  setSelfIdentity(identity: {
    selfUserId?: string;
    selfUserName?: string;
    selfEmail?: string;
    selfUserKey?: string;
  }): void {
    if (identity.selfUserId !== undefined) this.selfUserId = identity.selfUserId.trim();
    if (identity.selfUserName !== undefined) this.selfUserName = identity.selfUserName.trim();
    if (identity.selfEmail !== undefined) this.selfEmail = identity.selfEmail.trim();
    if (identity.selfUserKey !== undefined) this.selfUserKey = identity.selfUserKey.trim();
  }

  private matchesSelfIdentity(idOrKey?: string | null, displayName?: string | null): boolean {
    const cleanId = (idOrKey ?? '').trim().toLowerCase();
    const cleanName = (displayName ?? '').trim().toLowerCase();
    const emailPrefix = this.selfEmail.includes('@')
      ? this.selfEmail.split('@')[0]!.toLowerCase()
      : '';

    if (cleanId) {
      if (this.selfUserId && cleanId === this.selfUserId.toLowerCase()) return true;
      if (this.selfUserKey && cleanId === this.selfUserKey.toLowerCase()) return true;
      if (this.selfEmail && cleanId === this.selfEmail.toLowerCase()) return true;
      if (emailPrefix && cleanId === emailPrefix) return true;
      if (this.selfUserName && cleanId === this.selfUserName.toLowerCase()) return true;
    }
    if (cleanName) {
      if (cleanName === '我' || cleanName === 'me' || cleanName === 'self') return true;
      if (this.selfUserName && cleanName === this.selfUserName.toLowerCase()) return true;
      if (emailPrefix && cleanName === emailPrefix) return true;
    }
    return false;
  }

  private withLarkProfile(args: string[]): string[] {
    if (!this.larkProfile) return args;
    return ['--profile', this.larkProfile, ...args];
  }

  private async runDomainCommand(
    domain: ProbeCliDomain,
    bin: string,
    args: string[],
    opts?: { cwd?: string; timeoutMs?: number },
  ): Promise<CommandResult> {
    if (!this.cmd) {
      return { code: 127, stdout: '', stderr: `${bin} runner not configured` };
    }
    return this.domainSemaphores[domain].run(() =>
      this.cmd!.run(bin, args, {
        cwd: opts?.cwd,
        timeoutMs: opts?.timeoutMs ?? 4_000,
      }),
    );
  }

  // ==========================================================================
  // 1. Automatic Obligation & Probe Extraction
  // ==========================================================================

  registerClueObligations(
    clue: ClueRecordV1,
    opts: RegisterClueObligationsOptions = {},
  ): EpistemicObligationRecord[] {
    const nowMs = opts.nowMs ?? this.now();
    const triggerMsg =
      clue.messages.find((m) => m.msgId === clue.triggerMsgId) ??
      clue.messages.find((m) => m.senderRole === 'peer' || m.senderRole === 'bot');
    const triggerOccurredAt = triggerMsg?.occurredAt ?? clue.createdAt ?? nowMs;
    const triggerText = triggerMsg?.text ?? clue.summary ?? '';

    this.clueSummaryById.set(clue.id, clue.summary || triggerText);
    this.clueTriggerTextById.set(clue.id, triggerText);
    this.clueSessionTitleById.set(clue.id, clue.sessionTitle || clue.sessionKey);

    // Seed existing timeline messages from the Clue record into the local session ledger
    this.ingestClueTimelineMessages(clue);

    const combinedInspectionText = [
      clue.bugTicketUrl ?? '',
      triggerText,
      clue.summary ?? '',
      ...clue.messages
        .filter((m) => m.msgId === clue.triggerMsgId || m.occurredAt <= triggerOccurredAt + 1_000)
        .map((m) => m.text),
    ]
      .filter(Boolean)
      .join('\n');

    const meegoUrls = this.extractMeegoUrls(combinedInspectionText, clue.bugTicketUrl);
    const codebaseMrs = this.extractCodebaseMrs(combinedInspectionText, opts.defaultRepo);
    const approvalCodes = this.extractApprovalInstanceCodes(
      combinedInspectionText,
      opts.approvalInstanceCode,
    );
    const hasExternalArtifact =
      meegoUrls.length > 0 ||
      codebaseMrs.length > 0 ||
      approvalCodes.length > 0 ||
      Boolean(opts.gitRef);

    const createdIds: string[] = [];

    // Register primary IM message probe (and optional thread / p2p-contact probes) when trigger message exists
    let imProbe: LiveProbeRecord | null = null;
    if (clue.triggerMsgId || !hasExternalArtifact) {
      const msgKey = clue.triggerMsgId || `${clue.sessionKey}#${clue.id}`;
      const isOmMsg = msgKey.startsWith('om_');
      imProbe = this.upsertProbe({
        adapter: 'lark_im_message',
        objectKind: isOmMsg ? 'message' : 'local_message',
        objectKey: msgKey,
        selector: {
          messageId: msgKey,
          sessionKey: clue.sessionKey,
          chatType: clue.chatType,
          threadId: clue.threadId ?? null,
          triggerOccurredAt,
          triggerSenderId: clue.triggerSenderId ?? null,
          triggerSenderName: clue.triggerSenderName,
        },
      });
    }

    let threadProbe: LiveProbeRecord | null = null;
    if (
      clue.threadId &&
      (clue.threadId.startsWith('omt_') ||
        (clue.threadId.startsWith('om_') && clue.threadId !== clue.triggerMsgId))
    ) {
      threadProbe = this.upsertProbe({
        adapter: 'lark_thread',
        objectKind: 'thread',
        objectKey: clue.threadId,
        selector: {
          threadId: clue.threadId,
          sessionKey: clue.sessionKey,
          triggerOccurredAt,
        },
      });
    }

    let p2pContactProbe: LiveProbeRecord | null = null;
    const senderRef = (clue.triggerSenderId || clue.triggerSenderName || '').trim();
    if (clue.chatType !== 'p2p' && senderRef) {
      p2pContactProbe = this.upsertProbe({
        adapter: 'lark_p2p_contact',
        objectKind: 'contact_window',
        objectKey: `${clue.sessionKey}|${senderRef}|${clue.triggerMsgId || clue.id}`,
        selector: {
          sessionKey: clue.sessionKey,
          senderId: clue.triggerSenderId ?? null,
          senderName: clue.triggerSenderName ?? null,
          windowStartMs: triggerOccurredAt - 5 * 60_000,
          windowEndMs: triggerOccurredAt + 60 * 60_000,
        },
      });
    }

    // A) Conversational Obligation (`ack` when paired with external ticket/MR/approval or casual_confirm; else `reply`)
    if (imProbe && (clue.triggerMsgId || !hasExternalArtifact)) {
      const convPredicate: ObligationPredicate =
        hasExternalArtifact || clue.category === 'casual_confirm' ? 'ack' : 'reply';
      const convTarget = clue.triggerMsgId || clue.sessionKey;
      const convObId = this.upsertObligation({
        clueId: clue.id,
        loopId: null,
        sessionKey: clue.sessionKey,
        predicate: convPredicate,
        targetRef: convTarget,
        actorRef: senderRef || null,
        triggerMsgId: clue.triggerMsgId || null,
        triggerOccurredAt,
        nowMs,
      });
      createdIds.push(convObId);

      const convClauses: Array<{
        clauseId: string;
        slot: number;
        probeId: string;
        expectedGrade: 'strong' | 'weak';
        test: ObligationInputTestSpec;
      }> = [
        {
          clauseId: 'strong_self_reply',
          slot: 0,
          probeId: imProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'self_replied_in_topic',
            sessionKey: clue.sessionKey,
            triggerMsgId: clue.triggerMsgId || convTarget,
            triggerOccurredAt,
            ...(clue.threadId ? { threadId: clue.threadId } : {}),
            summary: '本人已在会话/话题中直接回复该事项',
          },
        },
        {
          clauseId: 'strong_self_reaction',
          slot: 0,
          probeId: imProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'self_ack_reaction',
            emojis: [...ACKNOWLEDGING_EMOJIS],
            summary: '本人已在飞书对原消息点表态确认',
          },
        },
        {
          clauseId: 'weak_peer_resolved',
          slot: 0,
          probeId: imProbe.id,
          expectedGrade: 'weak',
          test: {
            op: 'peer_resolved',
            summary: '群内/线程内已有同事给出实质性解决回复',
          },
        },
      ];

      if (threadProbe) {
        convClauses.push(
          {
            clauseId: 'strong_thread_self_reply',
            slot: 0,
            probeId: threadProbe.id,
            expectedGrade: 'strong',
            test: {
              op: 'eq',
              field: 'selfReplied',
              value: true,
              summary: '本人已在该飞书话题（Thread）内回复',
            },
          },
          {
            clauseId: 'weak_thread_peer_resolved',
            slot: 0,
            probeId: threadProbe.id,
            expectedGrade: 'weak',
            test: {
              op: 'peer_resolved',
              summary: '话题（Thread）内已有同事跟进解决',
            },
          },
        );
      }

      if (p2pContactProbe) {
        // Conjunctive AND clause (same `clauseId`, slot 0 + slot 1):
        // self read message AND contacted sender in P2P DM / VC meeting within [-5m, +60m]
        convClauses.push(
          {
            clauseId: 'weak_read_and_p2p_contact',
            slot: 0,
            probeId: imProbe.id,
            expectedGrade: 'weak',
            test: {
              op: 'eq',
              field: 'selfRead',
              value: true,
              summary: '本人已读原群消息',
            },
          },
          {
            clauseId: 'weak_read_and_p2p_contact',
            slot: 1,
            probeId: p2pContactProbe.id,
            expectedGrade: 'weak',
            test: {
              op: 'eq',
              field: 'contactedWithinWindow',
              value: true,
              summary: '本人在 [-5m, +60m] 窗口内已与发送者私聊或同会沟通',
            },
          },
        );
      }

      this.replaceObligationInputs(convObId, convClauses);
    }

    // B) Meego Bug / Workitem Obligations (`resolve_bug`)
    for (const meegoUrl of meegoUrls) {
      const meegoProbe = this.upsertProbe({
        adapter: 'meego_workitem',
        objectKind: 'workitem',
        objectKey: meegoUrl,
        selector: { url: meegoUrl, clueId: clue.id },
      });
      const bugObId = this.upsertObligation({
        clueId: clue.id,
        loopId: null,
        sessionKey: clue.sessionKey,
        predicate: 'resolve_bug',
        targetRef: meegoUrl,
        actorRef: senderRef || null,
        triggerMsgId: clue.triggerMsgId || null,
        triggerOccurredAt,
        nowMs,
      });
      createdIds.push(bugObId);

      this.replaceObligationInputs(bugObId, [
        {
          clauseId: 'strong_meego_closed',
          slot: 0,
          probeId: meegoProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'eq',
            field: 'isTerminalClosed',
            value: true,
            summary: 'Meego 缺陷/工单已关闭或解决',
          },
        },
        {
          clauseId: 'strong_meego_reassigned',
          slot: 0,
          probeId: meegoProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'eq',
            field: 'assigneeChangedAwayFromSelf',
            value: true,
            summary: 'Meego 工单当前经办人已转交他人',
          },
        },
      ]);
    }

    // C) Codebase MR Obligations (`review_mr`)
    for (const mr of codebaseMrs) {
      const mrProbe = this.upsertProbe({
        adapter: 'codebase_mr',
        objectKind: 'merge_request',
        objectKey: mr.objectKey,
        selector: {
          repo: mr.repo,
          mrId: mr.mrId,
          url: mr.url ?? null,
        },
      });
      const mrObId = this.upsertObligation({
        clueId: clue.id,
        loopId: null,
        sessionKey: clue.sessionKey,
        predicate: 'review_mr',
        targetRef: mr.url ?? mr.objectKey,
        actorRef: senderRef || null,
        triggerMsgId: clue.triggerMsgId || null,
        triggerOccurredAt,
        nowMs,
      });
      createdIds.push(mrObId);

      this.replaceObligationInputs(mrObId, [
        {
          clauseId: 'strong_mr_merged_or_closed',
          slot: 0,
          probeId: mrProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'eq',
            field: 'isMergedOrClosed',
            value: true,
            summary: 'Codebase MR 已合入或关闭',
          },
        },
        {
          clauseId: 'strong_mr_self_approved',
          slot: 0,
          probeId: mrProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'eq',
            field: 'selfApproved',
            value: true,
            summary: '本人已完成该 Codebase MR 评审通过',
          },
        },
      ]);
    }

    // D) Lark Approval Obligations (`approve`)
    for (const instanceCode of approvalCodes) {
      const approvalProbe = this.upsertProbe({
        adapter: 'lark_approval',
        objectKind: 'approval_instance',
        objectKey: instanceCode,
        selector: { instanceCode },
      });
      const appObId = this.upsertObligation({
        clueId: clue.id,
        loopId: null,
        sessionKey: clue.sessionKey,
        predicate: 'approve',
        targetRef: instanceCode,
        actorRef: senderRef || null,
        triggerMsgId: clue.triggerMsgId || null,
        triggerOccurredAt,
        nowMs,
      });
      createdIds.push(appObId);

      this.replaceObligationInputs(appObId, [
        {
          clauseId: 'strong_approval_settled',
          slot: 0,
          probeId: approvalProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'eq',
            field: 'isSettledForSelf',
            value: true,
            summary: '飞书审批单本人节点已处理（通过/拒绝/转交）或单据已结案',
          },
        },
      ]);
    }

    // E) Git Ref Commitment Obligation (`deliver_commitment`)
    if (opts.gitRef) {
      const targetBranch = opts.gitRef.targetBranch ?? 'HEAD';
      const gitKey = `${opts.gitRef.repoPath}|${opts.gitRef.commitSha}->${targetBranch}`;
      const gitProbe = this.upsertProbe({
        adapter: 'git_ref',
        objectKind: 'git_ancestry',
        objectKey: gitKey,
        selector: {
          repoPath: opts.gitRef.repoPath,
          commitSha: opts.gitRef.commitSha,
          targetBranch,
        },
      });
      const gitObId = this.upsertObligation({
        clueId: clue.id,
        loopId: null,
        sessionKey: clue.sessionKey,
        predicate: 'deliver_commitment',
        targetRef: gitKey,
        actorRef: senderRef || null,
        triggerMsgId: clue.triggerMsgId || null,
        triggerOccurredAt,
        nowMs,
      });
      createdIds.push(gitObId);

      this.replaceObligationInputs(gitObId, [
        {
          clauseId: 'strong_git_landed',
          slot: 0,
          probeId: gitProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'eq',
            field: 'isAncestorOrLanded',
            value: true,
            summary: '承诺交付的代码提交已合入目标分支',
          },
        },
      ]);
    }

    // Sync local timeline evidence onto IM probe immediately if messages already exist
    if (imProbe) {
      this.syncLocalEvidenceToImProbe(imProbe, nowMs);
    }

    for (const obId of createdIds) {
      this.recomputeObligationTruth(obId, nowMs);
    }

    return createdIds
      .map((id) => this.getObligation(id))
      .filter((o): o is EpistemicObligationRecord => o !== null);
  }

  registerLoopObligation(
    loop: BrainOpenLoop,
    opts: {
      clueId?: string;
      repoPath?: string;
      commitSha?: string;
      targetBranch?: string;
      nowMs?: number;
    } = {},
  ): EpistemicObligationRecord {
    const nowMs = opts.nowMs ?? this.now();
    const predicate: ObligationPredicate =
      loop.kind === 'meego_due'
        ? 'resolve_bug'
        : loop.kind === 'mr_review_or_ci'
          ? 'review_mr'
          : loop.kind === 'reply_owed_by_me'
            ? 'reply'
            : 'deliver_commitment';
    const targetRef =
      opts.repoPath && opts.commitSha
        ? `${opts.repoPath}|${opts.commitSha}->${opts.targetBranch ?? 'HEAD'}`
        : loop.sourceEvidenceId || loop.id;

    const obId = this.upsertObligation({
      clueId: opts.clueId ?? null,
      loopId: loop.id,
      sessionKey: loop.channelKey,
      predicate,
      targetRef,
      actorRef: loop.counterpartyId ?? loop.counterpartyName ?? null,
      triggerMsgId: loop.sourceEvidenceId ?? null,
      triggerOccurredAt: loop.openedAt,
      nowMs,
    });

    if (opts.repoPath && opts.commitSha) {
      const gitProbe = this.upsertProbe({
        adapter: 'git_ref',
        objectKind: 'git_ancestry',
        objectKey: targetRef,
        selector: {
          repoPath: opts.repoPath,
          commitSha: opts.commitSha,
          targetBranch: opts.targetBranch ?? 'HEAD',
        },
      });
      this.replaceObligationInputs(obId, [
        {
          clauseId: 'strong_git_landed',
          slot: 0,
          probeId: gitProbe.id,
          expectedGrade: 'strong',
          test: {
            op: 'eq',
            field: 'isAncestorOrLanded',
            value: true,
            summary: '代码提交已合入目标分支',
          },
        },
      ]);
    }

    this.recomputeObligationTruth(obId, nowMs);
    return this.getObligation(obId)!;
  }

  // ==========================================================================
  // 2. Local Real-Time Session & Contact Signals (0 Subprocess Latency)
  // ==========================================================================

  private ingestClueTimelineMessages(clue: ClueRecordV1): void {
    for (const m of clue.messages) {
      this.putSessionMessage({
        msgId: m.msgId,
        sessionKey: clue.sessionKey,
        senderId: m.senderId,
        senderName: m.senderName,
        isSelf: m.senderRole === 'self' || (m.senderRole === 'twin_delegated' && !m.recalled),
        isBot: m.senderRole === 'bot',
        text: m.text,
        occurredAt: m.occurredAt,
        replyToMsgId: m.replyToMsgId,
        threadId: clue.threadId,
      });
    }
  }

  private putSessionMessage(entry: LocalSessionMessageEntry): void {
    if (!entry.msgId || !entry.sessionKey) return;
    let bucket = this.sessionMessages.get(entry.sessionKey);
    if (!bucket) {
      bucket = new Map();
      this.sessionMessages.set(entry.sessionKey, bucket);
    }
    bucket.set(entry.msgId, entry);
  }

  /**
   * Records a live inbound/outbound chat message locally and re-evaluates affected obligations
   * in the session while enforcing strict P2P multi-topic isolation!
   */
  recordLocalMessage(msg: {
    sessionKey: string;
    msgId: string;
    senderId?: string;
    senderName?: string;
    isSelf: boolean;
    isBot?: boolean;
    text: string;
    occurredAt: number;
    replyToMsgId?: string;
    threadId?: string;
    nowMs?: number;
  }): EpistemicObligationRecord[] {
    const nowMs = msg.nowMs ?? this.now();
    this.putSessionMessage({
      msgId: msg.msgId,
      sessionKey: msg.sessionKey,
      senderId: msg.senderId,
      senderName: msg.senderName,
      isSelf: msg.isSelf,
      isBot: Boolean(msg.isBot),
      text: msg.text,
      occurredAt: msg.occurredAt,
      replyToMsgId: msg.replyToMsgId,
      threadId: msg.threadId,
    });

    const sessionObs = this.listObligationsForSession(msg.sessionKey);
    const touchedProbes = new Set<string>();
    for (const ob of sessionObs) {
      const inputs = this.getObligationInputs(ob.id);
      for (const inp of inputs) {
        const probe = this.getProbe(inp.probeId);
        if (probe && probe.adapter === 'lark_im_message' && !touchedProbes.has(probe.id)) {
          touchedProbes.add(probe.id);
          this.syncLocalEvidenceToImProbe(probe, nowMs);
        }
      }
    }

    const updated: EpistemicObligationRecord[] = [];
    for (const ob of sessionObs) {
      updated.push(this.recomputeObligationTruth(ob.id, nowMs));
    }
    return updated;
  }

  recordContactInteraction(info: {
    counterpartyId?: string;
    counterpartyName?: string;
    channel: 'p2p_dm' | 'vc_meeting';
    occurredAt: number;
    evidenceRef?: string;
  }): void {
    this.contactInteractions.push(info);
  }

  private syncLocalEvidenceToImProbe(probe: LiveProbeRecord, nowMs: number): void {
    const sessionKey = typeof probe.selector.sessionKey === 'string' ? probe.selector.sessionKey : '';
    const triggerMsgId = probe.objectKey;
    const triggerOccurredAt = Number(probe.selector.triggerOccurredAt ?? 0);
    const bucket = sessionKey ? this.sessionMessages.get(sessionKey) : undefined;
    if (!bucket || bucket.size === 0) return;

    const prev = probe.decisionFields;
    const anchoredSet = new Set<string>(
      Array.isArray(prev.anchoredSelfReplyIds) ? (prev.anchoredSelfReplyIds as string[]) : [],
    );
    const unquotedMap = new Map<string, number>();
    if (Array.isArray(prev.unquotedSelfRepliesAfter)) {
      for (const item of prev.unquotedSelfRepliesAfter as Array<{ msgId?: string; occurredAt?: number }>) {
        if (item?.msgId && typeof item.occurredAt === 'number') {
          unquotedMap.set(item.msgId, item.occurredAt);
        }
      }
    }
    const peerMap = new Map<
      string,
      { msgId: string; senderId: string; senderName: string; textHash: string; resolvedByRule: boolean }
    >();
    if (Array.isArray(prev.peerSubstantiveReplies)) {
      for (const p of prev.peerSubstantiveReplies as Array<{
        msgId: string;
        senderId: string;
        senderName: string;
        textHash: string;
        resolvedByRule: boolean;
      }>) {
        if (p?.msgId) peerMap.set(p.msgId, p);
      }
    }

    const probeThreadId =
      typeof probe.selector.threadId === 'string' && probe.selector.threadId
        ? probe.selector.threadId
        : undefined;

    let peerResolvedL0 = Boolean(prev.peerResolvedL0);
    let latestPeerReplyMsgId =
      typeof prev.latestPeerReplyMsgId === 'string' ? prev.latestPeerReplyMsgId : null;
    let latestPeerTs = 0;

    for (const m of bucket.values()) {
      if (m.msgId === triggerMsgId) continue;
      if (m.occurredAt < triggerOccurredAt) continue;
      const clean = m.text.trim();
      if (!clean) continue;

      if (m.isSelf) {
        if (m.occurredAt <= triggerOccurredAt) continue;
        const explicitlyAnchored =
          m.replyToMsgId === triggerMsgId ||
          Boolean(probeThreadId && m.threadId === probeThreadId);
        if (explicitlyAnchored) {
          anchoredSet.add(m.msgId);
        } else if (!m.replyToMsgId && !m.threadId && m.occurredAt > triggerOccurredAt) {
          // Unquoted chat-level self message: stored separately so JTMS enforces multi-topic isolation!
          unquotedMap.set(m.msgId, m.occurredAt);
        }
      } else if (!m.isBot && !PURE_TRIVIAL_ACK_TEXT_RE.test(clean)) {
        const belongsToTriggerThread =
          m.replyToMsgId === triggerMsgId ||
          Boolean(probeThreadId && m.threadId === probeThreadId);
        if (belongsToTriggerThread) {
          const resolvedByRule = PEER_EXPLICIT_RESOLVED_RE.test(clean);
          if (resolvedByRule) peerResolvedL0 = true;
          peerMap.set(m.msgId, {
            msgId: m.msgId,
            senderId: m.senderId ?? '',
            senderName: m.senderName ?? '',
            textHash: shortStableHash(clean),
            resolvedByRule,
          });
          if (m.occurredAt >= latestPeerTs) {
            latestPeerTs = m.occurredAt;
            latestPeerReplyMsgId = m.msgId;
          }
        }
      }
    }

    if (anchoredSet.size === 0 && unquotedMap.size === 0 && peerMap.size === 0) {
      return;
    }

    const nextFields: Record<string, unknown> = {
      deleted: Boolean(prev.deleted),
      selfRead: Boolean(prev.selfRead) || anchoredSet.size > 0,
      selfAckEmojis: Array.isArray(prev.selfAckEmojis) ? [...(prev.selfAckEmojis as string[])].sort() : [],
      anchoredSelfReplyIds: [...anchoredSet].sort(),
      unquotedSelfRepliesAfter: [...unquotedMap.entries()]
        .map(([msgId, occurredAt]) => ({ msgId, occurredAt }))
        .sort((a, b) => a.occurredAt - b.occurredAt || a.msgId.localeCompare(b.msgId)),
      peerSubstantiveReplies: [...peerMap.values()].sort((a, b) => a.msgId.localeCompare(b.msgId)),
      latestPeerReplyMsgId,
      peerResolvedL0,
      peerResolvedL1Verdict: prev.peerResolvedL1Verdict ?? null,
    };

    const leased = this.leaseProbe(probe.id, nowMs, 5_000);
    if (leased) {
      this.commitProbeObservation(
        probe.id,
        leased.generation,
        {
          coverage: probe.coverage === 'complete' ? 'complete' : 'partial',
          decisionFields: nextFields,
          externalRef: triggerMsgId,
          summary: this.describeImDecisionFields(triggerMsgId, nextFields),
          localOnly: true,
        },
        nowMs,
      );
    }
  }

  // ==========================================================================
  // 3. Probe Leasing, Generation Fencing & Canonical Fingerprint Short-Circuit
  // ==========================================================================

  leaseProbe(probeId: string, nowMs = this.now(), leaseDurationMs = 5_000): LiveProbeRecord | null {
    const cur = this.getProbe(probeId);
    if (!cur) return null;
    const nextGen = cur.generation + 1;
    const leaseUntil = nowMs + leaseDurationMs;
    this.stmt(
        `UPDATE v1_live_probes
         SET generation = ?, lease_until = ?
         WHERE id = ?`,
      )
      .run(nextGen, leaseUntil, probeId);
    return this.getProbe(probeId);
  }

  /**
   * Commits an external probe observation with strict generation fencing + SHA-256
   * canonical fingerprint short-circuiting and exponential TTL backoff (`base * 2^min(streak,3)` <= 2h).
   */
  commitProbeObservation(
    probeId: string,
    claimedGeneration: number,
    obs: ProbeObservationInput,
    nowMs = this.now(),
  ): {
    committed: boolean;
    staleIgnored: boolean;
    fingerprintChanged: boolean;
    affectedObligations: EpistemicObligationRecord[];
  } {
    const current = this.getProbe(probeId);
    if (!current) {
      return {
        committed: false,
        staleIgnored: false,
        fingerprintChanged: false,
        affectedObligations: [],
      };
    }

    // Generation fencing: discard out-of-order responses from superseded leases!
    if (current.generation !== claimedGeneration) {
      return {
        committed: false,
        staleIgnored: true,
        fingerprintChanged: false,
        affectedObligations: [],
      };
    }

    const sanitizedFields = stripVolatileFields(obs.decisionFields) as Record<string, unknown>;
    const nextFingerprint = computeCanonicalFingerprint(current.adapter, sanitizedFields);
    const mergedCursor = obs.cursorPatch
      ? { ...current.cursor, ...obs.cursorPatch }
      : current.cursor;

    if (obs.errorClass) {
      const nextFailCount = current.failCount + 1;
      const retryBackoffMs = Math.min(10 * 60_000, 5_000 * Math.pow(2, Math.min(nextFailCount, 4)));
      this.stmt(
          `UPDATE v1_live_probes
           SET cursor_json = ?,
               lease_until = 0,
               fail_count = ?,
               last_error = ?,
               next_due_at = ?
           WHERE id = ? AND generation = ?`,
        )
        .run(
          JSON.stringify(mergedCursor),
          nextFailCount,
          obs.summary.slice(0, 240),
          nowMs + retryBackoffMs,
          probeId,
          claimedGeneration,
        );

      this.appendReceipt({
        probeId,
        generation: claimedGeneration,
        observedAt: nowMs,
        coverage: obs.coverage,
        decisionFields: current.decisionFields,
        fingerprint: current.fingerprint ?? nextFingerprint,
        externalRef: obs.externalRef ?? current.objectKey,
        summary: obs.summary,
        errorClass: obs.errorClass,
      });

      return {
        committed: true,
        staleIgnored: false,
        fingerprintChanged: false,
        affectedObligations: [],
      };
    }

    const fingerprintUnchanged = current.fingerprint !== null && current.fingerprint === nextFingerprint;
    const isLocalOnly = obs.localOnly === true;
    const nextStreak = isLocalOnly
      ? current.unchangedStreak
      : fingerprintUnchanged
        ? current.unchangedStreak + 1
        : 0;
    const validUntil = isLocalOnly
      ? current.validUntil
      : this.computeNextValidUntil(nowMs, nextStreak, nextFingerprint);
    const nextLastOkAt = isLocalOnly ? current.lastOkAt : nowMs;

    this.stmt(
        `UPDATE v1_live_probes
         SET cursor_json = ?,
             decision_fields_json = ?,
             fingerprint = ?,
             coverage = ?,
             unchanged_streak = ?,
             last_ok_at = ?,
             valid_until = ?,
             next_due_at = ?,
             lease_until = 0,
             fail_count = 0,
             last_error = NULL
         WHERE id = ? AND generation = ?`,
      )
      .run(
        JSON.stringify(mergedCursor),
        canonicalizeJson(sanitizedFields),
        nextFingerprint,
        obs.coverage,
        nextStreak,
        nextLastOkAt,
        validUntil,
        validUntil,
        probeId,
        claimedGeneration,
      );

    // Record immutable audit receipt on initial read or any state transition
    if (!fingerprintUnchanged) {
      this.appendReceipt({
        probeId,
        generation: claimedGeneration,
        observedAt: nowMs,
        coverage: obs.coverage,
        decisionFields: sanitizedFields,
        fingerprint: nextFingerprint,
        externalRef: obs.externalRef ?? current.objectKey,
        summary: obs.summary,
        errorClass: null,
      });
    }

    // Reverse-index wake-up: only re-evaluate obligations subscribed to this probe!
    // When fingerprint is unchanged and obligation was already evaluated on this fingerprint, 0 work / 0 L1 calls!
    const subscribedObligationIds = this.getSubscribedObligationIds(probeId);
    const affectedObligations: EpistemicObligationRecord[] = [];
    if (!fingerprintUnchanged) {
      for (const obId of subscribedObligationIds) {
        affectedObligations.push(this.recomputeObligationTruth(obId, nowMs));
      }
    }

    return {
      committed: true,
      staleIgnored: false,
      fingerprintChanged: !fingerprintUnchanged,
      affectedObligations,
    };
  }

  private computeNextValidUntil(nowMs: number, unchangedStreak: number, fingerprint: string): number {
    const exp = Math.pow(2, Math.min(Math.max(0, unchangedStreak), 3));
    const base = Math.min(this.maxTtlMs, this.baseTtlMs * exp);
    // Deterministic positive bounded jitter in [0, jitterRatio] derived from fingerprint byte so backoff strictly grows
    const hashByte = Number.parseInt(fingerprint.slice(-2), 16);
    const unit = Number.isFinite(hashByte) ? hashByte / 255 : 0;
    const withJitter = Math.round(base * (1 + this.jitterRatio * unit));
    return nowMs + Math.min(this.maxTtlMs, withJitter);
  }

  private appendReceipt(input: {
    probeId: string;
    generation: number;
    observedAt: number;
    coverage: ProbeCoverage;
    decisionFields: Record<string, unknown>;
    fingerprint: string;
    externalRef: string | null;
    summary: string;
    errorClass: string | null;
  }): void {
    const id = `rcpt_${randomUUID().slice(0, 12)}`;
    this.stmt(
        `INSERT INTO v1_probe_receipts (
          id, probe_id, generation, observed_at, coverage, decision_fields_json,
          fingerprint, external_ref, summary, error_class
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.probeId,
        input.generation,
        input.observedAt,
        input.coverage,
        canonicalizeJson(input.decisionFields),
        input.fingerprint,
        input.externalRef,
        input.summary,
        input.errorClass,
      );
  }

  // ==========================================================================
  // 4. DNF Truth-Maintenance Evaluation & Reversible Re-Opening
  // ==========================================================================

  recomputeObligationTruth(obligationId: string, nowMs = this.now()): EpistemicObligationRecord {
    const ob = this.getObligation(obligationId);
    if (!ob) {
      throw new Error(`Obligation not found: ${obligationId}`);
    }

    // Respect explicit manual permanent dismissal
    if (ob.manualAttention === 'dismissed') {
      return ob;
    }

    const inputs = this.getObligationInputs(obligationId);
    const byClause = new Map<string, ObligationInputRecord[]>();
    for (const slot of inputs) {
      let arr = byClause.get(slot.clauseId);
      if (!arr) {
        arr = [];
        byClause.set(slot.clauseId, arr);
      }
      arr.push(slot);
    }

    const strongJustifications: ActiveJustificationItem[] = [];
    const weakJustifications: ActiveJustificationItem[] = [];

    for (const [clauseId, slots] of byClause.entries()) {
      slots.sort((a, b) => a.slot - b.slot);
      let allSatisfied = slots.length > 0;
      let clauseGrade: 'strong' | 'weak' = 'strong';
      const probeIds: string[] = [];
      const fingerprints: string[] = [];
      const summaries: string[] = [];

      for (const s of slots) {
        if (s.expectedGrade === 'weak') {
          clauseGrade = 'weak';
        }
        const probe = this.getProbe(s.probeId);
        if (!probe || probe.fingerprint === null) {
          allSatisfied = false;
          break;
        }
        const evalRes = this.evaluateSlotTest(ob, probe, s.test);
        if (!evalRes.matched) {
          allSatisfied = false;
          break;
        }
        // Safety invariant: L1 model output can NEVER elevate a clause to 'strong'
        if (evalRes.forcedWeak) {
          clauseGrade = 'weak';
        }
        probeIds.push(probe.id);
        fingerprints.push(`${probe.id}:${probe.fingerprint}`);
        summaries.push(evalRes.summary);
      }

      if (allSatisfied) {
        const item: ActiveJustificationItem = {
          clauseId,
          grade: clauseGrade,
          probeIds,
          fingerprints,
          summary: summaries.join(' + '),
        };
        if (clauseGrade === 'strong') {
          strongJustifications.push(item);
        } else {
          weakJustifications.push(item);
        }
      }
    }

    let nextOutcome: ObligationOutcome = 'open';
    let nextAttention: ObligationAttention = 'normal';
    let nextGrade: EvidenceGrade = 'insufficient';
    let nextSummary: string | null = null;
    let nextManualAttention: string | null = ob.manualAttention;
    const activeJustifications = [...strongJustifications, ...weakJustifications];

    if (strongJustifications.length > 0) {
      nextOutcome = 'fulfilled';
      nextAttention = 'dismissed';
      nextGrade = 'strong';
      nextSummary = strongJustifications.map((j) => j.summary).join('；');
    } else if (weakJustifications.length > 0) {
      nextOutcome = 'open';
      nextGrade = 'weak';
      const currentWeakSig = this.computeWeakSignature(weakJustifications);
      const blockedSig =
        ob.manualOverrideRev > 0 && ob.manualAttention?.startsWith('normal@')
          ? ob.manualAttention.slice('normal@'.length)
          : null;

      if (blockedSig !== null && blockedSig === currentWeakSig) {
        // User explicitly clicked `[恢复待办]` (`restoreFoldedObligation`), and no newer weak evidence arrived!
        nextAttention = 'normal';
        nextSummary = weakJustifications.map((j) => j.summary).join('；');
      } else {
        // Either never manually overridden, or newer weak evidence (new fingerprint!) arrived after restore
        nextAttention = 'folded';
        nextSummary = weakJustifications.map((j) => j.summary).join('；');
        if (blockedSig !== null && blockedSig !== currentWeakSig) {
          nextManualAttention = null;
        }
      }
    } else {
      // Zero active justifications: reversible truth-maintenance automatically re-opens!
      nextOutcome = 'open';
      nextAttention = 'normal';
      nextGrade = 'insufficient';
      nextSummary = null;
    }

    const nextJustificationsJson = JSON.stringify(activeJustifications);
    const statusTransitioned =
      ob.outcome !== nextOutcome ||
      ob.attention !== nextAttention ||
      ob.evidenceGrade !== nextGrade;
    const stateUnchanged =
      !statusTransitioned &&
      ob.resolutionSummary === nextSummary &&
      ob.manualAttention === nextManualAttention &&
      JSON.stringify(ob.activeJustifications) === nextJustificationsJson;

    if (stateUnchanged) {
      return ob;
    }

    const nextUpdatedAt = statusTransitioned ? nowMs : ob.updatedAt;

    this.stmt(
        `UPDATE v1_obligations
         SET outcome = ?,
             attention = ?,
             evidence_grade = ?,
             resolution_summary = ?,
             manual_attention = ?,
             active_justifications_json = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextOutcome,
        nextAttention,
        nextGrade,
        nextSummary,
        nextManualAttention,
        nextJustificationsJson,
        nextUpdatedAt,
        obligationId,
      );

    return this.getObligation(obligationId)!;
  }

  private computeWeakSignature(weakJustifications: ActiveJustificationItem[]): string {
    return weakJustifications
      .flatMap((j) => j.fingerprints)
      .sort()
      .join('|');
  }

  private evaluateSlotTest(
    ob: EpistemicObligationRecord,
    probe: LiveProbeRecord,
    test: ObligationInputTestSpec,
  ): { matched: boolean; summary: string; forcedWeak?: boolean } {
    const fields = probe.decisionFields;

    switch (test.op) {
      case 'eq': {
        const actual = fields[test.field];
        const matched = actual === test.value;
        return {
          matched,
          summary: test.summary ?? `${test.field}=${String(actual)}`,
        };
      }

      case 'in': {
        const actual = fields[test.field];
        const matched = test.values.includes(actual as string | number | boolean);
        return {
          matched,
          summary: test.summary ?? `${test.field} in [${test.values.join(',')}]`,
        };
      }

      case 'non_empty_intersection': {
        const actual = Array.isArray(fields[test.field]) ? (fields[test.field] as string[]) : [];
        const allowed = new Set(test.values.map((v) => v.toUpperCase()));
        const hits = actual.filter((v) => allowed.has(String(v).toUpperCase()));
        return {
          matched: hits.length > 0,
          summary: test.summary ?? `命中 ${hits.join(', ')}`,
        };
      }

      case 'self_ack_reaction': {
        const actual = Array.isArray(fields.selfAckEmojis) ? (fields.selfAckEmojis as string[]) : [];
        const allowed = new Set(test.emojis.map((e) => e.toUpperCase()));
        const hits = actual.filter((e) => allowed.has(String(e).toUpperCase()));
        return {
          matched: hits.length > 0,
          summary:
            hits.length > 0
              ? `本人在飞书对原消息点了 [${hits.join(', ')}] 表态`
              : test.summary ?? '本人表态确认',
        };
      }

      case 'self_replied_in_topic': {
        // 1. Explicit quote/thread anchor (`replyToMsgId === triggerMsgId` or inside mget `thread_replies`)
        const anchoredIds = Array.isArray(fields.anchoredSelfReplyIds)
          ? (fields.anchoredSelfReplyIds as string[])
          : [];
        if (anchoredIds.length > 0) {
          return {
            matched: true,
            summary: `本人已针对原消息（${test.triggerMsgId}）直接回复`,
          };
        }

        // 2. Unquoted self reply in same session: ONLY valid in an unambiguous single-topic window!
        //    If another distinct trigger topic is concurrently open in the same session during
        //    `[triggerOccurredAt, reply.occurredAt]`, replying to Topic B NEVER closes Topic A!
        const unquoted = Array.isArray(fields.unquotedSelfRepliesAfter)
          ? (fields.unquotedSelfRepliesAfter as Array<{ msgId: string; occurredAt: number }>)
          : [];
        for (const reply of unquoted) {
          if (reply.occurredAt <= test.triggerOccurredAt) continue;
          if (this.isUnambiguousSingleTopicWindow(ob, reply.occurredAt)) {
            return {
              matched: true,
              summary: '本人已在当前单话题窗口内亲自回复',
            };
          }
        }
        return { matched: false, summary: test.summary ?? '本人尚未针对该话题回复' };
      }

      case 'peer_resolved': {
        if (fields.peerResolvedL0 === true) {
          return {
            matched: true,
            summary: '群内/线程内同事已明确回复解决结论（L0 规则命中）',
            forcedWeak: true,
          };
        }
        if (fields.peerResolvedL1Verdict === 'peer_resolved_weak') {
          const reason =
            typeof fields.peerResolvedL1Reason === 'string' && fields.peerResolvedL1Reason
              ? fields.peerResolvedL1Reason
              : 'L1 轻量判别疑似已由同事代答处理';
          return {
            matched: true,
            summary: reason,
            forcedWeak: true,
          };
        }
        return { matched: false, summary: '尚未检测到同事代答解决' };
      }
    }
  }

  /**
   * Checks whether `[ob.triggerOccurredAt, replyOccurredAt]` is an unambiguous single-topic window
   * in `ob.sessionKey` (no competing conversational topic in the same session was concurrently open!).
   */
  private isUnambiguousSingleTopicWindow(
    ob: EpistemicObligationRecord,
    replyOccurredAt: number,
  ): boolean {
    const siblings = this.listObligationsForSession(ob.sessionKey);
    const myTopicKey = ob.triggerMsgId ?? ob.clueId ?? ob.id;

    for (const other of siblings) {
      if (other.id === ob.id) continue;
      if (other.predicate !== 'ack' && other.predicate !== 'reply') continue;
      const otherTopicKey = other.triggerMsgId ?? other.clueId ?? other.id;
      if (otherTopicKey === myTopicKey) continue;

      // Ignore topics that had not even arrived yet when `replyOccurredAt` was sent
      if (other.triggerOccurredAt > replyOccurredAt) continue;

      // If another distinct topic in the same session was concurrently open at `replyOccurredAt`
      // (either still open now, or only fulfilled at/after `replyOccurredAt`), the window is ambiguous!
      if (other.outcome === 'open') {
        return false;
      }
      if (other.outcome === 'fulfilled' && other.updatedAt >= replyOccurredAt) {
        return false;
      }
    }

    return true;
  }

  /**
   * Restores a folded clue back to active `needs_you` (`attention = 'normal'`), incrementing
   * `manual_override_rev` and locking out the current weak-evidence fingerprint signature
   * so stale weak evidence can NEVER re-fold it unless newer evidence arrives!
   */
  restoreFoldedObligation(clueId: string, nowMs = this.now()): EpistemicObligationRecord[] {
    const obs = this.getObligationsForClue(clueId);
    for (const ob of obs) {
      const weakJustifications = ob.activeJustifications.filter((j) => j.grade === 'weak');
      const currentWeakSig = this.computeWeakSignature(weakJustifications);
      const nextRev = ob.manualOverrideRev + 1;
      const manualAttention = `normal@${currentWeakSig}`;

      this.stmt(
          `UPDATE v1_obligations
           SET attention = 'normal',
               outcome = CASE WHEN outcome = 'fulfilled' THEN outcome ELSE 'open' END,
               manual_override_rev = ?,
               manual_attention = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nextRev, manualAttention, nowMs, ob.id);
    }
    return this.getObligationsForClue(clueId);
  }

  dismissClueObligations(clueId: string, note = '用户手动忽略', nowMs = this.now()): void {
    this.stmt(
        `UPDATE v1_obligations
         SET attention = 'dismissed',
             manual_override_rev = manual_override_rev + 1,
             manual_attention = 'dismissed',
             resolution_summary = COALESCE(resolution_summary, ?),
             updated_at = ?
         WHERE clue_id = ?`,
      )
      .run(note, nowMs, clueId);
  }

  // ==========================================================================
  // 5. Vectorized L0 Probe Execution + Truncation Fallback + L1 Gate + JIT Barrier
  // ==========================================================================

  async verifyForDecision(
    opts: VerifyForDecisionOptions = {},
  ): Promise<EpistemicVerificationSummary> {
    const nowMs = opts.nowMs ?? this.now();
    const deadlineMs = Math.max(50, opts.deadlineMs ?? 2_800);

    // 1. Collect target obligations (by clueIds, sessionKey, or all active/folded clue obligations)
    const targetObligations = this.selectTargetObligations(opts.clueIds, opts.sessionKey);
    const targetClueIds = [
      ...new Set(
        (opts.clueIds && opts.clueIds.length > 0
          ? opts.clueIds
          : targetObligations.map((o) => o.clueId).filter((c): c is string => Boolean(c))),
      ),
    ];

    // Snapshot previous clue states so we can report reversible re-openings accurately
    const prevClueStates = new Map<string, 'settled' | 'folded' | 'open'>();
    for (const cid of targetClueIds) {
      prevClueStates.set(cid, this.classifyClueAggregateState(this.getObligationsForClue(cid)));
    }

    // 2. Collect distinct probes required by target obligations via `v1_obligation_inputs`
    const primaryProbeMap = new Map<string, LiveProbeRecord>();
    const secondaryP2pProbeMap = new Map<string, LiveProbeRecord>();

    for (const ob of targetObligations) {
      if (ob.manualAttention === 'dismissed') continue;
      for (const inp of this.getObligationInputs(ob.id)) {
        const p = this.getProbe(inp.probeId);
        if (!p) continue;
        if (p.adapter === 'lark_p2p_contact') {
          secondaryP2pProbeMap.set(p.id, p);
        } else {
          primaryProbeMap.set(p.id, p);
        }
      }
    }

    let l0Hits = 0;
    let cachedProbeCount = 0;
    let refreshedProbeCount = 0;
    let timedOutCount = 0;

    const isProbeDue = (p: LiveProbeRecord): boolean => {
      if (opts.forceRefresh) return true;
      if (p.fingerprint === null) return true;
      return nowMs >= p.validUntil;
    };

    const duePrimaryProbes: LiveProbeRecord[] = [];
    for (const p of primaryProbeMap.values()) {
      if (isProbeDue(p)) {
        duePrimaryProbes.push(p);
      } else {
        cachedProbeCount += 1;
        l0Hits += 1;
      }
    }

    const startWallMs = Date.now();
    const remainingBudgetMs = (): number => Math.max(0, deadlineMs - (Date.now() - startWallMs));

    // 3. Stage 1: Execute due primary probes (vectorizing `lark_im_message` `om_...` up to 50/batch!)
    if (duePrimaryProbes.length > 0 && this.cmd) {
      const stage1Stats = await this.executeProbeWaveWithDeadline(duePrimaryProbes, nowMs, deadlineMs);
      refreshedProbeCount += stage1Stats.completed;
      l0Hits += stage1Stats.completed;
      timedOutCount += stage1Stats.timedOut;
    } else if (duePrimaryProbes.length > 0 && !this.cmd) {
      // Local-only mode (no external CLI runner attached): evaluate local caches directly
      for (const p of duePrimaryProbes) {
        if (p.adapter === 'lark_im_message') {
          this.syncLocalEvidenceToImProbe(p, nowMs);
          l0Hits += 1;
        }
      }
    }

    // 4. Stage 2: Conjunctive DNF Short-Circuit for `lark_p2p_contact` probes!
    //    Only execute `lark_p2p_contact` when its obligation is STILL `open` AND `selfRead === true`!
    const neededP2pProbes: LiveProbeRecord[] = [];
    for (const p2pProbe of secondaryP2pProbeMap.values()) {
      if (!isProbeDue(p2pProbe)) {
        cachedProbeCount += 1;
        l0Hits += 1;
        continue;
      }
      if (this.shouldEvaluateP2pContactProbe(p2pProbe.id)) {
        neededP2pProbes.push(p2pProbe);
      }
    }

    if (neededP2pProbes.length > 0 && remainingBudgetMs() > 25) {
      const stage2Stats = await this.executeProbeWaveWithDeadline(
        neededP2pProbes,
        nowMs,
        remainingBudgetMs(),
      );
      refreshedProbeCount += stage2Stats.completed;
      l0Hits += stage2Stats.completed;
      timedOutCount += stage2Stats.timedOut;
    }

    // 5. Stage 3: L1 Micro-Model Budget Gate (ONLY when L0 left an obligation open, fingerprint has
    //    unclassified substantive human peer replies, within 50/day cap & `(obligation_id, latest_reply_msg_id)` dedup!)
    let l1Calls = 0;
    let tokensUsed = 0;
    if (this.classifyAmbiguousThread && remainingBudgetMs() > 25) {
      const l1Stats = await this.runL1AmbiguousThreadGate(
        targetObligations.map((o) => o.id),
        nowMs,
        remainingBudgetMs(),
      );
      l1Calls += l1Stats.l1Calls;
      tokensUsed += l1Stats.tokensUsed;
    }

    if (l0Hits > 0) {
      this.recordBudgetL0Hits(formatDayKeyUtc8(nowMs), l0Hits, nowMs);
    }

    // 6. Final JTMS pass & structured summary assembly
    const autoSettledClueIds: string[] = [];
    const reopenedClueIds: string[] = [];
    const autoFoldedClues: FoldedExternalClue[] = [];
    const obligationsByClueId: Record<string, EpistemicObligationRecord[]> = {};
    const receiptsByClueId: Record<string, EpistemicProbeReceipt[]> = {};

    for (const cid of targetClueIds) {
      const currentObs = this.getObligationsForClue(cid).map((o) =>
        this.recomputeObligationTruth(o.id, nowMs),
      );
      obligationsByClueId[cid] = currentObs;
      receiptsByClueId[cid] = this.listReceiptsForClue(cid, 20);

      if (currentObs.length === 0) continue;
      const nextState = this.classifyClueAggregateState(currentObs);
      const prevState = prevClueStates.get(cid) ?? 'open';

      if (nextState === 'settled') {
        autoSettledClueIds.push(cid);
      } else if (nextState === 'folded') {
        const foldedOb = currentObs.find((o) => o.outcome === 'open' && o.attention === 'folded') ?? currentObs[0]!;
        const primaryReceipt = receiptsByClueId[cid]?.[0];
        const extRef = primaryReceipt?.externalRef ?? undefined;
        autoFoldedClues.push({
          clueId: cid,
          sessionKey: foldedOb.sessionKey,
          sessionTitle: this.clueSessionTitleById.get(cid) ?? foldedOb.sessionKey,
          summary: this.clueSummaryById.get(cid) ?? foldedOb.targetRef,
          reason: foldedOb.resolutionSummary ?? '疑似已在外部跟进（可随时恢复待办）',
          evidenceGrade: 'weak',
          ...(primaryReceipt ? { adapter: primaryReceipt.adapter } : {}),
          ...(extRef ? { externalRef: extRef } : {}),
          ...(extRef && /^https?:\/\//i.test(extRef) ? { externalUrl: extRef } : {}),
          canRestore: true,
          foldedAt: foldedOb.updatedAt,
        });
      } else if (prevState === 'settled' || prevState === 'folded') {
        reopenedClueIds.push(cid);
      }
    }

    return {
      autoSettledClueIds,
      reopenedClueIds,
      autoFoldedClues,
      obligationsByClueId,
      receiptsByClueId,
      tokensUsed,
      l0Hits,
      l1Calls,
      timedOutCount,
      refreshedProbeCount,
      cachedProbeCount,
    };
  }

  private classifyClueAggregateState(
    obs: EpistemicObligationRecord[],
  ): 'settled' | 'folded' | 'open' {
    if (obs.length === 0) return 'open';
    const activeNonDismissed = obs.filter((o) => o.manualAttention !== 'dismissed');
    if (activeNonDismissed.length === 0) return 'settled';

    if (
      activeNonDismissed.every(
        (o) => o.outcome === 'fulfilled' && o.evidenceGrade === 'strong',
      )
    ) {
      return 'settled';
    }

    const remainingOpen = activeNonDismissed.filter((o) => o.outcome !== 'fulfilled');
    if (remainingOpen.length > 0 && remainingOpen.every((o) => o.attention === 'folded')) {
      return 'folded';
    }

    return 'open';
  }

  private shouldEvaluateP2pContactProbe(p2pProbeId: string): boolean {
    const obIds = this.getSubscribedObligationIds(p2pProbeId);
    for (const obId of obIds) {
      const ob = this.recomputeObligationTruth(obId);
      if (ob.outcome === 'fulfilled' || ob.manualAttention === 'dismissed') continue;
      // Check sibling slots in the same conjunctive clause (e.g. `selfRead === true`)
      const inputs = this.getObligationInputs(obId);
      const matchingClauses = inputs
        .filter((i) => i.probeId === p2pProbeId)
        .map((i) => i.clauseId);
      for (const cid of matchingClauses) {
        const siblingSlots = inputs.filter((i) => i.clauseId === cid && i.probeId !== p2pProbeId);
        const siblingsTrue = siblingSlots.every((s) => {
          const sp = this.getProbe(s.probeId);
          if (!sp || sp.fingerprint === null) return false;
          return this.evaluateSlotTest(ob, sp, s.test).matched;
        });
        if (siblingsTrue) return true;
      }
    }
    return false;
  }

  private async executeProbeWaveWithDeadline(
    probes: LiveProbeRecord[],
    nowMs: number,
    deadlineMs: number,
  ): Promise<{ completed: number; timedOut: number }> {
    const taskPromises: Array<{ probeId: string; promise: Promise<boolean> }> = [];
    const freshOmProbes: LiveProbeRecord[] = [];
    const otherFreshProbes: LiveProbeRecord[] = [];

    // Single-flight deduplication: reuse existing in-flight promise if a probe is already refreshing!
    for (const p of probes) {
      const existing = this.inFlightProbes.get(p.id);
      if (existing) {
        taskPromises.push({ probeId: p.id, promise: existing });
      } else if (p.adapter === 'lark_im_message' && p.objectKey.startsWith('om_')) {
        freshOmProbes.push(p);
      } else {
        otherFreshProbes.push(p);
      }
    }

    // Vectorize `lark_im_message` (`om_...`) into batches of up to 50 IDs!
    for (let idx = 0; idx < freshOmProbes.length; idx += 50) {
      const chunk = freshOmProbes.slice(idx, idx + 50);
      const batchPromise = this.refreshLarkImMessageBatch(chunk, nowMs);
      for (const p of chunk) {
        const perProbe = batchPromise
          .then((map) => Boolean(map.get(p.id)))
          .finally(() => {
            this.inFlightProbes.delete(p.id);
          });
        this.inFlightProbes.set(p.id, perProbe);
        taskPromises.push({ probeId: p.id, promise: perProbe });
      }
    }

    // Dispatch individual adapters with single-flight registration
    for (const p of otherFreshProbes) {
      const singlePromise = this.refreshSingleProbe(p, nowMs).finally(() => {
        this.inFlightProbes.delete(p.id);
      });
      this.inFlightProbes.set(p.id, singlePromise);
      taskPromises.push({ probeId: p.id, promise: singlePromise });
    }

    if (taskPromises.length === 0) {
      return { completed: 0, timedOut: 0 };
    }

    const doneFlags = new Array<boolean>(taskPromises.length).fill(false);
    const trackedAll = Promise.all(
      taskPromises.map(async (entry, i) => {
        try {
          await entry.promise;
          doneFlags[i] = true;
        } catch {
          doneFlags[i] = true;
        }
      }),
    );

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const deadlinePromise = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), deadlineMs);
      timeoutHandle.unref?.();
    });

    try {
      await Promise.race([trackedAll, deadlinePromise]);
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }

    let completed = 0;
    let timedOut = 0;
    for (const done of doneFlags) {
      if (done) completed += 1;
      else timedOut += 1;
    }
    return { completed, timedOut };
  }

  /**
   * Vectorized Feishu Batching (`<= 50` `om_` IDs):
   * - 1 `lark-cli im +messages-mget --message-ids <csv> --as user --json`
   * - 1 `lark-cli im +messages-read-status --message-ids <csv> --as user --json`
   * - Targeted fallback `lark-cli im reactions list --message-id <om> --user-id-type open_id --page-size 50 --as user --json`
   *   ONLY when self ack reaction is NOT in `details` AND `counts[emoji] > matchingDetails.length` (truncated!)
   *   AND an active obligation depends on it!
   */
  private async refreshLarkImMessageBatch(
    batch: LiveProbeRecord[],
    nowMs: number,
  ): Promise<Map<string, boolean>> {
    const outcomes = new Map<string, boolean>();
    if (batch.length === 0) return outcomes;

    const leasedById = new Map<string, LiveProbeRecord>();
    const omIds: string[] = [];
    for (const p of batch) {
      const leased = this.leaseProbe(p.id, nowMs, 5_000);
      if (leased) {
        leasedById.set(p.id, leased);
        omIds.push(leased.objectKey);
      }
    }
    if (omIds.length === 0) return outcomes;

    const csv = omIds.join(',');
    const [mgetRes, readRes] = await Promise.all([
      this.runDomainCommand(
        'lark-cli',
        this.larkCliBin,
        this.withLarkProfile(['im', '+messages-mget', '--message-ids', csv, '--as', 'user', '--json']),
        { timeoutMs: 4_000 },
      ),
      this.runDomainCommand(
        'lark-cli',
        this.larkCliBin,
        this.withLarkProfile([
          'im',
          '+messages-read-status',
          '--message-ids',
          csv,
          '--as',
          'user',
          '--json',
        ]),
        { timeoutMs: 4_000 },
      ),
    ]);

    if (mgetRes.code !== 0) {
      const errText = (mgetRes.stderr || mgetRes.stdout || `mget exit ${mgetRes.code}`).trim();
      for (const leased of leasedById.values()) {
        this.commitProbeObservation(
          leased.id,
          leased.generation,
          {
            coverage: 'unknown',
            decisionFields: leased.decisionFields,
            externalRef: leased.objectKey,
            summary: `飞书批量拉取失败: ${errText.slice(0, 120)}`,
            errorClass: mgetRes.timedOut ? 'timeout' : 'cli_error',
          },
          nowMs,
        );
        outcomes.set(leased.id, false);
      }
      return outcomes;
    }

    const parsedMget = this.parseMgetMessages(mgetRes.stdout);
    const readMap = readRes.code === 0 ? this.parseReadStatusMap(readRes.stdout) : new Map<string, boolean>();

    for (const leased of leasedById.values()) {
      const omId = leased.objectKey;
      const snap = parsedMget.get(omId);
      const isRead = Boolean(readMap.get(omId));

      let selfAckEmojis = snap ? [...snap.selfAckEmojis] : [];
      let coverage: ProbeCoverage = snap ? 'complete' : 'partial';

      if (snap && selfAckEmojis.length === 0) {
        const isTruncatedAck = this.hasTruncatedAckReactions(snap);
        if (isTruncatedAck) {
          if (this.hasActiveReactionDependentObligation(leased.id, snap, leased)) {
            const fullReactions = await this.fetchFullMessageAckReactions(omId);
            if (fullReactions.ok) {
              selfAckEmojis = fullReactions.selfAckEmojis;
              coverage = fullReactions.hasMore ? 'partial' : 'complete';
            } else {
              coverage = 'partial';
            }
          } else {
            coverage = 'partial';
          }
        }
      }

      const mergedFields = this.buildImDecisionFields(leased, snap, isRead, selfAckEmojis);
      this.commitProbeObservation(
        leased.id,
        leased.generation,
        {
          coverage,
          decisionFields: mergedFields,
          externalRef: omId,
          summary: this.describeImDecisionFields(omId, mergedFields),
        },
        nowMs,
      );
      outcomes.set(leased.id, true);
    }

    return outcomes;
  }

  private hasTruncatedAckReactions(snap: ParsedImMessageSnapshot): boolean {
    for (const [rawEmoji, totalCount] of Object.entries(snap.countsByEmoji)) {
      if (!isAcknowledgingEmoji(rawEmoji)) continue;
      const matchingDetailsCount = snap.detailsByEmoji[rawEmoji] ?? 0;
      if (totalCount > matchingDetailsCount) {
        return true;
      }
    }
    return false;
  }

  private hasActiveReactionDependentObligation(
    probeId: string,
    snap: ParsedImMessageSnapshot,
    probe: LiveProbeRecord,
  ): boolean {
    if (snap.anchoredSelfReplyIds.length > 0) {
      // Already satisfied strongly by self reply in thread; no extra reaction RPC needed!
      return false;
    }
    const subscribedObIds = this.getSubscribedObligationIds(probeId);
    for (const obId of subscribedObIds) {
      const ob = this.getObligation(obId);
      if (!ob || ob.manualAttention === 'dismissed') continue;
      const inputs = this.getObligationInputs(obId);
      const usesReaction = inputs.some(
        (i) => i.probeId === probeId && i.test.op === 'self_ack_reaction',
      );
      if (!usesReaction) continue;

      // Needed when obligation is currently open OR when its active justification depends on this probe
      // (so we don't falsely re-open an already-fulfilled reaction on a >10 reaction message!)
      if (ob.outcome === 'open') return true;
      const justifiedByReaction = ob.activeJustifications.some((j) =>
        j.probeIds.includes(probeId),
      );
      if (justifiedByReaction && probe.id === probeId) {
        return true;
      }
    }
    return false;
  }

  private async fetchFullMessageAckReactions(
    messageId: string,
  ): Promise<{ ok: boolean; selfAckEmojis: string[]; hasMore: boolean }> {
    const found = new Set<string>();
    let pageToken: string | undefined;
    let hasMore = false;

    for (let page = 0; page < 3; page += 1) {
      const args = [
        'im',
        'reactions',
        'list',
        '--message-id',
        messageId,
        '--user-id-type',
        'open_id',
        '--page-size',
        '50',
        ...(pageToken ? ['--page-token', pageToken] : []),
        '--as',
        'user',
        '--json',
      ];
      const res = await this.runDomainCommand(
        'lark-cli',
        this.larkCliBin,
        this.withLarkProfile(args),
        { timeoutMs: 3_500 },
      );
      if (res.code !== 0) {
        return { ok: false, selfAckEmojis: [...found].sort(), hasMore: true };
      }

      const parsed = safeParseJsonObject(res.stdout);
      const dataObj =
        parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : parsed;
      const items = Array.isArray(dataObj.items) ? dataObj.items : [];

      for (const raw of items) {
        if (!raw || typeof raw !== 'object') continue;
        const rec = raw as Record<string, unknown>;
        const reactionTypeObj =
          rec.reaction_type && typeof rec.reaction_type === 'object'
            ? (rec.reaction_type as Record<string, unknown>)
            : undefined;
        const rawEmoji = String(
          reactionTypeObj?.emoji_type ?? rec.emoji_type ?? rec.reaction_type ?? '',
        );
        const normEmoji = normalizeAckEmoji(rawEmoji);
        if (!normEmoji) continue;

        const opObj =
          rec.operator && typeof rec.operator === 'object'
            ? (rec.operator as Record<string, unknown>)
            : undefined;
        const opId = String(
          opObj?.operator_id ?? opObj?.user_id ?? opObj?.id ?? rec.operator_id ?? rec.user_id ?? '',
        );
        const opName = String(opObj?.name ?? rec.operator_name ?? rec.user_name ?? '');
        if (this.matchesSelfIdentity(opId, opName)) {
          found.add(normEmoji);
        }
      }

      hasMore = Boolean(dataObj.has_more);
      const nextToken = typeof dataObj.page_token === 'string' ? dataObj.page_token.trim() : '';
      if (found.size > 0 || !hasMore || !nextToken) {
        break;
      }
      pageToken = nextToken;
    }

    return { ok: true, selfAckEmojis: [...found].sort(), hasMore };
  }

  private buildImDecisionFields(
    probe: LiveProbeRecord,
    snap: ParsedImMessageSnapshot | undefined,
    isReadFromApi: boolean,
    selfAckEmojis: string[],
  ): Record<string, unknown> {
    const prev = probe.decisionFields;
    const sessionKey = typeof probe.selector.sessionKey === 'string' ? probe.selector.sessionKey : '';
    const triggerOccurredAt = Number(probe.selector.triggerOccurredAt ?? 0);
    const probeThreadId =
      typeof probe.selector.threadId === 'string' && probe.selector.threadId
        ? probe.selector.threadId
        : undefined;

    const anchoredSet = new Set<string>(snap?.anchoredSelfReplyIds ?? []);
    const unquotedMap = new Map<string, number>();
    for (const u of snap?.unquotedSelfReplies ?? []) {
      unquotedMap.set(u.msgId, u.occurredAt);
    }

    const peerMap = new Map<
      string,
      {
        msgId: string;
        senderId: string;
        senderName: string;
        text: string;
        textHash: string;
        occurredAt: number;
        resolvedByRule: boolean;
      }
    >();

    for (const pr of snap?.peerReplies ?? []) {
      const clean = pr.text.trim();
      if (!clean || PURE_TRIVIAL_ACK_TEXT_RE.test(clean)) continue;
      peerMap.set(pr.msgId, {
        msgId: pr.msgId,
        senderId: pr.senderId,
        senderName: pr.senderName,
        text: clean,
        textHash: shortStableHash(clean),
        occurredAt: pr.occurredAt,
        resolvedByRule: PEER_EXPLICIT_RESOLVED_RE.test(clean),
      });
    }

    // Merge local session messages observed via WS / Clue timeline
    const localBucket = sessionKey ? this.sessionMessages.get(sessionKey) : undefined;
    if (localBucket) {
      for (const m of localBucket.values()) {
        if (m.msgId === probe.objectKey) continue;
        if (m.occurredAt < triggerOccurredAt) continue;
        const clean = m.text.trim();
        if (!clean) continue;

        if (m.isSelf) {
          const explicitlyAnchored =
            m.replyToMsgId === probe.objectKey ||
            Boolean(probeThreadId && m.threadId === probeThreadId);
          if (explicitlyAnchored) {
            anchoredSet.add(m.msgId);
          } else if (!m.replyToMsgId && !m.threadId && m.occurredAt > triggerOccurredAt) {
            unquotedMap.set(m.msgId, m.occurredAt);
          }
        } else if (!m.isBot && !PURE_TRIVIAL_ACK_TEXT_RE.test(clean)) {
          const belongsToTriggerThread =
            m.replyToMsgId === probe.objectKey ||
            Boolean(probeThreadId && m.threadId === probeThreadId);
          if (belongsToTriggerThread && !peerMap.has(m.msgId)) {
            peerMap.set(m.msgId, {
              msgId: m.msgId,
              senderId: m.senderId ?? '',
              senderName: m.senderName ?? '',
              text: clean,
              textHash: shortStableHash(clean),
              occurredAt: m.occurredAt,
              resolvedByRule: PEER_EXPLICIT_RESOLVED_RE.test(clean),
            });
          }
        }
      }
    }

    // Cache peer reply raw texts inside session ledger so L1 classifier can inspect them if needed
    if (sessionKey) {
      for (const p of peerMap.values()) {
        this.putSessionMessage({
          msgId: p.msgId,
          sessionKey,
          senderId: p.senderId,
          senderName: p.senderName,
          isSelf: false,
          isBot: false,
          text: p.text,
          occurredAt: p.occurredAt || triggerOccurredAt + 1,
          replyToMsgId: probe.objectKey,
          threadId: probeThreadId,
        });
      }
    }

    const sortedPeers = [...peerMap.values()].sort(
      (a, b) => a.occurredAt - b.occurredAt || a.msgId.localeCompare(b.msgId),
    );
    const latestPeer = sortedPeers[sortedPeers.length - 1];
    const latestPeerReplyMsgId = latestPeer?.msgId ?? null;
    const peerResolvedL0 = sortedPeers.some((p) => p.resolvedByRule);

    // Preserve cached L1 verdict ONLY if `latestPeerReplyMsgId` has not changed!
    const prevLatestPeerId =
      typeof prev.latestPeerReplyMsgId === 'string' ? prev.latestPeerReplyMsgId : null;
    const preserveL1 =
      latestPeerReplyMsgId !== null &&
      latestPeerReplyMsgId === prevLatestPeerId &&
      (prev.peerResolvedL1Verdict === 'peer_resolved_weak' ||
        prev.peerResolvedL1Verdict === 'still_needs_user');

    return {
      deleted: Boolean(snap?.deleted),
      selfRead: isReadFromApi || anchoredSet.size > 0 || selfAckEmojis.length > 0,
      selfAckEmojis: [...new Set(selfAckEmojis)].sort(),
      anchoredSelfReplyIds: [...anchoredSet].sort(),
      unquotedSelfRepliesAfter: [...unquotedMap.entries()]
        .map(([msgId, occurredAt]) => ({ msgId, occurredAt }))
        .sort((a, b) => a.occurredAt - b.occurredAt || a.msgId.localeCompare(b.msgId)),
      peerSubstantiveReplies: sortedPeers.map((p) => ({
        msgId: p.msgId,
        senderId: p.senderId,
        senderName: p.senderName,
        textHash: p.textHash,
        resolvedByRule: p.resolvedByRule,
      })),
      latestPeerReplyMsgId,
      peerResolvedL0,
      peerResolvedL1Verdict: preserveL1 ? prev.peerResolvedL1Verdict : null,
      ...(preserveL1 && typeof prev.peerResolvedL1Reason === 'string'
        ? { peerResolvedL1Reason: prev.peerResolvedL1Reason }
        : {}),
    };
  }

  private describeImDecisionFields(omId: string, fields: Record<string, unknown>): string {
    const acks = Array.isArray(fields.selfAckEmojis) ? (fields.selfAckEmojis as string[]) : [];
    const anchored = Array.isArray(fields.anchoredSelfReplyIds)
      ? (fields.anchoredSelfReplyIds as string[])
      : [];
    if (anchored.length > 0) {
      return `飞书消息 ${omId}：检测到本人直接回复 (${anchored.length} 条)`;
    }
    if (acks.length > 0) {
      return `飞书消息 ${omId}：检测到本人表态 [${acks.join(', ')}]`;
    }
    if (fields.peerResolvedL0 === true || fields.peerResolvedL1Verdict === 'peer_resolved_weak') {
      return `飞书消息 ${omId}：检测到同事跟进回复解决`;
    }
    if (fields.selfRead === true) {
      return `飞书消息 ${omId}：本人已读，暂未回复`;
    }
    return `飞书消息 ${omId}：未读且暂无本人回复/表态`;
  }

  private async refreshSingleProbe(probe: LiveProbeRecord, nowMs: number): Promise<boolean> {
    if (probe.adapter === 'lark_im_message' && !probe.objectKey.startsWith('om_')) {
      this.syncLocalEvidenceToImProbe(probe, nowMs);
      return true;
    }

    const leased = this.leaseProbe(probe.id, nowMs, 5_000);
    if (!leased) return false;

    switch (leased.adapter) {
      case 'meego_workitem':
        return this.refreshMeegoProbe(leased, nowMs);
      case 'codebase_mr':
        return this.refreshCodebaseMrProbe(leased, nowMs);
      case 'lark_approval':
        return this.refreshLarkApprovalProbe(leased, nowMs);
      case 'lark_thread':
        return this.refreshLarkThreadProbe(leased, nowMs);
      case 'lark_p2p_contact':
        return this.refreshLarkP2pContactProbe(leased, nowMs);
      case 'git_ref':
        return this.refreshGitRefProbe(leased, nowMs);
      case 'lark_im_message': {
        const map = await this.refreshLarkImMessageBatch([leased], nowMs);
        return Boolean(map.get(leased.id));
      }
    }
  }

  private async refreshMeegoProbe(leased: LiveProbeRecord, nowMs: number): Promise<boolean> {
    const url = String(leased.selector.url ?? leased.objectKey);
    const res = await this.runDomainCommand(
      'bytedcli',
      this.bytedCliBin,
      ['--no-auto-upgrade', '--json', 'meego', 'workitem', 'get', '--url', url],
      { timeoutMs: 4_500 },
    );
    if (res.code !== 0) {
      this.commitProbeObservation(
        leased.id,
        leased.generation,
        {
          coverage: 'unknown',
          decisionFields: leased.decisionFields,
          externalRef: url,
          summary: `Meego 查询失败: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 120)}`,
          errorClass: res.timedOut ? 'timeout' : 'cli_error',
        },
        nowMs,
      );
      return false;
    }

    const parsed = this.parseMeegoWorkitemPayload(res.stdout);
    const summary = parsed.isTerminalClosed
      ? `Meego 工单已结案（状态: ${parsed.status}）`
      : parsed.assigneeChangedAwayFromSelf
        ? `Meego 工单经办人已变更为 ${parsed.assignees.join(', ')}`
        : `Meego 工单仍处于 ${parsed.status || 'open'}${
            parsed.assignees.length > 0 ? `（经办人: ${parsed.assignees.join(', ')}）` : ''
          }`;

    this.commitProbeObservation(
      leased.id,
      leased.generation,
      {
        coverage: 'complete',
        decisionFields: parsed,
        externalRef: url,
        summary,
      },
      nowMs,
    );
    return true;
  }

  private async refreshCodebaseMrProbe(leased: LiveProbeRecord, nowMs: number): Promise<boolean> {
    const mrId = String(leased.selector.mrId ?? '').trim();
    const repo = String(leased.selector.repo ?? '').trim();
    const url = typeof leased.selector.url === 'string' ? leased.selector.url.trim() : '';

    const args =
      mrId && repo
        ? ['--no-auto-upgrade', '--json', 'codebase', 'mr', 'get', mrId, '--repo', repo]
        : ['--no-auto-upgrade', '--json', 'codebase', 'mr', 'get', url || leased.objectKey];

    const res = await this.runDomainCommand('bytedcli', this.bytedCliBin, args, {
      timeoutMs: 4_500,
    });
    if (res.code !== 0) {
      this.commitProbeObservation(
        leased.id,
        leased.generation,
        {
          coverage: 'unknown',
          decisionFields: leased.decisionFields,
          externalRef: url || leased.objectKey,
          summary: `Codebase MR 查询失败: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 120)}`,
          errorClass: res.timedOut ? 'timeout' : 'cli_error',
        },
        nowMs,
      );
      return false;
    }

    const parsed = this.parseCodebaseMrPayload(res.stdout);
    const summary = parsed.isMergedOrClosed
      ? `Codebase MR (${leased.objectKey}) 状态为 ${parsed.state}`
      : parsed.selfApproved
        ? `Codebase MR (${leased.objectKey}) 本人已 Approved`
        : `Codebase MR (${leased.objectKey}) 仍为 ${parsed.state}`;

    this.commitProbeObservation(
      leased.id,
      leased.generation,
      {
        coverage: 'complete',
        decisionFields: parsed,
        externalRef: url || leased.objectKey,
        summary,
      },
      nowMs,
    );
    return true;
  }

  private async refreshLarkApprovalProbe(leased: LiveProbeRecord, nowMs: number): Promise<boolean> {
    const instanceCode = String(leased.selector.instanceCode ?? leased.objectKey);
    const res = await this.runDomainCommand(
      'lark-cli',
      this.larkCliBin,
      this.withLarkProfile([
        'approval',
        'instances',
        'get',
        '--instance-code',
        instanceCode,
        '--user-id-type',
        'open_id',
        '--as',
        'user',
        '--json',
      ]),
      { timeoutMs: 4_000 },
    );

    if (res.code !== 0) {
      this.commitProbeObservation(
        leased.id,
        leased.generation,
        {
          coverage: 'unknown',
          decisionFields: leased.decisionFields,
          externalRef: instanceCode,
          summary: `审批实例查询失败: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 120)}`,
          errorClass: res.timedOut ? 'timeout' : 'cli_error',
        },
        nowMs,
      );
      return false;
    }

    const parsed = this.parseApprovalInstancePayload(res.stdout);
    const summary = parsed.isSettledForSelf
      ? `审批单 ${instanceCode} 已处理（单据状态: ${parsed.instanceStatus}${
          parsed.selfTaskStatus ? `, 本人节点: ${parsed.selfTaskStatus}` : ''
        }）`
      : `审批单 ${instanceCode} 待处理（单据状态: ${parsed.instanceStatus}）`;

    this.commitProbeObservation(
      leased.id,
      leased.generation,
      {
        coverage: 'complete',
        decisionFields: parsed,
        externalRef: instanceCode,
        summary,
      },
      nowMs,
    );
    return true;
  }

  private async refreshLarkThreadProbe(leased: LiveProbeRecord, nowMs: number): Promise<boolean> {
    const threadId = leased.objectKey;
    const triggerOccurredAt = Number(leased.selector.triggerOccurredAt ?? 0);
    const res = await this.runDomainCommand(
      'lark-cli',
      this.larkCliBin,
      this.withLarkProfile([
        'im',
        '+threads-messages-list',
        '--thread',
        threadId,
        '--page-size',
        '50',
        '--as',
        'user',
        '--json',
      ]),
      { timeoutMs: 4_000 },
    );

    if (res.code !== 0) {
      this.commitProbeObservation(
        leased.id,
        leased.generation,
        {
          coverage: 'unknown',
          decisionFields: leased.decisionFields,
          externalRef: threadId,
          summary: `飞书话题查询失败: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 120)}`,
          errorClass: res.timedOut ? 'timeout' : 'cli_error',
        },
        nowMs,
      );
      return false;
    }

    const items = this.extractMessageArray(safeParseJsonUnknown(res.stdout));
    const selfReplyMsgIds: string[] = [];
    let peerResolvedL0 = false;
    let latestPeerReplyMsgId: string | null = null;

    for (const raw of items) {
      const mId = String(raw.message_id ?? raw.id ?? '').trim();
      const created = parseTimestampMs(raw.create_time ?? raw.occurred_at);
      if (created > 0 && created < triggerOccurredAt) continue;
      const sender = this.extractSenderTuple(raw);
      const text = this.extractMessageContentText(raw).trim();
      if (!text) continue;

      if (this.matchesSelfIdentity(sender.id, sender.name)) {
        if (mId) selfReplyMsgIds.push(mId);
      } else if (sender.type !== 'bot' && sender.type !== 'app' && !PURE_TRIVIAL_ACK_TEXT_RE.test(text)) {
        if (PEER_EXPLICIT_RESOLVED_RE.test(text)) peerResolvedL0 = true;
        if (mId) latestPeerReplyMsgId = mId;
      }
    }

    const fields: Record<string, unknown> = {
      selfReplied: selfReplyMsgIds.length > 0,
      selfReplyMsgIds: selfReplyMsgIds.sort(),
      peerResolvedL0,
      latestPeerReplyMsgId,
      peerResolvedL1Verdict: leased.decisionFields.peerResolvedL1Verdict ?? null,
    };

    this.commitProbeObservation(
      leased.id,
      leased.generation,
      {
        coverage: 'complete',
        decisionFields: fields,
        externalRef: threadId,
        summary:
          selfReplyMsgIds.length > 0
            ? `话题 ${threadId}：本人已回复`
            : peerResolvedL0
              ? `话题 ${threadId}：同事已回复解决`
              : `话题 ${threadId}：暂无本人回复`,
      },
      nowMs,
    );
    return true;
  }

  private async refreshLarkP2pContactProbe(
    leased: LiveProbeRecord,
    nowMs: number,
  ): Promise<boolean> {
    const sessionKey = String(leased.selector.sessionKey ?? '');
    const senderId = typeof leased.selector.senderId === 'string' ? leased.selector.senderId : undefined;
    const senderName =
      typeof leased.selector.senderName === 'string' ? leased.selector.senderName : undefined;
    const windowStartMs = Number(leased.selector.windowStartMs ?? 0);
    const windowEndMs = Number(leased.selector.windowEndMs ?? 0);

    // 1. Check local in-memory DM / VC interaction records
    const localHit = this.contactInteractions.find((c) => {
      if (c.occurredAt < windowStartMs || c.occurredAt > windowEndMs) return false;
      if (senderId && c.counterpartyId && c.counterpartyId === senderId) return true;
      if (
        senderName &&
        c.counterpartyName &&
        c.counterpartyName.trim().toLowerCase() === senderName.trim().toLowerCase()
      ) {
        return true;
      }
      return false;
    });

    if (localHit) {
      const fields = {
        contactedWithinWindow: true,
        contactChannel: localHit.channel,
        evidenceRef: localHit.evidenceRef ?? null,
      };
      this.commitProbeObservation(
        leased.id,
        leased.generation,
        {
          coverage: 'complete',
          decisionFields: fields,
          externalRef: localHit.evidenceRef ?? senderId ?? senderName ?? null,
          summary: `本人在 [-5m, +60m] 内已通过 ${localHit.channel === 'vc_meeting' ? '视频会议' : '私聊'} 与 ${senderName || senderId || '对方'} 沟通`,
        },
        nowMs,
      );
      return true;
    }

    // 2. Check optional host lookup callback (e.g. SpyDb P2P sessions / VC meetings)
    if (this.lookupP2pOrVcContact) {
      const custom = await this.lookupP2pOrVcContact({
        sessionKey,
        senderId,
        senderName,
        windowStartMs,
        windowEndMs,
      });
      if (custom) {
        const fields = {
          contactedWithinWindow: custom.contacted,
          contactChannel: custom.channel ?? null,
          evidenceRef: custom.evidenceRef ?? null,
        };
        this.commitProbeObservation(
          leased.id,
          leased.generation,
          {
            coverage: 'complete',
            decisionFields: fields,
            externalRef: custom.evidenceRef ?? senderId ?? senderName ?? null,
            summary: custom.contacted
              ? `本人在 [-5m, +60m] 内已通过 ${custom.channel === 'vc_meeting' ? '会议' : '私聊'} 与对方沟通`
              : '时间窗内未检测到跨私聊或会议沟通',
          },
          nowMs,
        );
        return true;
      }
    }

    // 3. Fallback to `lark-cli im +chat-messages-list --user-id <ou_xxx>` when open_id is known
    if (this.cmd && senderId && senderId.startsWith('ou_')) {
      const res = await this.runDomainCommand(
        'lark-cli',
        this.larkCliBin,
        this.withLarkProfile([
          'im',
          '+chat-messages-list',
          '--user-id',
          senderId,
          '--start',
          new Date(Math.max(0, windowStartMs)).toISOString(),
          '--end',
          new Date(Math.max(windowStartMs + 1_000, windowEndMs)).toISOString(),
          '--no-reactions',
          '--page-size',
          '10',
          '--as',
          'user',
          '--json',
        ]),
        { timeoutMs: 3_500 },
      );

      if (res.code === 0) {
        const msgs = this.extractMessageArray(safeParseJsonUnknown(res.stdout));
        const selfSpokeInDm = msgs.find((m) => {
          const s = this.extractSenderTuple(m);
          return this.matchesSelfIdentity(s.id, s.name);
        });
        const contacted = Boolean(selfSpokeInDm);
        const evidenceMsgId = selfSpokeInDm
          ? String(selfSpokeInDm.message_id ?? selfSpokeInDm.id ?? '')
          : null;
        this.commitProbeObservation(
          leased.id,
          leased.generation,
          {
            coverage: 'complete',
            decisionFields: {
              contactedWithinWindow: contacted,
              contactChannel: contacted ? 'p2p_dm' : null,
              evidenceRef: evidenceMsgId || null,
            },
            externalRef: evidenceMsgId || senderId,
            summary: contacted
              ? `本人在 [-5m, +60m] 内已在飞书私聊联系 ${senderName || senderId}`
              : `[-5m, +60m] 内未在飞书私聊发言联系 ${senderName || senderId}`,
          },
          nowMs,
        );
        return true;
      }
    }

    this.commitProbeObservation(
      leased.id,
      leased.generation,
      {
        coverage: 'partial',
        decisionFields: {
          contactedWithinWindow: false,
          contactChannel: null,
          evidenceRef: null,
        },
        externalRef: senderId ?? senderName ?? null,
        summary: '未检测到时间窗内私聊/会议沟通',
      },
      nowMs,
    );
    return true;
  }

  private async refreshGitRefProbe(leased: LiveProbeRecord, nowMs: number): Promise<boolean> {
    const repoPath = String(leased.selector.repoPath ?? '');
    const commitSha = String(leased.selector.commitSha ?? '');
    const targetBranch = String(leased.selector.targetBranch ?? 'HEAD');

    const res = await this.runDomainCommand(
      'git',
      this.gitBin,
      ['merge-base', '--is-ancestor', commitSha, targetBranch],
      { cwd: repoPath || undefined, timeoutMs: 3_000 },
    );

    // `git merge-base --is-ancestor` returns exit code 0 when true, exit code 1 when false, >1 on error
    if (res.code > 1) {
      this.commitProbeObservation(
        leased.id,
        leased.generation,
        {
          coverage: 'unknown',
          decisionFields: leased.decisionFields,
          externalRef: leased.objectKey,
          summary: `Git 分支祖先校验失败: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 120)}`,
          errorClass: res.timedOut ? 'timeout' : 'cli_error',
        },
        nowMs,
      );
      return false;
    }

    const landed = res.code === 0;
    this.commitProbeObservation(
      leased.id,
      leased.generation,
      {
        coverage: 'complete',
        decisionFields: {
          isAncestorOrLanded: landed,
          targetBranch,
        },
        externalRef: commitSha,
        summary: landed
          ? `提交 ${commitSha.slice(0, 8)} 已合入 ${targetBranch}`
          : `提交 ${commitSha.slice(0, 8)} 尚未合入 ${targetBranch}`,
      },
      nowMs,
    );
    return true;
  }

  // ==========================================================================
  // 6. L1 Micro-Model Budget Gate (`maxDailyL1Calls = 50`, Weak-Only Ceiling)
  // ==========================================================================

  private async runL1AmbiguousThreadGate(
    obligationIds: string[],
    nowMs: number,
    budgetMs: number,
  ): Promise<{ l1Calls: number; tokensUsed: number }> {
    if (!this.classifyAmbiguousThread) return { l1Calls: 0, tokensUsed: 0 };

    const dayKey = formatDayKeyUtc8(nowMs);
    let l1Calls = 0;
    let tokensUsed = 0;
    const startMs = Date.now();

    for (const obId of obligationIds) {
      if (Date.now() - startMs >= budgetMs) break;

      const ob = this.recomputeObligationTruth(obId, nowMs);
      // Never spend L1 tokens if already strongly fulfilled, already folded, or manually dismissed!
      if (ob.outcome === 'fulfilled' || ob.attention === 'folded' || ob.manualAttention === 'dismissed') {
        continue;
      }

      const budgetRow = this.getDailyBudgetInternal(dayKey, nowMs);
      if (budgetRow.l1Calls >= this.maxDailyL1Calls) {
        break;
      }

      const inputs = this.getObligationInputs(obId).filter((i) => i.test.op === 'peer_resolved');
      for (const inp of inputs) {
        const probe = this.getProbe(inp.probeId);
        if (!probe) continue;
        if (probe.decisionFields.peerResolvedL0 === true) continue;

        const latestReplyMsgId =
          typeof probe.decisionFields.latestPeerReplyMsgId === 'string'
            ? probe.decisionFields.latestPeerReplyMsgId
            : null;
        if (!latestReplyMsgId) continue;

        const dedupKey = `${ob.id}:${latestReplyMsgId}`;
        const cursorCache =
          probe.cursor.l1Dedup && typeof probe.cursor.l1Dedup === 'object'
            ? (probe.cursor.l1Dedup as Record<string, { verdict: string; reason: string }>)
            : {};

        const cachedVerdict = budgetRow.dedup[dedupKey] ?? cursorCache[dedupKey];
        if (cachedVerdict) {
          // Reuse deduplicated L1 verdict with 0 new model calls!
          if (probe.decisionFields.peerResolvedL1Verdict !== cachedVerdict.verdict) {
            const leased = this.leaseProbe(probe.id, nowMs, 5_000);
            if (leased) {
              this.commitProbeObservation(
                probe.id,
                leased.generation,
                {
                  coverage: probe.coverage,
                  decisionFields: {
                    ...probe.decisionFields,
                    peerResolvedL1Verdict:
                      cachedVerdict.verdict === 'peer_resolved_weak'
                        ? 'peer_resolved_weak'
                        : 'still_needs_user',
                    peerResolvedL1Reason: cachedVerdict.reason,
                  },
                  externalRef: probe.objectKey,
                  summary: cachedVerdict.reason,
                },
                nowMs,
              );
            }
          }
          continue;
        }

        const curBudget = this.getDailyBudgetInternal(dayKey, nowMs);
        if (curBudget.l1Calls >= this.maxDailyL1Calls) break;

        const peerReplyTexts = this.collectPeerReplyTextsForProbe(probe);
        if (peerReplyTexts.length === 0) continue;

        const obligationSummary =
          (ob.clueId ? this.clueSummaryById.get(ob.clueId) : undefined) ??
          `${ob.predicate}:${ob.targetRef}`;
        const triggerText =
          (ob.clueId ? this.clueTriggerTextById.get(ob.clueId) : undefined) ?? obligationSummary;

        const res = await this.classifyAmbiguousThread({
          obligationSummary,
          triggerText,
          peerReplies: peerReplyTexts.slice(-5),
        });

        // Clamp strictly: L1 can ONLY produce `'peer_resolved_weak'` (weak -> folded) or `'still_needs_user'`!
        const safeVerdict: 'peer_resolved_weak' | 'still_needs_user' =
          res.verdict === 'peer_resolved_weak' ? 'peer_resolved_weak' : 'still_needs_user';
        const safeReason = (res.reason || 'L1 轻量线程判别').slice(0, 160);
        const callTokens =
          typeof res.tokensUsed === 'number' && res.tokensUsed >= 0
            ? Math.min(1_000, Math.round(res.tokensUsed))
            : Math.min(
                100,
                Math.max(
                  12,
                  Math.ceil(
                    (obligationSummary.length + triggerText.length + peerReplyTexts.join('\n').length) / 4,
                  ),
                ),
              );

        l1Calls += 1;
        tokensUsed += callTokens;
        this.recordBudgetL1Call(
          dayKey,
          dedupKey,
          { verdict: safeVerdict, reason: safeReason },
          callTokens,
          nowMs,
        );

        const nextL1Dedup = {
          ...cursorCache,
          [dedupKey]: { verdict: safeVerdict, reason: safeReason },
        };
        const leased = this.leaseProbe(probe.id, nowMs, 5_000);
        if (leased) {
          this.commitProbeObservation(
            probe.id,
            leased.generation,
            {
              coverage: probe.coverage,
              decisionFields: {
                ...leased.decisionFields,
                peerResolvedL1Verdict: safeVerdict,
                peerResolvedL1Reason: safeReason,
              },
              cursorPatch: { l1Dedup: nextL1Dedup },
              externalRef: leased.objectKey,
              summary:
                safeVerdict === 'peer_resolved_weak'
                  ? `L1 弱证据折叠：${safeReason}`
                  : `L1 判别仍需本人关注：${safeReason}`,
            },
            nowMs,
          );
        }
      }
    }

    return { l1Calls, tokensUsed };
  }

  private collectPeerReplyTextsForProbe(probe: LiveProbeRecord): string[] {
    const sessionKey = typeof probe.selector.sessionKey === 'string' ? probe.selector.sessionKey : '';
    const bucket = sessionKey ? this.sessionMessages.get(sessionKey) : undefined;
    if (!bucket) return [];
    const peerItems = Array.isArray(probe.decisionFields.peerSubstantiveReplies)
      ? (probe.decisionFields.peerSubstantiveReplies as Array<{ msgId: string }>)
      : [];
    const texts: string[] = [];
    for (const item of peerItems) {
      const found = bucket.get(item.msgId);
      if (found?.text.trim()) {
        texts.push(`${found.senderName || found.senderId || '同事'}: ${found.text.trim()}`);
      }
    }
    return texts;
  }

  // ==========================================================================
  // 7. Parsers for `lark-cli` & `bytedcli` Payloads
  // ==========================================================================

  private extractMeegoUrls(text: string, explicitBugUrl?: string): string[] {
    const seen = new Set<string>();
    const candidates: string[] = [];
    if (explicitBugUrl) candidates.push(explicitBugUrl);
    for (const m of text.matchAll(MEEGO_URL_RE)) {
      if (m[0]) candidates.push(m[0]);
    }
    for (const raw of candidates) {
      const clean = raw.trim().replace(/[.,;!?，。；！？)>\]"']+$/g, '');
      if (/^https?:\/\/meego\.(?:feishu\.cn|larkoffice\.com)\//i.test(clean)) {
        seen.add(clean);
      }
    }
    return [...seen];
  }

  private extractCodebaseMrs(
    text: string,
    defaultRepo?: string,
  ): Array<{ repo: string; mrId: string; objectKey: string; url?: string }> {
    const byKey = new Map<string, { repo: string; mrId: string; objectKey: string; url?: string }>();

    for (const m of text.matchAll(CODEBASE_MR_URL_RE)) {
      const repo = (m[1] ?? '').replace(/\/+$/, '');
      const mrId = m[2] ?? '';
      if (repo && mrId) {
        const objectKey = `${repo}!${mrId}`;
        byKey.set(objectKey, { repo, mrId, objectKey, url: m[0] });
      }
    }

    const strippedUrls = text.replace(/https?:\/\/[^\s)>]+/gi, ' ');
    for (const m of strippedUrls.matchAll(DIRECT_REPO_BANG_MR_RE)) {
      const repo = m[1] ?? '';
      const mrId = m[2] ?? '';
      if (repo && mrId) {
        const objectKey = `${repo}!${mrId}`;
        if (!byKey.has(objectKey)) {
          byKey.set(objectKey, { repo, mrId, objectKey });
        }
      }
    }

    if (byKey.size === 0) {
      const bangMatch = strippedUrls.match(/(?:^|[\s(（])!(\d+)\b/);
      if (bangMatch?.[1]) {
        const mrId = bangMatch[1];
        const repoFromText =
          defaultRepo?.trim() ||
          strippedUrls.match(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/)?.[1];
        if (repoFromText) {
          const objectKey = `${repoFromText}!${mrId}`;
          byKey.set(objectKey, { repo: repoFromText, mrId, objectKey });
        }
      }
    }

    return [...byKey.values()];
  }

  private extractApprovalInstanceCodes(text: string, explicitCode?: string): string[] {
    const seen = new Set<string>();
    if (explicitCode?.trim()) {
      seen.add(explicitCode.trim());
    }
    for (const m of text.matchAll(APPROVAL_QUERY_CODE_RE)) {
      if (m[1]) seen.add(m[1].trim());
    }
    for (const m of text.matchAll(APPROVAL_TEXT_CODE_RE)) {
      if (m[1]) seen.add(m[1].trim());
    }
    return [...seen];
  }

  private extractMessageArray(parsed: unknown): Array<Record<string, unknown>> {
    if (!parsed) return [];
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
    }
    if (typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      for (const key of ['messages', 'items', 'list']) {
        if (Array.isArray(obj[key])) {
          return (obj[key] as unknown[]).filter(
            (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'),
          );
        }
      }
      if (obj.data && typeof obj.data === 'object') {
        return this.extractMessageArray(obj.data);
      }
    }
    return [];
  }

  private extractSenderTuple(msg: Record<string, unknown>): {
    id: string;
    name: string;
    type: string;
  } {
    const senderObj =
      msg.sender && typeof msg.sender === 'object' && !Array.isArray(msg.sender)
        ? (msg.sender as Record<string, unknown>)
        : undefined;
    const id = String(
      senderObj?.id ??
        senderObj?.sender_id ??
        senderObj?.open_id ??
        senderObj?.user_id ??
        msg.sender_id ??
        msg.open_id ??
        '',
    ).trim();
    const name = String(
      senderObj?.name ?? senderObj?.sender_name ?? msg.sender_name ?? '',
    ).trim();
    const type = String(
      senderObj?.sender_type ?? senderObj?.type ?? msg.sender_type ?? 'user',
    )
      .trim()
      .toLowerCase();
    return { id, name, type };
  }

  private extractMessageContentText(msg: Record<string, unknown>): string {
    if (typeof msg.text === 'string' && msg.text.trim()) return msg.text;
    if (typeof msg.content === 'string') {
      const raw = msg.content.trim();
      if (raw.startsWith('{') && raw.endsWith('}')) {
        const inner = safeParseJsonObject(raw);
        if (typeof inner.text === 'string') return inner.text;
      }
      return raw;
    }
    if (msg.body && typeof msg.body === 'object') {
      const bodyObj = msg.body as Record<string, unknown>;
      if (typeof bodyObj.content === 'string') {
        const inner = safeParseJsonObject(bodyObj.content);
        if (typeof inner.text === 'string') return inner.text;
        return bodyObj.content;
      }
    }
    return '';
  }

  private parseMgetMessages(stdout: string): Map<string, ParsedImMessageSnapshot> {
    const out = new Map<string, ParsedImMessageSnapshot>();
    const msgs = this.extractMessageArray(safeParseJsonUnknown(stdout));

    for (const raw of msgs) {
      const messageId = String(raw.message_id ?? raw.msg_id ?? raw.id ?? '').trim();
      if (!messageId) continue;

      const deleted = Boolean(raw.deleted === true || raw.recalled === true);
      const countsByEmoji: Record<string, number> = {};
      const detailsByEmoji: Record<string, number> = {};
      const selfAckSet = new Set<string>();
      let totalDetailsCount = 0;

      const reactionsRaw = raw.reactions;
      if (reactionsRaw && typeof reactionsRaw === 'object' && !Array.isArray(reactionsRaw)) {
        const rObj = reactionsRaw as Record<string, unknown>;
        const rawCounts = rObj.counts ?? rObj.reaction_count;
        if (Array.isArray(rawCounts)) {
          for (const c of rawCounts) {
            if (!c || typeof c !== 'object') continue;
            const cObj = c as Record<string, unknown>;
            const emojiKey = String(cObj.reaction_type ?? cObj.emoji_type ?? cObj.type ?? '').toUpperCase();
            const cnt = Number(cObj.count ?? 0);
            if (emojiKey && cnt > 0) {
              countsByEmoji[emojiKey] = (countsByEmoji[emojiKey] ?? 0) + cnt;
            }
          }
        } else if (rawCounts && typeof rawCounts === 'object') {
          for (const [k, v] of Object.entries(rawCounts as Record<string, unknown>)) {
            const emojiKey = k.toUpperCase();
            const cnt = Number(v ?? 0);
            if (emojiKey && cnt > 0) {
              countsByEmoji[emojiKey] = (countsByEmoji[emojiKey] ?? 0) + cnt;
            }
          }
        }

        const detailsArr = Array.isArray(rObj.details)
          ? rObj.details
          : Array.isArray(rObj.items)
            ? rObj.items
            : [];
        for (const d of detailsArr) {
          if (!d || typeof d !== 'object') continue;
          totalDetailsCount += 1;
          const dObj = d as Record<string, unknown>;
          const rtObj =
            dObj.reaction_type && typeof dObj.reaction_type === 'object'
              ? (dObj.reaction_type as Record<string, unknown>)
              : undefined;
          const rawEmoji = String(
            dObj.emoji_type ?? rtObj?.emoji_type ?? dObj.reaction_type ?? '',
          );
          const emojiUpper = rawEmoji.toUpperCase();
          if (emojiUpper) {
            detailsByEmoji[emojiUpper] = (detailsByEmoji[emojiUpper] ?? 0) + 1;
          }

          const opObj =
            dObj.operator && typeof dObj.operator === 'object'
              ? (dObj.operator as Record<string, unknown>)
              : undefined;
          const opId = String(
            opObj?.operator_id ??
              opObj?.user_id ??
              opObj?.open_id ??
              opObj?.id ??
              dObj.operator_id ??
              dObj.user_id ??
              dObj.open_id ??
              '',
          );
          const opName = String(
            opObj?.name ?? dObj.operator_name ?? dObj.user_name ?? dObj.name ?? '',
          );
          const normAck = normalizeAckEmoji(rawEmoji);
          if (normAck && this.matchesSelfIdentity(opId, opName)) {
            selfAckSet.add(normAck);
          }
        }
      }

      const anchoredSelfReplyIds: string[] = [];
      const peerReplies: ParsedImMessageSnapshot['peerReplies'] = [];
      const threadReplies = Array.isArray(raw.thread_replies) ? raw.thread_replies : [];

      for (const tr of threadReplies) {
        if (!tr || typeof tr !== 'object') continue;
        const trObj = tr as Record<string, unknown>;
        const replyId = String(trObj.message_id ?? trObj.id ?? '').trim();
        if (!replyId || replyId === messageId) continue;
        const sender = this.extractSenderTuple(trObj);
        const text = this.extractMessageContentText(trObj).trim();
        const occurredAt = parseTimestampMs(trObj.create_time ?? trObj.occurred_at);

        if (this.matchesSelfIdentity(sender.id, sender.name)) {
          anchoredSelfReplyIds.push(replyId);
        } else if (sender.type !== 'bot' && sender.type !== 'app' && text) {
          peerReplies.push({
            msgId: replyId,
            senderId: sender.id,
            senderName: sender.name,
            text,
            occurredAt,
          });
        }
      }

      out.set(messageId, {
        messageId,
        deleted,
        countsByEmoji,
        detailsByEmoji,
        totalDetailsCount,
        selfAckEmojis: [...selfAckSet].sort(),
        anchoredSelfReplyIds: anchoredSelfReplyIds.sort(),
        unquotedSelfReplies: [],
        peerReplies,
      });
    }

    return out;
  }

  private parseReadStatusMap(stdout: string): Map<string, boolean> {
    const map = new Map<string, boolean>();
    const parsed = safeParseJsonObject(stdout);
    const dataObj =
      parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
        ? (parsed.data as Record<string, unknown>)
        : parsed;
    const items = Array.isArray(dataObj.items) ? dataObj.items : [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const obj = raw as Record<string, unknown>;
      const mId = String(obj.message_id ?? obj.id ?? '').trim();
      const isRead = Boolean(obj.is_read ?? obj.read);
      if (mId) {
        map.set(mId, isRead);
      }
    }
    return map;
  }

  private parseMeegoWorkitemPayload(stdout: string): {
    status: string;
    isTerminalClosed: boolean;
    assignees: string[];
    assignedToSelf: boolean | null;
    assigneeChangedAwayFromSelf: boolean;
  } {
    const root = safeParseJsonObject(stdout);
    const data =
      root.data && typeof root.data === 'object' && !Array.isArray(root.data)
        ? (root.data as Record<string, unknown>)
        : root.work_item && typeof root.work_item === 'object'
          ? (root.work_item as Record<string, unknown>)
          : root;

    let statusRaw = '';
    for (const k of ['status', 'state', 'sub_stage', 'work_item_status']) {
      const val = data[k];
      if (typeof val === 'string' && val.trim()) {
        statusRaw = val.trim();
        break;
      }
      if (val && typeof val === 'object') {
        const vObj = val as Record<string, unknown>;
        const nested = vObj.state_key ?? vObj.name ?? vObj.value ?? vObj.status;
        if (typeof nested === 'string' && nested.trim()) {
          statusRaw = nested.trim();
          break;
        }
      }
    }

    const assigneeSet = new Set<string>();
    const collectOwners = (val: unknown): void => {
      if (!val) return;
      if (typeof val === 'string' && val.trim()) {
        assigneeSet.add(val.trim());
        return;
      }
      if (Array.isArray(val)) {
        for (const item of val) collectOwners(item);
        return;
      }
      if (typeof val === 'object') {
        const obj = val as Record<string, unknown>;
        for (const k of ['user_key', 'open_id', 'email', 'username', 'name', 'id', 'owners']) {
          if (obj[k] !== undefined) collectOwners(obj[k]);
        }
      }
    };

    for (const key of ['assignee', 'assignees', 'owners', 'current_owners', 'role_owners']) {
      collectOwners(data[key]);
    }
    if (Array.isArray(data.fields)) {
      for (const f of data.fields) {
        if (!f || typeof f !== 'object') continue;
        const fObj = f as Record<string, unknown>;
        const fKey = String(fObj.field_key ?? fObj.key ?? '').toLowerCase();
        if (fKey === 'work_item_status' && !statusRaw) {
          collectOwners(fObj.field_value);
          if (typeof fObj.field_value === 'string') statusRaw = fObj.field_value;
        }
        if (fKey.includes('owner') || fKey.includes('assignee')) {
          collectOwners(fObj.field_value ?? fObj.value);
        }
      }
    }

    const normalizedStatus = statusRaw.trim().toLowerCase() || 'open';
    const isTerminalClosed =
      Boolean(data.closed === true || data.is_closed === true) ||
      MEEGO_CLOSED_STATUS_RE.test(normalizedStatus);

    const assignees = [...assigneeSet].sort();
    const hasSelfIdentityConfigured = Boolean(
      this.selfUserId || this.selfUserName || this.selfEmail || this.selfUserKey,
    );
    const assignedToSelf =
      assignees.length === 0 || !hasSelfIdentityConfigured
        ? null
        : assignees.some((a) => this.matchesSelfIdentity(a, a));
    const assigneeChangedAwayFromSelf =
      hasSelfIdentityConfigured && assignees.length > 0 && assignedToSelf === false;

    return {
      status: normalizedStatus,
      isTerminalClosed,
      assignees,
      assignedToSelf,
      assigneeChangedAwayFromSelf,
    };
  }

  private parseCodebaseMrPayload(stdout: string): {
    state: string;
    isMergedOrClosed: boolean;
    selfApproved: boolean;
  } {
    const root = safeParseJsonObject(stdout);
    const data =
      root.data && typeof root.data === 'object' && !Array.isArray(root.data)
        ? (root.data as Record<string, unknown>)
        : root;

    const rawState = String(data.state ?? data.status ?? 'open')
      .trim()
      .toLowerCase();
    const isMergedOrClosed =
      Boolean(data.merged === true) ||
      rawState === 'merged' ||
      rawState === 'closed' ||
      rawState === 'abandoned';

    let selfApproved = false;
    const reviewers = Array.isArray(data.reviewers)
      ? data.reviewers
      : Array.isArray(data.approvals)
        ? data.approvals
        : [];
    for (const r of reviewers) {
      if (!r || typeof r !== 'object') continue;
      const rObj = r as Record<string, unknown>;
      const who = String(rObj.username ?? rObj.email ?? rObj.user_id ?? rObj.name ?? '');
      const st = String(rObj.state ?? rObj.status ?? '').toLowerCase();
      if (
        (st === 'approved' || rObj.approved === true) &&
        this.matchesSelfIdentity(who, String(rObj.name ?? ''))
      ) {
        selfApproved = true;
      }
    }

    return {
      state: rawState || 'open',
      isMergedOrClosed,
      selfApproved,
    };
  }

  private parseApprovalInstancePayload(stdout: string): {
    instanceStatus: string;
    selfTaskStatus: string | null;
    isSettledForSelf: boolean;
  } {
    const root = safeParseJsonObject(stdout);
    const data =
      root.data && typeof root.data === 'object' && !Array.isArray(root.data)
        ? (root.data as Record<string, unknown>)
        : root;

    const instanceStatus = String(data.status ?? 'PENDING')
      .trim()
      .toUpperCase();
    let selfTaskStatus: string | null = null;
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];

    for (const t of tasks) {
      if (!t || typeof t !== 'object') continue;
      const tObj = t as Record<string, unknown>;
      const uid = String(tObj.user_id ?? tObj.open_id ?? '');
      const uname = String(tObj.user_name ?? tObj.name ?? '');
      if (this.matchesSelfIdentity(uid, uname)) {
        selfTaskStatus = String(tObj.status ?? '')
          .trim()
          .toUpperCase();
        if (selfTaskStatus === 'PENDING') break;
      }
    }

    const instanceDone = ['APPROVED', 'REJECTED', 'CANCELED', 'CANCELLED', 'DELETED'].includes(
      instanceStatus,
    );
    const selfNodeDone =
      selfTaskStatus !== null &&
      ['APPROVED', 'REJECTED', 'TRANSFERRED', 'DONE'].includes(selfTaskStatus);

    return {
      instanceStatus,
      selfTaskStatus,
      isSettledForSelf: instanceDone || selfNodeDone,
    };
  }

  // ==========================================================================
  // 8. SQLite Persistence & Query Helpers
  // ==========================================================================

  private upsertProbe(input: {
    adapter: EpistemicProbeAdapter;
    objectKind: string;
    objectKey: string;
    selector: Record<string, unknown>;
  }): LiveProbeRecord {
    const existing = this.stmt(
        `SELECT * FROM v1_live_probes
         WHERE adapter = ? AND object_kind = ? AND object_key = ?`,
      )
      .get(input.adapter, input.objectKind, input.objectKey) as Record<string, unknown> | undefined;

    if (existing) {
      const curSelector = safeParseJsonObject(String(existing.selector_json ?? '{}'));
      const mergedSelector = { ...curSelector, ...input.selector };
      this.stmt(`UPDATE v1_live_probes SET selector_json = ? WHERE id = ?`)
        .run(JSON.stringify(mergedSelector), String(existing.id));
      return this.getProbe(String(existing.id))!;
    }

    const id = `prb_${shortStableHash(`${input.adapter}|${input.objectKind}|${input.objectKey}`)}`;
    this.stmt(
        `INSERT INTO v1_live_probes (
          id, adapter, object_kind, object_key, selector_json, cursor_json,
          decision_fields_json, fingerprint, coverage, unchanged_streak,
          last_ok_at, valid_until, next_due_at, lease_until, generation, fail_count, last_error
        ) VALUES (?, ?, ?, ?, ?, '{}', '{}', NULL, 'unknown', 0, NULL, 0, 0, 0, 0, 0, NULL)`,
      )
      .run(id, input.adapter, input.objectKind, input.objectKey, JSON.stringify(input.selector));

    return this.getProbe(id)!;
  }

  private upsertObligation(input: {
    clueId: string | null;
    loopId: string | null;
    sessionKey: string;
    predicate: ObligationPredicate;
    targetRef: string;
    actorRef: string | null;
    triggerMsgId: string | null;
    triggerOccurredAt: number;
    nowMs: number;
  }): string {
    const ownerAnchor = input.clueId ?? input.loopId ?? input.sessionKey;
    const id = `ob_${shortStableHash(`${ownerAnchor}|${input.predicate}|${input.targetRef}`)}`;

    this.stmt(
        `INSERT INTO v1_obligations (
          id, clue_id, loop_id, session_key, predicate, target_ref, actor_ref,
          trigger_msg_id, trigger_occurred_at, outcome, attention, evidence_grade,
          resolution_summary, manual_override_rev, manual_attention, active_justifications_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'normal', 'insufficient', NULL, 0, NULL, '[]', ?)
        ON CONFLICT(id) DO UPDATE SET
          session_key = excluded.session_key,
          actor_ref = COALESCE(excluded.actor_ref, v1_obligations.actor_ref),
          trigger_msg_id = COALESCE(excluded.trigger_msg_id, v1_obligations.trigger_msg_id)`,
      )
      .run(
        id,
        input.clueId,
        input.loopId,
        input.sessionKey,
        input.predicate,
        input.targetRef,
        input.actorRef,
        input.triggerMsgId,
        input.triggerOccurredAt,
        input.nowMs,
      );

    return id;
  }

  private replaceObligationInputs(
    obligationId: string,
    clauses: Array<{
      clauseId: string;
      slot: number;
      probeId: string;
      expectedGrade: 'strong' | 'weak';
      test: ObligationInputTestSpec;
    }>,
  ): void {
    this.stmt(`DELETE FROM v1_obligation_inputs WHERE obligation_id = ?`)
      .run(obligationId);
    const ins = this.stmt(
      `INSERT INTO v1_obligation_inputs (
        obligation_id, clause_id, slot, probe_id, expected_grade, test_json
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const c of clauses) {
      ins.run(obligationId, c.clauseId, c.slot, c.probeId, c.expectedGrade, JSON.stringify(c.test));
    }
  }

  private getSubscribedObligationIds(probeId: string): string[] {
    const rows = this.stmt(
        `SELECT DISTINCT obligation_id FROM v1_obligation_inputs WHERE probe_id = ?`,
      )
      .all(probeId) as Array<{ obligation_id: string }>;
    return rows.map((r) => String(r.obligation_id));
  }

  getObligationInputs(obligationId: string): ObligationInputRecord[] {
    const rows = this.stmt(
        `SELECT * FROM v1_obligation_inputs
         WHERE obligation_id = ?
         ORDER BY clause_id ASC, slot ASC`,
      )
      .all(obligationId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      obligationId: String(r.obligation_id),
      clauseId: String(r.clause_id),
      slot: Number(r.slot),
      probeId: String(r.probe_id),
      expectedGrade: r.expected_grade === 'strong' ? 'strong' : 'weak',
      test: JSON.parse(String(r.test_json)) as ObligationInputTestSpec,
    }));
  }

  getObligation(id: string): EpistemicObligationRecord | null {
    const row = this.stmt(`SELECT * FROM v1_obligations WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapObligationRow(row) : null;
  }

  getObligationsForClue(clueId: string): EpistemicObligationRecord[] {
    const rows = this.stmt(`SELECT * FROM v1_obligations WHERE clue_id = ? ORDER BY trigger_occurred_at ASC, id ASC`)
      .all(clueId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapObligationRow(r));
  }

  listObligationsForSession(sessionKey: string): EpistemicObligationRecord[] {
    const rows = this.stmt(
        `SELECT * FROM v1_obligations WHERE session_key = ? ORDER BY trigger_occurred_at ASC, id ASC`,
      )
      .all(sessionKey) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapObligationRow(r));
  }

  private selectTargetObligations(
    clueIds?: string[],
    sessionKey?: string,
  ): EpistemicObligationRecord[] {
    if (clueIds && clueIds.length > 0) {
      const out: EpistemicObligationRecord[] = [];
      for (const cid of clueIds) {
        out.push(...this.getObligationsForClue(cid));
      }
      return out;
    }
    if (sessionKey) {
      return this.listObligationsForSession(sessionKey);
    }
    const rows = this.stmt(`SELECT * FROM v1_obligations ORDER BY trigger_occurred_at ASC, id ASC`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapObligationRow(r));
  }

  getProbe(probeId: string): LiveProbeRecord | null {
    const row = this.stmt(`SELECT * FROM v1_live_probes WHERE id = ?`).get(probeId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProbeRow(row) : null;
  }

  listProbes(adapter?: EpistemicProbeAdapter): LiveProbeRecord[] {
    const rows = adapter
      ? (this.stmt(`SELECT * FROM v1_live_probes WHERE adapter = ? ORDER BY id ASC`)
          .all(adapter) as Array<Record<string, unknown>>)
      : (this.stmt(`SELECT * FROM v1_live_probes ORDER BY id ASC`)
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapProbeRow(r));
  }

  listFoldedClues(sessionKey?: string): FoldedExternalClue[] {
    const rows = sessionKey
      ? (this.stmt(
            `SELECT DISTINCT clue_id FROM v1_obligations
             WHERE session_key = ? AND clue_id IS NOT NULL AND attention = 'folded'`,
          )
          .all(sessionKey) as Array<{ clue_id: string }>)
      : (this.stmt(
            `SELECT DISTINCT clue_id FROM v1_obligations
             WHERE clue_id IS NOT NULL AND attention = 'folded'`,
          )
          .all() as Array<{ clue_id: string }>);

    const out: FoldedExternalClue[] = [];
    for (const r of rows) {
      const cid = String(r.clue_id);
      const obs = this.getObligationsForClue(cid);
      if (this.classifyClueAggregateState(obs) !== 'folded') continue;
      const foldedOb = obs.find((o) => o.outcome === 'open' && o.attention === 'folded') ?? obs[0]!;
      const primaryReceipt = this.listReceiptsForClue(cid, 1)[0];
      const extRef = primaryReceipt?.externalRef ?? undefined;
      out.push({
        clueId: cid,
        sessionKey: foldedOb.sessionKey,
        sessionTitle: this.clueSessionTitleById.get(cid) ?? foldedOb.sessionKey,
        summary: this.clueSummaryById.get(cid) ?? foldedOb.targetRef,
        reason: foldedOb.resolutionSummary ?? '疑似已在外部跟进（可随时恢复待办）',
        evidenceGrade: 'weak',
        ...(primaryReceipt ? { adapter: primaryReceipt.adapter } : {}),
        ...(extRef ? { externalRef: extRef } : {}),
        ...(extRef && /^https?:\/\//i.test(extRef) ? { externalUrl: extRef } : {}),
        canRestore: true,
        foldedAt: foldedOb.updatedAt,
      });
    }
    return out;
  }

  listReceiptsForClue(clueId: string, limit = 20): EpistemicProbeReceipt[] {
    const rows = this.stmt(
        `SELECT r.*, p.adapter, p.unchanged_streak, p.valid_until
         FROM v1_probe_receipts r
         JOIN v1_live_probes p ON p.id = r.probe_id
         WHERE r.probe_id IN (
           SELECT DISTINCT inp.probe_id
           FROM v1_obligation_inputs inp
           JOIN v1_obligations ob ON ob.id = inp.obligation_id
           WHERE ob.clue_id = ?
         )
         ORDER BY r.observed_at DESC, r.generation DESC
         LIMIT ?`,
      )
      .all(clueId, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapReceiptRow(r, clueId));
  }

  listReceiptsForSession(sessionKey: string, limit = 30): EpistemicProbeReceipt[] {
    const rows = this.stmt(
        `SELECT r.*, p.adapter, p.unchanged_streak, p.valid_until
         FROM v1_probe_receipts r
         JOIN v1_live_probes p ON p.id = r.probe_id
         WHERE r.probe_id IN (
           SELECT DISTINCT inp.probe_id
           FROM v1_obligation_inputs inp
           JOIN v1_obligations ob ON ob.id = inp.obligation_id
           WHERE ob.session_key = ?
         )
         ORDER BY r.observed_at DESC, r.generation DESC
         LIMIT ?`,
      )
      .all(sessionKey, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapReceiptRow(r));
  }

  getDailyBudget(dayKey = formatDayKeyUtc8(this.now())): EpistemicBudgetRecord {
    const internal = this.getDailyBudgetInternal(dayKey, this.now());
    return {
      dayKey: internal.dayKey,
      l1Calls: internal.l1Calls,
      tokensUsed: internal.tokensUsed,
      l0Hits: internal.l0Hits,
      maxDailyL1Calls: this.maxDailyL1Calls,
      updatedAt: internal.updatedAt,
    };
  }

  private getDailyBudgetInternal(
    dayKey: string,
    nowMs: number,
  ): {
    dayKey: string;
    l1Calls: number;
    tokensUsed: number;
    l0Hits: number;
    dedup: Record<string, { verdict: string; reason: string }>;
    updatedAt: number;
  } {
    const row = this.stmt(`SELECT * FROM v1_epistemic_budget WHERE day_key = ?`)
      .get(dayKey) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        dayKey,
        l1Calls: 0,
        tokensUsed: 0,
        l0Hits: 0,
        dedup: {},
        updatedAt: nowMs,
      };
    }
    return {
      dayKey: String(row.day_key),
      l1Calls: Number(row.l1_calls ?? 0),
      tokensUsed: Number(row.tokens_used ?? 0),
      l0Hits: Number(row.l0_hits ?? 0),
      dedup: safeParseJsonObject(String(row.dedup_json ?? '{}')) as Record<
        string,
        { verdict: string; reason: string }
      >,
      updatedAt: Number(row.updated_at ?? nowMs),
    };
  }

  private recordBudgetL0Hits(dayKey: string, deltaHits: number, nowMs: number): void {
    this.stmt(
        `INSERT INTO v1_epistemic_budget (day_key, l1_calls, tokens_used, l0_hits, dedup_json, updated_at)
         VALUES (?, 0, 0, ?, '{}', ?)
         ON CONFLICT(day_key) DO UPDATE SET
           l0_hits = v1_epistemic_budget.l0_hits + excluded.l0_hits,
           updated_at = excluded.updated_at`,
      )
      .run(dayKey, deltaHits, nowMs);
  }

  private recordBudgetL1Call(
    dayKey: string,
    dedupKey: string,
    entry: { verdict: string; reason: string },
    tokensDelta: number,
    nowMs: number,
  ): void {
    const cur = this.getDailyBudgetInternal(dayKey, nowMs);
    const nextDedup = { ...cur.dedup, [dedupKey]: entry };
    this.stmt(
        `INSERT INTO v1_epistemic_budget (day_key, l1_calls, tokens_used, l0_hits, dedup_json, updated_at)
         VALUES (?, 1, ?, 0, ?, ?)
         ON CONFLICT(day_key) DO UPDATE SET
           l1_calls = v1_epistemic_budget.l1_calls + 1,
           tokens_used = v1_epistemic_budget.tokens_used + excluded.tokens_used,
           dedup_json = excluded.dedup_json,
           updated_at = excluded.updated_at`,
      )
      .run(dayKey, tokensDelta, JSON.stringify(nextDedup), nowMs);
  }

  private mapObligationRow(r: Record<string, unknown>): EpistemicObligationRecord {
    let justifications: ActiveJustificationItem[] = [];
    try {
      const parsed: unknown = JSON.parse(String(r.active_justifications_json ?? '[]'));
      if (Array.isArray(parsed)) {
        justifications = parsed as ActiveJustificationItem[];
      }
    } catch {
      justifications = [];
    }

    return {
      id: String(r.id),
      clueId: r.clue_id !== null && r.clue_id !== undefined ? String(r.clue_id) : null,
      loopId: r.loop_id !== null && r.loop_id !== undefined ? String(r.loop_id) : null,
      sessionKey: String(r.session_key),
      predicate: String(r.predicate) as ObligationPredicate,
      targetRef: String(r.target_ref),
      actorRef: r.actor_ref !== null && r.actor_ref !== undefined ? String(r.actor_ref) : null,
      triggerMsgId:
        r.trigger_msg_id !== null && r.trigger_msg_id !== undefined
          ? String(r.trigger_msg_id)
          : null,
      triggerOccurredAt: Number(r.trigger_occurred_at),
      outcome: String(r.outcome) as ObligationOutcome,
      attention: String(r.attention) as ObligationAttention,
      evidenceGrade:
        r.evidence_grade !== null && r.evidence_grade !== undefined
          ? (String(r.evidence_grade) as EvidenceGrade)
          : null,
      resolutionSummary:
        r.resolution_summary !== null && r.resolution_summary !== undefined
          ? String(r.resolution_summary)
          : null,
      manualOverrideRev: Number(r.manual_override_rev ?? 0),
      manualAttention:
        r.manual_attention !== null && r.manual_attention !== undefined
          ? String(r.manual_attention)
          : null,
      activeJustifications: justifications,
      updatedAt: Number(r.updated_at),
    };
  }

  private mapProbeRow(r: Record<string, unknown>): LiveProbeRecord {
    return {
      id: String(r.id),
      adapter: String(r.adapter) as EpistemicProbeAdapter,
      objectKind: String(r.object_kind),
      objectKey: String(r.object_key),
      selector: safeParseJsonObject(String(r.selector_json ?? '{}')),
      cursor: safeParseJsonObject(String(r.cursor_json ?? '{}')),
      decisionFields: safeParseJsonObject(String(r.decision_fields_json ?? '{}')),
      fingerprint:
        r.fingerprint !== null && r.fingerprint !== undefined ? String(r.fingerprint) : null,
      coverage: String(r.coverage ?? 'unknown') as ProbeCoverage,
      unchangedStreak: Number(r.unchanged_streak ?? 0),
      lastOkAt:
        r.last_ok_at !== null && r.last_ok_at !== undefined ? Number(r.last_ok_at) : null,
      validUntil: Number(r.valid_until ?? 0),
      nextDueAt: Number(r.next_due_at ?? 0),
      leaseUntil: Number(r.lease_until ?? 0),
      generation: Number(r.generation ?? 0),
      failCount: Number(r.fail_count ?? 0),
      lastError:
        r.last_error !== null && r.last_error !== undefined ? String(r.last_error) : null,
    };
  }

  private mapReceiptRow(r: Record<string, unknown>, clueId?: string): EpistemicProbeReceipt {
    const adapter = String(r.adapter ?? 'lark_im_message') as EpistemicProbeAdapter;
    const cliDomain = adapterToCliDomain(adapter);
    const summary = String(r.summary ?? '');
    const externalRef =
      r.external_ref !== null && r.external_ref !== undefined ? String(r.external_ref) : null;
    const errorClass =
      r.error_class !== null && r.error_class !== undefined ? String(r.error_class) : null;

    const adapterTitleMap: Record<EpistemicProbeAdapter, string> = {
      lark_im_message: '飞书消息与反应探针',
      lark_thread: '飞书话题回复探针',
      lark_p2p_contact: '跨私聊/会议联动探针',
      meego_workitem: 'Meego 工单状态探针',
      codebase_mr: 'Codebase MR 评审探针',
      lark_approval: '飞书审批单节点探针',
      git_ref: 'Git 提交合入探针',
    };

    const statusTone: EpistemicProbeReceipt['statusTone'] = errorClass
      ? 'vermilion'
      : summary.startsWith('L1 ')
        ? 'amber'
        : /(?:已结案|已处理|已合入|本人直接回复|本人表态|本人已回复|已变更为|已 Approved)/.test(summary)
          ? 'mint'
          : 'neutral';

    return {
      id: String(r.id),
      probeId: String(r.probe_id),
      ...(clueId ? { clueId } : {}),
      adapter,
      cliDomain,
      title: adapterTitleMap[adapter] ?? adapter,
      generation: Number(r.generation ?? 0),
      observedAt: Number(r.observed_at),
      coverage: String(r.coverage ?? 'unknown') as ProbeCoverage,
      decisionFields: safeParseJsonObject(String(r.decision_fields_json ?? '{}')),
      fingerprint: String(r.fingerprint),
      unchangedStreak: Number(r.unchanged_streak ?? 0),
      validUntil: Number(r.valid_until ?? 0),
      externalRef,
      ...(externalRef && /^https?:\/\//i.test(externalRef) ? { externalUrl: externalRef } : {}),
      summary,
      statusTone,
      statusBadge: errorClass ? '探针异常' : summary.startsWith('L1 ') ? 'L1 弱证据' : 'L0 · 0 tok',
      tokensUsed: summary.startsWith('L1 ') ? 1 : 0,
      errorClass,
    };
  }
}
