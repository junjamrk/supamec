export type CardType = 'ready' | 'choose' | 'ask' | 'report';
export type CardChannel = 'interrupt' | 'decide' | 'digest' | 'silent';
export type CardState = 'open' | 'done' | 'collapsed';

export type JobScenario = 's1_reply' | 's2_soc' | 's3_meego' | 's4_meeting' | 's5_spec';
export type JobState =
  | 'queued'
  | 'running'
  | 'awaiting_decision'
  | 'waiting_reply'
  | 'done'
  | 'reported'
  | 'cancelled';

export type DecisionVia = 'mac' | 'web' | 'feishu' | 'grant';
export type LedgerOutcome = 'ok' | 'failed' | 'unknown' | 'undone';

export type GrantKind =
  | 'feishu.simple_reply'
  | 'meego.comment'
  | 'todo.create'
  | 'git.draft_pr';

export const ALLOWED_GRANT_KINDS: ReadonlySet<string> = new Set<GrantKind>([
  'feishu.simple_reply',
  'meego.comment',
  'todo.create',
  'git.draft_pr',
]);

export type OpType =
  | 'feishu.reply'
  | 'feishu.send'
  | 'git.draft_pr'
  | 'git.push_pr'
  | 'meego.comment'
  | 'meego.transition'
  | 'mitigation.revert_pr'
  | 'mitigation.cmd'
  | 'todo.create'
  | 'wait.start'
  | 'config.bind_repo'
  | 'policy.demote'
  | 'memory.apply_style'
  | 'grant.offer'
  | 'aiu.dispatch'
  | 'job.choose'
  | 'job.resume'
  | 'card.dismiss'
  | 'calibration.vote';

export interface ExecutionOp {
  op: OpType;
  grant_kind?: GrantKind;
  target?: string;
  params: Record<string, unknown>;
}

export interface CardButton {
  id: string;
  label: string;
  primary?: boolean;
  style?: 'primary' | 'default' | 'danger';
  ops?: ExecutionOp[];
  action?: 'execute' | 'open_detail' | 'handoff_terminal' | 'dismiss' | 'less_like_this' | 'grant_offer';
}

export interface GrillQuestion {
  id: string;
  q: string;
  recommended: string;
  why: string;
  answer?: string;
}

export interface CardDetail {
  scenario?: JobScenario;
  chat_id?: string;
  message_id?: string;
  sender_id?: string;
  sender_name?: string;
  draft?: string;
  original_draft?: string;
  evidence?: string[];
  hypotheses?: string[];
  minimal_ask?: string;
  seam?: string;
  diff?: string;
  diff_stat?: { files: number; insertions: number; deletions: number };
  repo_path?: string;
  worktree_path?: string;
  branch?: string;
  base_branch?: string;
  service_id?: string;
  meego_url?: string;
  meego_id?: string;
  meego_status?: string;
  alert_fp?: string;
  alert_recovered?: boolean;
  merged_hits?: number;
  would_interrupt?: boolean;
  calibration_pending?: boolean;
  review_judgments?: string[];
  questions?: GrillQuestion[];
  grill_round?: number;
  spec_markdown?: string;
  meeting_id?: string;
  collapse_reason?: string;
  last_outcome?: LedgerOutcome;
  last_ledger_id?: string;
  grant_candidate?: { kind: GrantKind; target: string; label?: string };
  policy_key?: string;
  choice_ops?: Record<string, ExecutionOp[]>;
  freshness?: {
    chat_id?: string;
    after_msg_id?: string;
    meego_url?: string;
    expected_meego_status?: string;
    alert_fp?: string;
    worktree_path?: string;
    base_branch?: string;
    main_head_sha?: string;
  };
}

export interface Card {
  thread_key: string;
  job_id: string | null;
  type: CardType;
  channel: CardChannel;
  lines: string[];
  buttons: CardButton[];
  links: Record<string, string>;
  codex_thread: string | null;
  payload_sha: string;
  state: CardState;
  feishu_msg_id: string | null;
  grant_offer: boolean;
  detail: CardDetail;
  updated_at: number;
}

export interface EventRecord {
  id?: number;
  source: string;
  ext_id: string;
  chat_id: string;
  sender_id: string;
  kind: string;
  fp: string | null;
  score: number;
  channel: CardChannel;
  payload: Record<string, unknown>;
  received_at: number;
}

export interface FingerprintRecord {
  fp: string;
  scenario: string;
  group_until: number | null;
  inflight_job: string | null;
  cooldown_until: number | null;
  hits: number;
  first_seen: number;
  last_seen: number;
}

export interface JobRecord {
  id: string;
  scenario: JobScenario;
  fp: string | null;
  thread_key: string;
  service: string | null;
  worktree: string | null;
  state: JobState;
  round: number;
  codex_thread: string | null;
  heartbeat_at: number;
  result: Record<string, unknown> | null;
  created_at: number;
}

export interface UndoDescriptor {
  op: OpType;
  params: Record<string, unknown>;
  receipt: Record<string, unknown>;
}

export interface LedgerRecord {
  id: string;
  thread_key: string;
  choice: string;
  ops: ExecutionOp[];
  payload_sha: string;
  idem_key: string;
  via: DecisionVia;
  decided_at: number;
  executed_at: number | null;
  outcome: LedgerOutcome;
  receipt: Record<string, unknown>;
  undo: UndoDescriptor[] | null;
}

export interface GrantRecord {
  kind: GrantKind;
  target: string;
  granted_at: number;
  expires_at: number;
  daily_cap: number;
  used_today: number;
}

export interface WaitRecord {
  job_id: string;
  chat_id: string;
  after_msg_id: string;
  deadline: number;
  nudged: number;
}

export interface PolicyRecord {
  key: string;
  demote: number;
  created_at: number;
}

export interface UserStateSnapshot {
  idle: number;
  front_app: string;
  mic_busy: boolean;
  locked: boolean;
  focus: string;
  in_meeting: boolean;
  updated_at: number;
}

export interface MeetingRecord {
  id: string;
  cal_event: string | null;
  started_at: number;
  ended_at: number | null;
  dir: string;
  whispers: number;
}

export type WhisperKind = 'conflict' | 'gap' | 'owner' | 'mentioned';

export interface WhisperEntry {
  id?: number;
  meeting_id: string;
  kind: WhisperKind;
  icon: '⚡' | '❓' | '👤' | '🎯';
  text: string;
  source_quote?: string;
  topic: string;
  confidence: number;
  latency_ms: number;
  bookmarked?: boolean;
  created_at: number;
}

export interface TranscriptEntry {
  id?: number;
  meeting_id: string;
  track: 'them' | 'me';
  speaker?: string;
  text: string;
  confidence: number;
  started_at: number;
  ended_at: number;
}

export interface ExecuteRequest {
  thread_key: string;
  choice: string;
  edits?: {
    draft?: string;
    answers?: Record<string, string>;
    [key: string]: unknown;
  };
  via?: DecisionVia;
}

export interface ExecuteResponse {
  ok: boolean;
  deduped?: boolean;
  collapsed?: boolean;
  collapse_reason?: string;
  ledger_id: string;
  outcome: LedgerOutcome;
  receipt: Record<string, unknown>;
  card?: Card;
  error?: string;
}

export type BusEvent =
  | { type: 'card.upsert'; card: Card }
  | { type: 'card.state'; thread_key: string; state: CardState; reason?: string; outcome?: LedgerOutcome }
  | { type: 'whisper'; meeting_id: string; whisper: WhisperEntry }
  | { type: 'transcript'; meeting_id: string; entry: TranscriptEntry }
  | { type: 'badge'; counts: { needs_you: number; fyi: number; interrupt: number; ear_alert: boolean } }
  | { type: 'handoff.chunk'; thread_key: string; chunk: string; done?: boolean }
  | { type: 'ledger.update'; ledger: LedgerRecord }
  | { type: 'ear.status'; meeting_id?: string; ok: boolean; alert?: string };

export interface MitigationConfig {
  id: string;
  label: string;
  kind?: 'revert_pr' | 'cmd';
  cmd?: string;
}

export interface ServiceConfig {
  id: string;
  repo: string;
  match: {
    soc_rules?: string[];
    alert_services?: string[];
    meego_modules?: string[];
    keywords?: string[];
  };
  test_cmd: string;
  focused_test_cmd: string;
  lint_cmd?: string;
  log_query?: string;
  runbook?: string;
  mitigations?: MitigationConfig[];
  skills?: string[];
  meego?: {
    on_pr?: {
      comment?: boolean;
      transition?: string;
      transition_enabled?: boolean;
    };
  };
}

export interface ReposConfig {
  version: number;
  defaults: {
    base_branch: string;
    worktree_root: string;
    max_fix_rounds: number;
    stall_timeout_s: number;
    pr_create: string;
    pr_ready: string;
    pr_close?: string;
  };
  services: ServiceConfig[];
}

export interface TriggersConfig {
  active_hours: {
    workday: string;
    p0_only_outside: boolean;
  };
  feishu: {
    app_profile: string;
    poll_interval_s: number;
    at_me_sweep_s: number;
    vip_feed_group: string;
    boss: string[];
    star_to_handoff: boolean;
    ignore: {
      bots: boolean;
      muted: boolean;
      patterns: string[];
    };
  };
  soc: {
    chats: string[];
    parser: {
      rule_id: string;
      service: string;
      error: string;
      recovered: string;
    };
    fingerprint: string[];
    group_wait_s: number;
    cooldown_min: number;
    p0: {
      rule_prefix: string[];
      rate_per_min_gte: number;
    };
  };
  meego: {
    push_sender: string;
    url_regex: string;
    only_assigned_to_me: boolean;
    skip_if_human_activity: boolean;
    reconcile_min: number;
  };
  meeting: {
    preload_min: number;
    apps: string[];
    my_names?: string[];
    grill: {
      cadence_s: number;
      max_per_min: number;
      max_per_hour: number;
      topic_cooldown_min: number;
      min_conf: number;
      max_latency_s: number;
    };
  };
  delivery: {
    interrupt_remote: 'feishu' | 'webpush';
    mac_idle_s: number;
    interrupt_per_workday: number;
    calibrate_days: number;
    calibrate_min_samples: number;
  };
  waits: {
    reply_timeout_workhours: number;
    nudge_once: boolean;
  };
  grants: {
    offer_after_unedited: number;
    ttl_days: number;
    daily_cap?: number;
    allowed: GrantKind[];
  };
  budget: {
    codex_runs_per_day: number;
    lanes: {
      reply: number;
      fix: number;
      grill: number;
    };
  };
  server: {
    bind: string;
    tailscale_serve: boolean;
  };
  codex?: {
    model?: string;
    grill_reasoning_effort?: string;
    skills_dir?: string;
  };
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface CommandRunner {
  run(
    cmd: string,
    args: string[],
    opts?: {
      cwd?: string;
      input?: string;
      timeoutMs?: number;
      env?: Record<string, string | undefined>;
    },
  ): Promise<CommandResult>;
}

export interface CodexExecOptions {
  cwd: string;
  sandbox: 'read-only' | 'workspace-write';
  prompt: string;
  skills?: string[];
  outputSchemaPath?: string;
  outputFilePath?: string;
  model?: string;
  ephemeral?: boolean;
  stallTimeoutMs?: number;
  maxRetries?: number;
}

export interface CodexResumeOptions {
  threadId: string;
  cwd: string;
  prompt: string;
  skills?: string[];
  outputSchemaPath?: string;
  outputFilePath?: string;
  model?: string;
  stallTimeoutMs?: number;
  onEvent?: (ev: Record<string, unknown>) => void;
}

export interface CodexExecResult<T = unknown> {
  ok: boolean;
  threadId: string | null;
  output: T | null;
  rawText: string;
  timedOut?: boolean;
  error?: string;
}

export interface CodexRunnerPort {
  exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>>;
  resume<T = unknown>(opts: CodexResumeOptions): Promise<CodexExecResult<T>>;
}

export interface WorktreePort {
  fetch(repoPath: string): Promise<void>;
  create(repoPath: string, worktreePath: string, baseBranch: string, branchName: string): Promise<void>;
  remove(repoPath: string, worktreePath: string): Promise<void>;
  rebaseDryRun(worktreePath: string, baseBranch: string): Promise<{ ok: boolean; conflicts: string[] }>;
  rebase(worktreePath: string, baseBranch: string): Promise<{ ok: boolean; error?: string }>;
  diffStat(
    worktreePath: string,
    baseRef?: string,
  ): Promise<{ files: number; insertions: number; deletions: number; changedFiles: string[]; diff: string }>;
  changedFiles(worktreePath: string): Promise<string[]>;
  fileSha(filePath: string): Promise<string>;
  headSha(repoOrWorktreePath: string, ref?: string): Promise<string>;
  commitAll(worktreePath: string, message: string): Promise<string>;
  push(worktreePath: string, branch: string): Promise<void>;
}

export interface NotifierPort {
  sendInterruptCard(card: Card): Promise<{ messageId: string } | null>;
  patchCard(messageId: string, card: Card): Promise<boolean>;
  sendWatchNudge(text: string): Promise<boolean>;
  sendDigestMessage(lines: string[]): Promise<boolean>;
}

export interface FreshnessProbe {
  hasHumanReply?(chatId: string, afterMsgId: string): Promise<boolean>;
  getMeegoStatus?(url: string): Promise<{ status: string; closed?: boolean; assigneeChanged?: boolean } | null>;
}

export interface JobContinuationHandler {
  onChoice?(jobId: string, choice: string, edits?: Record<string, unknown>): Promise<void>;
  onWaitReply?(wait: WaitRecord, replyText: string, replyMsgId: string): Promise<void>;
  onStartSpec?(payload: { title: string; source_url?: string; description?: string; service_id?: string }): Promise<Card>;
}
